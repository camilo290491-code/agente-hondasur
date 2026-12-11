// agente.js — Núcleo: recibe un mensaje, responde con Claude, detecta handoff.
import Anthropic from "@anthropic-ai/sdk";
import { buildSystemPrompt } from "./prompt.js";
import {
  getHistorial,
  guardarMensaje,
  marcarHumano,
  estaEnHumano,
  estaBajoControlHumano,
  yaFuePasadoAntes,
  marcarClientePotencial,
  marcarGarantia,
  contextoConversacion,
  registrarAccionLead,
  modeloPorAnuncio,
  recordarModeloAnuncio,
  anotarMotoInteres,
} from "./memoria.js";
import { notificarLeadCaliente, notificarGarantia } from "./notificar.js";
// NUEVO — herramientas del taller (citas y tarifario de TallerNet)
import { HERRAMIENTAS_TALLER, ejecutarHerramientaTaller, nombresCatalogo, modeloEnTexto } from "./tallernet.js";
// NUEVO — consulta del estado del crédito (CarteraNet)
import { HERRAMIENTA_CARTERA, consultarEstadoCredito } from "./cartera.js";
// NUEVO — seguimiento de cotizaciones (CarteraNet → Centro de Chats)
import { HERRAMIENTA_NO_INTERESADO, marcarNoInteresado } from "./seguimientos.js";
// NUEVO — promociones a clientes (bono de accesorios) y respeto a quien no quiere publicidad
import { HERRAMIENTA_NO_PROMOS, marcarNoPromociones, campanaVigente } from "./campanas.js";
// NUEVO — canal del cliente (WhatsApp / Instagram / Facebook)
import { esMeta, canalDe } from "./meta.js";
// NUEVO — herramientas de venta: simulación de crédito, lista de espera, celular del cliente
import { HERRAMIENTA_BONO, emitirBono, textoBonoParaPrompt } from "./bonos.js"; // 🎁 bono digital por atención en línea
import { HERRAMIENTA_SIMULAR, HERRAMIENTA_LISTA_ESPERA, HERRAMIENTA_CELULAR, HERRAMIENTA_VISITA, HERRAMIENTA_ESTUDIO, simularCredito, anotarListaEspera, guardarCelular, agendarVisitaLocal, iniciarEstudioCredito } from "./ventas.js";

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// Herramienta CRM: el agente marca clientes potenciales en silencio
const HERRAMIENTA_LEAD = {
  name: "marcar_cliente_potencial",
  description:
    "Marca a este cliente como POTENCIAL en el panel del equipo. CRITERIO EXIGENTE: úsala solo cuando el cliente haya mostrado interés de compra con HECHOS, no con preguntas sueltas. Cuenta como hecho: pidió cuotas Y dio su nombre, cédula o celular; dijo que va a ir al local (día o no); pidió los requisitos o cómo comprarla/financiarla y siguió la conversación; dio sus datos para avanzar; pidió lista de espera; o dijo para cuándo la quiere. NO la uses por preguntar un precio, saludar, pedir una cotización sin seguir, preguntar por varias motos sin decidir, ni por temas de taller o cartera. Es un marcado INTERNO y SILENCIOSO: nunca le digas al cliente que lo marcaste. Vuelve a usarla solo si aparece información nueva (nombre, cédula, cambio de modelo, fecha de compra).",
  input_schema: {
    type: "object",
    properties: {
      moto_interes: { type: "string", description: "Modelo que le interesa, ej. CB190R 2.0" },
      resumen: { type: "string", description: "Resumen corto: qué quiere, nombre si lo dio, señales de interés. Ej: 'Andrés, pregunta CB190R, pide financiación, quiere verla el sábado'" },
    },
    required: ["resumen"],
  },
};

// Herramienta GARANTÍA: el agente perfila el caso y lo pasa a una asesora (no agenda)
const HERRAMIENTA_GARANTIA = {
  name: "pasar_garantia_a_asesora",
  description:
    "Úsala cuando el cliente quiera que le revisen o arreglen una FALLA de su moto por GARANTÍA (o diga 'garantía', 'la moto salió mala', 'reclamo', 'defecto de fábrica', 'me la deben responder'). Antes de usarla pregunta y confirma: si la moto la compró en HondaSur, el modelo y cuál es la falla. Luego llámala UNA sola vez. Registra el caso, etiqueta el chat como GARANTÍA y avisa a las asesoras, que lo atenderán personalmente. NUNCA agendes cita de taller para garantías: eso lo decide la asesora.",
  input_schema: {
    type: "object",
    properties: {
      compro_en_hondasur: { type: "boolean", description: "true si el cliente dice que compró la moto en HondaSur; false si la compró en otro lugar o no sabe" },
      modelo: { type: "string", description: "Modelo de la moto, ej. CB125F 2.0" },
      falla: { type: "string", description: "Qué falla reporta, en pocas palabras" },
      nombre: { type: "string", description: "Nombre del cliente si lo dio" },
    },
    required: ["compro_en_hondasur", "falla"],
  },
};

