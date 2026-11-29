/**
 * Estado de «la norma» por sesión de Claude Code: un JSON pequeño por sesión, más dos registros
 * (avisos.jsonl y errores.log) para poder medir después qué habría bloqueado la norma.
 *
 * Por qué existe: cada hook es un proceso nuevo que no recuerda nada. Para saber si en esta
 * sesión ya se consultó el Brain, cuántas ediciones hay sin registrar o cuántas veces se ha
 * denegado algo, lo apuntan aquí y lo vuelven a leer en la llamada siguiente.
 *
 * Reglas de la casa (esto corre en cada llamada de herramienta de cada sesión):
 *   - Nada lanza. Fichero ausente o corrupto → null o un estado nuevo; una escritura que falla
 *     devuelve el estado calculado con `_noGuardado`.
 *   - El estado se reescribe entero con fichero temporal + rename: quien lee ve la versión
 *     anterior o la nueva, nunca una a medias.
 *   - Leer-modificar-escribir va bajo un cerrojo corto. Claude lanza herramientas en paralelo y
 *     dos hooks a la vez se pisarían: se perdería, por ejemplo, la lectura que levanta el
 *     candado. El cerrojo nunca deja a nadie esperando: si no se consigue en unos milisegundos,
 *     se sigue sin él.
 *   - El id de sesión no se usa tal cual como nombre de fichero: o es un id limpio o se
 *     sustituye por un hash. Así «../../x» no puede escribir fuera de la carpeta.
 *   - Las claves que empiezan por «_» son marcas del momento (`_noGuardado`, `_error`) y no se
 *     guardan en disco.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { dirNorma } from './config.mjs';

export const VERSION_ESTADO = 1;
/** Cuántos ficheros editados recuerda el estado (los más recientes). */
export const MAX_FICHEROS = 50;
/** Tamaño a partir del cual rotan avisos.jsonl y errores.log. */
export const MAX_BYTES_AVISOS = 2 * 1024 * 1024;
export const MAX_BYTES_ERRORES = 1024 * 1024;

// Un estado ocupa unos cientos de bytes. Si en su sitio hay algo enorme, no es un estado: no se
// lee (nada de lecturas síncronas grandes dentro de un hook).
const MAX_BYTES_ESTADO = 1024 * 1024;
// `titularesVistos` crece con cada mensaje. El tope mantiene pequeño el fichero en sesiones
// maratonianas; olvidar un titular de hace cientos de mensajes solo permite volver a enseñarlo.
const MAX_TITULARES_VISTOS = 300;
const MAX_LARGO_FICHERO = 1024;
const MAX_LARGO_ID = 80;
const ID_LIMPIO = /^[A-Za-z0-9_-]+$/;
// El cerrojo se tiene cogido menos de un milisegundo. Se espera poco por él y, si lleva puesto
// más de dos segundos, es de un proceso que murió con él: se quita.
const ESPERA_CERROJO_MS = 150;
const ESPERA_CERROJO_MAX_MS = 60000;
const CADUCIDAD_CERROJO_MS = 2000;
const MAX_ROBOS_DE_CERROJO = 3;
const MS_POR_MINUTO = 60000;
const MS_POR_DIA = 86400000;
// Restos que deja este módulo si un proceso muere a media escritura: cerrojos y temporales.
const RESTO_PROPIO = /\.json\.(?:lock|\d+\.[a-z0-9]+\.tmp)$/;

const CONTADORES = ['lecturas', 'escrituras', 'ediciones', 'edicionesSinRegistrar', 'denegaciones', 'bloqueosParar', 'avisos'];
const FECHAS = ['primeraLectura', 'ultimaLectura', 'ultimoRegistro', 'ultimaEdicion'];
const TIPOS = ['lectura', 'escritura', 'edicion'];

// ── Utilidades ───────────────────────────────────────────────────────────────

