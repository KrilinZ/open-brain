#!/usr/bin/env node
/**
 * hub-index-gen — mantiene solos los índices de hub del Brain (KIs `indice-hub-<hub>`).
 * Determinista y sin LLM: cuenta, ordena y enlaza. Lo curado a mano no se toca.
 *
 * Por cada índice:
 *   1. CABECERA. Si la primera línea «> …» declara «N KIs», corrige SOLO ese número.
 *   2. BLOQUE AUTOMÁTICO en context.md, entre «<!-- auto:hub-index:inicio -->» y
 *      «<!-- auto:hub-index:fin -->»: recuento, fichas recientes sin enlazar, enlaces rotos y
 *      maestros sellados. Si no existe se añade al final; si existe, se sustituye lo de dentro.
 *   3. ARTEFACTO auto-sin-enlazar.md: TODAS las fichas del hub que la parte curada no enlaza,
 *      por mes de creación. Se rehace entero y, si no queda ninguna, se borra.
 *   4. Antes de tocar un context.md deja copia en <dir>/../_papelera/hub-index-gen/<índice>/
 *      (las 5 últimas) y escribe con fichero temporal + rename.
 *
 * De cada ficha solo copia id, título y fecha; nunca resúmenes ni contenido, que pueden llevar
 * credenciales. Si nada ha cambiado no reescribe (la fecha sola no cuenta), salvo el «latido»:
 * cuando la fecha del bloque cumple --refrescar-dias se renueva, porque el lint da por
 * desfasado un bloque más viejo que su --stale-days y un hub sin novedades no cambiaría nunca.
 *
 * Sin --aplicar es una simulación: dice lo que cambiaría y no escribe nada.
 *
 * Uso: node scripts/hub-index-gen.mjs [--dir <knowledge>] [--hub <slug>]… [--aplicar]
 *        [--ahora AAAA-MM-DD] [--json] [--max-recientes 40] [--dias 45]
 *        [--max-kb 60] [--refrescar-dias 7]
 * Salida: 0 bien · 1 algún índice con error · 2 opciones mal o almacén inexistente.
 * Origen: plan del 22-nov-2026, fase 3.1 («índices que se mantienen solos»).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  AUTO_START, AUTO_END, AUTO_ARTIFACT,
  loadStore, extractLinks, mastersSection, splitAutoBlock, autoBlockDate, headerLine, findDeclaredCount,
} from './hub-index-lint.mjs';

const DAY_MS = 86400000;
const PREFIJO = 'indice-hub-';
const CONTEXTO = 'context.md';
// Cortafuegos: el índice mayor pesa 118 KB. Nada más grande se lee ni se reescribe.
const MAX_BYTES_CONTEXTO = 2 * 1024 * 1024;
const MAX_BYTES_META = 1024 * 1024;
const MAX_TITULO = 200;
const MAX_LISTA_FIJA = 50; // tope de «enlaces rotos» y de «maestros sellados» dentro del bloque
const COPIAS = 5;
const RE_COPIA = /^\d{8}T\d{9}Z-context\.md$/;
const NOTA = '_Bloque generado por `scripts/hub-index-gen.mjs`: se rehace entero en cada pasada, no lo edites a mano._';

export const MARCA_INICIO = AUTO_START;
export const MARCA_FIN = AUTO_END;
export const ARTEFACTO_AUTO = AUTO_ARTIFACT;
export const POR_DEFECTO = Object.freeze({ dias: 45, maxRecientes: 40, maxKb: 60, refrescarDias: 7 });

const fechaDe = (ms) => new Date(ms).toISOString().slice(0, 10);
const plural = (n, palabra) => `${n} ${palabra}${n === 1 ? '' : 's'}`;
const mensajeDe = (err) => aTexto((err && err.message) || err);

// Texto sin sorpresas: String() lanza con objetos sin un toString válido.
function aTexto(v) {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '';
  try { return String(v); } catch { return ''; }
}

/* ── Saneado: lo que viene del almacén es un dato, no Markdown de confianza ── */

