/**
 * Bitácora de proyecto: la forma segura de escribir en el Brain.
 *
 * Por qué existe (22-nov-2026). La norma «el Brain se lee y se escribe siempre» obliga a dejar
 * algo escrito al terminar cada tarea, y las dos vías que había eran malas para eso: update_ki
 * SUSTITUYE el cuerpo entero de la ficha y create_ki crea una ficha nueva por tarea. `registrar`
 * convierte lo que la norma pide dejar escrito (lo hecho, lo pendiente, las decisiones de Nacho
 * y los fallos con su regla) en una entrada fechada que se AÑADE al final de un fichero mensual.
 * Nunca reescribe una entrada anterior ni toca el cuerpo (context.md) de una ficha que ya existe.
 *
 *   registrar        — escribe la entrada, o amplía la de la misma sesión y día.
 *   leerBitacora     — la interpreta para abrir_proyecto, tolerando ediciones a mano.
 *   normalizarLista  — acepta las listas tal como las mandan de verdad los clientes MCP.
 *   normalizarFallos — lo mismo para los fallos con su regla.
 *   idBitacora       — el id de la ficha de bitácora de un proyecto.
 *
 * Contrato de robustez: esto corre dentro del servidor MCP y de los hooks de cada sesión. NINGUNA
 * función pública lanza. Las lecturas llevan tope de bytes y las expresiones regulares se aplican
 * sobre texto acotado y sin cuantificadores anidados. No hay rutas por defecto: el almacén llega
 * siempre por parámetro, así que una prueba no puede tocar el real por descuido.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { redactCredentials } from '../rag/sensitivity.mjs';

/* ─── Límites ────────────────────────────────────────────────── */

const MAX_TITULO = 120;
const MAX_ELEMENTO = 1000;
const MAX_LISTA = 20;
const MAX_ENTRADA = 8000;
const MAX_SESION = 40;
const MAX_NOMBRE = 80;
const MAX_HUB = 40;
const MAX_ID_KI = 200;

// Lo que se llega a analizar de lo que manda el cliente, antes de sanearlo. Sin estos topes un
// argumento desmesurado haría trabajar a las expresiones regulares sobre megas de texto.
const MAX_TEXTO_ANALIZADO = 200_000;
const MAX_ELEMENTOS_ANALIZADOS = 500;
const PRECORTE = 12_000;
const COLA_PRECORTE = 4_000;

// Lecturas: nunca un fichero entero si es enorme. De cada artefacto se lee, como mucho, el final.
const MIB = 1024 * 1024;
const MAX_BYTES_FICHERO = MIB;
const MAX_BYTES_LECTURA = 4 * MIB;
const MAX_BYTES_INDICE = 2 * MIB;
const MAX_LINEA = 4000;
const MAX_ENTRADAS_LEIDAS = 5000;
const MAX_ELEMENTOS_BLOQUE = 300;
const MESES_POR_DEFECTO = 6;
const MESES_PARA_RESUELTOS = 24;

const NOMBRE_CANDADO = '.norma.lock';
const ESPERA_CANDADO_MS = 1000;
const CANDADO_HUERFANO_MS = 10_000;

// El mismo patrón que usa el servidor MCP para los ids de KI: sin «.», barras ni mayúsculas.
const RE_ID_KI = /^[a-z0-9áéíóúñü][a-z0-9áéíóúñü-]*$/;

const PREFIJO_AUTO = '(automática) ';
const SIN_SESION = '-';
const AVISO_CREDENCIALES = 'se ocultaron credenciales: guárdalas en la ficha de credenciales del proyecto, no en la bitácora';

/* ─── Formato del fichero mensual ────────────────────────────── */

const RE_VINETA = /^[ \t]*(?:[-*+•][ \t]+|\d{1,3}[.)][ \t]+)(.*)$/;
const RE_ENTRADA = /^##[ \t]+(\d{4}-\d{2}-\d{2})(?:[ \tT]+(\d{1,2}:\d{2}))?[ \t]*(?:[·•—–|:-][ \t]*)?(.*)$/;
const RE_AMPLIACION = /^###[ \t]+↳[ \t]*(?:(\d{1,2}:\d{2})[ \t]*)?(?:[·•—–|:-][ \t]*)?(.*)$/;
const RE_COMENTARIO = /^<!--[ \t]*norma:(entrada|ampliacion)\b([^>]*)-->[ \t]*$/;
const RE_PENDIENTE = /^\[p-(\d{1,7})\][ \t]*(.*)$/i;
const RE_RESUELTO = /^\[?p-(\d{1,7})(?!\w)\]?(?:[ \t]*[:—–-]+)?[ \t]*(.*)$/i;
const RE_MENSUAL = /^(?:bitacora-)?(\d{4})-(\d{2})\.md$/;
const RE_SECCION_BITACORAS = /^##[ \t]+(?:📓\p{VS}?[ \t]*)?Bit[áa]coras\b[^\n]*$/mu;

const ETIQUETAS = {
  hecho: 'Hecho',
  pendiente: 'Pendiente',
  decisiones: 'Decisiones de Nacho',
  fallos: 'Fallos y reglas',
  resueltos: 'Resuelto',
};

/* ─── Utilidades de texto ────────────────────────────────────── */

const esObjeto = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const dos = (n) => String(n).padStart(2, '0');
const fallo = (error) => ({ ok: false, error });

/** Mensaje de un error sin poder lanzar (hay valores que ni String() sabe convertir). */
function mensajeDe(err) {
  try {
    return typeof err?.message === 'string' ? err.message : String(err);
  } catch {
    return 'error desconocido';
  }
}

/** Texto de cualquier valor sin poder lanzar: un objeto circular o un símbolo dan ''. */
function aTexto(valor) {
  if (typeof valor === 'string') return valor;
  if (valor === null || valor === undefined) return '';
  if (typeof valor === 'number' || typeof valor === 'boolean' || typeof valor === 'bigint') return String(valor);
  try {
    return JSON.stringify(valor) ?? '';
  } catch {
    return '';
  }
}

/** Corta a n caracteres sin dejar medio emoji (un par sustituto partido) al final. */
function cortar(texto, n) {
  if (texto.length <= n) return texto;
  if (n < 1) return '';
  const ultimo = texto.charCodeAt(n - 1);
  return texto.slice(0, ultimo >= 0xd800 && ultimo <= 0xdbff ? n - 1 : n);
}

/** Trunca con puntos suspensivos: el resultado nunca pasa de n caracteres. */
export function truncar(texto, n) {
  const t = aTexto(texto);
  if (t.length <= n) return t;
  if (n < 1) return '';
  return cortar(t, n - 1).trimEnd() + '…';
}

/** Quita del final los caracteres indicados. Bucle y no /[…]+$/: esa regex es cuadrática con una tira larga en medio. */
function sinCola(texto, caracteres) {
  let fin = texto.length;
  while (fin > 0 && caracteres.includes(texto[fin - 1])) fin -= 1;
  return texto.slice(0, fin);
}

/** Deja el texto en una línea: saltos, tabuladores y caracteres de control pasan a un espacio. */
function unaLinea(texto) {
  return texto.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/ {2,}/g, ' ').trim();
}

/**
 * Quita «<!--» y «-->». Los comentarios HTML son donde la bitácora guarda sus marcas
 * (id, sesión), así que el texto del cliente no puede traer ninguno. En bucle, porque quitar
 * una secuencia puede formar otra: «<!<!----» se queda en «<!--» tras la primera pasada.
 */
function quitarComentarios(texto) {
  let t = texto;
  while (t.includes('<!--') || t.includes('-->')) t = t.replace(/<!--|-->/g, '');
  return t;
}

/**
 * Saneado de un texto del cliente: una línea, sin marcas de comentario, sin credenciales y con
 * tope de longitud. `nota` acumula lo que hay que avisar.
 *
 * El orden importa. Las credenciales se tapan ANTES de truncar: si se truncara primero, una
 * clave cortada por la mitad ya no casaría con el detector y quedaría medio visible. Por eso
 * mismo, cuando el texto llega tan largo que hay que precortarlo, se descarta también su cola:
 * es el único sitio donde podría quedar una credencial partida por el precorte.
 */
