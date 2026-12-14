// tallernet.js — Integración del agente con TallerNet (citas + aprobaciones).
// Requiere en Railway: TALLERNET_URL y TALLERNET_SERVICE_KEY (la sb_secret_ de TallerNet).
import { createClient } from "@supabase/supabase-js";
import { enviarWhatsApp, enviarWhatsAppBotones, enviarWhatsAppPlantilla } from "./whatsapp.js";

const TALLERNET_URL = process.env.TALLERNET_URL;
const TALLERNET_KEY = process.env.TALLERNET_SERVICE_KEY;

const taller =
  TALLERNET_URL && TALLERNET_KEY ? createClient(TALLERNET_URL, TALLERNET_KEY) : null;

if (!taller) {
  console.warn(
    "[tallernet] Sin TALLERNET_URL / TALLERNET_SERVICE_KEY: funciones de taller en modo apagado."
  );
}

const cop = (n) => "$" + Math.round(Number(n || 0)).toLocaleString("es-CO");

// Convierte lo que diga el cliente ("10", "10 am", "9 y media", "nueve y cuarto",
// "9:30", "9.30", "930", "a las 10 de la mañana") al formato HH:MM de la agenda.
const NUMEROS = { una: 1, uno: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, once: 11, doce: 12 };
// Nombres de las motos activas del catálogo (caché de 10 min): sirve para reconocer
// el modelo que menciona un anuncio ("XR150L", "cb 125f", "navi"...).
let cacheNombres = { hasta: 0, lista: [] };
export async function nombresCatalogo() {
  if (!taller) return [];
  if (Date.now() < cacheNombres.hasta) return cacheNombres.lista;
  try {
    const { data } = await taller.from("motos_catalogo").select("nombre").eq("activo", true).order("orden");
    cacheNombres = { hasta: Date.now() + 10 * 60 * 1000, lista: (data || []).map((m) => m.nombre).filter(Boolean) };
  } catch {}
  return cacheNombres.lista;
}
// Busca en un texto libre (título de anuncio, referencia) el modelo del catálogo que mejor coincide
export function modeloEnTexto(texto, nombres) {
  // Se quita la parte "ad:123" (el id del anuncio) para que sus dígitos no confundan
  const limpio = String(texto || "").toLowerCase().replace(/ad:\d+/g, " ").replace(/ref:[^\s·]+/g, (m) => m.replace(/[_\-]/g, " "));
  const palabras = limpio.split(/[^a-z0-9]+/).filter(Boolean);     // palabras sueltas: "hornet", "125", "dio"
  const pegado = palabras.join("");                                 // todo pegado: "hondaxr150llista..."
  if (!pegado) return null;
  let mejor = null;
  for (const n of nombres || []) {
    const tokens = n.toLowerCase().split(/[\s\-\.]+/).filter((x) => x && !/^(2|0|20|2\.0)$/.test(x));
    // Claves con número (xr150l, cb125f, nx190, xr150): se buscan en el texto pegado (el cliente escribe "xr 150", "XR150L", "xr-150")
    const conNumero = [tokens.join(""), tokens.slice(0, 2).join("")].filter((c) => c.length >= 4 && /\d/.test(c) && /[a-z]/.test(c));
    for (const c of conNumero) {
      if (pegado.includes(c) && (!mejor || c.length + 10 > mejor.len)) mejor = { nombre: n, len: c.length + 10 };
    }
    // Palabras de nombre (hornet, navi, dio, tornado, xblade, pcx): solo como PALABRA COMPLETA, nunca dentro de otra
    // (así "dio" no se confunde con "medio", "radio" o "descuento")
    for (const w of tokens.filter((x) => /^[a-z]+$/.test(x) && x.length >= 3)) {
      if (palabras.includes(w) && (!mejor || w.length > mejor.len)) mejor = { nombre: n, len: w.length };
    }
  }
  return mejor ? mejor.nombre : null;
}

