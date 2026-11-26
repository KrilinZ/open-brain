#!/usr/bin/env node
/**
 * rag-eval — mide el buscador del Brain con un juego de preguntas de respuesta conocida.
 *
 * Por qué existe: hasta el 26-nov-2026 ningún cambio del motor (troceo, embeddings, pesos del
 * léxico) se podía juzgar con datos; se decidía a ojo. El juego es PRIVADO (lleva nombres de
 * proyectos): vive en ~/.openbrain/eval/, fuera del repo.
 *
 *   node scripts/rag-eval.mjs [--juego <fichero>] [--etiqueta base] [--guardar] [--comparar <resultado.json>] [--json] [--fallos]
 *
 * Qué mide, a nivel de FICHA (un acierto es que salga una ficha relevante, da igual el fragmento):
 *   - «servido»: lo que devuelve search_brain por defecto (6 fragmentos, 2 por ficha).
 *       acierto@1 / @3 / @6 = hay una ficha relevante entre las k primeras
 *       MRR = media de 1/posición de la primera relevante (0 si no sale)
 *       cobertura@6 = relevantes servidas / min(relevantes, 6)
 *   - «bolsa»: todo lo que el motor llegó a considerar (los 8 + 8 candidatos antes de recortar).
 *       cobertura de la bolsa = relevantes en la bolsa / relevantes. Si una ficha está en la
 *       bolsa pero no se sirve, el fallo es de orden; si ni está, es de recuperación.
 * El formato del juego: { preguntas: [{ id, categoria, pregunta, relevantes: [ids], verificada }] }.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR_EVAL = path.join(os.homedir(), '.openbrain', 'eval');

export function puntuar(servidos, bolsa, relevantes) {
  const rel = new Set(relevantes);
  const primera = servidos.findIndex((id) => rel.has(id));
  const entre = (k) => servidos.slice(0, k).some((id) => rel.has(id));
  const servidas = servidos.filter((id) => rel.has(id)).length;
  const enBolsa = bolsa.filter((id) => rel.has(id)).length;
  return {
    acierto1: entre(1), acierto3: entre(3), acierto6: entre(6),
    rr: primera >= 0 ? 1 / (primera + 1) : 0,
    cobertura6: rel.size ? servidas / Math.min(rel.size, 6) : 0,
    coberturaBolsa: rel.size ? enBolsa / rel.size : 0,
    posicion: primera >= 0 ? primera + 1 : null,
  };
}

export function resumir(filas) {
  const media = (f) => (filas.length ? filas.reduce((a, x) => a + f(x), 0) / filas.length : 0);
  const pct = (v) => Math.round(v * 1000) / 10;
  return {
    n: filas.length,
    acierto1: pct(media((x) => +x.acierto1)), acierto3: pct(media((x) => +x.acierto3)), acierto6: pct(media((x) => +x.acierto6)),
    mrr: Math.round(media((x) => x.rr) * 1000) / 1000,
    cobertura6: pct(media((x) => x.cobertura6)), coberturaBolsa: pct(media((x) => x.coberturaBolsa)),
  };
}

export async function evaluar(juego, { buscar }) {
  const filas = [];
  for (const p of juego.preguntas || []) {
    const servido = await buscar(p.pregunta, { limit: 6, perKI: 2 });
    const bolsa = await buscar(p.pregunta, { limit: 64, perKI: 64 });
    const ids = (r) => [...new Set((r.fragments || []).map((f) => f.kiId))];
    filas.push({ id: p.id, categoria: p.categoria, verificada: p.verificada !== false, pregunta: p.pregunta, relevantes: p.relevantes.length, motor: servido.engine, ...puntuar(ids(servido), ids(bolsa), p.relevantes) });
  }
  const porCategoria = {};
  for (const cat of [...new Set(filas.map((f) => f.categoria))]) porCategoria[cat] = resumir(filas.filter((f) => f.categoria === cat));
  return { total: resumir(filas), verificadas: resumir(filas.filter((f) => f.verificada)), porCategoria, filas };
}

const fila = (nombre, r) => `| ${nombre} | ${r.n} | ${r.acierto1} % | ${r.acierto3} % | ${r.acierto6} % | ${r.mrr} | ${r.cobertura6} % | ${r.coberturaBolsa} % |`;

export function formatear(res, { etiqueta = '', fallos = false } = {}) {
  const out = [`# Evaluación del buscador${etiqueta ? ` — ${etiqueta}` : ''}`, '',
    '| Grupo | Preguntas | Acierto@1 | Acierto@3 | Acierto@6 | MRR | Cobertura@6 | Cobertura de la bolsa |', '|---|---|---|---|---|---|---|---|',
    fila('**Todas**', res.total), fila('Verificadas', res.verificadas),
    ...Object.entries(res.porCategoria).map(([c, r]) => fila(c, r))];
  if (fallos) {
    out.push('', '## Preguntas sin ninguna ficha relevante entre las 6 servidas');
    for (const f of res.filas.filter((x) => !x.acierto6)) out.push(`- [${f.id}] ${f.pregunta.slice(0, 110)} — ${f.coberturaBolsa > 0 ? 'estaba en la bolsa (fallo de orden)' : 'no estaba ni en la bolsa (fallo de recuperación)'}`);
  }
  return out.join('\n') + '\n';
}

export function comparar(antes, ahora) {
  const d = (a, b) => `${b} (${b - a >= 0 ? '+' : ''}${Math.round((b - a) * 10) / 10})`;
  const out = ['| Grupo | Acierto@1 | Acierto@3 | Acierto@6 | MRR | Cobertura@6 | Bolsa |', '|---|---|---|---|---|---|---|'];
  const linea = (n, a, b) => out.push(`| ${n} | ${d(a.acierto1, b.acierto1)} | ${d(a.acierto3, b.acierto3)} | ${d(a.acierto6, b.acierto6)} | ${b.mrr} (${b.mrr - a.mrr >= 0 ? '+' : ''}${(b.mrr - a.mrr).toFixed(3)}) | ${d(a.cobertura6, b.cobertura6)} | ${d(a.coberturaBolsa, b.coberturaBolsa)} |`);
  linea('**Todas**', antes.total, ahora.total);
  for (const c of Object.keys(ahora.porCategoria)) if (antes.porCategoria[c]) linea(c, antes.porCategoria[c], ahora.porCategoria[c]);
  const previas = new Map((antes.filas || []).map((f) => [f.id, f]));
  const ganadas = ahora.filas.filter((f) => f.acierto6 && previas.get(f.id) && !previas.get(f.id).acierto6).map((f) => f.id);
  const perdidas = ahora.filas.filter((f) => !f.acierto6 && previas.get(f.id)?.acierto6).map((f) => f.id);
  out.push('', `Ganadas (ahora aciertan entre las 6): ${ganadas.join(', ') || 'ninguna'}`, `Perdidas: ${perdidas.join(', ') || 'ninguna'}`);
  return out.join('\n') + '\n';
}

function args(argv) {
  const o = { juego: path.join(DIR_EVAL, 'rag-eval-v1.json'), etiqueta: '', guardar: false, comparar: null, json: false, fallos: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--juego') o.juego = argv[++i];
    else if (a === '--etiqueta') o.etiqueta = argv[++i];
    else if (a === '--comparar') o.comparar = argv[++i];
    else if (a === '--guardar') o.guardar = true;
    else if (a === '--json') o.json = true;
    else if (a === '--fallos') o.fallos = true;
    else throw new Error(`Opción desconocida: ${a}`);
  }
  return o;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let o;
  try { o = args(process.argv.slice(2)); } catch (e) { process.stderr.write(`${e.message}\n`); process.exit(2); }
  if (!fs.existsSync(o.juego)) { process.stderr.write(`No existe el juego de prueba: ${o.juego}\n`); process.exit(2); }
  const juego = JSON.parse(fs.readFileSync(o.juego, 'utf8'));
  const { searchHybrid } = await import(new URL('../lib/rag/hybrid.mjs', import.meta.url));
  const t0 = Date.now();
  const res = await evaluar(juego, { buscar: (q, op) => searchHybrid(q, op) });
  res.meta = { etiqueta: o.etiqueta, juego: path.basename(o.juego), preguntas: res.filas.length, ms: Date.now() - t0, fecha: new Date().toISOString() };
  if (o.guardar) {
    const dir = path.join(DIR_EVAL, 'resultados');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const f = path.join(dir, `${res.meta.fecha.replace(/[:.]/g, '-')}${o.etiqueta ? `-${o.etiqueta.replace(/[^a-z0-9-]+/gi, '-')}` : ''}.json`);
    fs.writeFileSync(f, JSON.stringify(res, null, 1), { mode: 0o600 });
    process.stderr.write(`guardado en ${f}\n`);
  }
  process.stdout.write(o.json ? JSON.stringify(res, null, 1) + '\n' : formatear(res, o));
  if (o.comparar) process.stdout.write('\n## Frente a ' + path.basename(o.comparar) + '\n\n' + comparar(JSON.parse(fs.readFileSync(o.comparar, 'utf8')), res));
  process.exit(0);
}
