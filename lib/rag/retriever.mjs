/**
 * retriever.mjs — Recuperación a nivel de FRAGMENTO sobre los KIs.
 * Motor léxico (siempre disponible). Cuando el vector-index esté listo (Fase 5),
 * el orquestador fusionará ambos con RRF; aquí exponemos la vía léxica.
 */
import * as kiStore from '../ki-store.mjs';
import { chunkText } from './chunk.mjs';
import { contentTerms, tokenize, termMatchesFast } from './normalize.mjs';

// PERF: trocear+tokenizar es coste O(corpus) repetido en CADA query. Caché por KI
// invalidada por updatedAt (cambia en create/update); hash del texto como cinturón.
const _chunkCache = new Map(); // kiId -> { sig, chunks:[{tokens,len,text}] }
// PERF (P1.4): tokenize(title) repetido por query×KI (30 KIs). El título casi nunca
// cambia (updatedAt lo invalida junto con los chunks). Map id->{sig,tokens}.
const _titleTokensCache = new Map(); // kiId -> { sig, tokens }
function getChunkTokens(ki, text) {
  const sig = (ki.updatedAt || '') + '|' + text.length;
  const hit = _chunkCache.get(ki.id);
  if (hit && hit.sig === sig) return hit.chunks;
  const chunks = chunkText(text).map(ch => {
    const tokens = tokenize(ch);
    return { text: ch, tokens, len: tokens.length };
  });
  // Cap de memoria: 955 KIs × ~15 chunks × tokens ≈ decenas de MB — limita a 2000 entradas LRU-lite
  if (_chunkCache.size > 2000) _chunkCache.clear();
  _chunkCache.set(ki.id, { sig, chunks });
  return chunks;
}

// Parámetros BM25 estándar: k1 satura la frecuencia (el 10.º "copy" de un fragmento
// aporta mucho menos que el 1.º) y b penaliza a los fragmentos largos, que antes
// ganaban solo por acumular partículas.
const K1 = 1.5;
const B = 0.75;

/** Frecuencia de cada término de la consulta dentro de un fragmento ya tokenizado. */
function termFreqs(tokens, ts) {
  const tf = new Array(ts.length).fill(0);
  for (const tok of tokens) {
    for (let i = 0; i < ts.length; i++) if (termMatchesFast(tok, ts[i])) tf[i]++;
  }
  return tf;
}

/**
 * Devuelve los mejores fragmentos para la query, puntuados con BM25.
 * @returns [{ kiId, title, text, score }]
 */
export function retrieve(query, { topChunks = 6, maxPerKI = 2, candidateKIs = 30 } = {}) {
  const ts = contentTerms(query);
  if (!ts.length) return [];

  const shortlist = kiStore.searchLexical(query, candidateKIs);

  const _titleTok = (ki) => {
    const sig = (ki.updatedAt || '') + '|' + (ki.title || '').length;
    const hit = _titleTokensCache.get(ki.id);
    if (hit && hit.sig === sig) return hit.tokens;
    const tokens = tokenize(ki.title || '');
    if (_titleTokensCache.size > 4000) _titleTokensCache.clear();
    _titleTokensCache.set(ki.id, { sig, tokens });
    return tokens;
  };

  // 1.ª pasada: trocea, tokeniza y cuenta en cuántos fragmentos aparece cada término (df).
  // df y N se miden sobre TODOS los fragmentos examinados, no solo sobre los que casan:
  // si solo se cuentan los que casan, todo término aparece en casi todos ellos, su IDF
  // se aplasta a ~0 y se pierde la distinción entre un término común y uno raro.
  const cands = [];
  const df = new Array(ts.length).fill(0);
  let N = 0, sumLen = 0;
  for (const ki of shortlist) {
    const titleTokens = _titleTok(ki);
    for (const ch of getChunkTokens(ki, kiStore.getKIText(ki.id))) {
      const { tokens, len, text: chText } = ch;
      if (!len) continue;
      N++; sumLen += len;
      const tf = termFreqs(tokens, ts);
      for (let i = 0; i < ts.length; i++) if (tf[i] > 0) df[i]++;
      if (tf.some(n => n > 0)) {
        cands.push({ kiId: ki.id, title: ki.title, text: chText, tf, len, titleTokens });
      }
    }
  }
  if (!cands.length || !N) return [];

  const avgLen = sumLen / N || 1;
  // IDF: un término que sale en casi todos los fragmentos no discrimina y pesa ~0.
  const idf = df.map(d => Math.log(1 + (N - d + 0.5) / (d + 0.5)));

  const scored = [];
  for (const c of cands) {
    let score = 0;
    for (let i = 0; i < ts.length; i++) {
      if (c.tf[i] > 0) {
        const norm = c.tf[i] + K1 * (1 - B + B * (c.len / avgLen));
        score += idf[i] * (c.tf[i] * (K1 + 1)) / norm;
      }
      // El título es señal fuerte: pondera con el mismo IDF del término.
      if (c.titleTokens.some(tok => termMatchesFast(tok, ts[i]))) score += 0.5 * idf[i];
    }
    if (score > 0) scored.push({ kiId: c.kiId, title: c.title, text: c.text, score });
  }

  scored.sort((a, b) => b.score - a.score);

  // Diversidad: máximo maxPerKI fragmentos por KI
  const perKI = {};
  const out = [];
  for (const c of scored) {
    perKI[c.kiId] = perKI[c.kiId] || 0;
    if (perKI[c.kiId] >= maxPerKI) continue;
    perKI[c.kiId]++;
    out.push(c);
    if (out.length >= topChunks) break;
  }
  return out;
}

/**
 * Construye el bloque de contexto respetando un presupuesto de caracteres.
 * @returns { contextText, included:[{kiId,title,chars}], citations:[kiId] }
 */
export function buildContext(chunks, { budgetChars = 12000 } = {}) {
  let used = 0;
  const included = [];
  const parts = [];
  for (const c of chunks) {
    const block = `### [[${c.kiId}]] ${c.title}\n${c.text}`;
    if (used + block.length > budgetChars && parts.length > 0) break;
    parts.push(block);
    used += block.length;
    included.push({ kiId: c.kiId, title: c.title, chars: c.text.length });
  }
  return {
    contextText: parts.join('\n\n'),
    included,
    citations: [...new Set(included.map(i => i.kiId))],
  };
}
