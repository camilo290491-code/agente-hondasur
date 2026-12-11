// memoria.js — Guarda historial y estado de handoff.
// Usa Supabase si hay credenciales; si no, usa memoria local (para simulación).

import { createClient } from "@supabase/supabase-js";

const USAR_SUPABASE = !!(process.env.SUPABASE_URL && process.env.SUPABASE_KEY);
const supabase = USAR_SUPABASE
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)
  : null;

// Cuántas horas se calla el agente tras pasar un lead al asesor.
// Pasado ese tiempo, si el cliente escribe de nuevo, el bot retoma.
const HORAS_HANDOFF = 12;

// Fallback en memoria (se pierde al reiniciar; solo para pruebas locales)
const local = new Map(); // telefono -> { mensajes: [], humano: bool, desde: Date }

function getLocal(telefono) {
  if (!local.has(telefono)) local.set(telefono, { mensajes: [], humano: false, desde: null });
  return local.get(telefono);
}

export async function guardarMensaje(telefono, rol, contenido) {
  if (USAR_SUPABASE) {
    await supabase.from("mensajes").insert({ telefono, rol, contenido });
    return;
  }
  getLocal(telefono).mensajes.push({ rol, contenido });
}

export async function getHistorial(telefono, limite = 20) {
  if (USAR_SUPABASE) {
    // Traemos los MÁS RECIENTES (descending) y luego los invertimos,
    // porque la API necesita orden cronológico (viejo → nuevo).
    const { data } = await supabase
      .from("mensajes")
      .select("rol, contenido, created_at")
      .eq("telefono", telefono)
      .order("created_at", { ascending: false })
      .limit(limite);
    if (!data) return [];
    return data
      .slice()
      .reverse()
      .map((m) => ({ rol: m.rol, contenido: m.contenido }));
  }
  return getLocal(telefono).mensajes.slice(-limite);
}

export async function marcarHumano(telefono, valor) {
  if (USAR_SUPABASE) {
    await supabase
      .from("conversaciones")
      .upsert({ telefono, requiere_humano: valor, actualizado: new Date() });
    return;
  }
  const l = getLocal(telefono);
  l.humano = valor;
  l.desde = valor ? new Date() : null;
  if (valor) l._huboHandoff = true;
}

/**
 * ¿La conversación está en manos del asesor AHORA?
 * Devuelve true solo si está marcada Y no han pasado más de HORAS_HANDOFF.
 * Si el tiempo venció, libera automáticamente al cliente (el bot retoma).
 */
export async function estaEnHumano(telefono) {
  if (USAR_SUPABASE) {
    const { data } = await supabase
      .from("conversaciones")
      .select("requiere_humano, actualizado")
      .eq("telefono", telefono)
      .maybeSingle();

    if (!data || !data.requiere_humano) return false;

    const marcadoDesde = new Date(data.actualizado);
    const horas = (Date.now() - marcadoDesde.getTime()) / (1000 * 60 * 60);

    if (horas >= HORAS_HANDOFF) {
      await supabase
        .from("conversaciones")
        .update({ requiere_humano: false, actualizado: new Date() })
        .eq("telefono", telefono);
      return false;
    }
    return true;
  }

  const l = getLocal(telefono);
  if (!l.humano) return false;
  if (!l.desde) return true;
  const horas = (Date.now() - l.desde.getTime()) / (1000 * 60 * 60);
  if (horas >= HORAS_HANDOFF) {
    l.humano = false;
    l.desde = null;
    return false;
  }
  return true;
}

/**
 * NUEVO — ¿El chat está bajo CONTROL HUMANO desde el panel?
 * A diferencia del pase al asesor, esta bandera no vence sola:
 * se activa y desactiva con los botones del Centro de Chats.
 * Mientras esté activa, el bot guarda lo que el cliente escribe pero NO responde.
 */
export async function estaBajoControlHumano(telefono) {
  if (!USAR_SUPABASE) return false;
  const { data } = await supabase
    .from("conversaciones")
    .select("control_humano, actualizado")
    .eq("telefono", telefono)
    .maybeSingle();
  if (!data || !data.control_humano) return false;

  // Blindaje: si el equipo tomó control pero lleva 12h sin actividad,
  // el bot retoma solo — ningún cliente queda huérfano por un olvido.
  const desde = data.actualizado ? new Date(data.actualizado) : null;
  const horas = desde ? (Date.now() - desde.getTime()) / (1000 * 60 * 60) : 999;
  if (horas >= HORAS_HANDOFF) {
    await supabase
      .from("conversaciones")
      .update({ control_humano: false, actualizado: new Date() })
      .eq("telefono", telefono);
    console.log("[control] liberado por inactividad:", telefono);
    return false;
  }
  return true;
}

