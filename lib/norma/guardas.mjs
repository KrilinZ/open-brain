/**
 * Guardas del servidor MCP del Brain.
 *
 * Por qué existe (22-nov-2026). La norma «el Brain se lee y se escribe siempre» obliga a
 * escribir mucho más, y escribir era peligroso: update_ki SUSTITUYE el cuerpo entero de la
 * ficha y ya ha destruido fichas completas cuando el cliente solo quería añadir unas líneas.
 * Aquí viven las tres protecciones. No hay rutas por defecto: todas llegan por parámetro,
 * así que una prueba nunca puede tocar el almacén real por descuido.
 *
 *   1) evaluarActualizacion — el freno: decide si update_ki puede pisar el cuerpo.
 *   2) respaldarArtefacto   — la red: copia del cuerpo anterior antes de pisarlo.
 *   3) apuntarLlamada / resumirLlamadas — la medida: registro local de cada llamada.
 *
 * Contrato de robustez: esto corre en el camino de cada llamada al servidor. NINGUNA función
 * pública lanza. Ante datos corruptos, ficheros ausentes o permisos devuelve un valor seguro
 * y, cuando procede, un campo `error`.
 *
 * Uso previsto en update_ki, ANTES de escribir nada (tampoco metadata.json):
 *   const juicio = evaluarActualizacion({ actual, nuevo: contenido, reemplazar, cliente });
 *   if (!juicio.permitir) → responder juicio.motivo como error y no tocar la ficha
 *   respaldarArtefacto({ kiId: id, nombre: 'context.md', contenido: actual }, { dirPapelera });
 */

import fs from 'node:fs';
import path from 'node:path';
import { toStrictBool } from '../mcp-args.mjs';
import { redactCredentials } from '../rag/sensitivity.mjs';

/* ─── Utilidades comunes ─────────────────────────────────────── */

const esObjeto = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Mensaje de un error sin poder lanzar (hay valores que ni String() sabe convertir). */
function mensajeDe(err) {
  try {
    return typeof err?.message === 'string' ? err.message : String(err);
  } catch {
    return 'error desconocido';
  }
}

/**
 * Nombre del cliente MCP, o '' si no se ha identificado. Acepta el nombre o el objeto
 * clientInfo entero ({ name, version }): pasar el objeto por descuido no puede apagar el freno.
 */
function nombreCliente(cliente) {
  const bruto = esObjeto(cliente) ? cliente.name : cliente;
  return typeof bruto === 'string' ? bruto.trim() : '';
}

const MS_ANIO_10000 = Date.UTC(10000, 0, 1);

/** Milisegundos de «ahora» (Date o número). Si llega otra cosa o una fecha imposible, el reloj real. */
function instante(ahora) {
  const ms = ahora instanceof Date ? ahora.getTime() : typeof ahora === 'number' ? ahora : NaN;
  return ms >= 0 && ms < MS_ANIO_10000 ? Math.floor(ms) : Date.now();
}

const cerrar = (fd) => { try { fs.closeSync(fd); } catch { /* ya estaba cerrado */ } };
const borrarSiExiste = (ruta) => { try { fs.unlinkSync(ruta); } catch { /* no estaba */ } };

/* ─── 1) Freno de update_ki ──────────────────────────────────── */

/** Con menos caracteres que estos, el cuerpo actual no se protege: apenas hay nada que perder. */
export const MIN_CARACTERES_PROTEGIDOS = 400;

/** Proporción mínima (texto nuevo / cuerpo actual). Por debajo, el cambio se trata como un recorte. */
export const PROPORCION_MINIMA = 0.6;

// Un Buffer también cuenta como texto: leer el artefacto sin indicar la codificación no puede
// dejar la ficha sin freno (un cuerpo «de longitud 0» pasa siempre).
const aTexto = (v) => (typeof v === 'string' ? v : Buffer.isBuffer(v) ? v.toString('utf8') : '');

const permitido = (proporcion = 1) => ({ permitir: true, motivo: null, proporcion });

