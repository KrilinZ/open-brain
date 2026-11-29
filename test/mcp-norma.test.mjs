// La norma en el servidor MCP real: instructions, abrir_proyecto, registrar, los frenos de
// escritura (update_ki, create_ki) y el registro de llamadas. Cada test lanza el servidor de
// verdad con un HOME temporal: el almacén real no se toca.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INSTRUCCIONES, HERRAMIENTAS_NORMA, evaluarTitulo, hubsDelAlmacen, clienteConFrenos } from '../lib/norma/herramientas.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/mcp-ki-server.mjs', import.meta.url));
const LARGO = '# Ficha larga\n\n' + 'El panel de ejemplo usa una cola de tareas con reintentos. '.repeat(40);

function almacen(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-norma-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const kdir = path.join(home, '.openbrain', 'knowledge');
  const ki = (id, titulo, cuerpo) => {
    fs.mkdirSync(path.join(kdir, id, 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(kdir, id, 'metadata.json'), JSON.stringify({ title: titulo, summary: 's', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }));
    fs.writeFileSync(path.join(kdir, id, 'artifacts', 'context.md'), cuerpo);
  };
  ki('indice-hub-demo', '[demo] ÍNDICE', '# [demo] ÍNDICE\n\n> Hub demo · 2 KIs\n\n## ⭐ Empieza por aquí\n- [[demo-ficha-larga]] — **Ficha** · central\n');
  ki('demo-ficha-larga', '[demo] Ficha larga', LARGO);
  return { home, kdir };
}

const llamada = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const saludo = (cliente) => ({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: cliente } });

function servidor({ home, kdir }, mensajes) {
  const r = spawnSync(process.execPath, [SCRIPT], {
    input: mensajes.map((m) => JSON.stringify(m)).join('\n') + '\n', encoding: 'utf8', timeout: 30000,
    env: { ...process.env, HOME: home, OPENBRAIN_KI_DIR: kdir, OPENBRAIN_NO_DAEMON: '1', OPENBRAIN_NORMA_FILE: '', OPENBRAIN_NORMA_DIR: '' },
  });
  const porId = new Map(r.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((o) => [o.id, o]));
  const texto = (id) => porId.get(id).result.content[0].text;
  const error = (id) => porId.get(id).result.isError === true;
  return { porId, texto, error };
}

