// Negociación de versión MCP y selección de patrones (lib/mcp-protocol.mjs) + handshake real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { negotiateProtocol, selectPatterns, isPinnedPattern, LATEST_PROTOCOL } from '../lib/mcp-protocol.mjs';

test('negocia: devuelve la versión pedida si la soporta', () => {
  assert.equal(negotiateProtocol('2024-11-05'), '2024-11-05');
  assert.equal(negotiateProtocol('2025-06-18'), '2025-06-18');
});

test('negocia: ante una versión desconocida o ausente responde la más reciente soportada', () => {
  assert.equal(negotiateProtocol('2026-07-28'), LATEST_PROTOCOL);
  assert.equal(negotiateProtocol(undefined), LATEST_PROTOCOL);
  assert.equal(negotiateProtocol(42), LATEST_PROTOCOL);
});

test('reglas fijadas: dos o más palabras en mayúsculas al principio', () => {
  assert.ok(isPinnedPattern('REGLA OBLIGATORIA de calidad de código (aplicar SIEMPRE)'));
  assert.ok(isPinnedPattern('MODERN WEB GUIDANCE (obligatorio en HTML/CSS/JS)'));
  assert.ok(isPinnedPattern('PROGRAMAR EFICIENTE (playbook nov-2026)'));
  for (const s of ['AIDA Framework: Attention', 'GA4 Setup Crítico', 'HTTPS & Security', 'MCC (My Client Center)', 'SEO copywriting 2026', 'Next.js es un framework'])
    assert.ok(!isPinnedPattern(s), s);
});

test('get_patterns: las reglas fijadas salen aunque estén al principio de 200 patrones', () => {
  const patterns = ['REGLA OBLIGATORIA de calidad de código', ...Array.from({ length: 200 }, (_, i) => `patrón ${i}`)];
  const { pinned, recent, total } = selectPatterns(patterns, 50);
  assert.deepEqual(pinned, ['REGLA OBLIGATORIA de calidad de código']);
  assert.equal(recent.length, 50);
  assert.equal(recent.at(-1), 'patrón 199');
  assert.equal(total, 201);
  assert.deepEqual(selectPatterns(null), { pinned: [], recent: [], total: 0 });
});

test('servidor real: initialize negocia la versión y get_patterns lista las reglas obligatorias', () => {
  const SCRIPT = fileURLToPath(new URL('../scripts/mcp-ki-server.mjs', import.meta.url));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-mcp-'));
  fs.mkdirSync(path.join(home, '.openbrain', 'knowledge'), { recursive: true });
  fs.writeFileSync(path.join(home, '.openbrain', 'ai_profile.json'), JSON.stringify({
    learnedPatterns: ['REGLA OBLIGATORIA de prueba', ...Array.from({ length: 80 }, (_, i) => `patrón ${i}`)],
  }));
  const msgs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_patterns', arguments: {} } },
  ];
  const r = spawnSync(process.execPath, [SCRIPT], {
    input: msgs.map((m) => JSON.stringify(m)).join('\n') + '\n', encoding: 'utf8', timeout: 30000,
    env: { ...process.env, HOME: home, OPENBRAIN_KI_DIR: path.join(home, '.openbrain', 'knowledge') },
  });
  const out = r.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const init = out.find((o) => o.id === 1);
  const pat = out.find((o) => o.id === 2);
  assert.equal(init.result.protocolVersion, '2025-06-18');
  const text = pat.result.content[0].text;
  assert.match(text, /# Reglas obligatorias \(1\)\n\n1\. REGLA OBLIGATORIA de prueba/);
  assert.match(text, /50 más recientes de 81/);
  fs.rmSync(home, { recursive: true, force: true });
});

test('servidor real: la búsqueda oculta la credencial y get_ki la enseña', () => {
  const SCRIPT = fileURLToPath(new URL('../scripts/mcp-ki-server.mjs', import.meta.url));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-mcp-'));
  const kdir = path.join(home, '.openbrain', 'knowledge');
  const secret = 'ab12cd34'.repeat(4);
  fs.mkdirSync(path.join(kdir, 'ki-de-prueba', 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(kdir, 'ki-de-prueba', 'metadata.json'), JSON.stringify({ title: '[ref] Claves del buscador', summary: 'Prueba', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }));
  fs.writeFileSync(path.join(kdir, 'ki-de-prueba', 'artifacts', 'context.md'), `# Claves del buscador\n\nServicio webmaster de pruebas.\n\n- **Clave:** \`${secret}\`. Es de usuario y vale para todos los sitios.\n`);
  const call = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const r = spawnSync(process.execPath, [SCRIPT], {
    input: [call(1, 'search_kis', { query: 'webmaster usuario sitios' }), call(2, 'get_ki', { id: 'ki-de-prueba' })].map((m) => JSON.stringify(m)).join('\n') + '\n',
    encoding: 'utf8', timeout: 30000,
    env: { ...process.env, HOME: home, OPENBRAIN_KI_DIR: kdir, OPENBRAIN_NO_DAEMON: '1' },
  });
  const out = r.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const search = out.find((o) => o.id === 1).result.content[0].text;
  const full = out.find((o) => o.id === 2).result.content[0].text;
  assert.match(search, /ki-de-prueba/, 'la búsqueda encuentra el KI');
  assert.ok(!search.includes(secret), 'la búsqueda no enseña la credencial');
  assert.ok(full.includes(secret), 'get_ki sí la enseña');
  fs.rmSync(home, { recursive: true, force: true });
});
