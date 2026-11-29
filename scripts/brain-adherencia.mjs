#!/usr/bin/env node
/**
 * brain-adherencia — mide cuánto se cumple la norma «Claude lee el Brain antes
 * de actuar y escribe en él al terminar» sobre las transcripciones de Claude
 * Code. SOLO LEE las transcripciones; con --guardar deja las cifras (nunca el
 * contenido de las conversaciones) en ~/.openbrain/norma/adherencia/.
 *
 * Uso: node scripts/brain-adherencia.mjs [--dias 30] [--dir ~/.claude/projects]
 *        [--json] [--por-proyecto] [--guardar] [--ahora AAAA-MM-DD] [--solo-ventana]
 *
 * Qué cuenta (las definiciones están en lib/norma/transcripcion.mjs):
 *   - Sesión: una conversación con actividad (entradas user/assistant) dentro
 *     de la ventana. Se mira el timestamp de las entradas, no el mtime: la app
 *     añade líneas de contabilidad a sesiones viejas y les cambia la fecha.
 *   - Una conversación reanudada son varios ficheros con distinto sessionId que
 *     comparten historial copiado: se funden y cuentan UNA vez. Los ficheros de
 *     subagentes suman a su sesión, no son sesiones.
 *   - Estricto: «edición» = Edit/Write/MultiEdit/NotebookEdit fuera de zonas
 *     exentas. Ampliado: además, los Bash que modifican (esMutacionBash).
 *   - Por defecto se juzga la conversación entera (hasta --ahora). Con
 *     --solo-ventana solo cuenta lo ocurrido dentro de la ventana: sirve para
 *     seguir semana a semana sin arrastrar lo que pasó hace meses en las
 *     conversaciones largas.
 *
 * Origen: plan de optimización del Brain del 22-nov-2026 (fase 1.6). La primera
 * medición se hizo a mano con un script que se perdió.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ficherosDeSubagentes, leerHechos, resumirHechos } from '../lib/norma/transcripcion.mjs';

const DIA_MS = 86400000;
// Un fichero no puede tener entradas más nuevas que su última escritura: los
// que no se tocan desde antes de la ventana (con un día de margen) ni se abren.
const MARGEN_MTIME_MS = DIA_MS;

const expandir = (p, home) => (p === '~' ? home : p.startsWith('~/') ? path.join(home, p.slice(2)) : p);
const pct = (n, total) => (total > 0 ? Math.round((n / total) * 1000) / 10 : null);

/** Transcripciones principales: <dir>/<proyecto>/<sesión>.jsonl (o <dir>/<sesión>.jsonl). */
export function listarPrincipales(dir) {
  const salida = [];
  const mirar = (carpeta, bajar) => {
    let entradas = [];
    try { entradas = fs.readdirSync(carpeta, { withFileTypes: true }); } catch { return; }
    for (const e of entradas) {
      const p = path.join(carpeta, e.name);
      if (e.isFile() && e.name.endsWith('.jsonl')) {
        const st = fs.statSync(p);
        salida.push({ ruta: p, mtimeMs: st.mtimeMs, nacimientoMs: st.birthtimeMs });
      } else if (bajar && e.isDirectory()) mirar(p, false);
    }
  };
  mirar(dir, true);
  // orden estable: por nacimiento y, a igualdad, por ruta
  return salida.sort((a, b) => a.nacimientoMs - b.nacimientoMs || (a.ruta < b.ruta ? -1 : 1));
}

/** Agrupa los ficheros que son la misma conversación: comparten sessionId, llamadas o mensajes. */
function familias(hechosPrincipales) {
  const padre = hechosPrincipales.map((_, i) => i);
  const raiz = (x) => {
    while (padre[x] !== x) { padre[x] = padre[padre[x]]; x = padre[x]; }
    return x;
  };
  const dueno = new Map(); // clave → índice del primer fichero que la trae
  const unir = (clave, i) => {
    const j = dueno.get(clave);
    if (j === undefined) { dueno.set(clave, i); return; }
    const a = raiz(i);
    const b = raiz(j);
    if (a !== b) padre[Math.max(a, b)] = Math.min(a, b);
  };
  hechosPrincipales.forEach((h, i) => {
    for (const id of h.sessionIds) unir(`s:${id}`, i);
    for (const id of h.idsLlamadas) if (!id.startsWith('sin-id-')) unir(`t:${id}`, i);
    for (const m of h.mensajes) if (m.id) unir(`m:${m.id}`, i);
  });
  const grupos = new Map();
  hechosPrincipales.forEach((_, i) => {
    const r = raiz(i);
    if (!grupos.has(r)) grupos.set(r, []);
    grupos.get(r).push(i);
  });
  return [...grupos.values()];
}

