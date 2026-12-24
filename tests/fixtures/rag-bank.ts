/**
 * Banco de recuperación con verdad conocida para el RAG local de Wacon.
 *
 * Todo es sintético y determinista (PRNG con semilla fija, fechas fijas):
 * siete chats inventados en español informal peruano, ~3k mensajes de relleno
 * más "agujas" (mensajes con la respuesta) y "negativos duros" (comparten
 * palabras con la consulta pero no la responden). Ningún dato real.
 *
 * Categorías de consulta:
 *   - exacta:     términos clave tal cual aparecen en la aguja
 *   - parafrasis: otra redacción, comparte una o dos palabras de contenido
 *   - sinonimo:   ninguna palabra de contenido en común, solo sinónimos
 *   - ruido:      faltas, sin tildes, abreviaturas de chat
 *   - temporal:   un dato que cambió con el tiempo; la relevante es una versión
 *                 concreta (casi siempre la última, a veces la primera)
 *
 * El split train/test es por tema (no por consulta): las cuatro consultas de un
 * tema, o las dos de un escenario temporal, caen juntas en el mismo lado.
 *
 * NO editar sin volver a sellar la regla de docs/EXPERIMENTO-RAG.md: la huella
 * sha256 del banco está fijada en tests/rag-bank.test.ts.
 */
import type { MessageRow } from "../../src/core/store.js";

export type Category = "exacta" | "parafrasis" | "sinonimo" | "ruido" | "temporal";
export type Split = "train" | "test";

export interface BankQuery {
  id: string;
  category: Category;
  split: Split;
  text: string;
  /** "chat" = acotada al chat (como prepare_reply); "global" = todo el historial (tool recall). */
  scope: "chat" | "global";
  chatJid: string;
  relevant: string[];
}

export const CHATS = {
  ana: "51911000001@s.whatsapp.net",
  mama: "51911000002@s.whatsapp.net",
  jefe: "51911000003@s.whatsapp.net",
  casero: "51911000004@s.whatsapp.net",
  carlos: "51911000005@s.whatsapp.net",
  dental: "51911000006@s.whatsapp.net",
  familia: "120363000000000001@g.us",
} as const;
type ChatKey = keyof typeof CHATS;

const T0 = Date.UTC(2026, 5, 1, 5, 0, 0); // 2026-06-01 00:00 Lima
const DAYS = 180;
const at = (day: number, hour = 12, min = 0) => T0 + ((day * 24 + hour) * 60 + min) * 60_000;

// ── agujas: 20 temas × 4 consultas ───────────────────────────────────────────

interface Topic {
  key: string;
  chat: ChatKey;
  day: number;
  hour: number;
  fromMe?: boolean;
  target: string;
  negatives: { day: number; text: string; fromMe?: boolean }[];
  q: { exacta: string; parafrasis: string; sinonimo: string; ruido: string };
}

