#!/usr/bin/env node
/**
 * MCP Server — Antigravity Brain KI Store
 * Expone los Knowledge Items de ~/.openbrain/knowledge/
 * como herramientas MCP para que Claude (u otro AI) los lea.
 *
 * Protocolo: MCP sobre stdio (JSON-RPC 2.0)
 * Uso: node scripts/mcp-ki-server.mjs
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as readline from 'readline';
import * as ragRetriever from '../lib/rag/retriever.mjs';
import * as vectorIndex from '../lib/rag/vector-index.mjs';
import { normalizeText, contentTerms, termRegex } from '../lib/rag/normalize.mjs';
import * as kiStore from '../lib/ki-store.mjs';
import { validateToolArgs, normalizeToolFlags } from '../lib/mcp-args.mjs';
import { negotiateProtocol, selectPatterns } from '../lib/mcp-protocol.mjs';
import { redactCredentials } from '../lib/rag/sensitivity.mjs';

// Los resultados de BÚSQUEDA nunca enseñan credenciales (22-nov-2026): un extracto sale en
// cualquier consulta que roce el KI, también en las que no buscaban la clave. Quien la
// necesite la lee a propósito con get_ki, que no se toca.
const safeSnippet = (s) => redactCredentials(s).replaceAll('‹redactado›', '‹credencial oculta: léela con get_ki›');

// Store canónico unificado (superset de OpenBrain + Antigravity). Fuente de verdad.
// Se puede sobreescribir con la variable de entorno OPENBRAIN_KI_DIR.
const AG_KNOWLEDGE = process.env.OPENBRAIN_KI_DIR
  || path.join(os.homedir(), '.openbrain', 'knowledge');

// Perfil de IA (migrado de CLI-QUE): instrucciones, estilo y patrones aprendidos.
// Lee de ~/.openbrain primero (canónico), con fallback a ~/.clique (origen antiguo).
const PROFILE_PATHS = [
  path.join(os.homedir(), '.openbrain', 'ai_profile.json'),
  path.join(os.homedir(), '.clique', 'ai_profile.json'),
];
function loadProfile() {
  for (const p of PROFILE_PATHS) {
    try { if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch { /* siguiente */ }
  }
  return {};
}

/* ─── Utilidades ─────────────────────────────────────────────── */

function safeReadJson(filepath) {
  try { return JSON.parse(fs.readFileSync(filepath, 'utf-8')); }
  catch { return null; }
}

function safeReadText(filepath) {
  try { return fs.readFileSync(filepath, 'utf-8'); }
  catch { return null; }
}

function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

/* ─── Lógica KI (misma que ki-cli.mjs y main.js) ────────────── */

// (P1.9) Caché de listKIs: ver comentario en la función.
let _listCache = null, _listSig = '';

function listKIs() {
  // PERF (P1.9): llamada ~1×/query con 660 readdir+JSON.parse (~40 ms). Caché con
  // firma barata (readdirSync names + mtime del dir): revalidar cuesta <0,5 ms.
  // Invalidación explícita en TODA mutación (create/update/delete en el handler)
  // + firma de dir para edits externos.
  let dirSig = '';
  try { dirSig = fs.readdirSync(AG_KNOWLEDGE).join(',') + ':' + fs.statSync(AG_KNOWLEDGE).mtimeMs; } catch { /* no dir */ }
  if (_listCache && _listSig === dirSig) return _listCache;

  const items = [];
  if (!fs.existsSync(AG_KNOWLEDGE)) { _listCache = []; _listSig = dirSig; return items; }

  const entries = fs.readdirSync(AG_KNOWLEDGE, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'knowledge.lock') continue;
    const metaPath = path.join(AG_KNOWLEDGE, entry.name, 'metadata.json');
    const meta = safeReadJson(metaPath);
    if (!meta) continue;

    const artifactsDir = path.join(AG_KNOWLEDGE, entry.name, 'artifacts');
    let artifactNames = [];
    try {
      artifactNames = fs.readdirSync(artifactsDir, { withFileTypes: true })
        .filter(a => a.isFile())
        .map(a => a.name);
    } catch { /* no artifacts */ }

    items.push({
      id: entry.name,
      titulo: meta.title || meta.summary?.substring(0, 60) || entry.name,
      resumen: meta.summary || '',
      referencias: meta.references || [],
      creadoEn: meta.createdAt || null,
      actualizadoEn: meta.updatedAt || null,
      artefactos: artifactNames,
    });
  }
  items.sort((a, b) => a.id < b.id ? -1 : 1);
  _listCache = items;
  _listSig = dirSig;
  return items;
}

// Nombres de artefacto que se consideran "principales" y se devuelven inline
// cuando no se pide un artefacto concreto.
const MAIN_ARTIFACTS = ['context.md', 'content.md'];

