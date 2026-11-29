// Los hooks de la norma de punta a punta: se lanza scripts/norma/hook.mjs como lo lanza Claude
// Code (JSON por stdin) con un HOME temporal. Fijan lo que más importa: cuándo bloquea, cuándo
// solo avisa, que siempre hay salida y que un fallo nunca rompe la sesión.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  decidirAntes, decidirParar, lecturaVigente, quedaSinRegistrarAlCerrar, textoDenegacion, consultaDe, esAvisoDelSistema, esTareaProgramada, formatearTitulares,
  respuestaEsError, candadoDesde, listaDeFicheros,
} from '../lib/norma/candados.mjs';

const HOOK = fileURLToPath(new URL('../scripts/norma/hook.mjs', import.meta.url));

function entorno(t, { interruptor = 'candado', extra = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-hooks-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const kdir = path.join(home, '.openbrain', 'knowledge');
  // La carpeta del proyecto es solo un texto para los hooks (no la tocan). No puede colgar del
  // directorio temporal: /tmp y /var/folders son zonas exentas, donde editar no cuenta.
  const proyecto = '/srv/pruebas-de-la-norma/panel-ejemplo';
  fs.mkdirSync(path.join(kdir, 'indice-hub-demo', 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(kdir, 'indice-hub-demo', 'metadata.json'), JSON.stringify({ title: '[demo] ÍNDICE', summary: 'i' }));
  fs.writeFileSync(path.join(kdir, 'indice-hub-demo', 'artifacts', 'context.md'), '# [demo] ÍNDICE\n\n## ⭐ Empieza por aquí\n- [[demo-maestro]] — maestro\n');
  fs.writeFileSync(path.join(home, '.openbrain', 'norma.json'), JSON.stringify({
    interruptor, proyectos: [{ id: 'panel-ejemplo', nombre: 'Panel Ejemplo', hub: 'demo', carpetas: [proyecto] }], ...extra,
  }));
  const estadoDe = (sid) => { try { return JSON.parse(fs.readFileSync(path.join(home, '.openbrain', 'norma', 'sesiones', `${sid}.json`), 'utf8')); } catch { return null; } };
  const tocarEstado = (sid, cambios) => { const f = path.join(home, '.openbrain', 'norma', 'sesiones', `${sid}.json`); fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), ...cambios })); };
  const hook = (evento, entrada, args = []) => {
    const r = spawnSync(process.execPath, [HOOK, evento, ...args], {
      input: typeof entrada === 'string' ? entrada : JSON.stringify(entrada), encoding: 'utf8', timeout: 20000,
      env: { ...process.env, HOME: home, OPENBRAIN_KI_DIR: kdir, OPENBRAIN_NO_DAEMON: '1', OPENBRAIN_NORMA: '', OPENBRAIN_NORMA_FILE: '', OPENBRAIN_NORMA_DIR: '', OPENBRAIN_NORMA_SIN_MANTENIMIENTO: '1' },
    });
    let json = null; try { json = JSON.parse(r.stdout); } catch { /* texto plano o vacío */ }
    return { codigo: r.status, salida: r.stdout, json, err: r.stderr };
  };
  return { home, kdir, proyecto, hook, estadoDe, tocarEstado };
}

const editar = (e, sid = 's1') => ({ session_id: sid, cwd: e.proyecto, tool_name: 'Edit', tool_input: { file_path: path.join(e.proyecto, 'src', 'a.js') } });
const brain = (e, herramienta, entrada = {}, respuesta = 'ok', sid = 's1') => ({ session_id: sid, cwd: e.proyecto, tool_name: `mcp__open-brain__${herramienta}`, tool_input: entrada, tool_response: respuesta });

