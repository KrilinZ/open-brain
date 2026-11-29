#!/usr/bin/env node
/**
 * hub-index-lint — informe de SOLO LECTURA sobre los índices de hub del Brain
 * (KIs `indice-hub-<hub>`). No escribe nada en el almacén.
 *
 * Por cada hub informa de:
 *   - cobertura: KIs del hub (prefijo «[hub]» en el título) enlazados desde su índice / total.
 *     Cuenta como enlazado lo que aparece en la parte curada de context.md O en lo automático
 *     (el bloque entre marcadores y el artefacto auto-sin-enlazar.md, que mantiene
 *     scripts/hub-index-gen.mjs), y dice cuántos hay en cada sitio
 *   - KIs recientes (creados en los últimos N días) que no están en ninguno de los dos
 *   - enlaces [[id]] rotos (el KI destino no existe)
 *   - maestros sellados (enlaces de «⭐ Empieza por aquí» a KIs con «⚠️ DESFASADO»)
 *   - tamaño del artefacto principal
 *   - fecha de «Estado a …» (la narrativa curada), fecha del bloque automático y recuento
 *     de KIs declarado en la cabecera
 *   - motivos por los que el índice parece desfasado
 *
 * Frescura: con bloque automático, el índice está al día si el bloque es de hace
 * ≤ --stale-days días y no queda ninguna ficha fuera de (curado ∪ automático); la edad del
 * «Estado a …» pasa a ser un aviso («narrativa de hace N días», si supera --narrative-days).
 * Sin bloque automático manda el «Estado a …», como antes.
 *
 * Uso: node scripts/hub-index-lint.mjs [--dir <knowledge>] [--days 30]
 *        [--stale-days 7] [--narrative-days 45] [--max-kb 60] [--now 2026-09-17] [--json]
 * Origen: repaso del Brain del 17-sep-2026 (mejora 3.2.2, parte auto_safe) y plan del
 * 22-nov-2026 (fase 3.1, índices que se mantienen solos).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const DAY_MS = 86400000;
const MAIN_ARTIFACTS = ['context.md', 'content.md'];
const SEAL_RE = /^\s*⚠️\s*DESFASADO/u;
// Cortafuegos: el índice más grande pesa 118 KB y el metadata.json mayor, 10 KB. Con esto un
// fichero patológico no se carga entero en memoria de forma síncrona.
const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_META_BYTES = 1024 * 1024;
// Ventana hacia atrás desde «KIs» para leer el recuento de la cabecera («1.156 **KIs»).
const COUNT_WINDOW = 48;
const C_NL = 10, C_CR = 13, C_HASH = 35, C_RBR = 93, C_PIPE = 124;

// Marcadores y artefacto de la parte automática. Los escribe scripts/hub-index-gen.mjs; viven
// aquí porque el generador importa de este módulo y no al revés.
export const AUTO_START = '<!-- auto:hub-index:inicio -->';
export const AUTO_END = '<!-- auto:hub-index:fin -->';
export const AUTO_ARTIFACT = 'auto-sin-enlazar.md';

const nfc = (s) => String(s).normalize('NFC');

// Texto sin sorpresas: String() lanza con un objeto cuyo toString no es una función, y eso
// puede venir tal cual de un metadata.json ({"title": {"toString": 1}}).
function str(v) {
  if (typeof v === 'string') return v;
  if (v === null || v === undefined) return '';
  try { return String(v); } catch { return ''; }
}

function readJson(file) {
  try {
    if (fs.statSync(file).size > MAX_META_BYTES) return null;
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch { return null; }
}

// Lee un fichero de texto sin lanzar nunca. `error` es null si se pudo leer.
function readText(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { text: '', bytes: 0, error: 'no es un fichero' };
    if (st.size > MAX_TEXT_BYTES) return { text: '', bytes: st.size, error: `demasiado grande (${Math.round(st.size / 1024)} KB)` };
    return { text: fs.readFileSync(file, 'utf-8'), bytes: st.size, error: null };
  } catch (err) {
    return { text: '', bytes: 0, error: err && err.code === 'ENOENT' ? 'no existe' : `ilegible (${(err && err.code) || 'error'})` };
  }
}

function mainArtifact(kiDir) {
  for (const name of MAIN_ARTIFACTS) {
    const p = path.join(kiDir, 'artifacts', name);
    if (fs.existsSync(p)) return { name, path: p };
  }
  return null;
}

function createdOf(meta) {
  const raw = meta.createdAt || meta.created || meta.created_at || meta.timestamp || null;
  const t = typeof raw === 'string' ? Date.parse(raw) : NaN; // solo cadenas: Date.parse(objeto) puede lanzar
  return Number.isFinite(t) ? t : null;
}

// Líneas con su posición: `from` es el inicio y `to` el final del contenido, sin el salto de
// línea ni el «\r» de los ficheros CRLF.
function* linesWithOffsets(s) {
  let from = 0;
  while (from <= s.length) {
    let nl = s.indexOf('\n', from);
    if (nl < 0) nl = s.length;
    const to = nl > from && s.charCodeAt(nl - 1) === C_CR ? nl - 1 : nl;
    yield { from, to, text: s.slice(from, to) };
    from = nl + 1;
  }
}

export function hubOfTitle(title) {
  const m = /^\s*\[([^\]]+)\]/.exec(str(title || ''));
  return m ? m[1].trim().toLowerCase() : null;
}

// Ids de los enlaces [[id]], [[id|alias]] y [[id#sección]], en orden. Da lo mismo que recorrer
// el texto con /\[\[([^\]|#\n]+)(?:[|#][^\]\n]*)?\]\]/g, pero en tiempo lineal: aquella
// expresión era cuadrática con una línea larga de «[» sin cerrar. Un enlace no contiene «]» ni
// saltos de línea, así que se mira tramo a tramo: desde un «[[» hasta el primer «]» o salto. Si
// ahí no hay «]]», ningún «[[» del tramo puede cerrar; si lo hay, gana el primero con id no vacío.
export function extractLinks(text) {
  const s = str(text);
  const out = [];
  let i = 0;
  for (;;) {
    const open = s.indexOf('[[', i);
    if (open < 0) break;
    let end = open + 2;
    let c = s.charCodeAt(end);
    while (end < s.length && c !== C_RBR && c !== C_NL) c = s.charCodeAt(++end);
    if (end >= s.length || c !== C_RBR || s.charCodeAt(end + 1) !== C_RBR) { i = end + 1; continue; }
    for (let b = open; b >= 0 && b + 2 < end; b = s.indexOf('[[', b + 1)) {
      const first = s.charCodeAt(b + 2);
      if (first === C_PIPE || first === C_HASH) continue; // id vacío: «[[|alias]]»
      let idEnd = b + 2;
      let d = first;
      while (idEnd < end && d !== C_PIPE && d !== C_HASH) d = s.charCodeAt(++idEnd);
      out.push(nfc(s.slice(b + 2, idEnd).trim()));
      break;
    }
    i = end + 2;
  }
  return out;
}

// Sección «## ⭐ …» (maestros) hasta el siguiente «## ».
export function mastersSection(text) {
  const lines = str(text).split('\n');
  const start = lines.findIndex((l) => /^##\s+⭐/u.test(l));
  if (start < 0) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) { end = i; break; }
  }
  return lines.slice(start, end).join('\n');
}

const MESES = { ene: 1, feb: 2, mar: 3, abr: 4, may: 5, jun: 6, jul: 7, ago: 8, sep: 9, set: 9, oct: 10, nov: 11, dic: 12 };

function parseDate(s) {
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  m = /^(\d{1,2})-([a-z]{3})[a-z]*-(\d{4})/i.exec(s);
  if (m && MESES[m[2].toLowerCase()]) return Date.UTC(+m[3], MESES[m[2].toLowerCase()] - 1, +m[1]);
  return null;
}

// Fecha del encabezado «## … Estado a <fecha>».
export function estadoDate(text) {
  for (const line of str(text).split('\n')) {
    if (!/^#{2,3}\s/.test(line)) continue;
    const m = /Estado a\s+\**([0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{1,2}-[a-záéíóú]{3,}-[0-9]{4})/i.exec(line);
    if (m) {
      const t = parseDate(m[1]);
      if (t !== null) return { raw: m[1], time: t };
    }
  }
  return null;
}

// Cabecera del índice: la primera línea que empieza por «>» (con su posición en el texto).
export function headerLine(text) {
  for (const line of linesWithOffsets(str(text))) {
    if (line.text.startsWith('>')) return line;
  }
  return null;
}

// Primer «N KIs» de una línea («N **KIs**», con o sin punto de millar): posición del número y
// su valor. Busca «KIs» y mira hacia atrás en una ventana corta; la expresión de antes,
// /(\d[\d.]*)\s*\**\s*KIs/, era cuadrática con una línea larga de dígitos.
export function findDeclaredCount(line) {
  const s = str(line);
  let from = 0;
  for (;;) {
    const k = s.indexOf('KIs', from);
    if (k < 0) return null;
    const winStart = Math.max(0, k - COUNT_WINDOW);
    const m = /(\d[\d.]*)\s*\**\s*$/.exec(s.slice(winStart, k));
    if (m) {
      const start = winStart + m.index;
      return { start, end: start + m[1].length, raw: m[1], value: Number(m[1].replace(/\./g, '')) };
    }
    from = k + 3;
  }
}

// Recuento de KIs que declara la cabecera (primera línea «> …» con «N KIs»).
export function declaredCount(text) {
  const header = headerLine(text);
  const found = header ? findDeclaredCount(header.text) : null;
  return found ? found.value : null;
}

// Separa lo curado del bloque automático de un context.md. Los marcadores solo cuentan si
// ocupan una línea entera (citarlos dentro de una frase no abre ni cierra nada). `state`:
//   'none'    no hay bloque: todo es curado
//   'ok'      un único par inicio…fin: `block` va de marcador a marcador, ambos incluidos
//   'corrupt' marcadores sueltos, repetidos o al revés: no se puede saber qué es automático,
//             así que todo se trata como curado y nadie debe escribir ahí
export function splitAutoBlock(text) {
  const s = str(text);
  const whole = { state: 'none', before: s, block: '', after: '', curated: s };
  if (!s.includes(AUTO_START) && !s.includes(AUTO_END)) return whole;
  const starts = [];
  const ends = [];
  for (const line of linesWithOffsets(s)) {
    const t = line.text.trim();
    if (t === AUTO_START) starts.push(line);
    else if (t === AUTO_END) ends.push(line);
  }
  if (!starts.length && !ends.length) return whole;
  if (starts.length !== 1 || ends.length !== 1 || starts[0].from > ends[0].from) return { ...whole, state: 'corrupt' };
  const before = s.slice(0, starts[0].from);
  const after = s.slice(ends[0].to);
  return { state: 'ok', before, block: s.slice(starts[0].from, ends[0].to), after, curated: before + after };
}

// Fecha del bloque automático: la del final de su primer encabezado «## … AAAA-MM-DD».
export function autoBlockDate(block) {
  for (const line of linesWithOffsets(str(block))) {
    if (!/^##\s/.test(line.text)) continue;
    const m = /(\d{4})-(\d{2})-(\d{2})\s*$/.exec(line.text);
    if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31) return null;
    return { raw: `${m[1]}-${m[2]}-${m[3]}`, time: Date.UTC(+m[1], +m[2] - 1, +m[3]) };
  }
  return null;
}

export function loadStore(dir) {
  const kis = new Map();
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return kis; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const kiDir = path.join(dir, e.name);
    const meta = readJson(path.join(kiDir, 'metadata.json'));
    if (!meta) continue;
    const id = nfc(e.name);
    kis.set(id, {
      id,
      dir: kiDir,
      title: str(meta.title || ''),
      summary: str(meta.summary || ''),
      hub: hubOfTitle(meta.title),
      created: createdOf(meta),
      updatedAt: meta.updatedAt || null,
      sealed: SEAL_RE.test(str(meta.summary || '')),
    });
  }
  return kis;
}

function recentOf(list, now, days) {
  return list
    .filter((k) => !k.sealed && k.created !== null && now - k.created <= days * DAY_MS && k.created <= now)
    .sort((a, b) => b.created - a.created || (a.id < b.id ? -1 : 1))
    .map((k) => ({ id: k.id, title: k.title, createdAt: new Date(k.created).toISOString().slice(0, 10) }));
}

// Lo que el índice enlaza: en la parte curada y en lo automático (bloque + artefacto).
function readIndex(idx) {
  const art = mainArtifact(idx.dir);
  const main = art ? readText(art.path) : { text: '', bytes: 0, error: null };
  const split = splitAutoBlock(main.text);
  const autoFile = readText(path.join(idx.dir, 'artifacts', AUTO_ARTIFACT));
  const curatedLinks = extractLinks(split.curated);
  const autoLinks = [...extractLinks(split.block), ...extractLinks(autoFile.text)];
  return { art, main, split, autoFile, curatedLinks, autoLinks, curated: new Set(curatedLinks), auto: new Set(autoLinks) };
}

// Motivos de desfase y avisos. Con bloque automático reciente, la edad de la narrativa
// («Estado a …») deja de ser motivo y pasa a aviso; sin él, todo sigue como antes.
function judge(f, { staleDays, narrativeDays, maxKb }) {
  const reasons = [];
  const warnings = [];
  if (!f.art) reasons.push('sin artefacto principal');
  else if (f.mainError) reasons.push(`artefacto principal no analizado: ${f.mainError}`);
  if (f.sealed) reasons.push('el propio índice está sellado');
  if (f.auto.corrupt) reasons.push('marcadores del bloque automático corruptos (sueltos, repetidos o al revés)');
  if (f.auto.block && f.auto.date === null) reasons.push('bloque automático sin fecha');
  else if (f.auto.block && !f.auto.fresh) reasons.push(`bloque automático del ${f.auto.date} tiene ${f.auto.ageDays} días (> ${staleDays})`);

  if (f.auto.fresh) {
    if (!f.estado) warnings.push('sin encabezado «Estado a …» (narrativa)');
    else if (f.estadoAgeDays > narrativeDays) warnings.push(`narrativa de hace ${f.estadoAgeDays} días (> ${narrativeDays})`);
  } else if (!f.estado) reasons.push('sin encabezado «Estado a …»');
  else if (f.estadoAgeDays > staleDays) reasons.push(`«Estado a ${f.estado.raw}» tiene ${f.estadoAgeDays} días (> ${staleDays})`);

  if (f.declared !== null && f.declared !== f.hubCount + 1 && f.declared !== f.hubCount) {
    reasons.push(`la cabecera dice ${f.declared} KIs y el hub tiene ${f.hubCount} (+ índice)`);
  }
  if (f.auto.block && f.outside) {
    reasons.push(`${f.outside} fichas fuera del índice (ni en la parte curada ni en el automático)${f.recentMissing ? `, ${f.recentMissing} de ellas recientes` : ''}`);
  } else if (f.recentMissing) reasons.push(`${f.recentMissing} KIs recientes sin enlazar`);
  if (f.broken) reasons.push(`${f.broken} enlaces rotos`);
  if (f.sealedMasters) reasons.push(`${f.sealedMasters} maestros sellados sin aviso`);
  if (f.bytes > maxKb * 1024) reasons.push(`tamaño ${Math.round(f.bytes / 1024)} KB (> ${maxKb} KB)`);
  return { reasons, warnings };
}

function analyzeIndex(kis, indexId, opts) {
  const { now, days, staleDays } = opts;
  const idx = kis.get(indexId);
  const hub = indexId.slice('indice-hub-'.length);
  const read = readIndex(idx);
  const { art, main, split } = read;

  const members = [...kis.values()].filter((k) => k.hub === hub && k.id !== indexId);
  const inCurated = members.filter((k) => read.curated.has(k.id));
  const autoOnly = members.filter((k) => !read.curated.has(k.id) && read.auto.has(k.id));
  const outside = members.filter((k) => !read.curated.has(k.id) && !read.auto.has(k.id));
  const linkedCount = inCurated.length + autoOnly.length;
  const recentMissing = recentOf(outside, now, days);

  const broken = [...new Set([...read.curatedLinks, ...read.autoLinks].filter((id) => !kis.has(id)))].sort();
  const sealedMasters = [...new Set(extractLinks(mastersSection(split.curated)))]
    .filter((id) => kis.get(id)?.sealed)
    .sort();
  // Un maestro sellado que el índice enlaza A SABIENDAS (su línea lleva «⚠️») no es un descuido:
  // a veces la ficha vieja sigue siendo la referencia. Solo desfasa el que se enlaza sin avisar.
  const lineasMaestros = mastersSection(split.curated).split('\n');
  const sealedMastersUnwarned = sealedMasters.filter((id) => !lineasMaestros.some((l) => l.includes(`[[${id}]]`) && l.includes('⚠️')));
  const sealedLinked = [...read.curated].filter((id) => kis.get(id)?.sealed).length;

  const estado = estadoDate(split.curated);
  const estadoAgeDays = estado ? Math.floor((now - estado.time) / DAY_MS) : null;
  const declared = declaredCount(split.curated);

  const blockDate = split.state === 'ok' ? autoBlockDate(split.block) : null;
  const blockAgeDays = blockDate ? Math.max(0, Math.floor((now - blockDate.time) / DAY_MS)) : null;
  const auto = {
    block: split.state === 'ok',
    corrupt: split.state === 'corrupt',
    date: blockDate ? blockDate.raw : null,
    ageDays: blockAgeDays,
    fresh: blockAgeDays !== null && blockAgeDays <= staleDays,
    artifact: read.autoFile.error === null,
    artifactBytes: read.autoFile.bytes,
  };

  const { reasons, warnings } = judge({
    art, mainError: main.error, sealed: idx.sealed, auto, estado, estadoAgeDays, declared,
    hubCount: members.length, outside: outside.length, recentMissing: recentMissing.length,
    broken: broken.length, sealedMasters: sealedMastersUnwarned.length, bytes: main.bytes,
  }, opts);

  return {
    hub,
    indexId,
    artifact: art ? art.name : null,
    bytes: main.bytes,
    summary: idx.summary,
    updatedAt: idx.updatedAt,
    estado: estado ? estado.raw : null,
    estadoAgeDays,
    declaredCount: declared,
    hubCount: members.length,
    coverage: { linked: linkedCount, total: members.length, pct: members.length ? Math.round((linkedCount / members.length) * 1000) / 10 : 100 },
    missingCount: outside.length,
    recentMissing,
    brokenLinks: broken,
    sealedMasters,
    sealedMastersUnwarned,
    sealedLinked,
    staleReasons: reasons,
    // Añadidos con el bloque automático (fase 3.1):
    coverageDetail: { curated: inCurated.length, autoOnly: autoOnly.length, outside: outside.length },
    auto,
    narrativeAgeDays: estadoAgeDays,
    warnings,
    upToDate: reasons.length === 0,
  };
}

export function analyzeHubIndexes(dir, { now = Date.now(), days = 30, staleDays = 7, maxKb = 60, narrativeDays = 45 } = {}) {
  if (!Number.isFinite(now) || Math.abs(now) > 8.64e15) now = Date.now(); // una fecha imposible haría lanzar a toISOString
  const opts = { now, days, staleDays, maxKb, narrativeDays };
  const kis = loadStore(dir);
  const reports = [];
  const indexIds = [...kis.keys()].filter((id) => id.startsWith('indice-hub-')).sort();
  for (const indexId of indexIds) reports.push(analyzeIndex(kis, indexId, opts));

  const hubsWithIndex = new Set(reports.map((r) => r.hub));
  const orphanHubs = {};
  for (const k of kis.values()) {
    if (k.hub && !hubsWithIndex.has(k.hub)) orphanHubs[k.hub] = (orphanHubs[k.hub] || 0) + 1;
  }
  return { generatedAt: new Date(now).toISOString(), dir, days, staleDays, narrativeDays, maxKb, totalKis: kis.size, reports, hubsWithoutIndex: orphanHubs };
}

function autoCell(r) {
  if (!r.auto) return '—';
  if (r.auto.corrupt) return 'corrupto';
  if (!r.auto.block) return '—';
  return r.auto.date ? `${r.auto.date} (${r.auto.ageDays} d)` : 'sin fecha';
}

function detailLines(r) {
  const out = [];
  if (r.coverageDetail) {
    const d = r.coverageDetail;
    out.push(`- Cobertura: ${d.curated} enlazadas en la parte curada + ${d.autoOnly} solo en el automático; ${d.outside} fuera`);
  }
  if (r.auto && (r.auto.block || r.auto.corrupt || r.auto.artifact)) {
    const bloque = r.auto.corrupt ? 'marcadores corruptos' : r.auto.block ? (r.auto.date ? `del ${r.auto.date} (hace ${r.auto.ageDays} días)` : 'sin fecha') : 'no hay';
    out.push(`- Bloque automático: ${bloque} · artefacto ${AUTO_ARTIFACT}: ${r.auto.artifact ? `sí (${Math.round(r.auto.artifactBytes / 1024)} KB)` : 'no'}`);
  }
  if (r.estado) out.push(`- Narrativa: «Estado a ${r.estado}», de hace ${r.estadoAgeDays} días`);
  if (r.warnings && r.warnings.length) out.push(`- Avisos: ${r.warnings.join('; ')}`);
  return out;
}

export function formatMarkdown(result) {
  const out = [];
  out.push(`# Índices de hub — informe (solo lectura)`);
  out.push('');
  out.push(`${result.generatedAt.slice(0, 10)} · ${result.totalKis} KIs en ${result.dir} · recientes = ${result.days} días · bloque automático o «Estado» viejo > ${result.staleDays} días · narrativa vieja > ${result.narrativeDays ?? 45} días`);
  out.push('');
  out.push('| Hub | Cobertura | Faltan recientes | Rotos | Maestros sellados | Tamaño | Estado a | Cabecera / real | Curado + auto | Bloque automático |');
  out.push('|---|---|---|---|---|---|---|---|---|---|');
  for (const r of result.reports) {
    const detalle = r.coverageDetail ? `${r.coverageDetail.curated} + ${r.coverageDetail.autoOnly}` : '—';
    out.push(`| ${r.hub} | ${r.coverage.linked}/${r.coverage.total} (${r.coverage.pct} %) | ${r.recentMissing.length} | ${r.brokenLinks.length} | ${r.sealedMasters.length} | ${Math.round(r.bytes / 1024)} KB | ${r.estado ?? '—'}${r.estadoAgeDays !== null ? ` (${r.estadoAgeDays} d)` : ''} | ${r.declaredCount ?? '—'} / ${r.hubCount} | ${detalle} | ${autoCell(r)} |`);
  }
  for (const r of result.reports) {
    out.push('');
    out.push(`## ${r.hub} — [[${r.indexId}]]`);
    out.push(r.staleReasons.length ? `- Desfasado: ${r.staleReasons.join('; ')}` : '- Al día');
    out.push(...detailLines(r));
    out.push(`- Resumen del índice: ${r.summary}`);
    if (r.recentMissing.length) {
      out.push(`- KIs recientes sin enlazar (${r.recentMissing.length}):`);
      for (const k of r.recentMissing) out.push(`  - ${k.createdAt} [[${k.id}]] ${k.title}`);
    }
    if (r.brokenLinks.length) out.push(`- Enlaces rotos: ${r.brokenLinks.map((id) => `[[${id}]]`).join(', ')}`);
    if (r.sealedMasters.length) out.push(`- Maestros sellados: ${r.sealedMasters.map((id) => `[[${id}]]`).join(', ')}`);
    if (r.sealedLinked) out.push(`- Enlaces a KIs sellados en todo el índice: ${r.sealedLinked}`);
  }
  const orphan = Object.entries(result.hubsWithoutIndex).sort((a, b) => b[1] - a[1]);
  if (orphan.length) {
    out.push('');
    out.push(`## Prefijos sin índice de hub`);
    out.push(orphan.map(([h, n]) => `[${h}] ${n}`).join(' · '));
  }
  return out.join('\n') + '\n';
}

function parseArgs(argv) {
  const opts = {
    dir: process.env.OPENBRAIN_KI_DIR || path.join(os.homedir(), '.openbrain', 'knowledge'),
    days: 30, staleDays: 7, narrativeDays: 45, maxKb: 60, now: Date.now(), json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`Falta el valor de ${a}`);
      return v;
    };
    const num = (v) => {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) throw new Error(`${a} necesita un número >= 0 (recibido: ${v})`);
      return n;
    };
    if (a === '--dir') opts.dir = next();
    else if (a === '--days') opts.days = num(next());
    else if (a === '--stale-days') opts.staleDays = num(next());
    else if (a === '--narrative-days') opts.narrativeDays = num(next());
    else if (a === '--max-kb') opts.maxKb = num(next());
    else if (a === '--now') {
      const v = next();
      const t = Date.parse(v);
      if (!Number.isFinite(t)) throw new Error(`--now necesita una fecha (recibido: ${v})`);
      opts.now = t;
    } else if (a === '--json') opts.json = true;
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
    process.stdout.write('Uso: node scripts/hub-index-lint.mjs [--dir <knowledge>] [--days 30] [--stale-days 7] [--narrative-days 45] [--max-kb 60] [--now AAAA-MM-DD] [--json]\n');
    return;
  }
  if (!fs.existsSync(opts.dir)) {
    process.stderr.write(`No existe el almacén: ${opts.dir}\n`);
    process.exit(2);
  }
  const result = analyzeHubIndexes(opts.dir, opts);
  process.stdout.write(opts.json ? JSON.stringify(result, null, 2) + '\n' : formatMarkdown(result));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
