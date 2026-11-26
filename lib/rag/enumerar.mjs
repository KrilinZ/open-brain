/**
 * enumerar.mjs — TODAS las fichas que mencionan un término, agrupadas por hub.
 *
 * Por qué existe: search_brain devuelve los 6 mejores fragmentos, y las preguntas de lista
 * («¿qué proyectos usan X?», «¿dónde tenemos Y?») necesitan el conjunto entero. Medido el
 * 26-nov-2026 con 18 preguntas de enumeración: lo servido por search_brain cubría el 44 % de
 * las fichas relevantes. Aquí no hay ranking que recorte: se recorre el almacén.
 * Un diccionario de entidades curado (la idea de agosto) se quedaba viejo: no conocía la mitad
 * de los nombres que más se usan. Por eso el término es libre.
 *
 * Funciones puras: quien llama pone la lista de fichas y su texto normalizado.
 * OJO: mención no es uso. La salida dice DÓNDE aparece (título, resumen o cuerpo) y cuántas
 * veces, para que quien lee decida; no afirma que el proyecto «use» el término.
 */
import { normalizeText } from './normalize.mjs';
import { RE_NAVEGACION } from './hybrid.mjs';

export const MAX_TERMINOS = 6;
const MAX_VECES = 50;
const RE_HUB = /^\s*\[([^\]\n]{1,40})\]\s*/;

/** Regex de un término sobre texto NORMALIZADO: palabra entera, separadores flexibles y plural opcional. */
export function regexDeTermino(termino) {
  const norm = normalizeText(String(termino ?? '')).replace(/\s+/g, ' ').trim().slice(0, 80);
  if (norm.replace(/[^a-z0-9]/g, '').length < 2) return null;
  const cuerpo = norm.split(/[\s\-_]+/).filter(Boolean).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\-_]*');
  return new RegExp(`(?<![a-z0-9])${cuerpo}(?:e?s)?(?![a-z0-9])`, 'g');
}

function veces(re, texto) {
  re.lastIndex = 0;
  let n = 0;
  while (n < MAX_VECES && re.exec(texto)) n += 1;
  return n;
}

/**
 * @param terminos  uno o varios términos (basta con que aparezca uno)
 * @param fichas    [{ id, titulo, resumen }]
 * @param textoDe   (id) => texto normalizado del cuerpo
 * @returns { terminos, total, hubs: [{ hub, n, fichas: [{ id, titulo, donde, veces }] }] }
 */
export function enumerar({ terminos, fichas, textoDe, hub = null, incluirNavegacion = false } = {}) {
  const lista = (Array.isArray(terminos) ? terminos : [terminos]).filter((t) => typeof t === 'string' && t.trim()).slice(0, MAX_TERMINOS);
  const res = lista.map(regexDeTermino).filter(Boolean);
  const filtro = typeof hub === 'string' && hub.trim() ? hub.trim().toLowerCase() : null;
  const porHub = new Map();
  let total = 0;
  if (res.length) {
    for (const f of fichas || []) {
      if (!incluirNavegacion && (RE_NAVEGACION.test(f.id) || f.id.startsWith('bitacora-'))) continue;
      const titulo = String(f.titulo || '');
      const m = RE_HUB.exec(titulo);
      const suHub = m ? m[1].trim().toLowerCase() : '(sin hub)';
      if (filtro && suHub !== filtro) continue;
      const enTitulo = res.reduce((a, re) => a + veces(re, normalizeText(titulo) + ' ' + normalizeText(f.id.replace(/-/g, ' '))), 0);
      const enResumen = enTitulo ? 0 : res.reduce((a, re) => a + veces(re, normalizeText(f.resumen || '')), 0);
      let enCuerpo = 0;
      try { const cuerpo = textoDe(f.id) || ''; enCuerpo = res.reduce((a, re) => a + veces(re, cuerpo), 0); } catch { /* ficha ilegible: se cuenta por título y resumen */ }
      if (!enTitulo && !enResumen && !enCuerpo) continue;
      total += 1;
      const donde = enTitulo ? 'título' : enResumen ? 'resumen' : 'cuerpo';
      const grupo = porHub.get(suHub) || [];
      grupo.push({ id: f.id, titulo: titulo.replace(RE_HUB, '').replace(/\s+/g, ' ').trim(), donde, veces: enCuerpo, peso: (enTitulo ? 1000 : enResumen ? 500 : 0) + enCuerpo });
      porHub.set(suHub, grupo);
    }
  }
  const hubs = [...porHub.entries()].map(([nombre, fs]) => ({ hub: nombre, n: fs.length, fichas: fs.sort((a, b) => b.peso - a.peso || (a.id < b.id ? -1 : 1)).map(({ peso, ...resto }) => { void peso; return resto; }) }))
    .sort((a, b) => b.n - a.n || (a.hub < b.hub ? -1 : 1));
  return { terminos: lista, total, hubs };
}

