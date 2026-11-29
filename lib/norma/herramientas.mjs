/**
 * Herramientas MCP de «la norma»: abrir_proyecto (leer al empezar) y registrar (escribir al
 * terminar), el texto de `instructions` que el servidor da a los clientes y el freno de títulos
 * sin hub de create_ki.
 *
 * Por qué aquí y no en scripts/mcp-ki-server.mjs: el servidor corre en vivo en todas las sesiones
 * de Claude; cuanto menos se toque, mejor. Aquí vive la lógica y allí solo el cableado.
 * Ninguna función lanza: devuelven { ok: false, error } con un mensaje que el modelo puede seguir.
 */
import fs from 'node:fs';
import path from 'node:path';
import { cargarConfig, resolverProyecto, hubsConocidos } from './config.mjs';
import { registrar } from './bitacora.mjs';
import { abrirProyecto } from './proyecto.mjs';

/**
 * Lo que el servidor devuelve en `instructions` (initialize). Claude Code lo carga al empezar la
 * sesión aunque las herramientas estén diferidas, y lo corta a 4.096 caracteres; otros clientes
 * pueden cortar antes, así que la primera frase lleva la norma entera. Tope propio: 1.200.
 */
export const INSTRUCCIONES = [
  'Open Brain es la base de conocimiento de Nacho (reglas, decisiones y pendientes de sus proyectos) y la base de toda tarea: ábrela con `abrir_proyecto` o `search_brain`, ciérrala con `registrar` y, si el Brain no responde, dilo y no sigas a ciegas.',
  '',
  'AL EMPEZAR, antes de editar o decidir:',
  '1. `abrir_proyecto` con el proyecto en curso (o con la ruta de trabajo en «carpeta»): devuelve sus reglas vigentes, los pendientes abiertos y las últimas entradas.',
  '2. `search_brain` con lo que vayas a tocar, en lenguaje natural.',
  '3. `get_ki` para leer cada ficha que vayas a usar: un extracto no basta. Cita las fuentes como [[id]].',
  'Para preguntas de lista («¿qué proyectos usan X?»): `enumerar_fichas`.',
  '',
  'AL TERMINAR una tarea con cambios o decisiones:',
  '4. `registrar` con lo hecho, lo pendiente, las decisiones de Nacho y los fallos con su regla. Añade a la bitácora del proyecto; no sobrescribe nada.',
  '',
  'AL ESCRIBIR:',
  '- `update_ki` SUSTITUYE entero el cuerpo de la ficha: úsalo solo tras leerla con `get_ki`. Para añadir, `registrar`.',
  '- `create_ki`: el título empieza por su hub entre corchetes, p. ej. «[ref] …».',
  '',
  'SI EL BRAIN NO RESPONDE o una herramienta falla: dilo con el error; no supongas lo que diría.',
].join('\n');

const LISTA = (descripcion) => ({ type: 'array', items: { type: 'string' }, description: descripcion });

/** Definiciones para tools/list. Sin «default» en los esquemas (ver el servidor: 17-sep-2026). */
export const HERRAMIENTAS_NORMA = [
  {
    name: 'abrir_proyecto',
    description: 'ABRE el trabajo en un proyecto: devuelve en menos de 2 KB sus reglas vigentes, los pendientes abiertos, las últimas entradas de su bitácora y por dónde empezar (índice del hub y ficha maestra). Llámala AL EMPEZAR cualquier tarea, antes de editar o decidir; después busca lo concreto con search_brain.',
    inputSchema: {
      type: 'object',
      properties: {
        proyecto: { type: 'string', description: 'Nombre o id del proyecto, o de su hub (p. ej. "openbrain"). Si no lo sabes, usa carpeta.' },
        carpeta: { type: 'string', description: 'Ruta absoluta de la carpeta de trabajo: el Brain deduce el proyecto.' },
        format: { type: 'string', enum: ['markdown', 'json'], description: "Si 'json', devuelve JSON estructurado. Por defecto markdown." },
      },
      required: [],
    },
  },
  {
    name: 'registrar',
    description: 'CIERRA una tarea: añade una entrada fechada a la bitácora del proyecto con lo hecho, lo pendiente, las decisiones de Nacho y los fallos con su regla. NUNCA sobrescribe nada (a diferencia de update_ki), numera los pendientes (p-N) y reindexa sola. Llámala AL TERMINAR cualquier tarea con cambios o decisiones. Varias llamadas de la misma sesión amplían la misma entrada.',
    inputSchema: {
      type: 'object',
      properties: {
        proyecto: { type: 'string', description: 'Nombre o id del proyecto (o de su hub). El mismo que en abrir_proyecto.' },
        titulo: { type: 'string', description: 'Qué tarea se cierra, en una línea (máx. 120 caracteres).' },
        hecho: LISTA('Lo hecho, con la prueba que lo demuestra (comando, dato, commit). Una frase por elemento.'),
        pendiente: LISTA('Lo que queda por hacer. Cada elemento recibe un id p-N.'),
        decisiones: LISTA('Decisiones de Nacho tomadas en esta tarea, con su motivo.'),
        fallos: {
          type: 'array',
          description: 'Fallos vistos y la regla que evita repetirlos.',
          items: { type: 'object', properties: { fallo: { type: 'string' }, regla: { type: 'string' } }, required: ['fallo', 'regla'] },
        },
        resueltos: LISTA('Ids de pendientes anteriores que quedan resueltos (p. ej. "p-3").'),
        sesion: { type: 'string', description: 'Opcional: id de la sesión de trabajo, para agrupar sus entradas.' },
        hub: { type: 'string', description: 'Opcional: hub del proyecto, solo si el Brain aún no lo conoce.' },
        carpeta: { type: 'string', description: 'Opcional: ruta de trabajo, si no sabes el nombre del proyecto.' },
        ki: { type: 'string', description: 'Opcional: id de una ficha existente; la entrada se añade a su bitácora en vez de a la del proyecto.' },
        format: { type: 'string', enum: ['markdown', 'json'], description: "Si 'json', devuelve JSON estructurado. Por defecto markdown." },
      },
      required: ['titulo', 'hecho'],
    },
  },
];

