/**
 * client.mjs — Cliente del daemon RAG (P0.3, lado llamador).
 *
 * askDaemon(op, params): una petición NDJSON por socket Unix. Si el daemon no
 * está vivo, lo arranca detached (auto-spawn) y reintenta esperando al socket.
 * Devuelve null si no hay manera (daemon caído, spawn imposible) → el caller
 * (vector-index.mjs) cae al path local de siempre. Degradación, nunca error.
 *
 * Recursión: si OPENBRAIN_IN_DAEMON=1 (somos el daemon) devuelve null siempre.
 */
import net from 'net';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const SOCK = process.env.OPENBRAIN_RAG_SOCK
  || path.join(os.homedir(), '.openbrain', 'rag-daemon.sock');

let _seq = 0;
let _spawning = null;   // promesa compartida del spawn (evita carreras entre llamadas)
let _spawnFailed = false; // memoizado: si no se pudo arrancar/conectar, no reintentar en cada search

function daemonAvailable() {
  if (process.env.OPENBRAIN_IN_DAEMON === '1') return false;
  if (process.env.OPENBRAIN_NO_DAEMON === '1') return false;
  return !_spawnFailed;
}

/** Arranca el daemon detached una única vez (concurrente-safe). */
function spawnDaemon() {
  if (_spawning) return _spawning;
  _spawning = new Promise((resolve) => {
    try {
      // Si el llamador es Electron, el hijo debe correr como node puro.
      const env = { ...process.env, OPENBRAIN_IN_DAEMON: '1' };
      const isElectron = !!process.versions.electron;
      if (isElectron) env.ELECTRON_RUN_AS_NODE = '1';
      // BUG fix: lanzar daemon.mjs (hermano de este fichero), NO client.mjs —
      // import.meta.url aquí apunta al cliente, que como main no escucha nada.
      const daemonPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'daemon.mjs');
      const child = spawn(process.execPath, [daemonPath], {
        detached: true,
        stdio: 'ignore',
        env,
      });
      child.unref();
      child.on('error', () => resolve(false));
    } catch { resolve(false); }
    // El daemon tarda ~100ms en escuchar; resolvemos y confiamos en el retry.
    setTimeout(() => resolve(true), 250);
  });
  _spawning.then((ok) => { if (!ok) _spawning = null; });
  return _spawning;
}

/** Espera a que el socket exista y acepte conexiones (poll corto). */
function waitSocket(timeoutMs) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      const probe = net.connect(SOCK);
      probe.once('connect', () => { probe.destroy(); resolve(true); });
      probe.once('error', () => {
        probe.destroy();
        if (Date.now() - t0 > timeoutMs) return resolve(false);
        setTimeout(tick, 120);
      });
    };
    tick();
  });
}

/** Una petición NDJSON al daemon por el socket. Rechaza si no hay daemon, si tarda o si responde error. */
function enviar(op, params, t) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const sock = net.connect(SOCK);
    const done = (fn, val) => { if (!settled) { settled = true; clearTimeout(timer); try { sock.destroy(); } catch { /* noop */ } fn(val); } };
    const timer = setTimeout(() => done(reject, new Error('daemon timeout')), t);
    sock.once('connect', () => {
      const id = ++_seq;
      let buf = '';
      sock.on('data', (c) => {
        buf += c;
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        try {
          const res = JSON.parse(buf.slice(0, nl));
          done((v) => (res.ok ? resolve(v) : reject(new Error(res.error))), res);
        } catch (e) { done(reject, e); }
      });
      sock.write(JSON.stringify({ id, op, params }) + '\n');
    });
    sock.once('error', (e) => done(reject, e));
  });
}

/**
 * Generación del daemon: sube cuando cambia de forma incompatible (ops nuevas, otro índice).
 * Por qué hace falta: el daemon lo arranca quien primero lo necesita, y la app instalada lleva
 * su propia copia —más antigua— del motor. Un daemon de otra generación serviría otro índice y
 * no conocería las ops nuevas; lo que se guarda por uno no lo encontraría el otro.
 *   2 — 26-nov-2026: índice e2, ops hybrid/titulares/reindex.
 */
export const DAEMON_GEN = 2;
let _generacionComprobada = false;

/** El proceso del pid, ¿es de verdad un daemon RAG? (el fichero .pid podría ser de otro proceso). */
function esDaemonRag(pid) {
  try {
    const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 2000 });
    return /daemon\.mjs/.test(r.stdout || '');
  } catch { return false; }
}

/**
 * Una vez por proceso: si el daemon vivo es de otra generación, se le releva (SIGTERM) para que
 * la llamada siguiente arranque el de esta copia del código. Nunca lanza.
 */
async function relevarDaemonAjeno() {
  if (_generacionComprobada) return;
  _generacionComprobada = true;
  try {
    const r = await enviar('ping', {}, 700);
    if (r?.result?.gen === DAEMON_GEN) return;
  } catch { return; } // no hay daemon (o no responde): el camino normal se encarga
  try {
    const pid = Number(fs.readFileSync(SOCK + '.pid', 'utf8'));
    if (!Number.isInteger(pid) || pid <= 1 || !esDaemonRag(pid)) return;
    process.kill(pid, 'SIGTERM');
    for (let i = 0; i < 15; i++) { // hasta 1,5 s a que suelte el socket
      await new Promise((ok) => setTimeout(ok, 100));
      if (!fs.existsSync(SOCK)) break;
    }
    try { fs.unlinkSync(SOCK); } catch { /* ya lo quitó al salir */ }
  } catch { /* sin permiso o ya no existe: se sigue con el que haya */ }
}

/**
 * Petición única al daemon. Con spawn si está caído.
 * @returns {Promise<*>} result, o null si el daemon no está disponible.
 */
export async function askDaemon(op, params = {}, { timeoutMs = 8000, spawnIfDown = true } = {}) {
  if (!daemonAvailable()) return null;
  await relevarDaemonAjeno();
  try {
    return await enviar(op, params, timeoutMs);
  } catch (error) {
    // Un daemon que tarda (repaso del índice, modelo cargándose) NO está caído: quitarle el
    // socket y arrancar otro dejaba dos escritores sobre el mismo índice. Solo se rearranca
    // cuando no se puede ni conectar.
    if (!spawnIfDown || error?.message === 'daemon timeout') return null;
    // Stale socket → limpiar antes de spawnear (si no, waitSocket ve el fichero
    // viejo, conecta→ECONNREFUSED en loop y el daemon recién nacido no alcanza).
    try { fs.unlinkSync(SOCK); } catch { /* no existía */ }
    const spawned = await spawnDaemon();
    if (!spawned || !(await waitSocket(4000))) {
      _spawnFailed = true; // no insistir en cada search: coste 0 a partir de ahora
      return null;
    }
    try { return await enviar(op, params, Math.max(15000, timeoutMs)); } catch { _spawnFailed = true; return null; }
  }
}

/** ¿Daemon vivo? (barato, sin spawn). */
export async function daemonPing() {
  const r = await askDaemon('ping', {}, { spawnIfDown: false, timeoutMs: 700 });
  return r ? r.result : null;
}