function getKI(id, { full = true, artifact = null } = {}) {
  const kiDir = path.join(AG_KNOWLEDGE, id);
  const metaPath = path.join(kiDir, 'metadata.json');
  const meta = safeReadJson(metaPath);
  if (!meta) return null;

  const artifactsDir = path.join(kiDir, 'artifacts');
  let allNames = [];
  try {
    allNames = fs.readdirSync(artifactsDir, { withFileTypes: true })
      .filter(a => a.isFile())
      .map(a => a.name);
  } catch { /* no dir */ }

  // Decidir qué artefactos cargar con contenido:
  // - artifact dado  -> solo ese
  // - 1 artefacto    -> ese
  // - >1 artefactos  -> solo los "principales" (context/content); el resto se lista sin contenido
  let namesToLoad;
  let omitted = [];
  if (artifact) {
    namesToLoad = allNames.filter(n => n === artifact);
  } else if (allNames.length <= 1) {
    namesToLoad = allNames;
  } else {
    const mains = allNames.filter(n => MAIN_ARTIFACTS.includes(n.toLowerCase()));
    namesToLoad = mains.length ? mains : allNames.slice(0, 1);
    omitted = allNames.filter(n => !namesToLoad.includes(n));
  }

  const artifactFiles = [];
  for (const name of namesToLoad) {
    const afPath = path.join(artifactsDir, name);
    let contenido = safeReadText(afPath);
    if (!full && contenido && contenido.length > 3000) {
      contenido = contenido.substring(0, 3000) + '\n\n[... truncado, usa get_ki con full=true para ver completo]';
    }
    let tamaño = '0 B';
    try { tamaño = formatBytes(fs.statSync(afPath).size); } catch { /* gone */ }
    artifactFiles.push({ nombre: name, contenido, tamaño });
  }

  return {
    id,
    titulo: meta.title || id,
    resumen: meta.summary || '',
    referencias: meta.references || [],
    creadoEn: meta.createdAt || null,
    actualizadoEn: meta.updatedAt || null,
    artefactos: artifactFiles,
    artefactosOmitidos: omitted,   // listados pero no cargados (pide con artifact=<nombre>)
    totalArtefactos: allNames.length,
  };
}

// Caché de texto concatenado de artefactos para búsqueda (invalidada por mtime del dir).
const _contentCache = new Map(); // id -> { mtimeMs, text }

// PERF (P1.8): el texto crudo ya se cachea en _contentCache, pero contentL
// (normalizeText del texto, ~40 ms por los 7,7 MB del almacén) se recalculaba
// en CADA search_kis. Caché paralela invalidada por la misma firma.
const _normCache = new Map(); // id -> { sig, norm, raw }

function readAllArtifactText(id) {
  const artifactsDir = path.join(AG_KNOWLEDGE, id, 'artifacts');
  let entries;
  try { entries = fs.readdirSync(artifactsDir, { withFileTypes: true }).filter(e => e.isFile()); }
  catch { return ''; }

  // Firma = nº de ficheros + mtime máximo (editar un fichero existente no cambia el
  // mtime del dir). Antes se acumulaban en una sola variable, pero cualquier mtime
  // (~1,78e12) supera al recuento, así que el nº de ficheros era código muerto: al
  // BORRAR un artefacto la firma no cambiaba y este proceso —que vive semanas— seguía
  // sirviendo texto que el usuario ya había eliminado.
  let maxMtime = 0;
  for (const af of entries) {
    try { const m = fs.statSync(path.join(artifactsDir, af.name)).mtimeMs; if (m > maxMtime) maxMtime = m; } catch { /* ignora */ }
  }
  const sig = `${entries.length}:${maxMtime}`;

  const cached = _contentCache.get(id);
  if (cached && cached.sig === sig) return cached.text;

  let text = '';
  for (const af of entries) text += (safeReadText(path.join(artifactsDir, af.name)) || '') + '\n';

  _contentCache.set(id, { sig, text });
  _normCache.delete(id); // (P1.8) texto cambió → normalize cacheado queda obsoleto
  return text;
}

/** Normalizado de artifacts con caché (P1.8): misma firma que _contentCache.
 *  Devuelve { raw, norm } — search_kis necesita ambos (snippet sobre raw,
 *  matching sobre norm). Antes el normalizeText (~40 ms por 7,7 MB) se repetía
 *  en cada query aunque el texto no hubiera cambiado. */
function readAllArtifactNorm(id) {
  const text = readAllArtifactText(id);
  const sig = _contentCache.get(id)?.sig;
  const cached = _normCache.get(id);
  if (cached && cached.sig === sig) return cached;
  const entry = { sig, raw: text, norm: normalizeText(text) };
  _normCache.set(id, entry);
  return entry;
}

function slugFromTitle(titulo) {
  return titulo
    .toLowerCase()
    .replace(/[^a-z0-9áéíóúñü]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 50);
}

// Whitelist que acepta exactamente lo que produce slugFromTitle. Rechaza "."/".."
// separadores y rutas absolutas: sin esto, delete_ki(".") borra el almacén entero.
const KI_ID_RE = /^[a-z0-9áéíóúñü][a-z0-9áéíóúñü-]*$/;

