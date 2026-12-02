/**
 * Configuración de «la norma» de Open Brain: consultar el Brain antes de modificar ficheros y
 * registrar en él antes de dar el turno por terminado.
 *
 * Por qué existe: la norma se impone desde hooks de Claude Code que corren en CADA llamada de
 * herramienta. Todos necesitan saber lo mismo —en qué modo está la norma y a qué proyecto
 * pertenece la carpeta de trabajo— y necesitan saberlo sin poder fallar, porque un hook que
 * lanza rompe la sesión entera. Por eso aquí:
 *   - nada lanza: con el fichero ausente, corrupto o ilegible se devuelven los valores por
 *     defecto (con `_error` y el motivo) y la norma queda en «aviso», que no bloquea;
 *   - lo inválido se descarta campo a campo (`_descartes` dice qué): un valor mal escrito no
 *     tumba el resto de la configuración;
 *   - la configuración se guarda en caché por fichero, así que consultarla cuesta un `stat`.
 *
 * El despliegue es gradual a propósito: la norma arranca en «aviso» y pasa a «candado» por
 * fechas y por proyecto (`despliegue`), con un interruptor manual y una variable de entorno
 * por encima para poder apagarla sin tocar nada más.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Modos de la norma, del más permisivo al más estricto. */
export const MODOS = Object.freeze(['off', 'aviso', 'candado']);
const INTERRUPTORES = ['auto', ...MODOS];
const SIN_PROYECTO = 'sin-proyecto';
// norma.json es pequeño y se escribe a mano. El tope evita leer de forma síncrona, dentro de un
// hook, un fichero enorme que haya acabado en esa ruta por error.
const MAX_BYTES_CONFIG = 512 * 1024;
const MAX_RUTAS_EN_CACHE = 16;
// Tope de lo que se procesa de un texto o de una ruta: nadie tiene nombres así de largos y evita
// normalizar megas si llega basura.
const MAX_LARGO_TEXTO = 1000;
const MAX_LARGO_RUTA = 4096;
const MAX_LARGO_SLUG = 40;

// ── Rutas ────────────────────────────────────────────────────────────────────

function carpetaOpenBrain() {
  // os.homedir() lanza si el usuario no tiene carpeta personal; un hook no puede caerse por eso.
  try { return path.join(os.homedir(), '.openbrain'); } catch { return path.join(os.tmpdir(), '.openbrain'); }
}

function delEntorno(nombre) {
  const valor = process.env[nombre];
  return typeof valor === 'string' && valor.trim() ? valor : null;
}

/** Ruta de norma.json. Se calcula en cada llamada: los tests (y el usuario) cambian el entorno. */
export function rutaNorma() {
  return delEntorno('OPENBRAIN_NORMA_FILE') || path.join(carpetaOpenBrain(), 'norma.json');
}

/** Carpeta del estado de la norma (sesiones, avisos y errores). Se calcula en cada llamada. */
export function dirNorma() {
  return delEntorno('OPENBRAIN_NORMA_DIR') || path.join(carpetaOpenBrain(), 'norma');
}

// Foto de las rutas en el momento de importar. Están por comodidad: el código debe llamar a
// rutaNorma() y dirNorma(), porque estas constantes no se enteran de un cambio del entorno.
export const RUTA_NORMA = rutaNorma();
export const DIR_NORMA = dirNorma();

// ── Valores por defecto ──────────────────────────────────────────────────────

function congelar(valor) {
  if (valor && typeof valor === 'object') Object.values(valor).forEach(congelar);
  return Object.freeze(valor);
}

/**
 * Valores por defecto. Están congelados: los comparten todos los que cargan la configuración y
 * un cambio accidental en uno contaminaría a los demás. `cargarConfig` devuelve siempre una
 * copia que sí se puede modificar.
 */
export const CONFIG_POR_DEFECTO = congelar({
  interruptor: 'auto', // 'auto' | 'off' | 'aviso' | 'candado'
  // Reglas por fecha. `ambito` es 'todo' o una lista de ids de proyecto.
  despliegue: [{ desde: '2026-11-22', modo: 'aviso', ambito: 'todo' }],
  // Tras N denegaciones seguidas sin lectura se deja pasar avisando: nunca un bloqueo sin salida.
  // caducaHoras: una consulta al Brain vale ese tiempo; pasado, hay que volver a consultar (0 = no caduca).
  lectura: { maxDenegaciones: 3, caducaHoras: 4 },
  escritura: { minEdiciones: 1, graciaMin: 20, maxBloqueosPorSesion: 6 },
  titulares: { activo: true, max: 5, maxCaracteres: 1200, minVecScore: 0.86, timeoutMs: 1500 },
  inicio: { maxCaracteres: 1500 },
  // { id, nombre, hub, carpetas: [rutas absolutas], alias: [...], maestro: '<id del KI maestro>' }
  proyectos: [],
});

