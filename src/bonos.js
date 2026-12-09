// bonos.js — Bono digital por atención en línea (Instagram / Facebook / formulario).
//
// Idea: a un cliente que cotiza por redes una moto de la campaña se le regala un bono
// en accesorios (valor por modelo), personal e intransferible, que se envía a su
// WhatsApp como imagen + texto. Así el agente capta el celular con una razón real.
//
//  • Configuración: tabla cotizador_datos, clave "bono_digital":
//      { activo, vigencia_dias, condiciones, modelos: { "XR 150L 2.0": 150000, ... } }
//    (se administra desde la sección 🎁 Bono digital de Honda Sur Central)
//  • Bonos emitidos: tabla bonos (codigo único, nombre, celular, cedula, modelo, valor,
//    vence, estado EMITIDO/REDIMIDO/ANULADO/VENCIDO, imagen_url, enviado…)
//  • Imagen: se dibuja como SVG y se convierte a PNG (sharp); se sube al bucket público
//    "bonos" de Supabase Storage y se envía con la plantilla de WhatsApp "bono_digital"
//    (encabezado de imagen + 5 variables: nombre, valor, moto, código, vence).
//  • Entradas: herramienta del agente emitir_bono_digital (dentro del chat) y
//    POST /bono (formulario público bono.html, al que lleva el QR o el link).

import { createClient } from "@supabase/supabase-js";
import { enviarWhatsAppPlantilla } from "./whatsapp.js";
import { canalDe, esMeta } from "./meta.js";

const agente =
  process.env.SUPABASE_URL && process.env.SUPABASE_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)
    : null;

const cop = (n) => "$" + Math.round(Number(n || 0)).toLocaleString("es-CO");
const hoyCol = (offsetDias = 0) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota" }).format(new Date(Date.now() + offsetDias * 86400000));
const fechaBonita = (iso) => {
  const [y, m, d] = String(iso).split("-").map(Number);
  const meses = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
  return `${d} ${meses[m - 1]} ${y}`;
};
function normalizarCelular(c) {
  let d = String(c || "").replace(/\D/g, "");
  if (d.length === 10 && d.startsWith("3")) d = "57" + d;
  return /^573\d{9}$/.test(d) ? d : null;
}
function codigoNuevo() {
  const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sin O/0/I/1 para no confundir
  let c = "";
  for (let i = 0; i < 5; i++) c += abc[Math.floor(Math.random() * abc.length)];
  return "HS-" + c;
}

