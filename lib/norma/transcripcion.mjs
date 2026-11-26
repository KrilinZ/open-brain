/**
 * Transcripciones de Claude Code: clasificación de llamadas y resumen por sesión,
 * para medir (y más adelante exigir) la norma «Claude lee el Brain antes de
 * actuar y escribe en él al terminar».
 *
 * Por qué existe: la primera medición (22-nov-2026) se hizo con un script que se
 * perdió. Aquí queda la definición única de qué es «leer el Brain», «escribir
 * en el Brain» y «editar», para que la medición semanal
 * (scripts/brain-adherencia.mjs) y los hooks digan lo mismo.
 *
 * Formato real de ~/.claude/projects (comprobado el 22-nov-2026, CLI 2.1.x):
 *   <proyecto>/<sessionId>.jsonl                               transcripción principal
 *   <proyecto>/<sessionId>/subagents/agent-<id>.jsonl          subagente (isSidechain: true, agentId,
 *   <proyecto>/<sessionId>/subagents/workflows/wf_<id>/agent-<id>.jsonl   y el sessionId DEL PADRE)
 *   <proyecto>/<sessionId>/subagents/workflows/wf_<id>/journal.jsonl    diario del workflow, sin conversación
 * - Cada línea es un objeto con `type`. Solo `user` y `assistant` son
 *   conversación; el resto (attachment, api-request*, mode, custom-title,
 *   last-prompt, queue-operation…) es contabilidad de la app. OJO:
 *   `api-request-blob` también lleva `message.content[]` con bloques `tool_use`
 *   (copia de lo enviado a la API): contarlos duplicaría las llamadas.
 * - Las llamadas son bloques `tool_use` de `message.content[]` en las entradas
 *   `assistant`; sus resultados, bloques `tool_result` en entradas `user`.
 * - Mensaje humano: `user` con `origin.kind === 'human'` (o sin `origin` en
 *   versiones viejas), sin `isMeta` ni `isCompactSummary`. Puede venir envuelto
 *   en <wake>…<message>…</message>…</wake> (chat de proyecto). Los avisos
 *   (<task-notification>, <scheduled-task>, <relay>, <local-command-stdout>,
 *   «[Request interrupted…]») no son mensajes de la persona.
 * - Al reanudar, la app crea OTRO fichero con otro sessionId y copia dentro el
 *   historial (mismos `uuid`, mismos ids de tool_use, mismo timestamp): una
 *   conversación reanudada son varios ficheros que comparten llamadas.
 * - El mtime no sirve para saber si hubo actividad: la app añade líneas de
 *   contabilidad a sesiones viejas. Hay que mirar el timestamp de las entradas.
 *
 * Solo leerHechos() y analizarTranscripcion() tocan el disco (lectura). El
 * resto son funciones puras.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Nombres cortos de las herramientas del servidor MCP «open-brain».
// delete_ki no está en ninguna de las dos listas: borrar no es registrar.
export const HERRAMIENTAS_LECTURA = Object.freeze([
  'search_brain', 'search_kis', 'get_ki', 'list_kis', 'enumerar_fichas', 'get_patterns', 'get_ai_profile',
  'brain_search', 'brain_read', 'brain_list', 'abrir_proyecto',
]);
export const HERRAMIENTAS_ESCRITURA = Object.freeze(['create_ki', 'update_ki', 'registrar', 'brain_create']);

const LECTURA = new Set(HERRAMIENTAS_LECTURA);
const ESCRITURA = new Set(HERRAMIENTAS_ESCRITURA);

// mcp__<servidor>__<herramienta>. El servidor no puede contener «__» (así el
// corte entre servidor y herramienta es inequívoco) y debe incluir «open-brain»
// en cualquiera de sus grafías: open-brain, open_brain, plugin_x_open-brain…
const RE_MCP_BRAIN = /^mcp__(?:[^_]|_(?!_))*open[-_]?brain(?:[^_]|_(?!_))*__(.+)$/i;

const HERRAMIENTAS_EDICION = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const HERRAMIENTAS_CONSULTA = new Set(['Read', 'Grep', 'Glob']);

// ───────────────────────── rutas y zonas ─────────────────────────

const sinBarraFinal = (s) => (s.length > 1 ? s.replace(/\/+$/, '') : s);

/**
 * Ruta absoluta y normalizada sin tocar el disco: expande «~» y «$HOME», apoya
 * las relativas en `cwd` (si se conoce) y resuelve «.» y «..».
 */
export function normalizarRuta(ruta, { home = os.homedir(), cwd = null } = {}) {
  let r = String(ruta ?? '').trim();
  if (!r) return '';
  const h = sinBarraFinal(String(home || ''));
  if (r === '~') r = h;
  else if (r.startsWith('~/')) r = h + r.slice(1);
  r = r.replace(/^\$(?:HOME|\{HOME\})(?=\/|$)/, h);
  if (!r.startsWith('/') && typeof cwd === 'string' && cwd.startsWith('/')) r = `${sinBarraFinal(cwd)}/${r}`;
  return sinBarraFinal(path.posix.normalize(r));
}

// Carpetas temporales del sistema. /private/… es la forma real en macOS.
const TEMPORALES = ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders', '/var/tmp', '/private/var/tmp'];

/**
 * Zona de una ruta:
 *   'brain'    → bajo <home>/.openbrain/knowledge (el almacén de KIs)
 *   'exenta'   → no cuenta como modificar el proyecto: el resto de
 *                <home>/.openbrain, <home>/.claude (memoria, planes, ajustes),
 *                temporales del sistema y cualquier ruta con un segmento
 *                «scratchpad»
 *   'proyecto' → todo lo demás (incluidas las relativas sin cwd conocido)
 */
export function zonaDeRuta(ruta, { home = os.homedir(), cwd = null } = {}) {
  const r = normalizarRuta(ruta, { home, cwd });
  if (!r) return 'proyecto';
  const h = sinBarraFinal(String(home || ''));
  const bajo = (base) => r === base || r.startsWith(`${base}/`);
  if (h && bajo(`${h}/.openbrain/knowledge`)) return 'brain';
  if (h && (bajo(`${h}/.openbrain`) || bajo(`${h}/.claude`))) return 'exenta';
  if (TEMPORALES.some(bajo)) return 'exenta';
  if (r.split('/').includes('scratchpad')) return 'exenta';
  return 'proyecto';
}

/**
 * Nombre de proyecto de un cwd: su basename, agrupando los worktrees con su
 * repositorio (<repo>/.claude/worktrees/<n>, ~/.claude-worktrees/<repo>/<n> y
 * la convención manual <repo>-worktrees/<n>).
 */
export function proyectoDeCwd(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return '(desconocido)';
  let r = sinBarraFinal(cwd.trim());
  let m = /^(.*)\/\.claude\/worktrees\/[^/]+(?:\/.*)?$/.exec(r);
  if (m && m[1]) r = m[1];
  m = /\/\.claude-worktrees\/([^/]+)(?:\/.*)?$/.exec(r);
  if (m) return m[1];
  m = /(?:^|\/)([^/]+)-worktrees(?:\/.*)?$/.exec(r);
  if (m) return m[1];
  return path.posix.basename(r) || '/';
}

// ───────────────────────── Bash: troceo ─────────────────────────
//
// No es un intérprete de shell: es el troceo mínimo para no confundir un «>»
// entre comillas, dentro de un heredoc o de [[ … ]] con una redirección, y
// para saber a qué fichero apunta cada orden. Produce fichas:
//   { k: 'p', partes, citada }   palabra; partes = literales, $variables y $(órdenes)
//   { k: 'op', v }               separador: ; && || | & ( ) y salto de línea
//   { k: 'redir', op, fd }       redirección; su destino es la palabra siguiente
//   { k: 'aqui', cuerpo, citado } heredoc (<<EOF … EOF)

const esBlanco = (c) => c === ' ' || c === '\t' || c === '\r';

/** Índice de las comillas dobles que cierran las de `i`. */
function finComillasDobles(src, i) {
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === '\\') j++;
    else if (src[j] === '"') return j;
  }
  return src.length;
}

/** Índice del «)» que cierra el «(» de `i`, saltando comillas. */
function cierreDe(src, i) {
  let prof = 0;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (c === '\\') j++;
    else if (c === "'") { const k = src.indexOf("'", j + 1); if (k === -1) return src.length; j = k; }
    else if (c === '"') j = finComillasDobles(src, j);
    else if (c === '(') prof++;
    else if (c === ')') { prof--; if (prof === 0) return j; }
  }
  return src.length;
}