export function normalizarHora(texto) {
  if (texto == null) return null;
  let t = String(texto).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").trim();
  t = t.replace(/\b(a las|a la|las|la|hora|horas|hrs|h)\b/g, " ").replace(/\s+/g, " ").trim();
  const pm = /\b(p\.?\s?m\.?|tarde|noche)\b/.test(t);
  const am = /\b(a\.?\s?m\.?|manana)\b/.test(t);
  t = t.replace(/\b(a\.?\s?m\.?|p\.?\s?m\.?|de la|de|manana|tarde|noche|en punto)\b/g, " ").replace(/\s+/g, " ").trim();
  // palabras → número
  t = t.replace(/\b([a-z]+)\b/g, (w) => (NUMEROS[w] != null ? String(NUMEROS[w]) : w));
  let h, m = 0;
  let r;
  if ((r = t.match(/^(\d{1,2})\s*[:.h]\s*(\d{2})$/))) { h = +r[1]; m = +r[2]; }
  else if ((r = t.match(/^(\d{1,2})\s*y\s*(media|30)$/))) { h = +r[1]; m = 30; }
  else if ((r = t.match(/^(\d{1,2})\s*y\s*(cuarto|15)$/))) { h = +r[1]; m = 15; }
  else if ((r = t.match(/^(\d{1,2})\s*y\s*(45|tres cuartos)$/))) { h = +r[1]; m = 45; }
  else if ((r = t.match(/^(\d{1,2})\s*menos\s*cuarto$/))) { h = +r[1] - 1; m = 45; }
  else if ((r = t.match(/^(\d{3,4})$/))) { const s = r[1].padStart(4, "0"); h = +s.slice(0, 2); m = +s.slice(2); }
  else if ((r = t.match(/^(\d{1,2})$/))) { h = +r[1]; }
  else return null;
  if (pm && h < 12) h += 12;
  if (am && h === 12) h = 0;
  if (!(h >= 0 && h <= 23) || !(m >= 0 && m <= 59)) return null;
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}

// "09:30" → "9:30 de la mañana" (para que el agente las ofrezca en palabras)
export function horaEnPalabras(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const suf = h < 12 ? "de la mañana" : "de la tarde";
  return `${h12}:${String(m).padStart(2, "0")} ${suf}`;
}

// La disponibilidad real (carriles, duración por servicio, tope del 85%) la
// calcula la función central web_horarios_disponibles en la base de TallerNet —
// la misma que usa la página web, así ambos canales ofrecen exactamente lo mismo.

// Tarifa hora y holgura vigentes (tabla config de TallerNet)
async function configTaller() {
  const { data } = await taller.from("config")
    .select("tarifa_hora, holgura_min").eq("id", 1).maybeSingle();
  return {
    tarifa: Number(data?.tarifa_hora || 80000),
    holgura: Number(data?.holgura_min ?? 15),
  };
}

// Busca un servicio activo por su código (ej. TAL-041)
async function servicioPorCodigo(codigo) {
  const { data } = await taller.from("servicios")
    .select("id, codigo, nombre, horas, minutos_agenda, carril, paga")
    .eq("activo", true).eq("codigo", String(codigo || "").trim().toUpperCase())
    .maybeSingle();
  return data || null;
}

// ============================================================
// PARTE 1 — Herramientas de Claude para citas del taller
// ============================================================

export const HERRAMIENTAS_TALLER = [
  {
    name: "consultar_servicios_taller",
    description:
      "Consulta el menú del taller HondaSur: las 5 opciones principales, las revisiones por kilometraje, los servicios especiales y el tarifario completo con precios calculados a la tarifa vigente. Úsala cuando el cliente pregunte por servicios del taller, precios de mantenimiento, o quiera agendar una cita.",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "consultar_disponibilidad_taller",
    description:
      "Consulta los horarios disponibles del taller para una fecha y un servicio específico (los cupos dependen del servicio: cada uno ocupa su propio tiempo y carril). Úsala SIEMPRE antes de proponer o confirmar una cita, con el código del servicio ya elegido.",
    input_schema: {
      type: "object",
      properties: {
        fecha: { type: "string", description: "Fecha en formato YYYY-MM-DD" },
        codigo_servicio: { type: "string", description: "Código del servicio, ej. TAL-041 (de consultar_servicios_taller)" },
      },
      required: ["fecha", "codigo_servicio"],
    },
  },
  {
    name: "agendar_cita_taller",
    description:
      "Agenda una cita en el taller HondaSur. Úsala SOLO cuando el cliente ya confirmó fecha, hora y servicio, y te dio su nombre, el modelo de la moto y el kilometraje actual. Después de agendar, confirma al cliente el número de cita, la fecha y la hora.",
    input_schema: {
      type: "object",
      properties: {
        fecha: { type: "string", description: "YYYY-MM-DD" },
        hora: { type: "string", description: "Hora elegida por el cliente, en formato 24h HH:MM (ej 09:30). Si el cliente dijo solo '10', '10 am' o '9 y media', conviértela tú: 10:00, 10:00, 09:30." },
        cliente: { type: "string", description: "Nombre del cliente" },
        codigo_servicio: { type: "string", description: "Código del servicio, ej. TAL-002" },
        modelo: { type: "string", description: "Modelo de la moto, ej. CB 125F, Dio, XR 150L" },
        kilometraje: { type: "number", description: "Kilometraje actual de la moto" },
        placa: { type: "string", description: "Placa de la moto (si la tiene a la mano)" },
        celular: { type: "string", description: "Número de celular del cliente. OBLIGATORIO cuando el chat es por Instagram o Facebook (ahí no conocemos su número); por WhatsApp no hace falta." },
      },
      required: ["fecha", "hora", "cliente", "codigo_servicio", "modelo", "kilometraje"],
    },
  },
  {
    name: "consultar_motos_disponibles",
    description:
      "Consulta el catálogo VIGENTE de motos de HondaSur: modelos disponibles con su precio actual, promociones del mes (precio rebajado o bonos), colores y características. Es la ÚNICA fuente válida de precios de motos. Úsala SIEMPRE que el cliente pregunte por una moto, un precio o una promoción.",
    input_schema: { type: "object", properties: {}, required: [] },
  },
  {
    name: "cancelar_cita_taller",
    description:
      "Cancela una cita existente del taller. Úsala cuando el cliente pida cancelar o reprogramar: primero cancela la cita anterior con su número y luego, si aplica, agenda la nueva con agendar_cita_taller.",
    input_schema: {
      type: "object",
      properties: {
        cita_numero: { type: "number", description: "Número de la cita a cancelar" },
      },
      required: ["cita_numero"],
    },
  },
];