/** El rechazo lo lee un LLM: dice qué ha pasado, por qué, y las dos salidas correctas. */
function motivoDelFreno(largoNuevo, largoActual) {
  const queda = Math.floor((largoNuevo * 100) / largoActual);
  const minimo = Math.round(PROPORCION_MINIMA * 100);
  return `update_ki rechazado para no perder contenido: el texto nuevo tiene ${largoNuevo} caracteres `
    + `y el cuerpo actual ${largoActual} (se quedaría en el ${queda} %; por debajo del ${minimo} % se trata como un recorte). `
    + 'update_ki SUSTITUYE el cuerpo entero, no añade. '
    + 'Para AÑADIR usa registrar (o un artefacto nuevo). '
    + 'Si quieres sustituirlo a propósito, repite la llamada con reemplazar: true.';
}

/**
 * Decide si update_ki puede sobrescribir el cuerpo de una ficha.
 *
 * Pasa siempre que: se pide a propósito (reemplazar), no se toca el contenido (nuevo
 * undefined/null), el cuerpo actual es corto, o el cliente NO se ha identificado. Esto último
 * es deliberado: hay editores humanos (el del Brain de otra app envía "" para vaciar y no
 * manda clientInfo) y no se les puede romper el flujo. A un cliente identificado, que es un
 * LLM, se le frena cuando el texto nuevo es mucho más corto que el actual.
 *
 * `reemplazar` sigue la conversión estricta del servidor (true, "true", 1, "1"): "false" en
 * texto NO es verdadero. `proporcion` es nuevo/actual en caracteres, y 1 cuando no hay nada
 * que comparar (no se toca el contenido o no había cuerpo).
 *
 * @param {{ actual?: string, nuevo?: string|null, reemplazar?: boolean, cliente?: string|null }} peticion
 * @returns {{ permitir: boolean, motivo: string|null, proporcion: number }}
 */
export function evaluarActualizacion(peticion) {
  try {
    const { actual, nuevo, reemplazar = false, cliente = null } = peticion ?? {};
    if (nuevo === undefined || nuevo === null) return permitido();
    const largoActual = aTexto(actual).length;
    const largoNuevo = aTexto(nuevo).length;
    // Se compara la proporción (y no nuevo < 0,6 × actual) para que «justo en el umbral»
    // no dependa del redondeo: 600/1000 da exactamente el mismo número que el literal 0.6.
    const proporcion = largoActual === 0 ? 1 : largoNuevo / largoActual;
    const pasa = toStrictBool(reemplazar)
      || largoActual < MIN_CARACTERES_PROTEGIDOS
      || nombreCliente(cliente) === ''
      || proporcion >= PROPORCION_MINIMA;
    if (pasa) return permitido(proporcion);
    return { permitir: false, motivo: motivoDelFreno(largoNuevo, largoActual), proporcion };
  } catch {
    // Falla en abierto, como el resto de candados: un fallo del freno no puede dejar a nadie
    // sin poder escribir. La copia de respaldarArtefacto es la segunda red.
    return permitido();
  }
}

/* ─── 2) Copias de seguridad antes de sobrescribir ───────────── */

/** Subcarpeta de la papelera donde van las copias que deja update_ki. */
export const CARPETA_COPIAS = 'update_ki';

/** Copias que se conservan por ficha y artefacto. */
export const MAX_COPIAS = 10;

const LARGO_SELLO = 19; // AAAAMMDD-HHMMSS-mmm
const RE_SELLO = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})$/;
const INTENTOS_COLISION = 20;

const fallo = (error) => ({ ok: false, error });
const cifras = (n, ancho) => String(n).padStart(ancho, '0');

/**
 * Sello AAAAMMDD-HHMMSS-mmm en UTC. En UTC porque así ordenar por nombre es ordenar por
 * fecha (la hora local repite una hora cada otoño) y casa con el `ts` del registro de llamadas.
 */
function selloDe(ms) {
  const f = new Date(ms);
  return `${cifras(f.getUTCFullYear(), 4)}${cifras(f.getUTCMonth() + 1, 2)}${cifras(f.getUTCDate(), 2)}`
    + `-${cifras(f.getUTCHours(), 2)}${cifras(f.getUTCMinutes(), 2)}${cifras(f.getUTCSeconds(), 2)}`
    + `-${cifras(f.getUTCMilliseconds(), 3)}`;
}

function msDeSello(sello) {
  const m = RE_SELLO.exec(sello);
  if (!m) return NaN;
  const [anio, mes, dia, hora, minuto, segundo, mili] = m.slice(1).map(Number);
  return Date.UTC(anio, mes - 1, dia, hora, minuto, segundo, mili);
}