// ── Utilidades ───────────────────────────────────────────────────────────────

const esObjeto = (valor) => valor !== null && typeof valor === 'object' && !Array.isArray(valor);
const textoLimpio = (valor) => (typeof valor === 'string' ? valor.trim() : '');

// Claves que nunca se copian del JSON. Las que empiezan por «_» están reservadas a las marcas
// internas (`_error`, `_descartes`); así, además, «_nota» sirve de comentario en norma.json y
// «__proto__» no entra. Las que ya existen en Object.prototype tampoco: pisarían métodos.
const esReservada = (clave) => clave.startsWith('_') || clave in Object.prototype;
const entradas = (objeto) => Object.entries(objeto).filter(([clave]) => !esReservada(clave));

function clonar(valor) {
  if (Array.isArray(valor)) return valor.map(clonar);
  if (!esObjeto(valor)) return valor;
  const copia = {};
  for (const [clave, dato] of Object.entries(valor)) {
    if (clave !== '__proto__') copia[clave] = clonar(dato);
  }
  return copia;
}

function resumen(valor) {
  try { return String(JSON.stringify(valor)).slice(0, 60); } catch { return typeof valor; }
}

const DIACRITICOS = /[̀-ͯ]/g;

// Minúsculas, sin acentos y con todo lo que no sea [a-z0-9] convertido en un guion. Es la forma
// en que se comparan nombres e ids: «Tienda Demo», «tienda_demo» y «TIÉNDA-DEMO» son lo mismo.
function plegar(texto) {
  return String(texto).slice(0, MAX_LARGO_TEXTO).normalize('NFD').replace(DIACRITICOS, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// Clave de comparación. Si al plegar no queda nada (un nombre en otro alfabeto), se compara el
// texto tal cual: así dos nombres sin letras latinas no pasan por iguales por quedarse vacíos.
function claveDe(texto) {
  return plegar(texto) || String(texto).slice(0, MAX_LARGO_TEXTO).normalize('NFC').trim().toLowerCase();
}

function enLista(valor, lista) {
  const texto = textoLimpio(valor).toLowerCase();
  return lista.includes(texto) ? texto : null;
}

// ── Validación de norma.json ─────────────────────────────────────────────────

const entero = (min, max) => (v) => Number.isInteger(v) && v >= min && v <= max;
const numero = (min, max) => (v) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const booleano = (v) => typeof v === 'boolean';

// Qué se acepta en cada campo de las secciones que se fusionan con los valores por defecto.
// Los topes de `maxDenegaciones` y `maxBloqueosPorSesion` existen para que ningún norma.json
// pueda convertir la norma en un bloqueo sin salida; los de caracteres y tiempo, para que
// tampoco pueda llenar el contexto ni dejar colgado un hook.
const SECCIONES = {
  lectura: { maxDenegaciones: entero(0, 50), caducaHoras: numero(0, 720) },
  escritura: {
    minEdiciones: entero(1, 1000),
    graciaMin: numero(0, Number.MAX_SAFE_INTEGER),
    maxBloqueosPorSesion: entero(0, 50),
  },
  titulares: {
    activo: booleano,
    max: entero(0, 50),
    maxCaracteres: entero(0, 20000),
    minVecScore: numero(0, 1),
    timeoutMs: entero(1, 30000),
  },
  inicio: { maxCaracteres: entero(0, 20000) },
};

function fusionarSeccion(destino, nombre, valor, descartes) {
  if (!esObjeto(valor)) { descartes.push(`${nombre}: se esperaba un objeto, no ${resumen(valor)}`); return; }
  for (const [campo, dato] of entradas(valor)) {
    if (dato === null) continue; // null = «no lo fijo»: se queda el valor por defecto
    const valida = Object.hasOwn(SECCIONES[nombre], campo) ? SECCIONES[nombre][campo] : null;
    // Un campo que este módulo no conoce se conserva: puede ser de otro módulo de la norma.
    if (!valida || valida(dato)) destino[campo] = dato;
    else descartes.push(`${nombre}.${campo}: valor inválido ${resumen(dato)}`);
  }
}

const FECHA = /^(\d{4})-(\d{2})-(\d{2})$/;

// 'AAAA-MM-DD' de un día que existe, o null. En ese formato las fechas se comparan como texto.
function fechaValida(valor) {
  const m = FECHA.exec(textoLimpio(valor));
  if (!m) return null;
  const [anio, mes, dia] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const fecha = new Date(Date.UTC(anio, mes - 1, dia));
  const existe = fecha.getUTCFullYear() === anio && fecha.getUTCMonth() === mes - 1 && fecha.getUTCDate() === dia;
  return existe ? m[0] : null;
}

// 'todo', una lista de ids o null. Un id suelto («acme») vale por la lista de un elemento. Sin
// ámbito, la regla NO vale: si alguien escribe mal la clave, una regla pensada para un proyecto
// no puede acabar aplicándose a todos.
function ambitoValido(valor) {
  if (typeof valor === 'string') {
    const texto = valor.trim();
    if (!texto) return null;
    return texto.toLowerCase() === 'todo' ? 'todo' : [texto];
  }
  if (!Array.isArray(valor)) return null;
  return valor.map(textoLimpio).filter(Boolean);
}

function reglaValida(cruda) {
  if (!esObjeto(cruda)) return null;
  const desde = fechaValida(cruda.desde);
  const modo = enLista(cruda.modo, MODOS);
  const ambito = ambitoValido(cruda.ambito);
  if (!desde || !modo || !ambito) return null;
  return { ...Object.fromEntries(entradas(cruda)), desde, modo, ambito };
}

function reglasValidas(lista, descartes) {
  const reglas = [];
  lista.forEach((cruda, i) => {
    const regla = reglaValida(cruda);
    if (regla) reglas.push(regla);
    else descartes.push(`despliegue[${i}]: regla inválida ${resumen(cruda)}`);
  });
  return reglas;
}

const comoLista = (valor) => (typeof valor === 'string' ? [valor] : Array.isArray(valor) ? valor : []);
const esRutaDeProyecto = (texto) => path.isAbsolute(texto) || texto === '~' || texto.startsWith('~/');

function hubCanonico(valor) {
  // Los hubs se comparan en minúsculas en todo el Brain («[Demo] …» y «[demo] …» son el mismo).
  return textoLimpio(valor).normalize('NFC').toLowerCase() || null;
}

function carpetasValidas(valor, donde, descartes) {
  // Las rutas NO se recortan: una carpeta puede acabar en espacio y ese espacio forma parte de ella.
  return comoLista(valor).filter((ruta) => {
    const vale = typeof ruta === 'string' && ruta.length > 0 && ruta.length <= MAX_LARGO_RUTA && esRutaDeProyecto(ruta);
    if (!vale) descartes.push(`${donde}.carpetas: se ignora ${resumen(ruta)} (no es una ruta absoluta)`);
    return vale;
  });
}

function proyectoValido(crudo, donde, descartes) {
  const id = esObjeto(crudo) ? textoLimpio(crudo.id) : '';
  if (!id) { descartes.push(`${donde}: no es un proyecto con «id»`); return null; }
  return {
    ...Object.fromEntries(entradas(crudo)), // lo que no conoce este módulo se conserva
    id,
    nombre: textoLimpio(crudo.nombre) || id,
    hub: hubCanonico(crudo.hub),
    carpetas: carpetasValidas(crudo.carpetas, donde, descartes),
    alias: comoLista(crudo.alias).map(textoLimpio).filter(Boolean),
    maestro: textoLimpio(crudo.maestro) || null,
  };
}

function proyectosValidos(lista, descartes) {
  const vistos = new Set();
  const proyectos = [];
  lista.forEach((crudo, i) => {
    const proyecto = proyectoValido(crudo, `proyectos[${i}]`, descartes);
    if (!proyecto) return;
    const clave = claveDe(proyecto.id);
    if (vistos.has(clave)) { descartes.push(`proyectos[${i}]: id repetido «${proyecto.id}»`); return; }
    vistos.add(clave);
    proyectos.push(proyecto);
  });
  return proyectos;
}

// Claves de la raíz que no se fusionan: o valen enteras o se quedan como estaban.
const RAIZ = {
  interruptor(config, valor, descartes) {
    const interruptor = enLista(valor, INTERRUPTORES);
    if (interruptor) config.interruptor = interruptor;
    else descartes.push(`interruptor: valor inválido ${resumen(valor)}`);
  },
  despliegue(config, valor, descartes) {
    if (Array.isArray(valor)) config.despliegue = reglasValidas(valor, descartes);
    else descartes.push(`despliegue: se esperaba una lista, no ${resumen(valor)}`);
  },
  proyectos(config, valor, descartes) {
    if (Array.isArray(valor)) config.proyectos = proyectosValidos(valor, descartes);
    else descartes.push(`proyectos: se esperaba una lista, no ${resumen(valor)}`);
  },
};

function validar(json) {
  const descartes = [];
  const config = clonar(CONFIG_POR_DEFECTO);
  for (const [clave, valor] of entradas(json)) {
    if (valor === null) continue; // null = «no lo fijo»
    if (Object.hasOwn(SECCIONES, clave)) fusionarSeccion(config[clave], clave, valor, descartes);
    else if (Object.hasOwn(RAIZ, clave)) RAIZ[clave](config, valor, descartes);
    else config[clave] = valor; // clave de otro módulo: se conserva sin validar
  }
  if (descartes.length) config._descartes = descartes;
  return config;
}

// ── Carga con caché ──────────────────────────────────────────────────────────

const conError = (mensaje) => ({ ...clonar(CONFIG_POR_DEFECTO), _error: String(mensaje) });

function leerYValidar(fichero, st) {
  if (!st.isFile()) return conError('norma.json no es un fichero');
  if (st.size > MAX_BYTES_CONFIG) return conError(`norma.json es demasiado grande (${st.size} bytes)`);
  let texto;
  try { texto = fs.readFileSync(fichero, 'utf-8'); } catch (error) { return conError(`norma.json no se puede leer: ${error?.message}`); }
  let json;
  // Algunos editores guardan con BOM y JSON.parse no lo admite.
  try { json = JSON.parse(texto.charCodeAt(0) === 0xfeff ? texto.slice(1) : texto); } catch (error) { return conError(`norma.json no es JSON válido: ${error?.message}`); }
  return esObjeto(json) ? validar(json) : conError('norma.json debe contener un objeto');
}

// fichero → { firma, config }. La firma es mtime + tamaño (+ inodo, que cambia cuando el fichero
// se sustituye con un rename): mientras no cambie, cargar la configuración cuesta un `stat`.
const cache = new Map();

function guardarEnCache(fichero, firma, config) {
  cache.delete(fichero);
  cache.set(fichero, { firma, config });
  // En un proceso de larga vida (el servidor MCP) el mapa no puede crecer sin límite.
  if (cache.size > MAX_RUTAS_EN_CACHE) cache.delete(cache.keys().next().value);
}

function configDe(fichero, usarCache) {
  let st;
  try { st = fs.statSync(fichero); } catch (error) {
    cache.delete(fichero);
    // Sin norma.json no hay nada que avisar: es el estado normal de una instalación nueva.
    const ausente = error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
    return ausente ? CONFIG_POR_DEFECTO : conError(`norma.json no se puede leer: ${error?.message}`);
  }
  const firma = `${st.mtimeMs}:${st.size}:${st.ino}`;
  const previa = usarCache ? cache.get(fichero) : null;
  if (previa && previa.firma === firma) return previa.config;
  const config = leerYValidar(fichero, st);
  guardarEnCache(fichero, firma, config);
  return config;
}

/**
 * Carga norma.json fusionado con los valores por defecto. Nunca lanza.
 *   - Sin fichero → valores por defecto.
 *   - Fichero corrupto, ilegible o que no es un objeto → valores por defecto y `_error`.
 *   - Campos inválidos → se descartan uno a uno y se listan en `_descartes`.
 * `lectura`, `escritura`, `titulares` e `inicio` se fusionan campo a campo; `despliegue` y
 * `proyectos` se sustituyen enteros. Cada llamada devuelve una copia propia.
 */
export function cargarConfig(opciones = {}) {
  try {
    const { ruta, usarCache = true } = opciones || {};
    const fichero = typeof ruta === 'string' && ruta ? ruta : rutaNorma();
    return clonar(configDe(fichero, usarCache !== false));
  } catch (error) {
    return conError(error?.message || error); // red de seguridad: un hook no puede caerse aquí
  }
}

// ── Modo efectivo ────────────────────────────────────────────────────────────

function comoFecha(valor) {
  const fecha = valor instanceof Date ? valor : new Date(typeof valor === 'number' || typeof valor === 'string' ? valor : NaN);
  return Number.isNaN(fecha.getTime()) ? new Date() : fecha;
}

const dosCifras = (n) => String(n).padStart(2, '0');

// El día según el reloj LOCAL: «desde el 25» quiere decir desde las 00:00 de aquí, no de UTC.
function diaLocal(fecha) {
  return `${String(fecha.getFullYear()).padStart(4, '0')}-${dosCifras(fecha.getMonth() + 1)}-${dosCifras(fecha.getDate())}`;
}

const mismoId = (a, b) => typeof a === 'string' && (a === b || claveDe(a) === claveDe(b));

// 0 si la regla es para todos, 1 si nombra al proyecto y -1 si no le afecta.
function especificidad(ambito, proyectoId) {
  const valido = ambitoValido(ambito);
  if (valido === 'todo') return 0;
  if (!valido || !proyectoId) return -1; // un proyecto desconocido solo casa con «todo»
  return valido.some((id) => mismoId(id, proyectoId)) ? 1 : -1;
}

function reglaVigente(despliegue, proyectoId, hoy) {
  let mejor = null;
  for (const cruda of Array.isArray(despliegue) ? despliegue : []) {
    if (!esObjeto(cruda)) continue;
    const regla = { desde: fechaValida(cruda.desde), modo: enLista(cruda.modo, MODOS), peso: especificidad(cruda.ambito, proyectoId) };
    if (!regla.desde || !regla.modo || regla.peso < 0 || regla.desde > hoy) continue;
    // Gana la más reciente; a igualdad de fecha, la que nombra al proyecto; y si aún empatan, la
    // que está más abajo en la lista (por eso el >=).
    const gana = !mejor || regla.desde > mejor.desde || (regla.desde === mejor.desde && regla.peso >= mejor.peso);
    if (gana) mejor = regla;
  }
  return mejor;
}

/**
 * Modo en el que está la norma para un proyecto: 'off' | 'aviso' | 'candado'. Nunca lanza.
 * Precedencia: la variable OPENBRAIN_NORMA > `interruptor` si no es 'auto' > la regla de
 * `despliegue` aplicable más reciente > 'aviso'.
 */
export function modoEfectivo(config, opciones = {}) {
  const { proyectoId = null, ahora = new Date(), env = process.env } = opciones || {};
  const porEntorno = enLista(env?.OPENBRAIN_NORMA, MODOS);
  if (porEntorno) return porEntorno;
  const interruptor = enLista(config?.interruptor, MODOS); // 'auto' o un valor inválido → siguen las reglas
  if (interruptor) return interruptor;
  const id = textoLimpio(proyectoId) || null;
  const regla = reglaVigente(config?.despliegue, id, diaLocal(comoFecha(ahora)));
  return regla ? regla.modo : 'aviso';
}

// ── Proyectos ────────────────────────────────────────────────────────────────

/**
 * Identificador de proyecto a partir de un texto: minúsculas, sin acentos, solo [a-z0-9-], sin
 * guiones en los bordes y de 40 caracteres como mucho. Devuelve '' si no queda nada.
 */
export function slugProyecto(texto) {
  const admitido = typeof texto === 'string' || (typeof texto === 'number' && Number.isFinite(texto));
  return admitido ? plegar(texto).slice(0, MAX_LARGO_SLUG).replace(/-$/, '') : '';
}

function expandirCasa(ruta) {
  if (ruta !== '~' && !ruta.startsWith('~/')) return ruta;
  try { return path.join(os.homedir(), ruta.slice(1)); } catch { return ruta; }
}

// Ruta comparable: en NFC (macOS puede entregar los acentos descompuestos), sin «//» ni «..» y
// sin barra final. No toca el disco. Devuelve null si no es una ruta utilizable.
function rutaComparable(valor) {
  if (typeof valor !== 'string' || !valor || valor.length > MAX_LARGO_RUTA) return null;
  const ruta = path.normalize(expandirCasa(valor.normalize('NFC')));
  const esRaiz = ruta === path.parse(ruta).root;
  return !esRaiz && ruta.endsWith(path.sep) ? ruta.slice(0, -1) : ruta;
}

const MARCA_WORKTREE = `${path.sep}.claude${path.sep}worktrees`;

// Un worktree de Claude Code vive en <proyecto>/.claude/worktrees/<nombre>. Para dar nombre al
// proyecto interesa la raíz, no el nombre del worktree, que es aleatorio.
function raizSinWorktree(ruta) {
  for (let i = ruta.indexOf(MARCA_WORKTREE); i >= 0; i = ruta.indexOf(MARCA_WORKTREE, i + 1)) {
    const siguiente = ruta[i + MARCA_WORKTREE.length];
    if (siguiente === undefined || siguiente === path.sep) return ruta.slice(0, i) || path.sep;
  }
  return ruta;
}

// Prefijo por segmentos: «/a/b» lo es de «/a/b/c», pero no de «/a/bc».
function esPrefijo(base, ruta) {
  return ruta === base || ruta.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

const proyectosDe = (config) => (Array.isArray(config?.proyectos) ? config.proyectos.filter(esObjeto) : []);
const conId = (proyectos) => proyectos.filter((proyecto) => textoLimpio(proyecto.id));

function fichaDe(proyecto) {
  const id = textoLimpio(proyecto.id);
  return {
    id,
    nombre: textoLimpio(proyecto.nombre) || id,
    hub: hubCanonico(proyecto.hub),
    maestro: textoLimpio(proyecto.maestro) || null,
    conocido: true,
  };
}

function fichaDesconocida(nombre) {
  return { id: slugProyecto(nombre) || SIN_PROYECTO, nombre: nombre || SIN_PROYECTO, hub: null, maestro: null, conocido: false };
}

function porNombre(proyectos, nombre) {
  const clave = claveDe(nombre);
  const casa = (texto) => typeof texto === 'string' && texto.trim() !== '' && claveDe(texto) === clave;
  // Por orden de fuerza: el id manda sobre el nombre y el nombre sobre un alias de otro proyecto.
  const proyecto = proyectos.find((p) => casa(p.id))
    || proyectos.find((p) => casa(p.nombre))
    || proyectos.find((p) => comoLista(p.alias).some(casa));
  if (proyecto) return fichaDe(proyecto);
  const hub = hubsConocidos({ proyectos }).find(casa);
  return hub ? { id: hub, nombre: hub, hub, maestro: null, conocido: true } : null;
}

function porCarpeta(proyectos, ruta, plegado) {
  const destino = plegado(ruta);
  let mejor = null;
  let largo = -1;
  for (const proyecto of proyectos) {
    for (const cruda of comoLista(proyecto.carpetas)) {
      const base = rutaComparable(cruda);
      if (base === null || base.length <= largo || !esPrefijo(plegado(base), destino)) continue;
      mejor = proyecto;
      largo = base.length;
    }
  }
  return mejor ? fichaDe(mejor) : null;
}

/**
 * A qué proyecto pertenece una carpeta o un nombre: { id, nombre, hub, maestro, conocido }.
 * Nunca lanza.
 *   - Por nombre: casa con el id, el nombre o un alias sin distinguir mayúsculas ni acentos; si
 *     no es un proyecto pero sí el hub de alguno, devuelve el hub como proyecto.
 *   - Por carpeta: gana el proyecto cuya carpeta sea el prefijo más largo (por segmentos).
 *   - Si llegan los dos, manda el nombre: quien nombra un proyecto sabe cuál quiere, esté
 *     donde esté su terminal.
 *   - Sin coincidencia: un proyecto «desconocido» con el slug del nombre o de la carpeta.
 */
export function resolverProyecto(config, opciones = {}) {
  try {
    const { carpeta, nombre } = opciones || {};
    const proyectos = conId(proyectosDe(config));
    const pedido = textoLimpio(nombre).slice(0, MAX_LARGO_TEXTO);
    if (pedido) return porNombre(proyectos, pedido) ?? fichaDesconocida(pedido);
    const ruta = rutaComparable(carpeta);
    if (ruta === null) return fichaDesconocida('');
    // Primero con mayúsculas exactas; si nada casa, sin distinguirlas: el disco de macOS no las
    // distingue y la misma carpeta puede llegar escrita de las dos formas.
    return porCarpeta(proyectos, ruta, (texto) => texto)
      ?? porCarpeta(proyectos, ruta, (texto) => texto.toLowerCase())
      ?? fichaDesconocida(path.basename(raizSinWorktree(ruta)));
  } catch {
    return fichaDesconocida('');
  }
}

/** Hubs de los proyectos configurados, sin repetir y en minúsculas. Nunca lanza. */
export function hubsConocidos(config) {
  const hubs = new Set();
  for (const proyecto of proyectosDe(config)) {
    const hub = hubCanonico(proyecto.hub);
    if (hub) hubs.add(hub);
  }
  return [...hubs];
}