function sanear(valor, max, nota) {
  const bruto = aTexto(valor);
  const precortado = bruto.length > PRECORTE;
  const limpio = unaLinea(quitarComentarios(precortado ? cortar(bruto, PRECORTE) : bruto));
  let texto = redactCredentials(limpio);
  if (texto !== limpio) nota.credenciales = true;
  if (precortado) texto = texto.slice(0, Math.max(0, texto.length - COLA_PRECORTE));
  if (precortado || texto.length > max) {
    texto = truncar(texto, max);
    nota.truncados += 1;
  }
  return texto.trim();
}

/* ─── Fechas (hora LOCAL de la máquina) ──────────────────────── */

const MS_ANIO_10000 = Date.UTC(10000, 0, 1);

/** Fecha utilizable: si llega otra cosa o una fecha imposible, el reloj real. */
function fechaValida(ahora) {
  const ms = ahora instanceof Date ? ahora.getTime()
    : typeof ahora === 'number' ? ahora
    : typeof ahora === 'string' ? Date.parse(ahora)
    : NaN;
  return new Date(ms >= 0 && ms < MS_ANIO_10000 ? ms : Date.now());
}

/** Mes, día y hora en la hora local: es la que Nacho lee en el reloj cuando repasa la bitácora. */
export function fechaLocal(ahora) {
  const f = fechaValida(ahora);
  const mes = `${f.getFullYear()}-${dos(f.getMonth() + 1)}`;
  return { mes, dia: `${mes}-${dos(f.getDate())}`, hora: `${dos(f.getHours())}:${dos(f.getMinutes())}` };
}

/** Id de entrada: instante UTC compacto (ordena y no depende de la zona) + 4 hex contra choques. */
function idEntrada(fecha) {
  const utc = fecha.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `${utc}-${crypto.randomBytes(2).toString('hex')}`;
}

/* ─── Ids y rutas ────────────────────────────────────────────── */

/** Slug ASCII del id de un proyecto («Diseño Web» → «diseno-web»). '' si no queda nada. */
export function slugDeProyecto(proyecto) {
  try {
    const id = typeof proyecto === 'string' ? proyecto : esObjeto(proyecto) ? proyecto.id : '';
    return cortar(aTexto(id), 200)
      .normalize('NFD')
      .replace(/\p{M}+/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60)
      .replace(/-$/, '');
  } catch {
    return '';
  }
}

/**
 * Id de la ficha de bitácora de un proyecto. Siempre devuelve un id con forma válida
 * (/^[a-z0-9][a-z0-9-]*$/): un proyecto sin id utilizable da «bitacora-sin-proyecto», que
 * `registrar` se niega a crear, para que nadie acabe componiendo una ruta con una cadena vacía.
 */
export function idBitacora(proyecto) {
  return 'bitacora-' + (slugDeProyecto(proyecto) || 'sin-proyecto');
}

/**
 * Carpeta de un KI, o null si el id no es válido o se sale del almacén. Es la única puerta por
 * la que este módulo compone rutas a partir de un id que viene de fuera.
 */
export function rutaDeKi(dirKIs, id) {
  try {
    if (typeof dirKIs !== 'string' || !dirKIs || typeof id !== 'string') return null;
    const limpio = id.normalize('NFC');
    if (limpio.length > MAX_ID_KI || !RE_ID_KI.test(limpio)) return null;
    const raiz = path.resolve(dirKIs);
    const ruta = path.resolve(raiz, limpio);
    return ruta !== raiz && ruta.startsWith(raiz + path.sep) ? ruta : null;
  } catch {
    return null;
  }
}

/** Raíz del almacén si existe y es una carpeta. No se crea: una ruta mal escrita no debe fundar un almacén paralelo. */
function almacen(dirKIs) {
  if (typeof dirKIs !== 'string' || !dirKIs.trim()) return null;
  try {
    const raiz = path.resolve(dirKIs);
    return fs.statSync(raiz).isDirectory() ? raiz : null;
  } catch {
    return null;
  }
}

/* ─── Ficheros ───────────────────────────────────────────────── */

const cerrar = (fd) => { try { fs.closeSync(fd); } catch { /* ya estaba cerrado */ } };
const borrarSiExiste = (ruta) => { try { fs.unlinkSync(ruta); } catch { /* no estaba */ } };
const SIN_SEGUIR_ENLACES = fs.constants.O_NOFOLLOW ?? 0;

/**
 * Lee como mucho los últimos maxBytes de un fichero (lo reciente está al final).
 * Devuelve null si no existe y lanza si existe pero no es un fichero normal o no se deja leer:
 * quien escribe necesita distinguir «no hay nada» de «hay algo que no entiendo».
 */
function leerCola(ruta, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(ruta, fs.constants.O_RDONLY | SIN_SEGUIR_ENLACES);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile()) throw new Error(`«${path.basename(ruta)}» no es un fichero normal`);
    const inicio = Math.max(0, info.size - maxBytes);
    const buf = Buffer.alloc(info.size - inicio);
    let leido = 0;
    while (leido < buf.length) {
      const n = fs.readSync(fd, buf, leido, buf.length - leido, inicio + leido);
      if (n <= 0) break;
      leido += n;
    }
    const texto = buf.toString('utf-8', 0, leido);
    // Si se empieza a media línea, esa primera línea se descarta: puede venir partida.
    return inicio > 0 ? texto.slice(texto.indexOf('\n') + 1) : texto;
  } finally {
    cerrar(fd);
  }
}

/** Como leerCola pero sin lanzar: para las lecturas, lo que no se puede leer es texto vacío. */
function leerColaSegura(ruta, maxBytes) {
  try {
    return leerCola(ruta, maxBytes) ?? '';
  } catch {
    return '';
  }
}

/**
 * Escritura atómica: fichero temporal + rename. El temporal va en `dirTemporal` (por defecto,
 * junto al destino) y con punto delante; para un artefacto se pasa la carpeta del KI, porque el
 * almacén trata como artefacto todo lo que encuentra en artifacts/, también un temporal huérfano.
 */
function escribirAtomico(ruta, contenido, { dirTemporal = path.dirname(ruta), modo } = {}) {
  const sufijo = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const tmp = path.join(dirTemporal, `.${path.basename(ruta)}.tmp-${sufijo}`);
  try {
    fs.writeFileSync(tmp, contenido, { encoding: 'utf-8', flag: 'wx' });
    if (modo !== undefined) fs.chmodSync(tmp, modo & 0o777);
    fs.renameSync(tmp, ruta);
  } catch (err) {
    borrarSiExiste(tmp);
    throw err;
  }
}

/** metadata.json de un KI: { estado: 'ok' | 'ausente' | 'ilegible', datos }. */
function leerMeta(kiDir) {
  let crudo;
  try {
    crudo = leerCola(path.join(kiDir, 'metadata.json'), MIB);
  } catch {
    return { estado: 'ilegible', datos: null };
  }
  if (crudo === null) return { estado: 'ausente', datos: null };
  try {
    const datos = JSON.parse(crudo);
    if (esObjeto(datos)) return { estado: 'ok', datos };
  } catch { /* JSON inválido: se trata como ilegible */ }
  return { estado: 'ilegible', datos: null };
}

/* ─── Candado por KI ─────────────────────────────────────────── */

let senal = null;

/** Pausa síncrona sin quemar CPU. La espera activa solo queda como plan B si Atomics.wait no se permite. */
function dormir(ms) {
  try {
    senal ??= new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(senal, 0, 0, Math.max(1, Math.round(ms)));
  } catch {
    const fin = Date.now() + ms;
    while (Date.now() < fin) { /* espera activa breve */ }
  }
}

function crearCarpeta(ruta) {
  try {
    fs.mkdirSync(ruta);
    return true;
  } catch (err) {
    if (err.code === 'EEXIST') return false;
    throw err;
  }
}

/** Antigüedad de una carpeta en ms; 0 si no está (lo que no está no puede estar caducado). */
function edadMs(ruta) {
  try {
    return Date.now() - fs.statSync(ruta).mtimeMs;
  } catch {
    return 0;
  }
}

const quitar = (ruta) => { try { fs.rmSync(ruta, { recursive: true, force: true }); } catch { /* se reintenta en la siguiente vuelta */ } };

/** Quién es el candado que acabamos de crear, para no soltar después el de otro. */
function identidad(ruta) {
  try {
    const { ino, mtimeMs } = fs.statSync(ruta);
    return { ruta, ino, mtimeMs };
  } catch {
    return { ruta };
  }
}