// ── Configuración (con caché de 1 minuto) ───────────────────────────────────
let cacheCfg = { hasta: 0, cfg: null };
export async function configBono() {
  if (!agente) return null;
  if (Date.now() < cacheCfg.hasta) return cacheCfg.cfg;
  let cfg = null;
  try {
    const { data } = await agente.from("cotizador_datos").select("valor").eq("clave", "bono_digital").maybeSingle();
    cfg = data?.valor || null;
  } catch {}
  cacheCfg = { hasta: Date.now() + 60 * 1000, cfg };
  return cfg;
}
function modelosActivos(cfg) {
  const m = (cfg && cfg.modelos) || {};
  return Object.entries(m).filter(([, v]) => Number(v) > 0).map(([k, v]) => ({ modelo: k, valor: Number(v) }));
}
// Busca el modelo de la campaña que mejor coincide con lo que escribió el cliente
function buscarModelo(cfg, texto) {
  const t = String(texto || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  if (!t) return null;
  const lista = modelosActivos(cfg);
  return (
    lista.find((x) => x.modelo.toLowerCase().replace(/[^a-z0-9]/g, "") === t) ||
    lista.find((x) => {
      const k = x.modelo.toLowerCase().replace(/[^a-z0-9]/g, "");
      return k.includes(t) || t.includes(k);
    }) ||
    null
  );
}

// Texto que se inyecta en el prompt del agente cuando la campaña está activa
export async function textoBonoParaPrompt() {
  const cfg = await configBono();
  if (!cfg || !cfg.activo) return "";
  const lista = modelosActivos(cfg);
  if (!lista.length) return "";
  return (
    `\n\n🎁 BONO DIGITAL ACTIVO (campaña para clientes de Instagram y Facebook): a quien cotiza por este canal ` +
    `una de estas motos le REGALAMOS un bono en accesorios originales, personal e intransferible, redimible al comprar la moto en HondaSur: ` +
    lista.map((x) => `${x.modelo}: ${cop(x.valor)}`).join(" · ") +
    `. Vigencia: ${cfg.vigencia_dias || 30} días desde que se emite. Condiciones: ${cfg.condiciones || "redimible solo en accesorios al comprar la moto; uno por cliente; no canjeable por dinero"}. ` +
    `REGLA OBLIGATORIA: en el MISMO mensaje en que cotices una de esas motos (precio o cuotas), ofrece el bono como regalo por la atención en línea. No esperes a que el cliente pregunte. Ejemplo: ` +
    `("por cotizar conmigo tienes un bono de ${cop(lista[0].valor)} en accesorios para tu moto; te lo envío a tu WhatsApp, ¿me regalas tu nombre completo y tu celular?"). ` +
    `Es la forma natural de pedir el celular: no pidas el número por separado si puedes ofrecer el bono. Cuando te dé nombre y celular (y cédula si la da), ` +
    `emítelo con emitir_bono_digital y confírmale que le llegó al WhatsApp. Si la moto que cotiza NO está en la lista, NO menciones el bono. ` +
    `No lo ofrezcas dos veces, no lo prometas en efectivo ni como descuento del precio, y si el cliente ya tiene uno, dile que sigue vigente.`
  );
}

// ── Emisión ─────────────────────────────────────────────────────────────────
export async function emitirBono({ nombre, celular, cedula, modelo, clave_chat, origen }) {
  if (!agente) return { error: "Sin base de datos." };
  const cfg = await configBono();
  if (!cfg || !cfg.activo) return { error: "La campaña del bono digital no está activa en este momento." };
  const cel = normalizarCelular(celular);
  if (!cel) return { error: "El celular no es válido: debe tener 10 dígitos y empezar por 3." };
  const nom = String(nombre || "").trim().replace(/\s+/g, " ");
  if (nom.length < 3) return { error: "Necesito el nombre completo del cliente." };
  const ced = String(cedula || "").replace(/\D/g, "") || null;
  const m = buscarModelo(cfg, modelo);
  if (!m) return { error: `La moto "${modelo}" no está en la campaña. Modelos con bono: ${modelosActivos(cfg).map((x) => x.modelo).join(", ")}.` };

  // Uno por persona: mismo celular o misma cédula con bono vigente → devolver el existente
  let q = agente.from("bonos").select("*").eq("estado", "EMITIDO").gte("vence", hoyCol());
  q = ced ? q.or(`celular.eq.${cel},cedula.eq.${ced}`) : q.eq("celular", cel);
  const { data: ya } = await q.limit(1);
  if (ya && ya.length) {
    const b = ya[0];
    return { ok: true, ya_tenia: true, codigo: b.codigo, valor: b.valor, modelo: b.modelo, vence: b.vence, nota: "Este cliente YA tiene un bono vigente (no se emite otro). Dile que su bono sigue válido, con el código y la fecha." };
  }

  const vence = hoyCol(Number(cfg.vigencia_dias) > 0 ? Number(cfg.vigencia_dias) : 30);
  let codigo = codigoNuevo();
  for (let i = 0; i < 5; i++) {
    const { data: dup } = await agente.from("bonos").select("id").eq("codigo", codigo).limit(1);
    if (!dup || !dup.length) break;
    codigo = codigoNuevo();
  }
  const fila = {
    codigo, nombre: nom, celular: cel, cedula: ced, modelo: m.modelo, valor: m.valor, vence,
    estado: "EMITIDO", canal: clave_chat ? canalDe(clave_chat) : (origen || "formulario"), clave_chat: clave_chat || null,
    condiciones: cfg.condiciones || null,
  };
  const { data: bono, error } = await agente.from("bonos").insert(fila).select("*").single();
  if (error) return { error: error.message };

  // El cliente entra al embudo (o se enriquece) y queda enlazado con su WhatsApp
  try {
    const comunes = { nombre: nom, es_lead: true, lead_moto: m.modelo, lead_marcado_at: new Date().toISOString() };
    if (clave_chat && esMeta(clave_chat)) {
      await agente.from("conversaciones").upsert({ telefono: clave_chat, ...comunes, celular_vinculado: cel, bono_codigo: codigo });
      await agente.from("conversaciones").upsert({ telefono: cel, ...comunes, instagram_vinculado: clave_chat, bono_codigo: codigo, categoria: "ventas" });
    } else {
      await agente.from("conversaciones").upsert({ telefono: cel, ...comunes, bono_codigo: codigo, categoria: "ventas", lead_etapa: "Nuevo", lead_resumen: `${nom} · bono digital ${m.modelo} (${origen || "formulario"})` });
    }
  } catch (e) { console.warn("[bono] no se pudo enlazar la conversación:", e?.message); }

  // Enviar (no bloquea la respuesta del agente)
  enviarBono(bono).catch((e) => console.error("[bono] envío falló:", e?.message));
  console.log("[bono] emitido", codigo, nom, cel, m.modelo, cop(m.valor));
  return { ok: true, codigo, valor: m.valor, valor_texto: cop(m.valor), modelo: m.modelo, vence, vence_texto: fechaBonita(vence), nota: "Bono emitido y en camino a su WhatsApp. Confírmale en una frase: valor, moto, código y hasta cuándo vale; recuérdale que es personal y se redime en accesorios al comprar la moto." };
}

// ── Imagen del bono (SVG → PNG con sharp) ───────────────────────────────────
function escXml(s) { return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
export function svgBono(b) {
  const cel4 = String(b.celular || "").slice(-4);
  const ced = b.cedula ? "C.C. •••" + String(b.cedula).slice(-3) : "";
  const cond = String(b.condiciones || "Redimible solo en accesorios al comprar la moto en HondaSur. Personal e intransferible. No canjeable por dinero.");
  // partir condiciones en 2 líneas de ~70 caracteres
  const palabras = cond.split(" "); const lineas = [""]; for (const p of palabras) { if ((lineas[lineas.length - 1] + " " + p).trim().length > 72) lineas.push(p); else lineas[lineas.length - 1] = (lineas[lineas.length - 1] + " " + p).trim(); }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1080" viewBox="0 0 1080 1080">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1B1D22"/><stop offset="1" stop-color="#2C3038"/></linearGradient>
    <linearGradient id="r" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#CC0000"/><stop offset="1" stop-color="#E8102E"/></linearGradient>
  </defs>
  <rect width="1080" height="1080" fill="url(#g)"/>
  <rect x="0" y="0" width="1080" height="14" fill="url(#r)"/>
  <text x="70" y="120" font-family="Liberation Sans, DejaVu Sans, Arial, Helvetica, sans-serif" font-weight="900" font-size="58" fill="#FFFFFF" letter-spacing="2">HONDA<tspan fill="#E8102E">SUR</tspan></text>
  <text x="70" y="162" font-family="Liberation Sans, DejaVu Sans, Arial, Helvetica, sans-serif" font-size="22" fill="#9AA0A8" letter-spacing="4">DISTRIBUIDOR HONDA AUTORIZADO · CALDAS</text>
  <rect x="70" y="220" width="940" height="560" rx="28" fill="#FFFFFF"/>
  <rect x="70" y="220" width="940" height="92" rx="28" fill="url(#r)"/>
  <rect x="70" y="284" width="940" height="28" fill="url(#r)"/>
  <text x="540" y="280" text-anchor="middle" font-family="Liberation Sans, DejaVu Sans, Arial, Helvetica, sans-serif" font-weight="900" font-size="40" fill="#FFFFFF" letter-spacing="3">BONO DIGITAL EN ACCESORIOS</text>
  <text x="540" y="430" text-anchor="middle" font-family="Liberation Sans, DejaVu Sans, Arial, Helvetica, sans-serif" font-weight="900" font-size="112" fill="#1B1D22">${escXml(cop(b.valor))}</text>
  <text x="540" y="486" text-anchor="middle" font-family="Liberation Sans, DejaVu Sans, Arial, Helvetica, sans-serif" font-size="30" fill="#5B6470">para tu <tspan font-weight="bold" fill="#CC0000">${escXml(b.modelo)}</tspan></text>
  <line x1="130" y1="528" x2="950" y2="528" stroke="#E1E3E7" stroke-width="2"/>
  <text x="130" y="590" font-family="Liberation Sans, DejaVu Sans, Arial, Helvetica, sans-serif" font-size="26" fill="#8B929C">A NOMBRE DE</text>
  <text x="130" y="636" font-family="Liberation Sans, DejaVu Sans, Arial, Helvetica, sans-serif" font-weight="bold" font-size="38" fill="#1B1D22">${escXml(b.nombre)}</text>
  <text x="130" y="680" font-family="Liberation Sans, DejaVu Sans, Arial, Helvetica, sans-serif" font-size="26" fill="#5B6470">cel. ••• ${escXml(cel4)}${ced ? "   ·   " + escXml(ced) : ""}</text>
  <rect x="660" y="560" width="290" height="150" rx="18" fill="#F1F2F4"/>
  <text x="805" y="606" text-anchor="middle" font-family="Liberation Sans, DejaVu Sans, Arial, Helvetica, sans-serif" font-size="22" fill="#8B929C" letter-spacing="3">CÓDIGO</text>
  <text x="805" y="668" text-anchor="middle" font-family="Liberation Mono, DejaVu Sans Mono, Courier New, monospace" font-weight="bold" font-size="54" fill="#CC0000">${escXml(b.codigo)}</text>
  <text x="130" y="750" font-family="Liberation Sans, DejaVu Sans, Arial, Helvetica, sans-serif" font-size="26" fill="#1B1D22">Válido hasta el <tspan font-weight="bold">${escXml(fechaBonita(b.vence))}</tspan></text>
  ${lineas.map((l, i) => `<text x="70" y="${840 + i * 36}" font-family="Liberation Sans, DejaVu Sans, Arial, Helvetica, sans-serif" font-size="24" fill="#C9CDD3">${escXml(l)}</text>`).join("\n  ")}
  <text x="70" y="1000" font-family="Liberation Sans, DejaVu Sans, Arial, Helvetica, sans-serif" font-size="24" fill="#9AA0A8">Cra. 50 #125 Sur-104, Caldas · WhatsApp 312 721 7622 · @honda_sur_motos</text>
</svg>`;
}

async function imagenBono(b) {
  const svg = svgBono(b);
  let png;
  try {
    const sharp = (await import("sharp")).default;
    png = await sharp(Buffer.from(svg)).png().toBuffer();
  } catch (e) {
    console.warn("[bono] sharp no disponible, se sube el SVG:", e?.message);
    png = null;
  }
  // Nombre distinto en cada generación: WhatsApp y el CDN guardan la imagen por URL y, si se
  // repitiera la misma dirección, el cliente podría recibir una versión vieja.
  const ruta = `${b.codigo}-${Date.now()}.${png ? "png" : "svg"}`;
  const { error } = await agente.storage.from("bonos").upload(ruta, png || Buffer.from(svg), { contentType: png ? "image/png" : "image/svg+xml", upsert: true });
  if (error) throw new Error("storage: " + error.message);
  const { data } = agente.storage.from("bonos").getPublicUrl(ruta);
  return data.publicUrl;
}

// ── Envío por WhatsApp (plantilla bono_digital con imagen) ──────────────────
export async function enviarBono(bono) {
  // La imagen se vuelve a generar en cada envío (así un reenvío corrige una imagen mal dibujada)
  const url = await imagenBono(bono);
  await agente.from("bonos").update({ imagen_url: url }).eq("id", bono.id);
  const idioma = process.env.TEMPLATE_IDIOMA || "es_CO";
  const plantilla = process.env.TEMPLATE_BONO || "bono_digital";
  const params = [bono.nombre.split(" ")[0], cop(bono.valor), bono.modelo, bono.codigo, fechaBonita(bono.vence)];
  let e = await enviarWhatsAppPlantilla(bono.celular, plantilla, idioma, params, [], { imagen: url });
  if (!e.ok) e = await enviarWhatsAppPlantilla(bono.celular, plantilla, idioma === "es" ? "es_CO" : "es", params, [], { imagen: url });
  await agente.from("bonos").update({ enviado: !!e.ok, enviado_at: e.ok ? new Date().toISOString() : null, error: e.ok ? null : "No se pudo enviar la plantilla (¿bono_digital aprobada en Meta?)" }).eq("id", bono.id);
  if (e.ok) {
    await agente.from("mensajes").insert({
      telefono: bono.celular, rol: "assistant",
      contenido: `🎁 Bono digital enviado: ${cop(bono.valor)} en accesorios para la ${bono.modelo} · código ${bono.codigo} · válido hasta ${fechaBonita(bono.vence)}.`,
    });
  }
  console.log("[bono]", e.ok ? "enviado" : "FALLÓ", bono.codigo, "→", bono.celular);
  return e;
}

// Reintenta los bonos que quedaron sin enviar (cada 10 min) y vence los expirados
export function iniciarBonos() {
  if (!agente) return;
  const correr = async () => {
    try {
      const { data } = await agente.from("bonos").select("*").eq("estado", "EMITIDO").eq("enviado", false).is("error", null).limit(10);
      for (const b of data || []) await enviarBono(b).catch(() => {});
      await agente.from("bonos").update({ estado: "VENCIDO" }).eq("estado", "EMITIDO").lt("vence", hoyCol());
    } catch (e) { console.error("[bono] ciclo:", e?.message); }
  };
  correr();
  setInterval(correr, 10 * 60 * 1000);
  console.log("[bono] bono digital activo");
}

// ── Herramienta del agente ──────────────────────────────────────────────────
export const HERRAMIENTA_BONO = {
  name: "emitir_bono_digital",
  description:
    "Emite el BONO DIGITAL en accesorios para un cliente de Instagram/Facebook que cotizó una moto de la campaña (ver lista en tus instrucciones) y lo envía a su WhatsApp. Úsala SOLO cuando tengas nombre completo y celular (la cédula es opcional pero conviene). Es personal: un bono por cliente. Si la moto no está en la campaña, la herramienta lo dirá: no lo prometas.",
  input_schema: {
    type: "object",
    properties: {
      nombre: { type: "string", description: "Nombre completo del cliente" },
      celular: { type: "string", description: "Celular (10 dígitos, empieza por 3)" },
      cedula: { type: "string", description: "Cédula si la dio (solo dígitos)" },
      modelo: { type: "string", description: "Moto que cotizó, ej. XR 150L 2.0" },
    },
    required: ["nombre", "celular", "modelo"],
  },
};

// Vista de prueba: GET /bono/prueba.png dibuja un bono de ejemplo (para revisar fuentes y diseño)
export async function imagenPrueba(req, res) {
  try {
    const svg = svgBono({ codigo: "HS-PRUEBA", nombre: "Cliente de Prueba", celular: "573001112233", cedula: "1035123456", modelo: "XR 150L 2.0", valor: 150000, vence: hoyCol(30) });
    const sharp = (await import("sharp")).default;
    const png = await sharp(Buffer.from(svg)).png().toBuffer();
    res.setHeader("Content-Type", "image/png"); res.setHeader("Cache-Control", "no-store");
    return res.send(png);
  } catch (e) { return res.status(500).send("No se pudo dibujar: " + (e?.message || e)); }
}

// ── Formulario público (bono.html): GET /bono/config y POST /bono ───────────
export async function manejarBonoPublico(req, res) {
  res.header("Access-Control-Allow-Origin", "*");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  res.header("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  try {
    if (req.method === "GET") {
      const cfg = await configBono();
      if (!cfg || !cfg.activo) return res.json({ ok: true, activo: false });
      return res.json({ ok: true, activo: true, modelos: modelosActivos(cfg), vigencia_dias: cfg.vigencia_dias || 30, condiciones: cfg.condiciones || "" });
    }
    const { nombre, celular, cedula, modelo, acepta } = req.body || {};
    if (!acepta) return res.json({ ok: false, error: "Debes aceptar que te escribamos por WhatsApp." });
    const r = await emitirBono({ nombre, celular, cedula, modelo, origen: "formulario" });
    if (r.error) return res.json({ ok: false, error: r.error });
    return res.json({ ok: true, codigo: r.codigo, valor: r.valor_texto || cop(r.valor), modelo: r.modelo, vence: r.vence_texto || fechaBonita(r.vence), ya_tenia: !!r.ya_tenia });
  } catch (e) {
    console.error("[bono] formulario:", e?.message);
    return res.json({ ok: false, error: "No se pudo registrar el bono. Intenta de nuevo." });
  }
}
