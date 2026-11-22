#!/usr/bin/env node
/**
 * hub-index-lint — informe de SOLO LECTURA sobre los índices de hub del Brain
 * (KIs `indice-hub-<hub>`). No escribe nada en el almacén.
 *
 * Por cada hub informa de:
 *   - cobertura: KIs del hub (prefijo «[hub]» en el título) enlazados desde su índice / total
 *   - KIs recientes (creados en los últimos N días) que faltan en el índice
 *   - enlaces [[id]] rotos (el KI destino no existe)
 *   - maestros sellados (enlaces de «⭐ Empieza por aquí» a KIs con «⚠️ DESFASADO»)
 *   - tamaño del artefacto principal
 *   - fecha de «Estado a …» y recuento de KIs declarado en la cabecera
 *   - motivos por los que el índice parece desfasado
 *
 * Uso: node scripts/hub-index-lint.mjs [--dir <knowledge>] [--days 30]
 *        [--stale-days 7] [--max-kb 60] [--now 2026-09-17] [--json]
 * Origen: repaso del Brain del 17-sep-2026 (mejora 3.2.2, parte auto_safe).
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const DAY_MS = 86400000;
const MAIN_ARTIFACTS = ['context.md', 'content.md'];
const LINK_RE = /\[\[([^\]|#\n]+)(?:[|#][^\]\n]*)?\]\]/g;
const SEAL_RE = /^\s*⚠️\s*DESFASADO/u;

const nfc = (s) => String(s).normalize('NFC');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return null; }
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
  const t = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(t) ? t : null;
}

export function hubOfTitle(title) {
  const m = /^\s*\[([^\]]+)\]/.exec(String(title || ''));
  return m ? m[1].trim().toLowerCase() : null;
}

export function extractLinks(text) {
  const out = [];
  for (const m of String(text).matchAll(LINK_RE)) out.push(nfc(m[1].trim()));
  return out;
}

// Sección «## ⭐ …» (maestros) hasta el siguiente «## ».
export function mastersSection(text) {
  const lines = String(text).split('\n');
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
  for (const line of String(text).split('\n')) {
    if (!/^#{2,3}\s/.test(line)) continue;
    const m = /Estado a\s+\**([0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{1,2}-[a-záéíóú]{3,}-[0-9]{4})/i.exec(line);
    if (m) {
      const t = parseDate(m[1]);
      if (t !== null) return { raw: m[1], time: t };
    }
  }
  return null;
}

// Recuento de KIs que declara la cabecera (primera línea «> …» con «N KIs»).
export function declaredCount(text) {
  const quote = String(text).split('\n').find((l) => l.startsWith('>'));
  if (!quote) return null;
  const m = /(\d[\d.]*)\s*\**\s*KIs/.exec(quote);
  return m ? Number(m[1].replace(/\./g, '')) : null;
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
      title: String(meta.title || ''),
      summary: String(meta.summary || ''),
      hub: hubOfTitle(meta.title),
      created: createdOf(meta),
      updatedAt: meta.updatedAt || null,
      sealed: SEAL_RE.test(String(meta.summary || '')),
    });
  }
  return kis;
}

export function analyzeHubIndexes(dir, { now = Date.now(), days = 30, staleDays = 7, maxKb = 60 } = {}) {
  const kis = loadStore(dir);
  const reports = [];
  const indexIds = [...kis.keys()].filter((id) => id.startsWith('indice-hub-')).sort();
  for (const indexId of indexIds) {
    const idx = kis.get(indexId);
    const hub = indexId.slice('indice-hub-'.length);
    const art = mainArtifact(idx.dir);
    const text = art ? fs.readFileSync(art.path, 'utf-8') : '';
    const bytes = art ? fs.statSync(art.path).size : 0;
    const links = extractLinks(text);
    const linked = new Set(links);

    const members = [...kis.values()].filter((k) => k.hub === hub && k.id !== indexId);
    const covered = members.filter((k) => linked.has(k.id));
    const missing = members.filter((k) => !linked.has(k.id));
    const recentMissing = missing
      .filter((k) => !k.sealed && k.created !== null && now - k.created <= days * DAY_MS && k.created <= now)
      .sort((a, b) => b.created - a.created)
      .map((k) => ({ id: k.id, title: k.title, createdAt: new Date(k.created).toISOString().slice(0, 10) }));

    const broken = [...new Set(links.filter((id) => !kis.has(id)))].sort();
    const sealedMasters = [...new Set(extractLinks(mastersSection(text)))]
      .filter((id) => kis.get(id)?.sealed)
      .sort();
    const sealedLinked = [...linked].filter((id) => kis.get(id)?.sealed).length;

    const estado = estadoDate(text);
    const estadoAgeDays = estado ? Math.floor((now - estado.time) / DAY_MS) : null;
    const declared = declaredCount(text);
    const actualTotal = members.length + 1; // + el propio índice

    const staleReasons = [];
    if (!art) staleReasons.push('sin artefacto principal');
    if (idx.sealed) staleReasons.push('el propio índice está sellado');
    if (!estado) staleReasons.push('sin encabezado «Estado a …»');
    else if (estadoAgeDays > staleDays) staleReasons.push(`«Estado a ${estado.raw}» tiene ${estadoAgeDays} días (> ${staleDays})`);
    if (declared !== null && declared !== actualTotal && declared !== members.length) {
      staleReasons.push(`la cabecera dice ${declared} KIs y el hub tiene ${members.length} (+ índice)`);
    }
    if (recentMissing.length) staleReasons.push(`${recentMissing.length} KIs recientes sin enlazar`);
    if (broken.length) staleReasons.push(`${broken.length} enlaces rotos`);
    if (sealedMasters.length) staleReasons.push(`${sealedMasters.length} maestros sellados`);
    if (bytes > maxKb * 1024) staleReasons.push(`tamaño ${Math.round(bytes / 1024)} KB (> ${maxKb} KB)`);

    reports.push({
      hub,
      indexId,
      artifact: art ? art.name : null,
      bytes,
      summary: idx.summary,
      updatedAt: idx.updatedAt,
      estado: estado ? estado.raw : null,
      estadoAgeDays,
      declaredCount: declared,
      hubCount: members.length,
      coverage: { linked: covered.length, total: members.length, pct: members.length ? Math.round((covered.length / members.length) * 1000) / 10 : 100 },
      missingCount: missing.length,
      recentMissing,
      brokenLinks: broken,
      sealedMasters,
      sealedLinked,
      staleReasons,
    });
  }

  const hubsWithIndex = new Set(reports.map((r) => r.hub));
  const orphanHubs = {};
  for (const k of kis.values()) {
    if (k.hub && !hubsWithIndex.has(k.hub)) orphanHubs[k.hub] = (orphanHubs[k.hub] || 0) + 1;
  }
  return { generatedAt: new Date(now).toISOString(), dir, days, staleDays, totalKis: kis.size, reports, hubsWithoutIndex: orphanHubs };
}

export function formatMarkdown(result) {
  const out = [];
  out.push(`# Índices de hub — informe (solo lectura)`);
  out.push('');
  out.push(`${result.generatedAt.slice(0, 10)} · ${result.totalKis} KIs en ${result.dir} · recientes = ${result.days} días · «Estado» viejo > ${result.staleDays} días`);
  out.push('');
  out.push('| Hub | Cobertura | Faltan recientes | Rotos | Maestros sellados | Tamaño | Estado a | Cabecera / real |');
  out.push('|---|---|---|---|---|---|---|---|');
  for (const r of result.reports) {
    out.push(`| ${r.hub} | ${r.coverage.linked}/${r.coverage.total} (${r.coverage.pct} %) | ${r.recentMissing.length} | ${r.brokenLinks.length} | ${r.sealedMasters.length} | ${Math.round(r.bytes / 1024)} KB | ${r.estado ?? '—'}${r.estadoAgeDays !== null ? ` (${r.estadoAgeDays} d)` : ''} | ${r.declaredCount ?? '—'} / ${r.hubCount} |`);
  }
  for (const r of result.reports) {
    out.push('');
    out.push(`## ${r.hub} — [[${r.indexId}]]`);
    out.push(r.staleReasons.length ? `- Desfasado: ${r.staleReasons.join('; ')}` : '- Al día');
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
    days: 30, staleDays: 7, maxKb: 60, now: Date.now(), json: false,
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
    process.stdout.write('Uso: node scripts/hub-index-lint.mjs [--dir <knowledge>] [--days 30] [--stale-days 7] [--max-kb 60] [--now AAAA-MM-DD] [--json]\n');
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
