// Tests del troceado. Fijan el fix del DESBORDE POR SOLAPE DE COLA (commit 03dc52a):
// el solapamiento de cola podía empujar un chunk por encima de maxChars (236 chunks
// >900 en producción). Invariante: NINGÚN chunk supera maxChars.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chunkText, CHUNK_MAX_CHARS, CHUNK_OVERLAP } from '../lib/rag/chunk.mjs';

test('ningún chunk supera maxChars, ni con solape', () => {
  const texto = 'Frase de prueba con varias palabras. '.repeat(400); // ~15k chars
  const chunks = chunkText(texto, { maxChars: 200, overlap: 40 });
  assert.ok(chunks.length > 1, 'trocea en varios');
  for (const c of chunks) assert.ok(c.length <= 200, `chunk de ${c.length} chars > 200`);
});

test('mismo invariante con los parámetros canónicos (900/120)', () => {
  const texto = 'palabra '.repeat(3000);
  for (const c of chunkText(texto)) assert.ok(c.length <= CHUNK_MAX_CHARS, `chunk ${c.length} > ${CHUNK_MAX_CHARS}`);
  assert.ok(CHUNK_OVERLAP < CHUNK_MAX_CHARS);
});

test('texto vacío → sin chunks', () => {
  assert.deepEqual(chunkText(''), []);
  assert.deepEqual(chunkText('   \n  '), []);
});
