// Tests de scripts/hub-index-lint.mjs (informe de solo lectura de los índices de hub)
// con un almacén temporal de KIs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeHubIndexes, formatMarkdown, hubOfTitle, extractLinks, estadoDate, declaredCount, mastersSection,
  splitAutoBlock, autoBlockDate, findDeclaredCount, headerLine, AUTO_START, AUTO_END, AUTO_ARTIFACT,
} from '../scripts/hub-index-lint.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-09-17T12:00:00Z');

function writeKI(dir, id, meta, body, artifact = 'context.md') {
  fs.mkdirSync(path.join(dir, id, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(dir, id, 'metadata.json'), JSON.stringify(meta));
  if (body !== undefined) fs.writeFileSync(path.join(dir, id, 'artifacts', artifact), body);
}

function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p, 'utf-8') + '|' + fs.statSync(p).mtimeMs;
    }
  };
  walk(dir);
  return out;
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-index-lint-'));
  const index = [
    '# [demo] ÍNDICE del hub — Demo',
    '',
    '> 2026-09-01 · **3 KIs** en el hub · lee esto antes',
    '',
    '## ⭐ Empieza por aquí — los maestros',
    '',
    '- [[demo-maestro]] — maestro vivo',
    '- [[demo-viejo|el viejo]] — maestro sellado',
    '',
    '## 📌 Estado a 2026-09-01',
    '',
    '- [[demo-viejo]] otra vez, [[no-existe]] y [[índice-con-tilde]]',
    '',
  ].join('\n');
  writeKI(dir, 'indice-hub-demo', { title: '[demo] ÍNDICE del hub — Demo', summary: 'Mapa del hub demo', updatedAt: '2026-09-01T00:00:00Z' }, index);
  writeKI(dir, 'demo-maestro', { title: '[demo] Maestro', summary: 'vivo', createdAt: '2026-01-01T00:00:00Z' }, 'x');
  writeKI(dir, 'demo-viejo', { title: '[demo] Viejo', summary: '⚠️ DESFASADO (9-sep-2026): motivo · la verdad en [[demo-maestro]] · antes', createdAt: '2026-01-01T00:00:00Z' }, 'x');
  // NFD en disco, NFC en el enlace: debe resolverse igual
  writeKI(dir, 'índice-con-tilde'.normalize('NFD'), { title: '[demo] Con tilde', summary: 's', createdAt: '2026-02-01T00:00:00Z' }, 'x', 'content.md');
  writeKI(dir, 'demo-nuevo', { title: '[demo] Nuevo sin enlazar', summary: 's', createdAt: '2026-09-10T00:00:00Z' }, 'x');
  writeKI(dir, 'demo-antiguo', { title: '[Demo] Antiguo sin enlazar', summary: 's', created: '2026-03-01T00:00:00Z' }, 'x');
  writeKI(dir, 'demo-nuevo-sellado', { title: '[demo] Nuevo sellado', summary: '⚠️ DESFASADO (15-sep-2026): x', createdAt: '2026-09-15T00:00:00Z' }, 'x');
  writeKI(dir, 'otro-sin-indice', { title: '[huerfano] Algo', summary: 's', createdAt: '2026-09-01T00:00:00Z' }, 'x');
  writeKI(dir, 'sin-prefijo', { title: 'Sin prefijo', summary: 's' }, 'x');
  fs.mkdirSync(path.join(dir, 'carpeta-sin-metadata'));
  return dir;
}

test('utilidades de parseo', () => {
  assert.equal(hubOfTitle('[Simon] algo'), 'simon');
  assert.equal(hubOfTitle('Conv: algo'), null);
  assert.deepEqual(extractLinks('a [[x]] b [[y|alias]] c [[z#sec]]'), ['x', 'y', 'z']);
  assert.equal(estadoDate('## 📌 Estado a 2026-09-09 — por área').raw, '2026-09-09');
  assert.equal(estadoDate('## Estado a 17-sep-2026').time, Date.UTC(2026, 8, 17));
  assert.equal(estadoDate('Estado a 2026-09-09 fuera de encabezado'), null);
  assert.equal(declaredCount('# t\n\n> 9-sep · **1.156 KIs** en el hub'), 1156);
  assert.equal(declaredCount('# t\n\nsin cabecera'), null);
  assert.match(mastersSection('## ⭐ M\n- [[a]]\n## Otro\n- [[b]]'), /\[\[a\]\]/);
  assert.doesNotMatch(mastersSection('## ⭐ M\n- [[a]]\n## Otro\n- [[b]]'), /\[\[b\]\]/);
});

