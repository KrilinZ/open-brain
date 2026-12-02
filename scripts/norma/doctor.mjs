#!/usr/bin/env node
/**
 * doctor.mjs — ¿está la norma del Brain puesta y funcionando en esta máquina?
 *
 * La norma falla en abierto: si un hook se rompe o desaparece de settings.json, Claude deja de
 * leer y escribir en el Brain SIN que nadie lo note. Este chequeo es lo que lo nota:
 *   - los seis hooks están en ~/.claude/settings.json y apuntan a un hook.mjs que existe;
 *   - norma.json se lee bien y el modo vigente es candado;
 *   - el servidor MCP del Brain está dado de alta en Claude Code y en Claude Desktop;
 *   - prueba real: una sesión de mentira que edita sin leer es DENEGADA, tras leer pasa, y con
 *     cambios sin registrar no puede terminar (en una carpeta de estado aparte);
 *   - el almacén existe y los hooks no han dejado errores en las últimas 24 h.
 * Lo lanza el mantenimiento diario y deja el resultado en ~/.openbrain/norma/doctor.json; si hay
 * fallos, el hook de inicio de sesión los enseña.
 *   node scripts/norma/doctor.mjs [--json]     (npm run norma:doctor)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cargarConfig, modoEfectivo, dirNorma } from '../../lib/norma/config.mjs';

const HOOK = fileURLToPath(new URL('./hook.mjs', import.meta.url));
const EVENTOS = { SessionStart: 'inicio', UserPromptSubmit: 'mensaje', PreToolUse: 'antes', PostToolUse: 'despues', Stop: 'parar', SessionEnd: 'fin' };
const leerJson = (ruta) => { try { return JSON.parse(fs.readFileSync(ruta, 'utf8')); } catch { return null; } };

/** Hooks de settings.json: cada evento tiene su orden y el fichero al que apunta existe. */
export function revisarHooks(settings) {
  const fallos = [];
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object') return ['~/.claude/settings.json no tiene hooks: la norma no está instalada'];
  for (const [evento, orden] of Object.entries(EVENTOS)) {
    const entradas = (Array.isArray(hooks[evento]) ? hooks[evento] : [])
      .flatMap((e) => (Array.isArray(e?.hooks) ? e.hooks.map((h) => ({ matcher: e.matcher || '', command: String(h?.command || '') })) : []));
    const mia = entradas.find((h) => new RegExp(`norma/hook\\.mjs["']?\\s+${orden}\\b`).test(h.command));
    if (!mia) { fallos.push(`falta el hook ${evento} (${orden}) en ~/.claude/settings.json`); continue; }
    const ruta = /["']([^"']*norma\/hook\.mjs)["']/.exec(mia.command)?.[1] || /(\S*norma\/hook\.mjs)/.exec(mia.command)?.[1];
    if (ruta && !fs.existsSync(ruta)) fallos.push(`el hook ${evento} apunta a un fichero que no existe: ${ruta}`);
    if (evento === 'PreToolUse') {
      for (const h of ['Edit', 'Write', 'Bash']) if (!new RegExp(`(^|\\|)${h}(\\||$)`).test(mia.matcher)) fallos.push(`el hook PreToolUse no vigila ${h}`);
    }
    if (evento === 'PostToolUse' && !/open-brain/.test(mia.matcher)) fallos.push('el hook PostToolUse no vigila las herramientas del Brain');
  }
  return fallos;
}

/** El servidor MCP del Brain está dado de alta y su script existe. */
export function revisarMcp(json, donde) {
  const servidor = Object.entries(json?.mcpServers || {}).find(([nombre]) => /open[-_]?brain/i.test(nombre))?.[1];
  if (!servidor) return [`el servidor MCP del Brain no está dado de alta en ${donde}`];
  const script = (Array.isArray(servidor.args) ? servidor.args : []).find((a) => /\.mjs$/.test(String(a)));
  return script && !fs.existsSync(script) ? [`el servidor MCP del Brain de ${donde} apunta a un script que no existe: ${script}`] : [];
}

