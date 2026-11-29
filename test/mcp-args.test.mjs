// Tests de la conversión estricta de booleanos y la validación de tipos del MCP.
// Fijan el fallo del repaso del 17-sep-2026: un force:"false" en texto era
// verdadero y create_ki sobrescribía el KI existente.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toStrictBool, validateToolArgs, normalizeToolFlags } from '../lib/mcp-args.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('toStrictBool: solo true, "true", 1 y "1" son verdaderos', () => {
  for (const v of [true, 'true', 1, '1']) assert.equal(toStrictBool(v), true, JSON.stringify(v));
  for (const v of [false, 'false', 0, '0', '', 'yes', 'TRUE', ' true', 2, {}, [], [true], NaN]) {
    assert.equal(toStrictBool(v, true), false, JSON.stringify(v));
  }
});

test('toStrictBool: undefined y null usan el valor por defecto', () => {
  assert.equal(toStrictBool(undefined, true), true);
  assert.equal(toStrictBool(null, true), true);
  assert.equal(toStrictBool(undefined, false), false);
  assert.equal(toStrictBool(undefined), false);
});

test('normalizeToolFlags: defaults por herramienta y force:"false" no sobrescribe', () => {
  assert.equal(normalizeToolFlags('get_ki', { id: 'x' }).full, true);
  assert.equal(normalizeToolFlags('get_ki', { id: 'x', full: 'false' }).full, false);
  assert.equal(normalizeToolFlags('create_ki', {}).force, false);
  assert.equal(normalizeToolFlags('create_ki', { force: 'false' }).force, false);
  assert.equal(normalizeToolFlags('create_ki', { force: '1' }).force, true);
  assert.equal(normalizeToolFlags('list_kis', { verbose: 'no' }).verbose, false);
  assert.equal(normalizeToolFlags('list_kis', { verbose: 1 }).verbose, true);
  // Herramientas sin especificación: copia sin tocar
  assert.deepEqual(normalizeToolFlags('search_kis', { query: 'a' }), { query: 'a' });
  // No muta el objeto de entrada
  const input = { id: 'x', full: 'false' };
  normalizeToolFlags('get_ki', input);
  assert.equal(input.full, 'false');
});

test('validateToolArgs: create_ki exige textos no vacíos', () => {
  assert.equal(validateToolArgs('create_ki', { titulo: 't', resumen: 'r', contenido: 'c' }), null);
  assert.match(validateToolArgs('create_ki', { titulo: 't' }), /Faltan parámetros obligatorios: resumen, contenido/);
  assert.match(validateToolArgs('create_ki', { titulo: 5, resumen: 'r', contenido: 'c' }), /«titulo» debe ser texto \(recibido: number\)/);
  assert.match(validateToolArgs('create_ki', { titulo: 't', resumen: '   ', contenido: 'c' }), /«resumen» no puede estar vacío/);
  assert.match(validateToolArgs('create_ki', { titulo: 't', resumen: 'r', contenido: { a: 1 } }), /«contenido» debe ser texto \(recibido: object\)/);
  // force con un tipo raro no es un error: simplemente es falso
  assert.equal(validateToolArgs('create_ki', { titulo: 't', resumen: 'r', contenido: 'c', force: {} }), null);
});

test('validateToolArgs: update_ki y get_ki', () => {
  assert.equal(validateToolArgs('update_ki', { id: 'a' }), null);
  assert.equal(validateToolArgs('update_ki', { id: 'a', contenido: '' }), null, '"" vacía el cuerpo a propósito');
  assert.equal(validateToolArgs('update_ki', { id: 'a', titulo: null }), null);
  assert.match(validateToolArgs('update_ki', {}), /Faltan parámetros obligatorios: id/);
  assert.match(validateToolArgs('update_ki', { id: 'a', resumen: ['x'] }), /«resumen» debe ser texto si se envía \(recibido: array\)/);
  assert.equal(validateToolArgs('get_ki', { id: 'a' }), null);
  assert.equal(validateToolArgs('get_ki', { id: 'a', artifact: null, full: 'false' }), null);
  assert.match(validateToolArgs('get_ki', { id: 42 }), /«id» debe ser texto/);
  assert.match(validateToolArgs('get_ki', { id: 'a', artifact: 3 }), /«artifact» debe ser texto/);
  assert.match(validateToolArgs('get_ki', null), /deben ser un objeto/);
});