const TOPICS: Topic[] = [
  {
    key: "cine", chat: "ana", day: 150, hour: 19,
    target: "Ya compré las entradas para Dune 3 el viernes a las 8, función en el Cineplanet de Larcomar",
    negatives: [
      { day: 149, text: "el viernes no puedo almorzar, tengo cena con mi tío" },
      { day: 120, text: "viste el tráiler de la peli nueva? se ve buenaza" },
      { day: 151, text: "las entradas del concierto ya se agotaron 😭" },
    ],
    q: {
      exacta: "entradas Dune viernes Cineplanet",
      parafrasis: "a qué hora es la función del viernes en el cine",
      sinonimo: "boletos para la película",
      ruido: "ya conpre las entrads pa dune el vierns??",
    },
  },
  {
    key: "presion", chat: "mama", day: 95, hour: 10,
    target: "Hija, el doctor me cambió la pastilla de la presión, ahora tomo losartán de 50 en la mañana",
    negatives: [
      { day: 96, text: "me duele la cabeza desde la mañana, ya me tomé un panadol" },
      { day: 60, text: "ya fui al doctor por lo de la rodilla, dice que es desgaste" },
    ],
    q: {
      exacta: "pastilla presión losartán",
      parafrasis: "qué pastilla le dio el doctor a mi mamá para la presión",
      sinonimo: "medicamento recetado para la hipertensión",
      ruido: "q pastiya toma mi mama pa la presion",
    },
  },
  {
    key: "arequipa", chat: "jefe", day: 132, hour: 9,
    target: "La reunión con el cliente de Arequipa se movió al jueves 10am, sala 3",
    negatives: [
      { day: 133, text: "mañana no hay reunión de equipo, avisa a los chicos" },
      { day: 110, text: "el cliente pidió la factura otra vez, reenvíala por favor" },
    ],
    q: {
      exacta: "reunión cliente Arequipa jueves",
      parafrasis: "cuándo nos reunimos con los de Arequipa",
      sinonimo: "cita con la empresa arequipeña",
      ruido: "reunion cn el clinte d arequipa q dia era",
    },
  },
  {
    key: "deposito", chat: "casero", day: 158, hour: 18, fromMe: true,
    target: "Le deposité los 1500 soles del alquiler de noviembre a su cuenta del BCP",
    negatives: [
      { day: 157, text: "la ducha sigue goteando, cuándo viene alguien a verla?", fromMe: true },
      { day: 140, text: "hoy el BCP está caído, no puedo entrar a la app", fromMe: true },
    ],
    q: {
      exacta: "deposité alquiler noviembre BCP",
      parafrasis: "ya le pagué el alquiler al dueño este mes",
      sinonimo: "transferencia de la renta del departamento",
      ruido: "ya le deposite el alkiler d noviembre al casero",
    },
  },
  {
    key: "cumple-lucia", chat: "ana", day: 170, hour: 21,
    target: "El cumple de Lucía es el 14 de diciembre, le vamos a regalar unos audífonos entre todas",
    negatives: [
      { day: 30, text: "feliz cumple a tu primo de mi parte!" },
      { day: 100, text: "los audífonos que compré en Saga ya se malograron" },
    ],
    q: {
      exacta: "cumple Lucía regalo audífonos",
      parafrasis: "qué le vamos a regalar a Lucía por su cumple",
      sinonimo: "obsequio de aniversario para la amiga",
      ruido: "q le regalamos a lucia x su cumpleaños",
    },
  },
  {
    key: "cusco", chat: "familia", day: 140, hour: 20,
    target: "Los pasajes a Cusco salen el 20 de enero a las 6am, vuelo LATAM desde el Jorge Chávez",
    negatives: [
      { day: 141, text: "Cusco está lindo en esta época, pero hace un frío tremendo" },
      { day: 142, text: "no olviden traer casaca y bloqueador" },
    ],
    q: {
      exacta: "pasajes Cusco vuelo LATAM",
      parafrasis: "a qué hora sale el vuelo a Cusco en enero",
      sinonimo: "boletos de avión para el viaje familiar",
      ruido: "a q hora sale el bulo a cuzco",
    },
  },
  {
    key: "vacaciones", chat: "jefe", day: 110, hour: 16,
    target: "Te aprobé las vacaciones del 2 al 16 de febrero, avísale a RRHH para que lo registren",
    negatives: [
      { day: 108, text: "cuántos días de vacaciones me quedan este año?", fromMe: true },
      { day: 20, text: "en febrero se va de vacaciones medio equipo, hay que organizarse" },
    ],
    q: {
      exacta: "aprobé vacaciones febrero RRHH",
      parafrasis: "me aprobaron las vacaciones de febrero?",
      sinonimo: "permiso de descanso autorizado por el jefe",
      ruido: "ya me aprovaron las bacaciones o no",
    },
  },
  {
    key: "cita-dental", chat: "dental", day: 160, hour: 11,
    target: "Su cita con la Dra. Paredes quedó para el martes 3 a las 4:30pm, llegar 10 minutos antes",
    negatives: [
      { day: 90, text: "recuerde cepillarse después de cada comida y usar hilo dental" },
      { day: 161, text: "la clínica estará cerrada el feriado del 8" },
    ],
    q: {
      exacta: "cita Dra. Paredes martes",
      parafrasis: "cuándo me toca ir con la doctora Paredes",
      sinonimo: "turno con la odontóloga",
      ruido: "a q ora es mi sita con la dra paredes",
    },
  },
  {
    key: "toby", chat: "ana", day: 80, hour: 13,
    target: "Llevé a Toby al veterinario, tiene una infección en el oído y le dieron gotas por 7 días",
    negatives: [
      { day: 81, text: "Toby se comió mi zapatilla jajaja" },
      { day: 50, text: "el veterinario de la esquina cierra temprano los domingos" },
    ],
    q: {
      exacta: "Toby veterinario infección oído",
      parafrasis: "qué le dijo el veterinario a Ana sobre Toby",
      sinonimo: "diagnóstico del perrito en la clínica de mascotas",
      ruido: "q tenia toby en la orejaa",
    },
  },
  {
    key: "aji", chat: "mama", day: 40, hour: 12,
    target: "La receta del ají de gallina: pan remojado en leche, ají amarillo, pecanas y queso parmesano",
    negatives: [
      { day: 41, text: "hoy almorzamos lomo saltado, te guardé un poco" },
      { day: 70, text: "compra ají amarillo en el mercado si pasas" },
    ],
    q: {
      exacta: "receta ají de gallina",
      parafrasis: "qué lleva el ají de gallina de mi mamá",
      sinonimo: "ingredientes del guiso de pollo con crema amarilla",
      ruido: "la reseta del aji d gayina",
    },
  },
  {
    key: "wifi", chat: "jefe", day: 15, hour: 9,
    target: "La clave del wifi de la oficina es Andes2026! — no la compartas con visitas",
    negatives: [
      { day: 16, text: "el wifi está lentísimo hoy, alguien está descargando algo" },
      { day: 100, text: "cambiaron la clave del correo, revisa tu bandeja" },
    ],
    q: {
      exacta: "clave wifi oficina",
      parafrasis: "cuál era la contraseña del wifi del trabajo",
      sinonimo: "password de la red inalámbrica",
      ruido: "cual es la klave del wifi d la ofi",
    },
  },
  {
    key: "terma", chat: "casero", day: 120, hour: 15,
    target: "El gasfitero viene el sábado a las 9 a arreglar la terma, alguien tiene que estar en el depa",
    negatives: [
      { day: 121, text: "la terma de mi mamá es nueva, no hace ese ruido", fromMe: true },
      { day: 60, text: "el sábado hay fumigación en todo el edificio" },
    ],
    q: {
      exacta: "gasfitero sábado terma",
      parafrasis: "cuándo vienen a arreglar la terma",
      sinonimo: "plomero para reparar el calentador",
      ruido: "q dia viene el gasfi x la terma",
    },
  },
  {
    key: "prestamo", chat: "ana", day: 60, hour: 22,
    target: "Te devuelvo los 200 soles que me prestaste el lunes sin falta, gracias amiga",
    negatives: [
      { day: 61, text: "no tengo sencillo para el taxi, me yapeas?" },
      { day: 10, text: "presté mi casaca y nunca me la devolvieron" },
    ],
    q: {
      exacta: "devuelvo 200 soles prestaste",
      parafrasis: "cuándo me devuelve Ana la plata que le presté",
      sinonimo: "deuda pendiente de mi amiga",
      ruido: "cuando m devuelbe los 200 q le preste",
    },
  },
  {
    key: "fiesta-rosa", chat: "familia", day: 165, hour: 17,
    target: "La fiesta es en la casa de la tía Rosa, Av. Brasil 1234, Jesús María, desde las 8",
    negatives: [
      { day: 30, text: "la tía Rosa manda saludos a todos" },
      { day: 166, text: "quién lleva la torta para la fiesta?" },
    ],
    q: {
      exacta: "fiesta casa tía Rosa Av. Brasil",
      parafrasis: "dónde es la fiesta de la familia",
      sinonimo: "dirección de la reunión en lo de la tía",
      ruido: "dnd es la fiesta d la tia rosa",
    },
  },
  {
    key: "informe", chat: "jefe", day: 145, hour: 11,
    target: "El informe trimestral tiene que estar listo el viernes 28 antes del mediodía",
    negatives: [
      { day: 60, text: "buen trabajo con el informe anterior, al directorio le gustó" },
      { day: 146, text: "el viernes es el almuerzo de fin de año del área" },
    ],
    q: {
      exacta: "informe trimestral viernes 28",
      parafrasis: "para cuándo hay que entregar el informe del trimestre",
      sinonimo: "fecha límite del reporte",
      ruido: "pa cuando es el imforme trimestral",
    },
  },
  {
    key: "mariscos", chat: "ana", day: 30, hour: 14,
    target: "Recuerda que soy alérgica a los mariscos, nada de ceviche para mí",
    negatives: [
      { day: 100, text: "vamos por ceviche el domingo? hay un sitio nuevo en Barranco" },
      { day: 31, text: "me encantan los chicharrones de pescado" },
    ],
    q: {
      exacta: "alérgica mariscos",
      parafrasis: "Ana puede comer ceviche o es alérgica",
      sinonimo: "intolerancia a los frutos del mar",
      ruido: "ana es alergica a los marisos?",
    },
  },
  {
    key: "seguro", chat: "mama", day: 125, hour: 19,
    target: "Ya renové el seguro de salud de tu papá con Rimac, vence en marzo del próximo año",
    negatives: [
      { day: 126, text: "tu papá está mejor de la gripe, ya come bien" },
      { day: 50, text: "el seguro del carro sale carísimo este año" },
    ],
    q: {
      exacta: "renové seguro salud Rimac",
      parafrasis: "hasta cuándo está vigente el seguro de mi papá",
      sinonimo: "póliza médica del viejo",
      ruido: "ya renovo el seguro d mi papa con rimac?",
    },
  },
  {
    key: "fulbito", chat: "carlos", day: 70, hour: 18,
    target: "El partido de fulbito es los miércoles a las 9pm en la cancha de Surco, 10 soles cada uno",
    negatives: [
      { day: 71, text: "viste el partido de la U ayer? qué robo" },
      { day: 20, text: "la cancha de Surco la están remodelando" },
    ],
    q: {
      exacta: "fulbito miércoles cancha Surco",
      parafrasis: "qué día juegan fulbito con Carlos",
      sinonimo: "pichanga semanal de fútbol con los amigos",
      ruido: "a q ora es el fulbo los miercoles",
    },
  },
  {
    key: "laptop", chat: "carlos", day: 100, hour: 20,
    target: "Te dejé tu laptop en la recepción de mi edificio, pregunta por el portero Julio",
    negatives: [
      { day: 101, text: "mi laptop ya no prende, creo que es la batería" },
      { day: 40, text: "el portero de mi edificio es bien buena gente" },
    ],
    q: {
      exacta: "laptop recepción portero Julio",
      parafrasis: "dónde dejó Carlos mi laptop",
      sinonimo: "en qué lugar quedó mi computadora portátil",
      ruido: "dnd me dejo la lap carlos",
    },
  },
  {
    key: "chamba", chat: "ana", day: 175, hour: 20,
    target: "Me ofrecieron chamba en Interbank como analista de datos, empiezo el 5 de enero!!",
    negatives: [
      { day: 90, text: "estoy harta de mi trabajo, mi jefa no me deja respirar" },
      { day: 176, text: "el 5 de enero es el cumple de mi hermano" },
    ],
    q: {
      exacta: "chamba Interbank analista datos",
      parafrasis: "en qué banco va a trabajar Ana",
      sinonimo: "nuevo empleo de mi amiga",
      ruido: "ana consigio chamba en interbank??",
    },
  },
];

