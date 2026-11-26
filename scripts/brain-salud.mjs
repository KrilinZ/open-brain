#!/usr/bin/env node
/**
 * brain-salud — el informe semanal del Brain, generado solo y sin LLM (plan del 22-nov-2026, fase 5).
 * Junta en una ficha lo que dice si la norma se cumple y si el Brain está en forma:
 *   cumplimiento de la norma (transcripciones), avisos y errores de los hooks, uso del servidor
 *   MCP por cliente, estado de los índices de hub, tamaño del almacén y del índice, y el último
 *   resultado del juego de prueba del buscador (lo vuelve a pasar si está disponible).
 *
 *   node scripts/brain-salud.mjs [--guardar] [--sin-eval] [--json]
 * Con --guardar reescribe la ficha «simon-brain-salud» (context.md, que es 100 % automático) y
 * añade una línea a su artefacto historial.md. Sin --guardar solo imprime el informe.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = os.homedir();
const DIR_KIS = process.env.OPENBRAIN_KI_DIR || path.join(HOME, '.openbrain', 'knowledge');
const KI = 'simon-brain-salud';
const mod = (rel) => import(new URL(rel, import.meta.url));
const pct = (c) => (c?.conEdiciones ? `${c.pct.leyoAntes} % lee antes · ${c.pct.escribio} % registra · ${c.pct.normaCompleta} % norma completa (${c.conEdiciones} sesiones)` : 'sin sesiones con ediciones');

function lineasRecientes(fichero, dias, ahora) {
  try {
    const desde = ahora - dias * 86400000;
    return fs.readFileSync(fichero, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((x) => x && Date.parse(x.ts) >= desde);
  } catch { return []; }
}

export async function reunir({ ahora = Date.now(), conEval = true } = {}) {
  const { dirNorma, cargarConfig, modoEfectivo } = await mod('../lib/norma/config.mjs');
  const { medir } = await mod('./brain-adherencia.mjs');
  const { analyzeHubIndexes } = await mod('./hub-index-lint.mjs');
  const { resumirLlamadas } = await mod('../lib/norma/guardas.mjs');
  const dir = dirNorma();
  const cfg = cargarConfig();
  const s = { fecha: new Date(ahora).toISOString().slice(0, 10), modo: modoEfectivo(cfg, { ahora: new Date(ahora) }), despliegue: cfg.despliegue };

  s.adherencia7 = medir({ dias: 7, ahora });
  s.adherencia30 = medir({ dias: 30, ahora });

  const avisos = lineasRecientes(path.join(dir, 'avisos.jsonl'), 7, ahora);
  s.avisos = {};
  for (const a of avisos) { const k = `${a.tipo}/${a.accion}`; s.avisos[k] = (s.avisos[k] || 0) + 1; }
  try { s.erroresHooks = fs.readFileSync(path.join(dir, 'errores.log'), 'utf8').split('\n').filter(Boolean).length; } catch { s.erroresHooks = 0; }
  try { s.llamadas = resumirLlamadas({ dir, dias: 7, ahora: new Date(ahora) }); } catch { s.llamadas = null; }

  const idx = analyzeHubIndexes(DIR_KIS, { now: ahora });
  s.indices = { total: idx.reports.length, alDia: idx.reports.filter((r) => !r.staleReasons.length).length, kis: idx.totalKis, sinIndice: idx.hubsWithoutIndex, desfasados: idx.reports.filter((r) => r.staleReasons.length).map((r) => `${r.hub}: ${r.staleReasons.join('; ')}`) };

  try {
    const { askDaemon } = await mod('../lib/rag/client.mjs');
    const p = await askDaemon('ping', {}, { timeoutMs: 20000 });
    const r = await askDaemon('reindex-status', {}, { timeoutMs: 20000, spawnIfDown: false });
    s.indiceVectorial = { fragmentos: p?.result?.count ?? null, generacion: p?.result?.gen ?? null, ultimoRepaso: r?.result?.ultimo ?? null };
  } catch { s.indiceVectorial = null; }

  const juego = path.join(HOME, '.openbrain', 'eval', 'rag-eval-v1.json');
  s.sinEval = !conEval;
  if (conEval && fs.existsSync(juego)) {
    try {
      const { evaluar } = await mod('./rag-eval.mjs');
      const { searchHybrid } = await mod('../lib/rag/hybrid.mjs');
      const res = await evaluar(JSON.parse(fs.readFileSync(juego, 'utf8')), { buscar: (q, op) => searchHybrid(q, op) });
      s.buscador = { ...res.total, enumeracion: res.porCategoria.enumeracion || null };
    } catch (e) { s.buscador = { error: e.message }; }
  }
  return s;
}

export function informe(s) {
  const l = [`# [simon] Brain — salud (${s.fecha})`, '',
    '> Informe automático de `scripts/brain-salud.mjs`. Se reescribe entero cada semana; la evolución está en el artefacto `historial.md`.', '',
    '## La norma: leer siempre, escribir siempre',
    `- Modo vigente (general): **${s.modo}**. Despliegue: ${(s.despliegue || []).map((r) => `${r.desde} ${r.modo} (${Array.isArray(r.ambito) ? r.ambito.join(', ') : r.ambito})`).join(' → ')}.`,
    `- Últimos 7 días, contando también lo que se modifica por Bash: ${pct(s.adherencia7?.ampliado)}.`,
    `- Últimos 7 días, solo Edit/Write: ${pct(s.adherencia7?.estricto)}.`,
    `- Últimos 30 días (con Bash): ${pct(s.adherencia30?.ampliado)}.`,
    `- Hooks, últimos 7 días: ${Object.entries(s.avisos || {}).map(([k, n]) => `${k} ${n}`).join(' · ') || 'sin avisos ni bloqueos'}. Errores acumulados en errores.log: ${s.erroresHooks}.`,
  ];
  if (s.llamadas) l.push(`- Servidor MCP, últimos 7 días: ${s.llamadas.total} llamadas (${s.llamadas.lecturas} de lectura, ${s.llamadas.escrituras} de escritura). Por cliente: ${Object.entries(s.llamadas.porCliente || {}).map(([c, n]) => `${c} ${n}`).join(', ') || '—'}.`);
  l.push('', '## El buscador');
  if (s.buscador?.error) l.push(`- El juego de prueba falló: ${s.buscador.error}`);
  else if (s.buscador) l.push(`- Juego de prueba (${s.buscador.n} preguntas): acierto@1 ${s.buscador.acierto1} %, acierto@6 ${s.buscador.acierto6} %, MRR ${s.buscador.mrr}, cobertura@6 ${s.buscador.cobertura6} %.${s.buscador.enumeracion ? ` Enumeración: cobertura@6 ${s.buscador.enumeracion.cobertura6} %.` : ''}`);
  else l.push(s.sinEval ? '- El juego de prueba no se ha pasado en esta ejecución (--sin-eval).' : '- Sin juego de prueba en esta máquina (`~/.openbrain/eval/rag-eval-v1.json`).');
  if (s.indiceVectorial) l.push(`- Índice vectorial: ${s.indiceVectorial.fragmentos} fragmentos (daemon de generación ${s.indiceVectorial.generacion}).${s.indiceVectorial.ultimoRepaso ? ` Último repaso: ${s.indiceVectorial.ultimoRepaso.fin || '—'}, ${s.indiceVectorial.ultimoRepaso.embedded ?? 0} fichas reembebidas.` : ''}`);
  l.push('', '## El almacén',
    `- ${s.indices.kis} fichas. Índices de hub al día: **${s.indices.alDia} de ${s.indices.total}**.`,
    ...s.indices.desfasados.map((d) => `  - ${d}`),
    `- Prefijos sin índice: ${Object.entries(s.indices.sinIndice || {}).map(([h, n]) => `[${h}] ${n}`).join(' · ') || 'ninguno'}.`, '');
  return l.join('\n');
}

export function lineaHistorial(s) {
  const a = s.adherencia7?.ampliado;
  return `| ${s.fecha} | ${s.modo} | ${a?.conEdiciones ?? 0} | ${a?.pct?.leyoAntes ?? '—'} % | ${a?.pct?.escribio ?? '—'} % | ${a?.pct?.normaCompleta ?? '—'} % | ${s.buscador?.acierto1 ?? '—'} % | ${s.buscador?.acierto6 ?? '—'} % | ${s.indices.alDia}/${s.indices.total} | ${s.indices.kis} |`;
}

export async function guardar(s) {
  const dir = path.join(DIR_KIS, KI, 'artifacts');
  fs.mkdirSync(dir, { recursive: true });
  const metaF = path.join(DIR_KIS, KI, 'metadata.json');
  let meta = {}; try { meta = JSON.parse(fs.readFileSync(metaF, 'utf8')); } catch { /* ficha nueva */ }
  const ahora = new Date().toISOString();
  const escribe = (f, c) => { fs.writeFileSync(`${f}.tmp`, c); fs.renameSync(`${f}.tmp`, f); };
  escribe(metaF, JSON.stringify({ ...meta, title: '[simon] Brain — salud (informe semanal automático)', summary: 'Informe automático y semanal del Brain: cumplimiento de la norma (leer antes de modificar, registrar al terminar), avisos de los hooks, uso del MCP, calidad del buscador con el juego de prueba, índices de hub al día y tamaño del almacén. Lo genera scripts/brain-salud.mjs.', createdAt: meta.createdAt || ahora, updatedAt: ahora, references: meta.references || [] }, null, 2));
  escribe(path.join(dir, 'context.md'), informe(s));
  const hist = path.join(dir, 'historial.md');
  if (!fs.existsSync(hist)) fs.writeFileSync(hist, '# Brain — salud: evolución\n\n| Fecha | Modo | Sesiones con cambios (7 d) | Lee antes | Registra | Norma completa | Acierto@1 | Acierto@6 | Índices al día | Fichas |\n|---|---|---|---|---|---|---|---|---|---|\n');
  fs.appendFileSync(hist, lineaHistorial(s) + '\n');
  try { const { askDaemon } = await mod('../lib/rag/client.mjs'); await askDaemon('upsert', { id: KI }, { timeoutMs: 30000 }); } catch { /* el repaso lo recoge */ }
  return path.join(DIR_KIS, KI);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = process.argv.slice(2);
  const s = await reunir({ conEval: !a.includes('--sin-eval') });
  if (a.includes('--guardar')) process.stderr.write(`guardado en ${await guardar(s)}\n`);
  process.stdout.write(a.includes('--json') ? JSON.stringify(s, null, 1) + '\n' : informe(s));
  process.exit(0);
}