test('validateToolArgs: herramientas sin especificación no se validan', () => {
  assert.equal(validateToolArgs('search_kis', {}), null);
  assert.equal(validateToolArgs('list_kis', { limit: 'x' }), null);
});

// ── Integración: el servidor real, aislado en un HOME temporal ──────────────
function callServer(env, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'mcp-ki-server.mjs')], {
      env, stdio: ['pipe', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', reject);
    child.on('close', () => {
      const byId = {};
      for (const line of out.split('\n').filter(Boolean)) {
        const msg = JSON.parse(line);
        byId[msg.id] = msg;
      }
      resolve(byId);
    });
    for (const r of requests) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...r }) + '\n');
    child.stdin.end();
  });
}

test('servidor MCP: force:"false" no sobrescribe, full:"false" trunca y los esquemas no exigen full/force', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-args-'));
  try {
    const kiDir = path.join(home, 'knowledge');
    const id = 'prueba-colision';
    fs.mkdirSync(path.join(kiDir, id, 'artifacts'), { recursive: true });
    const original = 'ORIGINAL ' + 'x'.repeat(5000);
    fs.writeFileSync(path.join(kiDir, id, 'metadata.json'), JSON.stringify({
      title: 'prueba colision', summary: 'resumen original',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', references: [],
    }));
    fs.writeFileSync(path.join(kiDir, id, 'artifacts', 'context.md'), original);

    const env = {
      ...process.env,
      HOME: home,
      OPENBRAIN_KI_DIR: kiDir,
      OPENBRAIN_NO_DAEMON: '1',
      OPENBRAIN_VECTOR_INDEX: path.join(home, 'vector-index.json'),
      OPENBRAIN_VECTOR_BIN: path.join(home, 'vector-index.bin'),
    };
    const res = await callServer(env, [
      { id: 1, method: 'tools/list' },
      { id: 2, method: 'tools/call', params: { name: 'create_ki', arguments: { titulo: 'prueba colision', resumen: 'NUEVO', contenido: 'NUEVO', force: 'false' } } },
      { id: 3, method: 'tools/call', params: { name: 'get_ki', arguments: { id, full: 'false' } } },
      { id: 4, method: 'tools/call', params: { name: 'get_ki', arguments: { id } } },
      { id: 5, method: 'tools/call', params: { name: 'create_ki', arguments: { titulo: 7, resumen: 'r', contenido: 'c' } } },
      { id: 6, method: 'tools/call', params: { name: 'brain_create', arguments: { title: 'prueba colision', summary: 'N', content: 'N', force: 'false' } } },
    ]);

    const tools = Object.fromEntries(res[1].result.tools.map((t) => [t.name, t]));
    assert.ok(!tools.get_ki.inputSchema.required.includes('full'));
    assert.ok(!tools.create_ki.inputSchema.required.includes('force'));
    // Un «default» en el esquema hace que algunos clientes exijan el campo (visto el 17-sep-2026).
    for (const t of Object.values(tools)) {
      for (const [prop, def] of Object.entries(t.inputSchema.properties || {})) {
        assert.ok(!('default' in def), `${t.name}.${prop} no debe declarar default`);
      }
    }

    assert.equal(res[2].result.isError, true);
    assert.match(res[2].result.content[0].text, /Ya existe un KI/);
    assert.equal(res[6].result.isError, true);
    assert.equal(fs.readFileSync(path.join(kiDir, id, 'artifacts', 'context.md'), 'utf-8'), original);
    assert.equal(JSON.parse(fs.readFileSync(path.join(kiDir, id, 'metadata.json'), 'utf-8')).summary, 'resumen original');

    assert.match(res[3].result.content[0].text, /truncado/);
    assert.doesNotMatch(res[4].result.content[0].text, /truncado/);

    assert.equal(res[5].result.isError, true);
    assert.match(res[5].result.content[0].text, /«titulo» debe ser texto/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