const texto = (valor) => (typeof valor === 'string' ? valor.trim() : '');
const RE_HUB = /^[a-z0-9áéíóúñü][a-z0-9áéíóúñü-]{0,39}$/;
const RE_PREFIJO = /^\s*\[([^\]\n]{1,40})\]\s*\S/;

function configSegura(config) {
  try { return config || cargarConfig(); } catch { return {}; }
}

/**
 * ¿A este cliente se le aplican los frenos de escritura (update_ki que recorta, create_ki sin hub)?
 * Solo a los clientes LLM conocidos. Un nombre genérico («mcp» es el que manda por defecto el SDK
 * de Python, y es como se presenta CLI-QUE) o la falta de nombre es una app propia que escribe por
 * programa o un editor con una persona delante: se le deja como siempre.
 */
const RE_CLIENTE_LLM = /claude|local-agent|cowork|cursor|antigravity|windsurf|cline|codex|gemini|chatgpt|copilot|vscode|visual studio|zed|goose|opencode|continue/i;
export function clienteConFrenos(nombre) {
  const n = texto(nombre);
  return n && RE_CLIENTE_LLM.test(n) ? n : '';
}

/** Hubs válidos: los que tienen índice en el almacén (indice-hub-<hub>) más los de la configuración. */
export function hubsDelAlmacen(dirKIs, config) {
  const hubs = new Set();
  try {
    for (const nombre of fs.readdirSync(dirKIs)) {
      if (!nombre.startsWith('indice-hub-')) continue;
      const hub = nombre.slice('indice-hub-'.length).normalize('NFC');
      if (RE_HUB.test(hub)) hubs.add(hub);
    }
  } catch { /* almacén ausente: solo los de la configuración */ }
  try { for (const hub of hubsConocidos(configSegura(config))) hubs.add(hub); } catch { /* sin configuración */ }
  return hubs;
}

/**
 * ¿Puede create_ki crear una ficha con este título? Desde octubre de 2026 el 90 % de las fichas
 * nuevas nacía sin «[hub]» y quedaba fuera de todo índice y de las búsquedas por hub.
 * Solo frena a clientes identificados (los LLM mandan clientInfo); un cliente sin identificar
 * —apps propias que crean fichas por programa— pasa como hasta ahora.
 */
export function evaluarTitulo({ titulo, hubs, cliente = null, sinHub = false } = {}) {
  const validos = hubs instanceof Set ? hubs : new Set(Array.isArray(hubs) ? hubs : []);
  const m = RE_PREFIJO.exec(typeof titulo === 'string' ? titulo : '');
  const hub = m ? m[1].trim().toLowerCase() : null;
  if (hub && validos.has(hub)) return { permitir: true, hub, motivo: null };
  if (sinHub === true || !texto(cliente) || validos.size === 0) return { permitir: true, hub: null, motivo: null };
  const lista = [...validos].sort().map((h) => `[${h}]`).join(' ');
  const motivo = (hub ? `«[${hub}]» no es un hub del Brain. ` : 'Al título le falta el hub. ')
    + `El título de una ficha empieza por su hub entre corchetes: ${lista}. `
    + 'Saber general reutilizable va en [ref]; lo de un proyecto, en el hub de ese proyecto. '
    + 'Si solo quieres dejar constancia de una tarea, usa registrar (va a la bitácora del proyecto). '
    + 'Para crear la ficha sin hub a propósito, repite con sin_hub: true.';
  return { permitir: false, hub, motivo };
}