// telefonoWa: el número de WhatsApp del cliente (lo inyecta agente.js automáticamente)
export async function ejecutarHerramientaTaller(nombre, input, telefonoWa) {
  if (!taller) return { error: "TallerNet no está configurado en el servidor." };

  try {
    if (nombre === "consultar_servicios_taller") {
      const { tarifa } = await configTaller();
      const { data, error } = await taller
        .from("servicios")
        .select("codigo, nombre, horas, paga, web_especial")
        .eq("activo", true)
        .not("codigo", "is", null)
        .order("codigo");
      if (error) return { error: error.message };
      const visibles = (data || []).filter((s) => !String(s.paga || "").startsWith("Interno"));
      const precioDe = (s) =>
        s.paga === "FANALCA" ? 0 : Math.round(Number(s.horas || 0) * tarifa);
      const item = (s) => ({
        codigo: s.codigo,
        nombre: s.nombre,
        precio: precioDe(s),
        ...(s.paga === "FANALCA" ? { garantia: "SIN COSTO por garantía Honda" } : {}),
      });
      return {
        tarifa_hora: tarifa,
        menu_principal: [
          { opcion: "Cambio de aceite", codigo: "TAL-041" },
          { opcion: "Revisión por kilometraje", nota: "pregunta el kilometraje y elige la revisión de la lista" },
          { opcion: "Mantenimiento general", codigo: "TAL-013", nota: "NUNCA des precio cerrado: se cotiza según el estado de la moto y se aprueba por WhatsApp" },
          { opcion: "Reparación o falla", codigo: "TAL-051", nota: "se agenda el diagnóstico; la reparación se cotiza al revisar la moto, sin comprometer precio" },
          { opcion: "Servicios especiales", nota: "usa la lista de especiales" },
        ],
        revisiones_por_km: visibles.filter((s) => /^TAL-0(0[1-9]|1[01])$/.test(s.codigo)).map(item),
        especiales: visibles.filter((s) => s.web_especial).map(item),
        todos_los_servicios: visibles.map(item),
        nota:
          "Ofrece el menú de 5 opciones, no la lista completa. Las revisiones de 1.000, 3.000 y 6.000 km son SIN COSTO por garantía Honda; después van cada 3.000 km (9.000, 12.000… hasta 30.000; por encima el ciclo se repite: 33.000 usa la de 3.000).",
      };
    }

    if (nombre === "consultar_disponibilidad_taller") {
      const serv = await servicioPorCodigo(input.codigo_servicio);
      if (!serv) return { error: "No encuentro el servicio " + input.codigo_servicio + ". Consulta primero consultar_servicios_taller." };
      const { data, error } = await taller.rpc("web_horarios_disponibles", {
        p_fecha: input.fecha,
        p_servicio_id: serv.id,
      });
      if (error) return { error: error.message };
      if (!data?.abierto) {
        return {
          fecha: input.fecha,
          hay_espacio: false,
          nota: "Ese día el taller está cerrado o la fecha ya pasó. Horario: L-J 9:00am-5:30pm, V 9:00am-5:00pm, S 9:00am-1:00pm, domingos cerrado.",
        };
      }
      const horarios = data.horarios || [];
      if (!horarios.length) {
        return {
          fecha: input.fecha,
          servicio: serv.nombre,
          hay_espacio: false,
          nota: "Ese día ya está lleno para este servicio. Ofrece otra fecha cercana.",
        };
      }
      return {
        fecha: input.fecha,
        servicio: serv.nombre,
        hay_espacio: true,
        horarios_disponibles: horarios,
        horarios_en_palabras: horarios.map(horaEnPalabras),
        nota:
          "Ofrécele al cliente estos horarios escritos en palabras (ej: '9:00, 9:30 o 10:00 de la mañana'). " +
          "Si el cliente responde solo un número ('10', '9 y media', 'a las 9'), eso ES la hora elegida: no le pidas que la repita; " +
          "conviértela tú al formato 24h (10 → 10:00, 9 y media → 09:30) y agenda. No le menciones cuánto dura el servicio.",
      };
    }

    if (nombre === "agendar_cita_taller") {
      const serv = await servicioPorCodigo(input.codigo_servicio);
      if (!serv) return { error: "Servicio no válido: " + input.codigo_servicio };
      // Revalidar que la hora siga disponible (mismos cupos que la página web)
      const { data: disp } = await taller.rpc("web_horarios_disponibles", {
        p_fecha: input.fecha,
        p_servicio_id: serv.id,
      });
      const horarios = disp?.horarios || [];
      const horaNorm = normalizarHora(input.hora);
      if (!disp?.abierto || !horaNorm || !horarios.includes(horaNorm)) {
        return {
          error: horaNorm
            ? `El horario ${horaNorm} no está disponible ese día.`
            : `No entendí la hora "${input.hora}". Pídele al cliente que confirme una de las horas disponibles.`,
          horarios_disponibles: horarios,
          horarios_en_palabras: horarios.map(horaEnPalabras),
          nota: "Ofrécele al cliente los horarios que sí están disponibles.",
        };
      }
      input.hora = horaNorm;
      // Teléfono de la cita: el de WhatsApp si el chat es por WhatsApp; si es Instagram/Facebook, el celular que dio el cliente
      let telCita = /^\d{10,13}$/.test(String(telefonoWa || "")) ? telefonoWa : null;
      if (!telCita && input.celular) {
        let d = String(input.celular).replace(/\D/g, "");
        if (d.length === 10 && d.startsWith("3")) d = "57" + d;
        if (/^\d{10,13}$/.test(d)) telCita = d;
      }
      if (!telCita && !/^\d{10,13}$/.test(String(telefonoWa || ""))) {
        return { error: "Falta el número de celular del cliente. Pídeselo y vuelve a agendar con el campo celular." };
      }
      const { holgura } = await configTaller();
      const { data, error } = await taller
        .from("citas")
        .insert({
          fecha: input.fecha,
          hora_inicio: input.hora,
          cliente: input.cliente,
          telefono: telCita,
          placa: (input.placa || "").toUpperCase() || null,
          servicio_id: serv.id,
          estado: "Agendada",
          origen: "whatsapp",
          modelo: input.modelo || null,
          kilometraje: Number.isFinite(Number(input.kilometraje)) ? Math.round(Number(input.kilometraje)) : null,
          duracion_min: Number(serv.minutos_agenda || 60) + holgura,
        })
        .select("id")
        .single();
      if (error) return { error: error.message };
      return {
        ok: true,
        cita_numero: data.id,
        detalle: `Cita #${data.id} (${serv.nombre}) agendada para el ${input.fecha} a las ${input.hora}.`,
      };
    }

    if (nombre === "consultar_motos_disponibles") {
      const { data, error } = await taller
        .from("motos_catalogo")
        .select("nombre, categoria, precio, precio_promo, promo_texto, precio_papeles, bono_soat, colores, caracteristicas, lista_espera, espera_meses")
        .eq("activo", true)
        .order("orden");
      if (error) return { error: error.message };
      const motos = (data || []).map((m) => {
        const base = m.precio_promo ? Number(m.precio_promo) : (m.precio ? Number(m.precio) : null);
        const papBruto = m.precio_papeles ? Number(m.precio_papeles) : null;
        const soat = m.bono_soat ? Number(m.bono_soat) : 0;
        const pap = papBruto != null ? Math.max(0, papBruto - soat) : null;
        return {
        modelo: m.nombre,
        categoria: m.categoria || null,
        precio: m.precio ? Number(m.precio) : null,
        ...(pap != null ? { papeles: pap } : {}),
        ...(soat ? { bono_soat: soat, papeles_sin_bono: papBruto } : {}),
        ...(base && pap != null ? { total_listo_para_rodar: base + pap } : {}),
        ...(m.precio_promo ? { precio_promocion: Number(m.precio_promo) } : {}),
        ...(m.promo_texto ? { promo: m.promo_texto } : {}),
        ...(m.colores ? { colores: m.colores } : {}),
        ...(m.caracteristicas
          ? { caracteristicas: String(m.caracteristicas).split("\n").filter((l) => l.trim() && !l.trim().startsWith("#")).slice(0, 6) }
          : {}),
        ...(m.lista_espera ? { lista_espera: true, tiempo_espera: (m.espera_meses ? `aprox. ${m.espera_meses} meses` : "por confirmar") } : {}),
      };});
      return {
        motos,
        nota:
          "Precios de contado con IVA, catálogo vigente. Cotiza SIEMPRE los tres números: precio (con promoción si existe), papeles y total_listo_para_rodar. Si el modelo trae bono_soat, el campo papeles YA tiene el bono descontado: menciónalo como beneficio (ej. 'los papeles te quedan en X gracias al bono SOAT de −Y de este mes'). Si una moto tiene precio_promocion o promo, preséntala como oferta del mes. Si papeles no aparece en un modelo, da el precio y di que el valor exacto de papeles lo confirma un asesor. Si el modelo no aparece en el catálogo, dile que lo consultas con un asesor; no inventes precios. LISTA DE ESPERA: si un modelo trae lista_espera=true, no hay unidades de entrega inmediata: cotízalo normal, explica el tiempo_espera y ofrece anotarlo en la lista de espera pidiendo nombre completo, cédula, celular y color (herramienta anotar_lista_espera).",
      };
    }

    if (nombre === "cancelar_cita_taller") {
      const { error } = await taller
        .from("citas")
        .update({ estado: "Cancelada" })
        .eq("id", input.cita_numero);
      if (error) return { error: error.message };
      return { ok: true, detalle: "Cita #" + input.cita_numero + " cancelada." };
    }

    return { error: "herramienta desconocida: " + nombre };
  } catch (e) {
    return { error: String(e.message || e) };
  }
}