/** Vale como UN segmento de ruta: sin barras, sin «..» y sin caracteres de control. */
function segmentoSeguro(valor) {
  return typeof valor === 'string' && valor !== '' && valor !== '.'
    && !valor.includes('..') && !/[/\\]|\p{Cc}/u.test(valor);
}

/**
 * Copias que ya hay de un artefacto, de la más antigua a la más reciente. El nombre se
 * compara entero (no por sufijo): «x-context.md» no es una copia de «context.md».
 */
function listarCopias(dirFicha, nombre) {
  const cola = `-${nombre.normalize('NFC')}`;
  let entradas = [];
  try { entradas = fs.readdirSync(dirFicha, { withFileTypes: true }); } catch { /* aún no hay copias */ }
  const esCopia = (fichero) => {
    const nfc = fichero.normalize('NFC'); // hay sistemas de ficheros que devuelven los acentos descompuestos
    return nfc.slice(LARGO_SELLO) === cola && RE_SELLO.test(nfc.slice(0, LARGO_SELLO));
  };
  return entradas.filter((e) => e.isFile() && esCopia(e.name)).map((e) => e.name).sort();
}

/**
 * Instante de la copia nueva: «ahora», o un milisegundo después de la última si el reloj no ha
 * avanzado (dos copias en el mismo milisegundo, reloj que retrocede). Así la copia nueva es
 * SIEMPRE la última por nombre y la rotación nunca se lleva lo más reciente.
 */
function instanteDeCopia(previas, ms) {
  const ultima = previas.at(-1);
  const msUltima = ultima ? msDeSello(ultima.slice(0, LARGO_SELLO)) : NaN;
  const siguiente = msUltima >= ms ? msUltima + 1 : ms;
  return siguiente < MS_ANIO_10000 ? siguiente : ms;
}

/**
 * Crea el fichero SOLO si no existe (wx): una copia jamás pisa a otra. Si falla, no deja medio fichero.
 * Sin fsync a propósito: en macOS costaba de 4 ms a más de 1 s por copia con el disco ocupado
 * (medido), y la copia protege de sobrescrituras por error, no de cortes de luz. El almacén
 * tampoco sincroniza sus escrituras.
 */
function escribirNuevo(ruta, contenido) {
  const fd = fs.openSync(ruta, 'wx', 0o600); // privado: la copia lleva lo mismo que la ficha
  try {
    fs.writeFileSync(fd, contenido);
  } catch (err) {
    cerrar(fd);
    borrarSiExiste(ruta);
    throw err;
  }
  cerrar(fd);
}

function guardarCopia(dirFicha, nombre, contenido, msInicial) {
  for (let i = 0; i < INTENTOS_COLISION; i++) {
    const ruta = path.join(dirFicha, `${selloDe(msInicial + i)}-${nombre}`);
    try {
      escribirNuevo(ruta, contenido);
      return ruta;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err; // EEXIST: otro proceso cogió ese milisegundo; se prueba el siguiente
    }
  }
  throw new Error('no queda un nombre libre para la copia');
}

/** Con la copia nueva ya escrita, deja las (tope − 1) anteriores más recientes y borra el resto. */
function podarCopias(dirFicha, previas, tope) {
  const sobran = previas.length - (tope - 1);
  for (const vieja of previas.slice(0, Math.max(0, sobran))) borrarSiExiste(path.join(dirFicha, vieja));
}

// Un tope inválido (no numérico o menor que 1) no puede acabar borrando la copia recién hecha.
const topeDeCopias = (max) => (typeof max === 'number' && max >= 1 ? Math.floor(max) : MAX_COPIAS);

/**
 * Guarda el contenido ANTERIOR de un artefacto antes de sobrescribirlo, en
 * <dirPapelera>/update_ki/<kiId>/<AAAAMMDD-HHMMSS-mmm>-<nombre> (sello en UTC), y conserva
 * solo las `max` copias más recientes de ese artefacto en esa ficha.
 *
 * Nunca lanza. Si el contenido anterior está vacío no hace nada ({ ok: true, ruta: null }).
 * Con { ok: false } NO hay copia: quien llama decide si sigue adelante.
 *
 * @param {{ kiId: string, nombre: string, contenido: string|Buffer|null }} artefacto
 * @param {{ dirPapelera: string, max?: number, ahora?: Date }} opciones
 * @returns {{ ok: true, ruta: string|null } | { ok: false, error: string }}
 */