// Devuelve la ruta del KI solo si el id es válido y queda DENTRO del almacén.
function resolveKiDir(id) {
  if (!id || typeof id !== 'string' || !KI_ID_RE.test(id)) return null;
  const root = path.resolve(AG_KNOWLEDGE);
  const resolved = path.resolve(path.join(root, id));
  if (resolved === root || !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

function createOrUpdateKI({ titulo, resumen, contenido, force = false }) {
  const id = slugFromTitle(titulo);
  if (!resolveKiDir(id)) {
    throw new Error(`El título "${titulo}" no produce un id válido (usa al menos un carácter a-z o 0-9)`);
  }
  const kiDir = path.join(AG_KNOWLEDGE, id);
  const artifactsDir = path.join(kiDir, 'artifacts');

  const exists = fs.existsSync(kiDir);
  if (exists && !force) {
    // Colisión de título: NO se toca nada. Sobrescribir aquí destruía KIs
    // enteros de forma silenciosa (el contrato dice "falla salvo force=true").
    // Para modificar un KI existente: update_ki, o create_ki con force=true.
    return { id, created: false, updated: false, collided: true };
  }

  fs.mkdirSync(artifactsDir, { recursive: true });
  const now = new Date().toISOString();
  // Al sobrescribir con force se conservan createdAt y referencias: resetearlos
  // hacía perder la antigüedad y los enlaces del KI en cada re-absorción.
  const previo = exists ? (safeReadJson(path.join(kiDir, 'metadata.json')) || {}) : {};
  fs.writeFileSync(path.join(kiDir, 'metadata.json'), JSON.stringify({
    ...previo,
    title: titulo,
    summary: resumen,
    createdAt: previo.createdAt || now,
    updatedAt: now,
    references: previo.references || [],
  }, null, 2));
  if (contenido) {
    // Escribe sobre el cuerpo existente (context.md o content.md heredado) para
    // no dejar dos cuerpos divergentes en el mismo KI.
    let existentes = [];
    try { existentes = fs.readdirSync(artifactsDir); } catch { /* dir nuevo */ }
    const destino = existentes.includes('context.md') ? 'context.md'
                  : existentes.includes('content.md') ? 'content.md'
                  : 'context.md';
    fs.writeFileSync(path.join(artifactsDir, destino), contenido, 'utf-8');
  }
  return { id, created: !exists, updated: exists };
}

/* ─── Definición de herramientas MCP ─────────────────────────── */

// Sin «default» en los esquemas (17-sep-2026): algunos clientes MCP convierten un
// «default» en campo obligatorio y rechazan la llamada si no se envía. Los valores por
// defecto viven en los handlers y en lib/mcp-args.mjs; la descripción los documenta.
const TOOLS = [
  {
    name: 'list_kis',
    description: 'Índice COMPACTO de Knowledge Items (id — título), paginado. Por defecto devuelve solo id+título (sin resumen ni contenido) para no saturar el contexto: el almacén tiene cientos de KIs. Para encontrar un KI concreto prefiere search_kis; usa list_kis solo para navegar/paginar el índice o filtrar por texto en id/título/resumen.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Filtro opcional: solo KIs cuyo id, título o resumen contengan este texto (case-insensitive).',
        },
        limit: {
          type: 'number',
          description: 'Máximo de KIs a devolver (por defecto 60). Usa offset para paginar.',
        },
        offset: {
          type: 'number',
          description: 'Desplazamiento para paginación (por defecto 0).',
        },
        verbose: {
          type: 'boolean',
          description: 'Opcional (por defecto false). Si true, incluye resumen, artefactos y fecha por KI (más tokens); si false, solo id — título. Solo true cuenta como verdadero.',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'json'],
          description: "Si 'json', devuelve JSON estructurado (para clientes programáticos como CLI-QUE). Por defecto markdown.",
        },
      },
      required: [],
    },
  },
  {
    name: 'get_ki',
    description: 'Lee un Knowledge Item por su id. Por defecto incluye todos sus artefactos; usa `artifact` para traer solo uno (recomendado en KIs con muchos artefactos) y `full=false` para truncar a 3000 chars por artefacto.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'ID del KI (nombre de carpeta, ej: "antigravity-brain-torre-control")',
        },
        full: {
          type: 'boolean',
          description: 'Opcional (por defecto true): no hace falta enviarlo. Si true, devuelve el contenido completo; si false, trunca a 3000 chars por artefacto. Conversión estricta: solo true/"true"/1/"1" es verdadero.',
        },
        artifact: {
          type: 'string',
          description: 'Opcional: nombre de un artefacto concreto (ej: "context.md"). Si se omite y el KI tiene >1 artefacto, devuelve un índice de artefactos + solo context.md/content.md; pasa este parámetro para leer los demás.',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'json'],
          description: "Si 'json', devuelve JSON estructurado. Por defecto markdown.",
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'search_kis',
    description: 'VÍA PRINCIPAL para recuperar KIs: busca por texto en título, resumen y contenido, ordena por relevancia (título > resumen > contenido) y devuelve resultados compactos con snippet. Prefiérela frente a list_kis para encontrar conocimiento.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Texto a buscar (case-insensitive). Puedes pasar varias palabras separadas por espacio (AND).',
        },
        limit: {
          type: 'number',
          description: 'Máximo de resultados (por defecto 10).',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'json'],
          description: "Si 'json', devuelve JSON estructurado. Por defecto markdown.",
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'search_brain',
    description: 'RAG SEMÁNTICO sobre el Brain: recupera los fragmentos más relevantes por SIGNIFICADO (embeddings locales) fusionados con la búsqueda léxica. Es la MEJOR vía para responder preguntas — encuentra conocimiento aunque no coincidan las palabras exactas. Devuelve fragmentos con su [[ki-id]]; usa get_ki(id) para leer el KI completo y cita las fuentes.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Pregunta o tema en lenguaje natural.' },
        limit: { type: 'number', description: 'Máximo de fragmentos (por defecto 6).'},
        format: {
          type: 'string',
          enum: ['markdown', 'json'],
          description: "Si 'json', devuelve JSON estructurado. Por defecto markdown.",
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'create_ki',
    description: 'Crea un nuevo Knowledge Item en el almacén de Antigravity Brain. Si ya existe un KI con el mismo título, falla a menos que force=true.',
    inputSchema: {
      type: 'object',
      properties: {
        titulo: {
          type: 'string',
          description: 'Título del KI (se convierte en slug para el id)',
        },
        resumen: {
          type: 'string',
          description: 'Resumen breve del KI (1-2 frases)',
        },
        contenido: {
          type: 'string',
          description: 'Contenido markdown del artefacto principal (context.md)',
        },
        force: {
          type: 'boolean',
          description: 'Opcional (por defecto false): no hace falta enviarlo. Si true, sobrescribe el KI si ya existe. Conversión estricta: solo true/"true"/1/"1" es verdadero; "false" NO sobrescribe.',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'json'],
          description: "Si 'json', devuelve JSON estructurado. Por defecto markdown.",
        },
      },
      required: ['titulo', 'resumen', 'contenido'],
    },
  },
  {
    name: 'update_ki',
    description: 'Actualiza el contenido de un KI existente. Actualiza metadata (título/resumen) y/o context.md.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'ID del KI a actualizar',
        },
        titulo: {
          type: 'string',
          description: 'Nuevo título (opcional; el id no cambia)',
        },
        resumen: {
          type: 'string',
          description: 'Nuevo resumen (opcional)',
        },
        contenido: {
          type: 'string',
          description: 'Nuevo contenido para context.md (opcional)',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'json'],
          description: "Si 'json', devuelve JSON estructurado. Por defecto markdown.",
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'delete_ki',
    description: 'Elimina un Knowledge Item del Brain por su id (borra su carpeta y lo quita del índice vectorial). Irreversible.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: 'ID del KI a eliminar',
        },
        format: {
          type: 'string',
          enum: ['markdown', 'json'],
          description: "Si 'json', devuelve JSON estructurado. Por defecto markdown.",
        },
      },
      required: ['id'],
    },
  },
  {
    name: 'get_ai_profile',
    description: 'Obtiene el perfil de IA del usuario (migrado de CLI-QUE): instrucciones personalizadas, estilo de código, auto-learn y nº de patrones aprendidos.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_patterns',
    description: 'Obtiene los patrones de código y preferencias aprendidos del usuario: primero las reglas obligatorias (siempre) y después los 50 más recientes.',
    inputSchema: { type: 'object', properties: {} },
  },
  // ── Aliases de compatibilidad con el MCP antiguo de CLI-QUE (mismos nombres) ──
  {
    name: 'brain_search',
    description: 'Busca conocimiento en el Brain (alias de search_brain: RAG semántico híbrido).',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  {
    name: 'brain_read',
    description: 'Lee un Knowledge Item por su ID (alias de get_ki).',
    inputSchema: { type: 'object', properties: { ki_id: { type: 'string' } }, required: ['ki_id'] },
  },
  {
    name: 'brain_list',
    description: 'Lista los Knowledge Items del Brain (alias de list_kis).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'brain_create',
    description: 'Crea un nuevo KI en el Brain (alias de create_ki).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' }, summary: { type: 'string' }, content: { type: 'string' },
        force: { type: 'boolean', description: 'Opcional (por defecto false). Solo true sobrescribe.' },
      },
      required: ['title', 'summary', 'content'],
    },
  },
];