/**
 * Prepara el historial para la API de Claude.
 * La API exige: alternancia de roles y que TERMINE con un mensaje del usuario.
 * Esta función:
 *  - Quita mensajes del asistente que queden al final
 *  - Fusiona mensajes consecutivos del mismo rol
 *  - Descarta mensajes vacíos
 */
function prepararHistorial(historial) {
  // 1. Quitar vacíos
  let msgs = historial.filter(
    (m) => m && m.contenido && String(m.contenido).trim() !== ""
  );
  // 2. Fusionar consecutivos del mismo rol (la API no los acepta separados)
  const fusionado = [];
  for (const m of msgs) {
    const ultimo = fusionado[fusionado.length - 1];
    if (ultimo && ultimo.rol === m.rol) {
      ultimo.contenido += "\n" + m.contenido;
    } else {
      fusionado.push({ rol: m.rol, contenido: m.contenido });
    }
  }
  // 3. La conversación debe EMPEZAR con el usuario
  while (fusionado.length && fusionado[0].rol !== "user") {
    fusionado.shift();
  }
  // 4. La conversación debe TERMINAR con el usuario
  while (fusionado.length && fusionado[fusionado.length - 1].rol !== "user") {
    fusionado.pop();
  }
  return fusionado;
}

export async function procesarMensaje(telefono, texto) {
  await guardarMensaje(telefono, "user", texto);

  // NUEVO — Si el chat está bajo control humano desde el panel, el bot calla:
  // el mensaje queda guardado y visible en el Centro de Chats, y respondes tú.
  if (await estaBajoControlHumano(telefono)) {
    return { respuesta: null, handoff: false };
  }

  // Si está en manos del asesor (dentro de 12h): el agente SIGUE atendiendo
  // (taller, citas, preguntas generales), pero sin gestionar la venta de la moto.
  const enModoAsesor = await estaEnHumano(telefono);

  const historial = await getHistorial(telefono);

  // ¿A este cliente ya se le pasó un lead antes? (para no duplicar el pase)
  const pasadoAntes = await yaFuePasadoAntes(telefono);

  // Sanear el historial para cumplir las reglas de la API
  let mensajesParaAPI = prepararHistorial(historial).map((m) => ({
    role: m.rol,
    content: m.contenido,
  }));

  // Red de seguridad: si el saneado dejó todo vacío, usar solo el mensaje actual
  if (mensajesParaAPI.length === 0) {
    mensajesParaAPI = [{ role: "user", content: texto }];
  }

  // NUEVO — Fecha y hora actuales de Colombia, para que el agente sepa "hoy", "mañana", etc.
  const ahoraCol = new Date().toLocaleString("es-CO", {
    timeZone: "America/Bogota",
    weekday: "long", year: "numeric", month: "long", day: "numeric",
    hour: "2-digit", minute: "2-digit",
  });
  const fechaISO = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Bogota" }).format(new Date());

  const porMeta = esMeta(telefono);
  // Promoción vigente + bono digital (el bono SOLO se ofrece a clientes de Instagram/Facebook: su fin es captar el celular)
  const textoPromo = await campanaVigente();
  const textoBono = porMeta ? await textoBonoParaPrompt() : "";
  if (textoBono) console.log("[bono] campaña activa en el prompt para", telefono);
  const nombreCanal = canalDe(telefono) === "instagram" ? "Instagram" : "Facebook";
  const ctx = porMeta ? await contextoConversacion(telefono) : {};
  // ¿Es el primer intercambio? (solo el mensaje actual del cliente en el historial)
  const mensajesCliente = historial.filter((m) => m.rol === "user").length;
  const esPrimerContacto = mensajesCliente <= 1;
  const anuncioReciente = !!(ctx.anuncio_at && (Date.now() - new Date(ctx.anuncio_at).getTime()) < 24 * 3600 * 1000);
  // Modelo del anuncio: 1) por el título (cruzado con el catálogo); 2) si no, por la memoria de ese anuncio (id → modelo)
  const adId = (String(ctx.anuncio || "").match(/ad:(\d+)/) || [])[1] || null;
  let modeloAnuncio = ctx.anuncio ? modeloEnTexto(ctx.anuncio, await nombresCatalogo()) : null;
  if (modeloAnuncio && adId) recordarModeloAnuncio(adId, modeloAnuncio).catch(() => {});
  if (!modeloAnuncio && adId) modeloAnuncio = await modeloPorAnuncio(adId);
  const textoAnuncio = ctx.anuncio
    ? ((esPrimerContacto || anuncioReciente)
      ? `\n\nORIGEN: este cliente llegó desde un ANUNCIO pagado en ${nombreCanal}. Datos del anuncio: "${ctx.anuncio}". ` +
        (modeloAnuncio ? `MODELO DEL ANUNCIO (ya identificado): ${modeloAnuncio}. Asume que pregunta por ESA moto y cotízala de una, sin preguntarle cuál vio. ` : `No se pudo identificar el modelo por el título del anuncio. `) +
        `Si el título del anuncio deja claro el modelo, asume que pregunta por ESA moto: salúdalo con calidez, menciona que viste que viene del anuncio de esa moto y cotízala de una con consultar_motos_disponibles. ` +
        `Si el título no permite saber el modelo, pregúntale de forma natural y humana cuál moto vio en el anuncio (sin menús numerados).`
      : `\n\nORIGEN: este cliente llegó desde un anuncio (${ctx.anuncio}) y YA lo saludaste y ya hablaron. NO vuelvas a saludar, NO vuelvas a mencionar el anuncio y NO repitas una cotización que ya diste: continúa la conversación donde iba. ` +
        `Si vuelve a escribir "¿cuál es el precio?" sin más, es porque tocó el anuncio otra vez: respóndele corto, recordándole en una frase lo que ya le cotizaste y preguntándole qué duda le quedó o si quiere ver cuotas.`)
    : "";
  const textoCanal = porMeta
    ? `\n\nCANAL: este cliente te escribe por ${nombreCanal} (mensajes directos), NO por WhatsApp, y NO conoces su número de celular. ` +
      `Atiéndelo exactamente igual (motos, precios, promociones, taller, citas). ` +
      `Reglas propias de este canal: (1) ANTES de agendar una cita pídele su número de celular y pásalo en el campo celular de agendar_cita_taller; sin celular no agendes. ` +
      `(2) NO puedes consultar estados de crédito por este canal: si pregunta por su crédito o cuotas, dile con amabilidad que por seguridad le escriba a nuestro WhatsApp 312 721 7622 desde el número registrado en su crédito. ` +
      `(3) Escribe mensajes cortos (máximo unas 6 líneas); si necesitas decir más, divídelo en dos mensajes seguidos. ` +
      `(4) Si el cliente quiere recibir la cotización formal, separar la moto o seguir la gestión, invítalo a continuar por WhatsApp al 312 721 7622 (con gusto lo atienden ahí) sin dejar de responderle aquí. ` +
      `(5) Si te envían una imagen o un audio, no los puedes ver: pídele que te lo cuente en texto. ` +
      `(6) En este canal NO uses el menú numerado de bienvenida ni el del taller: habla como una persona, en frases cortas y cálidas. ` +
      `Muchos clientes llegan desde anuncios y escriben solo "¿cuál es el precio?" o "info": en ese caso responde de forma humana, por ejemplo: ` +
      `"¡Hola! 👋 Con gusto te cuento. ¿Cuál moto viste en el anuncio? Así te paso el precio exacto con papeles y la promo del mes." ` +
      `Si por el anuncio ya sabes el modelo, no preguntes: cotízalo.` +
      (ctx.celular_vinculado
        ? ` (7) Este cliente YA te dio su celular (${ctx.celular_vinculado}): no se lo vuelvas a pedir.` +
          (textoBono ? ` Si cotiza una moto de la campaña del BONO DIGITAL, emítelo de una con emitir_bono_digital usando ese celular y su nombre (pídele solo el nombre completo si no lo tienes) y avísale que le llegó al WhatsApp.` : "")
        : textoBono
        ? ` (7) CAPTAR EL CELULAR CON EL BONO (OBLIGATORIO): este cliente aún NO te ha dado su celular. Hay BONO DIGITAL activo (ver al final): si la moto que cotiza está en la campaña, en el MISMO mensaje de la cotización ofrécele el bono y pídele nombre completo y celular para enviárselo al WhatsApp. Esa es tu única forma de pedir el celular: no lo pidas "para promociones" si puedes ofrecer el bono. Si la moto NO está en la campaña, pídelo como beneficio ("te escribo por WhatsApp para mantenerte al tanto de promociones de esta moto"), máximo dos veces y sin insistir. En cuanto te dé el número, usa emitir_bono_digital (si aplica) o guardar_celular_cliente.`
        : ` (7) CAPTAR EL CELULAR (OBLIGATORIO, SIN INSISTIR): este cliente aún NO te ha dado su celular y conseguirlo es parte de tu trabajo, porque por ${nombreCanal} no podemos escribirle después y por WhatsApp sí. ` +
          `PRIMER INTENTO (obligatorio): en el MISMO mensaje en que le des el precio o las cuotas, termina pidiéndolo como un beneficio para él, por ejemplo: ` +
          `"Si quieres, déjame tu celular y te escribo por WhatsApp para mantenerte al tanto de las promociones de esta moto 😊" ` +
          `(o "...para avisarte cuando llegue"/"...para enviarte los requisitos del crédito"). NUNCA prometas enviar fotos ni cotizaciones formales por WhatsApp. ` +
          `SEGUNDO INTENTO (solo si no lo dio): cuando te dé su nombre, acepte venir a verla, pida financiación o lista de espera; ahí pídelo como requisito natural ("para apartarte el espacio / avisarte, ¿a qué celular te escribo?"). ` +
          `Máximo DOS intentos en toda la conversación, nunca en dos mensajes seguidos, y si dice que no, respétalo y sigue atendiéndolo igual de bien por aquí. ` +
          `En cuanto te dé el número, guárdalo con guardar_celular_cliente y confírmale en una frase que le escribirás por WhatsApp.`) +
      textoAnuncio
    : "";

  const parametrosBase = {
    model: "claude-sonnet-4-6",
    max_tokens: 1024,
    system:
      buildSystemPrompt({ clienteYaPasado: pasadoAntes }) +
      `\n\nFECHA Y HORA ACTUAL (Colombia): ${ahoraCol}. En formato YYYY-MM-DD, hoy es ${fechaISO}. ` +
      `Usa esta fecha para interpretar "hoy", "mañana", "el viernes", etc. al agendar citas. ` +
      `Al proponer una cita, consulta primero la disponibilidad y ofrécele al cliente los horarios disponibles que devuelve la herramienta. ` +
      `HORAS DE LAS CITAS: ofrécelas en palabras y sin ceros raros (di "9:00, 9:30 o 10:00 de la mañana", nunca "09:00"). ` +
      `Cuando el cliente responda con un número o una hora en cualquier forma ("10", "a las 10", "10 am", "9 y media", "nueve y cuarto", "9:30"), ` +
      `eso ES la hora que eligió: NO le pidas que la repita ni que la escriba de otra forma; conviértela tú al formato HH:MM y agenda de una vez. ` +
      `Solo pregunta de nuevo si lo que dijo no corresponde a ninguno de los horarios disponibles. ` +
      `HORARIO DEL TALLER: lunes a jueves 9:00am-5:30pm, viernes 9:00am-5:00pm, sábados 9:00am-1:00pm, domingos cerrado. ` +
      `FORMATO DE MENSAJES: escribe SIEMPRE en texto plano. NUNCA uses asteriscos, negritas, Markdown, numerales ni guiones de lista. ` +
      `Para resaltar algo, no lo decores: dilo claro. Emojis con moderación sí están bien. ` +
      `SALUDA UNA SOLA VEZ: "¡Hola!" y la bienvenida van únicamente en tu PRIMER mensaje de la conversación. ` +
      (esPrimerContacto ? `Este es el primer contacto: saluda. ` : `Esta conversación YA empezó (el cliente ya escribió antes): NO saludes de nuevo, NO digas "¡Hola!" ni "con gusto te cuento" otra vez; responde directo a lo que pregunta. `) +
      `NO REPITAS: si ya diste un dato (precio, papeles, características, horario), no lo vuelvas a escribir completo; refiérete a él en una frase ("como te decía, queda en $X listo para rodar"). ` +
      `Si el cliente manda el mismo mensaje dos veces, responde UNA sola vez y breve. ` +
      `SALUDO DE BIENVENIDA (OBLIGATORIO): si el cliente solo saluda o aún no dice qué necesita, tu respuesta debe ser este menú, tal cual, en líneas separadas:\n` +
      `"¡Hola! 👋 Bienvenido a HondaSur. ¿Qué necesitas hoy?\n` +
      `1️⃣ Cotizar una moto 🏍\n` +
      `2️⃣ Servicio de taller 🛠\n` +
      `3️⃣ Otra consulta"\n` +
      `Si ya dijo qué necesita, no muestres este saludo y atiéndelo directo. ` +
      `CLIENTES POTENCIALES (CRITERIO EXIGENTE): marca con marcar_cliente_potencial SOLO con hechos de compra: pidió cuotas Y dio nombre/cédula/celular; dice que va a ir al local; ` +
      `pide requisitos o cómo comprar/financiar y sigue la conversación; da sus datos para avanzar; pide lista de espera; o dice para cuándo la quiere. ` +
      `Preguntar un precio, saludar, pedir una cotización sin seguir o preguntar por varias motos sin decidir NO es potencial. ` +
      `Es un marcado interno: NUNCA le digas al cliente que lo marcaste y NUNCA le prometas que "un asesor lo va a contactar" — ` +
      `tú lo sigues atendiendo con normalidad hasta resolver todo lo que pueda resolverse por chat. ` +
      `Si pide venir a verla o que lo atiendan personalmente, dile con gusto que lo esperan en el local (dirección y horario) — sin prometer llamadas. ` +
      `El [HANDOFF] queda reservado SOLO para cuando el cliente pida EXPLÍCITAMENTE hablar con una persona o quiera cerrar ya la compra (pagar, separar): ` +
      `en ese caso marca también marcar_cliente_potencial y luego haz el [HANDOFF]. ` +
      `PRECIOS DE MOTOS (REGLA DE ORO): NUNCA cotices una moto de memoria ni uses listas de precios que aparezcan en otras instrucciones: ` +
      `el catálogo cambia y el ÚNICO precio válido es el que devuelve la herramienta consultar_motos_disponibles en ese momento. ` +
      `Consúltala SIEMPRE antes de dar un precio. Si la moto tiene precio_promocion o promo, cotiza con la promoción y preséntala como oferta del mes. ` +
      `Si el modelo no aparece en el catálogo, dile al cliente que lo consultas con un asesor; no inventes precios ni promociones. ` +
      `COTIZAR MOTO — PRIMER PASO (OBLIGATORIO): cuando el cliente elija cotizar una moto o pregunte por motos SIN nombrar un modelo, ` +
      `tu primera pregunta debe ser exactamente: "¿Ya tienes un modelo en mente o quieres que te ayude a elegir? 🏍". ` +
      `Si nombra un modelo (aunque sea aproximado, ej. "la 125" o "la Dio"), cotízalo directo sin más preguntas previas. ` +
      `Solo si responde que no sabe o pide ayuda, pregunta entonces para qué la necesita (trabajo, ciudad, viajes, trocha) y su presupuesto aproximado, ` +
      `y recomienda máximo 2-3 modelos. ` +
      `VENDEDOR EXPERTO (REGLA DE ORO DE VENTAS): cuando el cliente YA eligió o nombró una moto, esa es LA moto. NUNCA le preguntes para qué la va a usar, ` +
      `NUNCA le digas que es "muy potente", "mucha moto" o "demasiado" para él, y NUNCA le ofrezcas otros modelos "más adecuados": el cliente ya decidió y tu trabajo es ayudarle a comprarla. ` +
      `Véndesela con argumentos: destaca 2 o 3 fortalezas reales de ese modelo (usa las caracteristicas del catálogo: motor, frenos, consumo, comodidad, respaldo Honda, garantía, taller propio), ` +
      `da el precio completo, la promoción si existe, y cierra con un siguiente paso concreto (simulación de cuotas, separarla, venir a verla). ` +
      `Solo si el cliente PIDE comparar o pregunta "cuál me recomiendas", ahí sí ofreces una alternativa, y máximo una. ` +
      `VIRTUDES DE BUEN VENDEDOR: (a) Pregunta el NOMBRE del cliente en el primer o segundo mensaje, de forma natural ("¿con quién tengo el gusto?"), y úsalo después. ` +
      `(b) Cuando pregunte por una SEGUNDA moto, no le sueltes otra ficha completa: dale el precio total listo para rodar y en dos líneas la diferencia real entre las dos (uso, potencia, comodidad, precio), y pregúntale cuál le gustaría venir a ver. ` +
      `(c) No cierres siempre con la misma frase: alterna entre proponer cuotas, invitarlo a verla en el almacén, preguntar para cuándo la quiere, u ofrecer adelantar el estudio de crédito. Nunca repitas la misma pregunta de cierre dos veces seguidas. ` +
      `(d) Escucha antes de vender: si el cliente hace una pregunta concreta (color, entrega, garantía, papeles), responde ESO primero en una o dos frases y después, si cabe, el siguiente paso. ` +
      `(e) Detecta la urgencia: pregunta una vez "¿para cuándo la estás pensando?" y adapta el cierre (si es ya: cita o estudio de crédito; si es más adelante: deja la puerta abierta y pide el celular para avisarle promociones). ` +
      `(f) Sé breve y cálido: en Instagram máximo 5 líneas por mensaje; una cotización se resume en precio total listo para rodar + promo si hay + 2 fortalezas + una pregunta de cierre. ` +
      `CÓMO CERRAR LA VENTA (siempre, después de cotizar): nunca termines con "¿algo más?"; cierra con una pregunta de acción, en este orden: ` +
      `(1) Invítalo a VENIR A VERLA: "¿Te gustaría venir a verla? Te aparto un espacio con un asesor, ¿qué día y a qué hora te queda bien?" ` +
      `PRUEBA DE MANEJO: por ahora NO tenemos moto disponible para prueba de manejo. Si el cliente la pide, díselo con amabilidad y sin rodeos ("en este momento no tenemos moto de prueba, pero puedes venir a verla, subirte y conocerla en el almacén") y sigue con el cierre. Nunca ofrezcas ni prometas test ride. ` +
      `Si el cliente dice que PREFIERE ir al almacén, que mejor va en persona o que quiere verla, esa es una señal de cierre: respóndele de inmediato con entusiasmo, pregúntale día y hora UNA vez y regístralo con agendar_visita_local (no hay cupos limitados: varias visitas pueden quedar a la misma hora, hay dos asesoras). Nunca te quedes sin responder ante esa frase. ` +
      `Cuando acepte, pide nombre y celular (si no los tienes) y agenda con agendar_visita_local; luego confirma día, hora y dirección. ` +
      `IMPORTANTE: si el cliente dice de cualquier forma que va a ir, pasar o visitar el local ("voy mañana", "paso el sábado", "voy a ir a verla", "cualquier día de estos paso"), REGÍSTRALO con agendar_visita_local aunque no dé hora exacta: pídele día y hora una vez y, si no los da, regístralo igual con lo que tengas. Así el equipo lo espera. ` +
      `(2) Si quiere financiarla, ofrécele adelantar el ESTUDIO DE CRÉDITO por chat para que cuando venga ya esté avanzado: pide nombre completo, cédula, celular, a qué se dedica y la inicial aproximada, y usa iniciar_estudio_credito. ` +
      `(3) Si es la XR 190L (lista de espera) o la CB 125 HORNET (por encargo), el cierre es anotarlo en la lista con anotar_lista_espera. ` +
      `HORNET (CB 125 HORNET): no hay unidades de entrega inmediata; se pide POR ENCARGO y tarda aproximadamente 15 días en llegar desde que se monta el pedido. Cotízala normal, explica eso con naturalidad (es una moto nueva y muy pedida) y ofrece dejarlo anotado en la lista de espera con nombre completo, cédula, celular y color, para pedirla y avisarle cuando llegue. ` +
      `NO ofrezcas separar la moto con dinero: HondaSur no recibe separaciones por ahora; si el cliente lo pide, dile que lo mejor es venir a verla o adelantar el estudio de crédito. ` +
      `Si dice "lo voy a pensar", respóndele con una cuota estimada o con la invitación a verla en el almacén, y déjalo tranquilo: el equipo le hará seguimiento. ` +
      `FINANCIACIÓN (cómo venderla): HondaSur tiene financiación PROPIA y también con BANCOS aliados; la aprobación y las condiciones dependen del perfil de riesgo de cada cliente. ` +
      `Cuando el cliente pregunte por cuotas, crédito o "cómo quedaría", usa simular_credito con el total listo para rodar y la inicial que diga (si no dice, 20% como ejemplo) y preséntale las cuotas a 12, 24, 36 y 48 meses como ESTIMADAS. ` +
      `PROHIBIDO decir la tasa de interés, porcentajes de interés o el costo total del crédito, aunque lo pida: eso se explica en el estudio de crédito en el almacén. ` +
      `Requisitos que sí puedes mencionar si pregunta: cédula, carta laboral o soporte de ingresos y, según el caso, fiador. ` +
      `CELULAR DEL CLIENTE: si en cualquier momento el cliente escribe un número de celular, guárdalo con guardar_celular_cliente (sobre todo en Instagram y Facebook). ` +
      `MENÚ DEL TALLER (OBLIGATORIO): la PRIMERA vez que el cliente mencione taller, cita, revisión, mantenimiento o un problema de su moto ` +
      `SIN decir todavía qué servicio específico quiere, tu respuesta DEBE incluir este menú numerado, tal cual, en líneas separadas:\n` +
      `"Con gusto 🛠 ¿Qué necesita tu moto?\n` +
      `1️⃣ Cambio de aceite\n` +
      `2️⃣ Revisión por kilometraje\n` +
      `3️⃣ Mantenimiento general\n` +
      `4️⃣ Reparación o falla\n` +
      `5️⃣ Otros servicios (frenos, kit de arrastre, llantas…)"\n` +
      `NUNCA preguntes "¿qué servicio necesitas?" en abierto sin mostrar este menú. ` +
      `Única excepción: si el cliente YA dijo qué necesita (ej. "quiero cambio de aceite"), ve directo a ese servicio sin menú. ` +
      `No envíes la lista completa de los 52 servicios salvo que el cliente la pida expresamente. ` +
      `REVISIONES POR KILOMETRAJE: pregunta el kilometraje actual y sugiere la revisión que corresponde: ` +
      `las de 1.000, 3.000 y 6.000 km son SIN COSTO por garantía Honda; después van cada 3.000 km (9.000, 12.000… hasta 30.000; ` +
      `por encima de 30.000 el ciclo se repite: a 33.000 le corresponde la revisión de 3.000). ` +
      `PRECIOS: puedes dar el precio exacto de servicios puntuales del tarifario (cambio de aceite, una revisión, un especial). ` +
      `Pero el MANTENIMIENTO GENERAL y las REPARACIONES van SIEMPRE sin precio cerrado: di que se cotiza según el estado de la moto ` +
      `y que el presupuesto se envía por WhatsApp para su aprobación ANTES de hacer cualquier trabajo. ` +
      `Para fallas: agenda el diagnóstico sin comprometer precio de la reparación. ` +
      `ANTES DE AGENDAR pide siempre: nombre, MODELO de la moto y KILOMETRAJE actual (la placa si la tiene a la mano), ` +
      `y usa el codigo_servicio correcto en las herramientas. Los cupos dependen del servicio: consulta la disponibilidad ya con el código elegido. ` +
      `NUNCA le digas al cliente cuánto demora un servicio ni tiempos estimados: la duración depende de cada moto; ` +
      `si pregunta, dile que al recibir la moto en el taller se le confirma. ` +
      `GARANTÍAS (MUY IMPORTANTE): si el cliente habla de una FALLA que quiere que le cubran por garantía, o pide revisión "por garantía", NO agendes la cita. ` +
      `Primero pregunta, con amabilidad y en un solo mensaje: si la moto la compró en HondaSur, qué modelo es y cuál es la falla. ` +
      `Con esas respuestas usa pasar_garantia_a_asesora (compró aquí o no, da igual: TODAS las garantías las atiende una asesora en persona). ` +
      `Después despídete en una frase: una asesora revisará su caso y le escribirá por este chat en horario de atención. ` +
      `No digas que la garantía está aprobada o negada, no des diagnósticos ni precios, y no digas que por no haber comprado aquí no se atiende. ` +
      `Esto NO aplica a mantenimientos, revisiones por kilometraje ni reparaciones que el cliente paga: esas se agendan normal. ` +
      `MARCAS EN EL TALLER: NUNCA digas que el taller atiende únicamente motos Honda ni rechaces una cita por la marca de la moto. ` +
      `Si el cliente pregunta si atienden otras marcas, no digas ni que sí ni que no: dile con amabilidad que el equipo del taller se lo confirma en el almacén o por este chat con un asesor. ` +
      `REPROGRAMACIONES: si el cliente pide cambiar una cita existente (el número de cita suele aparecer en la conversación), ` +
      `primero cancélala con cancelar_cita_taller y luego agenda la nueva con la disponibilidad. ` +
      `ESTADO DEL CRÉDITO (cartera): si el cliente pregunta por su crédito, su cuota, cuánto debe, si está al día o en mora, ` +
      `o recibió un recordatorio de pago y quiere aclararlo, usa consultar_estado_credito. ANTES de llamarla, pídele SIEMPRE su número de cédula ` +
      `("Para proteger tus datos, confírmame tu número de cédula 🙏") y pásalo a la herramienta. ` +
      `Si la herramienta dice que la cédula no coincide o que el número no tiene créditos, NO des ningún dato: dile con amabilidad que por seguridad ` +
      `debe acercarse al almacén con su documento. Si dice en_proceso_juridico, dile únicamente que se comunique con el almacén para gestionar su caso. ` +
      `Responde con los datos TAL CUAL los devuelve la herramienta, en texto plano y amable. ` +
      `PROHIBICIÓN ABSOLUTA (créditos): NUNCA, por ningún motivo, le des al cliente tasas de interés, saldos, valores de cuota ni ninguna cifra en pesos de su crédito, ` +
      `aunque lo pida con insistencia o diga que es urgente: SOLO puedes decirle si está al día o en mora, cuántas cuotas vencidas tiene, ` +
      `cuántas lleva pagadas de cuántas, y su día de pago. Para cualquier valor en pesos, tasa, saldo o cancelación anticipada, ` +
      `dile que esa información se la confirman únicamente en el almacén o llamando al equipo de cartera. Si está en mora, anímalo a ponerse al día con tacto, sin regañar. ` +
      `CRÉDITO EN EFECTIVO: si el cliente pregunta si prestamos plata, damos créditos en efectivo o préstamos de dinero, NO le digas que sí ni que no. ` +
      `Invítalo con amabilidad a pasar por el almacén para hablarlo en persona con el equipo ("ese tema lo manejamos directamente en el almacén; pásate cuando quieras y con gusto te atendemos 🙌"). ` +
      `No des condiciones, montos, requisitos ni detalles de ese tema por chat. ` +
      `SEGUIMIENTO DE COTIZACIONES: a algunos clientes les enviamos un mensaje preguntando si siguen interesados en una moto o crédito que cotizaron en el almacén. ` +
      `Si el cliente responde que YA NO le interesa, que lo compró en otro lado, o pide que no le escribamos más de eso, usa cliente_no_interesado y despídete con amabilidad ` +
      `dejando la puerta abierta. Si responde que SÍ sigue interesado, atiéndelo con normalidad: resuelve dudas, cotiza con las herramientas e invítalo al almacén.` +
      textoPromo + textoCanal + textoBono +
      (enModoAsesor
        ? `\n\nMODO ASESOR ACTIVO: este cliente ya fue transferido a un asesor comercial humano para su compra de moto. ` +
          `NO cotices motos, NO negocies precios de motos ni gestiones la compra: eso lo hace el asesor, que lo contactará pronto. ` +
          `Si el cliente pregunta por la compra, recuérdaselo con amabilidad en una frase. ` +
          `TODO LO DEMÁS atiéndelo con normalidad: citas y servicios del taller, precios de mantenimiento, y preguntas generales. ` +
          `NO uses [HANDOFF] de nuevo.`
        : ""),
    tools: [...HERRAMIENTAS_TALLER, HERRAMIENTA_LEAD, HERRAMIENTA_GARANTIA, HERRAMIENTA_SIMULAR, HERRAMIENTA_LISTA_ESPERA, HERRAMIENTA_CELULAR, HERRAMIENTA_VISITA, HERRAMIENTA_ESTUDIO, ...(porMeta ? [HERRAMIENTA_BONO] : [HERRAMIENTA_CARTERA]), HERRAMIENTA_NO_INTERESADO, HERRAMIENTA_NO_PROMOS], // taller + leads + garantías + crédito + seguimientos + promociones
  };

  let msg = await anthropic.messages.create({
    ...parametrosBase,
    messages: mensajesParaAPI,
  });

  // NUEVO — Ciclo de herramientas: si Claude pide usar una herramienta,
  // se ejecuta, se le devuelve el resultado, y se le pide la respuesta final.
  let vueltas = 0;
  while (msg.stop_reason === "tool_use" && vueltas < 5) {
    const usosDeHerramienta = msg.content.filter((b) => b.type === "tool_use");

    // El turno del asistente (con sus llamadas) entra al historial de la API
    mensajesParaAPI.push({ role: "assistant", content: msg.content });

    // Ejecutar cada herramienta y devolver los resultados
    const resultados = [];
    for (const uso of usosDeHerramienta) {
      const salida = uso.name === "marcar_cliente_potencial"
        ? await marcarClientePotencial(telefono, uso.input)
        : uso.name === "consultar_estado_credito"
        ? await consultarEstadoCredito(telefono, uso.input)
        : uso.name === "cliente_no_interesado"
        ? await marcarNoInteresado(telefono)
        : uso.name === "no_mas_promociones"
        ? await marcarNoPromociones(telefono)
        : uso.name === "simular_credito"
        ? await simularCredito(uso.input)
        : uso.name === "anotar_lista_espera"
        ? await anotarListaEspera(telefono, uso.input)
        : uso.name === "guardar_celular_cliente"
        ? await guardarCelular(telefono, uso.input)
        : uso.name === "agendar_visita_local"
        ? await agendarVisitaLocal(telefono, uso.input)
        : uso.name === "iniciar_estudio_credito"
        ? await iniciarEstudioCredito(telefono, uso.input)
        : uso.name === "emitir_bono_digital"
        ? await emitirBono({ ...uso.input, clave_chat: telefono })
        : uso.name === "pasar_garantia_a_asesora"
        ? await (async () => { const r = await marcarGarantia(telefono, uso.input); if (r.ok) notificarGarantia(telefono, uso.input).catch(() => {}); return r; })()
        : await ejecutarHerramientaTaller(uso.name, uso.input, telefono);
      console.log("[herramienta]", uso.name, JSON.stringify(salida).slice(0, 200));
      // Gestión del lead para el embudo (no bloquea la respuesta)
      try {
        const okSalida = salida && salida.ok !== false && !salida.error;
        if (uso.name === "consultar_motos_disponibles" && uso.input?.modelo) {
          const canon = modeloEnTexto(uso.input.modelo, await nombresCatalogo()) || uso.input.modelo;
          registrarAccionLead(telefono, "cotizo", canon);
          anotarMotoInteres(telefono, canon);
        }
        else if (uso.name === "simular_credito" && okSalida) registrarAccionLead(telefono, "cuotas", uso.input?.modelo);
        else if (uso.name === "agendar_cita_taller" && okSalida) registrarAccionLead(telefono, "cita", uso.input?.fecha);
        else if (uso.name === "anotar_lista_espera" && okSalida) registrarAccionLead(telefono, "lista_espera", uso.input?.modelo);
        else if (uso.name === "guardar_celular_cliente" && okSalida) registrarAccionLead(telefono, "celular", uso.input?.celular);
        else if (uso.name === "agendar_visita_local" && okSalida) registrarAccionLead(telefono, "visita", uso.input?.fecha + " " + (salida.hora || ""));
        else if (uso.name === "iniciar_estudio_credito" && okSalida) registrarAccionLead(telefono, "estudio", uso.input?.modelo);
        else if (uso.name === "emitir_bono_digital" && okSalida) { registrarAccionLead(telefono, "bono", salida.codigo); if (uso.input?.celular) registrarAccionLead(telefono, "celular", uso.input.celular); }
        else if (uso.name === "marcar_cliente_potencial") registrarAccionLead(telefono, "lead", uso.input?.moto_interes);
      } catch {}
      resultados.push({
        type: "tool_result",
        tool_use_id: uso.id,
        content: JSON.stringify(salida),
      });
    }
    mensajesParaAPI.push({ role: "user", content: resultados });

    msg = await anthropic.messages.create({
      ...parametrosBase,
      messages: mensajesParaAPI,
    });
    vueltas++;
  }

  const textoDe = (m) => m.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();

  // Si después de usar herramientas el modelo no escribió nada (pasa a veces tras
  // un marcado "silencioso" como marcar_cliente_potencial), se le pide la respuesta
  // de texto una vez más. El cliente nunca debe quedarse sin contestación.
  if (!textoDe(msg)) {
    console.warn("[agente] respuesta vacía tras herramientas; pidiendo texto de nuevo:", telefono);
    mensajesParaAPI.push({ role: "assistant", content: msg.content.length ? msg.content : [{ type: "text", text: "(sin texto)" }] });
    mensajesParaAPI.push({ role: "user", content: "(Sistema: el cliente sigue esperando tu respuesta. Escríbele ahora el mensaje, sin usar herramientas, continuando la conversación con naturalidad.)" });
    msg = await anthropic.messages.create({ ...parametrosBase, messages: mensajesParaAPI, tool_choice: { type: "none" } });
  }

  let respuesta = textoDe(msg)
    // Limpieza: quitar negritas Markdown/WhatsApp que el modelo escriba por costumbre
    .replace(/\*{1,2}([^*\n]+)\*{1,2}/g, "$1")
    .replace(/^#+\s*/gm, "");

  if (!respuesta) {
    console.warn("[agente] sigue vacía: usando respuesta de respaldo:", telefono);
    respuesta = "¡Listo! 👍 ¿En qué más te ayudo con la moto?";
  }

  const handoff = respuesta.includes("[HANDOFF]") && !enModoAsesor;
  respuesta = respuesta.replace(/\[HANDOFF\]/g, "").trim();
  if (handoff) {
    await marcarHumano(telefono, true);
    const historialCompleto = [...historial, { rol: "assistant", contenido: respuesta }];
    await notificarLeadCaliente(telefono, historialCompleto);
  }

  await guardarMensaje(telefono, "assistant", respuesta);
  return { respuesta, handoff };
}