// ── escenarios temporales: 10 escenarios × 2 consultas ───────────────────────

interface Temporal {
  key: string;
  chat: ChatKey;
  versions: { day: number; hour: number; text: string; fromMe?: boolean }[];
  /** Índice de la versión relevante. */
  relevant: number;
  q: [string, string];
}

const TEMPORALS: Temporal[] = [
  {
    key: "cena", chat: "ana", relevant: 1,
    versions: [
      { day: 154, hour: 18, text: "cenamos en el Chifa Titi el sábado a las 8?" },
      { day: 155, hour: 12, text: "mejor cambiamos al Tanta de Miraflores, el chifa estaba lleno" },
    ],
    q: ["dónde quedamos para cenar al final", "restaurante de la cena del sábado"],
  },
  {
    key: "presupuesto", chat: "jefe", relevant: 2,
    versions: [
      { day: 100, hour: 9, text: "la reunión de presupuesto es el martes a las 9am" },
      { day: 101, hour: 17, text: "se pasa la reunión de presupuesto al miércoles 3pm" },
      { day: 103, hour: 10, text: "confirmado: reunión de presupuesto el jueves a las 11am" },
    ],
    q: ["a qué hora quedó finalmente la reunión de presupuesto", "reunión presupuesto hora"],
  },
  {
    key: "alquiler-monto", chat: "casero", relevant: 1,
    versions: [
      { day: 5, hour: 10, text: "el alquiler sigue en 1400 soles como el año pasado" },
      { day: 150, hour: 10, text: "le aviso que desde diciembre el alquiler sube a 1500 soles" },
    ],
    q: ["cuánto es el alquiler ahora", "monto actual del alquiler"],
  },
  {
    key: "cardiologo", chat: "mama", relevant: 1,
    versions: [
      { day: 20, hour: 9, text: "tu control con el cardiólogo es el 5 de julio en el Rebagliati" },
      { day: 140, hour: 9, text: "el próximo control con el cardiólogo es el 9 de diciembre a las 7am" },
    ],
    q: ["cuándo es el próximo control del cardiólogo de mi mamá", "control cardiólogo fecha"],
  },
  {
    key: "numero-carlos", chat: "carlos", relevant: 1,
    versions: [
      { day: 10, hour: 15, text: "anota mi número del trabajo 912 345 678" },
      { day: 130, hour: 15, text: "cambié de número, el nuevo es 987 654 321, borra el otro" },
    ],
    q: ["cuál es el número actual de Carlos", "número nuevo de celular"],
  },
  {
    key: "navidad", chat: "familia", relevant: 1,
    versions: [
      { day: 150, hour: 20, text: "la cena de navidad será en casa de la abuela como siempre" },
      { day: 172, hour: 21, text: "cambio de planes: la cena de navidad es en mi casa, la abuela está delicada" },
    ],
    q: ["dónde es la cena de navidad este año", "cena navidad casa"],
  },
  {
    key: "dental-hora", chat: "dental", relevant: 1,
    versions: [
      { day: 120, hour: 10, text: "su limpieza dental está programada para el lunes 9am" },
      { day: 122, hour: 10, text: "reprogramamos su limpieza dental para el miércoles a las 5pm" },
    ],
    q: ["al final cuándo es la limpieza dental", "limpieza dental hora"],
  },
  {
    key: "mancora", chat: "ana", relevant: 0,
    versions: [
      { day: 12, hour: 21, text: "y si nos vamos a Máncora en julio? hay ofertas de pasajes" },
      { day: 25, hour: 21, text: "ya reservé el hotel en Máncora, el de la playa" },
      { day: 160, hour: 21, text: "extraño Máncora, hay que volver el próximo verano" },
    ],
    q: ["la primera vez que Ana propuso ir a Máncora", "cuando se planteó por primera vez el viaje a Máncora"],
  },
  {
    key: "aumento", chat: "jefe", relevant: 0,
    versions: [
      { day: 35, hour: 16, text: "en la evaluación de julio vemos tu aumento, sigue así" },
      { day: 150, hour: 16, text: "el aumento ya está aprobado, se refleja en la planilla de enero" },
    ],
    q: ["qué me dijo el jefe en julio sobre el aumento", "lo que se habló del aumento antes de la evaluación"],
  },
  {
    key: "mudanza", chat: "carlos", relevant: 2,
    versions: [
      { day: 60, hour: 19, text: "me voy a mudar a Lince en septiembre" },
      { day: 85, hour: 19, text: "al final la mudanza a Lince se atrasa a octubre" },
      { day: 115, hour: 19, text: "ya me mudé! nueva dirección: Jr. Risso 410, Lince" },
    ],
    q: ["cuál es la dirección nueva de Carlos", "dónde vive Carlos ahora después de la mudanza"],
  },
];

