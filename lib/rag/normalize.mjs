/**
 * normalize.mjs — Normalización de texto para matching robusto.
 * Pliega acentos y ñ (NFD + quita diacríticos) y pasa a minúsculas, para que
 * "Auditoría" case con "auditoria" y "diseño" con "diseno". Compartido por el
 * léxico y el embedder.
 */
export function foldAccents(s) {
  // Descompone en NFD y quita las marcas diacríticas combinantes (U+0300–U+036F).
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '');
}

export function normalizeText(s) {
  return foldAccents(String(s || '').toLowerCase());
}

export function normalizeTerms(query) {
  return normalizeText(query).split(/\s+/).filter(t => t.length > 1);
}

/**
 * Palabras vacías (ya plegadas: sin tildes, minúsculas). Son las que arruinaban el
 * scoring léxico: "de"/"en"/"la" aparecen en todos los fragmentos, así que puntuaban
 * por acumulación y hundían a los términos que de verdad discriminan.
 */
export const STOPWORDS = new Set([
  'a', 'al', 'algo', 'ante', 'antes', 'aqui', 'asi', 'aun', 'aunque', 'bien', 'cada', 'como',
  'con', 'contra', 'cual', 'cuales', 'cuando', 'cuanto', 'de', 'del', 'desde', 'donde', 'dos',
  'el', 'ella', 'ellas', 'ello', 'ellos', 'en', 'entre', 'era', 'eran', 'eres', 'es', 'esa',
  'esas', 'ese', 'eso', 'esos', 'esta', 'estan', 'estar', 'este', 'esto', 'estos', 'ha', 'han',
  'hasta', 'hay', 'la', 'las', 'le', 'les', 'lo', 'los', 'mas', 'me', 'mi', 'mis', 'mucho',
  'muy', 'ni', 'no', 'nos', 'o', 'os', 'otra', 'otro', 'otros', 'para', 'pero', 'poco', 'por',
  'porque', 'que', 'quien', 'se', 'sea', 'segun', 'ser', 'si', 'sin', 'sobre', 'solo', 'son',
  'su', 'sus', 'tambien', 'tan', 'te', 'tiene', 'todo', 'todos', 'tu', 'un', 'una', 'uno',
  'unos', 'y', 'ya', 'yo',
  // muletillas de consulta en lenguaje natural: no discriminan nada
  'dame', 'dime', 'quiero', 'necesito', 'puedes', 'hazme', 'haz', 'como',
  // inglés frecuente en queries técnicas
  'the', 'of', 'and', 'or', 'for', 'to', 'in', 'on', 'is', 'are', 'with', 'how', 'what',
]);

/** Trocea un texto en tokens de palabra (tras plegar acentos solo quedan [a-z0-9]). */
export function tokenize(s) {
  return tokenizeNormalized(normalizeText(s));
}

/** Igual que tokenize, para un texto que YA pasó por normalizeText (no lo pliega otra vez). */
export function tokenizeNormalized(norm) {
  return String(norm || '').match(/[a-z0-9]+/g) || [];
}

const MAX_TERM_LEN = 64;   // un token absurdamente largo solo puede romper la regex
const MAX_TERMS = 24;      // cota del coste: nº de términos x corpus

/**
 * Términos de CONTENIDO de una consulta: tokens sin palabras vacías, deduplicados
 * y acotados. Devuelve [] si la consulta es SOLO palabras vacías: fundamentar una
 * respuesta en fragmentos arbitrarios es peor que no fundamentarla.
 */
export function contentTerms(query) {
  const all = tokenize(query).map(t => t.slice(0, MAX_TERM_LEN));
  // Las cifras sueltas se conservan siempre: son justo lo que distingue "GPT 5" de
  // "GPT 4" o "python 3" de "python 2". Descartarlas volvía esas consultas idénticas.
  const content = all.filter(t => !STOPWORDS.has(t) && (t.length > 1 || /^[0-9]$/.test(t)));
  // Si no queda nada, admite también las letras sueltas ("R", "C").
  const base = content.length ? content : all.filter(t => !STOPWORDS.has(t));
  return [...new Set(base)].slice(0, MAX_TERMS);
}

/**
 * Formas singulares candidatas de una palabra. NO se puede usar una sola regla:
 * en español el plural es "+s" tras vocal (base→bases, cliente→clientes) y "+es"
 * tras consonante (papel→papeles, imagen→imágenes), y sin saber la palabra no se
 * sabe cuál se aplicó. Así que se generan AMBAS candidatas y basta con que dos
 * palabras compartan una para considerarlas la misma.
 *
 * Cortar siempre "-es" rompía 569 pares del corpus (38.716 ocurrencias): "bases"
 * daba "bas" mientras "base" seguía siendo "base", y dejaban de casar.
 */
export function pluralVariants(w) {
  const v = new Set([w]);
  if (w.length > 2 && w.endsWith('s')) {
    v.add(w.slice(0, -1));                                        // bases→base, kpis→kpi
    if (w.length > 3 && w.endsWith('es')) v.add(w.slice(0, -2));  // imagenes→imagen, papeles→papel
  }
  return v;
}

/**
 * ¿Casa un token con un término de consulta? Exacto, o comparten alguna forma
 * singular candidata.
 *
 * La regla original (prefijo con 4+ caracteres) fallaba por los dos lados: no unía
 * las siglas de 3 letras con su plural —"kpi"/"kpis", "api"/"apis", "log"/"logs"—
 * y en cambio sí unía "java" con "javascript" o "auto" con "automatizaciones".
 */
export function termMatches(token, term) {
  if (token === term) return true;
  const a = pluralVariants(token);
  for (const f of pluralVariants(term)) if (a.has(f)) return true;
  return false;
}

/**
 * Igual que termMatches pero sin alocaciones: pluralVariants aloca 2 Sets por
 * llamada y termMatches se ejecuta O(tokens_del_fragmento × términos_de_query)
 * en el scoring BM25 (~25 ms/query medidos). Aquí: 2 comparaciones de strings.
 * Variante singular = misma regla que pluralVariants: "-es" (len>3) o "-s" (len>2).
 */
function singularsOf(w, out) {
  out.length = 0;
  if (w.length > 2 && w.endsWith('s')) {
    out.push(w.slice(0, -1));                                        // types→type
    if (w.length > 3 && w.endsWith('es')) out.push(w.slice(0, -2));  // types→typ, imagenes→imagen
  }
  return out;
}

// Buffers reutilizados: cero alocaciones por llamada en el hot loop BM25.
const _a = [], _b = [];

export function termMatchesFast(token, term) {
  if (token === term) return true;
  const A = singularsOf(token, _a), B = singularsOf(term, _b);
  for (let i = 0; i < A.length; i++) {
    if (A[i] === term) return true;
    for (let j = 0; j < B.length; j++) if (A[i] === B[j]) return true;
  }
  return B.includes(token);
}

/**
 * Regex para barrer texto sin tokenizar (preselección barata sobre el corpus).
 * Cubre todas las variantes del término, cada una con marca de plural opcional,
 * de modo que es un SUPERCONJUNTO de termMatches: puede colar algún KI de más en
 * la preselección (el scoring lo descarta después), pero nunca deja fuera uno que
 * el scoring sí aceptaría, que es el error que de verdad hace daño.
 */
export function termRegex(term) {
  const alts = [...pluralVariants(term)]
    .sort((a, b) => b.length - a.length)
    .map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  return new RegExp('(^|[^a-z0-9])(' + alts + ')(es|s)?([^a-z0-9]|$)');
}
