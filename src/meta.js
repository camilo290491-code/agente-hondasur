// meta.js — Canal de Instagram (DM) y Facebook Messenger.
// Usa la MISMA app de Meta y el MISMO webhook que WhatsApp: Meta manda el mensaje a
// /webhook con object = "instagram" o "page", y aquí se responde por Graph API.
//
// Variables en Railway:
//   META_PAGE_TOKEN  → token de la página de Facebook (permisos: pages_messaging,
//                      instagram_basic, instagram_manage_messages, pages_manage_metadata)
//   META_PAGE_ID     → ID de la página de Facebook (opcional; si no, se usa "me")
//   IG_TOKEN + IG_ACCOUNT_ID → SOLO si se conecta Instagram con "Instagram Login"
//                      (sin página de Facebook). Si están, Instagram se envía por graph.instagram.com.
//
// Clave de conversación (campo "telefono" en Supabase, igual que WhatsApp):
//   Instagram → "ig:<id numérico del usuario>"   Facebook → "fb:<id numérico del usuario>"

const PAGE_TOKEN = process.env.META_PAGE_TOKEN;
const PAGE_ID = process.env.META_PAGE_ID || "me";
const IG_TOKEN = process.env.IG_TOKEN;
const IG_ACCOUNT_ID = process.env.IG_ACCOUNT_ID;
const API = "https://graph.facebook.com/v21.0";
const API_IG = "https://graph.instagram.com/v21.0";

export const esMeta = (clave) => /^(ig|fb):\d+$/.test(String(clave || ""));
export function canalDe(clave) {
  const c = String(clave || "");
  if (/^ig:\d+$/.test(c)) return "instagram";
  if (/^fb:\d+$/.test(c)) return "facebook";
  return "whatsapp";
}
const idDe = (clave) => String(clave).split(":")[1];

// ¿Este webhook es de Instagram/Messenger? Devuelve los mensajes de texto que trae.
// Cada uno: { clave, texto, canal }
export function extraerEventosMeta(body) {
  const obj = body?.object;
  if (obj !== "instagram" && obj !== "page") return null;
  const canal = obj === "instagram" ? "instagram" : "facebook";
  const pref = canal === "instagram" ? "ig:" : "fb:";
  const out = [];
  for (const entry of body.entry || []) {
    for (const ev of entry.messaging || []) {
      const sid = ev.sender?.id;
      if (!sid) continue;
      // Mensajes que mandamos nosotros (eco) o eventos de lectura/entrega: ignorar
      if (ev.message?.is_echo || ev.read || ev.delivery) continue;
      // ¿Viene de un anuncio pagado? (Click-to-Instagram / Click-to-Messenger)
      const ref = ev.referral || ev.message?.referral || ev.postback?.referral || null;
      const anuncio = ref && (ref.source === "ADS" || ref.ads_context_data || ref.ad_id)
        ? { titulo: ref.ads_context_data?.ad_title || null, ref: ref.ref || null, ad_id: ref.ad_id || null, foto: ref.ads_context_data?.photo_url || null }
        : null;
      let texto = null;
      if (ev.message?.text) texto = ev.message.text;
      else if (ev.postback?.title || ev.postback?.payload) texto = ev.postback.title || ev.postback.payload;
      else if (ev.message?.attachments?.length) {
        const t = ev.message.attachments[0]?.type || "archivo";
        const nombres = { image: "una imagen", video: "un video", audio: "un audio", file: "un archivo", share: "una publicación", story_mention: "una mención en historia", reel: "un reel", ig_reel: "un reel" };
        texto = `[El cliente envió ${nombres[t] || "un archivo"} que no puedo ver. Pídele que me lo describa en texto.]`;
      }
      if (!texto) { if (anuncio) out.push({ clave: pref + sid, texto: null, canal, anuncio }); continue; }
      out.push({ clave: pref + sid, texto, canal, anuncio });
    }
  }
  return out;
}

