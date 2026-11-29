#!/usr/bin/env node
/**
 * daemon.mjs — Daemon RAG residente (P0.3).
 *
 * Problema: cada MCP server es un proceso nuevo y frío → primer search paga
 * carga del modelo WASM (1-3 s) + carga del índice. Con varias sesiones
 * conviviendo, además, cada proceso relee/y sobrescribe el índice.
 *
 * Solución: UN proceso residente (escritor único) que mantiene en memoria
 * modelo + índice y sirve búsquedas por socket Unix. Latencia estable:
 *   primer search global: 1-3 s (una vez, al arrancar el daemon)
 *   search posterior:     ~30-80 ms embed + ~5 ms coseno + ~1 ms IPC
 *   hit LRU query:        ~5 ms punta a punta
 *
 * Protocolo: NDJSON sobre ~/.openbrain/rag-daemon.sock
 *   → {"id":1,"op":"search","params":{"query":"...","k":8}}\n
 *   ← {"id":1,"ok":true,"result":[...]}\n
 *
 * Ops: ping | status | reindex{force} | reindex-status | search | hybrid{query,limit,perKI} | titulares{query,max,minVecScore,exigirAcuerdo,minAcuerdo}
 *      | upsert{id} | remove{id} | shutdown
 *
 * hybrid/titulares (26-nov-2026): la búsqueda completa (léxico + vectorial fusionados, la misma
 * de search_brain) servida desde aquí. Un proceso nuevo tarda 0,6-0,8 s solo en levantar la parte
 * léxica; el hook que busca en cada mensaje no puede pagar eso, y aquí ya está todo caliente.
 *
 * Vida: sale tras RAG_DAEMON_IDLE_MS sin conexiones (def 1 h) — el modelo
 * caliente sobrevive a sesiones cortas; tras una hora de inactividad libera
 * ~150 MB de RAM. El cliente lo re-arranca on demand.
 *
 * Lanzamiento: on-demand por rag/client.mjs (auto-spawn detached). También a
 * mano: node lib/rag/daemon.mjs [--foreground]
 */
import net from 'net';
import fs from 'fs';
import path from 'path';
import os from 'os';
import * as vectorIndex from './vector-index.mjs';
import { searchHybrid, titularesDe } from './hybrid.mjs';
import * as indexer from './indexer.mjs';
import { DAEMON_GEN } from './client.mjs';

const SOCK = process.env.OPENBRAIN_RAG_SOCK
  || path.join(os.homedir(), '.openbrain', 'rag-daemon.sock');
const PID_FILE = SOCK + '.pid';
const IDLE_MS = parseInt(process.env.OPENBRAIN_DAEMON_IDLE_MS || '3600000', 10);
const T0 = Date.now();

const FOREGROUND = process.argv.includes('--foreground');
if (!FOREGROUND) {
  // Daemonizado por el cliente: silencia stdout/stderr para no tocar el stdio
  // heredado de ningún padre MCP (si muere el padre, el hijo no hereda EPIPE).
  try { fs.openSync(os.devNull, 'w'); } catch { /* noop */ }
  process.stdout.write = () => true;
  process.stderr.write = process.env.OPENBRAIN_DAEMON_DEBUG ? process.stderr.write.bind(process.stderr) : () => true;
}

// Marca de proceso daemon para que vector-index NO intente usar el cliente
// (evita recursión daemon→client→daemon). client.mjs también lo comprueba.
process.env.OPENBRAIN_IN_DAEMON = '1';

function log(msg) {
  try { fs.appendFileSync(SOCK + '.log', `[${new Date().toISOString()}] ${msg}\n`); } catch { /* noop */ }
}

// Todo crash debe quedar registrado: con stdio 'ignore' lo silencioso es lo normal.
process.on('uncaughtException', (e) => { log(`uncaughtException: ${e.stack || e.message}`); try { fs.unlinkSync(SOCK); fs.unlinkSync(PID_FILE); } catch { /* noop */ } process.exit(1); });
process.on('unhandledRejection', (e) => { log(`unhandledRejection: ${e && (e.stack || e.message) || e}`); });

/** Ping de latencia interna: embed+coseno sobre una query real calienta LRU. */
async function warmup() {
  try {
    await vectorIndex.search({ query: 'warmup', k: 1 });
    log(`warmup ok en ${Date.now() - T0}ms`);
  } catch (e) { log(`warmup falló: ${e.message}`); }
}

