// Tests del buscador híbrido compartido (lib/rag/hybrid.mjs).
// Fijan el contrato que permite que el servidor MCP, el hook de cada mensaje, el daemon y el
// evaluador usen UNA sola implementación: la misma fusión RRF, los mismos topes y la misma
// degradación que el search_brain del servidor a 22-nov-2026, más las señales nuevas
// (lexRank, vecRank, vecScore) y el filtro de titulares.
// Casi todo va con dependencias inyectadas. La última sección usa los módulos reales, pero sobre
// un almacén de juguete en un directorio temporal: aquí nunca se abre el almacén real, ni su
// índice vectorial, ni el daemon.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  rrf, searchHybrid, rankKIs, titularesDe, ponderarNavegacion, RE_NAVEGACION,
  MOTOR_HIBRIDO, MOTOR_LEXICO, MOTIVO_ACUERDO, MOTIVO_SEMANTICO,
} from '../lib/rag/hybrid.mjs';

/* ─── Utilidades ─────────────────────────────────────────────── */

// Fragmento como lo da el retriever léxico ({ kiId, title, text, score BM25 })…
const L = (kiId, text, extra = {}) => ({ kiId, title: `Título de ${kiId}`, text, score: 7.5, ...extra });
// …y como lo da el índice vectorial ({ kiId, text, score coseno }, sin título).
const V = (kiId, text, score = 0.9) => ({ kiId, text, score });

// Sustitutos de retriever, vector-index y ki-store que apuntan cada llamada recibida.
function dobles({ lex = [], vec = [], listo = true, titulos = {}, vecLanza = false, statusLanza = false } = {}) {
  const llamadas = { retrieve: [], search: [], status: 0, listKIs: 0 };
  const deps = {
    retriever: {
      retrieve(query, opts) { llamadas.retrieve.push({ query, opts }); return lex; },
    },
    vectorIndex: {
      status() {
        llamadas.status++;
        if (statusLanza) throw new Error('manifest ilegible');
        return { ready: listo };
      },
      async search(args) {
        llamadas.search.push(args);
        if (vecLanza) throw new Error('daemon caído');
        return vec;
      },
    },
    kiStore: {
      // Con los dos nombres de campo: ki-store usa «title» y el listKIs del servidor, «titulo».
      listKIs() { llamadas.listKIs++; return Object.entries(titulos).map(([id, t]) => ({ id, title: t, titulo: t })); },
    },
  };
  return { deps, llamadas };
}

const ids = (fragments) => fragments.map(f => f.kiId);
const CAMPOS = ['kiId', 'title', 'text', 'rrf', 'lexRank', 'vecRank', 'vecScore'];

/* ─── rrf ────────────────────────────────────────────────────── */

test('rrf: listas solapadas — suma 1/(k0+rank+1) de cada lista y guarda lexRank, vecRank y vecScore', () => {
  const lex = [L('a', 'texto de a'), L('b', 'texto de b')];
  const vec = [V('b', 'texto de b', 0.91), V('c', 'texto de c', 0.83)];
  const out = rrf([lex, vec]);

  assert.deepEqual(ids(out), ['b', 'a', 'c'], 'gana el que está en las dos listas');
  const [b, a, c] = out;
  assert.equal(b.rrf, 1 / 62 + 1 / 61);
  assert.equal(a.rrf, 1 / 61);
  assert.equal(c.rrf, 1 / 62);
  assert.deepEqual([b.lexRank, b.vecRank, b.vecScore], [1, 0, 0.91]);
  assert.deepEqual([a.lexRank, a.vecRank, a.vecScore], [0, null, null]);
  assert.deepEqual([c.lexRank, c.vecRank, c.vecScore], [null, 1, 0.83]);
  assert.equal(b.title, 'Título de b', 'título y texto de la primera aparición (la léxica)');
});

test('rrf: listas disjuntas — cada elemento conserva su única posición y nada se fusiona', () => {
  const out = rrf([[L('a', 'uno'), L('b', 'dos')], [V('c', 'tres', 0.9), V('d', 'cuatro', 0.8)]]);
  assert.equal(out.length, 4);
  // a y c empatan a 1/61; b y d, a 1/62. A igual score va delante el de la léxica.
  assert.deepEqual(ids(out), ['a', 'c', 'b', 'd']);
  assert.deepEqual(out.map(x => x.rrf), [1 / 61, 1 / 61, 1 / 62, 1 / 62]);
  assert.deepEqual(out.map(x => x.lexRank), [0, null, 1, null]);
  assert.deepEqual(out.map(x => x.vecRank), [null, 0, null, 1]);
  assert.deepEqual(out.map(x => x.vecScore), [null, 0.9, null, 0.8]);
});