export async function yaFuePasadoAntes(telefono) {
  if (USAR_SUPABASE) {
    const { data } = await supabase
      .from("conversaciones")
      .select("actualizado")
      .eq("telefono", telefono)
      .maybeSingle();
    return !!(data && data.actualizado);
  }
  const l = getLocal(telefono);
  return l._huboHandoff === true;
}

/**
 * NUEVO — Despacho de mensajes manuales escritos en el Centro de Chats.
 * El panel inserta en la tabla `salientes`; aquí se detectan (tiempo real +
 * chequeo cada 15 s) y se envían por WhatsApp con la función que reciba.
 * Llamar una vez al arrancar: iniciarEnvioManual(enviarWhatsApp)
 */
export function iniciarEnvioManual(enviarFn) {
  if (!USAR_SUPABASE) return;

  async function despachar() {
    const { data } = await supabase
      .from("salientes")
      .select("*")
      .eq("estado", "POR ENVIAR")
      .order("created_at", { ascending: true })
      .limit(10);
    for (const s of data || []) {
      const ok = await enviarFn(s.telefono, s.contenido);
      await supabase
        .from("salientes")
        .update(
          ok !== false
            ? { estado: "ENVIADO", enviado_at: new Date().toISOString() }
            : { estado: "ERROR" }
        )
        .eq("id", s.id);
      if (ok !== false) {
        // Queda en el historial como mensaje del taller
        await supabase.from("mensajes").insert({
          telefono: s.telefono,
          rol: "assistant",
          contenido: s.contenido,
        });
      }
      console.log("[chats] manual →", s.telefono, ok !== false ? "enviado" : "ERROR");
    }
  }

  supabase
    .channel("salientes-nuevos")
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "salientes" },
      () => despachar()
    )
    .subscribe((s) => console.log("[chats] realtime salientes:", s));

  despachar();
  setInterval(despachar, 15000);
  console.log("[chats] envío manual desde el panel activo");
}


// ============================================================
// CRM — Marcar cliente potencial (lo llama el agente como herramienta).
// El equipo gestiona estos clientes desde el panel del Centro de Chats.
// ============================================================
export async function marcarClientePotencial(telefono, info = {}) {
  const moto = info.moto_interes || info.moto || null;
  const resumen = info.resumen || null;
  if (!USAR_SUPABASE) {
    console.log("[SIM] cliente potencial:", telefono, moto, resumen);
    return { ok: true, nota: "marcado (simulación)" };
  }
  const { data: prev } = await supabase
    .from("conversaciones").select("lead_etapa, lead_acciones, es_lead, celular_vinculado").eq("telefono", telefono).maybeSingle();
  // Criterio estricto: la marca del agente cuenta como UNA señal; se vuelve ⭐ potencial solo si ya hay otra
  // (pidió cuotas, dio celular, visita, estudio, lista de espera o bono) o si el resumen trae un dato duro del cliente.
  const acc = new Set((Array.isArray(prev?.lead_acciones) ? prev.lead_acciones : []).map((x) => x.a));
  const otraSenal = ["cuotas", "celular", "visita", "estudio", "lista_espera", "bono"].some((a) => acc.has(a)) || !!prev?.celular_vinculado ||
    /c[eé]dula|celular|\b3\d{9}\b|va a ir|viene|visita|separar|comprar|financ|cr[eé]dito|requisitos/i.test(String(resumen || ""));
  const esLead = !!prev?.es_lead || otraSenal;
  const { error } = await supabase.from("conversaciones").upsert({
    telefono,
    es_lead: esLead,
    lead_etapa: (prev && prev.lead_etapa) || "Nuevo",
    ...(moto ? { lead_moto: String(moto).slice(0, 80) } : {}),
    ...(resumen ? { lead_resumen: String(resumen).slice(0, 300) } : {}),
    lead_marcado_at: new Date().toISOString(),
  });
  if (error) return { error: error.message };
  console.log("[crm] interés registrado:", telefono, moto || "", esLead ? "(⭐ potencial)" : "(aún sin otra señal)");
  return {
    ok: true,
    nota: esLead
      ? "Cliente marcado como potencial; el equipo lo verá en el panel. NO le menciones al cliente que fue marcado: sigue atendiéndolo con normalidad."
      : "Interés anotado, pero aún no cuenta como potencial: falta una señal concreta (cuotas, celular, visita, estudio de crédito, lista de espera o bono). Sigue vendiendo con normalidad.",
  };
}