const esObjeto = (valor) => valor !== null && typeof valor === 'object' && !Array.isArray(valor);
const carpetaDe = (opciones) => (typeof opciones?.dir === 'string' && opciones.dir ? opciones.dir : dirNorma());
const contador = (valor) => (typeof valor === 'number' && Number.isFinite(valor) && valor > 0 ? Math.floor(valor) : 0);
const fechaIso = (valor) => (typeof valor === 'string' && !Number.isNaN(Date.parse(valor)) ? valor : null);

function esPlano(valor) {
  const prototipo = esObjeto(valor) ? Object.getPrototypeOf(valor) : undefined;
  return prototipo === Object.prototype || prototipo === null;
}

function clonar(valor) {
  if (Array.isArray(valor)) return valor.map(clonar);
  if (!esPlano(valor)) return valor; // fechas y demás se quedan como están: se guardan como texto
  const copia = {};
  for (const [clave, dato] of Object.entries(valor)) {
    if (clave !== '__proto__') copia[clave] = clonar(dato);
  }
  return copia;
}

// Milisegundos de un instante dado como Date, número o texto; si no vale, ahora mismo.
function instante(valor) {
  const ms = valor instanceof Date ? valor.getTime() : typeof valor === 'string' ? Date.parse(valor) : valor;
  return typeof ms === 'number' && Number.isFinite(ms) ? ms : Date.now();
}

function mensajeDe(error) {
  try { return String(error instanceof Error ? error.message : error); } catch { return 'error desconocido'; }
}

// Texto corto y seguro de cualquier valor, o null si no hay valor.
function acotar(valor, max) {
  if (valor === null || valor === undefined) return null;
  let texto;
  try { texto = typeof valor === 'object' ? JSON.stringify(valor) : String(valor); } catch { texto = `[${typeof valor}]`; }
  return String(texto).slice(0, max);
}

// ── Rutas ────────────────────────────────────────────────────────────────────

function textoDelId(sessionId) {
  if (typeof sessionId === 'string') return sessionId;
  try { return `${typeof sessionId}:${JSON.stringify(sessionId)}`; } catch { return `${typeof sessionId}:?`; }
}

// Un id limpio (lo que manda Claude Code es un UUID) se usa tal cual. Cualquier otra cosa —con
// barras, vacío, larguísimo o que ni siquiera es texto— se cambia por un hash del original: no
// se «limpia», porque entonces «../../x» y «x» acabarían compartiendo fichero.
function idSaneado(sessionId) {
  const limpio = typeof sessionId === 'string' && sessionId.length <= MAX_LARGO_ID && ID_LIMPIO.test(sessionId);
  return limpio ? sessionId : `x-${createHash('sha256').update(textoDelId(sessionId)).digest('hex').slice(0, 16)}`;
}

/** Ruta del estado de una sesión: <dir>/sesiones/<id saneado>.json. No toca el disco. */
export function rutaEstado(sessionId, opciones = {}) {
  return path.join(carpetaDe(opciones), 'sesiones', `${idSaneado(sessionId)}.json`);
}

// ── Forma del estado ─────────────────────────────────────────────────────────

/** Estado de una sesión recién empezada. `base` permite fijar campos (cwd, proyecto…). */
export function estadoInicial(sessionId, base = {}) {
  return {
    v: VERSION_ESTADO,
    sessionId: typeof sessionId === 'string' ? sessionId.slice(0, 200) : null,
    creado: new Date().toISOString(),
    cwd: null,
    proyecto: null,
    lecturas: 0,
    primeraLectura: null,
    ultimaLectura: null,
    escrituras: 0,
    ultimoRegistro: null,
    ediciones: 0,
    ultimaEdicion: null,
    edicionesSinRegistrar: 0,
    ficheros: [],
    denegaciones: 0,
    bloqueosParar: 0,
    avisos: 0,
    titularesVistos: [],
    transcripcionRevisada: false,
    ...(esObjeto(base) ? base : {}),
  };
}

