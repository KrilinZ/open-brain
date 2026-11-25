/**
 * ki-store.mjs — Lector/escritor canónico de Knowledge Items.
 * Fuente de verdad: ~/.openbrain/knowledge/  (override con OPENBRAIN_KI_DIR).
 * Sin dependencias de Electron: usable desde main y desde tests headless.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import { normalizeText, contentTerms, termRegex, pluralVariants, tokenize, tokenizeNormalized } from './rag/normalize.mjs';

const KNOWLEDGE_DIR = process.env.OPENBRAIN_KI_DIR
  || path.join(os.homedir(), '.openbrain', 'knowledge');

const MAIN_ARTIFACTS = ['context.md', 'content.md'];

function safeReadJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { return null; } }
function safeReadText(p) { try { return fs.readFileSync(p, 'utf-8'); } catch { return null; } }

// PERF (P1.5): listKIs leía+parseaba TODOS los metadata.json en cada llamada (~3 ms
// con 659 KIs) y se invoca ~7× por query (searchLexical, inv-index, retriever…) →
// ~22 ms/query de I/O redundante. Caché con firma BARATA (nombres del dir + mtime,
// sin leer JSONs): revalidar cuesta ~0,3 ms y un hit devuelve la lista al instante.
// La firma no detecta ediciones in-place de un metadata.json (el mtime del dir no
// cambia), pero toda escritura vía ki-store (createKI/updateKI) invalida explícito.
let _listCache = null;
let _listSig = null;
function _invalidateList() { _listCache = null; _listSig = null; }

/** Invalidación para mutaciones hechas FUERA de ki-store (el MCP server escribe
 *  artifacts/metadata directamente): suelta la caché de listKIs y fuerza el rebuild
 *  del índice invertido en la próxima searchLexical. Barato si no hay nada sucio. */
export function invalidateExternalWrite() {
  _invalidateIndex();
}
export function listKIs() {
  let names = [];
  let dirMtime = 0;
  let dirOk = false;
  try {
    names = fs.readdirSync(KNOWLEDGE_DIR);
    dirOk = true;
  } catch { /* dir ausente → lista vacía */ }
  if (dirOk) { try { dirMtime = fs.statSync(KNOWLEDGE_DIR).mtimeMs; } catch { /* ignora */ } }
  const sig = names.length + ':' + dirMtime;
  if (_listCache && _listSig === sig) return _listCache;
  const items = [];
  for (const name of names) {
    if (name === 'knowledge.lock') continue;
    const meta = safeReadJson(path.join(KNOWLEDGE_DIR, name, 'metadata.json'));
    if (!meta) continue;
    items.push({
      id: name,
      title: meta.title || name,
      summary: meta.summary || '',
      updatedAt: meta.updatedAt || meta.createdAt || null,
    });
  }
  _listCache = items;
  _listSig = sig;
  return items;
}

// Cache de texto de artefactos por id. Invalida por el mtime MÁXIMO de los FICHEROS
// (no del directorio): sobrescribir un artefacto existente no cambia el mtime del dir,
// así que cachear por el dir servía texto viejo en procesos de larga vida.
const _textCache = new Map();
// Tope de KIs cacheados. El caché guarda texto crudo y normalizado de cada KI, así que
// sin límite se acumula el corpus entero (≈30 MB de heap con ~440 KIs) en el proceso
// main de Electron. Con desalojo del más antiguo basta: las consultas tienen localidad.
const MAX_CACHED_KIS = Number(process.env.OPENBRAIN_TEXT_CACHE_KIS || 150);

function _cacheEntry(id) {
  const dir = path.join(KNOWLEDGE_DIR, id, 'artifacts');
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isFile()); }
  catch { return null; }
  // Firma = nº de ficheros + mtime máximo. Antes se acumulaban en una sola variable,
  // pero cualquier mtime (~1,78e12) supera al nº de ficheros, así que el recuento no
  // pintaba nada: sustituir un artefacto por otro más antiguo pasaba desapercibido.
  let maxMtime = 0;
  for (const af of entries) {
    try { const m = fs.statSync(path.join(dir, af.name)).mtimeMs; if (m > maxMtime) maxMtime = m; } catch { /* ignora */ }
  }
  const sig = `${entries.length}:${maxMtime}`;
  const cached = _textCache.get(id);
  if (cached && cached.sig === sig) {
    _textCache.delete(id); _textCache.set(id, cached); // renueva su posición (LRU)
    return cached;
  }
  let text = '';
  for (const af of entries) text += (safeReadText(path.join(dir, af.name)) || '') + '\n';
  const entry = { sig, text, norm: null };
  _textCache.set(id, entry);
  if (_textCache.size > MAX_CACHED_KIS) {
    _textCache.delete(_textCache.keys().next().value); // el menos usado recientemente
  }
  return entry;
}