function trocear(src) {
  const fichas = [];
  const pendientes = []; // heredocs cuyo cuerpo empieza tras el próximo salto de línea
  const n = src.length;
  let pal = null;
  let i = 0;

  const abrir = () => { if (!pal) pal = { k: 'p', partes: [], citada: false }; return pal; };
  const lit = (s, citada) => {
    const p = abrir();
    if (citada) p.citada = true;
    const u = p.partes[p.partes.length - 1];
    if (u && u.t === 'lit' && u.c === citada) u.v += s;
    else p.partes.push({ t: 'lit', v: s, c: citada });
  };
  const parte = (x) => { abrir().partes.push(x); };
  const fin = () => { if (pal) { fichas.push(pal); pal = null; } };

  // $VAR, ${VAR}, ${VAR:-defecto}, $(orden), $((aritmética)). Devuelve el índice siguiente.
  const dolar = (j, citada) => {
    const s = src[j + 1];
    if (s === '(') {
      if (src[j + 2] === '(') { const k = src.indexOf('))', j + 3); parte({ t: 'x' }); return k === -1 ? n : k + 2; }
      const k = cierreDe(src, j + 1);
      parte({ t: 'cmd', v: src.slice(j + 2, k) });
      return k + 1;
    }
    if (s === '{') {
      const k = src.indexOf('}', j + 2);
      const dentro = src.slice(j + 2, k === -1 ? n : k);
      const m = /^([A-Za-z_][A-Za-z0-9_]*)(?::?[-=](.*))?$/s.exec(dentro);
      if (m) parte({ t: 'var', v: m[1], def: m[2] });
      else parte({ t: 'x' }); // ${VAR%patrón}, ${#VAR}, ${arr[@]}…: valor desconocido
      return k === -1 ? n : k + 1;
    }
    const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(j + 1, j + 81));
    if (m) { parte({ t: 'var', v: m[0] }); return j + 1 + m[0].length; }
    if (s !== undefined && /[0-9@*#?$!-]/.test(s)) { parte({ t: 'x' }); return j + 2; }
    lit('$', citada);
    return j + 1;
  };

  const invertida = (j) => { // `orden`
    let k = j + 1;
    while (k < n && src[k] !== '`') k += src[k] === '\\' ? 2 : 1;
    parte({ t: 'cmd', v: src.slice(j + 1, k).replace(/\\([`\\$])/g, '$1') });
    return k + 1;
  };

  while (i < n) {
    const c = src[i];

    if (c === '\\') {
      if (src[i + 1] === '\n') { i += 2; continue; } // continuación de línea
      if (i + 1 < n) lit(src[i + 1], true);
      i += 2;
      continue;
    }
    if (c === "'") {
      const k = src.indexOf("'", i + 1);
      lit(src.slice(i + 1, k === -1 ? n : k), true);
      i = k === -1 ? n : k + 1;
      continue;
    }
    if (c === '"') {
      lit('', true);
      i++;
      while (i < n && src[i] !== '"') {
        const d = src[i];
        if (d === '\\') {
          const e = src[i + 1];
          if (e === '\n') { i += 2; continue; }
          lit(e === '"' || e === '\\' || e === '$' || e === '`' ? e : `\\${e ?? ''}`, true);
          i += 2;
        } else if (d === '$') i = dolar(i, true);
        else if (d === '`') i = invertida(i);
        else {
          // tramo literal hasta el siguiente carácter especial (evita ir letra a letra)
          let k = i + 1;
          while (k < n && src[k] !== '"' && src[k] !== '\\' && src[k] !== '$' && src[k] !== '`') k++;
          lit(src.slice(i, k), true);
          i = k;
        }
      }
      i++;
      continue;
    }
    if (c === '$') {
      if (src[i + 1] === "'") { // $'…' con escapes de C
        let k = i + 2;
        let s = '';
        while (k < n && src[k] !== "'") {
          if (src[k] === '\\' && k + 1 < n) { s += src[k + 1] === 'n' ? '\n' : src[k + 1] === 't' ? '\t' : src[k + 1]; k += 2; } else { s += src[k]; k++; }
        }
        lit(s, true);
        i = k + 1;
        continue;
      }
      if (src[i + 1] === '"') { i++; continue; } // $"…" se lee como "…"
      i = dolar(i, false);
      continue;
    }
    if (c === '`') { i = invertida(i); continue; }
    if (esBlanco(c)) { fin(); i++; continue; }
    if (c === '\n') {
      fin();
      fichas.push({ k: 'op', v: '\n' });
      i++;
      while (pendientes.length) { // cuerpos de los heredocs abiertos en esta línea
        const h = pendientes.shift();
        const cuerpo = [];
        while (i < n) {
          let finL = src.indexOf('\n', i);
          if (finL === -1) finL = n;
          const linea = src.slice(i, finL);
          i = Math.min(finL + 1, n);
          if ((h.tabs ? linea.replace(/^\t+/, '') : linea) === h.delim) break;
          cuerpo.push(linea);
        }
        h.ficha.cuerpo = cuerpo.join('\n');
      }
      continue;
    }
    if (c === '#' && !pal) { const k = src.indexOf('\n', i); i = k === -1 ? n : k; continue; } // comentario
    if (c === ';') { fin(); fichas.push({ k: 'op', v: ';' }); i += src[i + 1] === ';' ? 2 : 1; continue; }
    if (c === '&') {
      fin();
      if (src[i + 1] === '&') { fichas.push({ k: 'op', v: '&&' }); i += 2; continue; }
      if (src[i + 1] === '>') { // &> y &>>: salida y errores a un fichero
        const doble = src[i + 2] === '>';
        fichas.push({ k: 'redir', op: doble ? '&>>' : '&>', fd: null });
        i += doble ? 3 : 2;
        continue;
      }
      fichas.push({ k: 'op', v: '&' });
      i++;
      continue;
    }
    if (c === '|') {
      fin();
      if (src[i + 1] === '|') { fichas.push({ k: 'op', v: '||' }); i += 2; continue; }
      fichas.push({ k: 'op', v: '|' });
      i += src[i + 1] === '&' ? 2 : 1;
      continue;
    }
    if (c === '(') {
      const u = pal && pal.partes[pal.partes.length - 1];
      if (u && u.t === 'lit' && !u.c && u.v.endsWith('=')) { // arr=(a b c): valor desconocido
        const k = cierreDe(src, i);
        parte({ t: 'x' });
        i = k + 1;
        continue;
      }
      if (!pal && src[i + 1] === '(') { // (( aritmética )): ahí «>» compara
        const k = src.indexOf('))', i + 2);
        i = k === -1 ? n : k + 2;
        continue;
      }
      fin();
      fichas.push({ k: 'op', v: '(' });
      i++;
      continue;
    }
    if (c === ')') { fin(); fichas.push({ k: 'op', v: ')' }); i++; continue; }
    if (c === '[' && src[i + 1] === '[' && !pal && (i + 2 >= n || esBlanco(src[i + 2]))) {
      // [[ … ]]: dentro, «<» y «>» comparan y && || ( ) no separan órdenes. Se salta entero.
      let k = i + 2;
      while (k < n && src[k] !== '\n' && !(src[k] === ']' && src[k + 1] === ']')) {
        if (src[k] === '\\') k += 2;
        else if (src[k] === "'") { const q = src.indexOf("'", k + 1); k = q === -1 ? n : q + 1; }
        else if (src[k] === '"') k = finComillasDobles(src, k) + 1;
        else k++;
      }
      lit('[[', false);
      fin();
      i = src[k] === ']' ? k + 2 : k;
      continue;
    }
    if (c === '>' || c === '<') {
      let fd = null;
      if (pal && !pal.citada && pal.partes.length === 1 && pal.partes[0].t === 'lit' && /^[0-9]+$/.test(pal.partes[0].v)) {
        fd = Number(pal.partes[0].v); // 2>…: el número es el descriptor, no una palabra
        pal = null;
      } else fin();
      if (src[i + 1] === '(') { // sustitución de proceso <(…) >(…)
        const k = cierreDe(src, i + 1);
        parte({ t: 'cmd', v: src.slice(i + 2, k) });
        i = k + 1;
        continue;
      }
      if (c === '>') {
        let op = '>';
        i++;
        if (src[i] === '>') { op = '>>'; i++; } else if (src[i] === '|') i++;
        if (src[i] === '&') { op += '&'; i++; }
        fichas.push({ k: 'redir', op, fd });
        continue;
      }
      if (src[i + 1] === '<') {
        if (src[i + 2] === '<') { fichas.push({ k: 'redir', op: '<<<', fd }); i += 3; continue; }
        i += 2;
        let tabs = false;
        if (src[i] === '-') { tabs = true; i++; }
        while (i < n && esBlanco(src[i])) i++;
        let delim = '';
        let citado = false;
        while (i < n && !/[\s;&|<>()]/.test(src[i])) {
          const d = src[i];
          if (d === "'" || d === '"') {
            const q = src.indexOf(d, i + 1);
            delim += src.slice(i + 1, q === -1 ? n : q);
            i = q === -1 ? n : q + 1;
            citado = true;
          } else if (d === '\\') { citado = true; delim += src[i + 1] ?? ''; i += 2; } else { delim += d; i++; }
        }
        const ficha = { k: 'aqui', cuerpo: '', citado };
        fichas.push(ficha);
        if (delim) pendientes.push({ delim, tabs, ficha });
        continue;
      }
      if (src[i + 1] === '&') { fichas.push({ k: 'redir', op: '<&', fd }); i += 2; continue; }
      if (src[i + 1] === '>') { fichas.push({ k: 'redir', op: '<>', fd }); i += 2; continue; }
      fichas.push({ k: 'redir', op: '<', fd });
      i++;
      continue;
    }
    // tramo literal sin comillas hasta el siguiente carácter con significado
    let k = i + 1;
    while (k < n && !/[\s\\'"$`;&|()<>#[]/.test(src[k])) k++;
    lit(src.slice(i, k), false);
    i = k;
  }
  fin();
  return fichas;
}

/** Agrupa las fichas en órdenes simples; «(» y «)» quedan como marcas para acotar los `cd`. */
function segmentar(fichas) {
  const segs = [];
  let seg = null;
  let espera = null;
  const cerrar = () => { if (seg) segs.push(seg); seg = null; espera = null; };
  for (const f of fichas) {
    if (f.k === 'op') {
      cerrar();
      if (f.v === '(') segs.push({ abre: true });
      else if (f.v === ')') segs.push({ cierra: true });
      continue;
    }
    if (!seg) seg = { palabras: [], redirs: [], aquis: [] };
    if (f.k === 'p') {
      if (espera) { espera.destino = f; espera = null; } else seg.palabras.push(f);
    } else if (f.k === 'redir') {
      espera = { op: f.op, fd: f.fd, destino: null };
      seg.redirs.push(espera);
    } else seg.aquis.push(f);
  }
  cerrar();
  return segs;
}

// ───────────────────────── Bash: análisis ─────────────────────────
//
// Recorre las órdenes en secuencia siguiendo los `cd` y las asignaciones de
// variables, y apunta cada modificación con la ZONA de su destino:
//   'proyecto'    fichero fuera de las zonas exentas
//   'brain'       bajo ~/.openbrain/knowledge
//   'remoto'      modificación dentro de un `ssh host '…'` (toca un servidor)
//   'publica'     git push, scp/rsync a otro host, gh pr create, despliegues
//   'desconocida' escritura segura a un destino que no se puede leer ($VAR sin valor)
// Las escrituras a zonas exentas y a /dev/null no se apuntan.

const INCOGNITA = '«?»'; // marca en el texto de una palabra lo que no se pudo resolver
const DISPOSITIVO = /^\/dev\/(?:null|zero|stdin|stdout|stderr|tty|fd\/\d+|u?random)$/;
const TEMPORAL_REMOTO = /^\/(?:tmp|var\/tmp|dev\/shm)(?:\/|$)/;
// Una variable sin valor conocido cuyo nombre dice «temporal» se trata como exenta.
const NOMBRE_TEMPORAL = /te?mp|scratch/i;
const PROF_MAX = 5;
const NADA = new Set();

const fijo = (texto, temporal = false) => ({ texto, completo: true, prefijo: texto, temporal });
/** Variables de entorno que se dan por sabidas. */
function varsIniciales(home, cwd) {
  const vars = new Map([['HOME', fijo(home)], ['TMPDIR', fijo('/tmp', true)]]);
  if (cwd) vars.set('PWD', fijo(cwd));
  return vars;
}

const hijo = (ctx, cambios) => ({ ...ctx, vars: new Map(ctx.vars), prof: ctx.prof + 1, xargs: false, ...cambios });

/** Texto de una palabra con las variables conocidas sustituidas. */
function resolver(pal, ctx) {
  let texto = '';
  let prefijo = null; // texto hasta la primera incógnita
  let temporal = false;
  const incognita = () => { if (prefijo === null) prefijo = texto; texto += INCOGNITA; };
  pal.partes.forEach((p, idx) => {
    if (p.t === 'lit') {
      const tilde = idx === 0 && !p.c && (p.v === '~' || p.v.startsWith('~/'));
      texto += tilde ? ctx.home + p.v.slice(1) : p.v;
    } else if (p.t === 'var') {
      const val = ctx.vars.get(p.v);
      if (val) {
        if (val.temporal) temporal = true;
        if (!val.completo && prefijo === null) prefijo = texto + val.prefijo;
        texto += val.texto;
      } else if (p.def !== undefined) texto += p.def;
      else {
        if (NOMBRE_TEMPORAL.test(p.v)) temporal = true;
        incognita();
      }
    } else if (p.t === 'cmd') {
      if (/^\s*mktemp\b/.test(p.v)) temporal = true;
      if (/^\s*pwd\s*$/.test(p.v) && ctx.cwd) texto += ctx.cwd;
      else incognita();
    } else incognita();
  });
  const completo = prefijo === null;
  return { texto, completo, prefijo: completo ? texto : prefijo, temporal };
}

function zonaDeTexto(texto, ctx) {
  if (DISPOSITIVO.test(texto)) return 'nula';
  if (ctx.marcador && texto.includes('{}')) return ctx.marcador; // find … -exec orden {} \;
  if (ctx.remoto) {
    const abs = texto.startsWith('/') || texto.startsWith('~') || !ctx.cwd ? texto : `${ctx.cwd}/${texto}`;
    return TEMPORAL_REMOTO.test(abs) ? 'exenta' : 'remoto';
  }
  return zonaDeRuta(texto, { home: ctx.home, cwd: ctx.cwd });
}

/** Zona de una orden sin destino explícito (git commit, npm install…): la del directorio actual. */
function zonaCwd(ctx) {
  if (ctx.remoto) return ctx.cwd && TEMPORAL_REMOTO.test(ctx.cwd) ? 'exenta' : 'remoto';
  return ctx.cwd ? zonaDeRuta(ctx.cwd, { home: ctx.home }) : 'proyecto';
}

/**
 * Destino ilegible ($VAR sin valor, parámetro de una función…): se supone bajo el
 * directorio actual. Si este es exento, del Brain o remoto, hereda su zona; si
 * es el proyecto o no se sabe, queda como 'desconocida'.
 */
function zonaIlegible(ctx) {
  const z = zonaCwd(ctx);
  return z === 'proyecto' ? 'desconocida' : z;
}

function zonaDeResuelto(r, ctx) {
  if (r.temporal) return 'exenta';
  if (!r.completo && r.prefijo === '') return zonaIlegible(ctx);
  return zonaDeTexto(r.prefijo, ctx);
}

function anotar(out, regla, zona, destino) {
  if (zona === 'nula' || zona === 'exenta') return;
  out.hechos.push(destino === undefined ? { regla, zona } : { regla, zona, destino });
}

function apuntar(out, regla, lista, ctx) {
  for (const a of lista) anotar(out, regla, zonaDeResuelto(a.r, ctx), a.s);
  if (ctx.xargs) anotar(out, regla, zonaIlegible(ctx)); // … | xargs rm: los destinos llegan por la tubería
}

const esFlag = (a) => a.s.length > 1 && a.s.startsWith('-');

/** Separa posicionales y opciones. `conValor`: opciones que consumen la palabra siguiente. */
function separar(args, conValor = NADA) {
  const pos = [];
  const flags = [];
  const valores = new Map();
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a.s === '--') { pos.push(...args.slice(k + 1)); break; }
    if (esFlag(a)) {
      flags.push(a.s);
      if (conValor.has(a.s) && k + 1 < args.length) { valores.set(a.s, args[k + 1]); k++; }
      continue;
    }
    pos.push(a);
  }
  return { pos, flags, valores };
}

const tiene = (flags, ...nombres) => flags.some((f) => nombres.includes(f));
// -n dentro de un grupo de opciones cortas (rsync -avn, git clean -fdn)
const tieneCorta = (flags, letra) => flags.some((f) => !f.startsWith('--') && f.slice(1).includes(letra));

// ── reglas por orden ──

function reglaSed(args, ctx, out) {
  let enSitio = false;
  let conGuion = false; // guion dado con -e/-f: entonces todos los posicionales son ficheros
  const pos = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a.s === '--') { pos.push(...args.slice(k + 1)); break; }
    if (!esFlag(a)) { pos.push(a); continue; }
    if (a.s.startsWith('--')) {
      if (a.s.startsWith('--in-place')) enSitio = true;
      if (a.s === '--expression' || a.s === '--file') { conGuion = true; k++; } else if (/^--(?:expression|file)=/.test(a.s)) conGuion = true;
      continue;
    }
    if (/^-[a-zA-Z]*i/.test(a.s)) {
      enSitio = true;
      // BSD: «-i ''» lleva el sufijo (vacío) en la palabra siguiente
      if (/i$/.test(a.s) && args[k + 1] && args[k + 1].r.completo && args[k + 1].s === '') k++;
    }
    if (/^-[a-zA-Z]*[ef]$/.test(a.s)) { conGuion = true; k++; }
  }
  if (!enSitio) return;
  apuntar(out, 'sed -i', conGuion ? pos : pos.slice(1), ctx);
}

function reglaPerl(args, ctx, out) {
  let enSitio = false;
  let conCodigo = false;
  const pos = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k];
    if (a.s === '--') { pos.push(...args.slice(k + 1)); break; }
    if (!esFlag(a)) { pos.push(a); continue; }
    if (/^-(?:[0-9]|[pnlasw])*i/.test(a.s)) enSitio = true; // -i, -pi, -pi.bak, -0pi, -lpi
    if (/^-[0-9a-zA-Z]*[eE]$/.test(a.s)) { conCodigo = true; k++; }
  }
  if (!enSitio) return;
  apuntar(out, 'perl -i', conCodigo ? pos : pos.slice(1), ctx);
}

