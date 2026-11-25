// Tests de la preselección léxica: searchLexical() de lib/ki-store.mjs, la que elige las 30
// fichas cuyos fragmentos puntúa después el BM25 de retrieve() (la pata léxica de search_brain).
//
// Fijan el fallo confirmado el 22-nov-2026. La optimización P1.4 (30-ago-2026) sustituyó la
// regex sobre el cuerpo por una consulta al índice invertido, pero preguntaba si el término
// existía en ALGUNA ficha del corpus, no en la ficha que estaba puntuando: toda ficha candidata
// sumaba todos los términos de la consulta que existieran en el almacén. Sobre el almacén real
// (1.872 fichas, 1.496 consultas reales de search_brain) el 98 % de las fichas preseleccionadas
// declaraba más términos de los que contenía y los empates se resolvían por orden alfabético.
//
// La referencia de estos tests es de fuerza bruta y no pasa por el índice invertido: aplica
// termRegex al título, al resumen y al cuerpo de cada ficha (título 3, resumen 2, cuerpo 1,
// multiplicado por la cobertura; empates por id). Es el contrato que el índice tiene que cumplir.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentTerms, normalizeText, termRegex } from '../lib/rag/normalize.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ─── Almacén de juguete (nunca se abre el real) ─────────────── */

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-lexical-'));
const KDIR = path.join(HOME, '.openbrain', 'knowledge');
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const FICHAS = [
  // Coberturas distintas de «alfa beta». El id que va antes por orden alfabético es el que MENOS casa.
  { id: 'aaa-solo-alfa', title: 'Nota uno', summary: 'Apuntes sueltos', body: 'Aquí solo se habla de alfa.' },
  { id: 'zzz-alfa-y-beta', title: 'Nota dos', summary: 'Apuntes de otra reunión', body: 'Aquí conviven alfa y beta en el mismo párrafo.' },
  // Sin ninguno de los términos de las consultas de prueba.
  { id: 'bbb-cocina', title: 'Recetas', summary: 'Cocina de casa', body: 'Paella, tortilla y gazpacho.' },
  // La consulta del informe: «¿Cuánto mide el Everest?» («everest» no está en el corpus).
  { id: 'mmm-carpinteria', title: 'Taller', summary: 'Medidas de muebles', body: 'El tablero mide dos metros de largo.' },
  // Singular y plural, cada forma en una ficha distinta.
  { id: 'kpi-singular', title: 'Cuadro de mando', summary: 'Indicador único', body: 'El kpi principal es la conversión.' },
  { id: 'kpi-plural', title: 'Reunión semanal', summary: 'Seguimiento', body: 'Los kpis se revisan cada lunes.' },
  { id: 'base-singular', title: 'Clientes', summary: 'Cartera', body: 'La base de clientes crece cada mes.' },
  { id: 'base-plural', title: 'Concurso', summary: 'Convocatoria', body: 'Las bases del concurso ya están publicadas.' },
  { id: 'imagen-singular', title: 'Portada', summary: 'Diseño', body: 'La imagen de portada pesa demasiado.' },
  { id: 'imagen-plural', title: 'Catálogo', summary: 'Fotos', body: 'Las imágenes del catálogo están comprimidas.' },
  // El término está solo en el título, solo en el resumen o solo en el cuerpo.
  { id: 'rrr-railway-en-titulo', title: 'Despliegue en Railway', summary: 'Pasos para publicar', body: 'Sube el contenedor y revisa los registros.' },
  { id: 'rrr-railway-en-resumen', title: 'Plataformas', summary: 'Comparativa con Railway incluida', body: 'Tabla de precios y límites.' },
  { id: 'rrr-railway-en-cuerpo', title: 'Infraestructura', summary: 'Notas sueltas', body: 'El entorno de pruebas corre en railway.' },
  // Cifras sueltas: «5» es un término; no casa dentro de «15» ni de «50».
  { id: 'gpt-cinco', title: 'Modelos nuevos', summary: 'Pruebas', body: 'Probamos gpt 5 con el prompt largo.' },
  { id: 'gpt-cuatro', title: 'Modelos antiguos', summary: 'Pruebas viejas', body: 'Con gpt 4 hicieron falta 15 intentos y 50 minutos.' },
  // «5s»: termRegex lo acepta para «5» (raíz + s). El índice tiene que decir lo mismo que la regex.
  { id: 'tiempos', title: 'Esperas', summary: 'Reintentos', body: 'El timeout es de 5s y el reintento de 30s.' },
  // Varios artefactos: el término solo está en el segundo.
  { id: 'dos-artefactos', title: 'Bitácora', summary: 'Sesión de trabajo', artifacts: { 'context.md': 'Resumen de la sesión.', 'ejecucion.md': 'Se instaló el orquestador nuevo.' } },
  // Tildes: «auditoría» casa con «auditoria».
  { id: 'auditoria', title: 'Revisión', summary: 'Informe trimestral', body: 'La auditoría encontró tres fallos.' },
  // La única ficha que casa «altura monte»; va la última por orden alfabético.
  { id: 'zzz-monte', title: 'Ficha de geografía', summary: 'Datos varios', body: 'La altura del monte Teide es de 3715 metros.' },
  // Relleno: más de 30 fichas que no casan nada y van ANTES que zzz-monte por orden alfabético.
  ...Array.from({ length: 35 }, (_, i) => ({
    id: `relleno-${String(i + 1).padStart(2, '0')}`,
    title: 'Texto de relleno', summary: 'Sin relación con las consultas',
    body: 'Lorem ipsum dolor sit amet, consectetur adipiscing elit.',
  })),
];