/**
 * El motor (hooks, MCP, daemon) debe correr desde el disco interno, no desde la copia de trabajo
 * del repo: esa vive en un disco externo que puede no estar. Y la copia instalada debe estar al día.
 */
export function revisarMotor(settings, { leer = leerJson, existe = fs.existsSync } = {}) {
  const avisos = [];
  const ordenes = Object.values(settings?.hooks || {}).flat().flatMap((e) => (Array.isArray(e?.hooks) ? e.hooks.map((h) => String(h?.command || '')) : []));
  const ruta = ordenes.map((o) => /["']([^"']*)\/scripts\/norma\/hook\.mjs["']/.exec(o)?.[1]).find(Boolean);
  if (!ruta) return avisos;
  if (ruta.startsWith('/Volumes/')) avisos.push(`los hooks se ejecutan desde un disco externo (${ruta}): si no está montado, la norma se apaga. Instala el motor: npm run motor:instalar -- --enlazar`);
  const sello = leer(path.join(ruta, 'motor.json'));
  if (!sello) return avisos; // se ejecuta desde un repo, no desde una copia instalada
  if (sello.origen && existe(path.join(sello.origen, '.git'))) {
    const r = spawnSync('git', ['-C', sello.origen, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', timeout: 5000 });
    const actual = r.status === 0 ? r.stdout.trim() : '';
    if (actual && sello.commit && actual !== sello.commit) avisos.push(`el motor instalado es del commit ${sello.commit} y el repo va por ${actual}: ejecuta npm run motor:instalar en ${sello.origen}`);
  }
  return avisos;
}

/** Prueba real de los candados con una sesión de mentira y el estado en una carpeta aparte. */
export function probarCandados() {
  const fallos = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'norma-doctor-'));
  const correr = (evento, payload) => {
    const r = spawnSync(process.execPath, [HOOK, evento], {
      input: JSON.stringify({ session_id: 'doctor-0000', cwd: '/srv/prueba-del-doctor', ...payload }), encoding: 'utf8', timeout: 8000,
      env: { ...process.env, OPENBRAIN_NORMA: 'candado', OPENBRAIN_NORMA_DIR: dir, OPENBRAIN_NORMA_SIN_MANTENIMIENTO: '1', OPENBRAIN_NO_DAEMON: '1' },
    });
    return { codigo: r.status, salida: String(r.stdout || '') };
  };
  try {
    const editar = { tool_name: 'Edit', tool_input: { file_path: '/srv/prueba-del-doctor/a.js', old_string: 'a', new_string: 'b' } };
    const sinLeer = correr('antes', editar);
    if (sinLeer.codigo !== 0) fallos.push(`el hook «antes» sale con código ${sinLeer.codigo}`);
    if (!/"permissionDecision":"deny"/.test(sinLeer.salida)) fallos.push('el candado de lectura NO deniega una edición sin consulta previa');
    correr('despues', { tool_name: 'mcp__open-brain__search_brain', tool_input: { query: 'prueba' }, tool_response: [{ type: 'text', text: 'ok' }] });
    const trasLeer = correr('antes', editar);
    if (/"permissionDecision":"deny"/.test(trasLeer.salida)) fallos.push('el candado de lectura sigue denegando después de consultar el Brain');
    const parar = correr('parar', { stop_hook_active: false });
    if (!/"decision":"block"/.test(parar.salida)) fallos.push('el candado de escritura NO impide terminar con cambios sin registrar');
    correr('despues', { tool_name: 'mcp__open-brain__registrar', tool_input: { titulo: 'x', hecho: ['x'] }, tool_response: [{ type: 'text', text: 'Registrado' }] });
    if (/"decision":"block"/.test(correr('parar', { stop_hook_active: false }).salida)) fallos.push('el candado de escritura sigue bloqueando después de registrar');
  } catch (error) {
    fallos.push(`la prueba de los candados no ha podido ejecutarse: ${error?.message || error}`);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temporal */ }
  }
  return fallos;
}

