/**
 * vector-store.mjs — Índice vectorial local: JSON plano + cosine en JS.
 *
 * A escala de unos miles de vectores (421 KIs ≈ pocos miles de chunks) la búsqueda
 * por fuerza bruta es instantánea, y evita módulos NATIVOS (sqlite-vec/better-sqlite3)
 * que complican rebuild y notarización del DMG.
 *
 * Persistencia (formato binario split, P0.1):
 *   ~/.openbrain/vector-index.json  — manifest: { model, dim, kiHashes, items:[{kiId,chunkIdx,text,off,len}] }
 *   ~/.openbrain/vectors.bin        — vectores f32 crudos concatenados (off/len en bytes apuntan aquí)
 *
 * Antes todo iba en un JSON con los vectores en base64 (~2 KB/vector): cada load()
 * frío pagaba JSON.parse de 26 MB y cada save() JSON.stringify de 26 MB. Ahora el
 * manifest (~9 MB, sin vectores) es lo único que se parsea, y los vectores se leen
 * de un tirón con readFileSync y se mapean como vistas Float32Array sin copiar.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';

const AG_BASE = path.join(os.homedir(), '.openbrain');
/**
 * Generación del índice en el NOMBRE del fichero (26-nov-2026). La app instalada lleva su propia
 * copia del motor: si una versión antigua reindexara sobre los mismos ficheros, vería todas las
 * firmas distintas, lo reembebería todo a su manera y desharía el arreglo; y la versión nueva
 * haría lo contrario. Con ficheros distintos, cada generación mantiene los suyos y no se pisan.
 * Subir esta constante junto con EMBED_GEN de embedder.mjs.
 */
export const GENERACION = 'e2';
const INDEX_FILE = process.env.OPENBRAIN_VECTOR_INDEX || path.join(AG_BASE, `vector-index.${GENERACION}.json`);
const BIN_FILE = process.env.OPENBRAIN_VECTOR_BIN
  || INDEX_FILE.replace(/\.json$/, '') + '.bin';
const LEGACY_FILE = INDEX_FILE + '.legacy';

/**
 * Primera vez con esta generación: se parte de una copia del índice anterior para que la
 * búsqueda semántica no se quede vacía mientras el repaso reembebe ficha a ficha (sus firmas
 * son de la generación vieja, así que el repaso las sustituye todas). El índice anterior no se toca.
 */
function sembrarGeneracion() {
  if (process.env.OPENBRAIN_VECTOR_INDEX || process.env.OPENBRAIN_VECTOR_BIN) return; // rutas a medida: nada que sembrar
  const previo = path.join(AG_BASE, 'vector-index.json');
  const previoBin = path.join(AG_BASE, 'vector-index.bin');
  try {
    if (fs.existsSync(INDEX_FILE) || !fs.existsSync(previo) || !fs.existsSync(previoBin)) return;
    const sufijo = `.${process.pid}.siembra`;
    fs.copyFileSync(previoBin, BIN_FILE + sufijo); fs.renameSync(BIN_FILE + sufijo, BIN_FILE);
    fs.copyFileSync(previo, INDEX_FILE + sufijo); fs.renameSync(INDEX_FILE + sufijo, INDEX_FILE);
  } catch { /* sin semilla, el índice nuevo empieza vacío y el repaso lo llena */ }
}
sembrarGeneracion();

let _cache = null;
let _mtime = 0;   // mtime del manifest cuando se cargó _cache (revalidación multi-proceso)
let _binMtime = 0; // idem para vectors.bin (se escriben juntos, pero se validan los dos)
const _dirty = new Set();   // KIs tocados desde el último save() (se re-aplican al releer)

/**
 * Los vectores se guardan como Float32 en base64, no como array de números JSON.
 * Un vector de 384 dims ocupaba ~7 KB en texto ("0.0123456789012345, ...") y pasa
 * a ~2 KB: el índice completo cabe en una fracción del tamaño y permite indexar
 * el corpus entero sin tope de fragmentos.
 */