/**
 * Retira un candado huérfano (el de un proceso que murió sin soltarlo). Solo puede hacerlo quien
 * tenga el candado «rompedor», y vuelve a mirar la antigüedad con él cogido. Sin ese segundo
 * candado, dos procesos que ven a la vez el mismo huérfano se pisan: el primero lo quita y coge
 * el suyo, y el segundo, que ya había decidido quitarlo, le quita el nuevo al primero.
 */
function romperHuerfano(ruta) {
  const rompedor = `${ruta}.rompe`;
  if (!crearCarpeta(rompedor)) {
    if (edadMs(rompedor) > CANDADO_HUERFANO_MS) quitar(rompedor);
    return false;
  }
  try {
    if (edadMs(ruta) <= CANDADO_HUERFANO_MS) return false;
    quitar(ruta);
    return !fs.existsSync(ruta);
  } finally {
    quitar(rompedor);
  }
}

/**
 * Coge el candado de un KI (una carpeta: mkdir es atómico). Reintenta con pausas cortas durante
 * ~1 s; un candado de más de 10 s es de un proceso muerto y se retira. Devuelve null si no lo
 * consigue: quien llama no escribe nada.
 */
function tomarCandado(kiDir) {
  const ruta = path.join(kiDir, NOMBRE_CANDADO);
  const limite = Date.now() + ESPERA_CANDADO_MS;
  let pausa = 3;
  for (;;) {
    if (crearCarpeta(ruta)) return identidad(ruta);
    const roto = edadMs(ruta) > CANDADO_HUERFANO_MS && romperHuerfano(ruta);
    if (Date.now() >= limite) return roto && crearCarpeta(ruta) ? identidad(ruta) : null;
    if (roto) continue;
    dormir(pausa + Math.random() * pausa);
    pausa = Math.min(pausa * 1.6, 40);
  }
}

/** Suelta el candado solo si sigue siendo el nuestro (pudo caducar con el proceso suspendido). */
function soltarCandado(candado) {
  if (!candado) return;
  try {
    const actual = fs.statSync(candado.ruta);
    const esNuestro = candado.ino === undefined || (actual.ino === candado.ino && actual.mtimeMs === candado.mtimeMs);
    if (esNuestro) fs.rmdirSync(candado.ruta);
  } catch { /* ya no está: nada que soltar */ }
}

/* ─── Normalización de lo que manda el cliente ───────────────── */

/**
 * Lista de textos a partir de lo que llegue. undefined/null → []. Un texto con líneas que
 * empiezan por «- », «* » o «1. » se parte por ellas; sin viñetas es un solo elemento. Un array
 * se aplana. Y como hay clientes MCP que mandan las listas como texto, un texto que sea el JSON
 * de un array se trata como ese array.
 */
export function normalizarLista(valor) {
  try {
    return aLista(valor, 0).slice(0, MAX_ELEMENTOS_ANALIZADOS);
  } catch {
    return [];
  }
}

function aLista(valor, nivel) {
  if (valor === undefined || valor === null) return [];
  if (Array.isArray(valor)) {
    if (nivel > 4) return [];
    const salida = [];
    for (const elemento of valor) {
      if (salida.length >= MAX_ELEMENTOS_ANALIZADOS) break;
      salida.push(...aLista(elemento, nivel + 1));
    }
    return salida;
  }
  if (typeof valor === 'string') {
    const texto = cortar(valor, MAX_TEXTO_ANALIZADO).trim();
    return (nivel === 0 && listaDeJson(texto)) || partirVinetas(texto);
  }
  const texto = aTexto(valor).trim();
  return texto ? [texto] : [];
}

/** Si el texto es el JSON de un array, su contenido como lista; si no, null. */
function listaDeJson(texto) {
  if (!texto.startsWith('[') || !texto.endsWith(']')) return null;
  try {
    const dato = JSON.parse(texto);
    return Array.isArray(dato) ? aLista(dato, 1) : null;
  } catch {
    return null;
  }
}

function partirVinetas(texto) {
  if (!texto) return [];
  const lineas = texto.split(/\r\n|\r|\n/);
  if (!lineas.some((l) => RE_VINETA.test(l))) return [texto];
  const salida = [];
  for (const linea of lineas) {
    const vineta = RE_VINETA.exec(linea);
    const contenido = (vineta ? vineta[1] : linea).trim();
    if (!contenido) continue;
    // Una línea sin viñeta continúa el elemento anterior; si no lo hay, es un elemento propio.
    if (vineta || !salida.length) salida.push(contenido);
    else salida[salida.length - 1] += ` ${contenido}`;
  }
  return salida;
}

/**
 * Fallos con su regla: [{ fallo, regla }]. Acepta objetos { fallo, regla }, textos «fallo → regla»,
 * «fallo => regla» o «fallo. Regla: …», y un texto con varias líneas (una por fallo; una línea
 * «Regla: …» se cuelga del fallo anterior). Sin regla → regla: ''.
 */
export function normalizarFallos(valor) {
  try {
    return aFallos(valor, 0).slice(0, MAX_ELEMENTOS_ANALIZADOS);
  } catch {
    return [];
  }
}

function aFallos(valor, nivel) {
  if (valor === undefined || valor === null) return [];
  if (Array.isArray(valor)) {
    if (nivel > 4) return [];
    const salida = [];
    for (const elemento of valor) {
      if (salida.length >= MAX_ELEMENTOS_ANALIZADOS) break;
      salida.push(...aFallos(elemento, nivel + 1));
    }
    return salida;
  }
  if (esObjeto(valor)) return falloDeObjeto(valor);
  if (typeof valor !== 'string') return falloDeObjeto({ fallo: aTexto(valor) });
  const texto = cortar(valor, MAX_TEXTO_ANALIZADO).trim();
  return (nivel === 0 && fallosDeJson(texto)) || lineasAFallos(texto);
}

function fallosDeJson(texto) {
  const esArray = texto.startsWith('[') && texto.endsWith(']');
  const esObj = texto.startsWith('{') && texto.endsWith('}');
  if (!esArray && !esObj) return null;
  try {
    const dato = JSON.parse(texto);
    return Array.isArray(dato) || esObjeto(dato) ? aFallos(dato, 1) : null;
  } catch {
    return null;
  }
}

function falloDeObjeto(objeto) {
  // Un objeto con otra forma no se tira en silencio: va entero como fallo, y se verá en la bitácora.
  const conocido = 'fallo' in objeto || 'regla' in objeto;
  if (!conocido && Object.keys(objeto).length === 0) return []; // «{}» es un vacío más, no un fallo que enseñar
  const falloTexto = (conocido ? aTexto(objeto.fallo) : aTexto(objeto)).trim();
  const regla = conocido ? aTexto(objeto.regla).trim() : '';
  return falloTexto || regla ? [{ fallo: falloTexto, regla }] : [];
}

function lineasAFallos(texto) {
  const salida = [];
  for (const cruda of texto.split(/\r\n|\r|\n/)) {
    const vineta = RE_VINETA.exec(cruda);
    const linea = (vineta ? vineta[1] : cruda).trim();
    if (!linea) continue;
    const partido = partirFallo(linea);
    const anterior = salida[salida.length - 1];
    if (!partido.fallo && anterior && !anterior.regla) anterior.regla = partido.regla;
    else if (partido.fallo || partido.regla) salida.push(partido);
  }
  return salida;
}

/** Dónde empieza la regla en «fallo. Regla: …». En medio de la frase solo cuenta con mayúscula. */
function marcaDeRegla(linea) {
  const alPrincipio = /^regla[ \t]*:/i.exec(linea);
  if (alPrincipio) return { indice: 0, largo: alPrincipio[0].length };
  const dentro = /\bR(?:egla|EGLA)[ \t]*:/.exec(linea);
  return dentro ? { indice: dentro.index, largo: dentro[0].length } : null;
}

/** Parte un texto en fallo y regla. Sirve igual para lo que manda el cliente y para leer el fichero. */
function partirFallo(linea) {
  const marca = marcaDeRegla(linea);
  if (marca) {
    const antes = sinCola(linea.slice(0, marca.indice).trim(), '.;,:—–-');
    return { fallo: limpiarFallo(antes), regla: linea.slice(marca.indice + marca.largo).trim() };
  }
  // La flecha ASCII solo separa si va entre espacios: «x => y» también es código.
  const flecha = /→|[ \t](?:=>|->)[ \t]/.exec(linea);
  if (!flecha) return { fallo: limpiarFallo(linea), regla: '' };
  return { fallo: limpiarFallo(linea.slice(0, flecha.index)), regla: linea.slice(flecha.index + flecha[0].length).trim() };
}

