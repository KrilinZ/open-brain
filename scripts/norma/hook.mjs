#!/usr/bin/env node
/**
 * hook.mjs — entrada única de los hooks de «la norma» en Claude Code.
 *
 *   node hook.mjs inicio    SessionStart      inyecta el estado del proyecto de la carpeta
 *   node hook.mjs mensaje   UserPromptSubmit  titulares del Brain para el mensaje + recordatorio
 *   node hook.mjs antes     PreToolUse        candado de lectura (Edit/Write/NotebookEdit/Bash)
 *   node hook.mjs despues   PostToolUse       apunta lecturas y registros hechos por el MCP del Brain
 *   node hook.mjs parar     Stop              candado de escritura
 *   node hook.mjs fin       SessionEnd        lanza la red de seguridad si quedó algo sin registrar
 *   node hook.mjs red <id>  (proceso aparte)  deja una entrada automática mínima en la bitácora
 * El chequeo de que todo esto sigue puesto y obligando es scripts/norma/doctor.mjs (diario).
 *
 * Reglas de la casa:
 *   - FALLO EN ABIERTO. Pase lo que pase sale con código 0 y, si algo falla, sin escribir nada:
 *     un hook roto no puede dejar a Nacho sin poder trabajar. El error queda en errores.log.
 *   - Rápido: se ejecuta en cada llamada de herramienta. Lo que no hace falta no se importa.
 *   - La lógica vive en lib/norma/ (candados.mjs decide, estado.mjs recuerda); aquí solo E/S.
 * Interruptor: ~/.openbrain/norma.json («interruptor»: off | aviso | candado | auto) o la variable
 * de entorno OPENBRAIN_NORMA.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const AQUI = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(AQUI, '..', 'brain-cli.mjs');
const dirKIs = () => process.env.OPENBRAIN_KI_DIR || path.join(os.homedir(), '.openbrain', 'knowledge');
const lib = (nombre) => import(new URL(`../../lib/norma/${nombre}.mjs`, import.meta.url));

// Nunca colgado: si algo se atasca (disco, daemon), el hook se va solo antes que el harness lo mate.
// La red de seguridad corre aparte y sin nadie esperando: tiene más margen.
setTimeout(() => process.exit(0), process.argv[2] === 'red' ? 60000 : 4000).unref();

function leerEntrada() {
  try { return JSON.parse(fs.readFileSync(0, 'utf8') || '{}') || {}; } catch { return {}; }
}
const emitir = (salida) => process.stdout.write(typeof salida === 'string' ? salida : JSON.stringify(salida));
const diaLocal = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const recorta = (texto, n) => (texto.length > n ? `${texto.slice(0, n - 1)}…` : texto);

/** Vuelca el payload real (recortado) para poder comprobar el contrato de los hooks. Solo si existe <norma>/sonda/ACTIVA. */
function sondear(dir, evento, e) {
  try {
    const carpeta = path.join(dir, 'sonda');
    if (!fs.existsSync(path.join(carpeta, 'ACTIVA'))) return;
    const corto = JSON.parse(JSON.stringify(e, (_, v) => (typeof v === 'string' && v.length > 300 ? `${v.slice(0, 300)}…(${v.length})` : v)));
    fs.writeFileSync(path.join(carpeta, `${evento}${e.tool_name ? `-${String(e.tool_name).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60)}` : ''}.json`), JSON.stringify(corto, null, 1), { mode: 0o600 });
  } catch { /* la sonda nunca molesta */ }
}

/** Contexto común: configuración, estado de la sesión, proyecto y modo vigente. */
async function contexto(e) {
  const cfgMod = await lib('config');
  const estMod = await lib('estado');
  const config = cfgMod.cargarConfig();
  const sid = e.session_id;
  const estado = sid ? estMod.leerEstado(sid) : null;
  const ficha = estado?.proyecto
    ? cfgMod.resolverProyecto(config, { nombre: estado.proyecto })
    : cfgMod.resolverProyecto(config, { carpeta: e.cwd || estado?.cwd });
  const proyectoId = ficha.conocido ? ficha.id : null;
  const modo = cfgMod.modoEfectivo(config, { proyectoId });
  return { cfgMod, estMod, config, sid, estado, ficha, proyectoId, modo };
}