/** Proyecto a partir de lo que mande el cliente: nombre (o hub), carpeta, y un hub de reserva. */
export function resolverPeticion(args, { dirKIs, config } = {}) {
  const cfg = configSegura(config);
  const nombre = texto(args?.proyecto);
  const carpeta = texto(args?.carpeta);
  if (!nombre && !carpeta) return null;
  let ficha = resolverProyecto(cfg, nombre ? { nombre } : { carpeta });
  if (!ficha.conocido && nombre && carpeta) {
    const porCarpeta = resolverProyecto(cfg, { carpeta });
    if (porCarpeta.conocido) ficha = porCarpeta;
  }
  const hubPedido = texto(args?.hub).toLowerCase();
  if (!ficha.hub && hubPedido && hubsDelAlmacen(dirKIs, cfg).has(hubPedido)) ficha = { ...ficha, hub: hubPedido };
  // Un nombre que es un hub con índice pero no figura en la configuración sigue siendo ese hub.
  if (!ficha.hub && !ficha.conocido && nombre && hubsDelAlmacen(dirKIs, cfg).has(ficha.id)) ficha = { ...ficha, hub: ficha.id, conocido: true };
  return ficha;
}

/** abrir_proyecto → { ok, texto, datos }. */
export function manejarAbrirProyecto(args, { dirKIs, config, ahora } = {}) {
  try {
    const ficha = resolverPeticion(args, { dirKIs, config });
    if (!ficha) return { ok: false, error: 'abrir_proyecto: indica «proyecto» (nombre del proyecto o de su hub) o «carpeta» (ruta de trabajo).' };
    const r = abrirProyecto({ proyecto: ficha }, { dirKIs, ahora, maxCaracteres: 2000 });
    return { ok: true, texto: r.texto, datos: { proyecto: ficha, ...r, texto: undefined } };
  } catch (error) {
    return { ok: false, error: `abrir_proyecto: ${error?.message || error}` };
  }
}

/** registrar → { ok, texto, datos }. */
export function manejarRegistrar(args, { dirKIs, config, ahora, reindexar } = {}) {
  try {
    const ki = texto(args?.ki);
    const ficha = ki ? null : resolverPeticion(args, { dirKIs, config });
    if (!ki && !ficha) return { ok: false, error: 'registrar: indica «proyecto» (nombre del proyecto o de su hub), «carpeta» (ruta de trabajo) o «ki» (id de una ficha).' };
    const r = registrar({
      proyecto: ficha || undefined, ki: ki || undefined, titulo: args?.titulo, hecho: args?.hecho, pendiente: args?.pendiente,
      decisiones: args?.decisiones, fallos: args?.fallos, resueltos: args?.resueltos, sesion: args?.sesion,
    }, { dirKIs, ahora, reindexar });
    if (!r.ok) return { ok: false, error: `registrar: ${r.error}` };
    const avisos = [...(r.avisos || [])];
    if (ficha && !ficha.hub) avisos.push(`el proyecto «${ficha.nombre}» no tiene hub: pásalo con hub="…" o dalo de alta en ~/.openbrain/norma.json`);
    const lineas = [
      `Registrado en [[${r.kiId}]] (${r.artefacto})${r.ampliacion ? ' como ampliación de la entrada de esta sesión' : ''}${r.creadoKI ? ' — bitácora nueva' : ''}.`,
    ];
    if (r.pendientes?.length) lineas.push(`Pendientes nuevos: ${r.pendientes.map((p) => p.id).join(', ')}.`);
    if (r.resueltos?.length) lineas.push(`Resueltos: ${r.resueltos.join(', ')}.`);
    if (r.enlaceIndice === 'añadido') lineas.push('La bitácora queda enlazada en el índice de su hub.');
    if (avisos.length) lineas.push(`Avisos: ${avisos.join('; ')}.`);
    return { ok: true, texto: lineas.join('\n'), datos: { ...r, avisos, ruta: path.basename(r.ruta || '') } };
  } catch (error) {
    return { ok: false, error: `registrar: ${error?.message || error}` };
  }
}
