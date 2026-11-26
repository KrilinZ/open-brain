// Clasificación de llamadas y resumen por sesión (lib/norma/transcripcion.mjs).
// Los hooks de la norma y la medición semanal comparten estas definiciones: si aquí cambia
// qué es «leer el Brain» o «editar», cambia a la vez lo que se exige y lo que se mide.
import test from 'node:test';
import assert from 'node:assert/strict';
import { clasificarLlamada, esMutacionBash, analizarEntradas } from '../lib/norma/transcripcion.mjs';

const HOME = '/Users/u';
const clasifica = (nombre, entrada) => clasificarLlamada(nombre, entrada, { home: HOME, cwd: '/Users/u/panel-ejemplo' });
const tipo = (nombre, entrada) => clasifica(nombre, entrada).tipo;

test('MCP del Brain: lecturas y escrituras, con variantes del nombre del servidor', () => {
  for (const h of ['search_brain', 'search_kis', 'get_ki', 'list_kis', 'get_patterns', 'abrir_proyecto', 'brain_search', 'brain_read']) {
    assert.deepEqual(clasifica(`mcp__open-brain__${h}`, {}), { tipo: 'lectura', via: 'mcp' }, h);
  }
  for (const h of ['create_ki', 'update_ki', 'registrar', 'brain_create']) {
    assert.deepEqual(clasifica(`mcp__open-brain__${h}`, {}), { tipo: 'escritura', via: 'mcp' }, h);
  }
  assert.equal(tipo('mcp__open_brain__get_ki', {}), 'lectura');
  assert.equal(tipo('mcp__plugin_x_open-brain__brain_search', {}), 'lectura');
  assert.equal(tipo('mcp__open-brain__delete_ki', {}), null, 'borrar no es registrar');
  assert.equal(tipo('mcp__otro-servidor__search_brain', {}), null, 'otro servidor no es el Brain');
});

test('ficheros: editar el proyecto, escribir en el almacén y zonas exentas', () => {
  assert.equal(tipo('Edit', { file_path: '/Users/u/panel-ejemplo/src/a.js' }), 'edicion');
  assert.equal(tipo('Write', { file_path: '/Users/u/panel-ejemplo/README.md' }), 'edicion');
  assert.equal(tipo('NotebookEdit', { notebook_path: '/Users/u/panel-ejemplo/n.ipynb' }), 'edicion');
  assert.equal(tipo('Write', { file_path: '/Users/u/.openbrain/knowledge/ficha/artifacts/x.md' }), 'escritura');
  assert.equal(tipo('Read', { file_path: '/Users/u/.openbrain/knowledge/ficha/metadata.json' }), 'lectura');
  assert.equal(tipo('Read', { file_path: '/Users/u/panel-ejemplo/a.js' }), null);
  for (const exenta of ['/Users/u/.claude/projects/p/memory/m.md', '/private/tmp/x/scratchpad/a.mjs', '/tmp/a.txt', '/Users/u/.openbrain/norma.json']) {
    assert.equal(tipo('Write', { file_path: exenta }), null, exenta);
  }
});

test('Bash: comandos que modifican', () => {
  const modifican = [
    'sed -i "" s/a/b/ src/a.js', 'perl -pi -e s/a/b/ a.txt', 'cat > src/x.mjs <<EOF\nhola\nEOF', 'echo hola >> notas.md',
    'git commit -m "x"', 'git -C "/Users/u/otro repo" push origin main', 'git reset --hard HEAD~1', 'git checkout -- src/a.js',
    'npm install lodash', 'pnpm add zod', 'pip install requests', 'rm -rf dist', 'mv a.js b.js', 'mkdir -p build && cp a b',
    'tee salida.log < entrada.txt', 'python3 - <<EOF\nopen("a.txt","w").write("x")\nEOF',
  ];
  for (const c of modifican) assert.equal(esMutacionBash(c), true, c);
});

test('Bash: comandos de solo lectura y trampas habituales', () => {
  const noModifican = [
    'ls -la && cat a.js | head', 'git status && git diff', 'git log --oneline -5', 'npm test 2>&1 | tail -5', 'node --test test/a.test.mjs',
    'echo hola > /dev/null 2>&1', 'echo x > /private/tmp/a.txt', 'echo x >&2', 'grep -rn "a => b" src',
    'node -e "const f = (a) => a > 2"', 'if [[ $a > $b ]]; then echo y; fi', 'rg -n "foo" . | wc -l', 'find . -name "*.md"',
  ];
  for (const c of noModifican) assert.equal(esMutacionBash(c), false, c);
  assert.equal(esMutacionBash(''), false);
  assert.equal(esMutacionBash(undefined), false);
});