function encodeVec(arr) {
  const f32 = arr instanceof Float32Array ? arr : Float32Array.from(arr);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength).toString('base64');
}

function decodeVec(b64) {
  const buf = Buffer.from(b64, 'base64');
  // slice() copia a un ArrayBuffer propio: garantiza alineación a 4 bytes.
  return new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

/** Normaliza a norma 1. Con vectores unitarios, el coseno es el producto escalar. */
function unit(arr) {
  const f32 = arr instanceof Float32Array ? Float32Array.from(arr) : Float32Array.from(arr);
  let n = 0;
  for (let i = 0; i < f32.length; i++) n += f32[i] * f32[i];
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < f32.length; i++) f32[i] /= n;
  return f32;
}

/** Adjunta el Float32Array descodificado sin que JSON.stringify lo serialice. */
function attachVec(item, f32) {
  Object.defineProperty(item, '_v', { value: f32, enumerable: false, writable: true, configurable: true });
}

function _diskMtime() {
  try { return fs.statSync(INDEX_FILE).mtimeMs; } catch { return 0; }
}

function _diskBinMtime() {
  try { return fs.statSync(BIN_FILE).mtimeMs; } catch { return 0; }
}

/** Escribe vectors.bin + manifest de forma atómica (tmp + rename). */
function _writeFiles(manifest, vecBuf) {
  fs.mkdirSync(AG_BASE, { recursive: true });
  const binTmp = BIN_FILE + '.tmp';
  fs.writeFileSync(binTmp, vecBuf);
  fs.renameSync(binTmp, BIN_FILE);
  const idxTmp = INDEX_FILE + '.tmp';
  fs.writeFileSync(idxTmp, JSON.stringify(manifest));
  fs.renameSync(idxTmp, INDEX_FILE);
}

/**
 * Reconstruye vectors.bin desde los _v en memoria y devuelve el manifest listo
 * para serializar. Los offsets se recalculan aquí: los que trajera un item de
 * una carga anterior pueden estar obsoletos (p.ej. items re-aplicados de _dirty).
 */
function _serialize(c) {
  let off = 0;
  const chunks = [];
  const items = c.items.map(it => {
    const v = it._v || new Float32Array(c.dim || 0); // _v falta solo si el item está corrupto
    const ab = Buffer.from(v.buffer, v.byteOffset, v.byteLength);
    chunks.push(ab);
    const rec = { kiId: it.kiId, chunkIdx: it.chunkIdx, text: it.text, off, len: v.byteLength };
    off += v.byteLength;
    return rec;
  });
  return { manifest: { model: c.model, dim: c.dim, kiHashes: c.kiHashes, items }, vecBuf: Buffer.concat(chunks) };
}

/**
 * Convierte un manifest del formato antiguo (vec en base64 inline) al split.
 * Cuesta un JSON.parse de los 26 MB una única vez; después queda .legacy como backup.
 */
function _migrateLegacy(raw) {
  // Renombra el fichero ORIGINAL antes de escribir los nuevos: si lo hiciéramos
  // después, el rename se llevaría el manifest recién escrito y .legacy
  // contendría el manifest nuevo (sin campo vec) → la próxima carga no vería
  // formato legacy y el bin quedaría huérfano.
  try { fs.renameSync(INDEX_FILE, LEGACY_FILE); } catch { /* ya no está */ }
  let off = 0;
  const chunks = [];
  const items = [];
  for (const it of (raw.items || [])) {
    let f32 = null;
    if (typeof it.vec === 'string') f32 = decodeVec(it.vec);
    else if (Array.isArray(it.vec)) f32 = unit(it.vec);
    if (!f32) continue;
    chunks.push(Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength));
    items.push({ kiId: it.kiId, chunkIdx: it.chunkIdx, text: it.text, off, len: f32.byteLength });
    off += f32.byteLength;
  }
  const manifest = { model: raw.model, dim: raw.dim, kiHashes: raw.kiHashes || {}, items };
  _writeFiles(manifest, Buffer.concat(chunks));
  return { manifest, mtime: _diskMtime(), binMtime: _diskBinMtime() };
}