/* ─── Handlers de herramientas ───────────────────────────────── */

function shortDate(iso) {
  if (!iso) return '?';
  return String(iso).substring(0, 10);
}

// Reciprocal Rank Fusion para combinar léxico + vectorial.
function rrf(lists, k0 = 60) {
  const m = new Map();
  for (const list of lists) {
    list.forEach((it, rank) => {
      const sig = it.kiId + '|' + String(it.text || '').slice(0, 80);
      const cur = m.get(sig) || { kiId: it.kiId, title: it.title, text: it.text, rrf: 0 };
      cur.rrf += 1 / (k0 + rank + 1);
      if (!cur.title && it.title) cur.title = it.title;
      m.set(sig, cur);
    });
  }
  return [...m.values()].sort((a, b) => b.rrf - a.rrf);
}

// Respuesta JSON estructurada (para clientes programáticos como CLI-QUE).
function jsonResult(obj, isError = false) {
  const res = { content: [{ type: 'text', text: JSON.stringify(obj) }] };
  if (isError) res.isError = true;
  return res;
}

// Reindexado vectorial tras escrituras: mejor esfuerzo, nunca bloquea la respuesta.
function reindexKI(id, { remove = false } = {}) {
  try {
    const op = remove ? vectorIndex.removeKI(id) : vectorIndex.upsertKI(id);
    Promise.resolve(op).catch(() => { /* índice se reconcilia offline */ });
  } catch { /* índice se reconcilia offline */ }
}