test('instructions: caben en el tope propio y solo nombran herramientas que existen', (t) => {
  assert.ok(INSTRUCCIONES.length <= 1200, `${INSTRUCCIONES.length} caracteres`);
  const s = servidor(almacen(t), [saludo({ name: 'claude-code', version: '9' }), { jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
  assert.equal(s.porId.get(0).result.instructions, INSTRUCCIONES);
  const nombres = new Set(s.porId.get(1).result.tools.map((x) => x.name));
  for (const citada of INSTRUCCIONES.match(/`[a-z_]+`/g).map((x) => x.slice(1, -1))) assert.ok(nombres.has(citada), `«${citada}» no está en tools/list`);
  for (const h of HERRAMIENTAS_NORMA) assert.ok(nombres.has(h.name), h.name);
  assert.deepEqual(s.porId.get(1).result.tools.slice(0, 2).map((x) => x.name), ['abrir_proyecto', 'registrar'], 'las de la norma van primero');
});

test('abrir_proyecto y registrar: la bitácora nace, se enlaza en el índice del hub y se lee al abrir', (t) => {
  const a = almacen(t);
  const s = servidor(a, [
    saludo({ name: 'claude-code', version: '9' }),
    llamada(1, 'abrir_proyecto', { proyecto: 'demo' }),
    llamada(2, 'registrar', { proyecto: 'demo', titulo: 'Primera tarea', hecho: ['Hecho uno'], pendiente: ['Queda esto'], fallos: [{ fallo: 'Se rompió', regla: 'Probar antes' }], sesion: 's1' }),
    llamada(3, 'abrir_proyecto', { proyecto: 'demo' }),
    llamada(4, 'registrar', { titulo: 'Sin proyecto', hecho: ['x'] }),
    llamada(5, 'registrar', { proyecto: 'demo', titulo: 'Sin nada hecho', hecho: [] }),
  ]);
  assert.match(s.texto(1), /Por dónde empezar/);
  assert.match(s.texto(2), /Registrado en \[\[bitacora-demo\]\] \(\d{4}-\d{2}\.md\)/);
  assert.match(s.texto(2), /Pendientes nuevos: p-1/);
  assert.match(s.texto(3), /## Reglas vigentes\n- Probar antes/);
  assert.match(s.texto(3), /\[p-1\] Queda esto/);
  assert.ok(s.error(4) && /indica «proyecto»/.test(s.texto(4)));
  assert.ok(s.error(5), 'sin nada hecho no se registra');
  const indice = fs.readFileSync(path.join(a.kdir, 'indice-hub-demo', 'artifacts', 'context.md'), 'utf8');
  assert.match(indice, /## 📓 Bitácoras\n\n- \[\[bitacora-demo\]\]/);
  assert.ok(indice.startsWith('# [demo] ÍNDICE\n\n> Hub demo · 2 KIs'), 'lo curado del índice no se toca');
  assert.equal(JSON.parse(fs.readFileSync(path.join(a.kdir, 'bitacora-demo', 'metadata.json'), 'utf8')).title, '[demo] Bitácora — demo');
});

test('update_ki: un cliente identificado no puede recortar una ficha sin reemplazar=true; siempre queda copia', (t) => {
  const a = almacen(t);
  const cuerpo = () => fs.readFileSync(path.join(a.kdir, 'demo-ficha-larga', 'artifacts', 'context.md'), 'utf8');
  const s = servidor(a, [
    saludo({ name: 'claude-code', version: '9' }),
    llamada(1, 'update_ki', { id: 'demo-ficha-larga', titulo: '[demo] Título nuevo', contenido: 'corto' }),
  ]);
  assert.ok(s.error(1));
  assert.match(s.texto(1), /no se ha modificado nada/);
  assert.equal(cuerpo(), LARGO, 'el cuerpo sigue intacto');
  assert.equal(JSON.parse(fs.readFileSync(path.join(a.kdir, 'demo-ficha-larga', 'metadata.json'), 'utf8')).title, '[demo] Ficha larga', 'el rechazo no deja el título a medio cambiar');

  const s2 = servidor(a, [saludo({ name: 'claude-code', version: '9' }), llamada(1, 'update_ki', { id: 'demo-ficha-larga', contenido: 'corto a propósito', reemplazar: true })]);
  assert.ok(!s2.error(1));
  assert.equal(cuerpo(), 'corto a propósito');
  const copias = fs.readdirSync(path.join(a.home, '.openbrain', '_papelera', 'update_ki', 'demo-ficha-larga'));
  assert.equal(copias.length, 1);
  assert.equal(fs.readFileSync(path.join(a.home, '.openbrain', '_papelera', 'update_ki', 'demo-ficha-larga', copias[0]), 'utf8'), LARGO, 'la copia es el cuerpo anterior');
});

test('update_ki: un cliente sin identificar (editor de otra app) puede vaciar y recortar como antes', (t) => {
  const a = almacen(t);
  const s = servidor(a, [llamada(1, 'update_ki', { id: 'demo-ficha-larga', contenido: '' })]);
  assert.ok(!s.error(1));
  assert.equal(fs.readFileSync(path.join(a.kdir, 'demo-ficha-larga', 'artifacts', 'context.md'), 'utf8'), '');
  assert.equal(fs.readdirSync(path.join(a.home, '.openbrain', '_papelera', 'update_ki', 'demo-ficha-larga')).length, 1, 'también deja copia');
});

test('create_ki: sin hub en el título se rechaza a un cliente identificado, salvo sin_hub=true', (t) => {
  const a = almacen(t);
  const s = servidor(a, [
    saludo({ name: 'claude-code', version: '9' }),
    llamada(1, 'create_ki', { titulo: 'Ficha sin hub', resumen: 'r', contenido: 'c' }),
    llamada(2, 'create_ki', { titulo: '[inventado] Ficha', resumen: 'r', contenido: 'c' }),
    llamada(3, 'create_ki', { titulo: '[demo] Ficha con hub', resumen: 'r', contenido: 'c' }),
    llamada(4, 'create_ki', { titulo: 'Ficha suelta a propósito', resumen: 'r', contenido: 'c', sin_hub: true }),
  ]);
  assert.ok(s.error(1) && /le falta el hub/.test(s.texto(1)) && /\[demo\]/.test(s.texto(1)));
  assert.ok(s.error(2) && /no es un hub del Brain/.test(s.texto(2)));
  assert.ok(!s.error(3) && !s.error(4));
  assert.ok(!fs.existsSync(path.join(a.kdir, 'ficha-sin-hub')));
  assert.ok(fs.existsSync(path.join(a.kdir, 'demo-ficha-con-hub')));
  const sinCliente = servidor(a, [llamada(1, 'create_ki', { titulo: 'Creada por una app', resumen: 'r', contenido: 'c' })]);
  assert.ok(!sinCliente.error(1), 'un cliente sin identificar pasa como siempre');
});

test('evaluarTitulo y hubsDelAlmacen: casos sueltos', (t) => {
  const a = almacen(t);
  assert.deepEqual([...hubsDelAlmacen(a.kdir, {})], ['demo']);
  const hubs = new Set(['demo', 'ref']);
  assert.equal(evaluarTitulo({ titulo: '  [REF] Mayúsculas', hubs, cliente: 'x' }).permitir, true);
  assert.equal(evaluarTitulo({ titulo: '[ref]', hubs, cliente: 'x' }).permitir, false, 'un prefijo sin título detrás no vale');
  assert.equal(evaluarTitulo({ titulo: 'Sin hub', hubs: new Set(), cliente: 'x' }).permitir, true, 'sin hubs conocidos no se puede exigir');
  assert.equal(evaluarTitulo({}).permitir, true);
  assert.equal(evaluarTitulo({ titulo: null, hubs, cliente: 'x' }).permitir, false);
});

test('registro de llamadas: una línea por llamada con cliente, herramienta y resultado', (t) => {
  const a = almacen(t);
  servidor(a, [saludo({ name: 'claude-code', version: '9.9' }), llamada(1, 'search_brain', { query: 'cola de tareas' }), llamada(2, 'get_ki', { id: 'no-existe' })]);
  const lineas = fs.readFileSync(path.join(a.home, '.openbrain', 'norma', 'mcp-llamadas.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lineas.length, 2);
  const busca = lineas.find((l) => l.herramienta === 'search_brain');
  assert.deepEqual([busca.cliente, busca.version, busca.ok, busca.detalle], ['claude-code', '9.9', true, 'cola de tareas']);
  assert.equal(lineas.find((l) => l.herramienta === 'get_ki').ok, false);
});

test('enumerar_fichas: lista por hub todas las fichas que mencionan el término', (t) => {
  const a = almacen(t);
  const s = servidor(a, [
    saludo({ name: 'claude-code', version: '9' }),
    llamada(1, 'enumerar_fichas', { terminos: ['cola de tareas'] }),
    llamada(2, 'enumerar_fichas', { terminos: ['no-aparece-en-ninguna'] }),
    llamada(3, 'enumerar_fichas', { terminos: [] }),
    llamada(4, 'enumerar_fichas', { terminos: ['reintentos'], format: 'json' }),
  ]);
  assert.match(s.texto(1), /^# «cola de tareas»: 1 ficha\(s\) en 1 hub\(s\)/);
  assert.match(s.texto(1), /- \[\[demo-ficha-larga\]\] Ficha larga · cuerpo ×\d+/);
  assert.match(s.texto(2), /Ninguna ficha del Brain menciona/);
  assert.match(s.texto(3), /indica al menos un término/);
  assert.equal(JSON.parse(s.texto(4)).total, 1);
});

test('los frenos son para clientes LLM: una app con el nombre genérico del SDK escribe como siempre', (t) => {
  assert.equal(clienteConFrenos('claude-code'), 'claude-code');
  assert.equal(clienteConFrenos('Claude Desktop'), 'Claude Desktop');
  assert.equal(clienteConFrenos('local-agent-mode-open-brain'), 'local-agent-mode-open-brain', 'el modo agente de la app de escritorio también es un LLM');
  for (const n of ['mcp', 'mcp-client', '', undefined, null, 42, 'mi-app-propia']) assert.equal(clienteConFrenos(n), '', String(n));
  const a = almacen(t);
  const s = servidor(a, [
    saludo({ name: 'mcp', version: '0.1.0' }),
    llamada(1, 'create_ki', { titulo: '[etiqueta-propia] Creada por la app', resumen: 'r', contenido: 'c' }),
    llamada(2, 'update_ki', { id: 'demo-ficha-larga', contenido: '' }),
  ]);
  assert.ok(!s.error(1), 'create_ki sin hub válido pasa');
  assert.ok(!s.error(2), 'vaciar una ficha desde su editor pasa');
});