function cifras(sesiones, criterio) {
  const estricto = criterio === 'estricto';
  const con = sesiones.filter((s) => (estricto ? s.ediciones > 0 : s.ediciones + s.edicionesBash > 0));
  const antes = (s) => (estricto ? s.leyoAntesDePrimeraEdicion : s.leyoAntesDePrimeraMutacion);
  const despues = (s) => (estricto ? s.escribioDespuesDeUltimaEdicion : s.escribioDespuesDeUltimaMutacion);
  const n = {
    conEdiciones: con.length,
    leyo: con.filter((s) => s.lecturasBrain > 0).length,
    leyoAntes: con.filter(antes).length,
    escribio: con.filter((s) => s.escriturasBrain > 0).length,
    ambas: con.filter((s) => s.lecturasBrain > 0 && s.escriturasBrain > 0).length,
    escribioDespues: con.filter(despues).length,
    normaCompleta: con.filter((s) => antes(s) && despues(s)).length, // leyó antes de la primera Y escribió tras la última
  };
  const total = n.conEdiciones;
  return {
    ...n,
    pct: {
      leyo: pct(n.leyo, total),
      leyoAntes: pct(n.leyoAntes, total),
      escribio: pct(n.escribio, total),
      ambas: pct(n.ambas, total),
      escribioDespues: pct(n.escribioDespues, total),
      normaCompleta: pct(n.normaCompleta, total),
    },
  };
}

/**
 * Mide la adherencia. Devuelve solo cifras y parámetros (más `detalle`, los
 * resúmenes por sesión, si se pide con `detalle: true`).
 *   dir    carpeta de transcripciones (por defecto ~/.claude/projects)
 *   dias   tamaño de la ventana
 *   ahora  final de la ventana (ms, Date o ISO); lo posterior se ignora
 *   soloVentana  juzgar solo lo ocurrido dentro de la ventana
 */
export function medir({ dir, dias = 30, ahora = Date.now(), home = os.homedir(), soloVentana = false, detalle = false } = {}) {
  const t0 = Date.now();
  const carpeta = expandir(dir ?? path.join(home, '.claude', 'projects'), home);
  const hasta = ahora instanceof Date ? ahora.getTime() : typeof ahora === 'number' ? ahora : Date.parse(ahora);
  if (!Number.isFinite(hasta)) throw new Error(`«ahora» no es una fecha válida: ${ahora}`);
  if (!Number.isFinite(dias) || dias <= 0) throw new Error(`«dias» debe ser un número mayor que 0 (recibido: ${dias})`);
  const desde = hasta - dias * DIA_MS;
  const opciones = { home, desde, hasta, soloVentana };

  const todos = listarPrincipales(carpeta);
  const candidatos = todos.filter((f) => f.mtimeMs >= desde - MARGEN_MTIME_MS);
  const principales = candidatos.map((f) => leerHechos(f.ruta, opciones));

  let ficherosSubagente = 0;
  let lineasCorruptas = principales.reduce((n, h) => n + h.lineasCorruptas, 0);
  let conversacionesReanudadas = 0;
  let ficherosFundidos = 0;
  const sesiones = [];
  for (const grupo of familias(principales)) {
    // Sin actividad propia en la ventana no se abre nada más (los subagentes trabajan mientras la sesión vive).
    if (!grupo.some((i) => principales[i].enVentana > 0)) continue;
    const lista = grupo.map((i) => principales[i]);
    for (const i of grupo) {
      for (const r of ficherosDeSubagentes(candidatos[i].ruta)) {
        const h = leerHechos(r, opciones);
        lista.push(h);
        ficherosSubagente++;
        lineasCorruptas += h.lineasCorruptas;
      }
    }
    if (grupo.length > 1) { conversacionesReanudadas++; ficherosFundidos += grupo.length; }
    sesiones.push(resumirHechos(lista, opciones));
  }

  const porProyecto = new Map();
  for (const s of sesiones) {
    if (!porProyecto.has(s.proyecto)) porProyecto.set(s.proyecto, []);
    porProyecto.get(s.proyecto).push(s);
  }
  const resultado = {
    generado: new Date().toISOString(),
    parametros: { dias, dir: carpeta, ahora: new Date(hasta).toISOString(), desde: new Date(desde).toISOString(), soloVentana },
    ficheros: {
      principales: todos.length,
      leidos: candidatos.length,
      omitidosPorAntiguedad: todos.length - candidatos.length,
      subagentes: ficherosSubagente,
      lineasCorruptas,
    },
    sesiones: sesiones.length,
    conversacionesReanudadas,
    ficherosFundidos,
    estricto: cifras(sesiones, 'estricto'),
    ampliado: cifras(sesiones, 'ampliado'),
    porProyecto: [...porProyecto.entries()]
      .map(([proyecto, ss]) => ({ proyecto, sesiones: ss.length, estricto: cifras(ss, 'estricto'), ampliado: cifras(ss, 'ampliado') }))
      .sort((a, b) => b.ampliado.conEdiciones - a.ampliado.conEdiciones || b.sesiones - a.sesiones || (a.proyecto < b.proyecto ? -1 : 1)),
    duracionMs: 0,
  };
  if (detalle) resultado.detalle = sesiones;
  resultado.duracionMs = Date.now() - t0;
  return resultado;
}