const GIT_CON_VALOR = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix']);
const GIT_MODIFICA = new Set(['merge', 'rebase', 'cherry-pick', 'revert', 'am', 'restore', 'pull', 'rm', 'mv']);
const GIT_ENSAYO_N = new Set(['push', 'clean', 'rm', 'mv']);

function reglaGit(args, ctx, out) {
  let k = 0;
  let dir = null;
  while (k < args.length && esFlag(args[k])) {
    if (args[k].s === '-C' && args[k + 1]) dir = args[k + 1];
    k += GIT_CON_VALOR.has(args[k].s) ? 2 : 1;
  }
  const sub = args[k] ? args[k].s : '';
  const resto = args.slice(k + 1).map((a) => a.s);
  // -n solo es «ensayo» en push, clean, rm y mv; en merge, revert o cherry-pick significa otra cosa
  const ensayo = resto.includes('--dry-run') || (GIT_ENSAYO_N.has(sub) && resto.some((r) => /^-[a-zA-Z]*n/.test(r)));
  const zona = dir ? zonaDeResuelto(dir.r, ctx) : zonaCwd(ctx);
  const nombre = `git ${sub}`;
  if (sub === 'push') { if (!ensayo) anotar(out, nombre, 'publica'); return; }
  if (sub === 'commit') { if (!ensayo) anotar(out, nombre, zona); return; }
  if (GIT_MODIFICA.has(sub)) { if (!ensayo) anotar(out, nombre, zona); return; }
  if (sub === 'apply') { if (!resto.some((r) => /^--(?:check|stat|numstat|summary)$/.test(r))) anotar(out, nombre, zona); return; }
  if (sub === 'reset') { if (resto.some((r) => /^--(?:hard|merge|keep)$/.test(r))) anotar(out, 'git reset --hard', zona); return; }
  if (sub === 'checkout') {
    // solo la forma que descarta cambios: «checkout [ref] -- rutas», «checkout .» o -f
    const corte = resto.indexOf('--');
    if ((corte !== -1 && corte < resto.length - 1) || resto.includes('.') || resto.includes('-f') || resto.includes('--force')) anotar(out, 'git checkout --', zona);
    return;
  }
  if (sub === 'clean') { if (!ensayo && resto.some((r) => r === '--force' || /^-[a-zA-Z]*f/.test(r))) anotar(out, nombre, zona); return; }
  if (sub === 'stash') { if (!['list', 'show'].includes(resto[0])) anotar(out, nombre, zona); }
}

// gestores de paquetes: subórdenes que cambian dependencias o el entorno
const GESTORES = {
  npm: ['install', 'i', 'add', 'remove', 'rm', 'uninstall', 'un', 'update', 'up', 'upgrade', 'ci', 'link', 'dedupe', 'prune', 'publish'],
  pnpm: ['install', 'i', 'add', 'remove', 'rm', 'uninstall', 'un', 'update', 'up', 'upgrade', 'ci', 'link', 'dedupe', 'prune', 'publish'],
  yarn: ['install', 'add', 'remove', 'upgrade', 'up', 'link', 'dedupe', 'publish'],
  bun: ['install', 'i', 'add', 'remove', 'rm', 'update', 'link', 'publish'],
  pip: ['install', 'uninstall'],
  pip3: ['install', 'uninstall'],
  pipx: ['install', 'uninstall', 'upgrade'],
  uv: ['add', 'remove', 'sync', 'lock'],
  poetry: ['add', 'remove', 'install', 'update', 'lock'],
  brew: ['install', 'uninstall', 'upgrade', 'reinstall'],
  apt: ['install', 'remove', 'purge', 'upgrade', 'dist-upgrade', 'autoremove'],
  'apt-get': ['install', 'remove', 'purge', 'upgrade', 'dist-upgrade', 'autoremove'],
  cargo: ['add', 'remove', 'install'],
  go: ['get', 'install'],
  gem: ['install', 'uninstall', 'update'],
  bundle: ['install', 'add', 'update', 'remove'],
  composer: ['install', 'require', 'update', 'remove'],
};
const GESTOR_CON_VALOR = new Set(['--prefix', '-C', '--dir', '--cwd', '--filter', '-w', '--workspace', '--registry', '-t', '--target', '-r', '--requirement', '-c', '--constraint', '-i', '--index-url']);

function reglaGestor(cmd, args, ctx, out) {
  const { pos, flags } = separar(args, GESTOR_CON_VALOR);
  if (tiene(flags, '--dry-run', '--help', '-h')) return;
  const sub = pos[0] ? pos[0].s : '';
  const sub2 = pos[1] ? pos[1].s : '';
  const cambia = GESTORES[cmd].includes(sub)
    || (cmd === 'yarn' && !sub) // «yarn» a secas instala
    || (cmd === 'uv' && sub === 'pip' && ['install', 'uninstall', 'sync'].includes(sub2))
    || (sub === 'audit' && sub2 === 'fix');
  if (!cambia) return;
  anotar(out, `${cmd} ${sub}`.trim(), sub === 'publish' ? 'publica' : zonaCwd(ctx));
}

// gh: acciones que publican en GitHub
const GH_PUBLICA = {
  pr: ['create', 'merge', 'close', 'reopen', 'edit', 'comment', 'review', 'ready'],
  issue: ['create', 'close', 'reopen', 'edit', 'comment', 'delete'],
  release: ['create', 'upload', 'delete', 'edit'],
  repo: ['create', 'delete', 'rename', 'edit', 'sync', 'fork'],
  workflow: ['run', 'enable', 'disable'],
  gist: ['create', 'edit', 'delete'],
};
// despliegues: orden → subórdenes que publican
const DESPLIEGUES = {
  vercel: ['deploy', '--prod', 'promote', 'rollback'],
  railway: ['up', 'deploy', 'redeploy'],
  netlify: ['deploy'],
  firebase: ['deploy'],
  wrangler: ['deploy', 'publish'],
  fly: ['deploy'],
  flyctl: ['deploy'],
};

const FIND_ACCIONES = new Set(['-exec', '-execdir', '-ok', '-okdir']);

function reglaFind(args, ctx, out) {
  let k = 0;
  while (k < args.length && /^-[HLPEXdsx]$/.test(args[k].s)) k++;
  const raices = [];
  while (k < args.length && !/^[-(!]/.test(args[k].s)) raices.push(args[k++]);
  // zona de lo que encuentre: la primera raíz no exenta (o el directorio actual)
  const zonas = raices.length ? raices.map((a) => zonaDeResuelto(a.r, ctx)) : [zonaCwd(ctx)];
  const zona = zonas.find((z) => z !== 'exenta' && z !== 'nula') ?? 'exenta';
  for (; k < args.length; k++) {
    const s = args[k].s;
    if (s === '-delete') anotar(out, 'find -delete', zona);
    else if (FIND_ACCIONES.has(s)) {
      let f = k + 1;
      while (f < args.length && args[f].s !== ';' && args[f].s !== '+') f++;
      const sub = args.slice(k + 1, f);
      if (sub.length) despachar(sub.map((a) => a.pal), hijo(ctx, { marcador: zona }), out, { aquis: [] });
      k = f;
    }
  }
}

const SSH_CON_VALOR = new Set(['-b', '-B', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w']);

function reglaSsh(args, seg, ctx, out) {
  let k = 0;
  while (k < args.length && esFlag(args[k])) k += SSH_CON_VALOR.has(args[k].s) ? 2 : 1;
  if (!args[k]) return;
  k++;
  while (k < args.length && esFlag(args[k])) k += SSH_CON_VALOR.has(args[k].s) ? 2 : 1; // ssh host -t 'orden'
  const resto = args.slice(k);
  // Lo que se ejecuta allí modifica un servidor: mismas reglas, zona 'remoto'.
  const remoto = hijo(ctx, { remoto: true, cwd: null, home: '~', vars: varsIniciales('~', null) });
  const orden = resto.map((a) => a.s).join(' ');
  if (orden.trim()) analizarOrden(orden, remoto, out);
  // ssh host <<EOF … | ssh host bash -s <<EOF …: el cuerpo es el guion remoto
  if (!orden.trim() || /^\s*(?:sudo\s+)?(?:ba|z|da)?sh(?:\s+-[a-zA-Z]+)*\s*$/.test(orden)) {
    for (const h of seg.aquis) analizarOrden(h.cuerpo, hijo(remoto), out);
  }
}

function reglaShell(args, seg, ctx, out) {
  const k = args.findIndex((a) => esFlag(a) && !a.s.startsWith('--') && a.s.endsWith('c'));
  if (k !== -1) { if (args[k + 1]) analizarOrden(args[k + 1].s, hijo(ctx), out); return; }
  const { pos, flags } = separar(args);
  // sin fichero de guion (o con -s), el guion llega por la entrada: el heredoc
  if (!pos.length || tieneCorta(flags, 's')) for (const h of seg.aquis) analizarOrden(h.cuerpo, hijo(ctx), out);
}

const PY_CON_VALOR = new Set(['-W', '-X', '-Q']);
const NODE_CON_VALOR = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '--input-type']);

/** Sustituye en un heredoc sin comillas las variables de shell conocidas. */
function expandirCuerpo(h, ctx) {
  if (h.citado) return h.cuerpo;
  return h.cuerpo.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (m, a, b) => {
    const val = ctx.vars.get(a ?? b);
    return val ? val.texto : m;
  });
}

function reglaInterprete(leng, args, seg, ctx, out) {
  const py = leng === 'py';
  let codigo = null;
  let argv = [];
  let k = 0;
  for (; k < args.length; k++) {
    const a = args[k];
    if (!esFlag(a)) break;
    if (py && a.s === '-m') { // python -m pip install …
      const mod = args[k + 1] ? args[k + 1].s : '';
      if (mod === 'pip') reglaGestor('pip', args.slice(k + 2), ctx, out);
      return;
    }
    if (py ? /^-[a-zA-Z]*c$/.test(a.s) : /^(?:-e|-p|-pe|--eval|--print)$/.test(a.s)) {
      if (!args[k + 1]) return;
      codigo = args[k + 1].s;
      argv = [py ? '-c' : 'node', ...args.slice(k + 2).map((x) => x.s)]; // sys.argv / process.argv
      break;
    }
    if ((py ? PY_CON_VALOR : NODE_CON_VALOR).has(a.s)) k++;
  }
  if (codigo === null) {
    const resto = args.slice(k);
    if (resto.length && resto[0].s !== '-') return; // ejecuta un fichero de guion: opaco
    if (!seg.aquis.length) return;
    codigo = expandirCuerpo(seg.aquis[0], ctx);
    argv = [...(py ? [] : ['node']), ...resto.map((x) => x.s)];
    if (py && !argv.length) argv = [''];
  }
  analizarCodigo(codigo, leng, argv, ctx, out);
}

const CP_CON_VALOR = new Set(['-t', '--target-directory', '-S', '--suffix', '-m', '--mode', '-o', '--owner', '-g', '--group']);
const RSYNC_CON_VALOR = new Set(['-e', '--rsh', '-f', '--filter', '-T', '--temp-dir', '--exclude', '--include', '--exclude-from', '--include-from', '--files-from', '--rsync-path', '--port', '--backup-dir', '--log-file', '--bwlimit', '--timeout', '--link-dest', '--compare-dest', '--copy-dest', '--partial-dir', '--chown', '--chmod', '--info']);
const SCP_CON_VALOR = new Set(['-P', '-i', '-o', '-F', '-c', '-J', '-l', '-S', '-D', '-X']);
const ES_REMOTO = /^[^/\s:]+:/; // usuario@host:ruta

