// Generación del índice y del daemon (26-nov-2026): el fragmento entero llega al modelo, el índice
// nuevo vive en ficheros propios sembrados desde el anterior, y un daemon de otra generación se releva.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prep, EMBED_GEN } from '../lib/rag/embedder.mjs';
import { PARAMS_SIG } from '../lib/rag/indexer.mjs';
import { DAEMON_GEN } from '../lib/rag/client.mjs';

const RAIZ = fileURLToPath(new URL('..', import.meta.url));
const nodo = (codigo, env) => spawnSync(process.execPath, ['--input-type=module', '-e', codigo], { encoding: 'utf8', timeout: 30000, env: { ...process.env, ...env } });

test('prep: el fragmento entero llega al modelo (antes se cortaba a 512 caracteres)', () => {
  const fragmento = 'palabra '.repeat(110).trim(); // 879 caracteres, como un fragmento real
  const preparado = prep(fragmento, 'passage');
  assert.ok(preparado.startsWith('passage: palabra'));
  assert.equal(preparado.length, 'passage: '.length + fragmento.length);
  assert.ok(prep('x'.repeat(50000), 'query').length <= 4100, 'un texto enorme sí se acota');
});

test('la firma del indexador incluye la generación: cambiarla reindexa todo', () => {
  assert.match(PARAMS_SIG, /^v4\|max:\d+\|chunk:900\/120\|emb:e2$/);
  assert.equal(EMBED_GEN, 'e2');
});

test('el índice de la generación nueva se siembra desde el anterior, que queda intacto', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-gen-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ob = path.join(home, '.openbrain');
  fs.mkdirSync(ob, { recursive: true });
  const vec = new Float32Array([1, 0, 0, 0]);
  fs.writeFileSync(path.join(ob, 'vector-index.bin'), Buffer.from(vec.buffer));
  const manifiesto = JSON.stringify({ model: 'm', dim: 4, kiHashes: { ficha: 'firma-vieja' }, items: [{ kiId: 'ficha', chunkIdx: 0, text: 'hola', off: 0, len: 16 }] });
  fs.writeFileSync(path.join(ob, 'vector-index.json'), manifiesto);
  const codigo = `const s = await import(${JSON.stringify(path.join(RAIZ, 'lib/rag/vector-store.mjs'))});
    const antes = s.status(); s.upsertKI('otra', 'firma-nueva', [{ chunkIdx: 0, text: 'adiós', vec: [0, 1, 0, 0] }]); s.save();
    console.log(JSON.stringify({ antes, despues: s.status(), fichero: s.INDEX_FILE, hash: s.kiHash('ficha') }));`;
  const r = nodo(codigo, { HOME: home, OPENBRAIN_VECTOR_INDEX: '', OPENBRAIN_VECTOR_BIN: '' });
  const out = JSON.parse(r.stdout);
  assert.equal(path.basename(out.fichero), 'vector-index.e2.json');
  assert.equal(out.antes.count, 1, 'arranca con lo que había');
  assert.equal(out.hash, 'firma-vieja', 'con su firma vieja, para que el repaso lo reembeba');
  assert.equal(out.despues.count, 2);
  assert.equal(fs.readFileSync(path.join(ob, 'vector-index.json'), 'utf8'), manifiesto, 'el índice anterior no se toca');
  assert.equal(fs.statSync(path.join(ob, 'vector-index.bin')).size, 16);
  assert.equal(JSON.parse(fs.readFileSync(path.join(ob, 'vector-index.e2.json'), 'utf8')).items.length, 2);
  // Segunda vez: ya existe el de la generación nueva y no se vuelve a sembrar encima.
  const r2 = nodo(`const s = await import(${JSON.stringify(path.join(RAIZ, 'lib/rag/vector-store.mjs'))}); console.log(s.status().count);`, { HOME: home, OPENBRAIN_VECTOR_INDEX: '', OPENBRAIN_VECTOR_BIN: '' });
  assert.equal(r2.stdout.trim(), '2');
});

test('un daemon de otra generación se releva y la llamada siguiente arranca el de este código', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-gen-'));
  const sock = path.join(home, 'rag.sock');
  fs.mkdirSync(path.join(home, '.openbrain', 'knowledge'), { recursive: true });
  // Daemon «antiguo» de pega: responde al ping sin `gen` y no conoce las ops nuevas.
  const falso = path.join(home, 'antiguo-daemon.mjs');
  fs.writeFileSync(falso, `import net from 'node:net'; import fs from 'node:fs';
    const s = net.createServer((c) => { c.on('data', (d) => { const q = JSON.parse(String(d).trim()); c.write(JSON.stringify(q.op === 'ping' ? { id: q.id, ok: true, result: { pong: true } } : { id: q.id, ok: false, error: 'op desconocida: ' + q.op }) + '\\n'); }); });
    s.listen(${JSON.stringify(sock)}, () => { fs.writeFileSync(${JSON.stringify(sock + '.pid')}, String(process.pid)); console.log('listo'); });
    process.on('SIGTERM', () => { try { fs.unlinkSync(${JSON.stringify(sock)}); } catch {} process.exit(0); });`);
  const viejo = spawn(process.execPath, [falso], { stdio: ['ignore', 'pipe', 'ignore'] });
  const matar = () => { try { viejo.kill('SIGKILL'); } catch { /* ya no está */ } try { process.kill(Number(fs.readFileSync(sock + '.pid', 'utf8')), 'SIGTERM'); } catch { /* sin daemon */ } };
  t.after(() => { matar(); fs.rmSync(home, { recursive: true, force: true }); });
  await new Promise((ok) => viejo.stdout.once('data', ok));

  const codigo = `const c = await import(${JSON.stringify(path.join(RAIZ, 'lib/rag/client.mjs'))});
    const r = await c.askDaemon('ping', {}, { timeoutMs: 5000 }); console.log(JSON.stringify(r && r.result)); process.exit(0);`;
  const r = nodo(codigo, { HOME: home, OPENBRAIN_RAG_SOCK: sock, OPENBRAIN_KI_DIR: path.join(home, '.openbrain', 'knowledge'), OPENBRAIN_NO_DAEMON: '', OPENBRAIN_IN_DAEMON: '', OPENBRAIN_DAEMON_REPASO_MS: '0' });
  const ping = JSON.parse(r.stdout.trim() || 'null');
  assert.equal(ping?.gen, DAEMON_GEN, `respuesta: ${r.stdout} ${r.stderr}`);
  // spawnSync ha tenido parado el bucle de eventos: el aviso de salida del antiguo llega ahora.
  if (viejo.exitCode === null && viejo.signalCode === null) await new Promise((ok) => { viejo.once('exit', ok); setTimeout(ok, 3000); });
  assert.equal(viejo.exitCode, 0, 'el antiguo recibió la señal y salió');
  assert.notEqual(Number(fs.readFileSync(sock + '.pid', 'utf8')), viejo.pid, 'el que escucha ahora es otro proceso');
});