function load() {
  // Revalidación por mtime: varios procesos (app Electron, cada servidor MCP)
  // escriben este índice. Un proceso de vida larga que sirviera su snapshot en
  // memoria aplastaría, al guardar, todo lo indexado por los demás desde que
  // arrancó. Si el fichero cambió en disco, se relee antes de tocar nada.
  if (_cache && _diskMtime() === _mtime && _diskBinMtime() === _binMtime) return _cache;

  // Lo modificado y aún no guardado se re-aplica encima de lo releído: el
  // indexer solo guarda cada 20 KIs, así que descartar la caché sin más tiraría
  // embeddings recién calculados (caros) de hasta 19 KIs.
  const pendiente = _cache && _dirty.size
    ? [..._dirty].map(id => ({
        id,
        items: _cache.items.filter(it => it.kiId === id),
        hash: _cache.kiHashes[id],
      }))
    : [];

  let raw = null, mt = 0, bmt = 0;
  try {
    raw = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
    mt = _diskMtime();
  } catch { raw = { model: null, dim: 0, kiHashes: {}, items: [] }; mt = 0; }

  // Manifest viejo (vec inline) → migrar una vez al formato split.
  if (raw.items && raw.items.length && (typeof raw.items[0].vec !== 'undefined')) {
    ({ manifest: raw, mtime: mt, binMtime: bmt } = _migrateLegacy(raw));
  } else {
    bmt = _diskBinMtime();
  }

  // Lectura del binario: un readFileSync de ~14 MB y vistas Float32Array por item
  // (sin copia cuando el offset queda alineado a 4, que siempre lo está: len = dim*4).
  let bin = null;
  try { bin = fs.readFileSync(BIN_FILE); } catch { bin = null; }

  // Fail-safe: manifest con items pero bin ausente/vacío = estado inconsistente
  // (p.ej. crash entre las dos escrituras, o .legacy mal generado por la versión
  // previa de este código). Si el .legacy conserva campo vec, re-migramos de él.
  if ((!bin || bin.length === 0) && raw.items && raw.items.length) {
    try {
      const lg = JSON.parse(fs.readFileSync(LEGACY_FILE, 'utf8'));
      if (lg.items && lg.items.length && typeof lg.items[0].vec !== 'undefined') {
        ({ manifest: raw, mtime: mt, binMtime: bmt } = _migrateLegacy(lg));
        bin = fs.readFileSync(BIN_FILE);
      }
    } catch { /* no hay remedio: índice vacío efectivo */ }
  }
  if (!bin) bin = Buffer.alloc(0);

  _cache = raw;
  _mtime = mt;
  _binMtime = bmt;
  _cache.items = _cache.items || [];
  _cache.kiHashes = _cache.kiHashes || {};
  for (const it of _cache.items) {
    const off = it.off || 0, len = it.len || 0;
    if (bin.length >= off + len && len > 0 && off % 4 === 0) {
      attachVec(it, new Float32Array(bin.buffer, bin.byteOffset + off, len / 4));
    } else {
      attachVec(it, new Float32Array(0));
    }
  }

  for (const p of pendiente) {
    _cache.items = _cache.items.filter(it => it.kiId !== p.id);
    if (p.hash === undefined) { delete _cache.kiHashes[p.id]; continue; }  // era un borrado
    _cache.items.push(...p.items);
    _cache.kiHashes[p.id] = p.hash;
  }
  return _cache;
}