test('rrf: la firma es kiId + primeros 80 caracteres del texto', () => {
  const comun = 'x'.repeat(80);
  // Mismo KI y mismos 80 primeros caracteres: es el mismo fragmento aunque difieran ya desde
  // el carácter 81 (así un límite de 81 también rompería este test).
  const uno = rrf([[L('a', comun + 'L, cola léxica')], [V('a', comun + 'V, cola vectorial', 0.9)]]);
  assert.equal(uno.length, 1);
  assert.equal(uno[0].text, comun + 'L, cola léxica', 'se queda con el texto de la primera aparición');
  assert.deepEqual([uno[0].lexRank, uno[0].vecRank], [0, 0]);

  // La diferencia en el carácter 80 (índice 79) ya cae dentro de la firma: son dos fragmentos.
  const dos = rrf([[L('a', 'x'.repeat(79) + 'A')], [V('a', 'x'.repeat(79) + 'B', 0.9)]]);
  assert.equal(dos.length, 2);

  // Mismo texto en KIs distintos: dos fragmentos.
  assert.equal(rrf([[L('a', comun)], [V('b', comun, 0.9)]]).length, 2);
});

test('rrf: respeta k0, rellena el título que faltaba y suma las repeticiones dentro de una lista', () => {
  assert.equal(rrf([[L('a', 't')]], 0)[0].rrf, 1);
  assert.equal(rrf([[L('a', 't')], [V('a', 't')]], 10)[0].rrf, 2 / 11);

  // La léxica no traía título: lo aporta la vectorial (el servidor se lo pone desde el almacén).
  const sinTitulo = rrf([[L('a', 't', { title: '' })], [{ ...V('a', 't'), title: 'Desde la vectorial' }]]);
  assert.equal(sinTitulo[0].title, 'Desde la vectorial');

  // Dos trozos del mismo KI que empiezan igual dentro de UNA lista: suman los dos (como en el
  // servidor) y la posición guardada es la mejor.
  const rep = rrf([[L('a', 'mismo inicio'), L('b', 'otro'), L('a', 'mismo inicio')], []]);
  assert.equal(rep.length, 2);
  assert.equal(rep[0].kiId, 'a');
  assert.equal(rep[0].rrf, 1 / 61 + 1 / 63);
  assert.equal(rep[0].lexRank, 0);

  assert.deepEqual(rrf([[], []]), []);
  assert.deepEqual(rrf([[L('a', 't')], undefined]).length, 1, 'una lista ausente cuenta como vacía');
});

/* ─── searchHybrid ───────────────────────────────────────────── */

test('searchHybrid: pide al léxico y al vectorial lo mismo que el servidor (8/3 y k=8) y deja cambiarlo', async () => {
  const { deps, llamadas } = dobles({ lex: [L('a', 't')] });
  await searchHybrid('mi consulta', { deps });
  assert.deepEqual(llamadas.retrieve, [{ query: 'mi consulta', opts: { topChunks: 8, maxPerKI: 3 } }]);
  assert.deepEqual(llamadas.search, [{ query: 'mi consulta', k: 8 }]);

  const otro = dobles({ lex: [L('a', 't')] });
  await searchHybrid('q', { lexTop: 20, lexPerKI: 5, vecK: 30, deps: otro.deps });
  assert.deepEqual(otro.llamadas.retrieve[0].opts, { topChunks: 20, maxPerKI: 5 });
  assert.deepEqual(otro.llamadas.search[0], { query: 'q', k: 30 });
});

test('searchHybrid: fusiona, pone título a lo que solo trae la vectorial y devuelve los campos del contrato', async () => {
  const { deps } = dobles({
    lex: [L('a', 'texto a'), L('b', 'texto b')],
    vec: [V('b', 'texto b', 0.93), V('c', 'texto c', 0.88), V('huerfano', 'texto h', 0.81)],
    titulos: { a: 'Título de a', b: 'Título de b', c: 'Título de c (almacén)' },
  });
  const { engine, fragments } = await searchHybrid('q', { deps });

  assert.equal(engine, MOTOR_HIBRIDO);
  assert.equal(engine, 'híbrido (semántico + léxico)');
  assert.deepEqual(ids(fragments), ['b', 'a', 'c', 'huerfano']);
  for (const f of fragments) assert.deepEqual(Object.keys(f), CAMPOS);
  assert.deepEqual(fragments[0], {
    kiId: 'b', title: 'Título de b', text: 'texto b', rrf: 1 / 62 + 1 / 61, lexRank: 1, vecRank: 0, vecScore: 0.93,
  });
  assert.equal(fragments[2].title, 'Título de c (almacén)', 'el título del vectorial sale de kiStore.listKIs()');
  assert.equal(fragments[3].title, 'huerfano', 'si el almacén no conoce el KI, el título es su id');
});

test('searchHybrid: tope por KI — como mucho 2 fragmentos del mismo KI, configurable', async () => {
  const lex = [L('a', 'a1'), L('a', 'a2'), L('a', 'a3'), L('b', 'b1')];
  const texto = (r) => r.fragments.map(f => f.text);

  assert.deepEqual(texto(await searchHybrid('q', { deps: dobles({ lex }).deps })), ['a1', 'a2', 'b1']);
  assert.deepEqual(texto(await searchHybrid('q', { perKI: 1, deps: dobles({ lex }).deps })), ['a1', 'b1']);
  assert.deepEqual(texto(await searchHybrid('q', { perKI: 3, deps: dobles({ lex }).deps })), ['a1', 'a2', 'a3', 'b1']);

  // El tope cuenta sobre la lista FUSIONADA: dos de la léxica más uno de la vectorial son tres.
  const mezcla = dobles({ lex: [L('a', 'a1'), L('a', 'a2')], vec: [V('a', 'a-vectorial', 0.9), V('b', 'b1', 0.8)] });
  assert.deepEqual(texto(await searchHybrid('q', { deps: mezcla.deps })), ['a1', 'a-vectorial', 'b1']);
});