async function handleTool(name, args) {
  const asJson = args?.format === 'json';
  // Validación de tipos y booleanos estrictos (17-sep-2026): un force:"false" en
  // texto era verdadero y sobrescribía el KI. Ver lib/mcp-args.mjs.
  const argError = validateToolArgs(name, args);
  if (argError) {
    if (asJson) return jsonResult({ error: argError }, true);
    return { content: [{ type: 'text', text: argError }], isError: true };
  }
  args = normalizeToolFlags(name, args);
  switch (name) {
    case 'list_kis': {
      const { query = '', limit = 60, offset = 0, verbose = false } = args;
      let items = listKIs();
      const total = items.length;

      // Filtro opcional por texto en id/título/resumen
      let filtered = items;
      if (query && String(query).trim()) {
        const q = String(query).toLowerCase();
        filtered = items.filter(ki =>
          ki.id.toLowerCase().includes(q) ||
          ki.titulo.toLowerCase().includes(q) ||
          (ki.resumen || '').toLowerCase().includes(q)
        );
      }
      const matched = filtered.length;
      const lim = Math.max(1, Number(limit) || 60);
      const off = Math.max(0, Number(offset) || 0);
      const page = filtered.slice(off, off + lim);

      if (asJson) {
        return jsonResult({ total, matched, offset: off, kis: page });
      }

      const body = page.length === 0
        ? '(sin resultados en este rango)'
        : verbose
          ? page.map(ki =>
              `**${ki.id}**\n` +
              `  Título: ${ki.titulo}\n` +
              `  Resumen: ${ki.resumen.substring(0, 120)}${ki.resumen.length > 120 ? '…' : ''}\n` +
              `  Artefactos: ${ki.artefactos.join(', ') || '(ninguno)'}\n` +
              `  Actualizado: ${shortDate(ki.actualizadoEn)}`
            ).join('\n\n')
          : page.map(ki => `- ${ki.id} — ${ki.titulo}`).join('\n');

      const shownTo = off + page.length;
      const more = shownTo < matched;
      const header =
        `# KIs en Antigravity Brain\n` +
        `Total: ${total}${query ? ` · Filtrados por "${query}": ${matched}` : ''} · Mostrando ${matched ? off + 1 : 0}–${shownTo}` +
        (more ? ` (hay más: usa offset=${shownTo})` : '') + '\n' +
        (verbose ? '' : `Compacto (id — título). Usa search_kis para buscar, o verbose=true / get_ki para detalle.\n`);

      return { content: [{ type: 'text', text: `${header}\n${body}` }] };
    }

    case 'get_ki': {
      const { id, full = true, artifact = null } = args;
      const ki = getKI(id, { full, artifact });
      if (!ki) {
        if (asJson) return jsonResult({ error: `KI no encontrado: "${id}"` }, true);
        return {
          content: [{ type: 'text', text: `KI no encontrado: "${id}"\n\nUsa list_kis o search_kis para ver los IDs disponibles.` }],
          isError: true,
        };
      }
      if (asJson) return jsonResult(ki);
      if (artifact && ki.artefactos.length === 0) {
        return {
          content: [{ type: 'text', text: `El KI "${id}" no tiene un artefacto llamado "${artifact}". Artefactos disponibles: ${ki.artefactosOmitidos.join(', ') || '(ninguno)'}` }],
          isError: true,
        };
      }
      const artText = ki.artefactos.length === 0
        ? '(sin artefactos)'
        : ki.artefactos.map(a =>
            `### ${a.nombre} (${a.tamaño})\n\n${a.contenido || '(vacío)'}`
          ).join('\n\n---\n\n');

      const omittedNote = (ki.artefactosOmitidos && ki.artefactosOmitidos.length)
        ? `\n\n> Este KI tiene ${ki.totalArtefactos} artefactos. Mostrados arriba los principales. Otros (pide con \`get_ki(id, artifact="<nombre>")\`): ${ki.artefactosOmitidos.join(', ')}`
        : '';

      const text =
        `# ${ki.titulo}\n\n` +
        `**ID:** ${ki.id}\n` +
        `**Resumen:** ${ki.resumen}\n` +
        `**Creado:** ${ki.creadoEn || 'desconocido'}\n` +
        `**Actualizado:** ${ki.actualizadoEn || 'desconocido'}\n` +
        (ki.referencias.length > 0 ? `**Referencias:** ${ki.referencias.join(', ')}\n` : '') +
        `\n## Artefactos\n\n${artText}${omittedNote}`;

      return { content: [{ type: 'text', text }] };
    }

    case 'search_kis': {
      const { query, limit = 10 } = args;
      if (!query || !String(query).trim()) {
        if (asJson) return jsonResult({ error: 'Falta el parámetro query' }, true);
        return { content: [{ type: 'text', text: 'Falta el parámetro query' }], isError: true };
      }
      // Términos de contenido (sin palabras vacías) y con acentos plegados: antes se
      // exigía que TODOS aparecieran (una palabra ausente descartaba el KI entero) y se
      // buscaba por subcadena sin plegar tildes, así que "de" casaba dentro de "desde"
      // y "diseño" no casaba con "diseno". Ahora puntúa por cobertura.
      const terms = contentTerms(query);
      if (!terms.length) {
        // Consulta solo de palabras vacías: es un resultado vacío, no un error.
        if (asJson) return jsonResult({ query, matched: 0, results: [] });
        return { content: [{ type: 'text', text: `Sin términos buscables en "${query}"` }] };
      }
      // Misma regla de match que el retriever (raíz + plural opcional, comienzo de palabra).
      const res = terms.map(termRegex);
      const lim = Math.max(1, Number(limit) || 10);
      const allKIs = listKIs();
      const scored = [];

      for (const ki of allKIs) {
        const titleL = normalizeText(ki.titulo);
        const summaryL = normalizeText(ki.resumen || '');

        let score = 0, matched = 0, bestField = '';
        let rawContent = null, contentL = null; // el contenido solo se lee si hace falta

        for (let i = 0; i < terms.length; i++) {
          const re = res[i];
          if (re.test(titleL)) { score += 3; matched++; bestField = bestField || 'título'; continue; }
          if (re.test(summaryL)) { score += 2; matched++; bestField = bestField || 'resumen'; continue; }
          if (contentL === null) { const e = readAllArtifactNorm(ki.id); rawContent = e.raw; contentL = e.norm; }
          if (re.test(contentL)) { score += 1; matched++; bestField = bestField || 'contenido'; }
        }
        if (!matched) continue;
        // La cobertura multiplica pero no ordena sola (ver searchLexical en ki-store).
        score = Math.round(score * (matched / terms.length) * 100) / 100;

        // Snippet alrededor del primer término hallado en el contenido.
        let snippet = '';
        if (contentL && rawContent && contentL.length === rawContent.length) {
          // Los índices de la versión normalizada solo son fiables si plegar acentos no
          // cambió la longitud (cierto para el español: á->a, ñ->n, uno a uno).
          for (const re of res) {
            const m = re.exec(contentL);
            if (!m) continue;
            const idx = m.index + m[1].length;
            const s = Math.max(0, idx - 80), e = Math.min(rawContent.length, idx + 120);
            // Se tapa sobre una ventana más ancha y luego se recorta: si el corte parte la etiqueta
            // («Clave:») de su valor, el patrón ya no casaría y el valor saldría en claro.
            const s0 = Math.max(0, s - 120), e0 = Math.min(rawContent.length, e + 160);
            const wide = safeSnippet(rawContent.substring(s0, e0));
            const cut = wide.length === e0 - s0 ? wide.substring(s - s0, e - s0) : wide;
            snippet = `…${cut.replace(/\s+/g, ' ').trim()}…`;
            break;
          }
        }

        scored.push({ id: ki.id, titulo: ki.titulo, resumen: ki.resumen, score, matched, matchIn: bestField, snippet });
      }

      scored.sort((a, b) => b.score - a.score || b.matched - a.matched || (a.id < b.id ? -1 : 1));
      const top = scored.slice(0, lim);

      if (asJson) {
        return jsonResult({ query, matched: scored.length, results: top });
      }

      const text = top.length === 0
        ? `No se encontraron KIs con "${query}"`
        : top.map(r =>
            `**${r.id}** (match en ${r.matchIn}, score ${r.score})\n` +
            `  ${r.titulo}\n` +
            `  ${r.resumen.substring(0, 100)}${r.resumen.length > 100 ? '…' : ''}` +
            (r.snippet ? `\n  > ${r.snippet}` : '')
          ).join('\n\n');

      const more = scored.length > top.length ? ` (mostrando top ${top.length}; sube limit para ver más)` : '';
      return {
        // "coinciden al menos un término": el AND estricto ya no se aplica, así que decir
        // "N resultados" a secas hacía creer que los N casaban la consulta entera.
        content: [{ type: 'text', text: `# Búsqueda: "${query}" — ${scored.length} KI(s) coinciden con al menos un término${more}\n\n${text}` }],
      };
    }

    case 'search_brain': {
      const { query, limit = 6 } = args;
      if (!query || !String(query).trim()) {
        if (asJson) return jsonResult({ error: 'Falta el parámetro query' }, true);
        return { content: [{ type: 'text', text: 'Falta el parámetro query' }], isError: true };
      }
      const lex = ragRetriever.retrieve(query, { topChunks: 8, maxPerKI: 3 });
      const vecReady = vectorIndex.status().ready;
      let fused;
      if (vecReady) {
        let vec = [];
        try { vec = await vectorIndex.search({ query, k: 8 }); } catch { /* fallback léxico */ }
        const titleMap = new Map(listKIs().map(k => [k.id, k.titulo]));
        const vecT = vec.map(v => ({ ...v, title: titleMap.get(v.kiId) || v.kiId }));
        fused = rrf([lex, vecT]);
      } else {
        fused = lex.map((c, i) => ({ ...c, rrf: 1 / (60 + i + 1) }));
      }
      const per = {}, top = [];
      const lim = Math.max(1, Number(limit) || 6);
      for (const c of fused) {
        per[c.kiId] = per[c.kiId] || 0;
        if (per[c.kiId] >= 2) continue;
        per[c.kiId]++; top.push(c);
        if (top.length >= lim) break;
      }
      const engine = vecReady ? 'híbrido (semántico + léxico)' : 'léxico';
      if (asJson) {
        return jsonResult({
          query, engine,
          fragments: top.map(c => ({ kiId: c.kiId, title: c.title || '', text: safeSnippet(String(c.text || '')), score: c.rrf })),
        });
      }
      const body = top.length === 0
        ? `No se encontró nada en el Brain para "${query}".`
        : top.map(c => `**[[${c.kiId}]]** ${c.title || ''}\n> ${safeSnippet(String(c.text)).replace(/\s+/g, ' ').trim().slice(0, 320)}…`).join('\n\n');
      return {
        content: [{ type: 'text', text: `# Brain — "${query}" · motor ${engine}\n\nUsa get_ki(id) para leer un KI completo. Cita las fuentes con [[id]].\n\n${body}` }],
      };
    }

    case 'create_ki': {
      const { titulo, resumen, contenido, force = false } = args;
      if (!titulo || !resumen || !contenido) {
        if (asJson) return jsonResult({ error: 'Faltan parámetros obligatorios: titulo, resumen, contenido' }, true);
        return {
          content: [{ type: 'text', text: 'Faltan parámetros obligatorios: titulo, resumen, contenido' }],
          isError: true,
        };
      }
      try {
        const result = createOrUpdateKI({ titulo, resumen, contenido, force });
        if (result.collided) {
          const msg = `Ya existe un KI con ese título (id "${result.id}"). No se ha modificado nada: usa update_ki para editarlo o create_ki con force=true para sobrescribirlo.`;
          if (asJson) return jsonResult({ ok: false, error: 'exists', id: result.id }, true);
          return { content: [{ type: 'text', text: msg }], isError: true };
        }
        _contentCache.delete(result.id);
        _normCache.delete(result.id);
        kiStore.invalidateExternalWrite(); // (P1.9) la lista/inv-index ven de ki-store
        reindexKI(result.id);
        if (asJson) return jsonResult({ ok: true, id: result.id, created: result.created, updated: result.updated });
        const action = result.created ? 'creado' : 'actualizado (force=true)';
        return {
          content: [{
            type: 'text',
            text: `KI ${action}.\n\n**ID:** ${result.id}\n**Ruta:** ${path.join(AG_KNOWLEDGE, result.id)}\n\nAntigravity Brain lo usará en futuras conversaciones.`,
          }],
        };
      } catch (err) {
        if (asJson) return jsonResult({ error: err.message }, true);
        return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
      }
    }

    case 'update_ki': {
      const { id, titulo, resumen, contenido } = args;
      const kiDir = resolveKiDir(id);
      if (!kiDir) {
        const msg = id ? `id inválido: "${id}"` : 'Falta el parámetro id';
        if (asJson) return jsonResult({ error: msg }, true);
        return { content: [{ type: 'text', text: msg }], isError: true };
      }
      if (!fs.existsSync(kiDir)) {
        if (asJson) return jsonResult({ error: `KI no encontrado: "${id}"` }, true);
        return { content: [{ type: 'text', text: `KI no encontrado: "${id}"` }], isError: true };
      }
      try {
        const metaPath = path.join(kiDir, 'metadata.json');
        const meta = safeReadJson(metaPath) || {};
        const updated = {
          ...meta,
          updatedAt: new Date().toISOString(),
        };
        if (titulo) updated.title = titulo;
        if (resumen) updated.summary = resumen;
        fs.writeFileSync(metaPath, JSON.stringify(updated, null, 2));

        // undefined = "no tocar el contenido"; "" = vaciarlo explícitamente
        // (el editor del Brain en CLI-QUE envía "" al borrar el texto).
        if (contenido !== undefined && contenido !== null) {
          const artDir = path.join(kiDir, 'artifacts');
          fs.mkdirSync(artDir, { recursive: true });
          // Escribe SOBRE el cuerpo que ya tiene el KI. Escribir siempre en
          // context.md dejaba un segundo cuerpo divergente en los KIs antiguos,
          // cuyo artefacto principal es content.md, y la edición parecía perderse.
          let existing = [];
          try { existing = fs.readdirSync(artDir); } catch { /* dir recién creado */ }
          const target = existing.includes('context.md') ? 'context.md'
                       : existing.includes('content.md') ? 'content.md'
                       : 'context.md';
          fs.writeFileSync(path.join(artDir, target), contenido, 'utf-8');
        }

        _contentCache.delete(id);
        _normCache.delete(id);
        kiStore.invalidateExternalWrite(); // (P1.9)
        if (contenido !== undefined && contenido !== null) reindexKI(id);

        if (asJson) return jsonResult({ ok: true, id });
        return {
          content: [{
            type: 'text',
            text: `KI "${id}" actualizado correctamente.\n${titulo ? '- Título actualizado\n' : ''}${resumen ? '- Resumen actualizado\n' : ''}${contenido ? '- context.md actualizado\n' : ''}`,
          }],
        };
      } catch (err) {
        if (asJson) return jsonResult({ error: err.message }, true);
        return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
      }
    }

    case 'delete_ki': {
      const { id } = args;
      const kiDir = resolveKiDir(id);
      if (!kiDir) {
        const msg = id ? `id inválido: "${id}"` : 'Falta el parámetro id';
        if (asJson) return jsonResult({ error: msg }, true);
        return { content: [{ type: 'text', text: msg }], isError: true };
      }
      if (!fs.existsSync(kiDir)) {
        if (asJson) return jsonResult({ error: `KI no encontrado: "${id}"` }, true);
        return { content: [{ type: 'text', text: `KI no encontrado: "${id}"` }], isError: true };
      }
      try {
        fs.rmSync(kiDir, { recursive: true, force: true });
        _contentCache.delete(id);
        _normCache.delete(id);
        kiStore.invalidateExternalWrite(); // (P1.9)
        reindexKI(id, { remove: true });
        if (asJson) return jsonResult({ ok: true, deleted: id });
        return { content: [{ type: 'text', text: `KI "${id}" eliminado.` }] };
      } catch (err) {
        if (asJson) return jsonResult({ error: err.message }, true);
        return { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true };
      }
    }

    case 'get_ai_profile': {
      const p = loadProfile();
      const patterns = p.learnedPatterns || p.patterns || [];
      const text =
        `# Perfil de IA\n\n` +
        `**Instrucciones personalizadas:** ${p.customInstructions || p.instructions || '(ninguna)'}\n\n` +
        `**Estilo de código:**\n\`\`\`json\n${JSON.stringify(p.codingStyle || p.code_style || {}, null, 2)}\n\`\`\`\n\n` +
        `**Auto-learn:** ${p.autoLearn ?? true}\n` +
        `**Patrones aprendidos:** ${Array.isArray(patterns) ? patterns.length : 0}`;
      return { content: [{ type: 'text', text }] };
    }

    case 'get_patterns': {
      const p = loadProfile();
      const patterns = p.learnedPatterns || p.patterns || [];
      // Las reglas obligatorias van siempre; antes solo salían los 50 últimos y se perdían.
      const { pinned, recent, total } = selectPatterns(patterns, 50);
      const num = (list) => list.map((pt, i) => `${i + 1}. ${pt}`).join('\n');
      const text = total === 0
        ? 'No hay patrones aprendidos.'
        : (pinned.length ? `# Reglas obligatorias (${pinned.length})\n\n${num(pinned)}\n\n` : '') +
          `# Patrones aprendidos (${recent.length} más recientes de ${total})\n\n${num(recent)}`;
      return { content: [{ type: 'text', text }] };
    }

    // Aliases de compatibilidad con el MCP antiguo (mapean args y delegan)
    case 'brain_search': return handleTool('search_brain', { query: args.query, limit: args.limit });
    case 'brain_read':   return handleTool('get_ki', { id: args.ki_id, full: true });
    case 'brain_list':   return handleTool('list_kis', { limit: 500 });
    case 'brain_create': return handleTool('create_ki', { titulo: args.title, resumen: args.summary, contenido: args.content, force: args.force });

    default:
      return { content: [{ type: 'text', text: `Herramienta desconocida: ${name}` }], isError: true };
  }
}