// ============================================================
// PARTE 2 — Aprobaciones de presupuesto por WhatsApp
// ============================================================

async function enviarAprobacion(ap) {
  const lineas = (ap.items || [])
    .map((it) => `• ${it.nombre} x${it.cant}: ${cop(it.cant * it.precio)}`)
    .join("\n");
  const cuerpo =
    `*HondaSur Taller* — Presupuesto para tu moto:\n\n` +
    `Mano de obra: ${cop(ap.mano_obra)}\n` +
    (lineas ? `Repuestos:\n${lineas}\n` : "") +
    `\n*Total: ${cop(ap.total)}*\n\n` +
    `¿Autorizas la reparación?`;

  let envio = await enviarWhatsAppBotones(ap.telefono, cuerpo, [
    { id: `APR_${ap.id}`, titulo: "✅ Aprobar" },
    { id: `RECH_${ap.id}`, titulo: "❌ Rechazar" },
  ]);
  let ok = envio.ok, msgId = envio.id;
  let via = "botones";

  // Si el envío directo falla de inmediato, se intenta con la PLANTILLA aprobada
  // por Meta. OJO: el fallo por ventana de 24h NO llega aquí sino después, como
  // "status failed" al webhook — eso lo maneja manejarEstadoWhatsApp más abajo.
  if (!ok) {
    const resumen = (
      `Mano de obra ${cop(ap.mano_obra)}` +
      ((ap.items || []).length
        ? ` | Repuestos: ` +
          ap.items.map((it) => `${it.nombre} x${it.cant} ${cop(it.cant * it.precio)}`).join(", ")
        : "") +
      ` | Total ${cop(ap.total)}`
    ).replace(/\s+/g, " ").slice(0, 900); // las plantillas no aceptan saltos de línea

    const e2 = await enviarWhatsAppPlantilla(
      ap.telefono,
      process.env.TEMPLATE_APROBACION || "aprobacion_taller",
      process.env.TEMPLATE_IDIOMA || "es_CO",
      [resumen],
      [`APR_${ap.id}`, `RECH_${ap.id}`]
    );
    ok = e2.ok; msgId = e2.id;
    via = "plantilla";
  }

  await taller
    .from("aprobaciones")
    .update(
      ok
        ? { estado: "ENVIADA", enviada_at: new Date().toISOString(),
            wa_message_id: msgId, error_detalle: "via=" + via }
        : { estado: "ERROR", error_detalle: "Falló el envío directo y por plantilla (¿plantilla aprobada en Meta?)" }
    )
    .eq("id", ap.id);
  console.log("[tallernet] aprobación", ap.id, ok ? "enviada vía " + via : "ERROR");
}