/** cp, install, ditto, ln, rsync, scp: lo que cambia es el DESTINO (último posicional o -t). */
function reglaCopia(cmd, args, ctx, out) {
  const conValor = cmd === 'rsync' ? RSYNC_CON_VALOR : cmd === 'scp' ? SCP_CON_VALOR : CP_CON_VALOR;
  const { pos, flags, valores } = separar(args, conValor);
  if (cmd === 'rsync' && (tiene(flags, '--dry-run', '--list-only') || tieneCorta(flags, 'n'))) return;
  const destino = valores.get('-t') ?? valores.get('--target-directory') ?? (pos.length >= 2 ? pos[pos.length - 1] : null);
  if (!destino) {
    if (cmd === 'ln' && pos.length === 1) anotar(out, cmd, zonaCwd(ctx)); // ln -s origen → enlace en el directorio actual
    else if (ctx.xargs) anotar(out, cmd, zonaIlegible(ctx));
    return;
  }
  if ((cmd === 'rsync' || cmd === 'scp') && ES_REMOTO.test(destino.s)) { anotar(out, `${cmd} a otro host`, 'publica', destino.s); return; }
  anotar(out, cmd, zonaDeResuelto(destino.r, ctx), destino.s);
}

const CURL_CON_VALOR = new Set(['-o', '--output', '-H', '--header', '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '-X', '--request', '-u', '--user', '-A', '--user-agent', '-b', '--cookie', '-c', '--cookie-jar', '-e', '--referer', '-F', '--form', '--form-string', '-m', '--max-time', '--connect-timeout', '-w', '--write-out', '-x', '--proxy', '-T', '--upload-file', '--retry', '-K', '--config', '--resolve', '--cacert', '-E', '--cert', '--key', '-D', '--dump-header', '--output-dir']);

function reglaDescarga(cmd, args, ctx, out) {
  if (cmd === 'curl') {
    let salida = null;
    let remota = false;
    for (let k = 0; k < args.length; k++) {
      const s = args[k].s;
      if (!esFlag(args[k])) continue;
      if (s === '--output' || /^-[a-zA-Z]*o$/.test(s)) { salida = args[k + 1] ?? null; k++; } // -o f, -sSLo f
      else if (s === '--remote-name' || s === '--remote-name-all' || /^-[a-zA-Z]*O/.test(s)) remota = true;
      else if (CURL_CON_VALOR.has(s)) k++;
    }
    if (salida) { if (salida.s !== '-') anotar(out, 'curl -o', zonaDeResuelto(salida.r, ctx), salida.s); } else if (remota) anotar(out, 'curl -O', zonaCwd(ctx));
    return;
  }
  // wget: guarda en el directorio actual salvo -O fichero / -P carpeta / --spider
  const { flags, valores } = separar(args, new Set(['-O', '--output-document', '-P', '--directory-prefix', '-o', '--output-file', '-U', '--user-agent', '--header', '-t', '--tries', '-T', '--timeout', '--post-data']));
  if (tiene(flags, '--spider')) return;
  const salida = valores.get('-O') ?? valores.get('--output-document') ?? valores.get('-P') ?? valores.get('--directory-prefix');
  if (salida) { if (salida.s !== '-') anotar(out, 'wget', zonaDeResuelto(salida.r, ctx), salida.s); return; }
  if (!flags.some((f) => /^-[a-zA-Z]*O-?$/.test(f) || f === '-qO-')) anotar(out, 'wget', zonaCwd(ctx));
}

function reglaArchivo(cmd, args, ctx, out) {
  if (cmd === 'unzip') {
    const { flags, valores } = separar(args, new Set(['-d', '-x']));
    if (flags.some((f) => /^-[a-zA-Z]*[lptZv]/.test(f))) return; // listar, probar o volcar: no escribe
    const d = valores.get('-d');
    anotar(out, 'unzip', d ? zonaDeResuelto(d.r, ctx) : zonaCwd(ctx), d ? d.s : undefined);
    return;
  }
  // tar: el primer grupo de opciones puede ir sin guion (tar xzf f.tgz)
  let letras = '';
  let fichero = null;
  let carpeta = null;
  let largo = '';
  for (let k = 0; k < args.length; k++) {
    const t = args[k].s;
    const grupo = k === 0 && !t.startsWith('-') ? t : !t.startsWith('--') && esFlag(args[k]) ? t.slice(1) : null;
    if (grupo !== null) {
      letras += grupo;
      if (grupo.endsWith('f')) { fichero = args[k + 1] ?? null; k++; } else if (grupo.endsWith('C')) { carpeta = args[k + 1] ?? null; k++; }
    } else if (t === '--file' || t === '--directory') { if (t === '--file') fichero = args[k + 1] ?? null; else carpeta = args[k + 1] ?? null; k++; } else if (t.startsWith('--')) largo += ` ${t}`;
  }
  if (letras.includes('x') || /--(?:extract|get)\b/.test(largo)) anotar(out, 'tar -x', carpeta ? zonaDeResuelto(carpeta.r, ctx) : zonaCwd(ctx), carpeta ? carpeta.s : undefined);
  else if ((letras.includes('c') || /--create\b/.test(largo)) && fichero && fichero.s !== '-') anotar(out, 'tar -c', zonaDeResuelto(fichero.r, ctx), fichero.s);
}

/** Formateadores y linters que reescriben ficheros. */
function reglaFormateador(cmd, args, ctx, out) {
  const s = args.map((a) => a.s);
  const escribe = cmd === 'prettier' ? s.some((x) => x === '--write' || x === '-w')
    : cmd === 'eslint' || cmd === 'stylelint' ? s.includes('--fix')
      : cmd === 'ruff' ? (s[0] === 'format' && !s.includes('--check') && !s.includes('--diff')) || s.includes('--fix')
        : cmd === 'black' || cmd === 'isort' ? !s.includes('--check') && !s.includes('--diff') && s.some((x) => !x.startsWith('-'))
          : cmd === 'gofmt' ? s.some((x) => /^-[a-z]*w/.test(x))
            : cmd === 'biome' ? s.some((x) => x === '--write' || x === '--apply' || x === '--fix')
              : false;
  if (escribe) anotar(out, `${cmd} (reescribe)`, zonaCwd(ctx));
}

const ENVOLTORIOS = new Set(['nohup', 'command', 'builtin', 'exec', 'caffeinate', 'nice', 'ionice', 'stdbuf', 'setsid', 'chronic', 'unbuffer', 'arch', 'time', 'watch']);
const SUDO_CON_VALOR = new Set(['-u', '-g', '-h', '-p', '-U', '-C', '-r', '-t', '-D']);
const XARGS_CON_VALOR = new Set(['-I', '-n', '-P', '-L', '-s', '-d', '-E', '-a', '-J', '-R', '--max-args', '--max-procs', '--delimiter', '--replace']);
const SALTAR = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', 'time', '{', '}', 'fi', 'done', 'esac']);
const SIN_ORDEN = new Set(['select', 'case', 'function']);
const DECLARA = new Set(['export', 'local', 'declare', 'typeset', 'readonly']);
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const BORRA = new Set(['rm', 'rmdir', 'unlink', 'shred']);
const CREA = new Set(['mkdir', 'touch']);
const COPIA = new Set(['cp', 'install', 'ditto', 'ln', 'rsync', 'scp']);
const PERMISOS = new Set(['chmod', 'chown', 'chgrp']);
const FORMATEADORES = new Set(['prettier', 'eslint', 'stylelint', 'ruff', 'black', 'isort', 'gofmt', 'biome']);

/** NOMBRE=valor sin comillas en el nombre → { nombre, valor } (palabra con el resto). */
function asignacion(pal) {
  const p0 = pal.partes[0];
  if (!p0 || p0.t !== 'lit' || p0.c) return null;
  const m = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(p0.v);
  if (!m) return null;
  const resto = p0.v.slice(m[0].length);
  return { nombre: m[1], valor: { partes: [...(resto ? [{ t: 'lit', v: resto, c: false }] : []), ...pal.partes.slice(1)] } };
}

/** Ejecuta la regla de la orden que empieza en pals[0] (ya sin asignaciones ni palabras clave). */
function despachar(pals, ctx, out, seg) {
  let i = 0;
  let cmd = '';
  // envoltorios: la orden real viene detrás
  for (;;) {
    if (i >= pals.length) return;
    const w = resolver(pals[i], ctx).texto;
    cmd = w.includes('/') ? w.slice(w.lastIndexOf('/') + 1) : w;
    const sig = (k) => (pals[k] ? resolver(pals[k], ctx).texto : undefined);
    const saltaFlags = (conValor) => {
      i++;
      while (sig(i) !== undefined && sig(i).length > 1 && sig(i).startsWith('-')) i += conValor.has(sig(i)) ? 2 : 1;
    };
    if (cmd === 'sudo' || cmd === 'doas') { saltaFlags(SUDO_CON_VALOR); continue; }
    if (cmd === 'env') {
      i++;
      while (sig(i) !== undefined && (sig(i).startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(sig(i)))) i += sig(i) === '-u' ? 2 : 1;
      continue;
    }
    if (cmd === 'command' && (sig(i + 1) === '-v' || sig(i + 1) === '-V')) return; // solo consulta
    if (ENVOLTORIOS.has(cmd)) {
      saltaFlags(NADA);
      if (/^\d+(?:\.\d+)?$/.test(sig(i) ?? '')) i++; // nice -n 10, caffeinate -t 60, watch -n 2
      continue;
    }
    if (cmd === 'timeout' || cmd === 'gtimeout') { saltaFlags(new Set(['-s', '--signal', '-k', '--kill-after'])); i++; continue; }
    if (cmd === 'runuser' || cmd === 'su') { // runuser -u usuario -- orden… | su - usuario -c '…'
      const resto = pals.slice(i + 1).map((p) => resolver(p, ctx).texto);
      const corte = resto.indexOf('--');
      // el -c de su/runuser va ANTES del «--»; detrás, un -c es de la orden envuelta (psql -c '…')
      const c = resto.findIndex((x, k) => (x === '-c' || x === '--command') && (corte === -1 || k < corte));
      if (c !== -1) { if (resto[c + 1] !== undefined) analizarOrden(resto[c + 1], hijo(ctx), out); return; }
      if (corte === -1) return;
      i += corte + 2;
      continue;
    }
    if (cmd === 'xargs') { saltaFlags(XARGS_CON_VALOR); ctx = hijo(ctx, { xargs: true, prof: ctx.prof }); continue; }
    if (cmd === 'npx' || cmd === 'pnpx' || cmd === 'bunx') { saltaFlags(new Set(['-p', '--package', '-c', '--call'])); continue; }
    break;
  }
  const args = pals.slice(i + 1).map((pal) => { const r = resolver(pal, ctx); return { pal, r, s: r.texto }; });

  if (cmd === 'sed' || cmd === 'gsed') return reglaSed(args, ctx, out);
  if (cmd === 'perl') return reglaPerl(args, ctx, out);
  if (cmd === 'git') return reglaGit(args, ctx, out);
  if (cmd === 'find' || cmd === 'gfind') return reglaFind(args, ctx, out);
  if (cmd === 'ssh') return reglaSsh(args, seg, ctx, out);
  if (SHELLS.has(cmd)) return reglaShell(args, seg, ctx, out);
  if (cmd === 'eval') return analizarOrden(args.map((a) => a.s).join(' '), hijo(ctx), out);
  if (/^python(?:3(?:\.\d+)?)?$/.test(cmd)) return reglaInterprete('py', args, seg, ctx, out);
  if (cmd === 'node' || cmd === 'nodejs') return reglaInterprete('js', args, seg, ctx, out);
  if (Object.hasOwn(GESTORES, cmd)) return reglaGestor(cmd, args, ctx, out);
  if (COPIA.has(cmd)) return reglaCopia(cmd, args, ctx, out);
  if (cmd === 'curl' || cmd === 'wget') return reglaDescarga(cmd, args, ctx, out);
  if (cmd === 'tar' || cmd === 'unzip') return reglaArchivo(cmd, args, ctx, out);
  if (FORMATEADORES.has(cmd)) return reglaFormateador(cmd, args, ctx, out);
  if (BORRA.has(cmd) || CREA.has(cmd)) {
    const { pos } = separar(args, cmd === 'mkdir' ? new Set(['-m', '--mode']) : cmd === 'touch' ? new Set(['-t', '-d', '-r', '--date', '--reference']) : NADA);
    return apuntar(out, cmd, pos, ctx);
  }
  if (cmd === 'tee') return apuntar(out, 'tee', separar(args).pos.filter((a) => !a.pal.partes.some((p) => p.t === 'cmd')), ctx);
  if (cmd === 'mv') {
    const { pos, valores } = separar(args, CP_CON_VALOR);
    const t = valores.get('-t') ?? valores.get('--target-directory');
    return apuntar(out, 'mv', t ? [...pos, t] : pos, ctx);
  }
  if (PERMISOS.has(cmd)) return apuntar(out, cmd, separar(args).pos.slice(1), ctx);
  if (cmd === 'truncate') return apuntar(out, 'truncate', separar(args, new Set(['-s', '--size', '-r', '--reference'])).pos, ctx);
  if (cmd === 'patch') {
    const { pos, flags, valores } = separar(args, new Set(['-i', '--input', '-d', '--directory', '-o', '--output', '-r', '--reject-file', '-p', '--strip', '-F', '--fuzz', '-B', '-D', '-V', '-Y', '-z']));
    if (tiene(flags, '--dry-run', '--check', '-C')) return undefined;
    const d = valores.get('-o') ?? valores.get('--output') ?? valores.get('-d') ?? valores.get('--directory') ?? pos[0];
    return anotar(out, 'patch', d ? zonaDeResuelto(d.r, ctx) : zonaCwd(ctx), d ? d.s : undefined);
  }
  if (cmd === 'dd') {
    for (const a of args) {
      if (a.s.startsWith('of=')) anotar(out, 'dd of=', zonaDeTexto(a.s.slice(3).replace(/^~(?=\/|$)/, ctx.home), ctx), a.s.slice(3));
    }
    return undefined;
  }
  if (cmd === 'gh') {
    const { pos } = separar(args, new Set(['-R', '--repo']));
    const grupo = pos[0] ? pos[0].s : '';
    if (GH_PUBLICA[grupo] && pos[1] && GH_PUBLICA[grupo].includes(pos[1].s)) anotar(out, `gh ${grupo} ${pos[1].s}`, 'publica');
    return undefined;
  }
  if (Object.hasOwn(DESPLIEGUES, cmd)) {
    const s = args.map((a) => a.s);
    if (s.some((x) => DESPLIEGUES[cmd].includes(x))) anotar(out, `${cmd} (despliegue)`, 'publica');
  }
  return undefined;
}

function analizarSegmento(seg, ctx, out) {
  // sustituciones anidadas: $(…), `…`, <(…), >(…)
  for (const pal of [...seg.palabras, ...seg.redirs.map((r) => r.destino).filter(Boolean)]) {
    for (const p of pal.partes) if (p.t === 'cmd') analizarOrden(p.v, hijo(ctx), out);
  }
  // redirecciones de salida a fichero
  for (const r of seg.redirs) {
    if (!r.destino || r.op.startsWith('<')) continue;
    const res = resolver(r.destino, ctx);
    if ((r.op === '>&' || r.op === '>>&') && /^(?:\d+|-)$/.test(res.texto)) continue; // 2>&1, >&2, >&-
    anotar(out, 'redirección', zonaDeResuelto(res, ctx), res.texto);
  }
  // asignaciones iniciales y palabras clave del shell
  const pals = seg.palabras;
  let i = 0;
  for (; i < pals.length; i++) {
    const asg = asignacion(pals[i]);
    if (asg) { ctx.vars.set(asg.nombre, resolver(asg.valor, ctx)); continue; }
    const p0 = pals[i].partes;
    const w = p0.length === 1 && p0[0].t === 'lit' && !p0[0].c ? p0[0].v : null;
    if (w === null || !SALTAR.has(w)) break;
  }
  if (i >= pals.length) return;
  const w = resolver(pals[i], ctx).texto;
  if (SIN_ORDEN.has(w)) return;
  if (w === 'for') {
    // for f in a b c: la variable toma como valor representativo el primer elemento no exento
    const nombre = pals[i + 1] ? resolver(pals[i + 1], ctx).texto : '';
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(nombre) && pals[i + 2] && resolver(pals[i + 2], ctx).texto === 'in') {
      const items = pals.slice(i + 3).map((p) => resolver(p, ctx));
      const rep = items.find((r) => !['exenta', 'nula'].includes(zonaDeResuelto(r, ctx))) ?? items[0];
      if (rep) ctx.vars.set(nombre, rep);
      else ctx.vars.delete(nombre);
    }
    return;
  }
  if (DECLARA.has(w)) {
    for (const p of pals.slice(i + 1)) {
      const asg = asignacion(p);
      if (asg) ctx.vars.set(asg.nombre, resolver(asg.valor, ctx));
    }
    return;
  }
  if (w === 'cd' || w === 'pushd') {
    const d = pals.slice(i + 1).map((p) => resolver(p, ctx)).find((r) => !(r.texto.length > 1 && r.texto.startsWith('-')));
    if (!d) ctx.cwd = ctx.home;
    else if (d.temporal) ctx.cwd = '/tmp/_';
    else if (d.texto === '-' || (!d.completo && d.prefijo === '')) ctx.cwd = null;
    else if (ctx.remoto) ctx.cwd = d.prefijo.startsWith('/') || d.prefijo.startsWith('~') || !ctx.cwd ? d.prefijo : `${ctx.cwd}/${d.prefijo}`;
    else if (d.prefijo.startsWith('/') || d.prefijo.startsWith('~') || ctx.cwd) ctx.cwd = normalizarRuta(d.prefijo, { home: ctx.home, cwd: ctx.cwd });
    else ctx.cwd = d.prefijo.split('/').includes('scratchpad') ? '/tmp/_' : null;
    return;
  }
  despachar(pals.slice(i), ctx, out, seg);
}

function analizarOrden(src, ctx, out) {
  if (ctx.prof > PROF_MAX || typeof src !== 'string' || !src.trim()) return;
  const pila = []; // un `cd` dentro de ( … ) no sale del paréntesis
  for (const seg of segmentar(trocear(src))) {
    if (seg.abre) pila.push(ctx.cwd);
    else if (seg.cierra) { if (pila.length) ctx.cwd = pila.pop(); } else analizarSegmento(seg, ctx, out);
  }
}

// ───────────────────────── Bash: código en línea ─────────────────────────
//
// `python3 - <<EOF`, `python3 -c '…'`, `node -e '…'`: en los datos reales es la
// forma MÁS usada de editar ficheros desde Bash (más que sed -i). No se
// interpreta el código: se buscan las llamadas que escriben en disco y se
// intenta leer su destino cuando es un literal o una variable asignada a un
// literal en el mismo guion. Si escribe y el destino no se puede leer, la zona
// es 'desconocida'.

const DESCONOCIDO = Object.freeze({ texto: INCOGNITA, completo: false, prefijo: '', temporal: false });
const TEMPORAL = Object.freeze({ texto: '/tmp/_', completo: true, prefijo: '/tmp/_', temporal: true });

/** Índice del cierre del paréntesis, corchete o llave abierto en `i`, saltando cadenas. */
function finDeGrupo(src, i) {
  let prof = 0;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (c === '\\') j++;
    else if (c === '"' || c === "'" || c === '`') j = finDeCadena(src, j);
    else if (c === '(' || c === '[' || c === '{') prof++;
    else if (c === ')' || c === ']' || c === '}') { prof--; if (prof === 0) return j; }
  }
  return src.length;
}

