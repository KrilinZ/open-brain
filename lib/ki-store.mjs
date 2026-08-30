/**
 * ki-store.mjs — Lector/escritor canónico de Knowledge Items.
 * Fuente de verdad: ~/.openbrain/knowledge/  (override con OPENBRAIN_KI_DIR).
 * Sin dependencias de Electron: usable desde main y desde tests headless.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import { normalizeText, contentTerms, termRegex, pluralVariants, tokenize } from './rag/normalize.mjs';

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
  _invalidateList();
  _invIndex = null;
  _invSig = '';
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
 * token → Set<kiId>. Se construye la 1ª vez y se revalida por (nº KIs + mtime dir).
 * searchLexical pasa de O(corpus×terms) a O(terms×postings). */
let _invIndex = null; // Map<token, Set<kiId>>
let _invSig = '';
function _buildInvIndex() {
  let dirMtime = 0;
  try { dirMtime = fs.statSync(KNOWLEDGE_DIR).mtimeMs; } catch { /* ignora */ }
  const sig = listKIs().length + ':' + dirMtime;
  if (_invIndex && _invSig === sig) return _invIndex;
  const t0 = Date.now();
  const idx = new Map();
  for (const ki of listKIs()) {
    const text = getKINormText(ki.id);
    if (!text) continue;
    // Indexamos cada token Y su forma singular: termMatches exige compartir alguna
    // variante, y el token exacto siempre domina (los postings del singular son superset).
    for (const tok of tokenize(text)) {
      let set = idx.get(tok);
      if (!set) idx.set(tok, set = new Set());
      set.add(ki.id);
      if (tok.length > 3 && tok.endsWith('es')) {
        const sin = tok.slice(0, -2);
        let s2 = idx.get(sin);
        if (!s2) idx.set(sin, s2 = new Set());
        s2.add(ki.id);
        // FIX (P1.4): antes `else if` — un token en "-es" solo indexaba el singular
        // "-2" ("imagenes"→"imagen") y NO el "-1" ("imagene"), así que invCandidates
        // descartaba KIs que termMatches sí acepta (term="imagene" vs token="imagenes"
        // comparten solo la variante "imagene"). Indexar TODAS las variantes garantiza
        // que los postings son superset de lo que acepta el scoring.
        const s1 = tok.slice(0, -1);
        let s3 = idx.get(s1);
        if (!s3) idx.set(s1, s3 = new Set());
        s3.add(ki.id);
      } else if (tok.length > 2 && tok.endsWith('s')) {
        const sin = tok.slice(0, -1);
        let s2 = idx.get(sin);
        if (!s2) idx.set(sin, s2 = new Set());
        s2.add(ki.id);
      }
    }
  }
  _invIndex = idx;
  _invSig = sig;
  if (process.env.OPENBRAIN_DEBUG) console.log(`[ki-store] inverted index: ${idx.size} tokens en ${Date.now()-t0}ms`);
  return idx;
}

/** Set de kiIds para un término de query (mejor variante = postings más pequeños). */
function _invLookup(terms) {
  const idx = _buildInvIndex();
  return terms.map(t => {
    let best = null;
    for (const v of pluralVariants(t)) {
      const s = idx.get(v);
      if (s && (!best || s.size < best.size)) best = s;
    }
    return best || null;
  });
}

/** kiIds candidatos: unión de postings de los términos (nunca deja fuera un KI
 *  que el scoring de searchLexical aceptaría). Devuelve null si no hay índice. */
export function invCandidates(terms) {
  try {
    const sets = _invLookup(terms);
    if (sets.some(s => s === null)) return null; // término sin postings → fallback scan
    const union = new Set();
    for (const s of sets) for (const id of s) union.add(id);
    return union;
  } catch { return null; }
}

/** Fuerza reconstrucción del índice invertido en la próxima búsqueda. */
function _invalidateIndex() {
  _invIndex = null;
  _invSig = '';
  _invalidateList(); // (P1.5) un write puede editar metadata.json sin cambiar el mtime del dir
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
 *  hot paths (searchLexical) que consultan existencia de tokens por KI. */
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

// Búsqueda léxica a nivel KI (título > resumen > contenido).
// Puntúa por COBERTURA de términos en vez de exigirlos todos: antes, con consultas
// en lenguaje natural, una sola palabra ausente descartaba el KI entero. Además
// ignora palabras vacías y exige comienzo de palabra, para que "de" no case dentro
// de "desde" ni sume puntos en todos los KIs del corpus.
export function searchLexical(query, limit = 30) {
  const terms = contentTerms(query);
  if (!terms.length) return [];
  // Misma regla que termMatches (raíz + plural opcional, en comienzo de palabra). Si
  // las dos divergen, esta preselección descarta KIs que el scoring sí aceptaría.
  const res = terms.map(termRegex);
  const scored = [];
  // PERF (P1.4): para términos con postings, el test de contenido deja de ser un
  // `regex.test(normalizedText)` sobre TODO el cuerpo (44 ms/query) y pasa a un lookup
  // O(1) en el índice invertido: si el token "bases" existe en el KI, termRegex("base")
  // necesariamente casa ("bases" = "bas" + "es" opcional). Solo los términos sin
  // postings requieren regex sobre el cuerpo (superset del matching exacto).
  const cands = invCandidates(terms);
  const inv = _invIndexSafe();
  const needsBodyRegex = terms.map((_, i) => {
    if (!inv) return true;
    return ![...pluralVariants(terms[i])].some(v => inv.has(v));
  });
  const kis = cands ? listKIs().filter(ki => cands.has(ki.id)) : listKIs();
  for (const ki of kis) {
    const titleL = normalizeText(ki.title);
    const summaryL = normalizeText(ki.summary || '');
    let score = 0, matched = 0, contentL = null;
    for (let i = 0; i < terms.length; i++) {
      const re = res[i];
      if (re.test(titleL)) { score += 3; matched++; continue; }
      if (re.test(summaryL)) { score += 2; matched++; continue; }
      // PERF (P1.4): término con postings → el token existe en el KI ⟺ regex casa
      // (ver comentario arriba). Sin regex sobre el cuerpo (que era O(len) por KI).
      if (!needsBodyRegex[i]) { score += 1; matched++; }
      else {
        if (contentL === null) contentL = getKINormText(ki.id);
        if (re.test(contentL)) { score += 1; matched++; }
      }
    }
    if (!matched) continue;
    // La cobertura multiplica, pero NO ordena por sí sola: ordenar primero por nº de
    // términos casados anulaba el peso por campo, y un KI que casaba un término más
    // de refilón en el cuerpo adelantaba a otro que lo casaba en el título.
    scored.push({ ...ki, score: score * (matched / terms.length), matched });
  }
  scored.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  return scored.slice(0, limit);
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