const celda = (n, p) => (p === null ? '—' : `${p} % (${n})`);

function fila(nombre, c) {
  return `| ${nombre} | ${c.conEdiciones} | ${celda(c.leyo, c.pct.leyo)} | ${celda(c.leyoAntes, c.pct.leyoAntes)} | ${celda(c.escribio, c.pct.escribio)} | ${celda(c.ambas, c.pct.ambas)} | ${celda(c.escribioDespues, c.pct.escribioDespues)} | ${celda(c.normaCompleta, c.pct.normaCompleta)} |`;
}

/** Informe en texto (Markdown) a partir del resultado de medir(). */
export function formatear(r, { porProyecto = false } = {}) {
  const p = r.parametros;
  const out = [];
  out.push(`# Adherencia a la norma del Brain — ${p.ahora.slice(0, 10)} (últimos ${p.dias} días)`);
  out.push('');
  out.push(`Ventana: ${p.desde.slice(0, 16).replace('T', ' ')} → ${p.ahora.slice(0, 16).replace('T', ' ')} UTC · ${p.soloVentana ? 'solo cuenta lo ocurrido dentro de la ventana' : 'se juzga la conversación entera'}`);
  out.push(`Sesiones con actividad: ${r.sesiones} (${r.ficheros.leidos} transcripciones leídas de ${r.ficheros.principales}; ${r.ficheros.subagentes} de subagentes; ${r.conversacionesReanudadas} conversaciones reanudadas que sumaban ${r.ficherosFundidos} ficheros)`);
  if (r.ficheros.lineasCorruptas) out.push(`Líneas corruptas saltadas: ${r.ficheros.lineasCorruptas}`);
  out.push('');
  out.push('| Criterio | Con ediciones | Leyó el Brain | Leyó antes de la 1.ª edición | Escribió | Leyó y escribió | Escribió tras la última | Norma completa |');
  out.push('|---|---|---|---|---|---|---|---|');
  out.push(fila('Estricto (Edit/Write)', r.estricto));
  out.push(fila('Ampliado (+ Bash)', r.ampliado));
  out.push('');
  out.push('Los porcentajes son sobre las sesiones con ediciones de cada criterio. «Norma completa» = leyó antes de la primera edición y escribió después de la última.');
  if (porProyecto) {
    out.push('');
    out.push('## Por proyecto');
    out.push('');
    out.push('| Proyecto | Sesiones | Con ediciones (estricto) | Leyó antes | Escribió | Con ediciones (ampliado) | Leyó antes | Escribió |');
    out.push('|---|---|---|---|---|---|---|---|');
    for (const x of r.porProyecto) {
      out.push(`| ${x.proyecto} | ${x.sesiones} | ${x.estricto.conEdiciones} | ${celda(x.estricto.leyoAntes, x.estricto.pct.leyoAntes)} | ${celda(x.estricto.escribio, x.estricto.pct.escribio)} | ${x.ampliado.conEdiciones} | ${celda(x.ampliado.leyoAntes, x.ampliado.pct.leyoAntes)} | ${celda(x.ampliado.escribio, x.ampliado.pct.escribio)} |`);
    }
  }
  out.push('');
  out.push(`Calculado en ${(r.duracionMs / 1000).toFixed(1)} s.`);
  return `${out.join('\n')}\n`;
}