// ── relleno ──────────────────────────────────────────────────────────────────

const GENERIC = [
  "hola", "buenas", "buenos días", "holi", "qué tal", "ok", "dale", "ya", "listo", "sale", "perfecto",
  "jaja sí", "jajaja", "jajajaja qué risa", "👍", "😂😂", "gracias!!", "de nada", "cuídate", "ya llegué a casa",
  "voy saliendo", "estoy en el bus", "te llamo en un rato", "no tengo saldo", "mándame la ubicación",
  "qué vas a almorzar?", "hice arroz con pollo", "se fue la luz en mi zona", "el internet está lento",
  "qué calor hace hoy", "está garuando otra vez", "el tráfico está horrible en la Javier Prado",
  "me quedé dormido", "estoy cansadísimo", "qué serie estás viendo?", "buenas noches", "feliz día!",
  "ahorita no puedo, luego te escribo", "ya vi tu mensaje", "nos vemos", "en serio?", "nooo", "qué bien!",
  "me avisas cuando llegues", "ya estoy mejor", "todo bien por allá?", "uff qué semana",
];
const ACTS = [
  "ir al banco", "hacer las compras", "lavar la ropa", "ir al gimnasio", "llamar a mi tía", "pasar por la farmacia",
  "recoger a los chicos", "pagar la luz", "ver la serie", "sacar la basura", "ir al mercado", "cortarme el pelo",
  "terminar unas cosas", "ordenar el cuarto", "arreglar la bici", "comprar pan", "planchar la ropa",
];
const WHEN = [
  "hoy", "mañana", "el lunes", "el martes", "el miércoles", "el jueves", "el viernes", "el sábado", "el domingo",
  "el fin de semana", "en la tarde", "en la noche", "más tarde", "temprano",
];
const FRAMES = ["tengo que {a} {w}", "{w} voy a {a}", "puedes {a} {w}?", "acuérdate de {a} {w}", "no pude {a}, lo hago {w}"];

