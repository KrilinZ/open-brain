import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { enlazar } from '../scripts/motor-instalar.mjs';
import { revisarMotor } from '../scripts/norma/doctor.mjs';

function casa(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-motor-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const motor = path.join(home, '.openbrain', 'motor');
  fs.mkdirSync(path.join(motor, 'scripts', 'norma'), { recursive: true });
  for (const f of ['scripts/norma/hook.mjs', 'scripts/mcp-ki-server.mjs', 'scripts/brain-route.mjs']) fs.writeFileSync(path.join(motor, f), '');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  return { home, motor };
}

test('enlazar: apunta hooks y MCP a la copia instalada, venga la ruta del Escritorio o del externo', (t) => {
  const { home, motor } = casa(t);
  const viejo = '/Users/alguien/Desktop/PROYECTOS /OpenBrain';
  const settings = { hooks: {
    Stop: [{ hooks: [{ type: 'command', command: `node "${viejo}/scripts/norma/hook.mjs" parar` }] }],
    UserPromptSubmit: [{ hooks: [{ type: 'command', command: `node "/Volumes/EXTERNO/PROYECTOS/OpenBrain/scripts/brain-route.mjs"` }, { type: 'command', command: 'otra-cosa --sin-tocar' }] }],
  } };
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify(settings));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'open-brain': { command: 'node', args: [`${viejo}/scripts/mcp-ki-server.mjs`] }, otro: { command: 'node', args: ['/Users/alguien/otro/scripts/x.mjs'] } } }));

  const simulado = enlazar({ destino: motor, home, simular: true });
  assert.deepEqual(simulado.map((h) => h.cambios), [2, 1]);
  assert.match(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'), /Desktop/, 'simular no escribe');

  const hechos = enlazar({ destino: motor, home });
  assert.deepEqual(hechos.map((h) => h.cambios), [2, 1]);
  const s = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'settings.json'), 'utf8'));
  assert.equal(s.hooks.Stop[0].hooks[0].command, `node "${motor}/scripts/norma/hook.mjs" parar`);
  assert.equal(s.hooks.UserPromptSubmit[0].hooks[0].command, `node "${motor}/scripts/brain-route.mjs"`);
  assert.equal(s.hooks.UserPromptSubmit[0].hooks[1].command, 'otra-cosa --sin-tocar');
  const c = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
  assert.deepEqual(c.mcpServers['open-brain'].args, [`${motor}/scripts/mcp-ki-server.mjs`]);
  assert.deepEqual(c.mcpServers.otro.args, ['/Users/alguien/otro/scripts/x.mjs'], 'lo que no es de OpenBrain no se toca');
  for (const h of hechos) assert.ok(fs.existsSync(h.copia), 'queda copia de cada fichero tocado');
  assert.deepEqual(enlazar({ destino: motor, home }).map((h) => h.cambios), [0, 0], 'repetirlo no cambia nada');
});

test('enlazar: no apunta a un fichero que la copia instalada no tiene', (t) => {
  const { home, motor } = casa(t);
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "/Volumes/X/OpenBrain/scripts/no-existe.mjs"' }] }] } }));
  assert.deepEqual(enlazar({ destino: motor, home }).map((h) => h.cambios), [0]);
});

test('doctor: avisa si los hooks corren desde un disco externo; calla con el motor instalado', () => {
  const con = (ruta) => ({ hooks: { Stop: [{ hooks: [{ type: 'command', command: `node "${ruta}/scripts/norma/hook.mjs" parar` }] }] } });
  assert.match(revisarMotor(con('/Volumes/EXTERNO/PROYECTOS/OpenBrain'), { leer: () => null }).join(), /disco externo/);
  assert.deepEqual(revisarMotor(con('/Users/x/.openbrain/motor'), { leer: () => ({ commit: 'abc', origen: '/no/montado' }), existe: () => false }), []);
  assert.deepEqual(revisarMotor({}, {}), []);
});