/**
 * Escribe las cifras en <home>/.openbrain/norma/adherencia/AAAA-MM-DD.json y
 * devuelve la ruta. Nunca guarda el detalle por sesión (ahí va el último
 * mensaje de la persona): solo cifras, parámetros y, si se pide, el desglose
 * por proyecto.
 */
export function guardar(r, { home = os.homedir(), fecha, porProyecto = false } = {}) {
  const carpeta = path.join(home, '.openbrain', 'norma', 'adherencia');
  const dia = fecha ?? r.parametros.ahora.slice(0, 10);
  // Lista cerrada de campos: lo que se añada al resultado no acaba en disco por descuido.
  const contenido = {
    generado: r.generado,
    parametros: r.parametros,
    ficheros: r.ficheros,
    sesiones: r.sesiones,
    conversacionesReanudadas: r.conversacionesReanudadas,
    ficherosFundidos: r.ficherosFundidos,
    estricto: r.estricto,
    ampliado: r.ampliado,
    ...(porProyecto ? { porProyecto: r.porProyecto } : {}),
    duracionMs: r.duracionMs,
  };
  fs.mkdirSync(carpeta, { recursive: true });
  const ruta = path.join(carpeta, `${dia}.json`);
  fs.writeFileSync(ruta, `${JSON.stringify(contenido, null, 2)}\n`);
  return ruta;
}

const fechaLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function parseArgs(argv) {
  const opts = { dias: 30, dir: null, json: false, porProyecto: false, guardar: false, ahora: Date.now(), fecha: null, soloVentana: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Falta el valor de ${a}`);
      return v;
    };
    if (a === '--dias') {
      const v = next();
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`--dias necesita un número mayor que 0 (recibido: ${v})`);
      opts.dias = n;
    } else if (a === '--dir') opts.dir = next();
    else if (a === '--ahora') {
      const v = next();
      // AAAA-MM-DD = hasta el final de ese día (UTC); también vale un instante ISO completo
      const dia = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
      const t = dia ? Date.UTC(+dia[1], +dia[2] - 1, +dia[3]) + DIA_MS - 1 : Date.parse(v);
      if (!Number.isFinite(t)) throw new Error(`--ahora necesita una fecha AAAA-MM-DD (recibido: ${v})`);
      opts.ahora = t;
      opts.fecha = new Date(t).toISOString().slice(0, 10);
    } else if (a === '--json') opts.json = true;
    else if (a === '--por-proyecto') opts.porProyecto = true;
    else if (a === '--guardar') opts.guardar = true;
    else if (a === '--solo-ventana') opts.soloVentana = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else throw new Error(`Opción desconocida: ${a}`);
  }
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) {
    process.stderr.write(`${err.message}\n`);
    process.exit(2);
  }
  if (opts.help) {
    process.stdout.write('Uso: node scripts/brain-adherencia.mjs [--dias 30] [--dir ~/.claude/projects] [--json] [--por-proyecto] [--guardar] [--ahora AAAA-MM-DD] [--solo-ventana]\n');
    return;
  }
  const home = os.homedir();
  const dir = expandir(opts.dir ?? path.join(home, '.claude', 'projects'), home);
  if (!fs.existsSync(dir)) {
    process.stderr.write(`No existe la carpeta de transcripciones: ${dir}\n`);
    process.exit(2);
  }
  const r = medir({ dir, dias: opts.dias, ahora: opts.ahora, home, soloVentana: opts.soloVentana });
  if (opts.json) {
    const { porProyecto, ...resto } = r;
    process.stdout.write(`${JSON.stringify(opts.porProyecto ? { ...resto, porProyecto } : resto, null, 2)}\n`);
  } else process.stdout.write(formatear(r, { porProyecto: opts.porProyecto }));
  if (opts.guardar) {
    const ruta = guardar(r, { home, fecha: opts.fecha ?? fechaLocal(new Date()), porProyecto: opts.porProyecto });
    process.stderr.write(`Guardado en ${ruta}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