const EVENTOS = {
  /** SessionStart: el estado del proyecto de la carpeta, o la norma en tres líneas. */
  async inicio(e) {
    const c = await contexto(e);
    sondear(c.cfgMod.dirNorma(), 'inicio', e);
    if (c.modo === 'off' || !c.sid) return;
    c.estMod.actualizarEstado(c.sid, (s) => { s.cwd = e.cwd || s.cwd; if (c.proyectoId) s.proyecto = c.proyectoId; }, { base: { cwd: e.cwd || null } });
    if (Math.random() < 0.05) c.estMod.limpiarAntiguos();
    // Mantenimiento diario (índices de hub) y semanal (informe de salud): como proceso aparte y
    // como mucho una vez cada 20 h. Sin servicios del sistema: corre los días que se trabaja.
    try {
      const mant = await import(new URL('./mantenimiento.mjs', import.meta.url));
      if (process.env.OPENBRAIN_NORMA_SIN_MANTENIMIENTO !== '1' && mant.tocaMantenimiento()) {
        mant.marcarLanzado();
        spawn(process.execPath, [fileURLToPath(new URL('./mantenimiento.mjs', import.meta.url))], { detached: true, stdio: 'ignore', env: process.env }).unref();
      }
    } catch { /* el mantenimiento nunca estorba al arranque */ }
    const candados = await lib('candados');
    // Si el último chequeo diario encontró la norma rota, se dice al empezar: falla en abierto,
    // así que sin este aviso nadie se enteraría de que ha dejado de obligar.
    let alarma = '';
    try {
      const d = JSON.parse(fs.readFileSync(path.join(c.cfgMod.dirNorma(), 'doctor.json'), 'utf8'));
      if (Array.isArray(d?.fallos) && d.fallos.length) alarma = `⚠️ La norma del Brain tiene fallos (chequeo del ${String(d.ts || '').slice(0, 10)}): ${d.fallos.slice(0, 3).join('; ')}. Díselo a Nacho y ejecuta: node "${path.join(AQUI, 'doctor.mjs')}"\n\n`;
    } catch { /* sin chequeo todavía */ }
    if (!c.ficha.conocido) { emitir(alarma + candados.textoInicioDesconocido()); return; }
    const { abrirProyecto } = await lib('proyecto');
    const max = Number.isFinite(c.config?.inicio?.maxCaracteres) ? c.config.inicio.maxCaracteres : 1500;
    const cabecera = '🧠 Brain — estado del proyecto de esta carpeta (resumen; lo concreto, con search_brain):\n';
    const r = abrirProyecto({ proyecto: c.ficha }, { dirKIs: dirKIs(), maxCaracteres: Math.max(200, max - cabecera.length) });
    emitir(alarma + cabecera + r.texto);
  },

  /** UserPromptSubmit: titulares del Brain para este mensaje y recordatorio de lo no registrado. */
  async mensaje(e) {
    const candados = await lib('candados');
    const prompt = typeof e.prompt === 'string' ? e.prompt : '';
    if (!prompt.trim() || candados.esAvisoDelSistema(prompt)) return;
    const c = await contexto(e);
    sondear(c.cfgMod.dirNorma(), 'mensaje', e);
    if (c.modo === 'off' || !c.sid) return;
    const programada = candados.esTareaProgramada(prompt);
    const { redactCredentials } = await import(new URL('../../lib/rag/sensitivity.mjs', import.meta.url));
    const estado = c.estMod.actualizarEstado(c.sid, (s) => {
      if (programada) s.programada = true;
      if (!s.cwd && e.cwd) s.cwd = e.cwd;
      s.ultimoMensaje = recorta(redactCredentials(prompt.replace(/\s+/g, ' ').trim()), 300);
    }, { base: { cwd: e.cwd || null } });
    const salida = [];

    // Recordatorio (vale también en modo aviso, donde Stop no puede hablarle al modelo).
    const minEdiciones = c.config?.escritura?.minEdiciones ?? 1;
    const graciaMin = c.config?.escritura?.graciaMin ?? 20;
    if (c.estMod.hayCambiosSinRegistrar(estado, { minEdiciones, graciaMin })) salida.push(candados.textoRecordatorio({ estado, proyecto: c.proyectoId }));

    const t = c.config?.titulares || {};
    const consulta = t.activo === false ? '' : candados.consultaDe(prompt);
    if (consulta) {
      const { askDaemon } = await import(new URL('../../lib/rag/client.mjs', import.meta.url));
      const r = await askDaemon('titulares', {
        query: consulta, max: (t.max ?? 5) + 5, exigirAcuerdo: t.soloAcuerdo !== false,
        minAcuerdo: typeof t.minAcuerdo === 'number' ? t.minAcuerdo : 0.88,
        minVecScore: t.soloAcuerdo === false ? t.minVecScore : undefined,
      }, { timeoutMs: t.timeoutMs ?? 1500, spawnIfDown: false });
      if (r === null) {
        // Daemon dormido: se le despierta para el siguiente mensaje y este se queda sin titulares.
        void askDaemon('ping', {}, { timeoutMs: 400 });
        await new Promise((ok) => setTimeout(ok, 350));
      } else {
        const f = candados.formatearTitulares(r.result?.titulares, { vistos: estado.titularesVistos, maxCaracteres: t.maxCaracteres ?? 1200, max: t.max ?? 5 });
        if (f.texto) {
          salida.push(f.texto);
          c.estMod.actualizarEstado(c.sid, (s) => { s.titularesVistos = [...(s.titularesVistos || []), ...f.nuevos]; });
        }
      }
    }
    if (salida.length) emitir(salida.join('\n\n'));
  },

  /** PreToolUse: candado de lectura. Lo que no modifica nada sale por la vía rápida. */
  async antes(e) {
    const { clasificarLlamada } = await lib('transcripcion');
    const clase = clasificarLlamada(e.tool_name, e.tool_input, { cwd: e.cwd || null });
    if (!clase.tipo) return;
    const c = await contexto(e);
    sondear(c.cfgMod.dirNorma(), 'antes', e);
    if (c.modo === 'off' || !c.sid) return;
    const base = { cwd: e.cwd || null };
    const ahora = new Date();
    // Leer o registrar por Bash, por fichero o con la CLI de reserva también cuenta.
    if (clase.tipo !== 'edicion') { c.estMod.actualizarEstado(c.sid, (s) => c.estMod.apuntar(s, clase, { ahora }), { base }); return; }

    const candados = await lib('candados');
    const estado = c.estado || c.estMod.estadoInicial(c.sid, base);
    const { accion } = candados.decidirAntes({ estado, modo: c.modo, config: c.config, programada: estado.programada === true, ahora });
    const caducada = (estado.lecturas || 0) > 0 ? (c.config?.lectura?.caducaHoras ?? 0) : 0;
    const aviso = (tipo) => c.estMod.registrarAviso({ sessionId: c.sid, proyecto: c.proyectoId, tipo: 'lectura', modo: c.modo, accion: tipo, detalle: String(e.tool_name || '') });
    if (accion === 'denegar') {
      const tope = c.config?.lectura?.maxDenegaciones ?? 3;
      const nuevo = c.estMod.actualizarEstado(c.sid, (s) => {
        // Varias llamadas en paralelo denegadas a la vez cuentan como un solo intento.
        const ultima = Date.parse(s.ultimaDenegacion || '');
        if (!Number.isFinite(ultima) || ahora.getTime() - ultima > 20000) s.denegaciones = (s.denegaciones || 0) + 1;
        s.ultimaDenegacion = ahora.toISOString();
      }, { base });
      aviso('denegado');
      emitir({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: candados.textoDenegacion({ proyecto: c.proyectoId, cli: CLI, caducada, restantes: Math.max(0, tope - (nuevo.denegaciones || 0)) }) } });
      return;
    }
    c.estMod.actualizarEstado(c.sid, (s) => {
      const r = c.estMod.apuntar(s, clase, { ahora });
      if (accion === 'avisar') { r.avisadoLectura = true; r.avisos = (r.avisos || 0) + 1; }
      return r;
    }, { base });
    if (accion === 'avisar') {
      aviso('aviso');
      emitir({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: candados.textoAvisoLectura({ proyecto: c.proyectoId, candadoDesde: candados.candadoDesde(c.config, c.proyectoId, diaLocal()) }) } });
    } else if (accion === 'paso_por_tope') {
      aviso('paso_por_tope');
      emitir({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: candados.textoPasoPorTope() } });
    }
  },

  /** PostToolUse sobre las herramientas del MCP del Brain: apunta lecturas y registros. */
  async despues(e) {
    const { clasificarLlamada } = await lib('transcripcion');
    const clase = clasificarLlamada(e.tool_name, e.tool_input, { cwd: e.cwd || null });
    if (!clase.tipo) return;
    const c = await contexto(e);
    sondear(c.cfgMod.dirNorma(), 'despues', e);
    if (c.modo === 'off' || !c.sid) return;
    const candados = await lib('candados');
    if (clase.tipo === 'escritura' && candados.respuestaEsError(e.tool_response)) return;
    // Si la sesión no tenía proyecto (se lanzó desde otra carpeta), lo aprende de lo que abre o registra.
    const nombrado = typeof e.tool_input?.proyecto === 'string' ? c.cfgMod.resolverProyecto(c.config, { nombre: e.tool_input.proyecto }) : null;
    c.estMod.actualizarEstado(c.sid, (s) => {
      const r = c.estMod.apuntar(s, clase);
      if (!r.proyecto && nombrado?.conocido) r.proyecto = nombrado.id;
      return r;
    }, { base: { cwd: e.cwd || null } });
  },

  /** Stop: candado de escritura. */
  async parar(e) {
    if (e.stop_hook_active === true) return;
    const c = await contexto(e);
    sondear(c.cfgMod.dirNorma(), 'parar', e);
    if (c.modo === 'off' || !c.sid || !c.estado) return;
    const candados = await lib('candados');
    const ahora = new Date();
    const hayTareasDeFondo = (Array.isArray(e.background_tasks) && e.background_tasks.length > 0) || (Array.isArray(e.session_crons) && e.session_crons.length > 0);
    const { accion } = candados.decidirParar({ estado: c.estado, modo: c.modo, config: c.config, stopHookActive: false, hayTareasDeFondo, ahora });
    if (accion === 'nada') return;
    const aviso = (tipo) => c.estMod.registrarAviso({ sessionId: c.sid, proyecto: c.proyectoId, tipo: 'escritura', modo: c.modo, accion: tipo, detalle: `${c.estado.edicionesSinRegistrar} sin registrar` });
    if (accion === 'bloquear') {
      c.estMod.actualizarEstado(c.sid, (s) => { s.bloqueosParar = (s.bloqueosParar || 0) + 1; });
      aviso('bloqueado');
      emitir({ decision: 'block', reason: candados.textoBloqueoParar({ estado: c.estado, proyecto: c.proyectoId, sesion: String(c.sid).slice(0, 8), cli: CLI }) });
      return;
    }
    c.estMod.actualizarEstado(c.sid, (s) => { s.ultimoAvisoParar = ahora.toISOString(); s.avisos = (s.avisos || 0) + 1; });
    aviso('aviso');
    emitir({ systemMessage: candados.textoAvisoParar({ estado: c.estado }) });
  },

  /** SessionEnd: si quedó algo sin registrar, la red de seguridad lo apunta en un proceso aparte. */
  async fin(e) {
    const c = await contexto(e);
    sondear(c.cfgMod.dirNorma(), 'fin', e);
    if (c.modo === 'off' || !c.sid || !(await lib('candados')).quedaSinRegistrarAlCerrar(c.estado, c.config)) return;
    const hijo = spawn(process.execPath, [fileURLToPath(import.meta.url), 'red', String(c.sid)], { detached: true, stdio: 'ignore', env: process.env });
    hijo.unref();
  },

  /** Red de seguridad: entrada mínima y marcada como automática en la bitácora del proyecto. */
  async red(e) {
    const c = await contexto(e);
    const candados = await lib('candados');
    if (!c.sid || !candados.quedaSinRegistrarAlCerrar(c.estado, c.config)) return;
    // Sin proyecto conocido (sesión abierta en el Escritorio, p. ej.) va a la bitácora por defecto:
    // que no se sepa de qué proyecto era no puede ser motivo para que no quede escrito.
    let ficha = c.ficha;
    const porDefecto = typeof c.config?.proyectoPorDefecto === 'string' ? c.config.proyectoPorDefecto.trim() : '';
    if (!ficha.conocido && porDefecto) ficha = c.cfgMod.resolverProyecto(c.config, { nombre: porDefecto });
    if (!ficha.conocido) {
      c.estMod.registrarAviso({ sessionId: c.sid, proyecto: null, tipo: 'escritura', modo: c.modo, accion: 'aviso', detalle: 'sesión cerrada sin registrar y sin proyecto conocido: no hay bitácora donde apuntarlo' });
      return;
    }
    const { registrar } = await lib('bitacora');
    const n = c.estado.edicionesSinRegistrar;
    const hecho = [`Sesión cerrada con ${n} modificación(es) sin registrar${candados.listaDeFicheros(c.estado.ficheros, 8) ? `: ${candados.listaDeFicheros(c.estado.ficheros, 8)}` : ''}.`];
    if (!c.ficha.conocido && c.estado.cwd) hecho.push(`Proyecto sin identificar; carpeta de la sesión: ${c.estado.cwd}`);
    if (c.estado.ultimoMensaje) hecho.push(`Último mensaje de Nacho: «${c.estado.ultimoMensaje}»`);
    const r = registrar({ proyecto: ficha, titulo: 'Sesión cerrada sin registrar', hecho, pendiente: ['Completar esta entrada: qué se hizo, qué queda y qué decidió Nacho'], sesion: String(c.sid).slice(0, 8), auto: true }, { dirKIs: dirKIs() });
    if (!r.ok) { c.estMod.registrarError('red', new Error(r.error)); return; }
    c.estMod.actualizarEstado(c.sid, (s) => { const x = c.estMod.apuntar(s, { tipo: 'escritura', via: 'red' }); x.redDeSeguridad = new Date().toISOString(); return x; });
    try {
      // Solo por el daemon (escritor único del índice). Si no está, no se embebe aquí: cargar el
      // modelo en un proceso suelto tarda segundos y el índice se pone al día en el siguiente repaso.
      const { askDaemon } = await import(new URL('../../lib/rag/client.mjs', import.meta.url));
      await askDaemon('upsert', { id: r.kiId }, { timeoutMs: 30000 });
    } catch { /* el índice se reconcilia solo */ }
  },
};

const evento = process.argv[2];
const entrada = evento === 'red' ? { session_id: process.argv[3] } : leerEntrada();
try {
  if (EVENTOS[evento]) await EVENTOS[evento](entrada);
} catch (error) {
  try { (await lib('estado')).registrarError(`hook ${evento}`, error); } catch { /* ni el registro puede romper */ }
}
// La red de seguridad puede tardar (reindexado); el resto sale ya para no retener la sesión.
if (evento !== 'red') process.exit(0);