export function getKIText(id) {
  const e = _cacheEntry(id);
  return e ? e.text : '';
}

/** Texto normalizado (acentos plegados) y cacheado: normalizar el corpus entero
 *  en cada consulta era caro y se repetía tal cual en cada búsqueda. */
export function getKINormText(id) {
  const e = _cacheEntry(id);
  if (!e) return '';
  if (e.norm === null) e.norm = normalizeText(e.content ?? e.text);
  return e.norm;
}

/* ── Índice invertido para searchLexical (antes: regex-scan de ~30 MB por query) ──
 * clave → Set<kiId>. Se construye la 1ª vez y se revalida por (nº KIs + mtime dir).
 * searchLexical pasa de O(corpus×terms) a O(terms×postings).
 *
 * CONTRATO (lo fija test/search-lexical.test.mjs): una ficha está en los postings de un
 * término ⟺ termRegex(término) casa en su título, su resumen o su cuerpo. Con eso
 * searchLexical puede preguntar al índice en vez de pasar la regex por el cuerpo.
 *  - Entran los tokens de los TRES campos. Si solo entrara el cuerpo, una ficha con el
 *    término en el título pero no en el cuerpo se quedaría sin puntuar.
 *  - Cada token T se guarda bajo T, T sin la «s» final y T sin el «es» final, sin
 *    mínimos de longitud: termRegex acepta raíz, raíz+s y raíz+es para cualquier raíz,
 *    también las de un carácter («5» casa con «5s»), y aquí hay que decir lo mismo.
 *  - Al consultar se une lo que haya bajo CADA variante del término (pluralVariants).
 */
let _invIndex = null; // Map<clave, Set<kiId>>
let _invSig = '';
function _buildInvIndex() {
  let dirMtime = 0;
  try { dirMtime = fs.statSync(KNOWLEDGE_DIR).mtimeMs; } catch { /* ignora */ }
  const all = listKIs();
  const sig = all.length + ':' + dirMtime;
  if (_invIndex && _invSig === sig) return _invIndex;
  const t0 = Date.now();
  const idx = new Map();
  const add = (key, id) => {
    let set = idx.get(key);
    if (!set) idx.set(key, set = new Set());
    set.add(id);
  };
  for (const ki of all) {
    // Tokens distintos de la ficha: un cuerpo repite cada palabra muchas veces y solo
    // hace falta apuntarla una.
    const toks = new Set(tokenize(ki.title));
    for (const tok of tokenize(ki.summary)) toks.add(tok);
    // El cuerpo ya viene normalizado: se trocea tal cual, que es justo el texto sobre
    // el que searchLexicalScan pasa la regex.
    for (const tok of tokenizeNormalized(getKINormText(ki.id))) toks.add(tok);
    for (const tok of toks) {
      add(tok, ki.id);
      if (tok.length > 1 && tok.endsWith('s')) {
        add(tok.slice(0, -1), ki.id);                                       // bases→base, kpis→kpi
        if (tok.length > 2 && tok.endsWith('es')) add(tok.slice(0, -2), ki.id); // imagenes→imagen
      }
    }
  }
  _invIndex = idx;
  _invSig = sig;
  if (process.env.OPENBRAIN_DEBUG) console.log(`[ki-store] inverted index: ${idx.size} tokens en ${Date.now()-t0}ms`);
  return idx;
}

/** Postings de un término: un Set por cada variante suya que esté en el índice.
 *  La ficha contiene el término ⟺ está en ALGUNO. Antes se cogía una sola variante
 *  (la de menos fichas) y «kpis» dejaba fuera a las fichas que solo dicen «kpi». */
function _postingsDe(idx, term) {
  const sets = [];
  for (const v of pluralVariants(term)) {
    const s = idx.get(v);
    if (s) sets.push(s);
  }
  return sets;
}

