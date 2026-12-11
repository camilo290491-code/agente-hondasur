// ventas.js — Herramientas de VENTA del agente:
//   • simular_credito       → cuotas ESTIMADAS a varios plazos (nunca revela la tasa)
//   • anotar_lista_espera   → apunta al cliente en la lista de espera de un modelo (ej. XR 190L)
//   • guardar_celular_cliente → guarda el celular de un cliente de Instagram/Facebook y lo
//                                enlaza con su chat de WhatsApp si existe
import { createClient } from "@supabase/supabase-js";
import { canalDe, esMeta } from "./meta.js";
import { normalizarHora } from "./tallernet.js";
import { enviarWhatsAppPlantilla } from "./whatsapp.js";

const sb =
  process.env.SUPABASE_URL && process.env.SUPABASE_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY)
    : null;

const TASA_DEFECTO = 2.13; // % mensual, igual que el cotizador de Honda Sur Central
const PLAZOS = [12, 24, 36, 48];
const cop = (n) => "$" + Math.round(Number(n || 0)).toLocaleString("es-CO");

async function tasaMensual() {
  try {
    const { data } = await sb.from("cotizador_datos").select("valor").eq("clave", "cotizador").maybeSingle();
    const t = Number(data?.valor?.tasa_mv);
    return t > 0 ? t : TASA_DEFECTO;
  } catch {
    return TASA_DEFECTO;
  }
}
function cuota(capital, tasaPct, plazo) {
  const i = tasaPct / 100;
  return Math.round((capital * i) / (1 - Math.pow(1 + i, -plazo)) / 1000) * 1000; // redondeada a miles
}

function normalizarCelular(c) {
  let d = String(c || "").replace(/\D/g, "");
  if (d.length === 10 && d.startsWith("3")) d = "57" + d;
  return /^57 ?3\d{9}$/.test(d) || /^573\d{9}$/.test(d) ? d : null;
}

// ─────────────────────────────────────────────────────────────
export const HERRAMIENTA_SIMULAR = {
  name: "simular_credito",
  description:
    "Calcula cuotas mensuales ESTIMADAS para financiar una moto, a 12, 24, 36 y 48 meses. Úsala cuando el cliente pregunte por financiación, cuotas, 'cómo quedaría el crédito' o 'cuánto pagaría al mes'. Pásale el total listo para rodar (precio con promoción + papeles) que devolvió consultar_motos_disponibles y la cuota inicial que el cliente diga (si no dice, usa el 20% del total y dilo como ejemplo). La respuesta trae SOLO cuotas: NUNCA le digas al cliente la tasa de interés ni la calcules tú.",
  input_schema: {
    type: "object",
    properties: {
      modelo: { type: "string", description: "Modelo de la moto" },
      total: { type: "number", description: "Total listo para rodar (precio + papeles), en pesos" },
      inicial: { type: "number", description: "Cuota inicial en pesos. Si el cliente no la dijo, usa el 20% del total." },
    },
    required: ["total"],
  },
};

export const HERRAMIENTA_LISTA_ESPERA = {
  name: "anotar_lista_espera",
  description:
    "Anota al cliente en la LISTA DE ESPERA de un modelo que no hay disponible de inmediato (el catálogo lo indica con lista_espera; también la CB 125 HORNET, que se pide por encargo y tarda unos 15 días). Úsala SOLO cuando ya tengas los cuatro datos: nombre completo, número de cédula, celular y color de interés. Pídelos en UN solo mensaje si faltan.",
  input_schema: {
    type: "object",
    properties: {
      modelo: { type: "string", description: "Modelo, ej. XR 190L" },
      nombre: { type: "string", description: "Nombre completo del cliente" },
      cedula: { type: "string", description: "Número de cédula, solo dígitos" },
      celular: { type: "string", description: "Celular de contacto (10 dígitos, empieza por 3)" },
      color: { type: "string", description: "Color de interés" },
    },
    required: ["modelo", "nombre", "cedula", "celular", "color"],
  },
};

export const HERRAMIENTA_CELULAR = {
  name: "guardar_celular_cliente",
  description:
    "Guarda el número de celular que el cliente te dio en el chat (para que el equipo pueda contactarlo y para unir su chat de Instagram/Facebook con su WhatsApp). Úsala apenas el cliente escriba su celular, en cualquier contexto. Es un registro interno: no le anuncies nada al cliente, solo confirma el número con naturalidad.",
  input_schema: {
    type: "object",
    properties: {
      celular: { type: "string", description: "Celular como lo escribió el cliente" },
      nombre: { type: "string", description: "Nombre del cliente si lo dio" },
    },
    required: ["celular"],
  },
};