/** Índice de la comilla que cierra la cadena abierta en `i` (admite ''' y """). */
function finDeCadena(src, i) {
  const c = src[i];
  const cierre = c !== '`' && src.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
  for (let j = i + cierre.length; j < src.length; j++) {
    if (src[j] === '\\') j++;
    else if (src.startsWith(cierre, j)) return j + cierre.length - 1;
  }
  return src.length;
}

/** Argumentos de la llamada cuyo «(» está en `abre`. */
function argsDeLlamada(src, abre) {
  const fin = finDeGrupo(src, abre);
  const args = [];
  let prof = 0;
  let ini = abre + 1;
  for (let j = abre; j < fin; j++) {
    const c = src[j];
    if (c === '\\') j++;
    else if (c === '"' || c === "'" || c === '`') j = finDeCadena(src, j);
    else if (c === '(' || c === '[' || c === '{') prof++;
    else if (c === ')' || c === ']' || c === '}') prof--;
    else if (c === ',' && prof === 1) { args.push(src.slice(ini, j).trim()); ini = j + 1; }
  }
  const ultimo = src.slice(ini, fin).trim();
  if (ultimo || args.length) args.push(ultimo);
  return args;
}

/** Expresión a la izquierda del punto de `x.metodo(`: un nombre o una llamada tipo Path('…'). */
function receptor(src, punto) {
  let j = punto - 1;
  while (j >= 0 && src[j] === ' ') j--;
  const fin = j + 1;
  if (src[j] === ')') {
    let prof = 0;
    for (; j >= 0; j--) {
      if (src[j] === ')') prof++;
      else if (src[j] === '(' && --prof === 0) break;
    }
    j--;
  }
  while (j >= 0 && /[\w.]/.test(src[j])) j--;
  return src.slice(j + 1, fin).trim();
}

function concatenar(a, b) {
  const texto = a.texto + b.texto;
  const temporal = a.temporal || b.temporal;
  if (!a.completo) return { texto, completo: false, prefijo: a.prefijo, temporal };
  return { texto, completo: b.completo, prefijo: b.completo ? texto : a.texto + b.prefijo, temporal };
}

/** Une como os.path.join: un componente absoluto posterior descarta lo anterior. */
function unirRuta(a, b) {
  if (b.completo ? b.texto.startsWith('/') || b.texto.startsWith('~') : b.prefijo.startsWith('/')) return b;
  if (!a.texto || a.texto.endsWith('/')) return concatenar(a, b);
  return concatenar(concatenar(a, fijo('/')), b);
}

/** Parte `a + b / c` por los operadores de nivel superior. */
function partirOperadores(e) {
  const trozos = [];
  let ini = 0;
  let op = null;
  for (let j = 0; j < e.length; j++) {
    const c = e[j];
    if (c === '\\') j++;
    else if (c === '"' || c === "'" || c === '`') j = finDeCadena(e, j);
    else if (c === '(' || c === '[' || c === '{') j = finDeGrupo(e, j);
    else if ((c === '+' || c === '/') && e[j + 1] !== c && e[j - 1] !== c && e[j + 1] !== '=') {
      trozos.push({ op, txt: e.slice(ini, j).trim() });
      op = c;
      ini = j + 1;
    }
  }
  trozos.push({ op, txt: e.slice(ini).trim() });
  return trozos.every((t) => t.txt) ? trozos : [{ op: null, txt: e }];
}

/** Recorta una expresión en el primer «;» o comentario de nivel superior (F='a.py'; s=open(F)…). */
function hastaFinDeSentencia(e) {
  for (let j = 0; j < e.length; j++) {
    const c = e[j];
    if (c === '\\') j++;
    else if (c === '"' || c === "'" || c === '`') j = finDeCadena(e, j);
    else if (c === '(' || c === '[' || c === '{') j = finDeGrupo(e, j);
    else if (c === ';' || c === '#' || (c === '/' && e[j + 1] === '/')) return e.slice(0, j).trim();
  }
  return e.trim();
}

const FN_IDENTIDAD = new Set(['abspath', 'realpath', 'normpath', 'normalize', 'str', 'String', 'Path', 'PurePath', 'PosixPath', 'fspath', 'resolve', 'join', 'expanduser', 'dirname']);
// métodos de pathlib que no sacan la ruta de su carpeta: p.resolve(), p.with_suffix('.bak')…
const METODO_MISMA_ZONA = new Set(['resolve', 'absolute', 'expanduser', 'with_suffix', 'with_name', 'with_stem']);
const FN_TEMPORAL = new Set(['gettempdir', 'tmpdir', 'mkdtemp', 'mkstemp', 'mktemp', 'mkdtempSync', 'NamedTemporaryFile', 'TemporaryDirectory']);