test('searchHybrid: corta en limit (6 por defecto) y sanea el valor igual que el servidor', async () => {
  const lex = Array.from({ length: 8 }, (_, i) => L(`ki-${i}`, `texto ${i}`));
  const n = async (opts) => (await searchHybrid('q', { ...opts, deps: dobles({ lex }).deps })).fragments.length;

  assert.equal(await n({}), 6);
  assert.equal(await n({ limit: 3 }), 3);
  assert.equal(await n({ limit: '2' }), 2, 'un número en texto vale');
  assert.equal(await n({ limit: 0 }), 6, '0 → valor por defecto');
  assert.equal(await n({ limit: 'muchos' }), 6, 'no numérico → valor por defecto');
  assert.equal(await n({ limit: -4 }), 1, 'negativo → 1');
  assert.equal(await n({ limit: 50 }), 8);
  assert.equal(await n({ limit: Infinity }), 8, 'Infinity = sin tope');
});

test('searchHybrid: sin índice vectorial busca solo por léxico, con rrf = 1/(60+i+1)', async () => {
  const lex = [L('a', 'uno'), L('b', 'dos'), L('c', 'tres')];
  const { deps, llamadas } = dobles({ lex, listo: false, vec: [V('z', 'no debe salir', 0.99)] });
  const { engine, fragments } = await searchHybrid('q', { deps });

  assert.equal(engine, MOTOR_LEXICO);
  assert.equal(engine, 'léxico');
  assert.equal(llamadas.search.length, 0, 'no se consulta el índice vectorial');
  assert.deepEqual(ids(fragments), ['a', 'b', 'c'], 'el orden del léxico, intacto');
  assert.deepEqual(fragments.map(f => f.rrf), [1 / 61, 1 / 62, 1 / 63]);
  assert.deepEqual(fragments.map(f => f.lexRank), [0, 1, 2]);
  assert.ok(fragments.every(f => f.vecRank === null && f.vecScore === null));
  for (const f of fragments) assert.deepEqual(Object.keys(f), CAMPOS);

  // En esta rama no hay fusión y por tanto tampoco deduplicado por firma (así lo hace el servidor).
  const repetido = dobles({ lex: [L('a', 'mismo'), L('a', 'mismo')], listo: false });
  assert.equal((await searchHybrid('q', { deps: repetido.deps })).fragments.length, 2);
});

test('searchHybrid: si la búsqueda vectorial lanza, devuelve los léxicos sin romper', async () => {
  const lex = [L('a', 'uno'), L('b', 'dos')];
  const { deps, llamadas } = dobles({ lex, vecLanza: true });
  const { engine, fragments } = await searchHybrid('q', { deps });

  assert.equal(llamadas.search.length, 1, 'se intentó');
  assert.deepEqual(ids(fragments), ['a', 'b']);
  assert.deepEqual(fragments.map(f => f.rrf), [1 / 61, 1 / 62], 'mismo score que en modo léxico');
  assert.ok(fragments.every(f => f.vecRank === null && f.vecScore === null));
  // Como en el servidor: «engine» dice si el índice estaba listo, no si llegó a aportar algo.
  assert.equal(engine, MOTOR_HIBRIDO);

  // Una respuesta que no es una lista (daemon con otra versión) tampoco rompe.
  const raro = dobles({ lex, vec: null });
  assert.deepEqual(ids((await searchHybrid('q', { deps: raro.deps })).fragments), ['a', 'b']);
});

test('searchHybrid: si status() lanza, degrada a léxico en vez de propagar el error', async () => {
  const { deps, llamadas } = dobles({ lex: [L('a', 'uno')], statusLanza: true });
  const { engine, fragments } = await searchHybrid('q', { deps });
  assert.equal(engine, MOTOR_LEXICO);
  assert.deepEqual(ids(fragments), ['a']);
  assert.equal(llamadas.search.length, 0);
});

test('searchHybrid: orden estable y determinista, sin tocar las listas de entrada', async () => {
  // Todo empates: cada KI sale una vez, en la misma posición de su lista.
  const lex = [L('lex-0', 'l0'), L('lex-1', 'l1'), L('lex-2', 'l2')];
  const vec = [V('vec-0', 'v0', 0.9), V('vec-1', 'v1', 0.8), V('vec-2', 'v2', 0.7)];
  const copiaLex = structuredClone(lex), copiaVec = structuredClone(vec);

  const una = await searchHybrid('q', { deps: dobles({ lex, vec }).deps });
  // A igual score: primero el de la léxica, luego el de la vectorial; nunca se reordena por id.
  assert.deepEqual(ids(una.fragments), ['lex-0', 'vec-0', 'lex-1', 'vec-1', 'lex-2', 'vec-2']);

  const otra = await searchHybrid('q', { deps: dobles({ lex, vec }).deps });
  assert.deepEqual(otra, una, 'misma entrada → misma salida');
  assert.deepEqual(lex, copiaLex);
  assert.deepEqual(vec, copiaVec);
});