// ─────────────────────────────────────────────────────────────
export async function simularCredito(input) {
  const total = Number(input.total || 0);
  if (!(total > 0)) return { error: "Necesito el total de la moto (precio + papeles)." };
  const inicial = Number(input.inicial) >= 0 && input.inicial != null ? Number(input.inicial) : Math.round(total * 0.2 / 100000) * 100000;
  const capital = total - inicial;
  if (capital <= 0) return { error: "La cuota inicial no puede ser igual o mayor al total." };
  const tasa = await tasaMensual();
  const planes = PLAZOS.map((p) => ({ plazo_meses: p, cuota_estimada: cuota(capital, tasa, p) }));
  return {
    modelo: input.modelo || null,
    total_listo_para_rodar: total,
    cuota_inicial: inicial,
    valor_a_financiar: capital,
    planes,
    texto_sugerido:
      `Con una inicial de ${cop(inicial)}, financiando ${cop(capital)}, la cuota quedaría aproximadamente así: ` +
      planes.map((x) => `${x.plazo_meses} meses: ${cop(x.cuota_estimada)}`).join(" · ") +
      `. Son valores estimados; la cuota final depende del estudio de crédito y del perfil de cada cliente.`,
    nota:
      "Preséntalo como ESTIMADO. Di que HondaSur tiene financiación propia y también con bancos, y que la aprobación y condiciones dependen del perfil de riesgo del cliente. NUNCA menciones la tasa de interés, ni porcentajes, ni el costo total del crédito. Si el cliente pregunta la tasa, dile que se la explican en el estudio de crédito en el almacén. Si quiere avanzar, pide su nombre y márcalo con marcar_cliente_potencial.",
  };
}

export async function anotarListaEspera(clave, input) {
  if (!sb) return { error: "Sin base de datos." };
  const cel = normalizarCelular(input.celular);
  if (!cel) return { error: "El celular no es válido: debe tener 10 dígitos y empezar por 3. Pídeselo de nuevo." };
  const ced = String(input.cedula || "").replace(/\D/g, "");
  if (ced.length < 6) return { error: "La cédula no parece válida. Pídesela de nuevo (solo números)." };
  const fila = {
    modelo: String(input.modelo || "").trim(),
    nombre: String(input.nombre || "").trim(),
    cedula: ced,
    celular: cel,
    color: String(input.color || "").trim(),
    canal: canalDe(clave),
    clave_chat: clave,
  };
  // Evitar duplicados: misma cédula y mismo modelo en espera
  const { data: ya } = await sb.from("lista_espera").select("id, created_at").eq("cedula", ced).ilike("modelo", fila.modelo).eq("estado", "EN ESPERA").maybeSingle();
  if (ya) {
    return { ok: true, ya_estaba: true, desde: ya.created_at, nota: "Este cliente YA estaba en la lista de espera de ese modelo. Díselo con amabilidad y confirma que su puesto sigue vigente." };
  }
  const { data, error } = await sb.from("lista_espera").insert(fila).select("id").single();
  if (error) return { error: error.message };
  // De paso: guardar el celular en la conversación y marcar potencial
  await guardarCelular(clave, { celular: cel, nombre: fila.nombre });
  await sb.from("conversaciones").upsert({ telefono: clave, es_lead: true, lead_etapa: "Cotizado", lead_moto: fila.modelo, lead_resumen: `Lista de espera ${fila.modelo} · color ${fila.color}`, lead_marcado_at: new Date().toISOString(), ...(fila.nombre ? { nombre: fila.nombre } : {}) });
  return {
    ok: true,
    numero_en_lista: data.id,
    nota: "Quedó anotado. Confírmale al cliente que está en la lista de espera, el modelo y el color, y que el equipo le avisará por este chat o al celular cuando haya disponibilidad. NO prometas una fecha exacta.",
  };
}