// ============================================================
// GARANTÍAS — El agente perfila el caso y lo pasa a una asesora.
// Etiqueta el chat como GARANTIA, guarda si la moto se compró en HondaSur,
// y deja el chat bajo control humano (el bot calla hasta que el equipo lo libere).
// ============================================================
export async function marcarGarantia(telefono, info = {}) {
  const comproAqui = info.compro_en_hondasur === true || info.compro_en_hondasur === "true";
  const resumen = [info.nombre ? "Cliente: " + info.nombre : null, info.modelo ? "Moto: " + info.modelo : null,
                   info.falla ? "Falla: " + info.falla : null, "Comprada en HondaSur: " + (comproAqui ? "SÍ" : "NO")]
    .filter(Boolean).join(" · ");
  if (!USAR_SUPABASE) {
    console.log("[SIM] garantía:", telefono, resumen);
    return { ok: true, compro_en_hondasur: comproAqui };
  }
  const { error } = await supabase.from("conversaciones").upsert({
    telefono,
    etiqueta: "GARANTIA",
    garantia_compro_aqui: comproAqui,
    garantia_resumen: resumen.slice(0, 400),
    garantia_marcada_at: new Date().toISOString(),
    control_humano: true,
    requiere_humano: true,
    actualizado: new Date(),
  });
  if (error) return { error: error.message };
  console.log("[garantía] chat etiquetado y pasado a asesora:", telefono, "| compró aquí:", comproAqui);
  return {
    ok: true,
    compro_en_hondasur: comproAqui,
    nota: "Caso de garantía registrado y pasado a una asesora. Despídete en UNA frase amable diciéndole que una asesora revisará su caso y le escribirá por este mismo chat en horario de atención. NO agendes cita, NO prometas que la garantía será aprobada ni des diagnósticos.",
  };
}

// NUEVO — Registra el canal (instagram / facebook) y el nombre de perfil de una conversación.
// `obtenerNombre` es una función async que consulta el nombre en Meta solo si aún no lo tenemos.
export async function registrarCanal(clave, canal, obtenerNombre) {
  if (!USAR_SUPABASE) return;
  try {
    const { data } = await supabase
      .from("conversaciones").select("canal, nombre, es_lead, lead_etapa").eq("telefono", clave).maybeSingle();
    const cambios = {};
    if (!data || data.canal !== canal) cambios.canal = canal;
    // Quien escribe por Instagram/Facebook aparece en el embudo como "Nuevo", pero NO es potencial (⭐)
    // hasta que dé señales reales: cuotas + datos, visita, estudio de crédito, lista de espera o bono.
    if (!data?.lead_etapa) cambios.lead_etapa = "Nuevo";
    if (!data?.nombre && typeof obtenerNombre === "function") {
      const n = await obtenerNombre();
      if (n) cambios.nombre = n;
    }
    if (Object.keys(cambios).length) {
      await supabase.from("conversaciones").upsert({ telefono: clave, ...cambios });
    }
  } catch (e) {
    console.error("[memoria] registrarCanal:", e?.message);
  }
}

// NUEVO — Origen por anuncio pagado (Instagram/Facebook Ads): se guarda en la conversación
// para que el agente sepa de qué moto viene el cliente durante toda la charla.
export async function guardarAnuncio(clave, anuncio) {
  if (!USAR_SUPABASE || !anuncio) return;
  try {
    const texto = [anuncio.titulo, anuncio.ref ? "ref:" + anuncio.ref : null, anuncio.ad_id ? "ad:" + anuncio.ad_id : null].filter(Boolean).join(" · ").slice(0, 300);
    if (!texto) return;
    await supabase.from("conversaciones").upsert({ telefono: clave, anuncio: texto, anuncio_at: new Date().toISOString() });
    console.log("[anuncio]", clave, "→", texto);
  } catch (e) { console.error("[memoria] guardarAnuncio:", e?.message); }
}
// Memoria de anuncios: id del anuncio → modelo. Se aprende la primera vez que un anuncio llega con título
// reconocible, y sirve cuando Meta manda el mismo anuncio sin título (solo el id). Se guarda en
// cotizador_datos (clave "anuncios_modelos") para que no se pierda al reiniciar.
let cacheAnuncios = { hasta: 0, mapa: null };
async function mapaAnuncios() {
  if (cacheAnuncios.mapa && Date.now() < cacheAnuncios.hasta) return cacheAnuncios.mapa;
  let mapa = {};
  try {
    const { data } = await supabase.from("cotizador_datos").select("valor").eq("clave", "anuncios_modelos").maybeSingle();
    mapa = (data && data.valor) || {};
  } catch {}
  cacheAnuncios = { hasta: Date.now() + 5 * 60 * 1000, mapa };
  return mapa;
}
export async function modeloPorAnuncio(adId) {
  if (!USAR_SUPABASE || !adId) return null;
  const mapa = await mapaAnuncios();
  return mapa[String(adId)] || null;
}
export async function recordarModeloAnuncio(adId, modelo) {
  if (!USAR_SUPABASE || !adId || !modelo) return;
  try {
    const mapa = await mapaAnuncios();
    if (mapa[String(adId)] === modelo) return;
    mapa[String(adId)] = modelo;
    await supabase.from("cotizador_datos").upsert({ clave: "anuncios_modelos", valor: mapa, actualizado: new Date().toISOString() });
    console.log("[anuncio] aprendido:", adId, "→", modelo);
  } catch (e) { console.warn("[anuncio] no se pudo recordar:", e?.message); }
}