test('searchHybrid: consulta vacía → cero fragmentos sin buscar', async () => {
  for (const q of ['', '   \n ', null, undefined]) {
    const { deps, llamadas } = dobles({ lex: [L('a', 't')], vec: [V('a', 't')] });
    const r = await searchHybrid(q, { deps });
    assert.deepEqual(r, { engine: MOTOR_HIBRIDO, fragments: [] });
    assert.equal(llamadas.retrieve.length + llamadas.search.length, 0);
  }
  const sinIndice = await searchHybrid('', { deps: dobles({ listo: false }).deps });
  assert.equal(sinIndice.engine, MOTOR_LEXICO);
});

test('searchHybrid: solo palabras vacías (léxico sin resultados) → salen los de la vectorial', async () => {
  const { deps } = dobles({ lex: [], vec: [V('a', 'uno', 0.9), V('b', 'dos', 0.8)], titulos: { a: 'A', b: 'B' } });
  const { fragments } = await searchHybrid('de la que', { deps });
  assert.deepEqual(ids(fragments), ['a', 'b']);
  assert.deepEqual(fragments.map(f => f.lexRank), [null, null]);
});

test('searchHybrid: NO redacta credenciales (eso lo hace quien presenta el resultado)', async () => {
  const secreto = 'sk-or-v1-abcdef0123456789abcdef0123456789';   // clave de pega
  const texto = `La key es ${secreto} y el contacto ana@example.com`;
  const { deps } = dobles({ lex: [L('a', texto)], vec: [V('b', texto, 0.9)] });
  const { fragments } = await searchHybrid('q', { deps });
  assert.deepEqual(fragments.map(f => f.text), [texto, texto]);
});

/* ─── Paridad con el servidor ────────────────────────────────── */

// COPIA LITERAL de scripts/mcp-ki-server.mjs a 22-nov-2026: rrf() y el núcleo del
// case 'search_brain' (sin la máscara de credenciales, que es presentación). Es el oráculo
// que demuestra que extraer la búsqueda a hybrid.mjs no cambia ningún resultado. Cuando el
// servidor importe hybrid.mjs deja de haber dos implementaciones y este test se puede retirar.
function rrfDelServidor(lists, k0 = 60) {
  const m = new Map();
  for (const list of lists) {
    list.forEach((it, rank) => {
      const sig = it.kiId + '|' + String(it.text || '').slice(0, 80);
      const cur = m.get(sig) || { kiId: it.kiId, title: it.title, text: it.text, rrf: 0 };
      cur.rrf += 1 / (k0 + rank + 1);
      if (!cur.title && it.title) cur.title = it.title;
      m.set(sig, cur);
    });
  }
  return [...m.values()].sort((a, b) => b.rrf - a.rrf);
}
async function searchBrainDelServidor(args, { ragRetriever, vectorIndex, listKIs }) {
  const { query, limit = 6 } = args;
  const lex = ragRetriever.retrieve(query, { topChunks: 8, maxPerKI: 3 });
  const vecReady = vectorIndex.status().ready;
  let fused;
  if (vecReady) {
    let vec = [];
    try { vec = await vectorIndex.search({ query, k: 8 }); } catch { /* fallback léxico */ }
    const titleMap = new Map(listKIs().map(k => [k.id, k.titulo]));
    const vecT = vec.map(v => ({ ...v, title: titleMap.get(v.kiId) || v.kiId }));
    fused = rrfDelServidor([lex, vecT]);
  } else {
    fused = lex.map((c, i) => ({ ...c, rrf: 1 / (60 + i + 1) }));
  }
  const per = {}, top = [];
  const lim = Math.max(1, Number(limit) || 6);
  for (const c of fused) {
    per[c.kiId] = per[c.kiId] || 0;
    if (per[c.kiId] >= 2) continue;
    per[c.kiId]++; top.push(c);
    if (top.length >= lim) break;
  }
  const engine = vecReady ? 'híbrido (semántico + léxico)' : 'léxico';
  return { engine, fragments: top.map(c => ({ kiId: c.kiId, title: c.title || '', text: String(c.text || ''), score: c.rrf })) };
}