/** Texto compacto para el modelo: totales por hub y las fichas más cargadas de cada uno. */
export function formatearEnumeracion(r, { limitePorHub = 8, maxCaracteres = 5000 } = {}) {
  const nombre = r.terminos.map((t) => `«${t}»`).join(' o ');
  if (!r.terminos.length) return 'enumerar_fichas: indica al menos un término de 2 letras o más en «terminos».';
  if (!r.total) return `Ninguna ficha del Brain menciona ${nombre}. Prueba con otra forma de escribirlo o con search_brain.`;
  const cabecera = `# ${nombre}: ${r.total} ficha(s) en ${r.hubs.length} hub(s)\n\nPor hub: ${r.hubs.map((h) => `${h.hub} ${h.n}`).join(' · ')}\nMención no es uso: «cuerpo ×N» es cuántas veces aparece en el texto. Lee con get_ki las que importen.\n`;
  const out = [cabecera];
  let largo = cabecera.length;
  let omitidos = 0;
  for (const h of r.hubs) {
    const lineas = [`\n## [${h.hub}] — ${h.n}`];
    for (const f of h.fichas.slice(0, limitePorHub)) lineas.push(`- [[${f.id}]] ${f.titulo.slice(0, 90)} · ${f.donde}${f.veces ? ` ×${f.veces}` : ''}`);
    if (h.n > limitePorHub) lineas.push(`- … y ${h.n - limitePorHub} más (repite con hub="${h.hub}" para verlas)`);
    const bloque = lineas.join('\n');
    if (largo + bloque.length > maxCaracteres) { omitidos += 1; continue; }
    out.push(bloque); largo += bloque.length;
  }
  if (omitidos) out.push(`\n(${omitidos} hub(s) más no caben: están en el recuento de arriba; repite con hub="…")`);
  return out.join('\n') + '\n';
}

/** Definición MCP. */
export const HERRAMIENTA_ENUMERAR = {
  name: 'enumerar_fichas',
  description: 'ENUMERA todas las fichas del Brain que mencionan un término (tecnología, servicio, cliente, persona, herramienta…), agrupadas por hub y con recuentos. Úsala para preguntas de LISTA: «¿qué proyectos usan X?», «¿dónde tenemos Y?», «¿qué fichas hablan de Z?». search_brain solo devuelve los 6 mejores fragmentos; esta recorre el almacén entero. Pasa sinónimos o variantes en «terminos» (basta con que aparezca uno).',
  inputSchema: {
    type: 'object',
    properties: {
      terminos: { type: 'array', items: { type: 'string' }, description: 'De 1 a 6 palabras o frases cortas, tal como aparecerían escritas (p. ej. ["Brevo"], ["reCAPTCHA", "honeypot"]).' },
      hub: { type: 'string', description: 'Opcional: limita a un hub y lista más fichas de él.' },
      limite: { type: 'number', description: 'Fichas mostradas por hub (por defecto 10; con hub, 40).' },
      format: { type: 'string', enum: ['markdown', 'json'], description: "Si 'json', devuelve JSON estructurado. Por defecto markdown." },
    },
    required: ['terminos'],
  },
};