const artefactosDe = (f) => f.artifacts || { 'context.md': f.body };

for (const f of FICHAS) {
  const dir = path.join(KDIR, f.id, 'artifacts');
  fs.mkdirSync(dir, { recursive: true });
  const fecha = '2026-11-22T10:00:00.000Z';
  fs.writeFileSync(path.join(KDIR, f.id, 'metadata.json'), JSON.stringify({ title: f.title, summary: f.summary, createdAt: fecha, updatedAt: fecha }));
  for (const [nombre, texto] of Object.entries(artefactosDe(f))) fs.writeFileSync(path.join(dir, nombre), texto);
}

// ki-store fija la ruta del almacén al importarse: la variable va antes del import.
process.env.OPENBRAIN_KI_DIR = KDIR;
const kiStore = await import('../lib/ki-store.mjs');
const { retrieve } = await import('../lib/rag/retriever.mjs');

/* ─── Referencia de fuerza bruta ─────────────────────────────── */

const camposDe = (f) => [f.title, f.summary, Object.values(artefactosDe(f)).join('\n')].map(normalizeText);

/** Cuántos términos de la consulta contiene la ficha, en cualquier campo. */
function terminosContenidos(f, terms) {
  const campos = camposDe(f);
  return terms.filter(t => campos.some(c => termRegex(t).test(c))).length;
}

function referencia(query, limit = 30) {
  const terms = contentTerms(query);
  const res = terms.map(termRegex);
  const out = [];
  for (const f of FICHAS) {
    const campos = camposDe(f);
    let score = 0, matched = 0;
    for (const re of res) {
      const i = campos.findIndex(c => re.test(c));
      if (i === -1) continue;
      score += 3 - i; // 0 = título (3), 1 = resumen (2), 2 = cuerpo (1)
      matched++;
    }
    if (matched) out.push({ id: f.id, matched, score: score * (matched / terms.length) });
  }
  out.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
  return out.slice(0, limit);
}

const simplificar = (lista) => lista.map(k => ({ id: k.id, matched: k.matched, score: k.score }));
const ids = (lista) => lista.map(k => k.id);

// Consultas de la batería. Cubren: cobertura parcial, término ausente del corpus, plurales en
// los dos sentidos, título/resumen/cuerpo, cifras, tildes, varios artefactos, empates y vacías.
const CONSULTAS = [
  'alfa beta',
  '¿Cuánto mide el Everest?',
  'everest kilimanjaro',
  'kpi', 'kpis', 'kpis del trimestre',
  'base', 'bases', 'bases de datos',
  'imagen', 'imágenes', 'imagenes comprimidas del catalogo',
  'railway',
  'despliegue en railway con postgres',
  'gpt 5', 'gpt 4', 'timeout 5', '30',
  'orquestador', 'se instaló el orquestador en la sesión',
  'auditoria de fallos', 'auditoría',
  'altura monte inexistentexyz',
  'relleno lorem',
  'tortilla paella gazpacho alfa',
  'notas apuntes pruebas',
  'solo de la',
];

/* ─── Los tres casos del fallo ───────────────────────────────── */

test('una ficha que no contiene un término no lo suma', () => {
  // Con el fallo, las dos fichas declaraban 2 de 2 y empataban: ganaba «aaa…» por el id.
  assert.deepEqual(simplificar(kiStore.searchLexical('alfa beta')), [
    { id: 'zzz-alfa-y-beta', matched: 2, score: 2 },
    { id: 'aaa-solo-alfa', matched: 1, score: 0.5 },
  ]);
});

