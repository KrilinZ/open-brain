#!/usr/bin/env node
/**
 * motor-instalar.mjs — instala el motor del Brain en el disco interno (~/.openbrain/motor).
 *
 * Por qué: los hooks de la norma, el servidor MCP y el daemon de búsqueda se ejecutaban desde la
 * copia de trabajo del repo. Desde el 2-dic-2026 esa copia vive en un disco externo USB, y el
 * Brain no puede depender de que esté enchufado (ni de lo lento que es): si falta, la norma se
 * apaga y Claude se queda sin Brain. Además, lo que se está editando no debe ser lo que está en
 * marcha. Así que lo que corre es una copia instalada, y esto es lo que la pone al día.
 *
 *   node scripts/motor-instalar.mjs            copia lib/, scripts/ y dependencias, y relanza el daemon
 *   node scripts/motor-instalar.mjs --enlazar  además apunta los hooks y el MCP de Claude a la copia
 *   node scripts/motor-instalar.mjs --simular  dice qué haría, sin tocar nada
 *                                              (npm run motor:instalar)
 * Después de cambiar algo del motor en el repo: volver a ejecutarlo.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const dirMotor = () => process.env.OPENBRAIN_MOTOR_DIR || path.join(os.homedir(), '.openbrain', 'motor');

// Lo único que el motor importa de fuera de Node. Se copia con todo lo que arrastra, y nada más:
// el resto de node_modules (1,1 GB) es de la app de escritorio y de la interfaz.
const PAQUETES_DEL_MOTOR = ['@huggingface/transformers'];

/** Cierre de dependencias (normales y opcionales) de unos paquetes, tal como están en node_modules. */
export function cierreDeDependencias(raiz, paquetes) {
  const vistos = new Set(); const cola = [...paquetes];
  while (cola.length) {
    const nombre = cola.pop();
    if (vistos.has(nombre)) continue;
    let pkg; try { pkg = JSON.parse(fs.readFileSync(path.join(raiz, nombre, 'package.json'), 'utf8')); } catch { continue; } // opcional de otra plataforma
    vistos.add(nombre);
    cola.push(...Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies }));
  }
  return [...vistos].sort();
}

const git = (...args) => { const r = spawnSync('git', ['-C', REPO, ...args], { encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : ''; };

/** Rutas del repo de las que depende el motor para saber si la copia está al día. */
const RUTAS_MOTOR = ['lib', 'scripts', 'package.json', 'package-lock.json'];

/** Huella de la versión del repo: commit y si hay cambios sin confirmar en lo que usa el motor. */
export function versionDelRepo() {
  const sucio = git('status', '--porcelain', '--', ...RUTAS_MOTOR).split('\n').filter((l) => l && !l.startsWith('??')).length;
  return { commit: git('rev-parse', '--short', 'HEAD') || null, rama: git('branch', '--show-current') || null, sucio };
}

function rsync(origen, destino, extra = []) {
  const r = spawnSync('rsync', ['-a', '--delete', ...extra, origen, destino], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`rsync ${origen}: ${String(r.stderr || '').trim().slice(0, 300)}`);
}

export function instalar({ simular = false, destino = dirMotor() } = {}) {
  if (path.resolve(destino) === REPO || REPO.startsWith(path.resolve(destino) + path.sep)) throw new Error('el motor no se instala sobre sí mismo: ejecútalo desde el repo, no desde la copia instalada');
  for (const necesario of ['lib/rag/daemon.mjs', 'scripts/mcp-ki-server.mjs', 'scripts/norma/hook.mjs', 'node_modules']) {
    if (!fs.existsSync(path.join(REPO, necesario))) throw new Error(`falta ${necesario} en ${REPO}`);
  }
  const version = versionDelRepo();
  if (simular) return { destino, version, simulado: true };
  fs.mkdirSync(destino, { recursive: true, mode: 0o700 });
  rsync(`${path.join(REPO, 'lib')}/`, `${path.join(destino, 'lib')}/`);
  // scripts/replica es material privado de trabajo, no parte del motor.
  rsync(`${path.join(REPO, 'scripts')}/`, `${path.join(destino, 'scripts')}/`, ['--exclude', 'replica/']);
  const origenMod = path.join(REPO, 'node_modules'); const destinoMod = path.join(destino, 'node_modules');
  const paquetes = cierreDeDependencias(origenMod, PAQUETES_DEL_MOTOR);
  if (!paquetes.includes(PAQUETES_DEL_MOTOR[0])) throw new Error(`falta ${PAQUETES_DEL_MOTOR[0]} en ${origenMod}: ejecuta npm install`);
  for (const nombre of paquetes) {
    fs.mkdirSync(path.dirname(path.join(destinoMod, nombre)), { recursive: true });
    // Los binarios de onnxruntime para Linux y Windows (70 MB) no hacen falta en este Mac.
    // --size-only: un paquete publicado no cambia sin cambiar de tamaño, y así no se relee entero
    // desde un disco lento lo que ya está copiado.
    rsync(`${path.join(origenMod, nombre)}/`, `${path.join(destinoMod, nombre)}/`, ['--size-only', '--exclude', '.cache/', ...(process.platform === 'darwin' ? ['--exclude', '/bin/napi-v*/linux/', '--exclude', '/bin/napi-v*/win32/'] : [])]);
  }
  // Lo que ya no hace falta se va: paquetes sueltos y ámbitos (@x) de una instalación anterior.
  const quedan = new Set(paquetes);
  for (const n of fs.readdirSync(destinoMod)) {
    if (n.startsWith('@')) {
      for (const m of fs.readdirSync(path.join(destinoMod, n))) if (!quedan.has(`${n}/${m}`)) fs.rmSync(path.join(destinoMod, n, m), { recursive: true, force: true });
    } else if (!quedan.has(n)) fs.rmSync(path.join(destinoMod, n), { recursive: true, force: true });
  }
  for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(REPO, f), path.join(destino, f));
  const sello = { ...version, origen: REPO, instalado: new Date().toISOString(), paquetes: paquetes.length };
  fs.writeFileSync(path.join(destino, 'motor.json'), JSON.stringify(sello, null, 1));
  return { destino, version, sello };
}

/** El daemon de búsqueda en marcha es de la versión anterior: se le despide y el siguiente uso lanza el nuevo. */
export function relanzarDaemon() {
  const r = spawnSync('pgrep', ['-f', 'lib/rag/daemon\\.mjs'], { encoding: 'utf8' });
  const pids = String(r.stdout || '').split('\n').map((l) => Number(l.trim())).filter((n) => n > 1 && n !== process.pid);
  for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch { /* ya no estaba */ } }
  return pids;
}