async function post(url, token, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    console.error("[meta] error enviando:", await res.text());
    return false;
  }
  return true;
}

// Parte un texto largo en trozos (Instagram acepta máx. 1000 caracteres por mensaje)
function trozos(texto, max = 950) {
  const partes = [];
  let resto = String(texto || "");
  while (resto.length > max) {
    let corte = resto.lastIndexOf("\n", max);
    if (corte < max * 0.5) corte = resto.lastIndexOf(" ", max);
    if (corte < max * 0.5) corte = max;
    partes.push(resto.slice(0, corte).trim());
    resto = resto.slice(corte).trim();
  }
  if (resto) partes.push(resto);
  return partes;
}

// opciones.humano = true cuando el mensaje lo escribe una persona del equipo desde el panel:
// se envía con la etiqueta HUMAN_AGENT, que Meta permite hasta 7 días después del último
// mensaje del cliente (en vez de 24 h). Requiere que la app tenga aprobado "Human Agent".
export async function enviarMeta(clave, texto, opciones = {}) {
  const canal = canalDe(clave);
  const id = idDe(clave);
  if (canal === "whatsapp") return false;
  const porIG = canal === "instagram" && IG_TOKEN && IG_ACCOUNT_ID;
  const token = porIG ? IG_TOKEN : PAGE_TOKEN;
  if (!token) {
    console.log(`[SIM] (sin META_PAGE_TOKEN) Enviaría por ${canal} a ${id}: ${texto}`);
    return true;
  }
  const url = porIG ? `${API_IG}/${IG_ACCOUNT_ID}/messages` : `${API}/${PAGE_ID}/messages`;
  let ok = true;
  for (const parte of trozos(texto)) {
    const body = { recipient: { id }, message: { text: parte } };
    if (opciones.humano) { body.messaging_type = "MESSAGE_TAG"; body.tag = "HUMAN_AGENT"; }
    else if (canal === "facebook") body.messaging_type = "RESPONSE";
    let r = await post(url, token, body);
    // Si la etiqueta de agente humano no está aprobada aún, intentar como respuesta normal (ventana de 24 h)
    if (!r && opciones.humano) {
      const normal = { recipient: { id }, message: { text: parte } };
      if (canal === "facebook") normal.messaging_type = "RESPONSE";
      r = await post(url, token, normal);
    }
    ok = r && ok;
  }
  return ok;
}

// "Escribiendo…" mientras Claude piensa (si falla, no importa)
export async function escribiendoMeta(clave) {
  try {
    const canal = canalDe(clave);
    const id = idDe(clave);
    const porIG = canal === "instagram" && IG_TOKEN && IG_ACCOUNT_ID;
    const token = porIG ? IG_TOKEN : PAGE_TOKEN;
    if (!token) return;
    const url = porIG ? `${API_IG}/${IG_ACCOUNT_ID}/messages` : `${API}/${PAGE_ID}/messages`;
    await post(url, token, { recipient: { id }, sender_action: "typing_on" });
  } catch {}
}

// Nombre / usuario del cliente para mostrarlo en el Centro de Chats
export async function perfilMeta(clave) {
  try {
    const canal = canalDe(clave);
    const id = idDe(clave);
    const porIG = canal === "instagram" && IG_TOKEN && IG_ACCOUNT_ID;
    const token = porIG ? IG_TOKEN : PAGE_TOKEN;
    if (!token) return null;
    const fields = canal === "instagram" ? "name,username" : "first_name,last_name";
    const base = porIG ? API_IG : API;
    const res = await fetch(`${base}/${id}?fields=${fields}&access_token=${encodeURIComponent(token)}`);
    if (!res.ok) return null;
    const d = await res.json();
    if (canal === "instagram") return d.username ? `@${d.username}` + (d.name ? ` · ${d.name}` : "") : d.name || null;
    return [d.first_name, d.last_name].filter(Boolean).join(" ") || null;
  } catch {
    return null;
  }
}