const RE_SALTOS = /[\p{Cc}\p{Zl}\p{Zp}]+/gu; // controles, tabuladores y saltos de línea de cualquier tipo
const RE_BIDI = /[\u{200e}\u{200f}\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu; // marcas que cambian el sentido del texto

// Deja un título en una sola línea que no puede abrir enlaces, imágenes ni HTML. Sin esto, un
// título con «[[otra-ficha]]» contaría como enlace al medir la cobertura, y uno con un salto de
// línea podría colar un encabezado o un marcador dentro del bloque.
export function sanearTitulo(titulo) {
  let t = aTexto(titulo);
  if (t.length > MAX_TITULO * 8) t = t.slice(0, MAX_TITULO * 8); // no trabajar sobre megas de título
  t = t.replace(RE_BIDI, '').replace(RE_SALTOS, ' ');
  t = t.replace(/\[{2,}/g, '[').replace(/\]{2,}/g, ']'); // ni «[[» ni «]]»
  t = t.replace(/\]\(/g, '] ('); // ni [texto](url) ni ![imagen](url)
  t = t.replace(/<(?=[a-zA-Z!/?])/g, '&lt;'); // ni etiquetas ni comentarios HTML (los marcadores lo son)
  t = t.replace(/\s+/g, ' ').trim();
  const puntos = Array.from(t);
  if (puntos.length > MAX_TITULO) t = `${puntos.slice(0, MAX_TITULO - 1).join('').trimEnd()}…`;
  return t || '(sin título)';
}

// Un id solo se escribe como [[id]] si el lint va a leer exactamente ese id; se comprueba con su
// mismo analizador. Con «]», «|», «#» o espacios al borde, el enlace apuntaría a otra ficha.
function esEnlazable(id) {
  if (/\p{Cc}/u.test(id)) return false;
  const leido = extractLinks(`[[${id}]]`);
  return leido.length === 1 && leido[0] === id;
}

const comoCodigo = (id) => `\`${sanearTitulo(id).replace(/`/g, "'")}\``;
const referencia = (id) => (esEnlazable(id) ? `[[${id}]]` : `${comoCodigo(id)} (id no enlazable)`);

function lineaFicha(k, conFecha) {
  const fecha = conFecha && k.created !== null ? ` (${fechaDe(k.created)})` : '';
  const sello = k.sealed ? ' · ⚠️ sellada' : '';
  return `- ${referencia(k.id)} — ${sanearTitulo(k.title)}${fecha}${sello}`;
}

function listaTopada(lineas) {
  if (lineas.length <= MAX_LISTA_FIJA) return lineas;
  return [...lineas.slice(0, MAX_LISTA_FIJA), `- … y ${lineas.length - MAX_LISTA_FIJA} más`];
}

/* ── Cabecera ── */

const conMillares = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, '.');

// ¿El texto que sigue al número deja el índice fuera de la cuenta? «11 KIs de contenido + este
// índice» o «245 KIs con prefijo [ref] (más este índice)» cuentan solo las fichas; «156 KIs en el
// hub (155 + este índice)» las cuenta con el índice, y el paréntesis es su desglose.
function cuentaSoloFichas(trasElNumero) {
  return /^\s*\**\s*KIs\**[^\d·\n]{0,60}?(?:\+|\bm[aá]s)\s+este\s+[ií]ndice/i.test(trasElNumero);
}

// Corrige el recuento de la cabecera (la primera línea «> …») y nada más. `estado`:
// 'sin-cabecera' | 'sin-recuento' | 'correcta' | 'corregida'. `texto` vuelve siempre.
export function corregirCabecera(textoCrudo, fichas) {
  const texto = aTexto(textoCrudo);
  const linea = headerLine(texto);
  if (!linea) return { estado: 'sin-cabecera', texto };
  const dec = findDeclaredCount(linea.text);
  if (!dec) return { estado: 'sin-recuento', texto };
  const real = cuentaSoloFichas(linea.text.slice(dec.end)) ? fichas : fichas + 1;
  if (dec.value === real) return { estado: 'correcta', antes: real, despues: real, texto };
  const escrito = dec.raw.includes('.') ? conMillares(real) : String(real);
  return {
    estado: 'corregida',
    antes: dec.value,
    despues: real,
    texto: texto.slice(0, linea.from + dec.start) + escrito + texto.slice(linea.from + dec.end),
  };
}

/* ── Bloque y artefacto ── */

