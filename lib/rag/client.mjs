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
import { spawn } from 'child_process';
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

/**
 * Petición única al daemon. Con spawn si está caído.
 * @returns {Promise<*>} result, o null si el daemon no está disponible.
 */
export async function askDaemon(op, params = {}, { timeoutMs = 8000, spawnIfDown = true } = {}) {
  if (!daemonAvailable()) return null;
  const one = (t = timeoutMs) => new Promise((resolve, reject) => {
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

  try {
    return await one();
  } catch (e) {
    if (!spawnIfDown) return null;
    // Stale socket → limpiar antes de spawnear (si no, waitSocket ve el fichero
    // viejo, conecta→ECONNREFUSED en loop y el daemon recién nacido no alcanza).
    try { fs.unlinkSync(SOCK); } catch { /* no existía */ }
    const spawned = await spawnDaemon();
    if (!spawned || !(await waitSocket(4000))) {
      _spawnFailed = true; // no insistir en cada search: coste 0 a partir de ahora
      return null;
    }
    try { return await one(15000); } catch { _spawnFailed = true; return null; }
  }
}

/** ¿Daemon vivo? (barato, sin spawn). */
export async function daemonPing() {
  const r = await askDaemon('ping', {}, { spawnIfDown: false, timeoutMs: 700 });
  return r ? r.result : null;
}