test('con un término que no está en el corpus no entran fichas sin ningún término', () => {
  // Con el fallo se puntuaba el almacén entero y cada ficha recibía +1 por «mide».
  assert.deepEqual(simplificar(kiStore.searchLexical('¿Cuánto mide el Everest?')), [
    { id: 'mmm-carpinteria', matched: 1, score: 0.5 },
  ]);
  assert.deepEqual(kiStore.searchLexical('everest kilimanjaro'), [], 'ningún término en el corpus: nada');
});

test('matched nunca supera los términos que la ficha contiene, y la lista es la de la referencia', () => {
  const porId = new Map(FICHAS.map(f => [f.id, f]));
  for (const q of CONSULTAS) {
    const terms = contentTerms(q);
    const real = kiStore.searchLexical(q, 100);
    for (const k of real) {
      const contiene = terminosContenidos(porId.get(k.id), terms);
      assert.ok(k.matched <= contiene, `«${q}»: ${k.id} declara ${k.matched} términos y contiene ${contiene}`);
      assert.ok(contiene > 0, `«${q}»: ${k.id} está en la preselección sin contener ningún término`);
    }
    assert.deepEqual(simplificar(real), referencia(q, 100), `«${q}»: ids, términos casados y puntuación`);
  }
});

/* ─── Lo que la preselección no puede dejar fuera ────────────── */

test('la consulta en plural no pierde las fichas que solo traen el singular (y al revés)', () => {
  // Los candidatos se sacaban de UNA sola variante del término (la de menos fichas): con «kpis»
  // se quedaba con las fichas que dicen «kpis» y descartaba las que solo dicen «kpi».
  assert.deepEqual(ids(kiStore.searchLexical('kpis')), ['kpi-plural', 'kpi-singular']);
  assert.deepEqual(ids(kiStore.searchLexical('kpi')), ['kpi-plural', 'kpi-singular']);
  assert.deepEqual(ids(kiStore.searchLexical('bases')), ['base-plural', 'base-singular']);
  assert.deepEqual(ids(kiStore.searchLexical('base')), ['base-plural', 'base-singular']);
  assert.deepEqual(ids(kiStore.searchLexical('imágenes')), ['imagen-plural', 'imagen-singular']);
  assert.deepEqual(ids(kiStore.searchLexical('imagen')), ['imagen-plural', 'imagen-singular']);
});

test('un término que solo está en el título o en el resumen también entra, y pesa más', () => {
  // Los candidatos salían solo de los cuerpos: una ficha con el término en el título pero no en
  // el cuerpo ni siquiera se puntuaba si otra ficha lo traía en el cuerpo.
  assert.deepEqual(simplificar(kiStore.searchLexical('railway')), [
    { id: 'rrr-railway-en-titulo', matched: 1, score: 3 },
    { id: 'rrr-railway-en-resumen', matched: 1, score: 2 },
    { id: 'rrr-railway-en-cuerpo', matched: 1, score: 1 },
  ]);
});

test('una cifra suelta casa como palabra entera y solo en la ficha que la trae', () => {
  const r = simplificar(kiStore.searchLexical('gpt 5'));
  assert.deepEqual(r[0], { id: 'gpt-cinco', matched: 2, score: 2 });
  assert.deepEqual(r.find(k => k.id === 'gpt-cuatro'), { id: 'gpt-cuatro', matched: 1, score: 0.5 }, '«5» no casa dentro de «15» ni de «50»');
});

test('el cuerpo son todos los artefactos de la ficha, no solo context.md', () => {
  assert.deepEqual(ids(kiStore.searchLexical('orquestador')), ['dos-artefactos']);
});

test('los empates se ordenan por id y se respeta el límite', () => {
  const cinco = kiStore.searchLexical('relleno lorem', 5);
  assert.deepEqual(ids(cinco), ['relleno-01', 'relleno-02', 'relleno-03', 'relleno-04', 'relleno-05']);
  assert.equal(new Set(cinco.map(k => k.score)).size, 1, 'todas empatan');
  assert.equal(kiStore.searchLexical('relleno lorem').length, 30, 'por defecto, 30');
  assert.deepEqual(kiStore.searchLexical('solo de la'), [], 'solo palabras vacías: nada');
});