async function handle(op, params) {
  switch (op) {
    case 'ping':
      // `gen` permite a los clientes relevar a un daemon de otra generación (ver client.mjs).
      return { pong: true, gen: DAEMON_GEN, uptimeMs: Date.now() - T0, count: vectorIndex.status().count };
    case 'reindex':
      return repasar({ force: params.force === true, origen: 'pedido' });
    case 'reindex-status':
      return { enCurso: _repaso !== null, progreso: _progreso, ultimo: _ultimoRepaso };
    case 'status':
      return vectorIndex.status();
    case 'search':
      return vectorIndex.search({ query: params.query, k: params.k });
    case 'hybrid':
      return searchHybrid(params.query, { limit: params.limit, perKI: params.perKI });
    case 'titulares': {
      // Se filtra sobre la fusión sin recortar (16/16): con el tope de 2 fragmentos por ficha, el
      // acuerdo entre las dos listas puede quedar escondido. Devuelve también los candidatos
      // crudos (id y señales, sin texto) para poder calibrar el umbral con datos.
      const r = await searchHybrid(params.query, { limit: 16, perKI: 16 });
      const titulares = titularesDe(r.fragments, { max: params.max, minVecScore: params.minVecScore, exigirAcuerdo: params.exigirAcuerdo === true, minAcuerdo: params.minAcuerdo });
      const candidatos = r.fragments.map((f) => ({ kiId: f.kiId, lexRank: f.lexRank, vecRank: f.vecRank, vecScore: f.vecScore, rrf: f.rrf }));
      return { engine: r.engine, titulares, candidatos: params.conCandidatos === true ? candidatos : undefined };
    }
    case 'upsert':
      return vectorIndex.upsertKI(params.id);
    case 'remove':
      return vectorIndex.removeKI(params.id);
    default:
      throw new Error(`op desconocida: ${op}`);
  }
}

/**
 * Repaso del índice DENTRO del daemon (escritor único): reembebe solo las fichas cuya firma
 * cambió. Sirve para tres cosas: reconstruir tras un cambio de generación, recoger las fichas
 * escritas a mano en el almacén (que nadie indexaba hasta que alguien abría Ajustes en la app) y
 * reparar un índice a medias. No bloquea: devuelve al momento y el progreso se consulta aparte.
 */
let _repaso = null;
let _progreso = null;
let _ultimoRepaso = null;
function repasar({ force = false, origen = 'periodico' } = {}) {
  if (_repaso) return { enCurso: true, progreso: _progreso };
  const inicio = Date.now();
  _progreso = { inicio: new Date(inicio).toISOString(), origen, done: 0, total: 0, embedded: 0, skipped: 0 };
  _repaso = indexer.reindex({ force, onProgress: (p) => { Object.assign(_progreso, { done: p.done, total: p.total, embedded: p.embedded, skipped: p.skipped }); touchIdle(); } })
    .then((r) => {
      _ultimoRepaso = { fin: new Date().toISOString(), ms: Date.now() - inicio, origen, ok: r.ok, error: r.error, count: r.count, kis: r.kis, embedded: r.embedded, skipped: r.skipped };
      if (r.embedded || !r.ok) log(`repaso ${origen}: ${JSON.stringify(_ultimoRepaso)}`);
    })
    .catch((e) => { _ultimoRepaso = { fin: new Date().toISOString(), origen, ok: false, error: e.message }; log(`repaso ${origen} falló: ${e.stack || e.message}`); })
    .finally(() => { _repaso = null; });
  return { iniciado: true };
}
const REPASO_MS = parseInt(process.env.OPENBRAIN_DAEMON_REPASO_MS || String(30 * 60 * 1000), 10);

const server = net.createServer((sock) => {
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      let req = null;
      try { req = JSON.parse(line); } catch { continue; }
      const { id, op, params = {} } = req;
      handleOp(op, params)
        .then((result) => sock.write(JSON.stringify({ id, ok: true, result }) + '\n'))
        .catch((e) => sock.write(JSON.stringify({ id, ok: false, error: e.message }) + '\n'));
    }
  });
  sock.on('error', () => { /* cliente muerto: nada que hacer */ });
});

/** Envuelve handle() reseteando el timer de inactividad en cada petición servida. */
function handleOp(op, params) {
  return handle(op, params).finally(() => touchIdle());
}

let _idleTimer = null;
function touchIdle() {
  if (_idleTimer) clearTimeout(_idleTimer);
  _idleTimer = setTimeout(() => {
    log(`idle ${IDLE_MS}ms → shutdown`);
    try { fs.unlinkSync(SOCK); fs.unlinkSync(PID_FILE); } catch { /* noop */ }
    process.exit(0);
  }, IDLE_MS);
}

/** Un solo daemon: si el socket ya responde, otro vive → salgo sin tocar nada. */
function alreadyRunning() {
  return new Promise((resolve) => {
    const probe = net.connect(SOCK);
    probe.setTimeout(500);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('timeout', () => { probe.destroy(); resolve(false); });
    probe.once('error', () => resolve(false));
  });
}

async function main() {
  if (await alreadyRunning()) { log('otro daemon vivo → exit'); process.exit(0); }
  try { fs.unlinkSync(SOCK); } catch { /* no había socket válido */ }

  await new Promise((resolve, reject) => server.listen(SOCK, resolve).on('error', reject));
  try { fs.chmodSync(SOCK, 0o600); } catch { /* noop */ }
  try { fs.writeFileSync(PID_FILE, String(process.pid)); } catch { /* noop */ }

  log(`daemon arriba pid=${process.pid} sock=${SOCK} idle=${IDLE_MS}ms`);
  warmup();
  touchIdle();
  // Primer repaso al minuto y medio de arrancar, y después cada media hora mientras viva.
  if (REPASO_MS > 0) {
    setTimeout(() => repasar({ origen: 'arranque' }), 90000).unref();
    setInterval(() => repasar({ origen: 'periodico' }), REPASO_MS).unref();
  }

  const shutdown = () => {
    try { fs.unlinkSync(SOCK); fs.unlinkSync(PID_FILE); } catch { /* noop */ }
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => { log(`fatal: ${e.stack}`); process.exit(1); });