const PER_CHAT: Record<ChatKey, { rate: number; extra: string[] }> = {
  ana: {
    rate: 4,
    extra: [
      "amiga te cuento algo", "chismeee", "viste lo que subió Vale?", "vamos por un café?", "qué te vas a poner?",
      "ya salí del trabajo", "mi jefa otra vez con sus cosas", "hay que salir este finde", "te extraño!",
      "me compré unas zapatillas", "fuimos al cine con mi prima", "qué peli vemos?", "Toby está durmiendo",
    ],
  },
  mama: {
    rate: 3,
    extra: [
      "hija ya comiste?", "bendiciones", "llámame cuando puedas", "tu papá te manda saludos", "abrígate que hace frío",
      "ya fui al mercado", "la vecina preguntó por ti", "cuándo vienes a almorzar?", "tómate tus vitaminas",
      "fui a misa temprano", "estoy viendo la novela",
    ],
  },
  jefe: {
    rate: 3,
    extra: [
      "ya envié el correo", "revisa el excel que te mandé", "hay que actualizar la presentación", "el cliente no responde",
      "ok jefe", "ya lo reviso", "te mando el archivo", "estoy en reunión, te escribo luego", "buen trabajo",
      "mañana hay reunión de equipo a las 9", "no te olvides de marcar asistencia", "el sistema está caído",
      "hay que cerrar el mes", "pásame los números de ventas",
    ],
  },
  casero: {
    rate: 1,
    extra: [
      "buenas tardes señor", "ok, gracias", "el portón está malogrado", "ya sacaron la basura?", "hay corte de agua mañana",
      "los vecinos del 3 hacen bulla", "llegó un paquete para usted", "el ascensor está en mantenimiento",
    ],
  },
  carlos: {
    rate: 2,
    extra: [
      "habla causa", "qué fue?", "un partido de play?", "viste el partido?", "la U ganó jaja", "salimos el viernes?",
      "tienes el cargador?", "manya esto", "todo tranqui", "estoy en la chamba", "unas chelas el sábado?",
    ],
  },
  dental: {
    rate: 0.3,
    extra: [
      "Clínica dental: le recordamos confirmar su asistencia", "gracias por su preferencia", "promoción de blanqueamiento este mes",
      "su comprobante fue enviado a su correo",
    ],
  },
  familia: {
    rate: 3,
    extra: [
      "buenos días familia", "🙏🙏", "feliz cumpleaños tío!!", "qué lindas fotos", "quién viene el domingo?",
      "la abuela manda bendiciones", "miren este video jaja", "felicitaciones sobrina!", "a qué hora el almuerzo?",
      "yo llevo la gaseosa", "el tío Pepe ya llegó de viaje",
    ],
  },
};