test('searchHybrid: da lo mismo que el search_brain del servidor (copia literal) en 400 casos generados', async () => {
  // Generador con semilla fija: los casos son siempre los mismos.
  let s = 20261122;
  const azar = (n) => { s = (s * 48271) % 2147483647; return s % n; };
  const KIS = ['ki-a', 'ki-b', 'ki-c', 'ki-d', 'ki-e', 'ki-f'];
  // Pocos textos, y dos de ellos iguales en sus 80 primeros caracteres y distintos en el 81:
  // fuerza colisiones de firma entre listas y dentro de una misma lista.
  const TEXTOS = ['alfa', 'beta', 'gamma', 'y'.repeat(80) + '1', 'y'.repeat(80) + '2', ''];
  const lista = (conTitulo) => Array.from({ length: azar(9) }, () => {
    const kiId = KIS[azar(KIS.length)];
    const it = { kiId, text: TEXTOS[azar(TEXTOS.length)], score: azar(1000) / 1000 };
    if (conTitulo && azar(5) > 0) it.title = `Léxico ${kiId}`;   // a veces el léxico llega sin título
    return it;
  });
  const LIMITES = [undefined, 1, 3, 6, 12, 0, '4'];

  let hibridos = 0, lexicos = 0, conFallo = 0;
  for (let caso = 0; caso < 400; caso++) {
    const lex = lista(true), vec = lista(false);
    const listo = azar(4) > 0, vecLanza = azar(10) === 0;
    const limit = LIMITES[azar(LIMITES.length)];
    const titulos = Object.fromEntries(KIS.filter(() => azar(3) > 0).map(id => [id, `Almacén ${id}`]));

    const a = dobles({ lex: structuredClone(lex), vec: structuredClone(vec), listo, vecLanza, titulos });
    const b = dobles({ lex: structuredClone(lex), vec: structuredClone(vec), listo, vecLanza, titulos });
    const esperado = await searchBrainDelServidor(
      limit === undefined ? { query: 'q' } : { query: 'q', limit },
      { ragRetriever: a.deps.retriever, vectorIndex: a.deps.vectorIndex, listKIs: a.deps.kiStore.listKIs },
    );
    const real = await searchHybrid('q', limit === undefined ? { deps: b.deps } : { limit, deps: b.deps });

    assert.equal(real.engine, esperado.engine, `caso ${caso}: motor`);
    assert.deepEqual(
      real.fragments.map(f => ({ kiId: f.kiId, title: f.title, text: f.text, score: f.rrf })),
      esperado.fragments,
      `caso ${caso}: fragmentos`,
    );
    if (!listo) lexicos++; else if (vecLanza) conFallo++; else hibridos++;
  }
  // El generador tiene que haber pasado por las tres ramas; si no, el test no prueba nada.
  assert.ok(hibridos > 100 && lexicos > 50 && conFallo > 10, `ramas: ${hibridos}/${lexicos}/${conFallo}`);
});

/* ─── rankKIs ────────────────────────────────────────────────── */

test('rankKIs: ids únicos en orden de primera aparición', () => {
  assert.deepEqual(rankKIs([{ kiId: 'b' }, { kiId: 'a' }, { kiId: 'b' }, { kiId: 'c' }, { kiId: 'a' }]), ['b', 'a', 'c']);
  assert.deepEqual(rankKIs([]), []);
  assert.deepEqual(rankKIs(undefined), []);
});

/* ─── titularesDe ────────────────────────────────────────────── */

// Fragmento ya fusionado, como los de searchHybrid().
const F = (kiId, lexRank, vecRank, vecScore = null, title = `Título de ${kiId}`) =>
  ({ kiId, title, text: 't', rrf: 0.01, lexRank, vecRank, vecScore });

test('titularesDe: sin opciones solo pasa el KI que sale por las dos vías; un titular por KI', () => {
  const fragments = [
    F('ambas', 0, 1, 0.9),          // mismo fragmento en las dos listas
    F('solo-lex', 1, null),
    F('solo-vec', null, 0, 0.97),   // coseno altísimo, pero sin umbral no basta
    F('ambas', 4, null),            // segundo fragmento del mismo KI: no duplica el titular
  ];
  assert.deepEqual(titularesDe(fragments), [{ kiId: 'ambas', title: 'Título de ambas', motivo: MOTIVO_ACUERDO }]);
  assert.equal(MOTIVO_ACUERDO, 'acuerdo');
});

test('titularesDe: el acuerdo es por KI, no por fragmento', () => {
  // El léxico eligió un trozo del KI y el vectorial otro distinto: el KI sale por las dos vías.
  const fragments = [F('a', 0, null), F('a', null, 2, 0.86), F('b', 1, null)];
  assert.deepEqual(titularesDe(fragments).map(t => t.kiId), ['a']);
});

test('titularesDe: minVecScore abre la vía semántica (coseno ≥ umbral)', () => {
  const fragments = [
    F('ambas', 0, 3, 0.80),          // pasa por acuerdo aunque su coseno no llegue al umbral
    F('vec-alto', null, 0, 0.91),
    F('vec-justo', null, 1, 0.88),   // ≥ es inclusivo
    F('vec-bajo', null, 2, 0.87),
    F('solo-lex', 1, null),          // el léxico solo nunca basta
  ];
  assert.deepEqual(titularesDe(fragments, { minVecScore: 0.88 }), [
    { kiId: 'ambas', title: 'Título de ambas', motivo: MOTIVO_ACUERDO },
    { kiId: 'vec-alto', title: 'Título de vec-alto', motivo: MOTIVO_SEMANTICO },
    { kiId: 'vec-justo', title: 'Título de vec-justo', motivo: MOTIVO_SEMANTICO },
  ]);
  assert.equal(MOTIVO_SEMANTICO, 'semántico');

  // Cuenta el MEJOR coseno del KI entre sus fragmentos.
  const dos = [F('a', null, 5, 0.70), F('a', null, 0, 0.95)];
  assert.deepEqual(titularesDe(dos, { minVecScore: 0.9 }).map(t => t.motivo), [MOTIVO_SEMANTICO]);
});