// Llamar UNA VEZ al arrancar el servidor.
export function iniciarEscuchaAprobaciones() {
  if (!taller) return;

  taller
    .channel("aprobaciones-nuevas")
    .on(
      "postgres_changes",
      { event: "INSERT", schema: "public", table: "aprobaciones" },
      (payload) => {
        if (payload.new?.estado === "POR ENVIAR") enviarAprobacion(payload.new);
      }
    )
    .subscribe((status) => console.log("[tallernet] realtime aprobaciones:", status));

  // Red de seguridad: cada 2 minutos revisa si quedó alguna sin enviar
  setInterval(async () => {
    const { data } = await taller
      .from("aprobaciones")
      .select("*")
      .eq("estado", "POR ENVIAR")
      .limit(5);
    for (const ap of data || []) await enviarAprobacion(ap);
  }, 120000);
  console.log("[tallernet] escucha de aprobaciones activa");
}

// ============================================================
// PARTE 3 — Recordatorios de cita (día anterior, ~5 pm Colombia)
// Requiere plantilla aprobada en Meta: "recordatorio_cita" con 4 variables.
// ============================================================

const HORA_RECORDATORIO = 17; // 5 pm hora Colombia

function fechaColombia(offsetDias = 0) {
  const d = new Date(Date.now() + offsetDias * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota" }).format(d);
}
function horaColombia() {
  return Number(
    new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Bogota",
      hour: "numeric",
      hour12: false,
    }).format(new Date())
  );
}

