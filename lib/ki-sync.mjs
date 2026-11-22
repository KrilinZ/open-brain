/**
 * ki-sync.mjs — Sincronización ADITIVA CLI-QUE Brain → Open Brain.
 * Origen: ~/.gemini/antigravity/knowledge (lo que lee/escribe el backend de CLI-QUE).
 * Destino: ~/.openbrain/knowledge (store canónico de Open Brain).
 *
 * NO destructivo: solo copia KIs que faltan, une artefactos y refresca metadata más nueva.
 * Nunca borra ni escribe en el origen. Versión programática (sin consola/process) para el
 * auto-sync de la app.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';

const HOME = os.homedir();
const GEMINI_DIR = path.join(HOME, '.gemini', 'antigravity', 'knowledge');
const CANONICAL_DIR = process.env.OPENBRAIN_KI_DIR || path.join(HOME, '.openbrain', 'knowledge');

function listKIs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory() && e.name !== 'knowledge.lock')
    .map(e => e.name)
    .filter(n => fs.existsSync(path.join(dir, n, 'metadata.json')));
}
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
function md5(p) { try { return crypto.createHash('md5').update(fs.readFileSync(p)).digest('hex'); } catch { return null; } }
function listArtifacts(kiDir) {
  try { return fs.readdirSync(path.join(kiDir, 'artifacts'), { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name); }
  catch { return []; }
}
function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name), d = path.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d); else fs.copyFileSync(s, d);
  }
}
function newer(a, b) {
  const ta = Date.parse(a?.updatedAt || a?.createdAt || 0) || 0;
  const tb = Date.parse(b?.updatedAt || b?.createdAt || 0) || 0;
  return ta > tb ? 'a' : (tb > ta ? 'b' : 'eq');
}

// Deduplica referencias por VALOR (soporta refs string y objeto {type,url,...}).
// new Set no deduplica objetos por identidad → sin esto la lista crecería sin límite.
function dedupRefs(arr) {
  const seen = new Set();
  const out = [];
  for (const r of (arr || [])) {
    const k = typeof r === 'string' ? r : JSON.stringify(r);
    if (!seen.has(k)) { seen.add(k); out.push(r); }
  }
  return out;
}

/**
 * Ejecuta la sincronización. Devuelve { copied, refreshed, variants, changedIds }.
 * changedIds = KIs nuevos o modificados (para reindexar solo eso).
 */
export function syncFromGemini() {
  const gemIds = listKIs(GEMINI_DIR);
  const canIds = new Set(listKIs(CANONICAL_DIR));
  let copied = 0, refreshed = 0, variants = 0;
  const changedIds = [];

  for (const id of gemIds) {
    const gDir = path.join(GEMINI_DIR, id);
    const cDir = path.join(CANONICAL_DIR, id);

    if (!canIds.has(id)) { copyDir(gDir, cDir); copied++; changedIds.push(id); continue; }

    let touched = false;
    const cArtDir = path.join(cDir, 'artifacts');
    const cArts = new Set(listArtifacts(cDir));
    for (const a of listArtifacts(gDir)) {
      const gPath = path.join(gDir, 'artifacts', a);
      if (!cArts.has(a)) {
        fs.mkdirSync(cArtDir, { recursive: true });
        fs.copyFileSync(gPath, path.join(cArtDir, a));
        touched = true;
      } else if (md5(gPath) !== md5(path.join(cArtDir, a))) {
        // El artefacto difiere → guarda variante, pero solo si no está ya al día
        // (evita reescrituras y reindexados innecesarios en cada ciclo).
        const ext = path.extname(a), base = a.slice(0, a.length - ext.length);
        const variantPath = path.join(cArtDir, `${base}.gemini${ext}`);
        if (md5(gPath) !== md5(variantPath)) {
          fs.copyFileSync(gPath, variantPath);
          variants++; touched = true;
        }
      }
    }

    const gMeta = readJson(path.join(gDir, 'metadata.json')) || {};
    const cMeta = readJson(path.join(cDir, 'metadata.json')) || {};
    const win = newer(gMeta, cMeta);
    const refs = dedupRefs([...(gMeta.references || []), ...(cMeta.references || [])]);
    const merged = {
      ...cMeta,
      title: cMeta.title || gMeta.title,
      summary: (cMeta.summary && cMeta.summary.trim()) ? cMeta.summary : (gMeta.summary || cMeta.summary || ''),
      createdAt: cMeta.createdAt || gMeta.createdAt,
      updatedAt: win === 'a' ? gMeta.updatedAt : (cMeta.updatedAt || gMeta.updatedAt),
      references: refs,
    };
    // Normaliza undefined→'' para no re-escribir eternamente KIs sin updatedAt.
    if ((merged.summary || '') !== (cMeta.summary || '') || (merged.updatedAt || '') !== (cMeta.updatedAt || '') ||
        refs.length !== (cMeta.references || []).length || (merged.title || '') !== (cMeta.title || '')) {
      fs.writeFileSync(path.join(cDir, 'metadata.json'), JSON.stringify(merged, null, 2));
      refreshed++; touched = true;
    }
    if (touched && !changedIds.includes(id)) changedIds.push(id);
  }

  return { copied, refreshed, variants, changedIds };
}

export { GEMINI_DIR, CANONICAL_DIR };