test('titularesDe: exigirAcuerdo ignora minVecScore', () => {
  const fragments = [F('vec-alto', null, 0, 0.99), F('ambas', 0, 1, 0.5), F('solo-lex', 1, null)];
  assert.deepEqual(
    titularesDe(fragments, { minVecScore: 0.1, exigirAcuerdo: true }),
    [{ kiId: 'ambas', title: 'Título de ambas', motivo: MOTIVO_ACUERDO }],
  );
  // Sin exigirAcuerdo, el mismo umbral deja pasar también al vectorial.
  assert.deepEqual(titularesDe(fragments, { minVecScore: 0.1 }).map(t => t.kiId), ['vec-alto', 'ambas']);
});

test('titularesDe: max, orden de aparición y título de reserva', () => {
  const fragments = Array.from({ length: 8 }, (_, i) => F(`ki-${i}`, i, i, 0.9));
  assert.deepEqual(titularesDe(fragments).map(t => t.kiId), ['ki-0', 'ki-1', 'ki-2', 'ki-3', 'ki-4'], 'por defecto, 5');
  assert.deepEqual(titularesDe(fragments, { max: 2 }).map(t => t.kiId), ['ki-0', 'ki-1']);
  assert.equal(titularesDe(fragments, { max: Infinity }).length, 8);
  assert.deepEqual(titularesDe(fragments, { max: 0 }), []);

  // max cuenta titulares, no fragmentos: los que no pasan el filtro no gastan hueco.
  const mezcla = [F('no-1', 0, null), F('no-2', 1, null), F('si-1', 2, 0, 0.9), F('si-2', 3, 1, 0.9)];
  assert.deepEqual(titularesDe(mezcla, { max: 2 }).map(t => t.kiId), ['si-1', 'si-2']);

  // Sin título (o con el título solo en un fragmento posterior) nunca sale un titular vacío.
  assert.deepEqual(titularesDe([F('sin-titulo', 0, 0, 0.9, '')]), [{ kiId: 'sin-titulo', title: 'sin-titulo', motivo: MOTIVO_ACUERDO }]);
  assert.equal(titularesDe([F('a', 0, null, null, ''), F('a', null, 0, 0.9, 'Llega después')])[0].title, 'Llega después');
});

test('titularesDe: un umbral que no es un número no abre la vía semántica; entradas vacías', () => {
  const fragments = [F('vec', null, 0, 0.99), F('lex', 0, null)];
  for (const minVecScore of [undefined, null, '', 'alto', NaN]) {
    assert.deepEqual(titularesDe(fragments, { minVecScore }), [], `minVecScore = ${String(minVecScore)}`);
  }
  // null no es «coseno 0»: un KI que solo sale por el léxico no pasa ni con umbral negativo.
  assert.deepEqual(titularesDe(fragments, { minVecScore: -1 }).map(t => t.kiId), ['vec']);
  assert.deepEqual(titularesDe([]), []);
  assert.deepEqual(titularesDe(undefined), []);
});

test('titularesDe + searchHybrid: con el motor solo-léxico no hay titulares', async () => {
  const { deps } = dobles({ lex: [L('a', 'uno'), L('b', 'dos')], listo: false });
  const { engine, fragments } = await searchHybrid('q', { deps });
  assert.equal(engine, MOTOR_LEXICO);
  assert.equal(fragments.length, 2);
  assert.deepEqual(titularesDe(fragments, { minVecScore: 0 }), []);
});

test('titularesDe + searchHybrid: el tope por KI puede esconder el acuerdo; con la fusión completa no', async () => {
  // «a» sale dos veces por el léxico (puestos 0 y 1) y una por el vectorial (puesto 5, otro trozo).
  const lex = [L('a', 'a-lex-1'), L('a', 'a-lex-2')];
  const vec = [V('b', 'b1', 0.9), V('c', 'c1', 0.9), V('d', 'd1', 0.9), V('e', 'e1', 0.9), V('f', 'f1', 0.9), V('a', 'a-vec', 0.85)];

  const recortada = await searchHybrid('q', { deps: dobles({ lex, vec }).deps });
  assert.ok(!recortada.fragments.some(f => f.text === 'a-vec'), 'el tope de 2 por KI deja fuera el trozo vectorial de «a»');
  assert.deepEqual(titularesDe(recortada.fragments), []);

  const completa = await searchHybrid('q', { limit: 16, perKI: 16, deps: dobles({ lex, vec }).deps });
  assert.deepEqual(titularesDe(completa.fragments), [{ kiId: 'a', title: 'Título de a', motivo: MOTIVO_ACUERDO }]);
});

/* ─── Módulos reales sobre un almacén de juguete ─────────────── */

