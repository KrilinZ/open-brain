#!/usr/bin/env node
/**
 * brain-cli — el Brain desde la terminal, para cuando una sesión no tiene las herramientas MCP
 * (tareas programadas, `claude -p`, otro agente). Es la vía de reserva de la norma: los candados
 * la aceptan igual que las herramientas MCP.
 *
 *   node scripts/brain-cli.mjs abrir <proyecto> | --carpeta <ruta>
 *   node scripts/brain-cli.mjs buscar "<consulta>" [--limite 6]
 *   node scripts/brain-cli.mjs leer <id> [--artefacto context.md]
 *   node scripts/brain-cli.mjs registrar --proyecto <p> --titulo "<t>" --hecho "<h>" [--hecho …]
 *        [--pendiente "<p>"]… [--decision "<d>"]… [--fallo "<fallo> => <regla>"]… [--resuelto p-3]…
 *        [--sesion <id>] [--hub <hub>] [--ki <id>]
 *
 * Las búsquedas tapan las credenciales, igual que search_brain; `leer` las enseña, igual que get_ki.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR_KIS = process.env.OPENBRAIN_KI_DIR || path.join(os.homedir(), '.openbrain', 'knowledge');
const USO = 'Uso: brain-cli abrir <proyecto>|--carpeta <ruta> · buscar "<consulta>" [--limite N] · leer <id> [--artefacto f] · registrar --proyecto p --titulo t --hecho h [--pendiente …] [--decision …] [--fallo "f => r"] [--resuelto p-N] [--sesion s]';

/** Opciones repetibles (--hecho a --hecho b) y posicionales. */
export function parsear(argv) {
  const opciones = {}; const sueltos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const clave = a.slice(2);
      const valor = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      (opciones[clave] = opciones[clave] || []).push(valor);
    } else sueltos.push(a);
  }
  return { opciones, sueltos };
}
const uno = (opciones, clave) => (opciones[clave] ? opciones[clave].at(-1) : undefined);

async function buscar(consulta, limite) {
  const { askDaemon } = await import(new URL('../lib/rag/client.mjs', import.meta.url));
  const { redactCredentials } = await import(new URL('../lib/rag/sensitivity.mjs', import.meta.url));
  let r = (await askDaemon('hybrid', { query: consulta, limit: limite }, { timeoutMs: 20000 }))?.result;
  if (!r) r = await (await import(new URL('../lib/rag/hybrid.mjs', import.meta.url))).searchHybrid(consulta, { limit: limite });
  const tapar = (s) => redactCredentials(String(s || '')).replaceAll('‹redactado›', '‹credencial oculta: léela con leer›');
  const cuerpo = (r.fragments || []).map((c) => `**[[${c.kiId}]]** ${c.title || ''}\n> ${tapar(c.text).replace(/\s+/g, ' ').trim().slice(0, 320)}…`).join('\n\n');
  return `# Brain — "${consulta}" · motor ${r.engine}\n\n${cuerpo || 'No se encontró nada.'}\n`;
}

function leer(id, artefacto) {
  if (!/^[a-z0-9áéíóúñü][a-z0-9áéíóúñü-]*$/.test(String(id || ''))) return { error: `id inválido: "${id}"` };
  const dir = path.join(DIR_KIS, id);
  let meta; try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf8')); } catch { return { error: `KI no encontrado: "${id}"` }; }
  let nombres = []; try { nombres = fs.readdirSync(path.join(dir, 'artifacts')).filter((n) => !n.startsWith('.')); } catch { /* sin artefactos */ }
  const elegido = artefacto || ['context.md', 'content.md'].find((n) => nombres.includes(n)) || nombres[0];
  if (artefacto && (!nombres.includes(artefacto) || artefacto.includes('/'))) return { error: `"${id}" no tiene el artefacto "${artefacto}". Tiene: ${nombres.join(', ')}` };
  const texto = elegido ? fs.readFileSync(path.join(dir, 'artifacts', elegido), 'utf8') : '(sin artefactos)';
  const otros = nombres.filter((n) => n !== elegido);
  return { texto: `# ${meta.title || id}\n\n**ID:** ${id}\n**Resumen:** ${meta.summary || ''}\n\n### ${elegido || ''}\n\n${texto}${otros.length ? `\n\n> Otros artefactos (--artefacto <nombre>): ${otros.join(', ')}` : ''}\n` };
}

async function main(argv) {
  const [orden, ...resto] = argv;
  const { opciones, sueltos } = parsear(resto);
  const norma = await import(new URL('../lib/norma/herramientas.mjs', import.meta.url));
  if (orden === 'abrir') {
    const r = norma.manejarAbrirProyecto({ proyecto: sueltos.join(' ') || uno(opciones, 'proyecto'), carpeta: uno(opciones, 'carpeta') }, { dirKIs: DIR_KIS });
    return r.ok ? { texto: r.texto + '\n' } : { error: r.error };
  }
  if (orden === 'buscar') {
    const consulta = sueltos.join(' ').trim();
    if (!consulta) return { error: 'buscar: falta la consulta' };
    return { texto: await buscar(consulta, Math.max(1, Number(uno(opciones, 'limite')) || 6)) };
  }
  if (orden === 'leer') return leer(sueltos[0], uno(opciones, 'artefacto'));
  if (orden === 'registrar') {
    let indexado = null;
    const r = norma.manejarRegistrar({
      proyecto: uno(opciones, 'proyecto'), carpeta: uno(opciones, 'carpeta'), hub: uno(opciones, 'hub'), ki: uno(opciones, 'ki'),
      titulo: uno(opciones, 'titulo'), hecho: opciones.hecho, pendiente: opciones.pendiente, decisiones: opciones.decision || opciones.decisiones,
      fallos: opciones.fallo || opciones.fallos, resueltos: opciones.resuelto || opciones.resueltos, sesion: uno(opciones, 'sesion'),
    }, { dirKIs: DIR_KIS, reindexar: (kiId) => { indexado = kiId; } });
    if (!r.ok) return { error: r.error };
    if (indexado) {
      // Solo por el daemon (escritor único del índice); si no está, el índice se pone al día después.
      try { const { askDaemon } = await import(new URL('../lib/rag/client.mjs', import.meta.url)); await askDaemon('upsert', { id: indexado }, { timeoutMs: 30000 }); } catch { /* sin daemon */ }
    }
    return { texto: r.texto + '\n' };
  }
  return { error: USO };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = await main(process.argv.slice(2)).catch((e) => ({ error: `brain-cli: ${e?.message || e}` }));
  if (r.error) { process.stderr.write(r.error + '\n'); process.exit(1); }
  process.stdout.write(r.texto);
  process.exit(0);
}