export async function contextoConversacion(telefono) {
  if (!USAR_SUPABASE) return {};
  const { data } = await supabase.from("conversaciones").select("anuncio, anuncio_at, celular_vinculado, nombre").eq("telefono", telefono).maybeSingle();
  return data || {};
}


// ── Gestión del lead (embudo): registra lo que hizo el agente y avanza la etapa ──
// accion: "cotizo" | "cuotas" | "cita" | "lista_espera" | "celular" | "seguimiento" | "lead"
const ETAPA_POR_ACCION = { cotizo: "Cotizado", cuotas: "Cotizado", bono: "Cotizado", seguimiento: "En seguimiento", visita: "Cita en local", estudio: "En estudio de crédito" };
// Señales de interés REAL: estas acciones convierten al cliente en potencial aunque el agente no lo haya marcado
// Señales FUERTES (una sola basta): agendó visita, pidió estudio de crédito, lista de espera o recibió bono (todas implican datos).
const ACCIONES_FUERTES = new Set(["visita", "estudio", "lista_espera", "bono"]);
// Señales MEDIAS: solo convierten en potencial cuando se combinan dos distintas (ej. pidió cuotas Y dio su celular/nombre,
// o pidió cuotas Y el agente lo marcó por interés explícito).
const ACCIONES_MEDIAS = new Set(["cuotas", "celular", "lead"]);
const ORDEN_ETAPA = { "Nuevo": 0, "Cotizado": 1, "En seguimiento": 2, "Cita en local": 3, "En estudio de crédito": 4, "Vendido": 5, "Perdido": 6 };
// Moto de interés: se anota la primera vez que el cliente cotiza (si no tenía) para que el embudo y los filtros
// por moto no queden "sin moto". No pisa una moto ya anotada (esa la cambia el agente con marcar_cliente_potencial).
export async function anotarMotoInteres(clave, modelo) {
  if (!USAR_SUPABASE || !clave || !modelo) return;
  try {
    const { data } = await supabase.from("conversaciones").select("lead_moto").eq("telefono", clave).maybeSingle();
    if (data?.lead_moto) return;
    await supabase.from("conversaciones").upsert({ telefono: clave, lead_moto: String(modelo).slice(0, 80) });
  } catch (e) { console.warn("[lead] no se pudo anotar la moto:", e?.message); }
}

export async function registrarAccionLead(clave, accion, detalle) {
  if (!USAR_SUPABASE || !clave) return;
  try {
    const { data } = await supabase.from("conversaciones").select("lead_acciones, es_lead, lead_etapa").eq("telefono", clave).maybeSingle();
    const lista = Array.isArray(data?.lead_acciones) ? data.lead_acciones : [];
    lista.push({ a: accion, d: detalle ? String(detalle).slice(0, 60) : undefined, at: new Date().toISOString() });
    const cambios = { telefono: clave, lead_acciones: lista.slice(-40) };
    const nueva = ETAPA_POR_ACCION[accion];
    const actual = data?.lead_etapa || "Nuevo";
    let esLead = !!data?.es_lead;
    const medias = new Set(lista.filter((x) => ACCIONES_MEDIAS.has(x.a)).map((x) => x.a));
    if (!esLead && (ACCIONES_FUERTES.has(accion) || medias.size >= 2)) { esLead = true; cambios.es_lead = true; cambios.lead_marcado_at = new Date().toISOString(); }
    if (esLead && nueva && (ORDEN_ETAPA[actual] ?? 0) < ORDEN_ETAPA[nueva]) cambios.lead_etapa = nueva;
    await supabase.from("conversaciones").upsert(cambios);
  } catch (e) { console.warn("[lead] no se pudo registrar acción:", e.message); }
}