function limpiarFallo(texto) {
  let t = texto.trim().replace(/^fallo[ \t]*:[ \t]*/i, '');
  for (const cola of ['→', '=>', '->']) {
    if (t.endsWith(cola)) t = t.slice(0, -cola.length);
  }
  return t.trim();
}

/** Ids de un elemento de «resueltos»: «p-3», «[p-3]», «p-3: nota», «p-3 — nota» o «p-3, p-4». */
function leerResueltos(texto) {
  const t = texto.trim();
  const ids = [...t.matchAll(/\bp-(\d{1,7})(?!\w)/gi)].map((m) => Number(m[1])).filter((n) => n > 0);
  // Varios ids sin nota: no queda nada más que ids, corchetes, comas e «y».
  const soloIds = !t.replace(/\bp-\d{1,7}(?!\w)/gi, '').replace(/[\s,;[\]]+|\by\b/gi, '');
  if (ids.length > 1 && soloIds) return ids.map((n) => ({ n, nota: '' }));
  const uno = RE_RESUELTO.exec(t);
  return uno && Number(uno[1]) > 0 ? [{ n: Number(uno[1]), nota: uno[2].trim() }] : [];
}

/* ─── Saneado de la entrada ──────────────────────────────────── */

const esVerdadero = (v) => v === true || v === 'true' || v === 1 || v === '1';

/**
 * Sanea una lista con tope de elementos. Deja de trabajar en cuanto la llena, y avisa solo si de
 * verdad se queda algo fuera: nada se descarta en silencio.
 */
function limitar(brutos, etiqueta, nota, sanearUno) {
  const salida = [];
  let i = 0;
  for (; i < brutos.length && salida.length < MAX_LISTA; i++) {
    const limpio = sanearUno(brutos[i]);
    if (limpio) salida.push(limpio);
  }
  if (i < brutos.length) nota.listas.push(`"${etiqueta}" traía ${brutos.length} elementos: se guardan los ${MAX_LISTA} primeros`);
  return salida;
}

const sanearLista = (valor, etiqueta, nota) => limitar(normalizarLista(valor), etiqueta, nota, (el) => sanear(el, MAX_ELEMENTO, nota));

function sanearFallos(valor, nota) {
  return limitar(normalizarFallos(valor), 'fallos', nota, (bruto) => {
    const falloTexto = sanear(bruto.fallo, MAX_ELEMENTO, nota);
    const regla = sanear(bruto.regla, MAX_ELEMENTO, nota);
    return falloTexto || regla ? { fallo: falloTexto || '(sin describir)', regla } : null;
  });
}

function sanearResueltos(valor, nota, avisos) {
  const porNumero = new Map();
  for (const elemento of normalizarLista(valor)) {
    const texto = sanear(elemento, MAX_ELEMENTO, nota);
    const leidos = texto ? leerResueltos(texto) : [];
    if (texto && !leidos.length) avisos.push(`«${truncar(texto, 60)}» no es un id de pendiente (formato p-N): no se anota como resuelto`);
    for (const leido of leidos) {
      if (!porNumero.has(leido.n)) porNumero.set(leido.n, { n: leido.n, id: `p-${leido.n}`, nota: leido.nota });
    }
  }
  return limitar([...porNumero.values()], 'resueltos', nota, (r) => r);
}

/** La sesión solo admite [A-Za-z0-9_-], sin «--» ni guiones al borde (va dentro de un comentario HTML); sin nada útil es «-». */
function sanearSesion(valor) {
  const s = cortar(aTexto(valor), 400).replace(/[^A-Za-z0-9_-]+/g, '').replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, MAX_SESION).replace(/-+$/, '');
  return /[A-Za-z0-9]/.test(s) ? s : SIN_SESION;
}

/** Valida y sanea lo que se va a escribir. Devuelve { error } o los datos listos, sin tocar el disco. */
function prepararEntrada(args, avisos) {
  if (typeof args.titulo !== 'string') return { error: 'Falta "titulo": una línea que diga qué se ha hecho.' };
  const nota = { credenciales: false, truncados: 0, listas: [] };
  const titulo = sanear(args.titulo, PRECORTE, nota);
  if (!titulo) return { error: 'Falta "titulo": una línea que diga qué se ha hecho.' };
  if (titulo.length > MAX_TITULO) {
    return { error: `El título tiene ${titulo.length} caracteres y el máximo es ${MAX_TITULO}: acórtalo (el detalle va en "hecho").` };
  }
  const hecho = sanearLista(args.hecho, 'hecho', nota);
  if (!hecho.length) return { error: 'Falta "hecho": hace falta al menos un elemento con lo que se ha hecho.' };
  const datos = {
    titulo,
    hecho,
    pendiente: sanearLista(args.pendiente, 'pendiente', nota),
    decisiones: sanearLista(args.decisiones, 'decisiones', nota),
    fallos: sanearFallos(args.fallos, nota),
    resueltos: sanearResueltos(args.resueltos, nota, avisos),
    sesion: sanearSesion(args.sesion),
    auto: esVerdadero(args.auto),
  };
  if (nota.credenciales) avisos.push(AVISO_CREDENCIALES);
  if (nota.truncados) avisos.push(`${nota.truncados} elemento(s) pasaban de ${MAX_ELEMENTO} caracteres y se han truncado`);
  avisos.push(...nota.listas);
  return datos;
}

/* ─── Destino: en qué KI y en qué artefacto se escribe ───────── */

/** Contador de pendientes que guarda un metadata.json, o null si no lo tiene. */
function contadorGuardado(datosMeta) {
  const n = datosMeta?.norma?.ultimoPendiente;
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** Nombre legible a partir del título de un KI: sin el prefijo de hub ni «Bitácora — ». */
function nombreDeTitulo(titulo, porDefecto) {
  const limpio = unaLinea(quitarComentarios(cortar(aTexto(titulo), 400)))
    .replace(/^\[[^\]]{1,40}\][ \t]*/, '')
    .replace(/^Bit[áa]cora[ \t]*[—–-][ \t]*/i, '');
  return truncar(limpio || porDefecto, MAX_NOMBRE);
}

function hubValido(valor, avisos) {
  const hub = cortar(aTexto(valor), 200).trim().toLowerCase().normalize('NFC');
  if (!hub) return '';
  if (hub.length <= MAX_HUB && RE_ID_KI.test(hub)) return hub;
  avisos.push('el hub del proyecto no es válido (solo minúsculas, números y guiones): la bitácora va sin hub ni línea en el índice');
  return '';
}

/** Modo «ki»: se escribe en una ficha que ya existe, en su artefacto bitacora-AAAA-MM.md. */
function destinoKi(kiCrudo, raiz, mes) {
  const kiId = kiCrudo.normalize('NFC');
  const kiDir = rutaDeKi(raiz, kiId);
  const mostrado = truncar(unaLinea(kiCrudo), 80);
  if (!kiDir) return { error: `"ki" no es un id de KI válido («${mostrado}»): solo minúsculas, números y guiones, sin barras ni «..».` };
  const meta = leerMeta(kiDir);
  if (meta.estado === 'ausente') return { error: `No existe el KI «${mostrado}». Revisa el id, o usa "proyecto" para escribir en la bitácora del proyecto.` };
  if (meta.estado === 'ilegible') return { error: `El KI «${mostrado}» tiene un metadata.json ilegible: no se escribe en él.` };
  // Si la ficha indicada ya es una bitácora, la entrada va a su fichero del mes de siempre:
  // dos familias de ficheros en la misma ficha partirían en dos el hilo de las ampliaciones.
  const esBitacora = meta.datos.norma?.tipo === 'bitacora';
  return {
    modo: 'ki',
    kiId,
    kiDir,
    artefacto: `${esBitacora ? '' : 'bitacora-'}${mes}.md`,
    nombre: nombreDeTitulo(meta.datos.title, kiId),
    hub: '',
    proyectoId: '',
    contadorPrevio: contadorGuardado(meta.datos) ?? 0,
  };
}