export async function guardarCelular(clave, input) {
  if (!sb) return { error: "Sin base de datos." };
  const cel = normalizarCelular(input.celular);
  if (!cel) return { error: "El celular no es válido: debe tener 10 dígitos y empezar por 3. Pídeselo de nuevo con amabilidad." };
  const cambios = { telefono: clave, celular_vinculado: cel };
  if (input.nombre) {
    const { data } = await sb.from("conversaciones").select("nombre").eq("telefono", clave).maybeSingle();
    if (!data?.nombre) cambios.nombre = String(input.nombre).trim();
  }
  await sb.from("conversaciones").upsert(cambios);
  // ¿Existe un chat de WhatsApp con ese número? Enlazarlos en los dos sentidos
  let enlazado = false;
  if (esMeta(clave)) {
    const { data: wa } = await sb.from("conversaciones").select("telefono").eq("telefono", cel).maybeSingle();
    const { count } = await sb.from("mensajes").select("id", { count: "exact", head: true }).eq("telefono", cel);
    if (wa || (count || 0) > 0) {
      await sb.from("conversaciones").upsert({ telefono: cel, instagram_vinculado: clave });
      enlazado = true;
    }
  }
  // Cliente de Instagram/Facebook con moto de interés: entra al seguimiento automático por WhatsApp
  // (primer toque a los 3 días, luego cada 7, máximo 3), porque por Instagram no se le puede escribir después de 24 h.
  if (esMeta(clave)) {
    try {
      const { data: conv } = await sb.from("conversaciones").select("lead_moto, lead_etapa, nombre").eq("telefono", clave).maybeSingle();
      const { data: ya } = await sb.from("seguimientos_cotizacion").select("id").eq("telefono", cel).eq("estado", "ACTIVO").limit(1);
      if (!(ya && ya.length) && conv && conv.lead_etapa !== "Vendido" && conv.lead_etapa !== "Perdido") {
        const hoy = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota" }).format(new Date());
        const en3 = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota" }).format(new Date(Date.now() + 3 * 86400000));
        await sb.from("seguimientos_cotizacion").insert({
          prospecto_id: "IG-" + clave + "-" + Date.now(), telefono: cel, nombre: input.nombre || conv.nombre || "",
          moto: conv.lead_moto ? "la " + conv.lead_moto : "la moto que cotizaste", intentos: 0, proximo: en3, estado: "ACTIVO", cotizado_el: hoy,
        });
        console.log("[ventas] seguimiento por WhatsApp programado para cliente de", canalDe(clave), cel);
      }
    } catch (e) { console.warn("[ventas] no se pudo programar seguimiento:", e?.message); }
  }
  console.log("[ventas] celular guardado", clave, "→", cel, enlazado ? "(enlazado con WhatsApp)" : "");
  return { ok: true, celular: cel, enlazado_con_whatsapp: enlazado, nota: "Celular guardado. Confírmalo al cliente en una frase corta y sigue con lo que estaban hablando." };
}


// ─────────────────────────────────────────────────────────────
// CIERRE DE VENTA 1 — Cita en el local (ver la moto con un asesor)
// ─────────────────────────────────────────────────────────────
export const HERRAMIENTA_VISITA = {
  name: "agendar_visita_local",
  description:
    "Registra que el cliente VA A VENIR AL LOCAL de HondaSur a ver la moto (NO es cita de taller; no hay prueba de manejo). Úsala SIEMPRE que el cliente diga que va a ir, pasar, visitar o conocer la moto en el almacén: primero pídele día y hora (y nombre y celular si no los tienes); si no quiere fijar hora o dice 'paso cualquier día', regístralo IGUAL con los datos que tengas (fecha u hora pueden ir vacías). Horario: lunes a jueves 9:00-17:30, viernes 9:00-17:00, sábados 9:00-13:00, domingos cerrado. Después confírmale la dirección (Cra. 50 #125 Sur-104, Caldas) y, si dio hora, dile que le recordaremos por WhatsApp.",
  input_schema: {
    type: "object",
    properties: {
      fecha: { type: "string", description: "Fecha YYYY-MM-DD si la dio; vacío si no la fijó" },
      hora: { type: "string", description: "Hora como la dijo el cliente (10, 10 am, 3 de la tarde, 9:30); vacío si no la fijó" },
      nombre: { type: "string", description: "Nombre del cliente si lo dio" },
      celular: { type: "string", description: "Celular del cliente (10 dígitos) si lo dio" },
      modelo: { type: "string", description: "Moto que viene a ver" },
    },
    required: ["modelo"],
  },
};

const HORARIO_LOCAL = { 1: ["09:00", "17:30"], 2: ["09:00", "17:30"], 3: ["09:00", "17:30"], 4: ["09:00", "17:30"], 5: ["09:00", "17:00"], 6: ["09:00", "13:00"], 0: null };
function diaSemanaCol(fechaISO) {
  // día de la semana (0=domingo) de una fecha YYYY-MM-DD, sin líos de zona horaria
  const [y, m, d] = String(fechaISO).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}
function hoyColombia() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota" }).format(new Date());
}