// Nombres de los servicios (caché 10 min). Se consultan aparte porque en la base del agente
// la tabla citas no tiene relación declarada con servicios y el join "servicios(nombre)" fallaba
// ("Could not find a relationship between 'citas' and 'servicios'"): por eso no salían recordatorios.
let cacheServicios = { hasta: 0, mapa: {} };
async function nombreServicio(id) {
  if (!id) return null;
  if (Date.now() > cacheServicios.hasta) {
    try {
      const { data } = await taller.from("servicios").select("id, nombre");
      cacheServicios = { hasta: Date.now() + 10 * 60 * 1000, mapa: Object.fromEntries((data || []).map((s) => [s.id, s.nombre])) };
    } catch {}
  }
  return cacheServicios.mapa[id] || null;
}
async function conServicio(citas) {
  const out = [];
  for (const c of citas || []) out.push({ ...c, servicios: { nombre: await nombreServicio(c.servicio_id) } });
  return out;
}

async function enviarRecordatoriosPendientes() {
  if (!taller) return;
  if (horaColombia() < HORA_RECORDATORIO) return; // solo desde las 5 pm

  const manana = fechaColombia(1);
  const { data, error } = await taller
    .from("citas")
    .select("id, cliente, telefono, fecha, hora_inicio, servicio_id")
    .eq("fecha", manana)
    .eq("estado", "Agendada")
    .is("recordatorio_enviado_at", null)
    .not("telefono", "is", null);
  if (error) {
    console.error("[tallernet] error consultando recordatorios:", error.message);
    return;
  }
  for (const c of await conServicio(data)) await enviarRecordatorioCita(c);
}