export function respaldarArtefacto(artefacto, opciones) {
  try {
    const { kiId, nombre, contenido } = artefacto ?? {};
    const { dirPapelera, max = MAX_COPIAS, ahora } = opciones ?? {};
    if (!segmentoSeguro(kiId)) return fallo('kiId inválido: no puede estar vacío ni llevar barras, «..» o caracteres de control');
    if (!segmentoSeguro(nombre)) return fallo('nombre de artefacto inválido: no puede estar vacío ni llevar barras, «..» o caracteres de control');
    if (typeof dirPapelera !== 'string' || dirPapelera === '') return fallo('falta dirPapelera');
    const esTexto = typeof contenido === 'string' || Buffer.isBuffer(contenido);
    if (contenido === undefined || contenido === null || (esTexto && contenido.length === 0)) return { ok: true, ruta: null };
    if (!esTexto) return fallo('el contenido anterior no es texto');

    const raiz = path.resolve(dirPapelera, CARPETA_COPIAS);
    const dirFicha = path.join(raiz, kiId);
    if (path.dirname(dirFicha) !== raiz) return fallo('kiId inválido: sale de la papelera'); // segunda comprobación, independiente de la primera
    fs.mkdirSync(dirFicha, { recursive: true, mode: 0o700 });
    const previas = listarCopias(dirFicha, nombre);
    const ruta = guardarCopia(dirFicha, nombre, contenido, instanteDeCopia(previas, instante(ahora)));
    podarCopias(dirFicha, previas, topeDeCopias(max));
    return { ok: true, ruta };
  } catch (err) {
    return fallo(mensajeDe(err));
  }
}

/* ─── 3) Registro de llamadas ────────────────────────────────── */

/** Nombre del registro dentro de `dir`. Al rotar, el tramo anterior queda en «<nombre>.1». */
export const ARCHIVO_LLAMADAS = 'mcp-llamadas.jsonl';

/** Tamaño a partir del cual el registro rota. Con la .1, el registro ocupa como mucho el doble. */
export const MAX_BYTES_REGISTRO = 5 * 1024 * 1024;

/** Caracteres que se guardan de `detalle`. */
export const MAX_DETALLE = 200;

/** Al resumir se leen como mucho estos bytes de cada fichero, empezando por el final. */
export const MAX_LECTURA_BYTES = 16 * 1024 * 1024;

export const HERRAMIENTAS_LECTURA = Object.freeze([
  'search_brain', 'search_kis', 'get_ki', 'list_kis', 'enumerar_fichas', 'get_patterns', 'get_ai_profile',
  'brain_search', 'brain_read', 'brain_list', 'abrir_proyecto',
]);
export const HERRAMIENTAS_ESCRITURA = Object.freeze(['create_ki', 'update_ki', 'registrar', 'brain_create']);

/** Etiquetas del resumen para lo que no viene identificado. */
export const CLIENTE_SIN_IDENTIFICAR = '(sin identificar)';
export const HERRAMIENTA_DESCONOCIDA = '(desconocida)';

const LECTURAS = new Set(HERRAMIENTAS_LECTURA);
const ESCRITURAS = new Set(HERRAMIENTAS_ESCRITURA);
const MAX_NOMBRE = 80;
const MAX_VERSION = 40;
const PRECORTE = 3 * MAX_DETALLE; // por las expresiones regulares no pasa nunca un texto enorme (peor caso medido: 0,2 ms)
const MS_DIA = 24 * 60 * 60 * 1000;
const DIAS_RESUMEN = 7;
const TROZO_LECTURA = 64 * 1024;
const MAX_LINEA_BYTES = 64 * 1024; // una línea nuestra no llega a 1 KB: una mayor es basura y se ignora entera
const RE_TS_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** Deja un texto en una sola línea: fuera saltos de línea, tabuladores y caracteres de control. */
const unaLinea = (texto) => texto.replace(/[\s\p{Cc}]+/gu, ' ').trim();

/** Recorta sin partir un par suplente (medio emoji dejaría un carácter roto en el registro). */
function recortar(texto, max) {
  if (texto.length <= max) return texto;
  const ultimo = texto.charCodeAt(max - 1);
  return texto.slice(0, ultimo >= 0xd800 && ultimo <= 0xdbff ? max - 1 : max);
}