test('analyzeHubIndexes: cobertura, recientes, rotos, maestros sellados y desfase', () => {
  const dir = fixture();
  try {
    const before = snapshot(dir);
    const res = analyzeHubIndexes(dir, { now: NOW, days: 30, staleDays: 7, maxKb: 60 });
    assert.deepEqual(snapshot(dir), before, 'no debe escribir nada en el almacén');

    assert.equal(res.reports.length, 1);
    const r = res.reports[0];
    assert.equal(r.hub, 'demo');
    assert.equal(r.artifact, 'context.md');
    assert.equal(r.hubCount, 6);
    assert.deepEqual(r.coverage, { linked: 3, total: 6, pct: 50 });
    assert.equal(r.missingCount, 3);
    // Solo el reciente y NO sellado; el antiguo (campo «created») queda fuera por fecha
    assert.deepEqual(r.recentMissing.map((k) => k.id), ['demo-nuevo']);
    assert.equal(r.recentMissing[0].createdAt, '2026-09-10');
    assert.deepEqual(r.brokenLinks, ['no-existe']);
    assert.deepEqual(r.sealedMasters, ['demo-viejo']);
    assert.equal(r.sealedLinked, 1);
    assert.equal(r.estado, '2026-09-01');
    assert.equal(r.estadoAgeDays, 16);
    assert.equal(r.declaredCount, 3);
    assert.ok(r.staleReasons.some((s) => s.includes('16 días')));
    assert.ok(r.staleReasons.some((s) => s.includes('la cabecera dice 3 KIs y el hub tiene 6')));
    assert.ok(r.staleReasons.some((s) => s.includes('1 enlaces rotos')));
    assert.deepEqual(res.hubsWithoutIndex, { huerfano: 1 });

    const md = formatMarkdown(res);
    assert.match(md, /\| demo \| 3\/6 \(50 %\) \| 1 \| 1 \| 1 \|/);
    assert.match(md, /Enlaces rotos: \[\[no-existe\]\]/);
    assert.match(md, /\[huerfano\] 1/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('analyzeHubIndexes: índice al día y almacén inexistente', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-index-lint-'));
  try {
    writeKI(dir, 'indice-hub-ok', { title: '[ok] ÍNDICE', summary: 's' },
      '# [ok] ÍNDICE\n\n> 2026-09-16 · 2 KIs\n\n## ⭐ Maestros\n- [[ok-a]]\n\n## Estado a 2026-09-16\n');
    writeKI(dir, 'ok-a', { title: '[ok] A', summary: 's', createdAt: '2026-09-16T00:00:00Z' }, 'x');
    const r = analyzeHubIndexes(dir, { now: NOW }).reports[0];
    assert.deepEqual(r.staleReasons, []);
    assert.equal(r.coverage.pct, 100);
    assert.match(formatMarkdown(analyzeHubIndexes(dir, { now: NOW })), /- Al día/);
    assert.deepEqual(analyzeHubIndexes(path.join(dir, 'no-hay'), { now: NOW }).reports, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: --json, errores de opciones y almacén inexistente', () => {
  const dir = fixture();
  try {
    const script = path.join(ROOT, 'scripts', 'hub-index-lint.mjs');
    const ok = spawnSync(process.execPath, [script, '--dir', dir, '--now', '2026-09-17', '--json'], { encoding: 'utf-8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).reports[0].hub, 'demo');
    const md = spawnSync(process.execPath, [script, '--dir', dir], { encoding: 'utf-8' });
    assert.equal(md.status, 0);
    assert.match(md.stdout, /^# Índices de hub/);
    const bad = spawnSync(process.execPath, [script, '--days', 'x'], { encoding: 'utf-8' });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /--days necesita un número/);
    const unknown = spawnSync(process.execPath, [script, '--borrar'], { encoding: 'utf-8' });
    assert.equal(unknown.status, 2);
    const missing = spawnSync(process.execPath, [script, '--dir', path.join(dir, 'no-hay')], { encoding: 'utf-8' });
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /No existe el almacén/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ── Parte automática de los índices (fase 3.1): bloque entre marcadores + auto-sin-enlazar.md ── */

// Bloque como el que escribe scripts/hub-index-gen.mjs, hecho a mano para no depender de él.
function bloque(fecha, lineas = []) {
  return [AUTO_START, '', `## 🤖 Mantenido automáticamente — ${fecha}`, '', ...lineas, '', AUTO_END].join('\n');
}

// Hub «ok» con 3 fichas: una enlazada a mano, otra en el bloque y otra solo en el artefacto.
function fixtureAuto({ fechaBloque = '2026-09-16', cabecera = '4 KIs', extra = '' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-index-lint-'));
  const index = [
    '# [ok] ÍNDICE',
    '',
    `> 2026-07-01 · ${cabecera}`,
    '',
    '## ⭐ Maestros',
    '- [[ok-a]]',
    '',
    '## Estado a 2026-07-01',
    extra,
    bloque(fechaBloque, ['- [[ok-b]] — [ok] B (2026-09-10)']),
    '',
  ].join('\n');
  writeKI(dir, 'indice-hub-ok', { title: '[ok] ÍNDICE', summary: 's' }, index);
  fs.writeFileSync(path.join(dir, 'indice-hub-ok', 'artifacts', AUTO_ARTIFACT), '# lista\n\n- [[ok-b]] — [ok] B\n- [[ok-c]] — [ok] C\n');
  writeKI(dir, 'ok-a', { title: '[ok] A', summary: 's', createdAt: '2026-01-01T00:00:00Z' }, 'x');
  writeKI(dir, 'ok-b', { title: '[ok] B', summary: 's', createdAt: '2026-09-10T00:00:00Z' }, 'x');
  writeKI(dir, 'ok-c', { title: '[ok] C', summary: 's', createdAt: '2026-02-01T00:00:00Z' }, 'x');
  return dir;
}

test('splitAutoBlock, autoBlockDate, headerLine y findDeclaredCount', () => {
  const sin = '# t\n\ntexto\n';
  assert.deepEqual(splitAutoBlock(sin), { state: 'none', before: sin, block: '', after: '', curated: sin });
  assert.equal(splitAutoBlock(undefined).state, 'none');

  const b = bloque('2026-09-16', ['- [[x]]']);
  const con = `antes\n${b}\ndespués`;
  const partes = splitAutoBlock(con);
  assert.deepEqual(partes, { state: 'ok', before: 'antes\n', block: b, after: '\ndespués', curated: 'antes\n\ndespués' });
  assert.equal(partes.before + partes.block + partes.after, con, 'las tres partes recomponen el texto exacto');

  // Con CRLF el «\r» del final del marcador queda fuera del bloque; con sangría, dentro.
  const crlf = splitAutoBlock(`a\r\n  ${AUTO_START}\r\nx\r\n${AUTO_END}\r\nz`);
  assert.deepEqual([crlf.state, crlf.before, crlf.block, crlf.after], ['ok', 'a\r\n', `  ${AUTO_START}\r\nx\r\n${AUTO_END}`, '\r\nz']);

  // Marcadores sueltos, repetidos o al revés: todo se trata como curado.
  for (const roto of [`a\n${AUTO_START}\nb`, `a\n${AUTO_END}\nb`, `${b}\n${b}`, `${AUTO_END}\nx\n${AUTO_START}`, `${AUTO_START}\n${AUTO_START}\n${AUTO_END}`]) {
    assert.deepEqual(splitAutoBlock(roto), { state: 'corrupt', before: roto, block: '', after: '', curated: roto });
  }
  // Citados dentro de una frase no abren ni cierran nada.
  assert.equal(splitAutoBlock(`el bloque va entre \`${AUTO_START}\` y \`${AUTO_END}\`.`).state, 'none');

  assert.deepEqual(autoBlockDate(b), { raw: '2026-09-16', time: Date.UTC(2026, 8, 16) });
  assert.equal(autoBlockDate(`${AUTO_START}\n## Sin fecha\n### Otra 2026-09-16\n${AUTO_END}`), null, 'manda el primer «## »');
  assert.equal(autoBlockDate(`${AUTO_START}\n## Mes imposible — 2026-13-40\n${AUTO_END}`), null);
  assert.equal(autoBlockDate(''), null);
  assert.equal(autoBlockDate(null), null);

  assert.deepEqual(headerLine('# t\r\n\r\n> cita\r\nmás'), { from: 7, to: 13, text: '> cita' });
  assert.equal(headerLine('# sin cita'), null);
  assert.deepEqual(findDeclaredCount('> 9-sep · **1.156 KIs** y 3 KIs más'), { start: 12, end: 17, raw: '1.156', value: 1156 });
  assert.deepEqual(findDeclaredCount('156 **KIs**'), { start: 0, end: 3, raw: '156', value: 156 });
  assert.equal(findDeclaredCount('los KIs del hub, sin número'), null);
  assert.equal(findDeclaredCount('a 12 34 KIs').value, 34);
  assert.equal(declaredCount('# t\n\n> sin recuento\n> 7 KIs en la segunda línea de la cita'), null, 'solo cuenta la primera línea «>»');
});

test('extractLinks: mismo resultado que la expresión regular original, en tiempo lineal', () => {
  const original = (text) => [...String(text).matchAll(/\[\[([^\]|#\n]+)(?:[|#][^\]\n]*)?\]\]/g)].map((m) => m[1].trim().normalize('NFC'));
  const casos = [
    '', '[[a]]', 'x [[a|alias]] y [[b#sec]] z [[c]]', '[[]]', '[[|x]]', '[[#x]]', '[[a]', '[[a]]]', '[[[a]]', '[[[[a]]]]',
    '[[a\nb]]', '[[a|b\nc]]', '[[a|b]c]]', '[[a]b]]', '[[ a ]]', '[[|b[[c]]', '[[|[[|[[d]]', '[[a|b[[c]]', '[[a#b|c]]',
    'x]] [[a]] ]] [[b]]', '[[a]][[b]]', '[[a|]]', '[[a#]]', '[[ ]]', '[[a\r\n]]', '[[cafe\u{301}]]', ']][[', '[[a|b|c#d]]',
  ];
  // Generador congruencial: mismas cadenas en cada ejecución.
  let semilla = 20261122;
  const azar = (n) => { semilla = (semilla * 1103515245 + 12345) % 2147483648; return semilla % n; };
  const alfabeto = ['[', '[', ']', ']', '|', '#', '\n', 'a', 'b', ' ', 'é'];
  for (let i = 0; i < 20000; i++) {
    let s = '';
    for (let j = azar(28); j > 0; j--) s += alfabeto[azar(alfabeto.length)];
    casos.push(s);
  }
  for (const caso of casos) assert.deepEqual(extractLinks(caso), original(caso), JSON.stringify(caso));

  // Entradas que con la expresión original tardaban minutos (retroceso cuadrático).
  const inicio = Date.now();
  assert.deepEqual(extractLinks('['.repeat(300000)), []);
  assert.deepEqual(extractLinks(`${'[[|'.repeat(100000)}]]`), []);
  assert.deepEqual(extractLinks(`${'[[a|'.repeat(100000)}]]`), ['a']);
  assert.equal(extractLinks('x]] '.repeat(100000)).length, 0);
  assert.equal(declaredCount(`# t\n> ${'1'.repeat(300000)}`), null);
  assert.equal(declaredCount(`# t\n> ${'1 '.repeat(150000)}KIs`), 1);
  assert.ok(Date.now() - inicio < 3000, `demasiado lento: ${Date.now() - inicio} ms`);
});

test('con bloque automático reciente y todo cubierto: al día, y la narrativa vieja es solo un aviso', () => {
  const dir = fixtureAuto();
  try {
    const before = snapshot(dir);
    const res = analyzeHubIndexes(dir, { now: NOW });
    assert.deepEqual(snapshot(dir), before, 'sigue sin escribir nada');
    const r = res.reports[0];
    assert.deepEqual(r.staleReasons, []);
    assert.equal(r.upToDate, true);
    // Cuenta como enlazado lo curado, lo del bloque y lo del artefacto, y dice cuánto hay en cada sitio.
    assert.deepEqual(r.coverage, { linked: 3, total: 3, pct: 100 });
    assert.deepEqual(r.coverageDetail, { curated: 1, autoOnly: 2, outside: 0 });
    assert.equal(r.missingCount, 0);
    assert.deepEqual(r.recentMissing, []);
    assert.equal(r.auto.artifactBytes > 0, true);
    assert.deepEqual({ ...r.auto, artifactBytes: null }, { block: true, corrupt: false, date: '2026-09-16', ageDays: 1, fresh: true, artifact: true, artifactBytes: null });
    assert.deepEqual([r.estado, r.estadoAgeDays, r.narrativeAgeDays, r.declaredCount], ['2026-07-01', 78, 78, 4]);
    assert.deepEqual(r.warnings, ['narrativa de hace 78 días (> 45)']);
    assert.equal(res.narrativeDays, 45);

    const md = formatMarkdown(res);
    assert.match(md, /\| ok \| 3\/3 \(100 %\) \| 0 \| 0 \| 0 \| 0 KB \| 2026-07-01 \(78 d\) \| 4 \/ 3 \| 1 \+ 2 \| 2026-09-16 \(1 d\) \|/);
    assert.match(md, /- Al día/);
    assert.match(md, /- Cobertura: 1 enlazadas en la parte curada \+ 2 solo en el automático; 0 fuera/);
    assert.match(md, /- Bloque automático: del 2026-09-16 \(hace 1 días\) · artefacto auto-sin-enlazar\.md: sí/);
    assert.match(md, /- Narrativa: «Estado a 2026-07-01», de hace 78 días/);
    assert.match(md, /- Avisos: narrativa de hace 78 días \(> 45\)/);

    // El umbral del aviso se puede mover, y un informe antiguo (sin los campos nuevos) se sigue pintando.
    assert.deepEqual(analyzeHubIndexes(dir, { now: NOW, narrativeDays: 90 }).reports[0].warnings, []);
    const antiguo = { ...res, narrativeDays: undefined, reports: res.reports.map((x) => ({ ...x, auto: undefined, coverageDetail: undefined, warnings: undefined })) };
    assert.match(formatMarkdown(antiguo), /\| ok \| 3\/3 \(100 %\) \|.*\| — \| — \|/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bloque automático viejo o sin fecha: desfasado, y la narrativa vuelve a contar', () => {
  const viejo = fixtureAuto({ fechaBloque: '2026-09-01' });
  const sinFecha = fixtureAuto({ fechaBloque: 'pendiente' });
  try {
    let r = analyzeHubIndexes(viejo, { now: NOW }).reports[0];
    assert.deepEqual(r.staleReasons, [
      'bloque automático del 2026-09-01 tiene 16 días (> 7)',
      '«Estado a 2026-07-01» tiene 78 días (> 7)',
    ]);
    assert.equal(r.upToDate, false);
    assert.deepEqual([r.auto.block, r.auto.fresh, r.auto.ageDays], [true, false, 16]);
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.coverage, { linked: 3, total: 3, pct: 100 }, 'la cobertura no depende de la fecha');
    // Con un margen mayor, el mismo bloque vale.
    assert.deepEqual(analyzeHubIndexes(viejo, { now: NOW, staleDays: 30 }).reports[0].staleReasons, []);
    // Un bloque con fecha de «mañana» (otra zona horaria) no da edades negativas.
    assert.equal(analyzeHubIndexes(viejo, { now: Date.parse('2026-08-31T23:00:00Z') }).reports[0].auto.ageDays, 0);

    r = analyzeHubIndexes(sinFecha, { now: NOW }).reports[0];
    assert.ok(r.staleReasons.includes('bloque automático sin fecha'));
    assert.deepEqual([r.auto.block, r.auto.date, r.auto.ageDays, r.auto.fresh], [true, null, null, false]);
    assert.match(formatMarkdown(analyzeHubIndexes(sinFecha, { now: NOW })), /\| sin fecha \|/);
  } finally {
    fs.rmSync(viejo, { recursive: true, force: true });
    fs.rmSync(sinFecha, { recursive: true, force: true });
  }
});

test('con bloque reciente: fichas fuera de (curado ∪ automático), tamaño y enlaces rotos siguen siendo motivo', () => {
  const dir = fixtureAuto({ cabecera: '6 KIs' });
  try {
    writeKI(dir, 'ok-d', { title: '[ok] D reciente', summary: 's', createdAt: '2026-09-12T00:00:00Z' }, 'x');
    writeKI(dir, 'ok-e', { title: '[ok] E antigua', summary: 's', createdAt: '2026-01-01T00:00:00Z' }, 'x');
    let r = analyzeHubIndexes(dir, { now: NOW }).reports[0];
    assert.deepEqual(r.staleReasons, ['2 fichas fuera del índice (ni en la parte curada ni en el automático), 1 de ellas recientes']);
    assert.deepEqual(r.coverageDetail, { curated: 1, autoOnly: 2, outside: 2 });
    assert.deepEqual(r.coverage, { linked: 3, total: 5, pct: 60 });
    assert.equal(r.missingCount, 2);
    assert.deepEqual(r.recentMissing.map((k) => k.id), ['ok-d']);
    assert.match(formatMarkdown(analyzeHubIndexes(dir, { now: NOW })), /- KIs recientes sin enlazar \(1\):\n {2}- 2026-09-12 \[\[ok-d\]\] \[ok\] D reciente/);

    // El tamaño se mide sobre context.md entero (bloque incluido) y sigue siendo motivo.
    r = analyzeHubIndexes(dir, { now: NOW, maxKb: 0.1 }).reports[0];
    assert.ok(r.staleReasons.some((s) => /^tamaño \d+ KB \(> 0\.1 KB\)$/.test(s)));
    assert.equal(r.bytes, fs.statSync(path.join(dir, 'indice-hub-ok', 'artifacts', 'context.md')).size);

    // Un enlace del automático a una ficha que ya no existe es un enlace roto: toca pasar el generador.
    fs.rmSync(path.join(dir, 'ok-c'), { recursive: true });
    r = analyzeHubIndexes(dir, { now: NOW }).reports[0];
    assert.deepEqual(r.brokenLinks, ['ok-c']);
    assert.ok(r.staleReasons.includes('1 enlaces rotos'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sin bloque automático todo sigue como antes, aunque exista el artefacto', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-index-lint-'));
  try {
    writeKI(dir, 'indice-hub-ok', { title: '[ok] ÍNDICE', summary: 's' },
      '# [ok] ÍNDICE\n\n> 2026-07-01 · 4 KIs\n\n## ⭐ Maestros\n- [[ok-a]]\n\n## Estado a 2026-07-01\n');
    const lista = '- [[ok-b]] — [ok] B\n';
    fs.writeFileSync(path.join(dir, 'indice-hub-ok', 'artifacts', AUTO_ARTIFACT), lista);
    writeKI(dir, 'ok-a', { title: '[ok] A', summary: 's', createdAt: '2026-01-01T00:00:00Z' }, 'x');
    writeKI(dir, 'ok-b', { title: '[ok] B', summary: 's', createdAt: '2026-09-10T00:00:00Z' }, 'x');
    writeKI(dir, 'ok-c', { title: '[ok] C', summary: 's', createdAt: '2026-09-11T00:00:00Z' }, 'x');
    const r = analyzeHubIndexes(dir, { now: NOW }).reports[0];
    assert.deepEqual(r.auto, { block: false, corrupt: false, date: null, ageDays: null, fresh: false, artifact: true, artifactBytes: Buffer.byteLength(lista) });
    // El artefacto cuenta para la cobertura; la frescura la marca el «Estado a», como siempre.
    assert.deepEqual(r.coverage, { linked: 2, total: 3, pct: 66.7 });
    assert.deepEqual(r.coverageDetail, { curated: 1, autoOnly: 1, outside: 1 });
    assert.deepEqual(r.staleReasons, ['«Estado a 2026-07-01» tiene 78 días (> 7)', '1 KIs recientes sin enlazar']);
    assert.deepEqual(r.warnings, []);
    assert.match(formatMarkdown(analyzeHubIndexes(dir, { now: NOW })), /- Bloque automático: no hay · artefacto auto-sin-enlazar\.md: sí/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('marcadores corruptos y artefactos ilegibles: lo dice sin lanzar', () => {
  const dir = fixtureAuto();
  try {
    const ctx = path.join(dir, 'indice-hub-ok', 'artifacts', 'context.md');
    const sano = fs.readFileSync(ctx, 'utf-8');
    fs.writeFileSync(ctx, sano.replace(AUTO_END, ''));
    let res = analyzeHubIndexes(dir, { now: NOW });
    let r = res.reports[0];
    assert.ok(r.staleReasons.includes('marcadores del bloque automático corruptos (sueltos, repetidos o al revés)'));
    assert.ok(r.staleReasons.includes('«Estado a 2026-07-01» tiene 78 días (> 7)'), 'sin bloque válido manda la narrativa');
    assert.deepEqual([r.auto.block, r.auto.corrupt, r.auto.fresh], [false, true, false]);
    // Lo que queda entre marcadores rotos se trata como curado: sus enlaces cuentan.
    assert.deepEqual(r.coverageDetail, { curated: 2, autoOnly: 1, outside: 0 });
    assert.match(formatMarkdown(res), /\| corrupto \|/);
    assert.match(formatMarkdown(res), /- Bloque automático: marcadores corruptos/);

    // El artefacto principal es una carpeta, o es enorme: motivo de desfase, no excepción.
    fs.rmSync(ctx);
    fs.mkdirSync(ctx);
    r = analyzeHubIndexes(dir, { now: NOW }).reports[0];
    assert.ok(r.staleReasons.includes('artefacto principal no analizado: no es un fichero'));
    assert.equal(r.artifact, 'context.md');
    fs.rmdirSync(ctx);
    fs.writeFileSync(ctx, `${sano}\n${'relleno '.repeat(600000)}`);
    r = analyzeHubIndexes(dir, { now: NOW }).reports[0];
    assert.ok(r.staleReasons.some((s) => s.startsWith('artefacto principal no analizado: demasiado grande')));
    assert.ok(r.bytes > 4 * 1024 * 1024);
    // metadata.json que no es un objeto: se ignora o se lee sin romper.
    fs.writeFileSync(path.join(dir, 'ok-a', 'metadata.json'), '[1, 2, 3]');
    fs.writeFileSync(path.join(dir, 'ok-b', 'metadata.json'), '"solo un texto"');
    fs.writeFileSync(path.join(dir, 'ok-c', 'metadata.json'), '{ json roto');
    assert.equal(analyzeHubIndexes(dir, { now: NOW }).reports[0].hubCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('metadatos retorcidos y fechas imposibles: nada lanza', () => {
  const dir = fixtureAuto();
  try {
    // JSON válido pero hostil: String() lanza con un objeto cuyo toString no es una función.
    fs.writeFileSync(path.join(dir, 'ok-a', 'metadata.json'), JSON.stringify({ title: { toString: 1 }, summary: { toString: 2, valueOf: 3 }, createdAt: { toString: 1 } }));
    fs.writeFileSync(path.join(dir, 'ok-b', 'metadata.json'), JSON.stringify({ title: '[ok] B', summary: 7, createdAt: 20260910, updatedAt: { x: 1 } }));
    const res = analyzeHubIndexes(dir, { now: NaN, days: 'x', staleDays: null, maxKb: undefined });
    assert.ok(Number.isFinite(Date.parse(res.generatedAt)));
    assert.equal(res.reports.length, 1);
    assert.equal(res.reports[0].hubCount, 2, 'ok-a se queda sin hub; ok-b y ok-c siguen');
    assert.deepEqual(res.reports[0].recentMissing, []);
    assert.equal(typeof formatMarkdown(res), 'string');
    assert.equal(hubOfTitle({ toString: 1 }), null);
    assert.deepEqual(extractLinks({ toString: 1 }), []);
    assert.equal(mastersSection({ toString: 1 }), '');
    assert.equal(estadoDate({ toString: 1 }), null);
    assert.equal(declaredCount({ toString: 1 }), null);
    assert.equal(splitAutoBlock({ toString: 1 }).state, 'none');
    assert.equal(autoBlockDate({ toString: 1 }), null);
    assert.equal(findDeclaredCount({ toString: 1 }), null);
    assert.equal(headerLine(null), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: --narrative-days', () => {
  const dir = fixtureAuto();
  try {
    const script = path.join(ROOT, 'scripts', 'hub-index-lint.mjs');
    const run = (...args) => spawnSync(process.execPath, [script, '--dir', dir, '--now', '2026-09-17T12:00:00Z', ...args], { encoding: 'utf-8' });
    const json = JSON.parse(run('--json').stdout);
    assert.deepEqual(json.reports[0].warnings, ['narrativa de hace 78 días (> 45)']);
    assert.equal(json.reports[0].upToDate, true);
    assert.deepEqual(JSON.parse(run('--json', '--narrative-days', '100').stdout).reports[0].warnings, []);
    assert.match(run('--narrative-days', '60').stdout, /narrativa vieja > 60 días/);
    const bad = run('--narrative-days', '-1');
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /--narrative-days necesita un número/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('un maestro sellado enlazado con aviso (⚠️ en su línea) no desfasa el índice; sin aviso, sí', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-lint-aviso-'));
  const ki = (id, title, summary, cuerpo) => {
    fs.mkdirSync(path.join(dir, id, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(dir, id, 'metadata.json'), JSON.stringify({ title, summary, createdAt: '2026-01-01T00:00:00Z' }));
    fs.writeFileSync(path.join(dir, id, 'artifacts', 'context.md'), cuerpo);
  };
  ki('demo-viejo', '[demo] Viejo', '⚠️ DESFASADO (1-ene-2026): la verdad en [[demo-nuevo]]', 'x');
  ki('demo-nuevo', '[demo] Nuevo', 'vigente', 'x');
  const indice = (linea) => ki('indice-hub-demo', '[demo] ÍNDICE', 'i', `# [demo]\n\n## ⭐ Empieza por aquí\n${linea}\n- [[demo-nuevo]] — vigente\n\n## 📌 Estado a 2026-11-29\n- ok\n`);
  const now = Date.parse('2026-11-29T12:00:00Z');
  indice('- [[demo-viejo]] — referencia histórica');
  let r = analyzeHubIndexes(dir, { now }).reports[0];
  assert.deepEqual(r.sealedMastersUnwarned, ['demo-viejo']);
  assert.ok(r.staleReasons.some((m) => /1 maestros sellados sin aviso/.test(m)));
  indice('- [[demo-viejo]] — referencia histórica. ⚠️ Desfasada: la vigente es [[demo-nuevo]].');
  r = analyzeHubIndexes(dir, { now }).reports[0];
  assert.deepEqual(r.sealedMasters, ['demo-viejo'], 'se sigue informando');
  assert.deepEqual(r.sealedMastersUnwarned, []);
  assert.ok(!r.staleReasons.some((m) => /sellados/.test(m)));
  fs.rmSync(dir, { recursive: true, force: true });
});
