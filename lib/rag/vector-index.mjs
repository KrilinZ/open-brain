/**
 * vector-index.mjs — Fachada del índice vectorial local (Fase 5).
 * Delega en vector-store (cosine puro JS) + embedder (@huggingface/transformers WASM).
 * status().ready === true cuando hay vectores indexados; si no, el orquestador usa léxico.
 */
import * as store from './vector-store.mjs';
import * as embedder from './embedder.mjs';
import { askDaemon } from './client.mjs';

export function status() {
  const s = store.status();
  return { ready: s.count > 0, backend: 'local-transformers', count: s.count, kis: s.kis, model: s.model, dim: s.dim };
}

// ── LRU cache de embeddings de query (P0.2) ─────────────────────────────
// Evita re-embeddear la misma query (WASM ~30-80ms → ~0ms en hit).
// Clave normalizada: trim + lowercase + truncado a 256 chars.
const QCACHE_MAX = 128;
const qCache = new Map(); // key -> Float32Array (vecino de store.search, zero-copia)

function qKey(q) {
  return String(q ?? '').trim().toLowerCase().slice(0, 256);
}

async function embedQueryCached(query) {
  const key = qKey(query);
  if (!key) return null;
  let v = qCache.get(key);
  if (v) { // touch: refresca posición LRU
    qCache.delete(key); qCache.set(key, v);
    return v;
  }
  const arr = await embedder.embedQuery(query);
  v = Float32Array.from(arr);
  qCache.set(key, v);
  if (qCache.size > QCACHE_MAX) {
    const oldest = qCache.keys().next().value;
    qCache.delete(oldest);
  }
  return v;
}

export function clearQueryCache() { qCache.clear(); }

export async function search({ query, k = 8 } = {}) {
  // Fast-path daemon (P0.3): si está vivo, modelo+índice ya están calientes y
  // saltamos el cold-start WASM del proceso llamador (1-3 s → ~5-80 ms).
  if (store.status().count === 0) return [];
  try {
    const r = await askDaemon('search', { query, k });  // spawn on-demand si está caído
    if (r) return r.result || [];
  } catch { /* daemon caído a mitad → path local */ }
  if (!(await embedder.isAvailable())) return [];
  try {
    const qv = await embedQueryCached(query);
    if (!qv) return [];
    return store.search(qv, k); // [{ kiId, text, score }]
  } catch { return []; }
}

export async function upsertKI(id) {
  // Escritor único: si hay daemon, él indexa y guarda — evita carreras de N
  // procesos escribiendo el índice. Sin daemon → fallback local intacto.
  const r = await askDaemon('upsert', { id });
  if (r) return r.result;
  const { indexOne } = await import('./indexer.mjs');
  return indexOne(id);
}

export async function removeKI(id) {
  const r = await askDaemon('remove', { id });
  if (r) return r.result;
  store.removeKI(id);
  store.save();
  return true;
}

export { chunkText } from './chunk.mjs';