// Copia utilizable de un estado: con todos los campos, los contadores como enteros, las fechas
// como texto ISO o null y las listas acotadas. Lo que este módulo no conoce se respeta. Sirve
// para que un JSON con forma rara (editado a mano, de otra versión) no rompa las cuentas.
function sanear(crudo) {
  const estado = estadoInicial(null);
  for (const [clave, valor] of Object.entries(esObjeto(crudo) ? crudo : {})) {
    if (!clave.startsWith('_')) estado[clave] = valor;
  }
  if (typeof estado.sessionId !== 'string') estado.sessionId = null;
  if (typeof estado.creado !== 'string') estado.creado = new Date().toISOString();
  for (const campo of CONTADORES) estado[campo] = contador(estado[campo]);
  for (const campo of FECHAS) estado[campo] = fechaIso(estado[campo]);
  estado.ficheros = (Array.isArray(estado.ficheros) ? estado.ficheros : [])
    .filter((fichero) => typeof fichero === 'string' && fichero).slice(-MAX_FICHEROS);
  estado.titularesVistos = Array.isArray(estado.titularesVistos) ? estado.titularesVistos.slice(-MAX_TITULARES_VISTOS) : [];
  return estado;
}

// ── Disco ────────────────────────────────────────────────────────────────────

function leerJson(ruta) {
  try {
    const st = fs.statSync(ruta);
    if (!st.isFile() || st.size > MAX_BYTES_ESTADO) return null;
    return JSON.parse(fs.readFileSync(ruta, 'utf-8'));
  } catch {
    return null; // ausente, ilegible o corrupto: para quien llama es lo mismo que no tener estado
  }
}

// Escribe creando la carpeta solo si falta: el caso normal se ahorra una llamada al sistema.
function escribir(fichero, texto, flag) {
  try { fs.writeFileSync(fichero, texto, { flag, mode: 0o600 }); } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    fs.mkdirSync(path.dirname(fichero), { recursive: true, mode: 0o700 });
    fs.writeFileSync(fichero, texto, { flag, mode: 0o600 });
  }
}

const sufijo = () => Math.random().toString(36).slice(2, 10) || '0';

// Fichero temporal en la misma carpeta + rename: el cambio de nombre es atómico, así que quien
// lee nunca encuentra el JSON a medio escribir. Devuelve si se pudo guardar; no lanza.
function escribirAtomico(ruta, texto) {
  const temporal = `${ruta}.${process.pid}.${sufijo()}.tmp`;
  try {
    escribir(temporal, texto, 'wx');
    fs.renameSync(temporal, ruta);
    return true;
  } catch {
    try { fs.unlinkSync(temporal); } catch { /* no llegó a crearse */ }
    return false;
  }
}

function dormir(ms) {
  // Pausa síncrona sin gastar CPU (un hook no tiene bucle de eventos al que ceder el turno).
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* sin pausa: se reintenta ya */ }
}

function crearCerrojo(cerrojo) {
  try { fs.closeSync(fs.openSync(cerrojo, 'wx', 0o600)); return null; } catch (error) { return error?.code || 'ERROR'; }
}

function cerrojoCaducado(cerrojo) {
  // Math.abs: un cerrojo con fecha del futuro (cambio de hora) tampoco es de nadie vivo.
  try { return Math.abs(Date.now() - fs.statSync(cerrojo).mtimeMs) > CADUCIDAD_CERROJO_MS; } catch { return false; }
}

function quitar(fichero) {
  try { fs.unlinkSync(fichero); return true; } catch (error) { return error?.code === 'ENOENT'; }
}

function crearCarpeta(carpeta) {
  try { fs.mkdirSync(carpeta, { recursive: true, mode: 0o700 }); return true; } catch { return false; }
}