export async function agendarVisitaLocal(clave, input) {
  if (!sb) return { error: "Sin base de datos." };
  let fecha = String(input.fecha || "").slice(0, 10) || null;
  if (fecha && !/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return { error: "La fecha debe ser YYYY-MM-DD." };
  if (fecha && fecha < hoyColombia()) return { error: "Esa fecha ya pasó. Pide una fecha de hoy en adelante." };
  let hora = input.hora ? normalizarHora(input.hora) : null;
  if (input.hora && !hora) return { error: "No entendí la hora. Pídela de nuevo (ej. 10, 10 am, 3 de la tarde)." };
  if (fecha) {
    const rango = HORARIO_LOCAL[diaSemanaCol(fecha)];
    if (!rango) return { error: "Los domingos el local está cerrado. Ofrece otro día." };
    if (hora && (hora < rango[0] || hora > rango[1])) return { error: `Ese día atendemos de ${rango[0]} a ${rango[1]}. Ofrece una hora dentro de ese horario.` };
  }
  // Celular: el que dio, o el del chat si es WhatsApp
  const cel = normalizarCelular(input.celular) || (!esMeta(clave) ? normalizarCelular(clave) : null);
  if (input.celular && !normalizarCelular(input.celular)) return { error: "El celular no es válido: debe tener 10 dígitos y empezar por 3. Pídeselo de nuevo." };
  const fila = {
    fecha, hora,
    nombre: String(input.nombre || "").trim(),
    celular: cel,
    modelo: String(input.modelo || "").trim(),
    canal: canalDe(clave),
    clave_chat: clave,
  };
  const { data: ya } = await sb.from("visitas_local").select("id, fecha, hora").eq("clave_chat", clave).eq("estado", "PROGRAMADA").or("fecha.is.null,fecha.gte." + hoyColombia()).limit(1).maybeSingle();
  if (ya) {
    await sb.from("visitas_local").update({ fecha, hora, modelo: fila.modelo, nombre: fila.nombre || undefined, celular: cel || undefined }).eq("id", ya.id);
  } else {
    const { error } = await sb.from("visitas_local").insert(fila);
    if (error) return { error: error.message };
  }
  if (cel && esMeta(clave)) await guardarCelular(clave, { celular: cel, nombre: fila.nombre });
  const cuando = fecha ? `${fecha}${hora ? " " + hora : " (hora por confirmar)"}` : "fecha por confirmar";
  await sb.from("conversaciones").upsert({ telefono: clave, es_lead: true, lead_etapa: "Cita en local", lead_moto: fila.modelo, lead_resumen: `Viene al local: ${cuando} · ${fila.modelo}`, lead_marcado_at: new Date().toISOString(), ...(fila.nombre ? { nombre: fila.nombre } : {}) });
  return {
    ok: true, fecha, hora, reprogramada: !!ya,
    nota: fecha && hora
      ? "Cita agendada. Confírmale al cliente el día y la hora en palabras (ej. 'el martes 9 a las 10 de la mañana'), la dirección Cra. 50 #125 Sur-104 en Caldas, y dile que ese día le recordamos por WhatsApp. Si quiere traer la cédula para adelantar el estudio de crédito, mejor."
      : "Visita registrada sin " + (fecha ? "hora" : "fecha") + " fija. Confírmale la dirección (Cra. 50 #125 Sur-104, Caldas) y el horario, y dile que cuando sepa el día te avise para apartarle un asesor. No insistas más de una vez.",
  };
}

// ─────────────────────────────────────────────────────────────
// CIERRE DE VENTA 2 — Estudio de crédito (pre-solicitud por chat)
// ─────────────────────────────────────────────────────────────
export const HERRAMIENTA_ESTUDIO = {
  name: "iniciar_estudio_credito",
  description:
    "Registra la SOLICITUD DE ESTUDIO DE CRÉDITO de un cliente que quiere financiar la moto. Úsala solo cuando el cliente diga que quiere que le estudien el crédito y te haya dado: nombre completo, cédula, celular, moto, a qué se dedica (empleado, independiente, pensionado…) y una inicial aproximada si la tiene. Es un registro interno para que el equipo de crédito lo revise; NO prometas aprobación ni digas tasas.",
  input_schema: {
    type: "object",
    properties: {
      nombre: { type: "string" },
      cedula: { type: "string" },
      celular: { type: "string" },
      modelo: { type: "string", description: "Moto que quiere financiar" },
      ocupacion: { type: "string", description: "Empleado, independiente, pensionado, etc." },
      inicial: { type: "number", description: "Inicial aproximada en pesos, si la dijo" },
      nota: { type: "string", description: "Cualquier dato útil que haya dado (antigüedad laboral, ciudad, si tiene fiador…)" },
    },
    required: ["nombre", "cedula", "celular", "modelo", "ocupacion"],
  },
};

export async function iniciarEstudioCredito(clave, input) {
  if (!sb) return { error: "Sin base de datos." };
  const cel = normalizarCelular(input.celular);
  if (!cel) return { error: "El celular no es válido: debe tener 10 dígitos y empezar por 3. Pídeselo de nuevo." };
  const ced = String(input.cedula || "").replace(/\D/g, "");
  if (ced.length < 6) return { error: "La cédula no parece válida. Pídesela de nuevo (solo números)." };
  const fila = {
    nombre: String(input.nombre || "").trim(), cedula: ced, celular: cel,
    modelo: String(input.modelo || "").trim(), ocupacion: String(input.ocupacion || "").trim(),
    inicial: input.inicial ? Math.round(Number(input.inicial)) : null,
    nota: input.nota ? String(input.nota).slice(0, 300) : null,
    canal: canalDe(clave), clave_chat: clave,
  };
  const { data: ya } = await sb.from("solicitudes_credito").select("id").eq("cedula", ced).eq("estado", "POR REVISAR").maybeSingle();
  if (ya) await sb.from("solicitudes_credito").update(fila).eq("id", ya.id);
  else { const { error } = await sb.from("solicitudes_credito").insert(fila); if (error) return { error: error.message }; }
  await guardarCelular(clave, { celular: cel, nombre: fila.nombre });
  await sb.from("conversaciones").upsert({ telefono: clave, es_lead: true, lead_etapa: "En estudio de crédito", lead_moto: fila.modelo, lead_resumen: `Estudio de crédito ${fila.modelo} · ${fila.ocupacion}`, lead_marcado_at: new Date().toISOString(), ...(fila.nombre ? { nombre: fila.nombre } : {}) });
  return {
    ok: true,
    nota: "Solicitud registrada. Dile al cliente que el equipo de crédito revisa su caso y le escribe por WhatsApp (en horario de atención) para confirmarle los documentos: cédula y soporte de ingresos (carta laboral, desprendibles o extractos). Aclara que la aprobación y las condiciones dependen del estudio. NO digas tasas ni prometas aprobación.",
  };
}

// ─────────────────────────────────────────────────────────────
// Recordatorio de la cita en el local: el mismo día, desde las 8 am Colombia.
// Primero intenta mensaje normal (ventana de 24 h); si falla, usa la plantilla
// recordatorio_cita (nombre, fecha, hora, servicio) ya aprobada para el taller.
// ─────────────────────────────────────────────────────────────
export function iniciarRecordatoriosVisitas(enviar) {
  if (!sb) return;
  const horaCol = () => Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Bogota", hour: "numeric", hour12: false }).format(new Date()));
  async function correr() {
    try {
      if (horaCol() < 8) return;
      const { data } = await sb.from("visitas_local").select("*").eq("estado", "PROGRAMADA").eq("fecha", hoyColombia()).eq("recordatorio_enviado", false).not("celular", "is", null).limit(50);
      for (const v of data || []) {
        const nombre = String(v.nombre || "").split(/\s+/)[0] || "";
        const texto = `Hola ${nombre} 👋 Te recordamos tu visita de hoy${v.hora ? " a las " + v.hora : ""} en HondaSur (Cra. 50 #125 Sur-104, Caldas) para ver la ${v.modelo}. Te esperamos 🏍 Si necesitas cambiar la hora, respóndenos por aquí.`;
        let ok = false;
        try { const r = await enviar(v.celular, texto); ok = r !== false && !(r && r.ok === false); } catch { ok = false; }
        if (!ok && v.celular) {
          const idioma = process.env.TEMPLATE_IDIOMA || "es_CO";
          const e = await enviarWhatsAppPlantilla(v.celular, process.env.TEMPLATE_RECORDATORIO || "recordatorio_cita", idioma, [v.nombre || "cliente", v.fecha, v.hora, "ver la " + v.modelo + " en el almacén"], []);
          ok = !!e.ok;
        }
        if (ok && v.clave_chat && esMeta(v.clave_chat)) { try { await enviar(v.clave_chat, texto); } catch {} }
        await sb.from("visitas_local").update({ recordatorio_enviado: true, recordatorio_at: new Date().toISOString(), recordatorio_ok: ok }).eq("id", v.id);
        if (ok) await sb.from("mensajes").insert({ telefono: v.celular, rol: "assistant", contenido: texto });
        console.log("[visitas] recordatorio", ok ? "enviado" : "FALLÓ", "→", v.nombre, v.hora);
      }
    } catch (e) { console.error("[visitas] recordatorios:", e?.message); }
  }
  correr();
  setInterval(correr, 15 * 60 * 1000);
  console.log("[visitas] recordatorios de citas en el local activos");
}