/** → { ts, ok, modo, fallos: string[], avisos: string[] } */
export function revisar({ home = os.homedir(), ahora = new Date(), env = process.env } = {}) {
  const fallos = []; const avisos = [];
  const settings = leerJson(path.join(home, '.claude', 'settings.json'));
  if (!settings) fallos.push('no se puede leer ~/.claude/settings.json'); else fallos.push(...revisarHooks(settings));

  const config = cargarConfig({ cache: false });
  if (config._error) fallos.push(`norma.json no se puede leer (${config._error}): se están usando los valores por defecto`);
  if (config._descartes?.length) avisos.push(`norma.json tiene valores que se ignoran: ${config._descartes.join('; ')}`);
  const modo = modoEfectivo(config, { ahora, env });
  if (modo === 'off') fallos.push('la norma está apagada (interruptor u OPENBRAIN_NORMA en off)');
  else if (modo === 'aviso') avisos.push('la norma está en modo aviso: avisa, pero no obliga');
  if (typeof env.OPENBRAIN_NORMA === 'string' && env.OPENBRAIN_NORMA.trim()) avisos.push(`la variable OPENBRAIN_NORMA=${env.OPENBRAIN_NORMA} manda sobre norma.json en este entorno`);
  if (!((config.lectura?.caducaHoras ?? 0) > 0)) avisos.push('las lecturas no caducan (lectura.caducaHoras = 0): una consulta vale para toda la sesión');
  if (!config.proyectoPorDefecto) avisos.push('sin proyectoPorDefecto: una sesión sin proyecto conocido que se cierre sin registrar no deja rastro');

  fallos.push(...revisarMcp(leerJson(path.join(home, '.claude.json')), 'Claude Code (~/.claude.json)'));
  const escritorio = leerJson(path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
  if (escritorio) avisos.push(...revisarMcp(escritorio, 'Claude Desktop'));

  avisos.push(...revisarMotor(settings));

  const almacen = env.OPENBRAIN_KI_DIR || path.join(home, '.openbrain', 'knowledge');
  if (!fs.existsSync(almacen)) fallos.push(`no existe el almacén del Brain: ${almacen}`);

  if (!fallos.some((f) => /hook/.test(f))) fallos.push(...probarCandados());

  try {
    const lineas = fs.readFileSync(path.join(dirNorma(), 'errores.log'), 'utf8').trim().split('\n');
    const recientes = lineas.filter((l) => { const t = Date.parse(/\d{4}-\d\d-\d\dT[\d:.]+Z/.exec(l)?.[0] || ''); return Number.isFinite(t) && ahora.getTime() - t < 86400000; });
    if (recientes.length) avisos.push(`${recientes.length} error(es) de los hooks en las últimas 24 h (${path.join(dirNorma(), 'errores.log')})`);
  } catch { /* sin errores.log: nada que contar */ }

  return { ts: ahora.toISOString(), ok: fallos.length === 0, modo, fallos, avisos };
}

/** Guarda el resultado donde lo lee el hook de inicio. */
export function guardar(resultado) {
  try {
    fs.mkdirSync(dirNorma(), { recursive: true, mode: 0o700 });
    const ruta = path.join(dirNorma(), 'doctor.json');
    fs.writeFileSync(`${ruta}.tmp`, JSON.stringify(resultado, null, 1));
    fs.renameSync(`${ruta}.tmp`, ruta);
  } catch { /* sin doctor.json: el siguiente repaso lo intentará */ }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = revisar();
  guardar(r);
  if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(r, null, 1)}\n`);
  else {
    console.log(r.ok ? `✅ La norma del Brain está puesta y funciona (modo ${r.modo}).` : `❌ La norma del Brain tiene ${r.fallos.length} fallo(s) (modo ${r.modo}):`);
    for (const f of r.fallos) console.log(`  ✗ ${f}`);
    for (const a of r.avisos) console.log(`  ⚠ ${a}`);
  }
  process.exit(r.ok ? 0 : 1);
}