/** Modo «proyecto»: se escribe en la ficha de bitácora del proyecto, que se crea si hace falta. */
function destinoProyecto(proyectoCrudo, raiz, mes, avisos) {
  const proyecto = typeof proyectoCrudo === 'string' ? { id: proyectoCrudo } : proyectoCrudo;
  if (!esObjeto(proyecto)) return { error: 'Falta "proyecto" (o "ki"): hay que decir en qué bitácora se escribe.' };
  if (!slugDeProyecto(proyecto)) return { error: 'El proyecto no tiene un "id" utilizable (hacen falta letras o números): no sé en qué bitácora escribir.' };
  const kiId = idBitacora(proyecto);
  const kiDir = rutaDeKi(raiz, kiId);
  if (!kiDir) return { error: `El id de bitácora «${kiId}» se sale del almacén: no se escribe nada.` };
  const nota = { credenciales: false, truncados: 0, listas: [] };
  const proyectoId = sanear(proyecto.id, MAX_NOMBRE, nota);
  return {
    modo: 'proyecto',
    kiId,
    kiDir,
    artefacto: `${mes}.md`,
    nombre: sanear(proyecto.nombre, MAX_NOMBRE, nota) || proyectoId,
    hub: hubValido(proyecto.hub, avisos),
    proyectoId,
    contadorPrevio: contadorGuardado(leerMeta(kiDir).datos) ?? 0,
  };
}

function resolverDestino(args, raiz, mes, avisos) {
  if (typeof args.ki === 'string' && args.ki.trim()) return destinoKi(args.ki.trim(), raiz, mes);
  if (args.ki !== undefined && args.ki !== null && typeof args.ki !== 'string') {
    return { error: '"ki" debe ser el id de un KI (texto).' };
  }
  return destinoProyecto(args.proyecto, raiz, mes, avisos);
}

/* ─── Texto de la entrada ────────────────────────────────────── */

function bloque(etiqueta, lineas) {
  return lineas.length ? `**${etiqueta}**\n${lineas.join('\n')}\n\n` : '';
}

/** Los bloques de una entrada, en orden fijo. Los vacíos se omiten. */
function bloques(datos) {
  return bloque(ETIQUETAS.hecho, datos.hecho.map((t) => `- ${t}`))
    + bloque(ETIQUETAS.pendiente, datos.pendientes.map((p) => `- [${p.id}] ${p.texto}`))
    + bloque(ETIQUETAS.decisiones, datos.decisiones.map((t) => `- ${t}`))
    + bloque(ETIQUETAS.fallos, datos.fallos.map((f) => `- Fallo: ${f.fallo}${f.regla ? ` → Regla: ${f.regla}` : ''}`))
    + bloque(ETIQUETAS.resueltos, datos.resueltos.map((r) => `- ${r.id}${r.nota ? ` — ${r.nota}` : ''}`));
}

/** Entrada nueva («## ») o ampliación de la entrada de la misma sesión y día («### ↳ »). */
function componer(datos, momento, ampliacion) {
  const titulo = (datos.auto ? PREFIJO_AUTO : '') + datos.titulo;
  const cabecera = ampliacion
    ? `### ↳ ${momento.hora} · ${titulo}\n<!-- norma:ampliacion id=${momento.id} sesion=${datos.sesion} -->\n`
    : `## ${momento.dia} ${momento.hora} · ${titulo}\n<!-- norma:entrada id=${momento.id} sesion=${datos.sesion} auto=${datos.auto ? 1 : 0} -->\n`;
  return `${cabecera}\n${bloques(datos)}`;
}

const numerar = (pendiente, base) => pendiente.map((texto, i) => ({ id: `p-${base + i + 1}`, texto }));

const errorDeTamano = (n) => `La entrada ocupa ${n} caracteres y el máximo es ${MAX_ENTRADA}: resume (el detalle, al repo o a su ficha) y vuelve a registrar. No se ha escrito nada.`;

/* ─── Ficha de bitácora nueva ────────────────────────────────── */

function metaDeBitacora(destino, iso) {
  return {
    title: `${destino.hub ? `[${destino.hub}] ` : ''}Bitácora — ${destino.nombre}`,
    summary: `Bitácora del proyecto ${destino.nombre}: una entrada por tarea con lo hecho, lo pendiente, las decisiones de Nacho y los fallos con su regla. La escribe la herramienta registrar; se lee con abrir_proyecto.`,
    createdAt: iso,
    updatedAt: iso,
    references: [],
    norma: { tipo: 'bitacora', proyecto: destino.proyectoId, ultimoPendiente: 0 },
  };
}

/** Cuerpo fijo de la ficha: qué es, cómo se escribe y cómo se lee. Las entradas no viven aquí. */
function cuerpoDeBitacora(destino) {
  return [
    `# Bitácora — ${destino.nombre}`,
    '',
    `Bitácora del proyecto **${destino.nombre}**: una entrada por tarea con lo hecho, lo pendiente, las decisiones de Nacho y los fallos con su regla.`,
    '',
    `- **Cómo se escribe:** con la herramienta \`registrar\` (proyecto="${destino.proyectoId}"). Cada llamada añade una entrada fechada al final del artefacto del mes (\`AAAA-MM.md\`); nunca reescribe lo anterior. Cada pendiente recibe un id \`[p-N]\` y se cierra pasando ese id en \`resueltos\`.`,
    '- **Cómo se lee:** con `abrir_proyecto` (reglas vigentes, pendientes abiertos y últimas entradas) o abriendo el artefacto del mes con `get_ki`.',
    '- **Este fichero es fijo:** no se escribe aquí. Para corregir un dato, edita el artefacto del mes.',
    '',
  ].join('\n');
}

/* ─── Sección crítica: contador + añadir al fichero ──────────── */

function mayorPendiente(texto) {
  let mayor = 0;
  for (const m of texto.matchAll(/\[p-(\d{1,7})\]/g)) {
    const n = Number(m[1]);
    if (n > mayor) mayor = n;
  }
  return mayor;
}

/** Mayor «[p-N]» de los artefactos de un KI. Solo se usa cuando el metadata no guarda el contador. */
function mayorEnArtefactos(artDir) {
  let nombres = [];
  try {
    nombres = fs.readdirSync(artDir).filter((n) => n.endsWith('.md'));
  } catch { /* sin artefactos todavía */ }
  // Los ids crecen con el tiempo: primero los ficheros mensuales más recientes, por si se agota el tope.
  nombres.sort((a, b) => Number(RE_MENSUAL.test(b)) - Number(RE_MENSUAL.test(a)) || (a < b ? 1 : -1));
  let mayor = 0;
  let presupuesto = 2 * MAX_BYTES_LECTURA;
  for (const nombre of nombres) {
    if (presupuesto <= 0) break;
    const texto = leerColaSegura(path.join(artDir, nombre), Math.min(MAX_BYTES_FICHERO, presupuesto));
    presupuesto -= texto.length;
    mayor = Math.max(mayor, mayorPendiente(texto));
  }
  return mayor;
}

/** Fecha y sesión de la última entrada («## ») del fichero, o null si no es una entrada de registrar. */
function ultimaEntrada(cola) {
  let inicio = cola.lastIndexOf('\n## ');
  if (inicio < 0 && !cola.startsWith('## ')) return null;
  inicio = inicio < 0 ? 0 : inicio + 1;
  const lineas = cola.slice(inicio, inicio + 800).split('\n');
  const cabecera = RE_ENTRADA.exec(lineas[0].trimEnd());
  const comentario = RE_COMENTARIO.exec((lineas[1] ?? '').trimEnd());
  if (!cabecera || !comentario || comentario[1] !== 'entrada') return null;
  return { fecha: cabecera[1], sesion: /\bsesion=([A-Za-z0-9_-]+)/.exec(comentario[2])?.[1] ?? SIN_SESION };
}

/** ¿La última entrada del mes es de esta misma sesión y de hoy? Entonces se amplía en vez de abrir otra. */
function continuaSesion(cola, sesion, dia) {
  if (!cola || sesion === SIN_SESION) return false;
  const ultima = ultimaEntrada(cola);
  return ultima !== null && ultima.sesion === sesion && ultima.fecha === dia;
}

/**
 * De los resueltos pedidos, los que se anotan. Uno que nunca existió (su número es mayor que el
 * contador) NO se anota: quedaría escrito «resuelto p-9» antes de que p-9 exista, y el pendiente
 * que un día reciba ese id nacería cerrado. Uno que existe pero no figura abierto se anota con aviso.
 */