function _enPostings(sets, id) {
  for (let k = 0; k < sets.length; k++) if (sets[k].has(id)) return true;
  return false;
}

/** Candidatas: las fichas que contienen ALGÚN término en título, resumen o cuerpo.
 *  Un término que no está en el corpus no aporta ninguna. */
function _unionDe(postings) {
  const union = new Set();
  for (const sets of postings) for (const s of sets) for (const id of s) union.add(id);
  return union;
}

/** Fuerza reconstrucción del índice invertido en la próxima búsqueda. */
function _invalidateIndex() {
  _invIndex = null;
  _invSig = '';
  _invalidateList(); // (P1.5) un write puede editar metadata.json sin cambiar el mtime del dir
  // El índice se rehace con el texto de este caché, firmado por mtime: dos escrituras en
  // el mismo tic del reloj del sistema de ficheros lo dejarían con el texto anterior.
  _textCache.clear();
}

/** Prewarm del almacén (P0.3): lista + texto normalizado + índice invertido.
 *  ~230 ms en frío con 659 KIs; los movemos al arranque del MCP server para que
 *  la 1.ª query no pague. Fire-and-forget, idempotente (concurrent-safe). */
let _prewarming = null;
export function prewarm() {
  if (_prewarming) return _prewarming;
  _prewarming = (async () => {
    const t0 = Date.now();
    const all = listKIs();
    for (let i = 0; i < all.length; i++) {
      getKINormText(all[i].id);          // llena _cacheEntry + norm
      if ((i + 1) % 25 === 0) await new Promise(r => setImmediate(r));
    }
    _buildInvIndex();                     // tokenize de ~30 MB, el paso más caro
    const ms = Date.now() - t0;
    try { fs.appendFileSync(new URL('./prewarm.log', import.meta.url), `${new Date().toISOString()} ki-store prewarm: ${all.length} KIs en ${ms}ms\n`); } catch { /* noop */ }
    return ms;
  })().finally(() => { _prewarming = null; });
  return _prewarming;
}

/** Índice invertido garantizado (o null si la construcción falla). Wrapper para
 *  hot paths (searchLexical) que consultan qué fichas contienen cada término. */
function _invIndexSafe() {
  try { return _buildInvIndex(); } catch { return null; }
}

export function getKI(id) {
  const meta = safeReadJson(path.join(KNOWLEDGE_DIR, id, 'metadata.json'));
  if (!meta) return null;
  return {
    id,
    title: meta.title || id,
    summary: meta.summary || '',
    references: meta.references || [],
    updatedAt: meta.updatedAt || null,
    content: getKIText(id).trim(),
  };
}

// La cobertura multiplica, pero NO ordena por sí sola: ordenar primero por nº de
// términos casados anulaba el peso por campo, y un KI que casaba un término más
// de refilón en el cuerpo adelantaba a otro que lo casaba en el título.
function _mejores(scored, limit) {
  scored.sort((a, b) => b.score - a.score || (a.ki.id < b.ki.id ? -1 : 1));
  return scored.slice(0, limit).map(s => ({ ...s.ki, score: s.score, matched: s.matched }));
}