test('cada resultado lleva los campos de la ficha además de score y matched', () => {
  const [k] = kiStore.searchLexical('railway');
  assert.deepEqual(Object.keys(k).sort(), ['id', 'matched', 'score', 'summary', 'title', 'updatedAt']);
  assert.equal(k.title, 'Despliegue en Railway');
});

/* ─── Paridad entre el índice y la búsqueda sin índice ───────── */

test('searchLexicalScan (regex sobre todo el almacén, sin índice) da exactamente lo mismo', () => {
  // Es el camino al que cae searchLexical si el índice invertido no se puede construir, y la
  // paridad que la optimización P1.4 dio por comprobada sin estarlo.
  for (const q of CONSULTAS) {
    assert.deepEqual(kiStore.searchLexicalScan(q, 100), kiStore.searchLexical(q, 100), `«${q}»`);
    assert.deepEqual(simplificar(kiStore.searchLexicalScan(q, 100)), referencia(q, 100), `«${q}» contra la referencia`);
  }
});

/* ─── Aguas abajo: retrieve() y search_brain ─────────────────── */

test('retrieve(): una palabra que no está en el corpus no tapa el fragmento que sí casa', () => {
  // Con el fallo, las 55 fichas empataban a 2 de 3 y la preselección eran las 30 primeras por
  // id: «zzz-monte» se quedaba fuera y el BM25 no llegaba a ver su fragmento.
  const out = retrieve('altura monte inexistentexyz', { topChunks: 8, maxPerKI: 3 });
  assert.deepEqual([...new Set(out.map(c => c.kiId))], ['zzz-monte']);
  assert.match(out[0].text, /altura del monte Teide/);
});

test('search_brain (servidor MCP real) devuelve ese fragmento', () => {
  const env = {
    ...process.env, HOME, OPENBRAIN_KI_DIR: KDIR, OPENBRAIN_NO_DAEMON: '1',
    // Índice vectorial inexistente: motor solo léxico, sin modelo de embeddings ni daemon.
    OPENBRAIN_VECTOR_INDEX: path.join(HOME, 'no-hay-indice', 'vector-index.json'),
    OPENBRAIN_VECTOR_BIN: path.join(HOME, 'no-hay-indice', 'vector-index.bin'),
  };
  const llamada = (id, query) => JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'search_brain', arguments: { query, format: 'json' } } });
  const srv = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'mcp-ki-server.mjs')], {
    input: llamada(1, 'altura monte inexistentexyz') + '\n' + llamada(2, '¿Cuánto mide el Everest?') + '\n',
    encoding: 'utf8', timeout: 30000, env,
  });
  assert.equal(srv.status, 0, `el servidor debe terminar bien (stderr: ${srv.stderr})`);
  const respuestas = srv.stdout.trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const resultado = (id) => JSON.parse(respuestas.find(r => r.id === id).result.content[0].text);
  assert.equal(resultado(1).engine, 'léxico');
  assert.deepEqual([...new Set(resultado(1).fragments.map(f => f.kiId))], ['zzz-monte']);
  assert.deepEqual([...new Set(resultado(2).fragments.map(f => f.kiId))], ['mmm-carpinteria']);
});

/* ─── Escrituras: el índice no puede quedarse viejo ──────────── */

// Va el último: modifica el almacén.
test('tras createKI y updateKI la preselección ve el texto nuevo', () => {
  const { id } = kiStore.createKI({ title: 'Ficha creada en caliente', summary: 'Alta durante la sesión', content: 'El zafiro aparece solo aquí.' });
  assert.deepEqual(simplificar(kiStore.searchLexical('zafiro esmeralda')), [{ id, matched: 1, score: 0.5 }]);

  kiStore.updateKI(id, { content: 'Ahora el texto habla de esmeralda.' });
  assert.deepEqual(simplificar(kiStore.searchLexical('zafiro esmeralda')), [{ id, matched: 1, score: 0.5 }], 'casa por «esmeralda», ya no por «zafiro»');
  assert.deepEqual(kiStore.searchLexical('zafiro'), [], '«zafiro» ya no está en ninguna ficha');
  assert.deepEqual(ids(kiStore.searchLexical('esmeralda')), [id]);
  // El resto del almacén sigue igual: la ficha nueva no suma términos que no tiene.
  assert.deepEqual(simplificar(kiStore.searchLexical('alfa esmeralda')), [
    { id: 'aaa-solo-alfa', matched: 1, score: 0.5 },
    { id, matched: 1, score: 0.5 },
    { id: 'zzz-alfa-y-beta', matched: 1, score: 0.5 },
  ].sort((a, b) => (a.id < b.id ? -1 : 1)));
});