// Los dobles de arriba no se enteran si retriever, ki-store o vector-index cambian de forma
// (un campo renombrado, una ruta de import rota). Esta prueba sí: ejecuta searchHybrid con sus
// dependencias por defecto y lo compara con el servidor MCP real, los dos sobre el mismo almacén
// temporal. El índice vectorial apunta a un fichero que no existe (motor léxico), así que no se
// carga el modelo de embeddings ni se habla con ningún daemon.
test('módulos reales: searchHybrid da lo mismo que el servidor MCP real sobre un almacén de juguete', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-hybrid-'));
  try {
    const kdir = path.join(home, '.openbrain', 'knowledge');
    const ki = (id, title, summary, cuerpo) => {
      fs.mkdirSync(path.join(kdir, id, 'artifacts'), { recursive: true });
      const fecha = '2026-11-22T10:00:00.000Z';
      fs.writeFileSync(path.join(kdir, id, 'metadata.json'), JSON.stringify({ title, summary, createdAt: fecha, updatedAt: fecha }));
      fs.writeFileSync(path.join(kdir, id, 'artifacts', 'context.md'), cuerpo);
    };
    // Un KI largo, con muchos fragmentos que casan: ejercita los topes por KI (3 en el léxico, 2 al final).
    const apartados = Array.from({ length: 12 }, (_, i) =>
      `Apartado ${i + 1}. La búsqueda híbrida del motor combina el ranking léxico con el vectorial. `
      + `Detalle número ${i + 1} sobre la fusión de las dos listas. `.repeat(6));
    ki('ki-motor', '[ob] Motor de búsqueda híbrida', 'Cómo fusiona el motor', apartados.join('\n\n'));
    ki('ki-seo', '[ob] Guía de SEO', 'Posicionamiento', 'El motor de Google ordena los resultados. La búsqueda orgánica depende de las palabras clave.\n\nOtra sección, sobre enlaces.');
    ki('ki-ads', '[ob] Campañas de anuncios', 'Publicidad', 'Las campañas de anuncios usan la búsqueda de pago. El motor de pujas decide cada subasta.');
    ki('ki-cocina', '[ob] Recetas', 'Cocina', 'Paella, tortilla y gazpacho.');

    const CONSULTAS = ['búsqueda híbrida del motor', 'campañas de anuncios en Google', 'gazpacho', 'palabrainexistente', 'de la'];
    const env = {
      ...process.env, HOME: home, OPENBRAIN_KI_DIR: kdir, OPENBRAIN_NO_DAEMON: '1',
      OPENBRAIN_VECTOR_INDEX: path.join(home, 'no-hay-indice', 'vector-index.json'),
    };

    // Servidor real: una llamada search_brain por consulta.
    const SERVIDOR = fileURLToPath(new URL('../scripts/mcp-ki-server.mjs', import.meta.url));
    const mensajes = CONSULTAS.map((query, i) => ({ jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name: 'search_brain', arguments: { query, format: 'json' } } }));
    const srv = spawnSync(process.execPath, [SERVIDOR], { input: mensajes.map(m => JSON.stringify(m)).join('\n') + '\n', encoding: 'utf8', timeout: 30000, env });
    const respuestas = srv.stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    const delServidor = CONSULTAS.map((_, i) => JSON.parse(respuestas.find(r => r.id === i + 1).result.content[0].text));

    // El módulo, en otro proceso con el mismo entorno (las rutas del almacén se fijan al importar).
    // Además una búsqueda con un índice vectorial de pega y el retriever y el ki-store reales.
    const codigo = `
      import { searchHybrid } from ${JSON.stringify(new URL('../lib/rag/hybrid.mjs', import.meta.url).href)};
      const consultas = JSON.parse(process.argv[1]);
      const lexico = [];
      for (const q of consultas) lexico.push(await searchHybrid(q));
      const vectorIndex = {
        status: () => ({ ready: true }),
        search: async () => [{ kiId: 'ki-seo', text: 'Fragmento que solo trae la vectorial', score: 0.9 }],
      };
      const mixto = await searchHybrid(consultas[0], { deps: { vectorIndex } });
      console.log(JSON.stringify({ lexico, mixto }));
    `;
    const mod = spawnSync(process.execPath, ['--input-type=module', '-e', codigo, JSON.stringify(CONSULTAS)], { encoding: 'utf8', timeout: 30000, env });
    assert.equal(mod.status, 0, `el módulo debe ejecutarse con sus dependencias por defecto (stderr: ${mod.stderr})`);
    const { lexico, mixto } = JSON.parse(mod.stdout.trim().split('\n').at(-1));

    // Se comparan los cuatro campos que publica search_brain; si el servidor añade otros, no molesta.
    CONSULTAS.forEach((q, i) => {
      assert.equal(lexico[i].engine, delServidor[i].engine, `«${q}»: motor`);
      assert.deepEqual(
        lexico[i].fragments.map(f => ({ kiId: f.kiId, title: f.title, text: f.text, score: f.rrf })),
        delServidor[i].fragments.map(f => ({ kiId: f.kiId, title: f.title, text: f.text, score: f.score })),
        `«${q}»: fragmentos`,
      );
    });
    assert.equal(lexico[0].engine, MOTOR_LEXICO);
    // Que la comparación no sea de vacío contra vacío:
    assert.equal(lexico[0].fragments.filter(f => f.kiId === 'ki-motor').length, 2, 'tope de 2 por KI con el retriever real');
    assert.ok(lexico[0].fragments.length >= 3, 'salen también los otros KIs que casan');
    assert.deepEqual(ids(lexico[2].fragments), ['ki-cocina']);
    assert.deepEqual(lexico[3].fragments, []);
    assert.deepEqual(lexico[4].fragments, [], 'solo palabras vacías y sin índice vectorial: nada');

    // Mezcla: el título del fragmento vectorial sale del ki-store REAL (listKIs → { id, title }).
    assert.equal(mixto.engine, MOTOR_HIBRIDO);
    const soloVec = mixto.fragments.find(f => f.text === 'Fragmento que solo trae la vectorial');
    assert.deepEqual(
      { kiId: soloVec.kiId, title: soloVec.title, lexRank: soloVec.lexRank, vecRank: soloVec.vecRank, vecScore: soloVec.vecScore },
      { kiId: 'ki-seo', title: '[ob] Guía de SEO', lexRank: null, vecRank: 0, vecScore: 0.9 },
    );
    assert.ok(mixto.fragments.some(f => f.kiId === 'ki-motor' && f.lexRank === 0), 'y los léxicos siguen ahí');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('titularesDe: minAcuerdo pone suelo de coseno también al acuerdo', () => {
  const f = (kiId, lexRank, vecRank, vecScore) => ({ kiId, title: kiId, text: 't', rrf: 0.03, lexRank, vecRank, vecScore });
  const fragmentos = [f('fuerte', 0, 0, 0.91), f('justo', 1, 1, 0.88), f('flojo', 2, 2, 0.86), f('solo-semantico', null, 3, 0.95), f('solo-lexico', 3, null, null)];
  assert.deepEqual(titularesDe(fragmentos, { exigirAcuerdo: true }).map((x) => x.kiId), ['fuerte', 'justo', 'flojo'], 'sin suelo, todo acuerdo pasa');
  assert.deepEqual(titularesDe(fragmentos, { exigirAcuerdo: true, minAcuerdo: 0.88 }).map((x) => x.kiId), ['fuerte', 'justo']);
  assert.deepEqual(titularesDe(fragmentos, { minAcuerdo: 0.88, minVecScore: 0.93 }).map((x) => x.kiId), ['fuerte', 'justo', 'solo-semantico']);
  assert.deepEqual(titularesDe(fragmentos, { exigirAcuerdo: true, minAcuerdo: 'x' }).map((x) => x.kiId), ['fuerte', 'justo', 'flojo'], 'un suelo que no es número no filtra');
});

test('fichas de navegación: índices y volcados de sesión pesan la mitad, salvo que se pida un índice', () => {
  for (const id of ['indice-hub-demo', 'tienda-indice-maestro', 'índice-de-guías-2026', 'sesiones-panel']) assert.ok(RE_NAVEGACION.test(id), id);
  for (const id of ['demo-ficha', 'indicadores-de-negocio', 'bitacora-panel', 'mis-sesiones-de-estudio']) assert.ok(!RE_NAVEGACION.test(id), id);
  const fused = [{ kiId: 'indice-hub-demo', rrf: 0.0328 }, { kiId: 'demo-ficha', rrf: 0.03 }, { kiId: 'demo-otra', rrf: 0.0164 }, { kiId: 'sesiones-panel', rrf: 0.016 }];
  assert.deepEqual(ponderarNavegacion(fused, 'cómo se despliega el panel').map((c) => c.kiId), ['demo-ficha', 'indice-hub-demo', 'demo-otra', 'sesiones-panel'], 'a igualdad de peso se conserva el orden');
  assert.equal(ponderarNavegacion(fused, 'cómo se despliega el panel')[1].rrf, 0.0164);
  assert.deepEqual(ponderarNavegacion(fused, '¿dónde está el índice del hub demo?').map((c) => c.kiId), fused.map((c) => c.kiId), 'si se pide el índice no se rebaja');
  assert.deepEqual(ponderarNavegacion(fused, 'x', 1), fused);
  assert.deepEqual(ponderarNavegacion(fused, 'x', 'no-numero'), fused);
  assert.equal(fused[0].rrf, 0.0328, 'no modifica la lista que recibe');
});

test('searchHybrid aplica el medio peso a la navegación por defecto y pesoNavegacion: 1 lo desactiva', async () => {
  const f = (kiId, text) => ({ kiId, title: kiId, text, score: 1 });
  const deps = {
    retriever: { retrieve: () => [f('indice-hub-demo', 'a'), f('demo-ficha', 'b')] },
    vectorIndex: { status: () => ({ ready: true }), search: async () => [f('indice-hub-demo', 'a'), f('demo-ficha', 'b')] },
    kiStore: { listKIs: () => [] },
  };
  assert.deepEqual((await searchHybrid('despliegue del panel', { deps })).fragments.map((x) => x.kiId), ['demo-ficha', 'indice-hub-demo']);
  assert.deepEqual((await searchHybrid('despliegue del panel', { deps, pesoNavegacion: 1 })).fragments.map((x) => x.kiId), ['indice-hub-demo', 'demo-ficha']);
  assert.deepEqual((await searchHybrid('índice del hub demo', { deps })).fragments.map((x) => x.kiId), ['indice-hub-demo', 'demo-ficha']);
});