const copiaDeSeguridad = (fichero, home) => {
  const dir = path.join(home, '.openbrain', 'backups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const copia = path.join(dir, `${path.basename(fichero)}.antes-del-motor-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}`);
  fs.copyFileSync(fichero, copia);
  return copia;
};

/**
 * Apunta los hooks de Claude Code y el servidor MCP (Claude Code y Claude Desktop) a la copia
 * instalada. Solo cambia rutas que acaban en un fichero del motor (…/scripts/… o …/lib/…) de un
 * repo OpenBrain; deja copia de cada fichero que toca. → lista de { fichero, cambios, copia }.
 */
export function enlazar({ destino = dirMotor(), home = os.homedir(), simular = false } = {}) {
  const ficheros = [
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.claude.json'),
    path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
  ];
  // Cualquier ruta absoluta a OpenBrain/(scripts|lib)/…, venga del Escritorio o del disco externo.
  const RE = /\/(?:Users|Volumes)\/[^"'\\]*?\/OpenBrain\/((?:scripts|lib)\/[^"'\\]*)/g;
  const hechos = [];
  for (const fichero of ficheros) {
    let texto; try { texto = fs.readFileSync(fichero, 'utf8'); } catch { continue; }
    let cambios = 0;
    const nuevo = texto.replace(RE, (todo, resto) => {
      const reemplazo = `${destino}/${resto}`;
      if (todo === reemplazo || !fs.existsSync(path.join(destino, resto.split(/[\s"']/)[0]))) return todo;
      cambios += 1; return reemplazo;
    });
    if (!cambios) { hechos.push({ fichero, cambios: 0 }); continue; }
    JSON.parse(nuevo); // si el resultado no es JSON válido, se lanza antes de escribir nada
    if (simular) { hechos.push({ fichero, cambios, simulado: true }); continue; }
    const copia = copiaDeSeguridad(fichero, home);
    fs.writeFileSync(`${fichero}.tmp-motor`, nuevo);
    fs.renameSync(`${fichero}.tmp-motor`, fichero);
    hechos.push({ fichero, cambios, copia });
  }
  return hechos;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const simular = process.argv.includes('--simular');
  try {
    const r = instalar({ simular });
    console.log(`${simular ? 'Se instalaría' : 'Motor instalado'} en ${r.destino} — ${r.version.rama || '?'} @ ${r.version.commit || '?'}${r.version.sucio ? ` (+${r.version.sucio} fichero(s) sin confirmar)` : ''}`);
    if (!simular) { const pids = relanzarDaemon(); if (pids.length) console.log(`Daemon de búsqueda anterior despedido (pid ${pids.join(', ')}); el siguiente uso lanza el nuevo.`); }
    if (process.argv.includes('--enlazar')) {
      for (const h of enlazar({ simular })) console.log(`  ${h.cambios ? `${simular ? 'cambiaría' : 'cambiadas'} ${h.cambios} ruta(s)` : 'sin cambios'} en ${h.fichero}${h.copia ? ` (copia: ${h.copia})` : ''}`);
      console.log('  Reinicia Claude Desktop y las sesiones abiertas de Claude Code para que usen el servidor MCP de la copia instalada.');
    }
  } catch (error) {
    console.error(`❌ ${error.message}`);
    process.exit(1);
  }
}