// Cerrojo de fichero (creación exclusiva). Devuelve su ruta, o null si no se consiguió: sin
// permisos, o porque otro proceso lo tiene y se agotó la espera. Con null se sigue sin cerrojo,
// que es como funcionaría esto sin él; lo que nunca hace es quedarse esperando.
function tomarCerrojo(ruta, esperaMs) {
  const cerrojo = `${ruta}.lock`;
  const espera = typeof esperaMs === 'number' && esperaMs >= 0 ? Math.min(esperaMs, ESPERA_CERROJO_MAX_MS) : ESPERA_CERROJO_MS;
  const limite = performance.now() + espera;
  let pausa = 1;
  let robos = 0;
  let carpetaCreada = false;
  for (;;) {
    const fallo = crearCerrojo(cerrojo);
    if (!fallo) return cerrojo;
    if (fallo === 'ENOENT' && !carpetaCreada) { // primera vez: aún no existe la carpeta
      carpetaCreada = true;
      if (!crearCarpeta(path.dirname(cerrojo))) return null;
      continue;
    }
    if (fallo !== 'EEXIST') return null;
    if (robos < MAX_ROBOS_DE_CERROJO && cerrojoCaducado(cerrojo)) {
      robos += 1;
      if (!quitar(cerrojo)) return null; // no se puede quitar: mejor seguir sin él que esperar siempre
      continue;
    }
    if (performance.now() >= limite) return null;
    dormir(pausa);
    pausa = Math.min(pausa * 2, 16);
  }
}

function soltarCerrojo(cerrojo) {
  if (cerrojo) quitar(cerrojo);
}

// ── Leer y actualizar ────────────────────────────────────────────────────────

/** Estado guardado de una sesión, o null si no hay o está corrupto. Nunca lanza. */
export function leerEstado(sessionId, opciones = {}) {
  try {
    const crudo = leerJson(rutaEstado(sessionId, opciones));
    return esObjeto(crudo) ? sanear(crudo) : null;
  } catch {
    return null;
  }
}

// Aplica el mutador sobre una copia: si lanza a medias, el estado anterior sigue intacto.
function aplicar(previo, mutador) {
  if (typeof mutador !== 'function') return { estado: previo };
  try {
    const copia = clonar(previo);
    const devuelto = mutador(copia);
    if (typeof devuelto?.then === 'function') {
      devuelto.then(null, () => {}); // que su rechazo no tumbe el proceso
      return { estado: previo, error: new Error('el mutador debe ser síncrono') };
    }
    return { estado: sanear(esObjeto(devuelto) ? devuelto : copia) };
  } catch (error) {
    return { estado: previo, error };
  }
}

// Devuelve el estado tal como queda en disco o, si no se pudo guardar, el calculado y la marca.
function guardar(ruta, estado) {
  let texto;
  try { texto = JSON.stringify(estado); } catch (error) { return { ...estado, _noGuardado: true, _error: mensajeDe(error) }; }
  return escribirAtomico(ruta, texto) ? JSON.parse(texto) : { ...estado, _noGuardado: true };
}

/**
 * Lee el estado de la sesión (o lo crea con `estadoInicial` + `base`), le aplica `mutador`
 * —que puede modificar el estado que recibe o devolver uno nuevo—, lo guarda de forma atómica
 * y lo devuelve. Nunca lanza: si no se puede guardar, o el mutador falla, devuelve el estado
 * con `_noGuardado: true` (y `_error` si hubo un error).
 */
export function actualizarEstado(sessionId, mutador, opciones = {}) {
  const { dir, base, esperaMs } = opciones || {};
  let cerrojo = null;
  try {
    const ruta = rutaEstado(sessionId, { dir });
    cerrojo = tomarCerrojo(ruta, esperaMs);
    const previo = leerEstado(sessionId, { dir }) ?? sanear(estadoInicial(sessionId, base));
    const { estado, error } = aplicar(previo, mutador);
    if (!error) return guardar(ruta, estado);
    registrarError('actualizarEstado (mutador)', error, { dir });
    return { ...previo, _noGuardado: true, _error: mensajeDe(error) };
  } catch (error) {
    registrarError('actualizarEstado', error, { dir });
    return { ...sanear(estadoInicial(sessionId, base)), _noGuardado: true, _error: mensajeDe(error) };
  } finally {
    soltarCerrojo(cerrojo);
  }
}

// ── Apuntes ──────────────────────────────────────────────────────────────────