// Búsqueda léxica a nivel KI (título > resumen > contenido).
// Puntúa por COBERTURA de términos en vez de exigirlos todos: antes, con consultas
// en lenguaje natural, una sola palabra ausente descartaba el KI entero. Además
// ignora palabras vacías y exige comienzo de palabra, para que "de" no case dentro
// de "desde" ni sume puntos en todos los KIs del corpus.
export function searchLexical(query, limit = 30) {
  const terms = contentTerms(query);
  if (!terms.length) return [];
  const inv = _invIndexSafe();
  if (!inv) return searchLexicalScan(query, limit);
  // PERF (P1.4): el test de contenido no pasa la regex por el cuerpo de cada ficha
  // (44 ms/query); pregunta al índice invertido.
  // FIX (22-nov-2026): la pregunta es si ESTA ficha está en los postings del término.
  // Antes se miraba si el término existía en algún sitio del índice, así que toda ficha
  // candidata sumaba todos los términos de la consulta que existieran en el corpus (el
  // 98 % de las preseleccionadas declaraba más términos de los que contenía) y, con un
  // término ausente del corpus, se puntuaba el almacén entero con ese +1 de regalo.
  const postings = terms.map(t => _postingsDe(inv, t));
  const cands = _unionDe(postings);
  if (!cands.size) return [];
  // Misma regla que termMatches (raíz + plural opcional, en comienzo de palabra). Si
  // las dos divergen, esta preselección descarta KIs que el scoring sí aceptaría.
  const res = terms.map(termRegex);
  const scored = [];
  for (const ki of listKIs()) {
    if (!cands.has(ki.id)) continue;
    let titleL = null, summaryL = null;
    let score = 0, matched = 0;
    for (let i = 0; i < terms.length; i++) {
      // Fuera de los postings: el término no está en ningún campo de la ficha.
      if (!_enPostings(postings[i], ki.id)) continue;
      if (titleL === null) {
        titleL = normalizeText(ki.title);
        summaryL = normalizeText(ki.summary || '');
      }
      // Dentro: las regex del título y del resumen solo deciden el campo. Si no casa
      // ninguna de las dos, el término está en el cuerpo (contrato del índice).
      if (res[i].test(titleL)) score += 3;
      else if (res[i].test(summaryL)) score += 2;
      else score += 1;
      matched++;
    }
    if (!matched) continue;
    scored.push({ ki, score: score * (matched / terms.length), matched });
  }
  return _mejores(scored, limit);
}

/**
 * Lo mismo que searchLexical sin índice invertido: pasa termRegex por el título, el
 * resumen y el cuerpo de TODAS las fichas. Es la definición de referencia (cuesta leer
 * el almacén entero en cada consulta) y tiene dos usos: es a lo que cae searchLexical si
 * el índice no se puede construir, y es contra lo que se comprueba el índice. Las dos
 * tienen que devolver exactamente lo mismo.
 */
export function searchLexicalScan(query, limit = 30) {
  const terms = contentTerms(query);
  if (!terms.length) return [];
  const res = terms.map(termRegex);
  const scored = [];
  for (const ki of listKIs()) {
    const titleL = normalizeText(ki.title);
    const summaryL = normalizeText(ki.summary || '');
    let score = 0, matched = 0, contentL = null;
    for (const re of res) {
      if (re.test(titleL)) { score += 3; matched++; continue; }
      if (re.test(summaryL)) { score += 2; matched++; continue; }
      if (contentL === null) contentL = getKINormText(ki.id);
      if (re.test(contentL)) { score += 1; matched++; }
    }
    if (!matched) continue;
    scored.push({ ki, score: score * (matched / terms.length), matched });
  }
  return _mejores(scored, limit);
}

function slugify(title) {
  return String(title).toLowerCase()
    .replace(/[^a-z0-9áéíóúñü]+/g, '-')
    .replace(/-+/g, '-').replace(/^-|-$/g, '')
    .substring(0, 50) || 'ki';
}

export function createKI({ title, summary = '', content = '', source = null, references = [] }) {
  if (!title || !content) throw new Error('title y content son obligatorios');
  const id = `${slugify(title)}-${Date.now()}`;
  const kiDir = path.join(KNOWLEDGE_DIR, id);
  const artDir = path.join(kiDir, 'artifacts');
  fs.mkdirSync(artDir, { recursive: true });
  const now = new Date().toISOString();
  const refs = source ? [...references, source] : references;
  fs.writeFileSync(path.join(kiDir, 'metadata.json'),
    JSON.stringify({ title, summary, createdAt: now, updatedAt: now, references: refs, source: source || undefined, id }, null, 2));
  fs.writeFileSync(path.join(artDir, 'context.md'), content, 'utf-8');
  _invalidateIndex();
  return { id, action: 'created' };
}

export function updateKI(id, { summary, content } = {}) {
  const kiDir = path.join(KNOWLEDGE_DIR, id);
  if (!fs.existsSync(kiDir)) throw new Error(`KI no encontrado: ${id}`);
  const metaPath = path.join(kiDir, 'metadata.json');
  const meta = safeReadJson(metaPath) || {};
  meta.updatedAt = new Date().toISOString();
  if (typeof summary === 'string') meta.summary = summary;
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
  if (typeof content === 'string' && content) {
    const artDir = path.join(kiDir, 'artifacts');
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(artDir, 'context.md'), content, 'utf-8');
  }
  _invalidateIndex();
  return { id, action: 'updated' };
}

export { KNOWLEDGE_DIR, MAIN_ARTIFACTS };
