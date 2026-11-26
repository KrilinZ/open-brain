// abrir_proyecto: el resumen de arranque de un proyecto (lib/norma/proyecto.mjs).
// Lo inyecta el hook al empezar la sesión, así que lo que importa es que quepa en su tope,
// que no enseñe credenciales y que nunca lance.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { abrirProyecto } from '../lib/norma/proyecto.mjs';
import { registrar } from '../lib/norma/bitacora.mjs';

const AHORA = new Date('2026-11-26T10:00:00Z');
const PROYECTO = { id: 'panel-ejemplo', nombre: 'Panel Ejemplo', hub: 'demo', maestro: 'demo-maestro', conocido: true };

function almacen(t, { conIndice = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norma-proyecto-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ki = (id, titulo, cuerpo) => {
    fs.mkdirSync(path.join(dir, id, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(dir, id, 'metadata.json'), JSON.stringify({ title: titulo, summary: 'x' }));
    fs.writeFileSync(path.join(dir, id, 'artifacts', 'context.md'), cuerpo);
  };
  ki('demo-maestro', '[demo] Maestro', '# Maestro\n');
  if (conIndice) ki('indice-hub-demo', '[demo] ÍNDICE del hub', '# [demo] ÍNDICE\n\n> Hub demo · 3 KIs\n\n## ⭐ Empieza por aquí\n- [[demo-maestro]] — **Maestro** · la ficha central\n- [[no-existe]] — enlace roto\n\n## 📌 Estado a 2026-09-09\n- todo bien\n');
  return dir;
}

test('sin bitácora: cabecera, por dónde empezar con los maestros del índice y la norma al final', (t) => {
  const dirKIs = almacen(t);
  const r = abrirProyecto({ proyecto: PROYECTO }, { dirKIs, ahora: AHORA });
  assert.match(r.texto, /^# Panel Ejemplo \(hub demo\) — estado a 2026-11-26\n/);
  assert.match(r.texto, /Índice del hub: \[\[indice-hub-demo\]\]/);
  assert.match(r.texto, /Ficha maestra: \[\[demo-maestro\]\]/);
  assert.match(r.texto, /## Por dónde empezar/);
  assert.match(r.texto, /estado a 2026-09-09/);
  assert.match(r.texto, /\[\[demo-maestro\]\] — \*\*Maestro\*\*/);
  assert.match(r.texto, /Norma: antes de tocar nada busca en el Brain[^\n]*registrar\(proyecto="panel-ejemplo"/);
  assert.equal(r.kiBitacora, null);
  assert.equal(r.indiceHub, 'indice-hub-demo');
  assert.equal(r.truncado, false);
});

test('con bitácora: reglas, pendientes abiertos (sin los resueltos) y últimas entradas', (t) => {
  const dirKIs = almacen(t);
  registrar({ proyecto: PROYECTO, titulo: 'Primera tarea', hecho: ['Montado el panel'], pendiente: ['Subir a producción', 'Avisar al cliente'], fallos: ['Se rompió el build → lanzar tests antes'], sesion: 's1' }, { dirKIs, ahora: new Date('2026-11-25T09:00:00Z') });
  registrar({ proyecto: PROYECTO, titulo: 'Segunda tarea', hecho: ['Subido'], resueltos: ['p-1'], sesion: 's2' }, { dirKIs, ahora: new Date('2026-11-26T09:00:00Z') });
  const r = abrirProyecto({ proyecto: PROYECTO }, { dirKIs, ahora: AHORA });
  assert.equal(r.kiBitacora, 'bitacora-panel-ejemplo');
  assert.match(r.texto, /## Reglas vigentes\n- lanzar tests antes/);
  assert.match(r.texto, /## Pendientes abiertos\n- \[p-2\] Avisar al cliente/);
  assert.doesNotMatch(r.texto, /\[p-1\]/, 'lo resuelto no sale como pendiente');
  assert.match(r.texto, /## Últimas entradas\n- 2026-11-26 · Segunda tarea — Subido\n- 2026-11-25 · Primera tarea — Montado el panel/);
  assert.equal(r.abiertos, 1);
  assert.equal(r.reglas, 1);
  assert.equal(r.entradas, 2);
});

test('respeta el tope de caracteres aunque haya cientos de pendientes largos', (t) => {
  const dirKIs = almacen(t);
  for (let i = 0; i < 12; i++) {
    registrar({ proyecto: PROYECTO, titulo: `Tarea ${i}`, hecho: ['hecho '.repeat(40)], pendiente: Array.from({ length: 18 }, (_, j) => `pendiente ${i}-${j} ${'largo '.repeat(30)}`), fallos: [`fallo ${i} → regla ${i} ${'x'.repeat(300)}`], sesion: `s${i}` }, { dirKIs, ahora: new Date(Date.UTC(2026, 10, 10 + i, 9)) });
  }
  for (const max of [2000, 1500, 600]) {
    const r = abrirProyecto({ proyecto: PROYECTO }, { dirKIs, ahora: AHORA, maxCaracteres: max });
    assert.ok(r.texto.length <= max, `${r.texto.length} > ${max}`);
    assert.match(r.texto, /^# Panel Ejemplo/, 'la cabecera no se pierde');
    assert.match(r.texto, /Norma: /, 'la norma no se pierde');
  }
});

test('proyecto desconocido o sin nada en el Brain: texto corto con la norma', (t) => {
  const dirKIs = almacen(t, { conIndice: false });
  const r = abrirProyecto({ proyecto: { id: 'otro', nombre: 'Otro', hub: null, conocido: false } }, { dirKIs, ahora: AHORA });
  assert.match(r.texto, /Proyecto desconocido para el Brain/);
  assert.match(r.texto, /registrar\(proyecto="otro"/);
  assert.equal(r.kiBitacora, null);
  assert.equal(r.indiceHub, null);
});

test('no enseña credenciales que hubiera en el índice', (t) => {
  const dirKIs = almacen(t);
  fs.appendFileSync(path.join(dirKIs, 'indice-hub-demo', 'artifacts', 'context.md'), '');
  fs.writeFileSync(path.join(dirKIs, 'indice-hub-demo', 'artifacts', 'context.md'), '# [demo]\n\n## ⭐ Empieza por aquí\n- [[demo-maestro]] — Token: `abc123def456ghi789jkl012` del panel\n');
  const r = abrirProyecto({ proyecto: PROYECTO }, { dirKIs, ahora: AHORA });
  assert.doesNotMatch(r.texto, /abc123def456ghi789jkl012/);
});

test('nunca lanza con entradas rotas', () => {
  for (const entrada of [undefined, null, {}, { proyecto: null }, { proyecto: 'texto' }, { proyecto: { id: '../../x' } }]) {
    for (const opciones of [undefined, {}, { dirKIs: '/no/existe' }, { dirKIs: 7 }]) {
      const r = abrirProyecto(entrada, opciones);
      assert.equal(typeof r.texto, 'string');
    }
  }
});
