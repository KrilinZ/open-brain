// Tests del stemmer/matcher español del motor RAG.
// Fijan la REGRESIÓN DE PLURALES (fix P1.4): cortar siempre "-es" rompía 569 pares
// del corpus ("bases"→"bas" mientras "base" seguía "base") → singular y plural
// dejaban de casar. pluralVariants() genera ambas candidatas; basta compartir una.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pluralVariants, termMatches, termMatchesFast, foldAccents, STOPWORDS,
} from '../lib/rag/normalize.mjs';

test('pluralVariants: +s tras vocal, +es tras consonante; sin inventar plural', () => {
  assert.ok(pluralVariants('bases').has('base'), 'bases → base');
  assert.ok(pluralVariants('imagenes').has('imagen'), 'imagenes → imagen');
  assert.deepEqual([...pluralVariants('base')], ['base'], 'base no genera plural falso');
});

test('termMatches: singular ↔ plural vuelven a casar (la regresión de 569 pares)', () => {
  assert.equal(termMatches('bases', 'base'), true);
  assert.equal(termMatches('base', 'bases'), true);
  assert.equal(termMatches('imagenes', 'imagen'), true);
  assert.equal(termMatches('clientes', 'cliente'), true);
});

test('termMatches NO sobre-casa (el bug era colapsar "bases" a "bas")', () => {
  assert.equal(termMatches('bas', 'base'), false);
  assert.equal(termMatches('seo', 'aeo'), false);
});

test('termMatchesFast (hot loop BM25, cero alocaciones) da el MISMO resultado que termMatches', () => {
  const pares = [['bases', 'base'], ['base', 'bases'], ['imagenes', 'imagen'], ['bas', 'base'], ['seo', 'aeo'], ['kpi', 'kpi']];
  for (const [a, b] of pares) assert.equal(termMatchesFast(a, b), termMatches(a, b), `paridad ${a}~${b}`);
});

test('foldAccents y STOPWORDS', () => {
  assert.equal(foldAccents('báses'), 'bases');
  assert.ok(STOPWORDS.has('de'), '"de" es palabra vacía');
});
