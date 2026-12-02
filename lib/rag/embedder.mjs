/**
 * embedder.mjs — Embeddings LOCALES vía @huggingface/transformers v4 (onnxruntime nativo en Node).
 * 29-nov-2026: sustituye a @xenova/transformers 2.17 (WASM). Mismo modelo y mismos pesos q8:
 * medido con 64 fragmentos reales, el coseno entre los vectores de una y otra es 0,996 de media
 * (mínimo 0,991), así que el índice existente sigue valiendo, y embeber cuesta la mitad
 * (36 ms por fragmento frente a 69).
 *
 * Modelo multilingüe (funciona en español): Xenova/multilingual-e5-small (384 dims).
 * Carga PEREZOSA con import dinámico: si la dependencia no está instalada,
 * isAvailable() === false y todo el sistema cae al léxico sin romperse.
 * El modelo se cachea en ~/.openbrain/models (descarga única en el primer indexado).
 */
import path from 'path';
import os from 'os';
import { normalizeText } from './normalize.mjs';

export const MODEL = 'Xenova/multilingual-e5-small';
export const DIM = 384;
// PERF: pesos q8 — inferencia 2-4x más rápida en WASM, modelo 4x más pequeño,
// pérdida <1% en similitud coseno. Fallback a fp32 si el runtime no soporta dtype.
const QUANTIZED = true;
const CACHE_DIR = path.join(os.homedir(), '.openbrain', 'models');

let _pipe = null;
let _loading = null;
let _available = null;

export async function isAvailable() {
  if (_available !== null) return _available;
  try { await import('@huggingface/transformers'); _available = true; }
  catch { _available = false; }
  return _available;
}

async function getPipe(onProgress) {
  if (_pipe) return _pipe;
  if (_loading) return _loading;
  _loading = (async () => {
    const tf = await import('@huggingface/transformers');
    tf.env.allowLocalModels = false;
    tf.env.cacheDir = CACHE_DIR;
    // dtype q8 con fallback a fp32: algunos runtimes antiguos no aceptan `dtype`.
    const opts = QUANTIZED ? { dtype: 'q8' } : undefined;
    try {
      _pipe = await tf.pipeline('feature-extraction', MODEL,
        onProgress ? { ...opts, progress_callback: onProgress } : opts);
    } catch (e) {
      if (!QUANTIZED) throw e;
      _pipe = await tf.pipeline('feature-extraction', MODEL,
        onProgress ? { progress_callback: onProgress } : undefined);
    }
    return _pipe;
  })();
  return _loading;
}

/**
 * Generación de los embeddings: cambia cuando cambia QUÉ texto se embebe. Entra en la firma del
 * indexador y en el nombre de los ficheros del índice, así un índice de otra generación no se
 * mezcla ni se pisa.
 *   e1 — hasta el 26-nov-2026: solo los primeros 512 CARACTERES de cada fragmento (de hasta 900).
 *        El 81 % de los fragmentos lo superaba y un tercio del texto no llegaba al modelo.
 *   e2 — el fragmento entero. El límite real del modelo son 512 TOKENS y el tokenizador ya
 *        trunca ahí; medido sobre el almacén real: p50 234 tokens, máximo 391.
 */
export const EMBED_GEN = 'e2';
// Cortafuegos contra un texto patológico (una consulta de megas): muy por encima de un fragmento.
const MAX_CARACTERES = 4000;

// e5 recomienda prefijos "query:"/"passage:" para separar consulta y documento.
export function prep(text, kind) { return `${kind}: ${normalizeText(text).slice(0, MAX_CARACTERES)}`; }

export async function embedPassages(texts, onProgress) {
  const pipe = await getPipe(onProgress);
  const out = [];
  // PERF: batch nativo de Xenova — 1 llamada por chunk de 32 en vez de 1 por texto.
  // Reindex ~5-10x más rápido que el loop secuencial. Mismos valores que 1-a-1.
  const BATCH = 32;
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH).map(t => prep(t, 'passage'));
    const res = await pipe(batch, { pooling: 'mean', normalize: true });
    // Xenova devuelve UN tensor 2D [n, dim] con data aplanado (no array de tensores).
    if (res.dims && res.dims.length === 2) {
      const [n, d] = res.dims;
      for (let j = 0; j < n; j++) out.push(Array.from(res.data.slice(j * d, (j + 1) * d)));
    } else if (Array.isArray(res)) {
      for (let j = 0; j < res.length; j++) out.push(Array.from(res[j].data));
    } else {
      out.push(Array.from(res.data));
    }
    // Cede el turno al bucle de eventos entre lotes. La inferencia WASM corre en este hilo y las
    // promesas se encadenan sin soltarlo: durante un repaso largo el daemon no atendía el socket
    // (26-nov-2026: un cliente se cansó de esperar, lo dio por muerto y le quitó el socket).
    if (i + BATCH < texts.length) await new Promise((ok) => setImmediate(ok));
  }
  return out;
}

export async function embedQuery(text, onProgress) {
  const pipe = await getPipe(onProgress);
  const res = await pipe(prep(text, 'query'), { pooling: 'mean', normalize: true });
  return Array.from(res.data);
}

export { CACHE_DIR };
