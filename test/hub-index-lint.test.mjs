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