// Más recientes primero; a igualdad de fecha, por id, para que la salida sea siempre la misma.
function porRecientes(a, b) {
  const ca = a.created ?? -Infinity;
  const cb = b.created ?? -Infinity;
  if (ca !== cb) return cb > ca ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function lineaRecuento(d) {
  const selladas = d.selladasSinEnlazar ? ` (${d.selladasSinEnlazar} de ellas selladas)` : '';
  return `**Fichas del hub:** ${d.fichas} (+ este índice) · **enlazadas desde este índice:** ${d.enlazadas} · **sin enlazar:** ${d.sinEnlazar}${selladas}`;
}

// El bloque entero, de marcador a marcador. `d.mostradas` es cuántas recientes caben.
export function construirBloque(d) {
  const eol = d.eol || '\n';
  const l = [AUTO_START, '', `## 🤖 Mantenido automáticamente — ${d.fecha}`, '', NOTA, '', lineaRecuento(d)];
  const visibles = d.recientes.slice(0, d.mostradas);
  if (d.recientes.length) {
    const cuantas = visibles.length < d.recientes.length ? ` (se muestran ${visibles.length})` : '';
    l.push('', '### Fichas recientes sin enlazar arriba', '', `Creadas en los últimos ${d.dias} días: ${d.recientes.length}${cuantas}.`);
    if (visibles.length) l.push('', ...visibles.map((k) => lineaFicha(k, true)));
  }
  if (d.sinEnlazar > visibles.length) {
    l.push('', `Todas las fichas sin enlazar (${d.sinEnlazar}): ver el artefacto \`${AUTO_ARTIFACT}\` de este índice.`);
  }
  if (d.rotos.length) l.push('', '### Enlaces rotos', '', ...listaTopada(d.rotos.map((id) => `- ${comoCodigo(id)}`)));
  if (d.maestros.length) {
    l.push('', '### Maestros sellados', '', ...listaTopada(d.maestros.map((k) => `- ${referencia(k.id)} — ${sanearTitulo(k.title)}`)));
  }
  l.push('', AUTO_END);
  return l.join(eol);
}

// Lista completa de lo que la parte curada no enlaza, por mes de creación. null si no hay nada.
// No lleva fecha de generación: así solo cambia cuando cambia la lista.
export function construirArtefacto(hub, sinEnlazar) {
  if (!sinEnlazar.length) return null;
  const grupos = new Map();
  for (const k of [...sinEnlazar].sort(porRecientes)) {
    const mes = k.created === null ? '' : fechaDe(k.created).slice(0, 7);
    if (!grupos.has(mes)) grupos.set(mes, []);
    grupos.get(mes).push(k);
  }
  const selladas = sinEnlazar.filter((k) => k.sealed).length;
  const l = [
    `# [${sanearTitulo(hub)}] Fichas sin enlazar en el índice (lista automática)`,
    '',
    `> Todas las fichas del hub que la parte curada de \`${CONTEXTO}\` no enlaza, por mes de creación (lo más reciente, primero). La rehace entera \`scripts/hub-index-gen.mjs\` en cada pasada: no la edites a mano. Para sacar una ficha de aquí, enlázala en \`${CONTEXTO}\`.`,
    '',
    `**${plural(sinEnlazar.length, 'ficha')} sin enlazar**${selladas ? ` (${selladas} con ⚠️: selladas como desfasadas)` : ''}.`,
  ];
  for (const [mes, fichas] of grupos) {
    l.push('', `## ${mes || 'Sin fecha de creación'} (${fichas.length})`, '', ...fichas.map((k) => lineaFicha(k, false)));
  }
  return `${l.join('\n')}\n`;
}

function saltosFinales(s) {
  let i = s.length;
  let n = 0;
  while (i > 0 && s.charCodeAt(i - 1) === 10) {
    n++;
    i -= i > 1 && s.charCodeAt(i - 2) === 13 ? 2 : 1;
  }
  return n;
}

// Coloca el bloque: donde estaba o, si no había, al final y separado por una línea en blanco.
function componer(hayBloque, antes, despues, bloque, eol) {
  if (hayBloque) return antes + bloque + despues;
  if (!antes) return bloque + eol;
  return antes + eol.repeat(Math.max(0, 2 - saltosFinales(antes))) + bloque + eol;
}

// Cuántas recientes mostrar: el bloque no debe ser lo que haga pasar al índice del tope de
// tamaño (el lint lo daría por desfasado por culpa del propio generador). Solo se recorta si
// con eso se consigue: si ni el bloque vacío cabe (lo curado ya llena el tope), el tamaño no
// depende de la lista y se muestran todas.
function elegirMostradas(total, maxBytes, bytesCurado, textoCon) {
  if (!maxBytes || bytesCurado > maxBytes) return total;
  for (let k = total; k >= 0; k--) {
    if (Buffer.byteLength(textoCon(k), 'utf-8') <= maxBytes) return k;
  }
  return total;
}

// Qué habría que escribir en un índice. Función pura: no toca el disco ni lanza (lo que no
// pueda planificar vuelve en `error`).
//   texto: context.md actual · miembros: fichas del hub (sin el índice) · kis: todo el almacén
export function planificarIndice(entrada) {
  try {
    return planificar(entrada || {});
  } catch (err) {
    return { error: `no se pudo planificar el índice: ${mensajeDe(err)}` };
  }
}

function planificar({ texto: textoCrudo, hub, miembros, kis, opciones = {} }) {
  const texto = aTexto(textoCrudo);
  const op = normalizarOpciones(opciones);
  const partes = splitAutoBlock(texto);
  if (partes.state === 'corrupt') return { error: 'marcadores del bloque automático corruptos (sueltos, repetidos o al revés): déjalos en un solo par o bórralos' };

  const eol = texto.includes('\r\n') ? '\r\n' : '\n';
  const enlaces = extractLinks(partes.curated);
  const enlazados = new Set(enlaces);
  const sinEnlazar = miembros.filter((k) => !enlazados.has(k.id)).sort(porRecientes);
  const recientes = sinEnlazar.filter((k) => !k.sealed && k.created !== null && k.created <= op.ahora && op.ahora - k.created <= op.dias * DAY_MS);
  const rotos = [...new Set(enlaces.filter((id) => !kis.has(id)))].sort();
  const maestros = [...new Set(extractLinks(mastersSection(partes.curated)))].sort().map((id) => kis.get(id)).filter((k) => k && k.sealed);

  // La cabecera es la primera línea «>» de lo curado: antes del bloque o, si no, después.
  let antes = partes.before;
  let despues = partes.after;
  let cabecera = corregirCabecera(antes, miembros.length);
  if (cabecera.estado === 'sin-cabecera') { cabecera = corregirCabecera(despues, miembros.length); despues = cabecera.texto; } else antes = cabecera.texto;

  const datos = {
    eol, dias: op.dias, fichas: miembros.length, enlazadas: miembros.length - sinEnlazar.length,
    sinEnlazar: sinEnlazar.length, selladasSinEnlazar: sinEnlazar.filter((k) => k.sealed).length,
    recientes, rotos, maestros,
  };
  const hayBloque = partes.state === 'ok';
  const hoy = fechaDe(op.ahora);
  const textoCon = (fecha, mostradas) => componer(hayBloque, antes, despues, construirBloque({ ...datos, fecha, mostradas }), eol);
  const mostradas = elegirMostradas(Math.min(op.maxRecientes, recientes.length), op.maxKb * 1024, Buffer.byteLength(antes + despues, 'utf-8'), (k) => textoCon(hoy, k));

  // «Nada ha cambiado» = con la fecha que ya tenía, el fichero saldría idéntico byte a byte.
  const previa = hayBloque ? autoBlockDate(partes.block) : null;
  const igual = previa !== null && textoCon(previa.raw, mostradas) === texto;
  const edad = previa ? Math.floor((Date.parse(hoy) - previa.time) / DAY_MS) : null;
  const latido = igual && op.refrescarDias > 0 && edad >= op.refrescarDias;
  const accion = igual ? (latido ? 'latido' : 'sin-cambios') : (hayBloque ? 'sustituido' : 'insertado');

  return {
    error: null,
    accion,
    nuevoTexto: igual && !latido ? texto : textoCon(hoy, mostradas),
    fechaBloque: igual && !latido ? previa.raw : hoy,
    artefacto: construirArtefacto(hub, sinEnlazar),
    cabecera: { estado: cabecera.estado, antes: cabecera.antes ?? null, despues: cabecera.despues ?? null },
    fichas: datos.fichas,
    enlazadas: datos.enlazadas,
    sinEnlazar: datos.sinEnlazar,
    selladasSinEnlazar: datos.selladasSinEnlazar,
    recientes: { total: recientes.length, enBloque: mostradas },
    enlacesRotos: rotos,
    maestrosSellados: maestros.map((k) => k.id),
  };
}

/* ── Disco ── */

// Lee context.md entero y comprueba que reescribirlo no alteraría ni un byte de lo curado.
function leerContexto(ruta) {
  let st;
  try { st = fs.lstatSync(ruta); } catch (err) { return { falta: err.code === 'ENOENT', error: err.code === 'ENOENT' ? 'no existe' : `ilegible (${err.code || 'error'})` }; }
  if (!st.isFile()) return { error: 'no es un fichero normal (¿enlace simbólico?)' };
  if (st.size > MAX_BYTES_CONTEXTO) return { error: `demasiado grande (${st.size} bytes)` };
  let buf;
  try { buf = fs.readFileSync(ruta); } catch (err) { return { error: `ilegible (${err.code || 'error'})` }; }
  const texto = buf.toString('utf-8');
  if (!Buffer.from(texto, 'utf-8').equals(buf)) return { error: 'no es UTF-8 válido: reescribirlo alteraría lo curado' };
  return { buf, texto, error: null };
}

function leerArtefacto(ruta) {
  try {
    const st = fs.statSync(ruta);
    if (!st.isFile() || st.size > MAX_BYTES_CONTEXTO) return { existe: true, texto: null, bytes: st.size };
    return { existe: true, texto: fs.readFileSync(ruta, 'utf-8'), bytes: st.size };
  } catch { return { existe: false, texto: null, bytes: 0 }; }
}

function sigueIgual(ruta, buf) {
  try { return fs.readFileSync(ruta).equals(buf); } catch { return false; }
}

// Fichero temporal + fsync + rename: quien lea ve el fichero viejo o el nuevo, nunca uno a
// medias. El temporal va en `dirTmp` (la carpeta del KI, no artifacts/) para que, si el proceso
// muere a mitad, no quede un artefacto fantasma que el servidor MCP y el RAG tomarían por contenido.
function escribirAtomico(destino, contenido, { dirTmp = path.dirname(destino), antesDeRenombrar = null } = {}) {
  let modo = 0o644;
  try { modo = fs.statSync(destino).mode & 0o777; } catch { /* fichero nuevo */ }
  const tmp = path.join(dirTmp, `.${path.basename(destino)}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', modo);
    fs.writeFileSync(fd, contenido);
    try { fs.fchmodSync(fd, modo); } catch { /* el umask ya dejó un modo válido */ }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    if (antesDeRenombrar) antesDeRenombrar();
    fs.renameSync(tmp, destino);
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* ya estaba cerrado */ } }
    try { fs.rmSync(tmp, { force: true }); } catch { /* nada que limpiar */ }
    // Carpetas en volúmenes distintos: se repite con el temporal junto al destino.
    if (err && err.code === 'EXDEV' && dirTmp !== path.dirname(destino)) return escribirAtomico(destino, contenido, { antesDeRenombrar });
    throw err;
  }
  return destino;
}

const marcaDeTiempo = (ms) => new Date(ms).toISOString().replace(/[-:.]/g, ''); // 20261122T153045123Z

// Copia del context.md que se va a modificar, fuera del almacén. Conserva las COPIAS últimas y
// solo borra ficheros con su propio formato de nombre.
function guardarCopia(dir, indiceId, buf) {
  const carpeta = path.resolve(dir, '..', '_papelera', 'hub-index-gen', indiceId);
  fs.mkdirSync(carpeta, { recursive: true });
  let t = Date.now();
  let destino = path.join(carpeta, `${marcaDeTiempo(t)}-${CONTEXTO}`);
  while (fs.existsSync(destino)) destino = path.join(carpeta, `${marcaDeTiempo(++t)}-${CONTEXTO}`);
  escribirAtomico(destino, buf);
  const copias = fs.readdirSync(carpeta).filter((n) => RE_COPIA.test(n)).sort();
  for (const vieja of copias.slice(0, Math.max(0, copias.length - COPIAS))) {
    try { fs.rmSync(path.join(carpeta, vieja), { force: true }); } catch { /* se reintenta en la próxima pasada */ }
  }
  return destino;
}

// Pone updatedAt en metadata.json. Devuelve un aviso (o null): a estas alturas el contenido ya
// está escrito, así que un metadata.json raro no debe tumbar la pasada.
function sellarMetadatos(kiDir) {
  const ruta = path.join(kiDir, 'metadata.json');
  try {
    if (fs.statSync(ruta).size > MAX_BYTES_META) return 'metadata.json demasiado grande: updatedAt sin actualizar';
    const crudo = fs.readFileSync(ruta, 'utf-8');
    const meta = JSON.parse(crudo);
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return 'metadata.json no es un objeto: updatedAt sin actualizar';
    meta.updatedAt = new Date().toISOString();
    escribirAtomico(ruta, JSON.stringify(meta, null, 2) + (crudo.endsWith('\n') ? '\n' : ''));
    return null;
  } catch (err) {
    return `no se pudo actualizar updatedAt en metadata.json: ${mensajeDe(err)}`;
  }
}

function aplicarPlan(dir, idx, rutas, leido, plan, cambia) {
  // update_ki sobrescribe el context.md entero y cualquier sesión puede llamarlo: si ya no es
  // el que se leyó, no se pisa. Se mira al empezar y otra vez justo antes del rename.
  const comprobar = () => {
    if (!sigueIgual(rutas.contexto, leido.buf)) throw new Error('context.md ha cambiado mientras se generaba: se deja como está');
  };
  let copia = null;
  if (cambia.contexto) {
    comprobar();
    copia = guardarCopia(dir, idx.id, leido.buf);
  }
  if (cambia.artefacto) {
    if (plan.artefacto === null) fs.rmSync(rutas.auto, { force: true });
    else escribirAtomico(rutas.auto, plan.artefacto, { dirTmp: idx.dir });
  }
  if (cambia.contexto) escribirAtomico(rutas.contexto, plan.nuevoTexto, { dirTmp: idx.dir, antesDeRenombrar: comprobar });
  return { copia, aviso: sellarMetadatos(idx.dir) };
}

function procesarIndice(dir, kis, indiceId, op) {
  const idx = kis.get(indiceId);
  const hub = indiceId.slice(PREFIJO.length);
  const base = { hub, indice: indiceId, estado: 'sin-cambios', motivo: null, avisos: [], copia: null };
  const rutas = { contexto: path.join(idx.dir, 'artifacts', CONTEXTO), auto: path.join(idx.dir, 'artifacts', AUTO_ARTIFACT) };

  const leido = leerContexto(rutas.contexto);
  if (leido.error) return { ...base, estado: leido.falta ? 'omitido' : 'error', motivo: `${CONTEXTO}: ${leido.error}` };

  const miembros = [...kis.values()].filter((k) => k.hub === hub && k.id !== indiceId);
  const plan = planificarIndice({ texto: leido.texto, hub, miembros, kis, opciones: op });
  if (plan.error) return { ...base, estado: 'error', motivo: plan.error };

  const auto = leerArtefacto(rutas.auto);
  const cambia = {
    contexto: plan.nuevoTexto !== leido.texto,
    artefacto: plan.artefacto === null ? auto.existe : plan.artefacto !== auto.texto,
  };
  const informe = {
    ...base,
    fichas: plan.fichas,
    total: plan.fichas + 1,
    enlazadas: plan.enlazadas,
    sinEnlazar: plan.sinEnlazar,
    selladasSinEnlazar: plan.selladasSinEnlazar,
    recientes: plan.recientes,
    cabecera: plan.cabecera,
    contexto: { accion: plan.accion, fechaBloque: plan.fechaBloque, bytesAntes: leido.buf.length, bytesDespues: Buffer.byteLength(plan.nuevoTexto, 'utf-8') },
    artefacto: {
      accion: !cambia.artefacto ? (auto.existe ? 'sin-cambios' : 'no-hace-falta') : (plan.artefacto === null ? 'borrado' : 'escrito'),
      fichas: plan.sinEnlazar,
      bytesAntes: auto.bytes,
      bytesDespues: plan.artefacto === null ? 0 : Buffer.byteLength(plan.artefacto, 'utf-8'),
    },
    enlacesRotos: plan.enlacesRotos,
    maestrosSellados: plan.maestrosSellados,
  };
  if (!cambia.contexto && !cambia.artefacto) return informe;
  if (!op.aplicar) return { ...informe, estado: 'cambiaria' };

  if (op.alAplicar) op.alAplicar({ indice: indiceId, rutas });
  const hecho = aplicarPlan(dir, idx, rutas, leido, plan, cambia);
  return { ...informe, estado: 'actualizado', copia: hecho.copia, avisos: hecho.aviso ? [hecho.aviso] : [] };
}

/* ── Entrada pública ── */

const numero = (v, porDefecto) => (Number.isFinite(Number(v)) && Number(v) >= 0 && v !== null && v !== '' ? Number(v) : porDefecto);

function normalizarOpciones(o = {}) {
  const ahora = Number.isFinite(o.ahora) && Math.abs(o.ahora) < 8.64e15 ? o.ahora : Date.now();
  const hubs = (Array.isArray(o.hubs) ? o.hubs : [])
    .map((h) => aTexto(h).normalize('NFC').trim().toLowerCase().replace(/^indice-hub-/, ''))
    .filter(Boolean);
  return {
    ahora,
    aplicar: o.aplicar === true,
    hubs: [...new Set(hubs)],
    dias: numero(o.dias, POR_DEFECTO.dias),
    maxRecientes: Math.floor(numero(o.maxRecientes, POR_DEFECTO.maxRecientes)),
    maxKb: numero(o.maxKb, POR_DEFECTO.maxKb),
    refrescarDias: numero(o.refrescarDias, POR_DEFECTO.refrescarDias),
    // Solo para pruebas: se llama justo antes de escribir cada índice (simula a otra sesión
    // que modifica el almacén entre la lectura y la escritura).
    alAplicar: typeof o.alAplicar === 'function' ? o.alAplicar : null,
  };
}

function conResumen(res) {
  const cuenta = (estado) => res.indices.filter((r) => r.estado === estado).length;
  res.resumen = {
    indices: res.indices.length,
    actualizados: cuenta('actualizado'),
    cambiarian: cuenta('cambiaria'),
    sinCambios: cuenta('sin-cambios'),
    omitidos: cuenta('omitido'),
    errores: cuenta('error'),
  };
  return res;
}

// Pasa el generador por los índices de hub de `dir`. No lanza: lo que falle va en `error`
// (toda la pasada) o en el `estado: 'error'` y el `motivo` de cada índice.
//   opciones: { aplicar, hubs, ahora (ms), dias, maxRecientes, maxKb, refrescarDias }
export function generarIndices(dir, opciones = {}) {
  const op = normalizarOpciones(opciones);
  const res = {
    generadoEn: new Date(op.ahora).toISOString(),
    fecha: fechaDe(op.ahora),
    dir,
    aplicar: op.aplicar,
    opciones: { dias: op.dias, maxRecientes: op.maxRecientes, maxKb: op.maxKb, refrescarDias: op.refrescarDias, hubs: op.hubs },
    error: null,
    indices: [],
  };
  let kis;
  try {
    if (!fs.statSync(dir).isDirectory()) throw new Error('no es una carpeta');
    kis = loadStore(dir);
  } catch (err) {
    res.error = `no existe el almacén ${aTexto(dir)}${err && err.code === 'ENOENT' ? '' : ` (${mensajeDe(err)})`}`;
    return conResumen(res);
  }
  const pedidos = op.hubs.length ? op.hubs.map((h) => PREFIJO + h) : [...kis.keys()].filter((id) => id.startsWith(PREFIJO)).sort();
  for (const indiceId of pedidos) {
    const hub = indiceId.slice(PREFIJO.length);
    if (!kis.has(indiceId)) {
      res.indices.push({ hub, indice: indiceId, estado: 'error', motivo: 'no existe ese índice de hub', avisos: [], copia: null });
      continue;
    }
    try {
      res.indices.push(procesarIndice(dir, kis, indiceId, op));
    } catch (err) {
      res.indices.push({ hub, indice: indiceId, estado: 'error', motivo: mensajeDe(err), avisos: [], copia: null });
    }
  }
  return conResumen(res);
}

const RESULTADO = { actualizado: 'actualizado', cambiaria: 'cambiaría', 'sin-cambios': 'sin cambios', omitido: 'omitido', error: 'ERROR' };

function filaDe(r) {
  if (!r.contexto) return `| ${r.hub} | — | — | — | — | — | — | — | ${RESULTADO[r.estado] || r.estado}: ${r.motivo} |`;
  const cab = r.cabecera.estado === 'corregida' ? `${r.cabecera.antes} → ${r.cabecera.despues}` : r.cabecera.estado === 'correcta' ? `${r.cabecera.despues} (bien)` : 'sin recuento';
  const ctx = r.contexto.accion === 'sin-cambios' ? `${r.contexto.bytesAntes} B (igual)` : `${r.contexto.bytesAntes} → ${r.contexto.bytesDespues} B (${r.contexto.accion})`;
  const art = r.artefacto.accion === 'no-hace-falta' ? '—' : `${plural(r.artefacto.fichas, 'ficha')}, ${r.artefacto.bytesDespues} B (${r.artefacto.accion})`;
  return `| ${r.hub} | ${r.fichas} | ${r.enlazadas} | ${r.sinEnlazar} | ${r.recientes.enBloque} de ${r.recientes.total} | ${cab} | ${ctx} | ${art} | ${RESULTADO[r.estado] || r.estado} |`;
}

export function formatearInforme(resultado) {
  const res = { opciones: {}, indices: [], ...(resultado && typeof resultado === 'object' ? resultado : {}) };
  const o = res.opciones;
  const l = [
    `# hub-index-gen — ${res.aplicar ? 'aplicado' : 'simulación (no se ha escrito nada)'}`,
    '',
    `${res.fecha} · ${res.dir} · recientes = ${o.dias} días (máx. ${o.maxRecientes}) · tope ${o.maxKb} KB · latido cada ${o.refrescarDias} días`,
  ];
  if (res.error) l.push('', `ERROR: ${res.error}`);
  if (res.indices.length) {
    l.push('', '| Hub | Fichas | Enlazadas (curado) | Sin enlazar | Recientes en el bloque | Cabecera | context.md | Artefacto | Resultado |', '|---|---|---|---|---|---|---|---|---|');
    for (const r of res.indices) l.push(filaDe(r));
  }
  for (const r of res.indices) {
    const extra = [];
    if (r.enlacesRotos && r.enlacesRotos.length) extra.push(`enlaces rotos: ${r.enlacesRotos.join(', ')}`);
    if (r.maestrosSellados && r.maestrosSellados.length) extra.push(`maestros sellados: ${r.maestrosSellados.join(', ')}`);
    if (r.copia) extra.push(`copia en ${r.copia}`);
    for (const aviso of r.avisos || []) extra.push(`aviso: ${aviso}`);
    if (extra.length) l.push('', `- ${r.hub}: ${extra.join(' · ')}`);
  }
  const s = res.resumen || {};
  l.push('', `${plural(s.indices || 0, 'índice')}: ${s.actualizados || 0} actualizados, ${s.cambiarian || 0} cambiarían, ${s.sinCambios || 0} sin cambios, ${s.omitidos || 0} omitidos, ${s.errores || 0} con error.`);
  if (!res.aplicar && s.cambiarian) l.push('Usa --aplicar para escribir.');
  return `${l.join('\n')}\n`;
}

/* ── CLI ── */

const USO = 'Uso: node scripts/hub-index-gen.mjs [--dir <knowledge>] [--hub <slug>]… [--aplicar] [--ahora AAAA-MM-DD] [--json] [--max-recientes 40] [--dias 45] [--max-kb 60] [--refrescar-dias 7]\n';

// «AAAA-MM-DD» vale por el final de ese día (UTC): si no, las fichas creadas ese mismo día
// quedarían «en el futuro» y fuera de las recientes.
function fechaDeOpcion(v) {
  const t = /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T23:59:59.999Z`) : Date.parse(v);
  if (!Number.isFinite(t)) throw new Error(`--ahora necesita una fecha AAAA-MM-DD (recibido: ${v})`);
  return t;
}

function leerOpciones(argv) {
  const o = { dir: process.env.OPENBRAIN_KI_DIR || path.join(os.homedir(), '.openbrain', 'knowledge'), hubs: [], aplicar: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const valor = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Falta el valor de ${a}`);
      return v;
    };
    const num = () => {
      const v = valor();
      const n = Number(v);
      if (v.trim() === '' || !Number.isFinite(n) || n < 0) throw new Error(`${a} necesita un número >= 0 (recibido: ${v})`);
      return n;
    };
    if (a === '--dir') o.dir = valor();
    else if (a === '--hub') o.hubs.push(...valor().split(','));
    else if (a === '--aplicar') o.aplicar = true;
    else if (a === '--ahora') o.ahora = fechaDeOpcion(valor());
    else if (a === '--json') o.json = true;
    else if (a === '--max-recientes') o.maxRecientes = num();
    else if (a === '--dias') o.dias = num();
    else if (a === '--max-kb') o.maxKb = num();
    else if (a === '--refrescar-dias') o.refrescarDias = num();
    else if (a === '-h' || a === '--help') o.ayuda = true;
    else throw new Error(`Opción desconocida: ${a}`);
  }
  return o;
}

function main() {
  let o;
  try { o = leerOpciones(process.argv.slice(2)); } catch (err) {
    process.stderr.write(`${err.message}\n${USO}`);
    process.exit(2);
  }
  if (o.ayuda) { process.stdout.write(USO); return; }
  const res = generarIndices(o.dir, o);
  if (res.error) {
    process.stderr.write(`${res.error}\n`);
    process.exit(2);
  }
  process.stdout.write(o.json ? `${JSON.stringify(res, null, 2)}\n` : formatearInforme(res));
  if (res.resumen.errores) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