/**
 * Devuelve el estado que resulta de apuntar una llamada ya clasificada. Es PURA: no toca el
 * disco ni modifica el estado que recibe.
 *   clasificacion = { tipo: 'lectura' | 'escritura' | 'edicion' | null, via, fichero? }
 *   - lectura   → consultó el Brain: cuenta la lectura y pone a cero las denegaciones.
 *   - escritura → registró en el Brain: ya no hay ediciones sin registrar ni bloqueos al parar.
 *   - edicion   → modificó un fichero: queda pendiente de registrar.
 *   - null      → sin cambios (devuelve el mismo estado).
 */
export function apuntar(estado, clasificacion, opciones = {}) {
  const tipo = esObjeto(clasificacion) ? clasificacion.tipo : null;
  if (!TIPOS.includes(tipo)) return esObjeto(estado) ? estado : sanear(null);
  const siguiente = sanear(estado);
  const ahora = new Date(instante(opciones?.ahora)).toISOString();
  if (tipo === 'lectura') {
    siguiente.lecturas += 1;
    siguiente.primeraLectura ??= ahora;
    siguiente.ultimaLectura = ahora;
    siguiente.denegaciones = 0;
  } else if (tipo === 'escritura') {
    siguiente.escrituras += 1;
    siguiente.ultimoRegistro = ahora;
    siguiente.edicionesSinRegistrar = 0;
    siguiente.bloqueosParar = 0;
  } else {
    siguiente.ediciones += 1;
    siguiente.edicionesSinRegistrar += 1;
    siguiente.ultimaEdicion = ahora;
    siguiente.ficheros = conFichero(siguiente.ficheros, clasificacion.fichero);
  }
  return siguiente;
}

// Lista sin repetidos con el fichero al final (el más reciente) y solo los últimos MAX_FICHEROS.
function conFichero(ficheros, fichero) {
  if (typeof fichero !== 'string' || !fichero) return ficheros;
  const ruta = fichero.slice(0, MAX_LARGO_FICHERO);
  return [...ficheros.filter((otro) => otro !== ruta), ruta].slice(-MAX_FICHEROS);
}

/**
 * ¿Hay modificaciones que todavía no se han registrado en el Brain? Es cierto si hay al menos
 * `minEdiciones` ediciones sin registrar y, además, nunca hubo registro o el último es de hace
 * más de `graciaMin` minutos. La gracia evita pedir otro registro por un retoque hecho justo
 * después de registrar; con `graciaMin: 0` no hay gracia.
 */
export function hayCambiosSinRegistrar(estado, opciones = {}) {
  const { ahora = new Date(), minEdiciones = 1, graciaMin = 20 } = opciones || {};
  if (!esObjeto(estado)) return false;
  const minimo = Number.isFinite(minEdiciones) ? Math.max(1, minEdiciones) : 1;
  if (contador(estado.edicionesSinRegistrar) < minimo) return false;
  const gracia = Number.isFinite(graciaMin) && graciaMin >= 0 ? graciaMin : 20;
  const ultimoRegistro = typeof estado.ultimoRegistro === 'string' ? Date.parse(estado.ultimoRegistro) : NaN;
  if (gracia === 0 || Number.isNaN(ultimoRegistro)) return true;
  return instante(ahora) - ultimoRegistro > gracia * MS_POR_MINUTO;
}

// ── Limpieza y registros ─────────────────────────────────────────────────────

function borrarSiAntiguo(fichero, limite) {
  try {
    if (fs.statSync(fichero).mtimeMs >= limite) return false;
    fs.unlinkSync(fichero);
    return true;
  } catch {
    return false;
  }
}

/**
 * Borra los estados de sesión (*.json de la carpeta `sesiones`) que nadie toca desde hace más de
 * `dias` días y devuelve cuántos ha borrado. De paso retira los cerrojos y temporales de este
 * módulo igual de antiguos, que no cuentan en el total. No toca nada más. Nunca lanza.
 */