/** Campo corto del registro: una línea y longitud acotada, o null si no hay nada que apuntar. */
function campo(valor, max) {
  const texto = typeof valor === 'string' ? valor : Number.isFinite(valor) ? String(valor) : '';
  return recortar(unaLinea(texto.slice(0, PRECORTE)), max) || null;
}

/**
 * El detalle puede traer texto de una ficha o de una consulta. Se le tapan las credenciales
 * con el mismo filtro que usan los resultados de búsqueda: el registro se lee para medir y
 * no puede convertirse en otro sitio por donde se escapa una clave.
 */
function detalleSeguro(valor) {
  return campo(typeof valor === 'string' ? redactCredentials(valor.slice(0, PRECORTE)) : valor, MAX_DETALLE);
}

function lineaDe(entrada, ahora) {
  return {
    ts: new Date(instante(ahora)).toISOString(),
    cliente: campo(nombreCliente(entrada.cliente), MAX_NOMBRE),
    version: campo(entrada.version, MAX_VERSION),
    herramienta: campo(entrada.herramienta, MAX_NOMBRE) ?? HERRAMIENTA_DESCONOCIDA,
    ms: Number.isFinite(entrada.ms) && entrada.ms >= 0 ? Math.round(entrada.ms) : null,
    ok: typeof entrada.ok === 'boolean' ? entrada.ok : null,
    detalle: detalleSeguro(entrada.detalle),
  };
}

function tamanoDe(ruta) {
  try {
    return fs.statSync(ruta, { throwIfNoEntry: false })?.size ?? -1;
  } catch {
    return -1;
  }
}

/** Un candado de rotación más viejo que esto es de un proceso que murió a mitad: se retira. */
const CADUCIDAD_CANDADO_MS = 10_000;

function soltarSiCaducado(candado) {
  try {
    if (Date.now() - fs.statSync(candado).mtimeMs > CADUCIDAD_CANDADO_MS) fs.unlinkSync(candado);
  } catch { /* ya no está o no se deja leer: lo intentará la llamada siguiente */ }
}

/**
 * Rota el registro a .1 (pisa la .1 anterior). Varios servidores escriben a la vez en el mismo
 * fichero, así que solo rota el que consigue el candado, y vuelve a mirar con él en la mano.
 * Sin eso, dos procesos que ven el fichero lleno a la vez rotan dos veces y el segundo pisa el
 * tramo recién guardado con un fichero casi vacío (pasó en la prueba de carga con 8 procesos).
 * El que no consigue el candado no espera: añade su línea al fichero que haya.
 */
function rotar(ruta, sigueSinCaber) {
  const candado = `${ruta}.rotando`;
  try {
    cerrar(fs.openSync(candado, 'wx', 0o600));
  } catch {
    soltarSiCaducado(candado);
    return;
  }
  try {
    if (sigueSinCaber()) fs.renameSync(ruta, `${ruta}.1`);
  } finally {
    borrarSiExiste(candado);
  }
}

/** Si no se consigue rotar, el registro sigue creciendo como mucho hasta estas veces su tope. */
const TECHO_SIN_ROTAR = 4;

/**
 * Antes de añadir una línea: crea la carpeta si el registro aún no existe y, si la línea no
 * cabe, rota. Así el fichero activo no pasa de maxBytes (con varios procesos a la vez puede
 * pasarse en unas pocas líneas). Si rotar falla se sigue apuntando en el mismo fichero, porque
 * el registro está para medir y un fallo pasajero no debe dejar huecos; pero con techo: pasado
 * TECHO_SIN_ROTAR × maxBytes lanza y la línea NO se apunta, para no llenar el disco.
 */
function hacerSitio(ruta, bytesNuevos, maxBytes) {
  const noCabe = () => {
    const tam = tamanoDe(ruta);
    return tam > 0 && tam + bytesNuevos > maxBytes;
  };
  if (tamanoDe(ruta) < 0) return void fs.mkdirSync(path.dirname(ruta), { recursive: true, mode: 0o700 });
  if (!noCabe()) return;
  try { rotar(ruta, noCabe); } catch { /* no se ha podido rotar ahora: lo intentará la llamada siguiente */ }
  const sinRotar = tamanoDe(ruta); // -1 si la rotación ha ido bien: el fichero ya es la .1
  if (sinRotar > 0 && sinRotar + bytesNuevos > TECHO_SIN_ROTAR * maxBytes) throw new Error('el registro no se puede rotar y ha llegado a su techo');
}