const FAMILY_MEMBERS = ["51922000001@s.whatsapp.net", "51922000002@s.whatsapp.net", "51922000003@s.whatsapp.net"];

/** mulberry32: PRNG pequeño y determinista. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function row(id: string, chat: ChatKey, ts: number, text: string, fromMe: boolean, rnd?: () => number): MessageRow {
  const jid = CHATS[chat];
  const sender = fromMe ? null : chat === "familia" ? FAMILY_MEMBERS[Math.floor((rnd ?? Math.random)() * 3)]! : jid;
  return { id, chat_jid: jid, sender_jid: sender, from_me: fromMe ? 1 : 0, timestamp: ts, text, message_type: "text", quoted_id: null };
}

function filler(scale: number, seed: number): MessageRow[] {
  const rnd = prng(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)]!;
  const out: MessageRow[] = [];
  let n = 0;
  for (let rep = 0; rep < scale; rep++) {
    for (let day = 0; day < DAYS; day++) {
      for (const chat of Object.keys(PER_CHAT) as ChatKey[]) {
        const { rate, extra } = PER_CHAT[chat];
        // número de mensajes del día ~ geométrica con media `rate`
        let count = 0;
        while (rnd() < rate / (rate + 1) && count < 15) count++;
        for (let i = 0; i < count; i++) {
          const r = rnd();
          const text =
            r < 0.45 ? pick(GENERIC) : r < 0.75 ? pick(extra) : pick(FRAMES).replace("{a}", pick(ACTS)).replace("{w}", pick(WHEN));
          const ts = at(day, 7 + Math.floor(rnd() * 16), Math.floor(rnd() * 60)) + rep * 1000 + i;
          out.push(row(`f-${n++}`, chat, ts, text, rnd() < 0.5, rnd));
        }
      }
    }
  }
  return out;
}

export interface Bank {
  messages: MessageRow[];
  queries: BankQuery[];
}

/**
 * Construye el banco. `fillerScale` multiplica solo el relleno (para medir
 * latencia con un historial más grande); las consultas y agujas no cambian.
 */