export function limpiarAntiguos(opciones = {}) {
  let borrados = 0;
  try {
    const { dir, dias = 14, ahora = new Date() } = opciones || {};
    const carpeta = path.join(carpetaDe({ dir }), 'sesiones');
    const plazo = (Number.isFinite(dias) && dias >= 0 ? dias : 14) * MS_POR_DIA;
    const limite = instante(ahora) - plazo;
    for (const entrada of fs.readdirSync(carpeta, { withFileTypes: true })) {
      const esEstado = entrada.name.endsWith('.json');
      if (!entrada.isFile() || !(esEstado || RESTO_PROPIO.test(entrada.name))) continue;
      if (borrarSiAntiguo(path.join(carpeta, entrada.name), limite) && esEstado) borrados += 1;
    }
  } catch { /* sin carpeta o sin permiso: no hay nada que limpiar */ }
  return borrados;
}

// Si el registro supera el tope, pasa a ser «<fichero>.1» (pisando el anterior) y se empieza uno
// nuevo. Bajo cerrojo y volviendo a mirar el tamaño: dos procesos que rotaran a la vez se
// llevarían por delante el fichero recién rotado.
function rotarSiSupera(fichero, maxBytes) {
  let tamano;
  try { tamano = fs.statSync(fichero).size; } catch { return; }
  if (tamano <= maxBytes) return;
  const cerrojo = tomarCerrojo(fichero);
  try {
    if (fs.statSync(fichero).size > maxBytes) fs.renameSync(fichero, `${fichero}.1`);
  } catch { /* otro proceso lo rotó antes, o no hay permiso: se sigue escribiendo donde se pueda */ } finally {
    soltarCerrojo(cerrojo);
  }
}

function anadirLinea(fichero, linea, maxBytes) {
  rotarSiSupera(fichero, maxBytes);
  // Una sola escritura en modo «añadir»: las líneas de dos procesos no se mezclan.
  escribir(fichero, `${linea}\n`, 'a');
}

function lineaDeAviso(evento) {
  const proyecto = esObjeto(evento.proyecto) ? evento.proyecto.id : evento.proyecto;
  return JSON.stringify({
    ts: fechaIso(evento.ts) ?? new Date().toISOString(),
    sessionId: acotar(evento.sessionId, 200),
    proyecto: acotar(proyecto, 200),
    tipo: acotar(evento.tipo, 40), // 'lectura' | 'escritura'
    modo: acotar(evento.modo, 40),
    accion: acotar(evento.accion, 40), // 'aviso' | 'denegado' | 'bloqueado' | 'paso_por_tope'
    detalle: acotar(evento.detalle, 1000),
  });
}

/**
 * Añade una línea JSON a <dir>/avisos.jsonl con lo que la norma avisó, denegó o dejó pasar:
 * { ts, sessionId, proyecto, tipo, modo, accion, detalle }. Es el dato con el que se mide el
 * modo «aviso» antes de pasar a «candado». Devuelve si se escribió; nunca lanza.
 */
export function registrarAviso(evento, opciones = {}) {
  try {
    if (!esObjeto(evento)) return false;
    anadirLinea(path.join(carpetaDe(opciones), 'avisos.jsonl'), lineaDeAviso(evento), MAX_BYTES_AVISOS);
    return true;
  } catch {
    return false;
  }
}

function descripcionDe(error) {
  let texto;
  try {
    texto = error instanceof Error ? error.stack || `${error.name}: ${error.message}` : acotar(error, 4000);
  } catch {
    texto = `[${typeof error}]`;
  }
  // Una línea por error: el mensaje y los primeros pasos de la traza.
  return String(texto).slice(0, 4000).split('\n').slice(0, 4).map((linea) => linea.trim()).join(' | ').slice(0, 2000);
}

/**
 * Añade a <dir>/errores.log un fallo interno de la norma («dónde» y el error). Los hooks fallan
 * en abierto y en silencio; este fichero es la única pista de que algo va mal. Devuelve si se
 * escribió; nunca lanza.
 */
export function registrarError(donde, error, opciones = {}) {
  try {
    const linea = `${new Date().toISOString()} [${acotar(donde, 120) ?? '?'}] ${descripcionDe(error)}`;
    anadirLinea(path.join(carpetaDe(opciones), 'errores.log'), linea, MAX_BYTES_ERRORES);
    return true;
  } catch {
    return false;
  }
}