/** Valor de una expresión de ruta de Python o JavaScript, hasta donde se pueda leer sin ejecutar. */
function evaluar(expr, env, prof = 0) {
  let e = String(expr ?? '').trim();
  if (!e || prof > 6) return DESCONOCIDO;
  while (e.startsWith('(') && finDeGrupo(e, 0) === e.length - 1) e = e.slice(1, -1).trim();
  const { ctx } = env;

  const trozos = partirOperadores(e);
  if (trozos.length > 1) {
    let acc = evaluar(trozos[0].txt, env, prof + 1);
    for (const t of trozos.slice(1)) {
      const v = evaluar(t.txt, env, prof + 1);
      acc = t.op === '/' ? unirRuta(acc, v) : concatenar(acc, v);
    }
    return acc;
  }

  // literal de cadena: 'x', "x", f'{a}/x', `${a}/x`
  let m = /^([rbfuRBFU]{0,2})('''|"""|'|"|`)/.exec(e);
  if (m) {
    const ini = m[1].length;
    if (finDeCadena(e, ini) !== e.length - 1) return DESCONOCIDO; // 'x'.format(…), 'a' 'b'…
    const cuerpo = e.slice(ini + m[2].length, e.length - m[2].length);
    const interp = /f/i.test(m[1]) ? /\{([^{}]*)\}/g : m[2] === '`' ? /\$\{([^{}]*)\}/g : null;
    let acc = fijo('');
    let pos = 0;
    const suelto = (t) => {
      // variable de shell sin valor dentro del código: «?» del troceo o $NOMBRE de un heredoc
      const sh = /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/.exec(t);
      const marca = t.indexOf(INCOGNITA);
      const corte = marca === -1 ? (sh ? sh.index : -1) : sh ? Math.min(marca, sh.index) : marca;
      if (corte === -1) return fijo(t);
      return { texto: t, completo: false, prefijo: t.slice(0, corte), temporal: Boolean(sh && NOMBRE_TEMPORAL.test(sh[1])) };
    };
    if (interp) {
      for (const x of cuerpo.matchAll(interp)) {
        acc = concatenar(concatenar(acc, suelto(cuerpo.slice(pos, x.index))), evaluar(x[1].split(/[:!]/)[0], env, prof + 1));
        pos = x.index + x[0].length;
      }
    }
    return concatenar(acc, suelto(cuerpo.slice(pos)));
  }

  // os.environ['HOME'], process.env.HOME, sys.argv[1], process.argv[2]
  m = /^(?:os\.environ\[\s*['"](\w+)['"]\s*\]|os\.environ\.get\(\s*['"](\w+)['"]\s*\)|os\.getenv\(\s*['"](\w+)['"]\s*\)|process\.env\.(\w+))$/.exec(e);
  if (m) return ctx.vars.get(m[1] ?? m[2] ?? m[3] ?? m[4]) ?? DESCONOCIDO;
  m = /^(?:sys|process)\.argv\[\s*(\d+)\s*\]$/.exec(e);
  if (m) {
    const v = env.argv[Number(m[1])];
    if (typeof v !== 'string') return DESCONOCIDO;
    const corte = v.indexOf(INCOGNITA);
    return corte === -1 ? fijo(v) : { texto: v, completo: false, prefijo: v.slice(0, corte), temporal: false };
  }

  // llamadas conocidas: os.path.join(a, b), Path(a), os.path.expanduser('~/x'), Path.home()…
  m = /^([A-Za-z_][\w.]*)\s*\(/.exec(e);
  if (m && finDeGrupo(e, m[0].length - 1) === e.length - 1) {
    const fn = m[1].split('.').pop();
    const args = argsDeLlamada(e, m[0].length - 1);
    const dueno = m[1].includes('.') ? m[1].slice(0, m[1].lastIndexOf('.')) : '';
    if (dueno && /^[A-Za-z_]\w*$/.test(dueno) && !['os', 'path', 'pathlib', 'shutil', 'fs'].includes(dueno)) {
      if (METODO_MISMA_ZONA.has(fn)) return evaluar(dueno, env, prof + 1);
      if (fn === 'joinpath') return args.reduce((acc, a) => unirRuta(acc, evaluar(a, env, prof + 1)), evaluar(dueno, env, prof + 1));
    }
    if (fn === 'home' || fn === 'homedir') return fijo(ctx.home);
    if (fn === 'getcwd' || fn === 'cwd') return fijo(ctx.cwd ?? '.');
    if (FN_TEMPORAL.has(fn)) return TEMPORAL;
    if (FN_IDENTIDAD.has(fn) && args.length) {
      let acc = evaluar(args[0], env, prof + 1);
      for (const a of args.slice(1)) {
        if (/^[A-Za-z_]\w*\s*=(?!=)/.test(a)) continue; // argumento con nombre
        acc = unirRuta(acc, evaluar(a, env, prof + 1));
      }
      if (fn === 'expanduser' && /^~(?=\/|$)/.test(acc.texto)) {
        return { ...acc, texto: ctx.home + acc.texto.slice(1), prefijo: ctx.home + acc.prefijo.slice(1) };
      }
      return acc;
    }
    return DESCONOCIDO;
  }

  // nombre: se busca su asignación (o su bucle) en el propio código
  if (/^[A-Za-z_]\w*$/.test(e)) {
    if (e === '__file__' || e === '__dirname') return fijo(ctx.cwd ?? '.');
    if (env.memo.has(e)) return env.memo.get(e);
    env.memo.set(e, DESCONOCIDO); // corta las referencias circulares
    let v = DESCONOCIDO;
    const asig = new RegExp(`(?:^|[\\n;{])[ \\t]*(?:(?:const|let|var)\\s+)?${e}\\s*(?::[^=\\n]+)?=(?![=>])\\s*([^\\n]+)`).exec(env.codigo);
    const bucle = new RegExp(`\\bfor\\s*\\(?\\s*(?:(?:const|let|var)\\s+)?${e}\\s+(?:in|of)\\s+([^\\n]+)`).exec(env.codigo);
    if (asig) {
      v = evaluar(hastaFinDeSentencia(asig[1]), env, prof + 1);
    } else if (bucle) {
      // for f in ['a', 'b'] | for f in glob.glob('src/*.py') | for (const f of [...])
      const fuente = bucle[1].trim().replace(/\)?\s*[:{]?\s*$/, '');
      const lista = /^[[(]/.test(fuente) ? argsDeLlamada(fuente, 0) : null;
      const glob = /^(?:sorted\()?(?:glob\.)?i?glob\(/.exec(fuente);
      if (lista && lista.length) v = evaluar(lista[0], env, prof + 1);
      else if (glob) v = evaluar(argsDeLlamada(fuente, glob[0].length - 1)[0], env, prof + 1);
    }
    if (!v.completo && v.prefijo === '' && NOMBRE_TEMPORAL.test(e)) v = { ...v, temporal: true };
    env.memo.set(e, v);
    return v;
  }
  return DESCONOCIDO;
}

const entreComillas = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** Orden de shell lanzada desde el código: 'git push' o ['git', 'push'] (más argumentos sueltos). */
function ordenDesdeCodigo(args, env) {
  if (!args.length) return '';
  const partes = [];
  for (const a of args.slice(0, 2)) {
    if (/^\[/.test(a)) {
      for (const x of argsDeLlamada(a, 0)) partes.push(entreComillas(evaluar(x, env).texto));
    } else if (/^[rbfuRBFU]{0,2}['"`]/.test(a)) {
      const v = evaluar(a, env);
      partes.push(partes.length ? entreComillas(v.texto) : v.texto); // el primero puede ser la orden entera
    } else break;
  }
  return partes.join(' ');
}

const JS_FS = String.raw`(?:fs|fsp|fsPromises|promises)(?:\.promises)?\.`;
const RE_PY = {
  open: /\bopen\s*\(/g,
  escribeReceptor: /\.write_(?:text|bytes)\s*\(/g,
  tocaReceptor: /\.(?:unlink|rmdir|touch|mkdir)\s*\(/g,
  uno: /\b(?:os\.(?:remove|unlink|rmdir|makedirs|mkdir|truncate)|shutil\.rmtree)\s*\(/g,
  copia: /\bshutil\.(?:copy2?|copyfile|copytree)\s*\(/g,
  mueve: /\b(?:shutil\.move|os\.(?:rename|replace|renames))\s*\(/g,
  orden: /\b(?:os\.system|os\.popen|subprocess\.(?:run|call|check_call|check_output|Popen|getoutput))\s*\(/g,
};
const RE_JS = {
  uno: new RegExp(String.raw`\b(?:writeFileSync|appendFileSync|createWriteStream|truncateSync|rmSync|unlinkSync|rmdirSync|mkdirSync)\s*\(|\b${JS_FS}(?:writeFile|appendFile|rm|unlink|rmdir|mkdir|truncate)\s*\(`, 'g'),
  copia: new RegExp(String.raw`\b(?:copyFileSync|cpSync)\s*\(|\b${JS_FS}(?:copyFile|cp)\s*\(`, 'g'),
  mueve: new RegExp(String.raw`\brenameSync\s*\(|\b${JS_FS}rename\s*\(`, 'g'),
  // exec( a secas, no el .exec() de una expresión regular
  orden: /\b(?:execSync|execFileSync|spawnSync)\s*\(|\bchild_process\.(?:exec|execFile|spawn)\s*\(|(?<![.\w])(?:exec|execFile|spawn)\s*\(/g,
};

function analizarCodigo(codigo, leng, argv, ctx, out) {
  if (typeof codigo !== 'string' || !codigo.trim() || ctx.prof > PROF_MAX) return;
  const env = { codigo, argv, ctx, memo: new Map() };
  const nombre = leng === 'py' ? 'python' : 'node';
  const llamadas = (re) => [...codigo.matchAll(re)].map((m) => argsDeLlamada(codigo, m.index + m[0].length - 1));
  const apunta = (regla, expr) => {
    if (expr === undefined) return;
    const v = evaluar(expr, env);
    anotar(out, `${nombre}: ${regla}`, zonaDeResuelto(v, ctx), v.texto);
  };
  const lanza = (args) => {
    const orden = ordenDesdeCodigo(args, env);
    if (orden.trim()) analizarOrden(orden, hijo(ctx), out);
  };

  if (leng === 'py') {
    for (const args of llamadas(RE_PY.open)) {
      // escribe si el modo (2.º argumento o mode=) lleva w, a, x o +
      const modo = args.slice(1).map((a) => /^(?:mode\s*=\s*)?['"]([a-zA-Z+]*)['"]$/.exec(a)).find((m, k) => m && (k === 0 || /^mode/.test(args[k + 1])));
      if (modo && /[wax+]/.test(modo[1])) apunta('open(…, w)', args[0]);
    }
    for (const m of codigo.matchAll(RE_PY.escribeReceptor)) apunta('write_text', receptor(codigo, m.index));
    for (const m of codigo.matchAll(RE_PY.tocaReceptor)) {
      const r = receptor(codigo, m.index);
      if (r && !/^(?:os|shutil|fs)$/.test(r)) apunta('Path.unlink/mkdir', r);
    }
    for (const args of llamadas(RE_PY.uno)) apunta('os.remove/makedirs', args[0]);
    for (const args of llamadas(RE_PY.copia)) apunta('shutil.copy', args[1]);
    for (const args of llamadas(RE_PY.mueve)) { apunta('mover', args[0]); apunta('mover', args[1]); }
    for (const args of llamadas(RE_PY.orden)) lanza(args);
    return;
  }
  for (const args of llamadas(RE_JS.uno)) apunta('fs.writeFile/rm', args[0]);
  for (const args of llamadas(RE_JS.copia)) apunta('fs.copyFile', args[1]);
  for (const args of llamadas(RE_JS.mueve)) { apunta('fs.rename', args[0]); apunta('fs.rename', args[1]); }
  for (const args of llamadas(RE_JS.orden)) lanza(args);
}

// ───────────────────────── clasificación de llamadas ─────────────────────────

function contextoInicial({ home = os.homedir(), cwd = null } = {}) {
  const h = sinBarraFinal(String(home || ''));
  const c = typeof cwd === 'string' && cwd.startsWith('/') ? normalizarRuta(cwd, { home: h }) : null;
  return { home: h, cwd: c, vars: varsIniciales(h, c), remoto: false, prof: 0, xargs: false, marcador: null };
}

/**
 * Modificaciones que hace un comando de Bash: lista de { regla, zona, destino? }
 * con zona 'proyecto' | 'brain' | 'remoto' | 'publica' | 'desconocida'. Vacía si
 * no modifica nada o solo escribe en zonas exentas. Sirve para depurar por qué
 * esMutacionBash() dice lo que dice.
 * `cwd` es el directorio desde el que se lanza (para resolver rutas relativas).
 */
export function analizarBash(command, opciones) {
  const out = { hechos: [] };
  if (typeof command !== 'string' || !command.trim()) return out.hechos;
  try {
    analizarOrden(command, contextoInicial(opciones), out);
  } catch {
    // Un comando que el troceo no entiende no debe tumbar la medición ni un
    // hook: vale lo apuntado hasta ese punto.
  }
  return out.hechos;
}

/**
 * ¿Este comando de Bash modifica ficheros del proyecto (o del Brain), toca un
 * servidor o publica? Heurística CONSERVADORA: ante la duda sobre SI escribe,
 * dice que no; lo que no puede fallar es marcar un comando de solo lectura.
 *
 * Verdadero para:
 *  - sed -i / perl -pi sobre ficheros no exentos
 *  - redirección > >> &> a un fichero no exento (no 2>&1, >&2, >/dev/null, ni
 *    los «>» de [[ … ]], (( … )), comillas, comentarios o cuerpos de heredoc),
 *    incluido «cat > f <<EOF»
 *  - tee, rm, rmdir, mv, cp/ln/install (por su destino), mkdir, touch, chmod,
 *    chown, truncate, patch, dd of=, tar -x/-c, unzip, curl -o, wget
 *  - find … -delete y find … -exec <orden que modifica>; … | xargs rm
 *  - git commit|merge|rebase|cherry-pick|revert|am|apply|restore|pull|rm|mv|
 *    stash|clean -f|reset --hard|checkout -- rutas, y git push (publica)
 *  - npm|pnpm|yarn|bun install|i|add|remove|uninstall|update|ci…, pip install,
 *    uv, poetry, brew, apt, cargo, go get, gem, bundle, composer
 *  - prettier --write, eslint --fix, ruff format/--fix, black, gofmt -w, biome --write
 *  - gh pr|issue|release|repo create/merge/…, scp y rsync a otro host,
 *    vercel/railway/netlify/firebase/wrangler/fly deploy
 *  - lo anterior dentro de bash -c '…', eval, $(…), sudo, env, xargs, timeout…,
 *    y dentro de ssh host '…' (ahí cuenta como modificar el servidor)
 *  - python3 -c / python3 - <<EOF / node -e / node <<EOF cuyo código escribe en
 *    disco: open(…, 'w'), write_text, shutil.*, os.remove, fs.writeFileSync…
 *
 * Falso para lecturas (ls, cat, grep, rg, find sin -delete, git status|log|
 * diff|show, node --test, npm test…) y para escrituras solo a zonas exentas
 * (/tmp, …/scratchpad/…, ~/.claude, ~/.openbrain que no sea knowledge) o a
 * variables temporales ($(mktemp), $TMPDIR, nombres con «tmp» o «scratch»).
 *
 * Sigue los `cd` y las asignaciones VAR=valor del propio comando. Una escritura
 * segura a un destino ilegible ($VAR sin valor conocido) cuenta como mutación.
 *
 * NO cubre (devuelve falso aunque modifiquen):
 *  - guiones ejecutados desde fichero: ./x.sh, node x.mjs, python x.py, make,
 *    npm run <script>, y el `npm run build` que escribe dist/
 *  - cambios por API o servicio: curl -X POST, psql/sqlite3, docker,
 *    systemctl, kubectl
 *  - código en línea de otros lenguajes (ruby -e, php -r, awk con «> f»
 *    dentro del programa) y escrituras de Python/JS por vías no listadas
 *    (pandas.to_csv, json.dump sobre un descriptor ya abierto…)
 *  - git add, git tag, git branch, git switch/checkout de rama (no tocan
 *    ficheros de trabajo de forma destructiva)
 *  - tuberías hacia un intérprete (cat <<EOF | python3), funciones y alias
 *    definidos en el propio comando, eval de texto calculado
 *  - destinos calculados: globs complejos, ${VAR%…}, arrays
 */
export function esMutacionBash(command, opciones) {
  return analizarBash(command, opciones).length > 0;
}

// node …/brain-cli.mjs [opciones] buscar|abrir|leer|registrar
const RE_CLI = /brain-cli\.mjs["']?(?:\s+--?[\w-]+(?:=\S+)?)*\s+["']?(buscar|abrir|leer|registrar)\b/g;
// «.openbrain/knowledge», también partido por path.join: '.openbrain', 'knowledge'
const RE_MENCION_BRAIN = /\.openbrain(?:\/|["']\s*[,/+]\s*["']\/?)knowledge(?![\w-])/;

function clasificarBash(command, opciones) {
  if (typeof command !== 'string' || !command.trim()) return { tipo: null, via: null };
  const facetas = [];
  const cli = new Set();
  for (const m of command.matchAll(RE_CLI)) cli.add(m[1] === 'registrar' ? 'escritura' : 'lectura');
  if (cli.has('escritura')) facetas.push({ tipo: 'escritura', via: 'cli' });
  if (cli.has('lectura')) facetas.push({ tipo: 'lectura', via: 'cli' });

  const hechos = analizarBash(command, opciones);
  const menciona = RE_MENCION_BRAIN.test(command);
  // Si el comando nombra el almacén, una escritura a destino ilegible se le atribuye a él.
  const esDelBrain = (h) => h.zona === 'brain' || (menciona && h.zona === 'desconocida');
  if (hechos.some(esDelBrain)) facetas.push({ tipo: 'escritura', via: 'bash' });
  else if (menciona) facetas.push({ tipo: 'lectura', via: 'bash' });
  if (hechos.some((h) => !esDelBrain(h))) facetas.push({ tipo: 'edicion', via: 'bash' });

  if (!facetas.length) return { tipo: null, via: null };
  const [principal, ...resto] = facetas;
  return resto.length ? { ...principal, ademas: resto } : principal;
}

/**
 * Clasifica una llamada a herramienta.
 *   → { tipo: 'lectura' | 'escritura' | 'edicion' | null, via: 'mcp' | 'fichero' | 'bash' | 'cli' | null, fichero? }
 * 'lectura' y 'escritura' son del Brain; 'edicion' es modificar el proyecto.
 *
 * Extras sobre esa forma:
 *  - `exenta: true` (con tipo null) si es un Edit/Write a una zona exenta.
 *  - `ademas: [{ tipo, via }]` solo en un Bash compuesto que hace varias cosas
 *    (p. ej. lee el Brain Y edita el proyecto). `tipo` sigue la prioridad
 *    brain-cli > almacén > edición; quien necesite saber si ADEMÁS edita debe
 *    mirar `ademas`.
 * `cwd` (opcional) resuelve las rutas relativas.
 */
export function clasificarLlamada(toolName, toolInput, { home = os.homedir(), cwd = null } = {}) {
  const nombre = typeof toolName === 'string' ? toolName : '';
  const input = toolInput && typeof toolInput === 'object' ? toolInput : {};

  const mcp = RE_MCP_BRAIN.exec(nombre);
  if (mcp) {
    if (LECTURA.has(mcp[1])) return { tipo: 'lectura', via: 'mcp' };
    if (ESCRITURA.has(mcp[1])) return { tipo: 'escritura', via: 'mcp' };
    return { tipo: null, via: null };
  }

  if (HERRAMIENTAS_EDICION.has(nombre)) {
    const ruta = input.file_path ?? input.notebook_path;
    // Sin ruta la llamada fallará, pero es un intento de edición: no se le da el beneficio de la duda.
    if (typeof ruta !== 'string' || !ruta.trim()) return { tipo: 'edicion', via: 'fichero' };
    const fichero = normalizarRuta(ruta, { home, cwd });
    const zona = zonaDeRuta(fichero, { home });
    if (zona === 'brain') return { tipo: 'escritura', via: 'fichero', fichero };
    if (zona === 'exenta') return { tipo: null, via: null, fichero, exenta: true };
    return { tipo: 'edicion', via: 'fichero', fichero };
  }

  if (HERRAMIENTAS_CONSULTA.has(nombre)) {
    // Read: file_path · Grep: path · Glob: path y/o un patrón absoluto
    const rutas = [input.file_path, input.path, nombre === 'Glob' ? input.pattern : null].filter((r) => typeof r === 'string' && r.trim());
    for (const r of rutas) {
      if (zonaDeRuta(r, { home, cwd }) === 'brain') return { tipo: 'lectura', via: 'fichero', fichero: normalizarRuta(r, { home, cwd }) };
    }
    // Grep y Glob sin ruta buscan en el directorio actual
    if (nombre !== 'Read' && !rutas.length && typeof cwd === 'string' && zonaDeRuta(cwd, { home }) === 'brain') {
      return { tipo: 'lectura', via: 'fichero', fichero: normalizarRuta(cwd, { home }) };
    }
    return { tipo: null, via: null };
  }

  if (nombre === 'Bash') return clasificarBash(input.command, { home, cwd });
  return { tipo: null, via: null };
}

// ───────────────────────── mensajes de la persona ─────────────────────────

// Texto que empieza por una de estas etiquetas lo ha escrito la app, no la persona.
const AVISOS = [
  'task-notification', 'scheduled-task', 'relay', 'project_claude_message', 'local-command-stdout',
  'local-command-stderr', 'local-command-caveat', 'command-name', 'command-message', 'bash-input',
  'bash-stdout', 'bash-stderr', 'agent-message', 'cross-session-message', 'teammate-message',
  'tools-used-before-summary', 'artifact-content-authored-by-others', 'user-prompt-submit-hook',
  'system-reminder', 'system-note',
];
const RE_AVISO = new RegExp(`^<(?:${AVISOS.join('|')})\\b`);
// Bloques que la app intercala en un mensaje real: se quitan y se conserva el resto.
const RE_INYECTADO = /<(system-reminder|system-note|ide_opened_file|ide_selection)\b[^>]*>[\s\S]*?<\/\1>/g;
const RE_AVISO_SUELTO = /^(?:\[Request interrupted|Caveat: The messages below were generated|This session is being continued from a previous conversation)/;
const ENTIDADES = { '&lt;': '<', '&gt;': '>', '&amp;': '&', '&quot;': '"', '&#39;': "'", '&apos;': "'" };

/** Corta a `max` caracteres sin partir un par suplente. */
function recortar(texto, max) {
  if (texto.length <= max) return texto;
  const alto = texto.charCodeAt(max - 1);
  return texto.slice(0, alto >= 0xd800 && alto <= 0xdbff ? max - 1 : max);
}

/**
 * Texto de un mensaje escrito por la persona, o null si la entrada no lo es
 * (resultado de herramienta, aviso del sistema, resumen de compactación,
 * mensaje de otro agente, interrupción, subagente…).
 */
export function textoDeUsuario(entrada) {
  if (!entrada || typeof entrada !== 'object' || entrada.type !== 'user') return null;
  if (entrada.isSidechain === true || typeof entrada.agentId === 'string') return null;
  if (entrada.isMeta || entrada.isCompactSummary || entrada.isVisibleInTranscriptOnly) return null;
  if (entrada.toolUseResult !== undefined) return null;
  // Las versiones recientes dicen quién origina el turno; las viejas no traen `origin`.
  const origen = entrada.origin && typeof entrada.origin === 'object' ? entrada.origin.kind : undefined;
  if (origen !== undefined && origen !== 'human') return null;
  if (entrada.promptSource === 'system') return null;

  const c = entrada.message ? entrada.message.content : undefined;
  let texto;
  let hayImagen = false;
  if (typeof c === 'string') texto = c;
  else if (Array.isArray(c)) {
    if (c.some((b) => b && b.type === 'tool_result')) return null;
    texto = c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
    hayImagen = c.some((b) => b && (b.type === 'image' || b.type === 'document'));
  } else return null;

  texto = texto.replace(RE_INYECTADO, ' ').trim();
  if (/^<wake\b/.test(texto)) {
    // Mensaje del chat de proyecto: lo que escribió la persona va en <message …>…</message>
    const mensajes = [...texto.matchAll(/<message\b[^>]*>([\s\S]*?)<\/message>/g)];
    if (!mensajes.length) return null;
    const cuerpo = mensajes[mensajes.length - 1][1]
      .replace(/<attachment\b[^>]*(?:\/>|>[\s\S]*?<\/attachment>)/g, ' ')
      .replace(/&(?:lt|gt|amp|quot|apos|#39);/g, (e) => ENTIDADES[e])
      .replace(/\s+/g, ' ')
      .trim();
    return cuerpo || '(adjunto)';
  }
  if (!texto) return hayImagen ? '(imagen)' : null;
  if (RE_AVISO.test(texto) || RE_AVISO_SUELTO.test(texto)) return null;
  texto = texto.replace(/<\/?pasted_content\b[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  return texto || null;
}

// ───────────────────────── hechos de una transcripción ─────────────────────────

/** Fecha (Date, ISO o milisegundos) → milisegundos; `defecto` si no es válida. */
function aMs(v, defecto) {
  if (v === undefined || v === null) return defecto;
  const t = v instanceof Date ? v.getTime() : typeof v === 'number' ? v : Date.parse(v);
  return Number.isFinite(t) ? t : defecto;
}

// Dentro de una misma llamada, el orden más favorable a la norma: leyó, editó, escribió.
const ORDEN_FACETA = { lectura: 0, edicion: 1, escritura: 2 };

/**
 * Colector incremental: recibe entradas ya parseadas y guarda solo lo que hace
 * falta para resumir (ids de llamadas, eventos clasificados, horas), nunca el
 * contenido. Las entradas posteriores a `hasta` se ignoran, como si la sesión
 * se mirase en ese momento.
 */
function crearColector({ home = os.homedir(), desde, hasta, lateral = false } = {}) {
  const tDesde = aMs(desde, -Infinity);
  const tHasta = aMs(hasta, Infinity);
  const h = {
    sessionId: null, // el de la última entrada: el vigente
    sessionIds: [],
    cwd: null, // primer cwd de la conversación principal
    cwdLateral: null,
    entrypoint: null,
    inicio: null,
    fin: null,
    entradas: 0, // user + assistant
    principales: 0, // las que no son de subagente
    enVentana: 0,
    idsLlamadas: [],
    tLlamadas: [],
    eventos: [], // { t, n, id, tipo, via, fichero?, sub }
    mensajes: [], // { t, id } de cada mensaje de la persona
    ultimoMensaje: null, // { t, texto }
    lineasCorruptas: 0,
  };
  const vistos = new Set();
  let reloj = 0; // hora de la última entrada con timestamp (para las que no lo traen)
  let orden = 0;

  const anotar = (e) => {
    if (!e || typeof e !== 'object' || (e.type !== 'user' && e.type !== 'assistant')) return;
    const t0 = aMs(e.timestamp, NaN);
    const conHora = Number.isFinite(t0);
    if (conHora && t0 > tHasta) return;
    if (conHora) reloj = t0;
    const t = reloj;
    const esLateral = lateral || e.isSidechain === true || typeof e.agentId === 'string';

    h.entradas++;
    if (!esLateral) h.principales++;
    if (conHora) {
      if (h.inicio === null || t0 < h.inicio) h.inicio = t0;
      if (h.fin === null || t0 > h.fin) h.fin = t0;
      if (t0 >= tDesde) h.enVentana++;
    }
    if (typeof e.sessionId === 'string' && e.sessionId) {
      h.sessionId = e.sessionId;
      if (!vistos.has(e.sessionId)) { vistos.add(e.sessionId); h.sessionIds.push(e.sessionId); }
    }
    if (typeof e.cwd === 'string' && e.cwd) {
      if (esLateral) h.cwdLateral ??= e.cwd;
      else h.cwd ??= e.cwd;
    }
    if (typeof e.entrypoint === 'string') h.entrypoint ??= e.entrypoint;

    if (e.type === 'assistant') {
      const bloques = e.message && Array.isArray(e.message.content) ? e.message.content : [];
      for (const b of bloques) {
        if (!b || b.type !== 'tool_use' || typeof b.name !== 'string') continue;
        const id = typeof b.id === 'string' && b.id ? b.id : `sin-id-${h.idsLlamadas.length}`;
        h.idsLlamadas.push(id);
        h.tLlamadas.push(t);
        const c = clasificarLlamada(b.name, b.input, { home, cwd: typeof e.cwd === 'string' ? e.cwd : null });
        const facetas = (c.ademas ? [c, ...c.ademas] : [c]).filter((f) => f.tipo);
        facetas.sort((a, b2) => ORDEN_FACETA[a.tipo] - ORDEN_FACETA[b2.tipo]);
        for (const f of facetas) {
          const ev = { t, n: orden++, id, tipo: f.tipo, via: f.via, sub: esLateral };
          if (f.fichero) ev.fichero = f.fichero;
          h.eventos.push(ev);
        }
        if (c.exenta) h.eventos.push({ t, n: orden++, id, tipo: 'exenta', via: 'fichero', sub: esLateral });
      }
      return;
    }
    if (esLateral) return; // el encargo a un subagente no es un mensaje de la persona
    const texto = textoDeUsuario(e);
    if (texto === null) return;
    h.mensajes.push({ t, id: typeof e.uuid === 'string' ? e.uuid : null });
    if (!h.ultimoMensaje || t >= h.ultimoMensaje.t) h.ultimoMensaje = { t, texto: recortar(texto, 300) };
  };
  return { hechos: h, anotar };
}

/** Hechos de un array de entradas ya parseadas (función pura). */
export function extraerHechos(entradas, opciones = {}) {
  const col = crearColector(opciones);
  for (const e of Array.isArray(entradas) ? entradas : []) col.anotar(e);
  return col.hechos;
}

const iso = (t) => (t === null ? null : new Date(t).toISOString());

/**
 * Resume en una sesión los hechos de uno o varios ficheros (principal +
 * subagentes, o las reanudaciones de una misma conversación). Cada llamada
 * cuenta una vez aunque esté copiada en varios ficheros (mismo id de tool_use).
 * Con `soloVentana`, solo cuenta lo ocurrido desde `desde`.
 */
export function resumirHechos(hechos, { desde, soloVentana = false } = {}) {
  const lista = (Array.isArray(hechos) ? hechos : [hechos]).filter(Boolean);
  const corte = soloVentana ? aMs(desde, -Infinity) : -Infinity;
  const principales = lista.filter((h) => h.principales > 0);
  const base = principales.length ? principales : lista;
  // identidad: la del fichero principal más reciente; origen: el más antiguo
  const masReciente = base.reduce((a, b) => ((b.fin ?? -Infinity) > (a.fin ?? -Infinity) ? b : a), base[0]);
  const masAntiguo = base.reduce((a, b) => ((b.inicio ?? Infinity) < (a.inicio ?? Infinity) ? b : a), base[0]);

  const llamadas = new Set();
  const eventos = [];
  const eventosVistos = new Set();
  const mensajes = new Set();
  let mensajesSinId = 0;
  let ultimo = null;
  let inicio = null;
  let fin = null;
  const sessionIds = [];
  lista.forEach((h, f) => {
    if (h.inicio !== null && (inicio === null || h.inicio < inicio)) inicio = h.inicio;
    if (h.fin !== null && (fin === null || h.fin > fin)) fin = h.fin;
    for (const id of h.sessionIds) if (!sessionIds.includes(id)) sessionIds.push(id);
    for (let k = 0; k < h.idsLlamadas.length; k++) if (h.tLlamadas[k] >= corte) llamadas.add(h.idsLlamadas[k]);
    for (const ev of h.eventos) {
      if (ev.t < corte) continue;
      const clave = `${ev.id}|${ev.tipo}|${ev.via}`;
      if (eventosVistos.has(clave)) continue;
      eventosVistos.add(clave);
      eventos.push({ ...ev, f });
    }
    for (const m of h.mensajes) {
      if (m.t < corte) continue;
      if (m.id === null) mensajesSinId++;
      else mensajes.add(m.id);
    }
    if (h.ultimoMensaje && h.ultimoMensaje.t >= corte && (!ultimo || h.ultimoMensaje.t >= ultimo.t)) ultimo = h.ultimoMensaje;
  });
  // por hora; a igual hora, por fichero y por orden de aparición
  eventos.sort((a, b) => a.t - b.t || a.f - b.f || a.n - b.n);

  let lecturas = 0;
  let escrituras = 0;
  let ediciones = 0;
  let edicionesBash = 0;
  let exentas = 0;
  let primeraLectura = -1;
  let ultimaEscritura = -1;
  let primeraEdicion = -1;
  let ultimaEdicion = -1;
  let primeraMutacion = -1;
  let ultimaMutacion = -1;
  const ficheros = new Set();
  eventos.forEach((ev, k) => {
    if (ev.tipo === 'lectura') { lecturas++; if (primeraLectura === -1) primeraLectura = k; }
    else if (ev.tipo === 'escritura') { escrituras++; ultimaEscritura = k; }
    else if (ev.tipo === 'exenta') exentas++;
    else if (ev.tipo === 'edicion') {
      if (ev.via === 'fichero') {
        ediciones++;
        if (primeraEdicion === -1) primeraEdicion = k;
        ultimaEdicion = k;
        if (ev.fichero) ficheros.add(ev.fichero);
      } else edicionesBash++;
      if (primeraMutacion === -1) primeraMutacion = k;
      ultimaMutacion = k;
    }
  });
  const antesDe = (hito) => hito !== -1 && primeraLectura !== -1 && primeraLectura < hito;
  const cwd = masAntiguo ? masAntiguo.cwd ?? masAntiguo.cwdLateral : null;

  return {
    sessionId: masReciente ? masReciente.sessionId : null,
    cwd,
    proyecto: proyectoDeCwd(cwd),
    inicio: iso(inicio),
    fin: iso(fin),
    entrypoint: (masAntiguo && masAntiguo.entrypoint) ?? lista.map((h) => h.entrypoint).find(Boolean) ?? null,
    esSubagente: lista.length > 0 && lista.every((h) => h.entradas > 0 && h.principales === 0),
    mensajesUsuario: mensajes.size + mensajesSinId,
    llamadas: llamadas.size,
    ediciones, // Edit/Write/MultiEdit/NotebookEdit fuera de zonas exentas
    edicionesBash,
    ficherosEditados: [...ficheros].slice(0, 50),
    lecturasBrain: lecturas,
    escriturasBrain: escrituras,
    leyoAntesDePrimeraEdicion: antesDe(primeraEdicion),
    leyoAntesDePrimeraMutacion: antesDe(primeraMutacion),
    escribioDespuesDeUltimaEdicion: ultimaEdicion !== -1 && ultimaEscritura > ultimaEdicion,
    ultimoMensajeUsuario: ultimo ? ultimo.texto : '',
    // añadidos a la forma pedida
    escribioDespuesDeUltimaMutacion: ultimaMutacion !== -1 && ultimaEscritura > ultimaMutacion,
    edicionesExentas: exentas,
    ficherosEditadosTotal: ficheros.size,
    sessionIds,
    ficheros: lista.length,
    entradasEnVentana: lista.reduce((s, h) => s + h.enVentana, 0),
    lineasCorruptas: lista.reduce((s, h) => s + h.lineasCorruptas, 0),
  };
}

/**
 * Resumen de una sesión a partir de sus entradas ya parseadas (función pura;
 * es la que usan los tests). Las entradas de subagente (isSidechain / agentId)
 * cuentan para la sesión. Opciones: { home, desde, hasta, soloVentana }.
 */
export function analizarEntradas(entradas, opciones = {}) {
  return resumirHechos([extraerHechos(entradas, opciones)], opciones);
}

// ───────────────────────── lectura de ficheros ─────────────────────────

const MARCA_ASISTENTE = Buffer.from('"type":"assistant"');
const MARCA_USUARIO = Buffer.from('"type":"user"');
const MARCA_TIPO = Buffer.from('"type":"');
const SALTO = 10;

/** Llama a `cb` con cada línea (Buffer) leyendo por bloques: nunca el fichero entero en memoria. */
function recorrerLineas(ruta, cb) {
  const fd = fs.openSync(ruta, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let trozos = []; // línea que cruza varios bloques
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      let ini = 0;
      for (;;) {
        const nl = buf.indexOf(SALTO, ini);
        if (nl === -1 || nl >= n) break;
        if (trozos.length) {
          trozos.push(Buffer.from(buf.subarray(ini, nl)));
          cb(Buffer.concat(trozos));
          trozos = [];
        } else if (nl > ini) cb(buf.subarray(ini, nl));
        ini = nl + 1;
      }
      if (ini < n) trozos.push(Buffer.from(buf.subarray(ini, n))); // copia: el bloque se reutiliza
    }
    if (trozos.length) cb(Buffer.concat(trozos));
  } finally {
    fs.closeSync(fd);
  }
}

/** Ficheros de subagente de una transcripción principal (<sesión>/subagents/**). */
export function ficherosDeSubagentes(rutaJsonl) {
  const carpeta = path.join(rutaJsonl.replace(/\.jsonl$/, ''), 'subagents');
  const salida = [];
  const andar = (d) => {
    let entradas = [];
    try { entradas = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entradas) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) andar(p);
      else if (e.name.endsWith('.jsonl') && e.name !== 'journal.jsonl') salida.push(p); // journal: diario del workflow, sin conversación
    }
  };
  andar(carpeta);
  return salida.sort();
}

/**
 * Hechos de UN fichero .jsonl, leído por bloques. Solo se parsean las líneas
 * `user` y `assistant` (el resto es contabilidad de la app y pesa la mitad del
 * fichero). Las líneas corruptas se cuentan y se saltan.
 * Opciones: { home, desde, hasta }.
 */
export function leerHechos(rutaJsonl, opciones = {}) {
  const lateral = /[\\/]subagents[\\/]/.test(rutaJsonl);
  const col = crearColector({ ...opciones, lateral });
  recorrerLineas(rutaJsonl, (linea) => {
    // Filtro barato antes de parsear. Si la línea no trae ningún «"type":"» compacto
    // (JSON con espacios, escrito por otra herramienta) se parsea igualmente.
    if (!linea.includes(MARCA_ASISTENTE) && !linea.includes(MARCA_USUARIO) && linea.includes(MARCA_TIPO)) return;
    let entrada;
    try { entrada = JSON.parse(linea.toString('utf8')); } catch { col.hechos.lineasCorruptas++; return; }
    col.anotar(entrada);
  });
  col.hechos.ruta = rutaJsonl;
  col.hechos.lateral = lateral;
  return col.hechos;
}

/**
 * Resumen de una sesión a partir de su fichero .jsonl (y, salvo
 * `subagentes: false`, de los de sus subagentes en <sesión>/subagents/).
 * Lee del disco; no escribe nada. Lanza si el fichero no existe.
 */
export function analizarTranscripcion(rutaJsonl, opciones = {}) {
  const lista = [leerHechos(rutaJsonl, opciones)];
  if (opciones.subagentes !== false && !lista[0].lateral) {
    for (const r of ficherosDeSubagentes(rutaJsonl)) lista.push(leerHechos(r, opciones));
  }
  return resumirHechos(lista, opciones);
}