/* ─── Protocolo MCP (JSON-RPC 2.0 sobre stdio) ───────────────── */

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handleRequest(req) {
  const { id, method, params } = req;

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: negotiateProtocol(params?.protocolVersion),
        capabilities: { tools: {} },
        serverInfo: { name: 'antigravity-ki-store', version: '1.1.0' },
      },
    });
    return;
  }

  if (method === 'notifications/initialized') {
    // No response needed for notifications
    return;
  }

  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    return;
  }

  if (method === 'tools/call') {
    const { name, arguments: args } = params;
    try {
      const result = await handleTool(name, args || {});
      send({ jsonrpc: '2.0', id, result });
    } catch (err) {
      send({
        jsonrpc: '2.0', id,
        result: {
          content: [{ type: 'text', text: `Error interno: ${err.message}` }],
          isError: true,
        },
      });
    }
    return;
  }

  // Unknown method
  send({
    jsonrpc: '2.0', id,
    error: { code: -32601, message: `Method not found: ${method}` },
  });
}

/* ─── Main: leer stdin línea a línea ─────────────────────────── */

const rl = readline.createInterface({ input: process.stdin, terminal: false });

// Peticiones en vuelo: handleRequest es async (search_brain espera al embedder),
// así que al cerrarse stdin hay que drenarlas antes de salir o el cliente se queda
// sin respuesta.
let enVuelo = 0;
let stdinCerrado = false;
function quizasSalir() {
  if (stdinCerrado && enVuelo === 0) process.exit(0);
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (err) {
    send({
      jsonrpc: '2.0', id: null,
      error: { code: -32700, message: `Parse error: ${err.message}` },
    });
    return;
  }
  // handleRequest es async: sin este .catch() cualquier excepción de dentro se
  // convertía en un unhandled rejection que MATABA el servidor (bastaba un
  // tools/call sin params), tumbando la conexión de Claude con el Brain.
  enVuelo++;
  Promise.resolve()
    .then(() => handleRequest(req))
    .catch((err) => {
      send({
        jsonrpc: '2.0',
        id: (req && req.id !== undefined) ? req.id : null,
        error: { code: -32603, message: `Internal error: ${err && err.message ? err.message : String(err)}` },
      });
    })
    .finally(() => { enVuelo--; quizasSalir(); });
});

rl.on('close', () => { stdinCerrado = true; quizasSalir(); });

// Deja que el bucle arranque (stdio vivo antes de nada) y calienta en background:
// Prewarm en background (P0.3): ki-store (lista+norm+índice inv, ~230 ms) y luego
// chunks+titles del retriever. La 1.ª query ya no paga el frío. Falla silencioso.
setTimeout(() => {
  import('../lib/ki-store.mjs')
    .then(ks => ks.prewarm())
    .then(() => ragRetriever.prewarmChunks())
    .then(() => {
      // PERF (P1.10): también search_kis (lista + artifacts crudos + norm).
      // Iterar listKIs() dispara la firma; readAllArtifactNorm llena _contentCache
      // y _normCache para los 659 KIs (~70 ms en background).
      const all = listKIs();
      return all.reduce((p, ki, i) => p.then(() => {
        readAllArtifactNorm(ki.id);
        return (i + 1) % 25 === 0 ? new Promise(r => setImmediate(r)) : null;
      }), Promise.resolve());
    })
    .catch(() => {});
}, 100);
process.stderr.write(`[Antigravity KI MCP] Servidor iniciado. Almacén: ${AG_KNOWLEDGE}\n`);