test('candado de lectura: deniega editar hasta que la sesión consulta el Brain', (t) => {
  const e = entorno(t);
  const r1 = e.hook('antes', editar(e));
  assert.equal(r1.codigo, 0);
  assert.equal(r1.json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(r1.json.hookSpecificOutput.permissionDecisionReason, /todavía no ha consultado el Brain/);
  assert.match(r1.json.hookSpecificOutput.permissionDecisionReason, /abrir_proyecto con proyecto="panel-ejemplo"/);
  assert.equal(e.estadoDe('s1').ediciones, 0, 'una edición denegada no cuenta como hecha');

  assert.equal(e.hook('despues', brain(e, 'search_brain', { query: 'panel' })).salida, '');
  assert.equal(e.estadoDe('s1').lecturas, 1);
  const r2 = e.hook('antes', editar(e));
  assert.equal(r2.salida, '', 'tras consultar, editar pasa en silencio');
  assert.equal(e.estadoDe('s1').ediciones, 1);
  assert.equal(e.estadoDe('s1').edicionesSinRegistrar, 1);
});

test('candado de lectura: lo que no modifica pasa sin dejar rastro, y Bash que modifica también se frena', (t) => {
  const e = entorno(t);
  const leer = e.hook('antes', { session_id: 's1', cwd: e.proyecto, tool_name: 'Bash', tool_input: { command: 'git status && npm test' } });
  assert.equal(leer.salida, '');
  assert.equal(e.estadoDe('s1'), null, 'la vía rápida no toca el disco');
  const escribir = e.hook('antes', { session_id: 's1', cwd: e.proyecto, tool_name: 'Bash', tool_input: { command: 'sed -i "" s/a/b/ src/a.js' } });
  assert.equal(escribir.json.hookSpecificOutput.permissionDecision, 'deny');
  const exenta = e.hook('antes', { session_id: 's1', cwd: e.proyecto, tool_name: 'Write', tool_input: { file_path: '/tmp/prueba.txt' } });
  assert.equal(exenta.salida, '', 'escribir en una zona temporal no es modificar el proyecto');
});

test('candado de lectura: nunca sin salida — tras el tope de intentos se deja pasar avisando', (t) => {
  const e = entorno(t);
  for (let i = 1; i <= 3; i++) {
    assert.equal(e.hook('antes', editar(e)).json.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(e.estadoDe('s1').denegaciones, i);
    e.tocarEstado('s1', { ultimaDenegacion: '2026-01-01T00:00:00.000Z' }); // como si hubiera pasado un rato
  }
  const r = e.hook('antes', editar(e));
  assert.equal(r.json.hookSpecificOutput.permissionDecision, undefined);
  assert.match(r.json.hookSpecificOutput.additionalContext, /se deja pasar/);
  assert.equal(e.estadoDe('s1').ediciones, 1);
});

test('candado de lectura: varias denegaciones en paralelo cuentan como un intento', (t) => {
  const e = entorno(t);
  e.hook('antes', editar(e)); e.hook('antes', editar(e)); e.hook('antes', editar(e));
  assert.equal(e.estadoDe('s1').denegaciones, 1);
});

test('consultar con la CLI de reserva o leyendo el almacén también levanta el candado', (t) => {
  const e = entorno(t);
  e.hook('antes', { session_id: 's1', cwd: e.proyecto, tool_name: 'Bash', tool_input: { command: 'node scripts/brain-cli.mjs buscar "panel"' } });
  assert.equal(e.estadoDe('s1').lecturas, 1);
  assert.equal(e.hook('antes', editar(e)).salida, '');
});

test('modo aviso: no bloquea; avisa al modelo una vez y lo deja apuntado', (t) => {
  const e = entorno(t, { interruptor: 'aviso' });
  const r1 = e.hook('antes', editar(e));
  assert.equal(r1.json.hookSpecificOutput.permissionDecision, undefined);
  assert.match(r1.json.hookSpecificOutput.additionalContext, /\(aviso\)/);
  assert.equal(e.hook('antes', editar(e)).salida, '', 'el aviso no se repite');
  assert.equal(e.estadoDe('s1').ediciones, 2);
  const avisos = fs.readFileSync(path.join(e.home, '.openbrain', 'norma', 'avisos.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(avisos.map((a) => [a.tipo, a.accion, a.modo]), [['lectura', 'aviso', 'aviso']]);
});

test('candado de escritura: no deja terminar con cambios sin registrar; registrar lo levanta', (t) => {
  const e = entorno(t);
  e.hook('despues', brain(e, 'abrir_proyecto', { proyecto: 'panel-ejemplo' }));
  e.hook('antes', editar(e));
  const r1 = e.hook('parar', { session_id: 's1', cwd: e.proyecto, stop_hook_active: false });
  assert.equal(r1.json.decision, 'block');
  assert.match(r1.json.reason, /1 modificación\(es\) sin registrar \(src\/a\.js\)/);
  assert.match(r1.json.reason, /registrar con proyecto="panel-ejemplo", sesion="s1"/);
  assert.equal(e.hook('parar', { session_id: 's1', cwd: e.proyecto, stop_hook_active: true }).salida, '', 'no actúa dos veces seguidas');
  assert.equal(e.hook('parar', { session_id: 's1', cwd: e.proyecto, stop_hook_active: false, background_tasks: [{ id: 'x' }] }).salida, '', 'con trabajo de fondo pendiente no bloquea');

  e.hook('despues', brain(e, 'registrar', { proyecto: 'panel-ejemplo' }, 'registrar: indica «proyecto»'));
  assert.equal(e.estadoDe('s1').edicionesSinRegistrar, 1, 'un registrar que falla no cuenta');
  e.hook('despues', brain(e, 'registrar', { proyecto: 'panel-ejemplo' }, 'Registrado en [[bitacora-panel-ejemplo]]'));
  assert.equal(e.estadoDe('s1').edicionesSinRegistrar, 0);
  assert.equal(e.hook('parar', { session_id: 's1', cwd: e.proyecto, stop_hook_active: false }).salida, '');
});

test('candado de escritura: tope de bloqueos por sesión y sesiones programadas solo en aviso', (t) => {
  const e = entorno(t, { extra: { escritura: { maxBloqueosPorSesion: 2, graciaMin: 0, minEdiciones: 1 } } });
  e.hook('despues', brain(e, 'search_brain'));
  e.hook('antes', editar(e));
  assert.equal(e.hook('parar', { session_id: 's1', cwd: e.proyecto }).json.decision, 'block');
  assert.equal(e.hook('parar', { session_id: 's1', cwd: e.proyecto }).json.decision, 'block');
  const r3 = e.hook('parar', { session_id: 's1', cwd: e.proyecto });
  assert.equal(r3.json.decision, undefined, 'agotado el tope ya no bloquea');
  assert.match(r3.json.systemMessage, /sin registrar/);

  e.hook('mensaje', { session_id: 's2', cwd: e.proyecto, prompt: '<scheduled-task name="panel-vigia">Revisa el panel y arregla lo que falle</scheduled-task>' });
  assert.equal(e.estadoDe('s2').programada, true);
  const antes = e.hook('antes', editar(e, 's2'));
  assert.equal(antes.json.hookSpecificOutput.permissionDecision, undefined, 'una tarea programada no se bloquea al editar');
  const parar = e.hook('parar', { session_id: 's2', cwd: e.proyecto });
  assert.equal(parar.json.decision, undefined, 'ni al terminar');
  assert.match(parar.json.systemMessage, /aviso/);
});

test('inicio: resume el proyecto de la carpeta, o recuerda la norma si no lo conoce', (t) => {
  const e = entorno(t);
  const conocido = e.hook('inicio', { session_id: 's1', cwd: path.join(e.proyecto, 'src'), source: 'startup' });
  assert.match(conocido.salida, /^🧠 Brain — estado del proyecto de esta carpeta/);
  assert.match(conocido.salida, /# Panel Ejemplo \(hub demo\)/);
  assert.ok(conocido.salida.length <= 1500, `${conocido.salida.length} caracteres`);
  assert.equal(e.estadoDe('s1').proyecto, 'panel-ejemplo');
  const worktree = e.hook('inicio', { session_id: 's3', cwd: path.join(e.proyecto, '.claude', 'worktrees', 'rama-x'), source: 'startup' });
  assert.match(worktree.salida, /# Panel Ejemplo/, 'un worktree es su proyecto');
  const desconocido = e.hook('inicio', { session_id: 's2', cwd: e.home, source: 'startup' });
  assert.match(desconocido.salida, /no es de un proyecto dado de alta/);
});

test('mensaje: calla ante avisos del sistema, recuerda lo no registrado y no falla sin daemon', (t) => {
  const e = entorno(t, { extra: { escritura: { graciaMin: 0, minEdiciones: 1, maxBloqueosPorSesion: 6 } } });
  assert.equal(e.hook('mensaje', { session_id: 's1', cwd: e.proyecto, prompt: '<task-notification>fin</task-notification>' }).salida, '');
  assert.equal(e.hook('mensaje', { session_id: 's1', cwd: e.proyecto, prompt: 'Cambia el formulario de contacto del panel de clientes' }).salida, '', 'sin daemon no hay titulares, y no pasa nada');
  assert.match(e.estadoDe('s1').ultimoMensaje, /^Cambia el formulario/);
  e.hook('despues', brain(e, 'search_brain'));
  e.hook('antes', editar(e));
  assert.match(e.hook('mensaje', { session_id: 's1', cwd: e.proyecto, prompt: 'Ahora cambia también el color del botón' }).salida, /1 modificación\(es\) de esta sesión sin registrar/);
});

test('fin y red de seguridad: una sesión que se cierra sin registrar deja una entrada automática', (t) => {
  const e = entorno(t);
  e.hook('mensaje', { session_id: 's1', cwd: e.proyecto, prompt: 'Arregla el formulario del panel de clientes con la clave Token: `abc123def456ghi789jkl012`' });
  e.hook('despues', brain(e, 'search_brain'));
  e.hook('antes', editar(e));
  assert.equal(e.hook('red', '', ['s1']).codigo, 0);
  const mes = fs.readdirSync(path.join(e.kdir, 'bitacora-panel-ejemplo', 'artifacts')).find((f) => /^\d{4}-\d{2}\.md$/.test(f));
  const texto = fs.readFileSync(path.join(e.kdir, 'bitacora-panel-ejemplo', 'artifacts', mes), 'utf8');
  assert.match(texto, /· \(automática\) Sesión cerrada sin registrar/);
  assert.match(texto, /auto=1/);
  assert.match(texto, /1 modificación\(es\) sin registrar: src\/a\.js/);
  assert.match(texto, /Último mensaje de Nacho: «Arregla el formulario/);
  assert.doesNotMatch(texto, /abc123def456ghi789jkl012/, 'la credencial del mensaje no llega a la bitácora');
  assert.equal(e.estadoDe('s1').edicionesSinRegistrar, 0);
  e.hook('red', '', ['s1']);
  assert.equal(fs.readFileSync(path.join(e.kdir, 'bitacora-panel-ejemplo', 'artifacts', mes), 'utf8'), texto, 'no se repite');
});

test('candado de lectura: una consulta caducada vuelve a cerrar el candado', (t) => {
  const e = entorno(t, { extra: { lectura: { caducaHoras: 4 } } });
  e.hook('despues', brain(e, 'search_brain', { query: 'panel' }));
  assert.equal(e.hook('antes', editar(e)).salida, '', 'recién consultado: pasa');
  e.tocarEstado('s1', { ultimaLectura: new Date(Date.now() - 5 * 3600000).toISOString() });
  const r = e.hook('antes', editar(e));
  assert.equal(r.json.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /hace más de 4 h que no consulta el Brain/);
  e.hook('despues', brain(e, 'abrir_proyecto', { proyecto: 'panel-ejemplo' }));
  assert.equal(e.hook('antes', editar(e)).salida, '', 'tras volver a consultar, pasa');
});

test('red de seguridad: una sesión sin proyecto conocido va a la bitácora por defecto', (t) => {
  const e = entorno(t, { extra: { proyectoPorDefecto: 'sin-proyecto', proyectos: [{ id: 'sin-proyecto', nombre: 'Sesiones sin proyecto', hub: 'demo', carpetas: [] }] } });
  const cwd = '/srv/pruebas-de-la-norma/carpeta-suelta';
  e.hook('antes', { session_id: 's9', cwd, tool_name: 'Edit', tool_input: { file_path: `${cwd}/a.js` } });
  e.hook('despues', { session_id: 's9', cwd, tool_name: 'mcp__open-brain__search_brain', tool_input: { query: 'x' }, tool_response: 'ok' });
  e.hook('antes', { session_id: 's9', cwd, tool_name: 'Edit', tool_input: { file_path: `${cwd}/a.js` } });
  assert.equal(e.estadoDe('s9').edicionesSinRegistrar, 1);
  e.hook('red', '', ['s9']);
  const dir = path.join(e.kdir, 'bitacora-sin-proyecto', 'artifacts');
  const texto = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  assert.match(texto, /Sesión cerrada sin registrar/);
  assert.match(texto, /carpeta de la sesión: \/srv\/pruebas-de-la-norma\/carpeta-suelta/);
  assert.equal(e.estadoDe('s9').edicionesSinRegistrar, 0);
});

test('red de seguridad: un retoque justo después de registrar no deja entrada automática', (t) => {
  const e = entorno(t);
  e.hook('despues', brain(e, 'search_brain', { query: 'panel' }));
  e.hook('antes', editar(e));
  const ahora = Date.now();
  e.tocarEstado('s1', { ultimoRegistro: new Date(ahora - 5 * 60000).toISOString(), ultimaEdicion: new Date(ahora).toISOString(), edicionesSinRegistrar: 1 });
  e.hook('red', '', ['s1']);
  assert.equal(fs.existsSync(path.join(e.kdir, 'bitacora-panel-ejemplo')), false);
});

test('doctor: detecta hooks que faltan o apuntan a nada, y prueba los candados de verdad', async () => {
  const { revisarHooks, revisarMcp, probarCandados } = await import('../scripts/norma/doctor.mjs');
  const orden = (o) => ({ hooks: [{ type: 'command', command: `node "${HOOK}" ${o}` }] });
  const bien = { hooks: {
    SessionStart: [orden('inicio')], UserPromptSubmit: [orden('mensaje')], Stop: [orden('parar')], SessionEnd: [orden('fin')],
    PreToolUse: [{ matcher: 'Edit|Write|MultiEdit|NotebookEdit|Bash', ...orden('antes') }],
    PostToolUse: [{ matcher: 'mcp__open-brain__.*', ...orden('despues') }],
  } };
  assert.deepEqual(revisarHooks(bien), []);
  assert.match(revisarHooks({}).join(), /no tiene hooks/);
  const sinParar = { hooks: { ...bien.hooks, Stop: [] } };
  assert.match(revisarHooks(sinParar).join(), /falta el hook Stop/);
  const sinBash = { hooks: { ...bien.hooks, PreToolUse: [{ matcher: 'Edit|Write', ...orden('antes') }] } };
  assert.match(revisarHooks(sinBash).join(), /no vigila Bash/);
  const roto = { hooks: { ...bien.hooks, Stop: [{ hooks: [{ type: 'command', command: 'node "/no/existe/norma/hook.mjs" parar' }] }] } };
  assert.match(revisarHooks(roto).join(), /apunta a un fichero que no existe/);
  assert.match(revisarMcp({ mcpServers: {} }, 'X').join(), /no está dado de alta en X/);
  assert.deepEqual(revisarMcp({ mcpServers: { 'open-brain': { command: 'node', args: [HOOK] } } }, 'X'), []);
  assert.deepEqual(probarCandados(), [], 'los candados deniegan, bloquean y se levantan');
});

test('interruptor en off y entradas rotas: silencio y código 0', (t) => {
  const e = entorno(t, { interruptor: 'off' });
  for (const [ev, entrada] of [['antes', editar(e)], ['parar', { session_id: 's1' }], ['inicio', { session_id: 's1', cwd: e.proyecto }], ['mensaje', { session_id: 's1', prompt: 'Cambia el formulario del panel de clientes' }]]) {
    const r = e.hook(ev, entrada);
    assert.deepEqual([r.codigo, r.salida], [0, ''], ev);
  }
  const on = entorno(t);
  for (const basura of ['', 'no es json', '[]', 'null', '{"session_id":null}', '{"tool_name":"Edit","tool_input":null}']) {
    for (const ev of ['inicio', 'mensaje', 'antes', 'despues', 'parar', 'fin', 'no-existe']) {
      const r = on.hook(ev, basura);
      assert.equal(r.codigo, 0, `${ev} con ${basura}`);
      assert.equal(r.err, '', `${ev} con ${basura}`);
    }
  }
});

// ── Decisiones puras ──
test('decidirAntes y decidirParar: tabla de casos', () => {
  const cfg = { lectura: { maxDenegaciones: 3 }, escritura: { minEdiciones: 1, graciaMin: 20, maxBloqueosPorSesion: 6 } };
  assert.equal(decidirAntes({ estado: { lecturas: 0 }, modo: 'off', config: cfg }).accion, 'permitir');
  assert.equal(decidirAntes({ estado: { lecturas: 2 }, modo: 'candado', config: cfg }).accion, 'permitir');
  assert.equal(decidirAntes({ estado: { lecturas: 0 }, modo: 'candado', config: cfg }).accion, 'denegar');
  assert.equal(decidirAntes({ estado: { lecturas: 0, denegaciones: 3 }, modo: 'candado', config: cfg }).accion, 'paso_por_tope');
  assert.equal(decidirAntes({ estado: { lecturas: 0 }, modo: 'candado', config: cfg, programada: true }).accion, 'avisar');
  assert.equal(decidirAntes({ estado: { lecturas: 0, avisadoLectura: true }, modo: 'aviso', config: cfg }).accion, 'permitir');
  assert.equal(decidirAntes({}).accion, 'avisar', 'sin datos no bloquea');

  const ahora = new Date('2026-11-26T12:00:00Z');
  const sucio = { edicionesSinRegistrar: 2, ultimoRegistro: null, bloqueosParar: 0 };
  assert.equal(decidirParar({ estado: sucio, modo: 'candado', config: cfg, ahora }).accion, 'bloquear');
  assert.equal(decidirParar({ estado: sucio, modo: 'candado', config: cfg, ahora, stopHookActive: true }).accion, 'nada');
  assert.equal(decidirParar({ estado: sucio, modo: 'candado', config: cfg, ahora, hayTareasDeFondo: true }).accion, 'nada');
  assert.equal(decidirParar({ estado: { ...sucio, ultimoRegistro: '2026-11-26T11:50:00Z' }, modo: 'candado', config: cfg, ahora }).accion, 'nada', 'dentro de la gracia');
  assert.equal(decidirParar({ estado: { ...sucio, ultimoRegistro: '2026-11-26T11:30:00Z' }, modo: 'candado', config: cfg, ahora }).accion, 'bloquear', 'pasada la gracia');
  assert.equal(decidirParar({ estado: { ...sucio, bloqueosParar: 6 }, modo: 'candado', config: cfg, ahora }).accion, 'avisar');
  assert.equal(decidirParar({ estado: sucio, modo: 'aviso', config: cfg, ahora }).accion, 'avisar');
  assert.equal(decidirParar({ estado: { ...sucio, ultimoAvisoParar: '2026-11-26T11:55:00Z' }, modo: 'aviso', config: cfg, ahora }).accion, 'nada', 'el aviso no se repite cada turno');
  assert.equal(decidirParar({ estado: { edicionesSinRegistrar: 0 }, modo: 'candado', config: cfg, ahora }).accion, 'nada');
  assert.equal(decidirParar({ estado: null, modo: 'candado', config: cfg, ahora }).accion, 'nada');
});

test('la lectura caduca: pasadas las horas hay que volver a consultar', () => {
  const cfg = { lectura: { maxDenegaciones: 3, caducaHoras: 4 } };
  const ahora = new Date('2026-11-29T12:00:00Z');
  const reciente = { lecturas: 2, ultimaLectura: '2026-11-29T09:00:00Z' };
  const vieja = { lecturas: 2, ultimaLectura: '2026-11-29T07:00:00Z' };
  assert.equal(lecturaVigente(reciente, cfg, ahora), true);
  assert.equal(lecturaVigente(vieja, cfg, ahora), false);
  assert.equal(lecturaVigente(vieja, { lectura: { caducaHoras: 0 } }, ahora), true, '0 = no caduca');
  assert.equal(lecturaVigente({ lecturas: 1 }, cfg, ahora), true, 'un estado antiguo sin fecha se da por bueno');
  assert.equal(lecturaVigente({ lecturas: 0, ultimaLectura: '2026-11-29T11:59:00Z' }, cfg, ahora), false);
  assert.equal(decidirAntes({ estado: reciente, modo: 'candado', config: cfg, ahora }).accion, 'permitir');
  assert.equal(decidirAntes({ estado: vieja, modo: 'candado', config: cfg, ahora }).accion, 'denegar');
  assert.equal(decidirAntes({ estado: { ...vieja, denegaciones: 3 }, modo: 'candado', config: cfg, ahora }).accion, 'paso_por_tope');
  assert.equal(decidirAntes({ estado: vieja, modo: 'aviso', config: cfg, ahora }).accion, 'avisar');
  assert.match(textoDenegacion({ proyecto: 'x', restantes: 2, caducada: 4 }), /hace más de 4 h/);
  assert.match(textoDenegacion({ proyecto: 'x', restantes: 2 }), /todavía no ha consultado/);
});

test('al cerrar: un retoque dentro de la gracia tras registrar no pide entrada automática', () => {
  const cfg = { escritura: { graciaMin: 20 } };
  assert.equal(quedaSinRegistrarAlCerrar(null, cfg), false);
  assert.equal(quedaSinRegistrarAlCerrar({ edicionesSinRegistrar: 0 }, cfg), false);
  assert.equal(quedaSinRegistrarAlCerrar({ edicionesSinRegistrar: 3, ultimaEdicion: '2026-11-29T12:00:00Z' }, cfg), true, 'nunca registró');
  assert.equal(quedaSinRegistrarAlCerrar({ edicionesSinRegistrar: 1, ultimoRegistro: '2026-11-29T12:00:00Z', ultimaEdicion: '2026-11-29T12:10:00Z' }, cfg), false);
  assert.equal(quedaSinRegistrarAlCerrar({ edicionesSinRegistrar: 5, ultimoRegistro: '2026-11-29T12:00:00Z', ultimaEdicion: '2026-11-29T14:00:00Z' }, cfg), true);
  assert.equal(quedaSinRegistrarAlCerrar({ edicionesSinRegistrar: 1, ultimoRegistro: '2026-11-29T12:00:00Z', ultimaEdicion: '2026-11-29T12:10:00Z' }, { escritura: { graciaMin: 0 } }), true);
});

test('consultaDe, avisos del sistema, titulares y respuestas de error', () => {
  assert.equal(consultaDe('sí, hazlo'), '');
  assert.equal(consultaDe('ok'), '');
  assert.equal(consultaDe('Arregla el formulario de contacto del panel'), 'Arregla el formulario de contacto del panel');
  assert.equal(consultaDe('Mira esto:\n```js\nconst secreto = 1\n```\ny dime qué falla en el despliegue del servidor'), 'Mira esto: y dime qué falla en el despliegue del servidor');
  assert.ok(consultaDe('palabra '.repeat(500)) === '', 'una palabra repetida no es una consulta');
  assert.ok(consultaDe('uno distinto cada palabra '.repeat(200)).length <= 400);
  assert.ok(esAvisoDelSistema('[SYSTEM NOTIFICATION - NOT USER INPUT]') && esAvisoDelSistema('<task-notification>x') && !esAvisoDelSistema('hola'));
  assert.ok(esTareaProgramada('<scheduled-task name="x">') && !esTareaProgramada('programa una tarea'));

  const tit = [{ kiId: 'a', title: 'Uno' }, { kiId: 'b', title: 'Dos [[x]]' }, { kiId: 'a', title: 'repetido' }, { kiId: 'c', title: 'x'.repeat(500) }];
  const f = formatearTitulares(tit, { vistos: ['b'] });
  assert.deepEqual(f.nuevos, ['a', 'c']);
  assert.match(f.texto, /^🧠 Brain — fichas que pueden venir al caso[^\n]*\n- \[\[a\]\] Uno\n- \[\[c\]\] x{110}$/);
  assert.deepEqual(formatearTitulares(tit, { vistos: ['a', 'b', 'c'] }), { texto: '', nuevos: [] });
  assert.ok(formatearTitulares(Array.from({ length: 50 }, (_, i) => ({ kiId: `k${i}`, title: 'título '.repeat(15) })), { maxCaracteres: 600, max: 50 }).texto.length <= 600);
  assert.deepEqual(formatearTitulares(null), { texto: '', nuevos: [] });

  assert.equal(respuestaEsError({ isError: true }), true);
  assert.equal(respuestaEsError('[{"type":"text","text":"registrar: indica «proyecto»"}]'), true);
  assert.equal(respuestaEsError('Registrado en [[bitacora-x]] (2026-11.md).'), false);
  assert.equal(respuestaEsError(undefined), false);
  assert.equal(candadoDesde({ despliegue: [{ desde: '2026-11-26', modo: 'aviso', ambito: 'todo' }, { desde: '2026-12-02', modo: 'candado', ambito: 'todo' }, { desde: '2026-11-28', modo: 'candado', ambito: ['x'] }] }, 'x', '2026-11-26'), '2026-11-28');
  assert.equal(candadoDesde({ despliegue: [{ desde: '2026-12-02', modo: 'candado', ambito: 'todo' }] }, null, '2026-12-05'), null);
  assert.equal(listaDeFicheros(['/a/b/c.js', '/x/y.md', '/1/2/3.txt', '/q/w/e.css', '/r/t/y.html']), 'x/y.md, 2/3.txt, w/e.css, t/y.html y 1 más');
});

test('mantenimiento: toca cuando hace más de 20 h, y marcarlo evita lanzarlo dos veces', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-mant-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); delete process.env.OPENBRAIN_NORMA_DIR; });
  process.env.OPENBRAIN_NORMA_DIR = dir;
  const { tocaMantenimiento, marcarLanzado } = await import('../scripts/norma/mantenimiento.mjs');
  const ahora = Date.parse('2026-11-26T09:00:00Z');
  assert.equal(tocaMantenimiento(ahora), true, 'sin marca, toca');
  marcarLanzado(ahora);
  assert.equal(tocaMantenimiento(ahora + 3600000), false, 'una hora después no');
  assert.equal(tocaMantenimiento(ahora + 21 * 3600000), true, 'al día siguiente sí');
  fs.writeFileSync(path.join(dir, 'mantenimiento.json'), 'no es json');
  assert.equal(tocaMantenimiento(ahora), true, 'una marca rota no lo impide');
});
