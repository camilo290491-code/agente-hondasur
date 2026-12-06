// ventas.js — Herramientas de VENTA del agente:
//   • simular_credito       → cuotas ESTIMADAS a varios plazos (nunca revela la tasa)
//   • anotar_lista_espera   → apunta al cliente en la lista de espera de un modelo (ej. XR 190L)
//   • guardar_celular_cliente → guarda el celular de un cliente de Instagram/Facebook y lo
//                                enlaza con su chat de WhatsApp si existe
import { createClient } from "@supabase/supabase-js";
import { canalDe, esMeta } from "./meta.js";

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
    "Anota al cliente en la LISTA DE ESPERA de un modelo que no hay disponible de inmediato (el catálogo lo indica con lista_espera). Úsala SOLO cuando ya tengas los cuatro datos: nombre completo, número de cédula, celular y color de interés. Pídelos en UN solo mensaje si faltan.",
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
  await sb.from("conversaciones").upsert({ telefono: clave, es_lead: true, lead_etapa: "En gestión", lead_moto: fila.modelo, lead_resumen: `Lista de espera ${fila.modelo} · color ${fila.color}`, lead_marcado_at: new Date().toISOString(), ...(fila.nombre ? { nombre: fila.nombre } : {}) });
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
  console.log("[ventas] celular guardado", clave, "→", cel, enlazado ? "(enlazado con WhatsApp)" : "");
  return { ok: true, celular: cel, enlazado_con_whatsapp: enlazado, nota: "Celular guardado. Confírmalo al cliente en una frase corta y sigue con lo que estaban hablando." };
}