async function enviarRecordatorioCita(c) {
  const hora = c.hora_inicio ? String(c.hora_inicio).slice(0, 5) : "la hora acordada";
  const params = [c.cliente || "cliente", c.fecha, hora, c.servicios?.nombre || "tu servicio"];
  const plantilla = process.env.TEMPLATE_RECORDATORIO || "recordatorio_cita";
  const idioma = process.env.TEMPLATE_IDIOMA || "es_CO";

  // Con botones Confirmar/Reprogramar; si la plantilla aún no los tiene, reintenta sin botones.
  let e = await enviarWhatsAppPlantilla(c.telefono, plantilla, idioma, params,
    [`CONF_${c.id}`, `REPRO_${c.id}`]);
  if (!e.ok) e = await enviarWhatsAppPlantilla(c.telefono, plantilla, idioma, params, []);

  await taller
    .from("citas")
    .update(
      e.ok
        ? { recordatorio_enviado_at: new Date().toISOString(), recordatorio_solicitado: false }
        : { recordatorio_solicitado: false }
    )
    .eq("id", c.id);
  console.log("[tallernet] recordatorio cita #" + c.id, e.ok ? "enviado" : "FALLÓ");
}

// Avisos de "moto lista": el botón en TallerNet marca el registro y aquí se envía por plantilla.
async function enviarAvisosMotoLista() {
  if (!taller) return;
  const { data } = await taller
    .from("registros")
    .select("id, placa, cliente, telefono")
    .eq("aviso_listo_solicitado", true)
    .is("aviso_listo_enviado_at", null)
    .not("telefono", "is", null)
    .limit(10);
  for (const r of data || []) {
    const tel = String(r.telefono).replace(/\D/g, "");
    const e = await enviarWhatsAppPlantilla(
      tel,
      process.env.TEMPLATE_MOTO_LISTA || "moto_lista",
      process.env.TEMPLATE_IDIOMA || "es_CO",
      [r.cliente || "cliente", r.placa],
      []
    );
    await taller
      .from("registros")
      .update(
        e.ok
          ? { aviso_listo_enviado_at: new Date().toISOString(), aviso_listo_solicitado: false }
          : { aviso_listo_solicitado: false }
      )
      .eq("id", r.id);
    console.log("[tallernet] aviso moto lista", r.placa, e.ok ? "enviado" : "FALLÓ (¿plantilla moto_lista aprobada?)");
  }
}

export function iniciarAvisosMotoLista() {
  if (!taller) return;
  enviarAvisosMotoLista();
  setInterval(enviarAvisosMotoLista, 60 * 1000);
  taller
    .channel("avisos-moto-lista")
    .on("postgres_changes",
      { event: "UPDATE", schema: "public", table: "registros" },
      (p) => { if (p.new?.aviso_listo_solicitado) enviarAvisosMotoLista(); })
    .subscribe((s) => console.log("[tallernet] realtime registros:", s));
  console.log("[tallernet] avisos de moto lista activos");
}

// Recordatorios manuales: el botón "Enviar ya" de TallerNet marca la cita y aquí se envía al instante.
async function enviarRecordatoriosManuales() {
  if (!taller) return;
  const { data } = await taller
    .from("citas")
    .select("id, cliente, telefono, fecha, hora_inicio, servicio_id")
    .eq("recordatorio_solicitado", true)
    .not("telefono", "is", null)
    .limit(10);
  for (const c of await conServicio(data)) await enviarRecordatorioCita(c);
}

// Llamar UNA VEZ al arrancar: revisa cada 30 minutos.
export function iniciarRecordatoriosCitas() {
  if (!taller) return;
  enviarRecordatoriosPendientes();
  enviarRecordatoriosManuales();
  setInterval(enviarRecordatoriosPendientes, 30 * 60 * 1000);
  setInterval(enviarRecordatoriosManuales, 60 * 1000);
  taller
    .channel("recordatorios-manuales")
    .on("postgres_changes",
      { event: "UPDATE", schema: "public", table: "citas" },
      (payload) => { if (payload.new?.recordatorio_solicitado) enviarRecordatoriosManuales(); })
    .subscribe((s) => console.log("[tallernet] realtime citas:", s));
  console.log("[tallernet] recordatorios de citas activos (envío desde las " + HORA_RECORDATORIO + ":00 Colombia)");
}

