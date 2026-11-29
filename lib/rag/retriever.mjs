/**
 * retriever.mjs — Recuperación a nivel de FRAGMENTO sobre los KIs.
 * Motor léxico (siempre disponible). Cuando el vector-index esté listo (Fase 5),
 * el orquestador fusionará ambos con RRF; aquí exponemos la vía léxica.
 */
import * as kiStore from '../ki-store.mjs';
import * as fs from 'fs';
import { chunkText } from './chunk.mjs';
import { contentTerms, tokenize } from './normalize.mjs';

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
    // PERF (P1.6): Map token→tf precomputado UNA vez por fragmento (query-agnóstico).
    // El scoring pasa de O(tokens×terms) con matching por string a O(terms×9) lookups.
    const tfMap = new Map();
    for (const tok of tokens) tfMap.set(tok, (tfMap.get(tok) || 0) + 1);
    return { text: ch, tokens, len: tokens.length, tfMap };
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

/**
 * PERF (P1.6): formas de token que acepta termMatchesFast(token, term).
 * termMatches casa ⟺ variants(token) ∩ {term, term-1, term-2} ≠ ∅ (ambos lados con
 * la misma regla -1/-2) ⟺ token ∈ {m, m+'s', m+'es' : m ∈ M}, |M| ≤ 3.
 * ≤ 9 strings por término, calculados UNA vez por query: el bucle de scoring pasa de
 * re-escanear todos los tokens del fragmento por término a ≤ 9 Map.get.
 */
function acceptableForms(term) {
  const M = [term];
  if (term.length > 2 && term.endsWith('s')) {
    M.push(term.slice(0, -1));                                        // types→type
    if (term.length > 3 && term.endsWith('es')) M.push(term.slice(0, -2)); // types→typ
  }
  const out = new Set(M);
  for (let i = 0; i < M.length; i++) {
    out.add(M[i] + 's');   // token cuyo singular -1 es m
    out.add(M[i] + 'es');  // token cuyo singular -2 es m
  }
  return out;
}

/** tf de cada término de la query en un fragmento, vía tfMap precomputado. */
function termFreqsFast(tfMap, formsArr) {
  const tf = new Array(formsArr.length).fill(0);
  for (let i = 0; i < formsArr.length; i++) {
    let n = 0;
    for (const f of formsArr[i]) { const v = tfMap.get(f); if (v) n += v; }
    tf[i] = n;
  }
  return tf;
}

// PERF (P0.3): el primer search de cada proceso MCP paga trocear+tokenizar los KIs
// que toca (chunkText+tokenize ≈ 1-2 ms/KI grande). prewarmChunks() recorre el
// almacén en background (yield al event loop cada 25 KIs) llenando _chunkCache y
// _titleTokensCache con el MISMO camino que una query (getChunkTokens/_titleTok),
// así la paridad es estructural. LRU-lite ya limita memoria (clear a 2000/4000).
let _prewarming = null;
export function prewarmChunks() {
  if (_prewarming) return _prewarming;
  _prewarming = (async () => {
    const t0 = Date.now();
    const all = kiStore.listKIs();
    let n = 0;
    for (const ki of all) {
      const text = kiStore.getKIText(ki.id);
      if (!text) continue;
      const chunks = getChunkTokens(ki, text);          // llena _chunkCache
      if (chunks.length) void chunks;                    // y _titleTokensCache vía _titleTok:
      const sig = (ki.updatedAt || '') + '|' + (ki.title || '').length;
      _titleTokensCache.set(ki.id, { sig, map: (() => {
        const m = new Map();
        for (const tok of tokenize(ki.title || '')) m.set(tok, (m.get(tok) || 0) + 1);
        return m;
      })() });
      if (++n % 25 === 0) await new Promise(r => setImmediate(r)); // no bloquear stdio
    }
    logPrewarm(`prewarm: ${n} KIs en ${Date.now() - t0}ms`);
    return n;
  })().finally(() => { _prewarming = null; });
  return _prewarming;
}
const logPrewarm = (msg) => {
  try { fs.appendFileSync(new URL('./prewarm.log', import.meta.url), `${new Date().toISOString()} ${msg}\n`); } catch { /* noop */ }
};

/**
 * Devuelve los mejores fragmentos para la query, puntuados con BM25.
 * @returns [{ kiId, title, text, score }]
 */
export function retrieve(query, { topChunks = 6, maxPerKI = 2, candidateKIs = 30 } = {}) {
  const ts = contentTerms(query);
  if (!ts.length) return [];

  const shortlist = kiStore.searchLexical(query, candidateKIs);

  // PERF (P1.6): formas de matching por término de query, calculadas una sola vez.
  const formsArr = ts.map(acceptableForms);

  const _titleTok = (ki) => {
    const sig = (ki.updatedAt || '') + '|' + (ki.title || '').length;
    const hit = _titleTokensCache.get(ki.id);
    if (hit && hit.sig === sig) return hit.map;
    const tokens = tokenize(ki.title || '');
    const map = new Map();
    for (const tok of tokens) map.set(tok, (map.get(tok) || 0) + 1);
    if (_titleTokensCache.size > 4000) _titleTokensCache.clear();
    _titleTokensCache.set(ki.id, { sig, map });
    return map;
  };

  // 1.ª pasada: trocea, tokeniza y cuenta en cuántos fragmentos aparece cada término (df).
  // df y N se miden sobre TODOS los fragmentos examinados, no solo sobre los que casan:
  // si solo se cuentan los que casan, todo término aparece en casi todos ellos, su IDF
  // se aplasta a ~0 y se pierde la distinción entre un término común y uno raro.
  const cands = [];
  const df = new Array(ts.length).fill(0);
  let N = 0, sumLen = 0;
  for (const ki of shortlist) {
    const titleMap = _titleTok(ki);
    // Señal de título por KI (no por fragmento): el título es común a todos sus chunks.
    const titleHit = formsArr.map(forms => {
      for (const f of forms) if (titleMap.get(f)) return true;
      return false;
    });
    for (const ch of getChunkTokens(ki, kiStore.getKIText(ki.id))) {
      const { tfMap, len, text: chText } = ch;
      if (!len) continue;
      N++; sumLen += len;
      const tf = termFreqsFast(tfMap, formsArr);
      for (let i = 0; i < ts.length; i++) if (tf[i] > 0) df[i]++;
      if (tf.some(n => n > 0)) {
        cands.push({ kiId: ki.id, title: ki.title, text: chText, tf, len, titleHit });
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
      if (c.titleHit[i]) score += 0.5 * idf[i];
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
