/**
 * chunk.mjs — Troceo de texto en fragmentos con solapamiento, respetando párrafos.
 * Compartido por el retriever (RAG) y la ingesta (Fase 4). Sin dependencias.
 */
/**
 * Parámetros CANÓNICOS de troceo. Deben ser los mismos en el indexador (vectorial)
 * y en el retriever (léxico): la fusión RRF deduplica por kiId + inicio del texto,
 * y si cada lado trocea distinto (antes: 900/120 frente a 1000/150) las firmas no
 * coinciden nunca, así que el "motor híbrido" no fusionaba — solo concatenaba dos
 * listas y desperdiciaba el refuerzo mutuo entre ambas señales.
 */
export const CHUNK_MAX_CHARS = 900;
export const CHUNK_OVERLAP = 120;

export function chunkText(text, { maxChars = CHUNK_MAX_CHARS, overlap = CHUNK_OVERLAP } = {}) {
  const clean = String(text || '').replace(/\r/g, '').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const paras = clean.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
  const chunks = [];
  let buf = '';
  const flush = () => { if (buf.trim()) chunks.push(buf.trim()); };

  for (let para of paras) {
    // Párrafo enorme → cortes duros con solapamiento
    while (para.length > maxChars) {
      if (buf) { flush(); buf = ''; }
      chunks.push(para.slice(0, maxChars));
      para = para.slice(maxChars - overlap);
    }
    if (buf && buf.length + para.length + 2 > maxChars) {
      flush();
      const tail = buf.slice(Math.max(0, buf.length - overlap));
      // (fix) El tail era ya parte del chunk recién emitido (es solapamiento, ok), pero
      // concatenarlo SIEMPRE al siguiente párrafo producía chunks > maxChars (236 de
      // 9.079 en producción, hasta ~1.020 chars): si no cabe, el tail se emite solo.
      if (tail.length + para.length + 2 > maxChars) { if (tail.trim()) chunks.push(tail.trim()); buf = para; }
      else buf = tail + '\n\n' + para;
    } else {
      buf = buf ? buf + '\n\n' + para : para;
    }
  }
  flush();
  return chunks;
}
