// enumerar_fichas: todas las fichas que mencionan un término, por hub (lib/rag/enumerar.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { enumerar, formatearEnumeracion, regexDeTermino } from '../lib/rag/enumerar.mjs';
import { normalizeText } from '../lib/rag/normalize.mjs';

const FICHAS = [
  { id: 'tienda-correo-con-cartero', titulo: '[tienda] Correo con Cartero', resumen: 'Envíos' },
  { id: 'tienda-pedidos', titulo: '[tienda] Pedidos', resumen: 'Los avisos salen por Cartero' },
  { id: 'panel-avisos', titulo: '[panel] Avisos', resumen: 'r' },
  { id: 'panel-otra', titulo: '[panel] Otra cosa', resumen: 'r' },
  { id: 'suelta', titulo: 'Ficha sin hub', resumen: 'r' },
  { id: 'indice-hub-tienda', titulo: '[tienda] ÍNDICE', resumen: 'r' },
];
const CUERPOS = {
  'tienda-correo-con-cartero': 'Cartero envía. cartero otra vez.', 'tienda-pedidos': 'nada', 'panel-avisos': 'usa carteros y next.js; también Next JS',
  'panel-otra': 'el descartero no cuenta', suelta: 'CARTERO aquí', 'indice-hub-tienda': 'cartero cartero cartero',
};
const textoDe = (id) => normalizeText(CUERPOS[id] || '');

test('palabra entera, sin distinguir mayúsculas ni acentos, con plural y separadores flexibles', () => {
  assert.ok(regexDeTermino('Cartero').test('usa carteros'));
  assert.ok(!regexDeTermino('Cartero').test('el descartero'));
  assert.ok(!regexDeTermino('art').test('cartero'));
  assert.ok(regexDeTermino('Next JS').test('con next-js y nextjs'));
  assert.ok(regexDeTermino('Next.js').test('usa next.js'));
  assert.equal(regexDeTermino('a'), null);
  assert.equal(regexDeTermino('   '), null);
  assert.equal(regexDeTermino(undefined), null);
  assert.ok(regexDeTermino('c++ (x)').test('en c++ (x) va'), 'los caracteres especiales no rompen la regex');
});

test('enumera por hub, ordena por dónde aparece y deja fuera los índices', () => {
  const r = enumerar({ terminos: ['Cartero'], fichas: FICHAS, textoDe });
  assert.equal(r.total, 4);
  assert.deepEqual(r.hubs.map((h) => [h.hub, h.n]), [['tienda', 2], ['(sin hub)', 1], ['panel', 1]]);
  assert.deepEqual(r.hubs[0].fichas.map((f) => [f.id, f.donde, f.veces]), [['tienda-correo-con-cartero', 'título', 2], ['tienda-pedidos', 'resumen', 0]]);
  assert.equal(r.hubs[2].fichas[0].id, 'panel-avisos');
  assert.ok(!r.hubs.some((h) => h.fichas.some((f) => f.id === 'indice-hub-tienda')), 'el índice del hub no es una respuesta');
  assert.equal(enumerar({ terminos: ['Cartero'], fichas: FICHAS, textoDe, incluirNavegacion: true }).total, 5);
});

test('varios términos (basta uno), filtro por hub y entradas raras', () => {
  assert.equal(enumerar({ terminos: ['no existe', 'next js'], fichas: FICHAS, textoDe }).total, 1);
  assert.deepEqual(enumerar({ terminos: 'cartero', fichas: FICHAS, textoDe, hub: 'Panel' }).hubs.map((h) => h.hub), ['panel']);
  for (const malo of [undefined, null, [], [''], ['a'], [7], {}]) assert.equal(enumerar({ terminos: malo, fichas: FICHAS, textoDe }).total, 0);
  assert.equal(enumerar({ terminos: ['cartero'], fichas: FICHAS, textoDe: () => { throw new Error('ilegible'); } }).total, 2, 'si el cuerpo no se puede leer, cuenta título y resumen');
  assert.equal(enumerar().total, 0);
});

test('formato: recuento por hub, tope por hub y tope de caracteres', () => {
  const r = enumerar({ terminos: ['Cartero'], fichas: FICHAS, textoDe });
  const t = formatearEnumeracion(r, { limitePorHub: 1 });
  assert.match(t, /^# «Cartero»: 4 ficha\(s\) en 3 hub\(s\)/);
  assert.match(t, /Por hub: tienda 2 · \(sin hub\) 1 · panel 1/);
  assert.match(t, /- \[\[tienda-correo-con-cartero\]\] Correo con Cartero · título ×2/);
  assert.match(t, /… y 1 más \(repite con hub="tienda"/);
  assert.match(formatearEnumeracion(enumerar({ terminos: ['zzz'], fichas: FICHAS, textoDe })), /Ninguna ficha del Brain menciona «zzz»/);
  assert.match(formatearEnumeracion(enumerar({ terminos: [], fichas: FICHAS, textoDe })), /indica al menos un término/);
  const muchas = Array.from({ length: 400 }, (_, i) => ({ id: `h${i % 40}-ficha-${i}`, titulo: `[h${i % 40}] Cartero ${'x'.repeat(80)} ${i}`, resumen: '' }));
  assert.ok(formatearEnumeracion(enumerar({ terminos: ['cartero'], fichas: muchas, textoDe: () => '' }), { maxCaracteres: 3000 }).length <= 3200);
});
