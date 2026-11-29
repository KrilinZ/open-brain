/**
 * indexer.mjs — Construye/actualiza el índice vectorial sobre los KIs.
 * Incremental por hash del contenido: solo re-embebe los KIs que cambiaron.
 */
import crypto from 'crypto';
import * as kiStore from '../ki-store.mjs';
import * as store from './vector-store.mjs';
import * as embedder from './embedder.mjs';
import { chunkText, CHUNK_MAX_CHARS, CHUNK_OVERLAP } from './chunk.mjs';

// Tope por KI. Estaba en 12 (con fragmentos de 900 chars ≈ solo los primeros ~10.800
// caracteres de cada KI): sobre 437 KIs eso dejaba fuera de la búsqueda semántica el
// 48,5 % del corpus y truncaba 132 KIs, entre ellos todas las fichas de especialista.
// Ahora es un simple cortafuegos contra un KI patológico, no un límite operativo:
// con los vectores en Float32/base64 el índice completo ocupa menos que antes.
// 26-nov-2026: de 600 a 2000. Con 600 dos fichas se quedaban cortas (la mayor tiene 918
// fragmentos) y 263 KB de texto no entraban en la búsqueda semántica.
const MAX_CHUNKS_PER_KI = Number(process.env.OPENBRAIN_MAX_CHUNKS_PER_KI || 2000);

// Los parámetros de indexado forman parte del hash. Si no, cambiarlos no llega
// NUNCA a quien ya tiene índice: reindex() salta todo KI cuyo texto no cambió, y
// ningún llamador pasa force:true (la app llama reindex({})). Al incluirlos aquí,
// tocar el tope o el troceo invalida los hashes y el índice se reconstruye solo.
// v3: chunker fix (P1.7) — el tail de solapamiento ya no genera chunks > maxChars.
// v4: generación de embeddings e2 (fragmento entero) y tope de 2000.
export const PARAMS_SIG = `v4|max:${MAX_CHUNKS_PER_KI}|chunk:${CHUNK_MAX_CHARS}/${CHUNK_OVERLAP}|emb:${embedder.EMBED_GEN}`;

function hash(s) { return crypto.createHash('md5').update(PARAMS_SIG + '\n' + String(s || '')).digest('hex'); }

export async function reindex({ onProgress, force = false } = {}) {
  if (!(await embedder.isAvailable())) return { ok: false, error: 'EMBEDDER_UNAVAILABLE' };
  store.setModel(embedder.MODEL, embedder.DIM);

  const kis = kiStore.listKIs();
  let done = 0, embedded = 0, skipped = 0;

  for (const ki of kis) {
    const text = kiStore.getKIText(ki.id);
    const h = hash(text);
    if (!force && store.kiHash(ki.id) === h) {
      skipped++; done++;
      onProgress && onProgress({ done, total: kis.length, embedded, skipped, current: ki.id });
      continue;
    }
    const chunks = chunkText(text).slice(0, MAX_CHUNKS_PER_KI);
    if (chunks.length) {
      const vecs = await embedder.embedPassages(chunks);
      store.upsertKI(ki.id, h, chunks.map((t, chunkIdx) => ({ chunkIdx, text: t, vec: vecs[chunkIdx] })));
      embedded++;
    } else {
      store.upsertKI(ki.id, h, []);
    }
    done++;
    onProgress && onProgress({ done, total: kis.length, embedded, skipped, current: ki.id });
    if (done % 20 === 0) store.saveDebounced();
    // Entre ficha y ficha se atiende lo que haya en cola (búsquedas del daemon, la interfaz de la app).
    await new Promise((ok) => setImmediate(ok));
  }

  // Relee la lista JUSTO antes de podar: con la lista capturada al inicio del bucle,
  // cualquier KI creado e indexado mientras corría el reindexado (la app lo lanza al
  // arrancar y cada 5 min) se borraba del índice nada más nacer.
  store.pruneExcept(kiStore.listKIs().map(k => k.id));
  store.save();
  return { ok: true, ...store.status(), embedded, skipped };
}

export async function indexOne(kiId) {
  if (!(await embedder.isAvailable())) return { ok: false, error: 'EMBEDDER_UNAVAILABLE' };
  const text = kiStore.getKIText(kiId);
  if (!text) { store.removeKI(kiId); store.saveDebounced(); return { ok: true, removed: true }; }
  const chunks = chunkText(text, { maxChars: 900, overlap: 120 }).slice(0, MAX_CHUNKS_PER_KI);
  const vecs = await embedder.embedPassages(chunks);
  store.upsertKI(kiId, hash(text), chunks.map((t, i) => ({ chunkIdx: i, text: t, vec: vecs[i] })));
  store.saveDebounced();
  return { ok: true, ...store.status() };
}