function filtrarResueltos(resueltos, base, abiertos, avisos) {
  const salida = [];
  for (const r of resueltos) {
    if (!abiertos.has(r.id) && r.n > base) {
      avisos.push(`${r.id} no existe (el último pendiente de esta bitácora es ${base ? `p-${base}` : 'ninguno'}): no se anota como resuelto`);
      continue;
    }
    if (!abiertos.has(r.id)) avisos.push(`${r.id} no figura como pendiente abierto (puede que ya estuviera resuelto): se anota igualmente`);
    salida.push(r);
  }
  return salida;
}

/**
 * Deja lista la ficha antes de escribir en ella. En modo «proyecto» la crea si falta (cuerpo fijo
 * + metadatos nuevos) y la repara si su metadata.json no se puede leer, apartando el ilegible en
 * vez de pisarlo. Devuelve los metadatos de partida y si la ficha se ha creado ahora.
 */
function asegurarKi(destino, meta, momento, avisos) {
  const artDir = path.join(destino.kiDir, 'artifacts');
  fs.mkdirSync(artDir, { recursive: true });
  if (meta.estado === 'ok') return { datosMeta: meta.datos, creadoKI: false };
  if (meta.estado === 'ilegible') {
    fs.renameSync(path.join(destino.kiDir, 'metadata.json'), path.join(destino.kiDir, `metadata.json.ilegible-${momento.id}`));
    avisos.push('el metadata.json de la bitácora no se podía leer: se ha apartado y se ha generado uno nuevo');
  }
  try {
    fs.writeFileSync(path.join(artDir, 'context.md'), cuerpoDeBitacora(destino), { encoding: 'utf-8', flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err; // si ya había cuerpo, se respeta
  }
  return { datosMeta: metaDeBitacora(destino, momento.iso), creadoKI: meta.estado === 'ausente' };
}

function guardarMeta(destino, datosMeta, contador, iso) {
  const nuevo = { ...datosMeta, updatedAt: iso };
  if (contador !== null) nuevo.norma = { ...(esObjeto(datosMeta.norma) ? datosMeta.norma : {}), ultimoPendiente: contador };
  escribirAtomico(path.join(destino.kiDir, 'metadata.json'), JSON.stringify(nuevo, null, 2));
}

/** Añade el texto al final del fichero del mes; si no existe (o está vacío) lo abre con su cabecera. */
function anexar(ruta, cola, destino, mes, texto) {
  let prefijo = `# Bitácora — ${destino.nombre} · ${mes}\n\n`;
  if (cola && cola.trim()) prefijo = cola.endsWith('\n\n') ? '' : cola.endsWith('\n') ? '\n' : '\n\n';
  fs.appendFileSync(ruta, prefijo + texto, 'utf-8');
}

/**
 * Lo que se hace con el candado cogido. El orden está pensado para que nada quede a medias:
 * primero se calcula todo, después se guardan los metadatos (escritura atómica) y lo ÚLTIMO es
 * añadir la entrada. Si algo falla antes, no hay entrada y se devuelve el error; después de
 * añadirla ya no queda nada que pueda fallar, así que nunca se informa de un fallo con la entrada
 * escrita (que haría repetirla).
 */
function escribirEntrada(destino, datos, momento, abiertos, avisos) {
  const artDir = path.join(destino.kiDir, 'artifacts');
  const ruta = path.join(artDir, destino.artefacto);
  const meta = leerMeta(destino.kiDir);
  if (destino.modo === 'ki' && meta.estado !== 'ok') return { error: `El KI «${destino.kiId}» ha dejado de estar disponible: no se ha escrito nada.` };
  const cola = leerCola(ruta, MAX_BYTES_FICHERO);
  const ampliacion = continuaSesion(cola, datos.sesion, momento.dia);

  // Contador de pendientes. El de los metadatos manda, pero nunca por debajo de lo que ya hay
  // escrito en el fichero del mes: unos metadatos restaurados de una copia vieja repetirían ids.
  const hayIds = datos.pendiente.length > 0 || datos.resueltos.length > 0;
  let base = meta.estado === 'ok' ? contadorGuardado(meta.datos) : null;
  if (base === null && (hayIds || destino.modo === 'proyecto')) base = mayorEnArtefactos(artDir);
  if (base !== null) base = Math.max(base, mayorPendiente(cola ?? ''));

  const resueltos = filtrarResueltos(datos.resueltos, base ?? 0, abiertos, avisos);
  const pendientes = numerar(datos.pendiente, base ?? 0);
  const texto = componer({ ...datos, pendientes, resueltos }, momento, ampliacion);
  if (texto.length > MAX_ENTRADA) return { error: errorDeTamano(texto.length) };

  const { datosMeta, creadoKI } = asegurarKi(destino, meta, momento, avisos);
  guardarMeta(destino, datosMeta, base === null ? null : base + pendientes.length, momento.iso);
  anexar(ruta, cola, destino, momento.mes, texto);
  return { ruta, ampliacion, creadoKI, pendientes, resueltos: resueltos.map((r) => r.id) };
}

/* ─── Línea en el índice del hub ─────────────────────────────── */

const yaEnlazado = (texto, kiId) => [']]', '|', '#'].some((fin) => texto.includes(`[[${kiId}${fin}`));

/** Inserta la línea al final de la sección «Bitácoras», sin tocar un solo carácter del resto. */
function insertarEnSeccion(texto, seccion, linea, salto) {
  const finCabecera = seccion.index + seccion[0].trimEnd().length;
  const siguiente = /^#{1,2}[ \t]/gm;
  siguiente.lastIndex = seccion.index + seccion[0].length;
  const tope = siguiente.exec(texto)?.index ?? texto.length;
  const finCuerpo = finCabecera + texto.slice(finCabecera, tope).trimEnd().length;
  const separacion = finCuerpo === finCabecera ? salto + salto : salto;
  const resto = texto.slice(finCuerpo);
  return texto.slice(0, finCuerpo) + separacion + linea + (resto === '' ? salto : resto);
}

function tocarMeta(kiDir, iso) {
  const meta = leerMeta(kiDir);
  if (meta.estado !== 'ok') return;
  escribirAtomico(path.join(kiDir, 'metadata.json'), JSON.stringify({ ...meta.datos, updatedAt: iso }, null, 2));
}

/**
 * Añade al índice la línea de la bitácora. Es el único sitio donde este módulo toca un fichero
 * escrito a mano, así que va con todas las cautelas: si la sección no existe, se AÑADE al final
 * (sin reescribir nada); si existe, se reescribe de forma atómica y solo si el fichero es UTF-8
 * exacto y nadie lo ha cambiado entre la lectura y el cambio.
 */
function anadirLineaAlIndice(ruta, indiceDir, destino, iso) {
  const antes = fs.statSync(ruta);
  if (antes.size > MAX_BYTES_INDICE) throw new Error('el índice del hub pesa demasiado para tocarlo con seguridad');
  const bytes = fs.readFileSync(ruta);
  const texto = bytes.toString('utf-8');
  if (yaEnlazado(texto, destino.kiId)) return 'ya_estaba';
  const salto = texto.includes('\r\n') ? '\r\n' : '\n';
  const linea = `- [[${destino.kiId}]] — **Bitácora de ${destino.nombre}** · lo hecho, lo pendiente, las decisiones y los fallos con su regla, por tarea (la escribe \`registrar\`)`;
  const seccion = RE_SECCION_BITACORAS.exec(texto);
  if (!seccion) {
    const separacion = !texto ? '' : texto.endsWith(salto + salto) ? '' : texto.endsWith('\n') ? salto : salto + salto;
    fs.appendFileSync(ruta, `${separacion}## 📓 Bitácoras${salto}${salto}${linea}${salto}`, 'utf-8');
  } else {
    if (!Buffer.from(texto, 'utf-8').equals(bytes)) throw new Error('el índice del hub no es UTF-8 válido y no se reescribe');
    const nuevo = insertarEnSeccion(texto, seccion, linea, salto);
    const ahora = fs.statSync(ruta);
    if (ahora.mtimeMs !== antes.mtimeMs || ahora.size !== antes.size) throw new Error('el índice del hub cambió mientras se añadía la línea');
    escribirAtomico(ruta, nuevo, { dirTemporal: indiceDir, modo: antes.mode });
  }
  tocarMeta(indiceDir, iso);
  return 'añadido';
}

/** Enlaza la bitácora recién creada desde el índice de su hub. Un fallo aquí es un aviso: la entrada ya está escrita. */
function enlazarEnIndice(destino, raiz, iso, avisos) {
  if (!destino.hub) return 'no_aplica';
  const indiceDir = rutaDeKi(raiz, `indice-hub-${destino.hub}`);
  const ruta = indiceDir && path.join(indiceDir, 'artifacts', 'context.md');
  if (!ruta || !fs.existsSync(ruta)) return 'sin_indice';
  const pendienteDeEnlazar = `enlaza la bitácora a mano en el índice del hub con [[${destino.kiId}]]`;
  let candado = null;
  try {
    candado = tomarCandado(indiceDir);
    if (!candado) {
      avisos.push(`el índice del hub está ocupado por otra sesión: ${pendienteDeEnlazar}`);
      return 'sin_indice';
    }
    return anadirLineaAlIndice(ruta, indiceDir, destino, iso);
  } catch (err) {
    avisos.push(`no se pudo añadir la línea al índice del hub (${mensajeDe(err)}): ${pendienteDeEnlazar}`);
    return 'sin_indice';
  } finally {
    soltarCandado(candado);
  }
}

/* ─── registrar ──────────────────────────────────────────────── */

/** Avisa al índice vectorial sin dejar que un fallo suyo (ni una promesa rechazada) rompa nada. */
function reindexarSinRomper(reindexar, kiId) {
  if (typeof reindexar !== 'function') return;
  try {
    const resultado = reindexar(kiId);
    if (typeof resultado?.then === 'function') resultado.then(undefined, () => { /* el índice se reconcilia aparte */ });
  } catch { /* el índice se reconcilia aparte */ }
}

/** Pendientes abiertos ahora mismo (ids), para avisar si se da por resuelto uno que no lo está. */
function idsAbiertos(kiId, raiz, fecha) {
  return new Set(leerBitacora(kiId, { dirKIs: raiz, meses: MESES_PARA_RESUELTOS, ahora: fecha }).abiertos.map((a) => a.id));
}

function registrarEnDisco(args, opciones) {
  const raiz = almacen(opciones.dirKIs);
  if (!raiz) return fallo('Falta "dirKIs" o no es una carpeta que exista: no sé dónde está el almacén.');
  const fecha = fechaValida(opciones.ahora);
  const momento = { ...fechaLocal(fecha), iso: fecha.toISOString(), id: idEntrada(fecha) };
  const avisos = [];

  // Todo lo que se puede rechazar se rechaza antes de crear nada en el disco.
  const datos = prepararEntrada(args, avisos);
  if (datos.error) return fallo(datos.error);
  const destino = resolverDestino(args, raiz, momento.mes, avisos);
  if (destino.error) return fallo(destino.error);
  const provisional = componer({ ...datos, pendientes: numerar(datos.pendiente, destino.contadorPrevio) }, momento, false);
  if (provisional.length > MAX_ENTRADA) return fallo(errorDeTamano(provisional.length));
  const abiertos = datos.resueltos.length ? idsAbiertos(destino.kiId, raiz, fecha) : new Set();

  fs.mkdirSync(destino.kiDir, { recursive: true });
  const candado = tomarCandado(destino.kiDir);
  if (!candado) return fallo('La bitácora está ocupada por otra sesión (candado activo). No se ha escrito nada: reinténtalo en unos segundos.');
  let escrito;
  try {
    escrito = escribirEntrada(destino, datos, momento, abiertos, avisos);
  } finally {
    soltarCandado(candado);
  }
  if (escrito.error) return fallo(escrito.error);

  const enlaceIndice = escrito.creadoKI ? enlazarEnIndice(destino, raiz, momento.iso, avisos) : 'no_aplica';
  reindexarSinRomper(opciones.reindexar, destino.kiId);
  return {
    ok: true,
    kiId: destino.kiId,
    artefacto: destino.artefacto,
    ruta: escrito.ruta,
    creadoKI: escrito.creadoKI,
    ampliacion: escrito.ampliacion,
    entradaId: momento.id,
    pendientes: escrito.pendientes,
    resueltos: escrito.resueltos,
    avisos,
    enlaceIndice,
  };
}

/**
 * Añade una entrada a la bitácora. Síncrona; nunca lanza.
 *
 * @param {object} args  { proyecto: { id, nombre, hub } | ki: '<id de KI existente>', titulo, hecho,
 *                         pendiente, decisiones, fallos, resueltos, sesion, auto = false }
 * @param {object} opciones  { dirKIs (obligatoria), ahora = new Date(), reindexar?: (kiId) => void }
 * @returns {{ ok: true, kiId, artefacto, ruta, creadoKI, ampliacion, entradaId, pendientes, resueltos,
 *            avisos, enlaceIndice } | { ok: false, error: string }}
 */
export function registrar(args, opciones) {
  try {
    return registrarEnDisco(esObjeto(args) ? args : {}, esObjeto(opciones) ? opciones : {});
  } catch (err) {
    return fallo(`No se pudo registrar en la bitácora: ${mensajeDe(err)}`);
  }
}

/* ─── leerBitacora ───────────────────────────────────────────── */

function tipoDeBloque(etiqueta) {
  const t = etiqueta.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase();
  if (t.startsWith('hech')) return 'hecho';
  if (t.startsWith('pendient')) return 'pendiente';
  if (t.startsWith('decision')) return 'decisiones';
  if (t.startsWith('fallo') || t.startsWith('regla')) return 'fallos';
  if (t.startsWith('resuel')) return 'resueltos';
  return null;
}

/**
 * Nombre de una línea de etiqueta («**Hecho**», «**Pendientes:**», «**Hecho**:»), o null si la
 * línea no lo es. A mano y no con una expresión regular: con espacios opcionales a los dos lados
 * del nombre, una línea de basura hecha de «**» y miles de espacios la haría retroceder sin fin.
 */
function etiquetaDe(linea) {
  if (!linea.startsWith('**')) return null;
  const cierre = linea.indexOf('**', 2);
  const resto = cierre < 0 ? null : linea.slice(cierre + 2).trim();
  if (resto !== '' && resto !== ':') return null;
  const nombre = sinCola(linea.slice(2, cierre).trim(), ':').trim();
  return nombre && nombre.length <= 60 ? nombre : null;
}

const horaNormal = (hora) => (hora ? hora.padStart(5, '0') : '');

function entradaNueva(fecha, hora, titulo, orden) {
  return {
    id: '',
    fecha,
    hora: horaNormal(hora),
    titulo: titulo.trim(),
    sesion: SIN_SESION,
    autoPrincipal: false,
    partesAuto: [],
    conComentario: false,
    ampliaciones: 0,
    orden,
    crudo: { hecho: [], pendiente: [], decisiones: [], fallos: [], resueltos: [] },
  };
}

/** Un encabezado cambia de entrada, abre una ampliación o cierra la entrada (otro apartado a mano). */
function alEncabezado(linea, estado, entradas) {
  estado.bloque = null;
  const nueva = RE_ENTRADA.exec(linea);
  if (nueva) {
    estado.entrada = entradaNueva(nueva[1], nueva[2], nueva[3], entradas.length);
    entradas.push(estado.entrada);
    return;
  }
  const ampliacion = RE_AMPLIACION.exec(linea);
  if (ampliacion && estado.entrada) {
    estado.entrada.ampliaciones += 1;
    estado.entrada.partesAuto.push(ampliacion[2].startsWith(PREFIJO_AUTO));
    return;
  }
  if (/^#{1,2}[ \t]/.test(linea)) estado.entrada = null;
}

/** Marca «norma:entrada» de la entrada en curso: de ahí salen su id, su sesión y si es automática. */
function alComentario(linea, entrada) {
  const marca = RE_COMENTARIO.exec(linea);
  if (!marca || !entrada || marca[1] !== 'entrada' || entrada.conComentario) return;
  entrada.conComentario = true;
  entrada.id = /\bid=([A-Za-z0-9_-]+)/.exec(marca[2])?.[1] ?? '';
  entrada.sesion = /\bsesion=([A-Za-z0-9_-]+)/.exec(marca[2])?.[1] ?? SIN_SESION;
  entrada.autoPrincipal = /\bauto=1\b/.test(marca[2]);
}

/** Añade una línea a un bloque: elemento nuevo, o continuación del anterior si no trae viñeta. */
function alElemento(lista, linea, continua) {
  const vineta = RE_VINETA.exec(linea);
  const texto = (vineta ? vineta[1] : linea).trim();
  if (!texto) return false;
  if (!vineta && continua && lista.length) {
    lista[lista.length - 1] = cortar(`${lista[lista.length - 1]} ${texto}`, 2 * MAX_ELEMENTO);
  } else if (lista.length < MAX_ELEMENTOS_BLOQUE) {
    lista.push(cortar(texto, 2 * MAX_ELEMENTO));
  }
  return true;
}

/**
 * Interpreta un fichero mensual línea a línea, sin fiarse de que lo haya escrito `registrar`:
 * admite entradas sin hora ni marca, etiquetas en plural o con dos puntos, líneas sin viñeta,
 * finales de línea de Windows y basura intercalada. Lo que no entiende, lo ignora.
 */
function interpretar(texto, entradas) {
  const estado = { entrada: null, bloque: null, continua: false };
  for (const cruda of texto.split('\n')) {
    if (entradas.length >= MAX_ENTRADAS_LEIDAS) return;
    const linea = cortar(cruda, MAX_LINEA).trimEnd();
    const esEncabezado = /^#{1,6}[ \t]/.test(linea);
    if (!linea.trim() || esEncabezado) estado.continua = false;
    if (!linea.trim()) continue;
    if (esEncabezado) { alEncabezado(linea, estado, entradas); continue; }
    if (linea.startsWith('<!--')) { alComentario(linea, estado.entrada); continue; }
    if (!estado.entrada) continue;
    const etiqueta = etiquetaDe(linea);
    if (etiqueta) {
      estado.bloque = tipoDeBloque(etiqueta);
      estado.continua = false;
    } else if (estado.bloque) {
      estado.continua = alElemento(estado.entrada.crudo[estado.bloque], linea, estado.continua);
    }
  }
}

function aPendiente(texto) {
  const conId = RE_PENDIENTE.exec(texto);
  return conId ? { id: `p-${Number(conId[1])}`, texto: conId[2].trim() } : { id: '', texto };
}

/** Forma pública de una entrada. Es automática solo si lo son todas sus partes. */
function cerrarEntrada(e) {
  return {
    id: e.id,
    fecha: e.fecha,
    hora: e.hora,
    titulo: e.titulo,
    sesion: e.sesion,
    auto: e.autoPrincipal && e.partesAuto.every(Boolean),
    ampliaciones: e.ampliaciones,
    hecho: e.crudo.hecho,
    pendiente: e.crudo.pendiente.map(aPendiente),
    decisiones: e.crudo.decisiones,
    fallos: e.crudo.fallos.map(partirFallo).filter((f) => f.fallo || f.regla),
    resueltos: [...new Set(e.crudo.resueltos.flatMap((t) => leerResueltos(t).map((r) => `p-${r.n}`)))],
  };
}

/** Ficheros mensuales del periodo (AAAA-MM.md y bitacora-AAAA-MM.md), del más antiguo al más reciente. */
function ficherosDelPeriodo(artDir, meses, fecha) {
  let nombres = [];
  try {
    nombres = fs.readdirSync(artDir);
  } catch { /* el KI no tiene artefactos */ }
  const n = Math.floor(Number(meses));
  const ventana = n > 0 ? Math.min(n, 1200) : MESES_POR_DEFECTO;
  const minimo = fecha.getFullYear() * 12 + fecha.getMonth() - (ventana - 1);
  const salida = [];
  for (const nombre of nombres) {
    const m = RE_MENSUAL.exec(nombre);
    const mes = m ? Number(m[2]) : 0;
    if (mes < 1 || mes > 12) continue;
    const indice = Number(m[1]) * 12 + mes - 1;
    if (indice >= minimo) salida.push({ nombre, indice });
  }
  return salida.sort((a, b) => a.indice - b.indice || (a.nombre < b.nombre ? -1 : 1));
}

/** Entradas del periodo en orden cronológico. El tope de bytes se gasta empezando por lo más reciente. */
function leerEntradas(artDir, meses, fecha) {
  const ficheros = ficherosDelPeriodo(artDir, meses, fecha);
  const textos = new Map();
  let presupuesto = MAX_BYTES_LECTURA;
  for (const fichero of [...ficheros].reverse()) {
    if (presupuesto <= 0) break;
    const texto = leerColaSegura(path.join(artDir, fichero.nombre), Math.min(MAX_BYTES_FICHERO, presupuesto));
    presupuesto -= texto.length;
    textos.set(fichero.nombre, texto);
  }
  const crudas = [];
  for (const fichero of ficheros) {
    if (textos.has(fichero.nombre)) interpretar(textos.get(fichero.nombre), crudas);
  }
  const clave = (e) => `${e.fecha} ${e.hora || '00:00'}`;
  crudas.sort((a, b) => (clave(a) < clave(b) ? -1 : clave(a) > clave(b) ? 1 : a.orden - b.orden));
  return crudas.map(cerrarEntrada);
}

/**
 * Pendientes que siguen abiertos, repasando la bitácora en orden: definir un pendiente lo abre y
 * resolverlo cierra los que hubiera con ese id HASTA ese momento. En una bitácora normal equivale
 * a «los que no aparecen en ningún resuelto», pero si un id se repite (dos máquinas, un contador
 * restaurado) el pendiente nuevo no nace cerrado por la resolución del viejo.
 */
function pendientesAbiertos(entradas) {
  const porId = new Map();
  const sinId = [];
  let orden = 0;
  for (const entrada of entradas) {
    for (const p of entrada.pendiente) {
      const item = { id: p.id, texto: p.texto, fecha: entrada.fecha, orden: orden++ };
      const lista = p.id ? porId.get(p.id) ?? [] : sinId;
      if (!lista.some((x) => x.texto === p.texto)) lista.push(item);
      if (p.id) porId.set(p.id, lista);
    }
    for (const id of entrada.resueltos) porId.delete(id);
  }
  return [...sinId, ...[...porId.values()].flat()]
    .sort((a, b) => b.orden - a.orden)
    .map(({ id, texto, fecha }) => ({ id, texto, fecha }));
}

function reglasVigentes(recientes) {
  const vistas = new Set();
  const salida = [];
  for (const entrada of recientes) {
    for (const f of entrada.fallos) {
      if (!f.regla || vistas.has(f.regla)) continue;
      vistas.add(f.regla);
      salida.push({ regla: f.regla, fallo: f.fallo, fecha: entrada.fecha });
    }
  }
  return salida;
}

const BITACORA_VACIA = () => ({ existe: false, entradas: [], abiertos: [], reglas: [], decisiones: [] });

/**
 * Lee la bitácora de un KI: los ficheros mensuales de los últimos `meses` meses. Nunca lanza.
 *
 * @returns {{ existe: boolean,
 *   entradas: Array<{ id, fecha, hora, titulo, sesion, auto, ampliaciones, hecho, pendiente, decisiones, fallos, resueltos }>,
 *   abiertos: Array<{ id, texto, fecha }>, reglas: Array<{ regla, fallo, fecha }>, decisiones: Array<{ texto, fecha }> }}
 *   Todo de más reciente a más antiguo. `existe` dice si la ficha existe (tiene metadata.json).
 */
export function leerBitacora(kiId, opciones) {
  try {
    const { dirKIs, meses = MESES_POR_DEFECTO, ahora } = esObjeto(opciones) ? opciones : {};
    const kiDir = rutaDeKi(dirKIs, aTexto(kiId));
    if (!kiDir) return BITACORA_VACIA();
    const cronologicas = leerEntradas(path.join(kiDir, 'artifacts'), meses, fechaValida(ahora));
    const recientes = [...cronologicas].reverse();
    return {
      existe: fs.existsSync(path.join(kiDir, 'metadata.json')),
      entradas: recientes,
      abiertos: pendientesAbiertos(cronologicas),
      reglas: reglasVigentes(recientes),
      decisiones: recientes.flatMap((e) => e.decisiones.map((texto) => ({ texto, fecha: e.fecha }))),
    };
  } catch {
    return BITACORA_VACIA();
  }
}