test('Bash: el almacén del Brain y la CLI de reserva cuentan como leer o escribir', () => {
  assert.deepEqual(clasifica('Bash', { command: 'grep -rn foo ~/.openbrain/knowledge | head' }), { tipo: 'lectura', via: 'bash' });
  assert.deepEqual(clasifica('Bash', { command: 'cat > ~/.openbrain/knowledge/k/artifacts/n.md <<EOF\nx\nEOF' }), { tipo: 'escritura', via: 'bash' });
  assert.deepEqual(clasifica('Bash', { command: 'node scripts/brain-cli.mjs buscar "hola"' }), { tipo: 'lectura', via: 'cli' });
  assert.deepEqual(clasifica('Bash', { command: 'node scripts/brain-cli.mjs abrir panel-ejemplo' }), { tipo: 'lectura', via: 'cli' });
  assert.deepEqual(clasifica('Bash', { command: 'node scripts/brain-cli.mjs registrar --proyecto x --titulo y' }), { tipo: 'escritura', via: 'cli' });
  assert.equal(tipo('Bash', { command: 'ls' }), null);
});

test('nunca lanza ni se eterniza con entradas raras o enormes', () => {
  for (const raro of [null, undefined, 42, {}, [], { command: 7 }, { file_path: null }]) {
    assert.doesNotThrow(() => clasificarLlamada('Bash', raro));
    assert.doesNotThrow(() => clasificarLlamada('Edit', raro));
    assert.doesNotThrow(() => clasificarLlamada(raro, raro));
  }
  const t0 = performance.now();
  esMutacionBash('echo ' + 'a'.repeat(200_000) + ' > x.txt');
  esMutacionBash('x=' + '"'.repeat(50_000) + ' && ' + '>'.repeat(50_000));
  assert.ok(performance.now() - t0 < 500, 'dos comandos patológicos en menos de medio segundo');
});

// ── Resumen de una sesión sintética ──
const usa = (ts, name, input) => ({ type: 'assistant', sessionId: 's1', cwd: '/Users/u/panel-ejemplo', timestamp: ts, message: { role: 'assistant', content: [{ type: 'tool_use', id: 't' + ts, name, input }] } });
const dice = (ts, texto) => ({ type: 'user', sessionId: 's1', cwd: '/Users/u/panel-ejemplo', timestamp: ts, origin: { kind: 'human' }, message: { role: 'user', content: texto } });

test('una sesión que cumple la norma: lee antes de editar y registra después', () => {
  const r = analizarEntradas([
    dice('2026-11-20T10:00:00Z', 'Arregla el formulario'),
    usa('2026-11-20T10:00:05Z', 'mcp__open-brain__search_brain', { query: 'formulario' }),
    usa('2026-11-20T10:01:00Z', 'Edit', { file_path: '/Users/u/panel-ejemplo/src/form.js' }),
    usa('2026-11-20T10:02:00Z', 'Bash', { command: 'npm test' }),
    usa('2026-11-20T10:03:00Z', 'mcp__open-brain__registrar', { proyecto: 'panel-ejemplo' }),
  ], { home: HOME });
  assert.equal(r.sessionId, 's1');
  assert.equal(r.proyecto, 'panel-ejemplo');
  assert.equal(r.mensajesUsuario, 1);
  assert.equal(r.ediciones, 1);
  assert.equal(r.lecturasBrain, 1);
  assert.equal(r.escriturasBrain, 1);
  assert.equal(r.leyoAntesDePrimeraEdicion, true);
  assert.equal(r.escribioDespuesDeUltimaEdicion, true);
  assert.deepEqual(r.ficherosEditados, ['/Users/u/panel-ejemplo/src/form.js']);
});

test('una sesión que no cumple: edita sin leer y no registra; lo de Bash cuenta aparte', () => {
  const r = analizarEntradas([
    dice('2026-11-20T10:00:00Z', 'Cambia el color'),
    usa('2026-11-20T10:01:00Z', 'Bash', { command: 'sed -i "" s/rojo/azul/ src/a.css' }),
    usa('2026-11-20T10:02:00Z', 'Edit', { file_path: '/Users/u/panel-ejemplo/src/a.css' }),
    usa('2026-11-20T10:03:00Z', 'mcp__open-brain__search_brain', { query: 'tarde' }),
    { type: 'user', sessionId: 's1', timestamp: '2026-11-20T10:04:00Z', message: { role: 'user', content: '<task-notification>fin</task-notification>' } },
    'línea corrupta', null,
  ], { home: HOME });
  assert.equal(r.ediciones, 1);
  assert.equal(r.edicionesBash, 1);
  assert.equal(r.leyoAntesDePrimeraEdicion, false);
  assert.equal(r.leyoAntesDePrimeraMutacion, false);
  assert.equal(r.escriturasBrain, 0);
  assert.equal(r.escribioDespuesDeUltimaEdicion, false);
  assert.equal(r.mensajesUsuario, 1, 'los avisos automáticos no son mensajes de la persona');
});