const topeDeBytes = (valor, porDefecto) => (typeof valor === 'number' && valor > 0 ? valor : porDefecto);

/**
 * Añade una línea JSON a <dir>/mcp-llamadas.jsonl:
 *   { ts, cliente, version, herramienta, ms, ok, detalle }
 * Los campos que no llegan se apuntan como null (y la herramienta como «(desconocida)»).
 * `detalle` se queda en una línea, sin credenciales y en 200 caracteres como mucho.
 * Nunca lanza: devuelve false si no pudo apuntar.
 *
 * @param {{ cliente?: string, version?: string, herramienta?: string, ms?: number, ok?: boolean, detalle?: string }} entrada
 * @param {{ dir: string, maxBytes?: number, ahora?: Date }} opciones
 * @returns {boolean}
 */
export function apuntarLlamada(entrada, opciones) {
  try {
    const { dir, maxBytes = MAX_BYTES_REGISTRO, ahora } = opciones ?? {};
    if (!esObjeto(entrada) || typeof dir !== 'string' || dir === '') return false;
    const linea = `${JSON.stringify(lineaDe(entrada, ahora))}\n`;
    const ruta = path.join(dir, ARCHIVO_LLAMADAS);
    hacerSitio(ruta, Buffer.byteLength(linea), topeDeBytes(maxBytes, MAX_BYTES_REGISTRO));
    fs.appendFileSync(ruta, linea, { encoding: 'utf8', mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Recorre las líneas de un fichero abierto sin cargarlo entero: trozos de 64 KB y, como
 * mucho, los últimos `maxBytes` (lo reciente está al final). Corta por el byte 0x0A, que
 * nunca cae dentro de un carácter UTF-8 de varios bytes. Las líneas de más de 64 KB se ignoran.
 */
function recorrerLineas(fd, maxBytes, alLeer) {
  const { size } = fs.fstatSync(fd);
  // Al leer solo el final se empieza un byte ANTES del corte: si ese byte es un salto, la
  // primera línea está entera y cuenta; si no, es la cola de una línea que no se ha visto
  // empezar y se descarta. (Math.ceil: readSync no admite posiciones con decimales.)
  let pos = Math.max(0, size - Math.ceil(maxBytes) - 1);
  let descartar = pos > 0;
  let resto = Buffer.alloc(0);
  const trozo = Buffer.allocUnsafe(TROZO_LECTURA);
  while (pos < size) {
    const leidos = fs.readSync(fd, trozo, 0, Math.min(TROZO_LECTURA, size - pos), pos);
    if (leidos <= 0) break;
    pos += leidos;
    const datos = resto.length ? Buffer.concat([resto, trozo.subarray(0, leidos)]) : trozo.subarray(0, leidos);
    let inicio = 0;
    for (let fin = datos.indexOf(0x0a); fin !== -1; fin = datos.indexOf(0x0a, inicio)) {
      if (!descartar && fin - inicio <= MAX_LINEA_BYTES) alLeer(datos.toString('utf8', inicio, fin));
      descartar = false;
      inicio = fin + 1;
    }
    resto = Buffer.from(datos.subarray(inicio)); // copia: `trozo` se reutiliza en la vuelta siguiente
    // Línea desmesurada: no se acumula en memoria y lo que quede de ella hasta el salto tampoco cuenta.
    if (resto.length > MAX_LINEA_BYTES) { resto = Buffer.alloc(0); descartar = true; }
  }
  if (resto.length && !descartar) alLeer(resto.toString('utf8'));
}

/** Lee un registro. Devuelve null si fue bien o el fichero no existe, o el mensaje del error. */
function leerRegistro(ruta, maxBytes, alLeer) {
  let fd = null;
  try {
    fd = fs.openSync(ruta, 'r');
    recorrerLineas(fd, maxBytes, alLeer);
    return null;
  } catch (err) {
    return err?.code === 'ENOENT' ? null : mensajeDe(err);
  } finally {
    if (fd !== null) cerrar(fd);
  }
}

function entradaDe(linea) {
  try {
    const dato = JSON.parse(linea);
    return esObjeto(dato) ? dato : null;
  } catch {
    return null; // línea corrupta o a medio escribir: se ignora
  }
}

const nuevaCuenta = () => ({
  total: 0, porCliente: new Map(), porHerramienta: new Map(), lecturas: 0, escrituras: 0, primero: Infinity, ultimo: -Infinity,
});

// Se cuenta en un Map y no en un objeto: los nombres vienen de un fichero y uno llamado
// «constructor» o «__proto__» no puede estropear la cuenta.
const sumar = (mapa, clave) => mapa.set(clave, (mapa.get(clave) ?? 0) + 1);

function contar(cuenta, linea, desde, hasta) {
  const entrada = entradaDe(linea);
  if (!entrada) return;
  // Solo fechas ISO completas (lo que escribe apuntarLlamada): Date.parse a secas da por buena casi cualquier cosa.
  const t = typeof entrada.ts === 'string' && RE_TS_ISO.test(entrada.ts) ? Date.parse(entrada.ts) : NaN;
  if (!(t >= desde && t <= hasta)) return; // fuera de la ventana o sin fecha válida
  const herramienta = campo(entrada.herramienta, MAX_NOMBRE) ?? HERRAMIENTA_DESCONOCIDA;
  cuenta.total += 1;
  sumar(cuenta.porCliente, campo(nombreCliente(entrada.cliente), MAX_NOMBRE) ?? CLIENTE_SIN_IDENTIFICAR);
  sumar(cuenta.porHerramienta, herramienta);
  if (LECTURAS.has(herramienta)) cuenta.lecturas += 1;
  if (ESCRITURAS.has(herramienta)) cuenta.escrituras += 1;
  cuenta.primero = Math.min(cuenta.primero, t);
  cuenta.ultimo = Math.max(cuenta.ultimo, t);
}

/** De mayor a menor y, a igualdad, por nombre: la salida no depende del orden del fichero. */
function ordenado(mapa) {
  return Object.fromEntries([...mapa].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)));
}

function resumenDe(cuenta) {
  return {
    total: cuenta.total,
    porCliente: ordenado(cuenta.porCliente),
    porHerramienta: ordenado(cuenta.porHerramienta),
    lecturas: cuenta.lecturas,
    escrituras: cuenta.escrituras,
    primerTs: cuenta.total ? new Date(cuenta.primero).toISOString() : null,
    ultimoTs: cuenta.total ? new Date(cuenta.ultimo).toISOString() : null,
  };
}

/**
 * Resume las llamadas de los últimos `dias` días (hasta `ahora`, inclusive) leyendo el
 * registro y su .1. Las líneas corruptas se ignoran. Lecturas y escrituras se cuentan por el
 * nombre de la herramienta (HERRAMIENTAS_LECTURA / HERRAMIENTAS_ESCRITURA), hayan ido bien o no.
 *
 * Nunca lanza. Sin registro devuelve ceros. Si un fichero no se pudo leer, devuelve lo que
 * haya contado y además un campo `error`.
 *
 * @param {{ dir: string, dias?: number, ahora?: Date, maxLecturaBytes?: number }} opciones
 * @returns {{ total: number, porCliente: Record<string, number>, porHerramienta: Record<string, number>,
 *            lecturas: number, escrituras: number, primerTs: string|null, ultimoTs: string|null, error?: string }}
 */
export function resumirLlamadas(opciones) {
  const cuenta = nuevaCuenta();
  try {
    const { dir, dias = DIAS_RESUMEN, ahora, maxLecturaBytes } = opciones ?? {};
    if (typeof dir !== 'string' || dir === '') return { ...resumenDe(cuenta), error: 'falta dir' };
    const hasta = instante(ahora);
    const desde = hasta - (typeof dias === 'number' && dias > 0 ? dias : DIAS_RESUMEN) * MS_DIA;
    const tope = topeDeBytes(maxLecturaBytes, MAX_LECTURA_BYTES);
    const ruta = path.join(dir, ARCHIVO_LLAMADAS);
    const errores = [`${ruta}.1`, ruta]
      .map((fichero) => leerRegistro(fichero, tope, (linea) => contar(cuenta, linea, desde, hasta)))
      .filter(Boolean);
    return errores.length ? { ...resumenDe(cuenta), error: errores.join('; ') } : resumenDe(cuenta);
  } catch (err) {
    return { ...resumenDe(cuenta), error: mensajeDe(err) };
  }
}