export function save() {
  if (!_cache) return;
  // Relee-y-fusiona si otro proceso escribió desde la última carga, para no
  // pisarle el trabajo (load() re-aplica encima lo que tengamos pendiente).
  load();
  const { manifest, vecBuf } = _serialize(_cache);
  _writeFiles(manifest, vecBuf);
  _mtime = _diskMtime();       // lo que acabamos de escribir ES la versión vigente
  _binMtime = _diskBinMtime();
  _dirty.clear();
}

/* PERF: save() serializa los 26 MB del índice entero. Durante un reindex se llama
 * cada 20 KIs y en cada indexOne — con debounce, N escrituras en <SAVE_DEBOUNCE_MS
 * colapsan a la última. Los MCP servers de vida corta hacen flush al salir (exitHook). */
let _saveTimer = null;
const SAVE_DEBOUNCE_MS = 3000;
export function saveDebounced() {
  if (_saveTimer) clearTimeout(_saveTimer);
  _saveTimer = setTimeout(() => { _saveTimer = null; try { save(); } catch (e) { console.error('[vector-store] save:', e.message); } }, SAVE_DEBOUNCE_MS);
}
process.on('exit', () => { if (_saveTimer) { clearTimeout(_saveTimer); try { save(); } catch { /* nada */ } } });

export function status() {
  const c = load();
  return { count: c.items.length, kis: Object.keys(c.kiHashes).length, dim: c.dim, model: c.model };
}

export function kiHash(kiId) { return load().kiHashes[kiId] || null; }
export function setModel(model, dim) { const c = load(); c.model = model; c.dim = dim; }
// reset descarta a propósito lo que hay en disco: se fija _mtime al actual para
// que load() no lo deshaga releyendo el fichero.
export function reset() {
  _cache = { model: null, dim: 0, kiHashes: {}, items: [] };
  _mtime = _diskMtime(); _binMtime = _diskBinMtime(); _dirty.clear();
  try { fs.unlinkSync(BIN_FILE); } catch { /* no existía */ }
}

/** Reemplaza todos los vectores de un KI. vectors: [{chunkIdx, text, vec:number[]}] */
export function upsertKI(kiId, hash, vectors) {
  const c = load();
  _dirty.add(kiId);
  c.items = c.items.filter(it => it.kiId !== kiId);
  for (const v of vectors) {
    const f32 = unit(v.vec);
    const item = { kiId, chunkIdx: v.chunkIdx, text: v.text, vec: encodeVec(f32) };
    attachVec(item, f32);
    c.items.push(item);
  }
  c.kiHashes[kiId] = hash;
}

export function removeKI(kiId) {
  const c = load();
  _dirty.add(kiId);   // hash ausente = borrado pendiente (ver load())
  c.items = c.items.filter(it => it.kiId !== kiId);
  delete c.kiHashes[kiId];
}

/** Elimina del índice cualquier KI que ya no exista en `ids`. */
export function pruneExcept(ids) {
  const c = load();
  const set = new Set(ids);
  c.items = c.items.filter(it => set.has(it.kiId));
  for (const id of Object.keys(c.kiHashes)) if (!set.has(id)) delete c.kiHashes[id];
}

/**
 * Top-k por similitud coseno. Como los vectores guardados son unitarios y la
 * consulta se normaliza aquí, el coseno se reduce a un producto escalar: sin
 * raíces cuadradas por elemento y sin recalcular normas en cada búsqueda.
 */
export function search(queryVec, k = 6) {
  const c = load();
  const q = unit(queryVec);
  const scored = [];
  for (const it of c.items) {
    const v = it._v;
    if (!v || v.length === 0) continue;   // item sin vector (corrupto o bin ausente)
    const n = Math.min(q.length, v.length);
    let dot = 0;
    for (let i = 0; i < n; i++) dot += q[i] * v[i];
    scored.push({ kiId: it.kiId, text: it.text, score: dot });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, k);
}

export { INDEX_FILE, BIN_FILE };