export function buildBank(opts: { fillerScale?: number } = {}): Bank {
  const messages: MessageRow[] = filler(opts.fillerScale ?? 1, 20261224);
  const queries: BankQuery[] = [];
  const rnd = prng(7);

  TOPICS.forEach((tp, i) => {
    const split: Split = i % 2 === 0 ? "train" : "test";
    const targetId = `n-${tp.key}`;
    messages.push(row(targetId, tp.chat, at(tp.day, tp.hour, 17), tp.target, tp.fromMe ?? false, rnd));
    tp.negatives.forEach((ng, j) =>
      messages.push(row(`x-${tp.key}-${j}`, tp.chat, at(ng.day, tp.hour, 23 + j), ng.text, ng.fromMe ?? false, rnd))
    );
    const scopes: Record<keyof Topic["q"], "chat" | "global"> = { exacta: "global", parafrasis: "chat", sinonimo: "chat", ruido: "global" };
    for (const cat of ["exacta", "parafrasis", "sinonimo", "ruido"] as const) {
      queries.push({
        id: `${tp.key}/${cat}`,
        category: cat,
        split,
        text: tp.q[cat],
        scope: scopes[cat],
        chatJid: CHATS[tp.chat],
        relevant: [targetId],
      });
    }
  });

  TEMPORALS.forEach((tm, i) => {
    const split: Split = i % 2 === 0 ? "train" : "test";
    tm.versions.forEach((v, j) => messages.push(row(`t-${tm.key}-${j}`, tm.chat, at(v.day, v.hour, 41), v.text, v.fromMe ?? false, rnd)));
    tm.q.forEach((text, j) =>
      queries.push({
        id: `${tm.key}/temporal-${j}`,
        category: "temporal",
        split,
        text,
        scope: j === 0 ? "chat" : "global",
        chatJid: CHATS[tm.chat],
        relevant: [`t-${tm.key}-${tm.relevant}`],
      })
    );
  });

  return { messages, queries };
}