// Maneja los avisos de estado de WhatsApp. Si un envío de aprobación FALLÓ
// (típico: cliente fuera de la ventana de 24h), reenvía por PLANTILLA.
export async function manejarEstadoWhatsApp(status) {
  if (!taller) return;
  if (status?.status !== "failed" || !status?.id) return;

  const { data: ap } = await taller
    .from("aprobaciones")
    .select("*")
    .eq("wa_message_id", status.id)
    .maybeSingle();
  if (!ap || ap.estado !== "ENVIADA") return;

  // Si ya fue por plantilla y aun así falló, es error definitivo.
  if ((ap.error_detalle || "").includes("via=plantilla")) {
    await taller.from("aprobaciones").update({
      estado: "ERROR",
      error_detalle: "La plantilla tampoco se entregó: " +
        JSON.stringify(status.errors || []).slice(0, 400),
    }).eq("id", ap.id);
    console.error("[tallernet] aprobación", ap.id, "falló también por plantilla");
    return;
  }

  console.log("[tallernet] entrega directa falló para aprobación", ap.id, "→ reenviando por plantilla");
  const resumen = (
    `Mano de obra ${cop(ap.mano_obra)}` +
    ((ap.items || []).length
      ? ` | Repuestos: ` +
        ap.items.map((it) => `${it.nombre} x${it.cant} ${cop(it.cant * it.precio)}`).join(", ")
      : "") +
    ` | Total ${cop(ap.total)}`
  ).replace(/\s+/g, " ").slice(0, 900);

  const e2 = await enviarWhatsAppPlantilla(
    ap.telefono,
    process.env.TEMPLATE_APROBACION || "aprobacion_taller",
    process.env.TEMPLATE_IDIOMA || "es_CO",
    [resumen],
    [`APR_${ap.id}`, `RECH_${ap.id}`]
  );
  await taller.from("aprobaciones").update(
    e2.ok
      ? { wa_message_id: e2.id, error_detalle: "via=plantilla", enviada_at: new Date().toISOString() }
      : { estado: "ERROR", error_detalle: "Reenvío por plantilla falló (¿nombre/idioma de la plantilla?)" }
  ).eq("id", ap.id);
  console.log("[tallernet] aprobación", ap.id, e2.ok ? "reenviada vía plantilla" : "ERROR en plantilla");
}

// Procesa Confirmar/Reprogramar del recordatorio de cita. Devuelve true si era eso.
export async function procesarConfirmacionCita(mensaje) {
  if (!taller) return false;
  const btnId =
    mensaje?.interactive?.button_reply?.id || mensaje?.button?.payload;
  if (!btnId || !/^(CONF|REPRO)_\d+$/.test(btnId)) return false;

  const confirma = btnId.startsWith("CONF_");
  const id = parseInt(btnId.split("_")[1]);
  const { data: cita } = await taller.from("citas").select("*").eq("id", id).maybeSingle();
  if (!cita) return false;

  if (confirma) {
    await taller.from("citas").update({ confirmada_at: new Date().toISOString() }).eq("id", id);
    await enviarWhatsApp(mensaje.from,
      "✅ ¡Gracias! Tu cita #" + id + " quedó confirmada para el " + cita.fecha +
      (cita.hora_inicio ? " a las " + String(cita.hora_inicio).slice(0,5) : "") + ". Te esperamos.");
  } else {
    await enviarWhatsApp(mensaje.from,
      "Claro, con gusto reprogramamos tu cita #" + id + " del " + cita.fecha +
      ". Cuéntame qué día y hora te sirven mejor y te muestro la disponibilidad.");
  }
  console.log("[tallernet] cita", id, confirma ? "CONFIRMADA" : "pidió reprogramar");
  return true;
}

// Procesa el toque de un botón de aprobación. Devuelve true si el mensaje era eso.
export async function procesarRespuestaAprobacion(mensaje) {
  if (!taller) return false;
  const btnId =
    mensaje?.interactive?.button_reply?.id || mensaje?.button?.payload;
  if (!btnId || !/^(APR|RECH)_\d+$/.test(btnId)) return false;

  const aprobado = btnId.startsWith("APR_");
  const id = parseInt(btnId.split("_")[1]);

  const { data: ap } = await taller.from("aprobaciones").select("*").eq("id", id).single();
  if (!ap) return false;

  await taller
    .from("aprobaciones")
    .update({
      estado: aprobado ? "APROBADA" : "RECHAZADA",
      respondida_at: new Date().toISOString(),
    })
    .eq("id", id);

  if (ap.registro_id) {
    await taller
      .from("registros")
      .update({ aprobacion: aprobado ? "Aprobada" : "Rechazada" })
      .eq("id", ap.registro_id);
  }

  await enviarWhatsApp(
    mensaje.from,
    aprobado
      ? "¡Listo! Reparación autorizada ✅. Te avisamos cuando tu moto esté lista."
      : "Entendido, no realizaremos la reparación ❌. Puedes pasar a recoger tu moto o escribirnos si cambias de opinión."
  );
  console.log("[tallernet] aprobación", id, aprobado ? "APROBADA" : "RECHAZADA");
  return true;
}
