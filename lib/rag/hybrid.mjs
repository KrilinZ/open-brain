/**
 * hybrid.mjs — Buscador híbrido compartido: léxico (BM25) + vectorial, fusionados con RRF.
 *
 * Por qué existe: esta búsqueda vivía incrustada en el manejador 'search_brain' del servidor
 * MCP (scripts/mcp-ki-server.mjs) y repetida en orchestrator.mjs. La necesitan además el hook
 * de cada mensaje (titulares), el daemon residente y el evaluador (npm run eval:rag). Con una
 * copia en cada sitio, lo que mide el evaluador deja de ser lo que sirve el servidor en cuanto
 * alguien retoca una sola de ellas. Aquí hay UNA implementación.
 *
 * Contrato: searchHybrid() devuelve los mismos fragmentos, en el mismo orden y con el mismo
 * score que search_brain. Lo fija test/rag-hybrid.test.mjs, que lo compara con una copia
 * literal del servidor, y se comprobó contra el servidor real y el almacén real el 22-nov-2026
 * (136 comparaciones, 812 fragmentos: id, orden, título, score y texto idénticos, con el índice
 * vectorial y sin él). Un cambio de comportamiento (k0, topes, firma de deduplicado) se hace
 * AQUÍ y se juzga con el evaluador; no se arregla en un llamador.
 *
 * Lo que NO hace, a propósito:
 *  - No redacta credenciales: devuelve el texto de los fragmentos tal cual está en el almacén.
 *    Cada salida decide su máscara (el servidor aplica redactCredentials a los extractos; el
 *    evaluador necesita el texto real). Quien PRESENTE el texto tiene que taparlo.
 *  - No pone tiempo límite a la parte vectorial. vector-index.mjs espera al daemon (hasta 8 s),
 *    intenta arrancarlo si no responde y, si no lo consigue, calcula el embedding en el propio
 *    proceso (cargar el modelo son segundos). Quien tenga un presupuesto estricto, como el
 *    hook de cada mensaje, tiene que acotarlo por fuera.
 */

// Posición de cada motor en rrf([lex, vec]). Es la convención del servidor y lo único que
// permite saber de qué lista sale cada posición sin cambiar la firma de rrf().
const LISTA_LEX = 0;
const LISTA_VEC = 1;

// k0 canónico de la literatura (ADR 0001). El modo solo-léxico puntúa con él para que un
// fragmento tenga el mismo score que tendría fusionado con una lista vectorial vacía.
const K0 = 60;

export const MOTOR_HIBRIDO = 'híbrido (semántico + léxico)';
export const MOTOR_LEXICO = 'léxico';

export const MOTIVO_ACUERDO = 'acuerdo';      // el KI sale por las dos vías
export const MOTIVO_SEMANTICO = 'semántico';  // solo por la vectorial, con coseno ≥ umbral

/**
 * Reciprocal Rank Fusion sobre listas ya ordenadas. Misma semántica que la del servidor:
 * dos elementos son el mismo fragmento si comparten FIRMA (kiId + '|' + primeros 80 caracteres
 * del texto) y cada aparición suma 1/(k0 + rank + 1). Se conservan el título y el texto de la
 * primera aparición (la léxica, si está en las dos) y se rellena el título si esa no lo traía.
 *
 * Además anota de dónde salió cada fragmento, sin alterar ni el score ni el orden:
 *   lexRank / vecRank   posición 0-based en lists[0] (léxica) / lists[1] (vectorial), o null
 *   vecScore            coseno con el que salió de la vectorial, o null
 * Por convenio lists = [lex, vec]. Más listas suman al score pero no tienen campo propio.
 *
 * El orden es estable: a igual score va delante el que se insertó antes (primero los de la
 * léxica en su orden, después los que solo trae la vectorial). Array.prototype.sort es estable
 * desde ES2019. El desempate no se toca: decide qué fragmento sobrevive al tope por KI.
 *
 * @param {Array<Array<{kiId:string, title?:string, text?:string, score?:number}>>} lists
 * @param {number} [k0=60]
 * @returns {Array<{kiId:string, title:(string|undefined), text:(string|undefined), rrf:number,
 *   lexRank:(number|null), vecRank:(number|null), vecScore:(number|null)}>}
 */
export function rrf(lists, k0 = K0) {
  const porFirma = new Map();
  lists.forEach((lista, nLista) => {
    (lista || []).forEach((it, rank) => {
      const firma = it.kiId + '|' + String(it.text || '').slice(0, 80);
      let cur = porFirma.get(firma);
      if (!cur) {
        cur = { kiId: it.kiId, title: it.title, text: it.text, rrf: 0, lexRank: null, vecRank: null, vecScore: null };
        porFirma.set(firma, cur);
      }
      cur.rrf += 1 / (k0 + rank + 1);
      if (!cur.title && it.title) cur.title = it.title;
      // Si una lista repite firma (dos trozos del mismo KI que empiezan igual) las dos
      // apariciones suman, como en el servidor, pero la posición que se guarda es la mejor.
      if (nLista === LISTA_LEX && cur.lexRank === null) cur.lexRank = rank;
      if (nLista === LISTA_VEC && cur.vecRank === null) {
        cur.vecRank = rank;
        cur.vecScore = typeof it.score === 'number' ? it.score : null;
      }
    });
  });
  return [...porFirma.values()].sort((a, b) => b.rrf - a.rrf);
}

// Módulos reales, cargados solo si hacen falta: con las tres dependencias inyectadas (tests,
// evaluador con un almacén de juguete) ni siquiera se importan, así que no se abre el almacén
// ni se registra el volcado al salir de vector-store.
const REALES = {
  retriever: () => import('./retriever.mjs'),
  vectorIndex: () => import('./vector-index.mjs'),
  kiStore: () => import('../ki-store.mjs'),
};

async function resolverDeps(deps) {
  const d = deps || {};
  const [retriever, vectorIndex, kiStore] = await Promise.all([
    d.retriever ?? REALES.retriever(),
    d.vectorIndex ?? REALES.vectorIndex(),
    d.kiStore ?? REALES.kiStore(),
  ]);
  return { retriever, vectorIndex, kiStore };
}

// status() lee el manifest del índice del disco. Si falla, se busca solo por léxico en vez de
// romper al llamador: el hook corre en cada mensaje y no puede caerse por el índice.
function indiceListo(vectorIndex) {
  try { return !!vectorIndex.status().ready; } catch { return false; }
}

// Diversidad: como mucho perKI fragmentos por KI, y se corta al llegar a limit. Los números se
// sanean como en el servidor (Math.max(1, Number(x) || defecto)); Infinity vale por «sin tope».
function toparPorKI(fused, perKI, limit) {
  const tope = Math.max(1, Number(perKI) || 2);
  const lim = Math.max(1, Number(limit) || 6);
  const cuenta = new Map();
  const top = [];
  for (const c of fused) {
    const n = cuenta.get(c.kiId) || 0;
    if (n >= tope) continue;
    cuenta.set(c.kiId, n + 1);
    top.push(c);
    if (top.length >= lim) break;
  }
  return top;
}

/**
 * Búsqueda híbrida sobre el Brain. Hace exactamente lo que search_brain:
 *   1. léxico: retriever.retrieve(query, { topChunks: lexTop, maxPerKI: lexPerKI })
 *   2. si el índice vectorial está listo: vectorIndex.search({ query, k: vecK }) (si lanza,
 *      lista vacía), títulos desde kiStore.listKIs() y fusión rrf([lex, vec])
 *      si no: solo léxico, con rrf = 1/(60 + i + 1)
 *   3. como mucho perKI fragmentos por KI, cortando en limit
 *
 * `engine` dice si el índice vectorial estaba listo, no si aportó algo: si la búsqueda
 * vectorial falla, el motor sigue siendo el híbrido y los fragmentos son los léxicos (vecRank
 * null en todos). Una consulta vacía devuelve cero fragmentos sin buscar.
 *
 * titularesDe() solo ve los fragmentos que recibe, y el tope por KI puede dejar fuera justo el
 * que demuestra que un KI salió también por la otra vía. Para filtrar con toda la información
 * se le pasa la fusión entera (limit y perKI ≥ lexTop + vecK; con los valores por defecto, 16).
 * Cuál de las dos entradas da mejores titulares lo decide el evaluador, no este módulo.
 *
 * @param {string} query
 * @param {object} [opts]
 * @param {number} [opts.limit=6]     máximo de fragmentos devueltos
 * @param {number} [opts.perKI=2]     máximo de fragmentos de un mismo KI
 * @param {number} [opts.lexTop=8]    fragmentos que se piden al léxico
 * @param {number} [opts.lexPerKI=3]  tope por KI dentro de la lista léxica
 * @param {number} [opts.vecK=8]      vecinos que se piden al vectorial
 * @param {{retriever?:object, vectorIndex?:object, kiStore?:object}} [opts.deps]
 *   sustitutos para tests; lo que falte se importa de ./retriever.mjs, ./vector-index.mjs y
 *   ../ki-store.mjs
 * @returns {Promise<{engine:string, fragments:Array<{kiId:string, title:string, text:string,
 *   rrf:number, lexRank:(number|null), vecRank:(number|null), vecScore:(number|null)}>}>}
 */
/**
 * Fichas de NAVEGACIÓN: índices de hub, otros índices y volcados de sesiones. Enlazan o resumen
 * muchas fichas, así que casan con casi cualquier consulta —por palabras y por significado— sin
 * ser la respuesta. Medido el 26-nov-2026 con 72 preguntas: a peso entero ocupaban el primer
 * puesto en 4 de las 5 preguntas que empeoraban; a medio peso el acierto en el primer puesto
 * pasa de 69,4 % a 77,8 % sin perder acierto entre las 6 servidas (97,2 %).
 */
export const RE_NAVEGACION = /^indice-hub-|(?:^|-)[ií]ndice(?:-|$)|^sesiones-/;
export const PESO_NAVEGACION = 0.5;
// Si la consulta pide un índice o un hub, la ficha de navegación ES la respuesta: no se rebaja.
const RE_PIDE_INDICE = /(?:^|[^\p{L}])(?:[ií]ndices?|hubs?)(?:[^\p{L}]|$)/iu;

/** Rebaja el peso de las fichas de navegación y reordena (orden estable). */
export function ponderarNavegacion(fused, query, peso = PESO_NAVEGACION) {
  const p = Number(peso);
  if (!Array.isArray(fused) || !Number.isFinite(p) || p >= 1 || p < 0 || RE_PIDE_INDICE.test(String(query ?? ''))) return fused;
  return fused.map((c) => (RE_NAVEGACION.test(String(c.kiId)) ? { ...c, rrf: c.rrf * p } : c)).sort((a, b) => b.rrf - a.rrf);
}

export async function searchHybrid(query, { limit = 6, perKI = 2, lexTop = 8, lexPerKI = 3, vecK = 8, pesoNavegacion = PESO_NAVEGACION, deps } = {}) {
  const { retriever, vectorIndex, kiStore } = await resolverDeps(deps);
  const vacia = query === undefined || query === null || !String(query).trim();

  const lex = vacia ? [] : retriever.retrieve(query, { topChunks: lexTop, maxPerKI: lexPerKI });
  const vecListo = indiceListo(vectorIndex);
  const engine = vecListo ? MOTOR_HIBRIDO : MOTOR_LEXICO;
  if (vacia) return { engine, fragments: [] };

  let fused;
  if (vecListo) {
    let vec = [];
    try { vec = await vectorIndex.search({ query, k: vecK }); } catch { /* sin vectorial: quedan los léxicos */ }
    if (!Array.isArray(vec)) vec = [];
    // La vectorial devuelve { kiId, text, score } sin título: se le pone el del almacén.
    const titulos = new Map(kiStore.listKIs().map(k => [k.id, k.title]));
    fused = rrf([lex, vec.map(v => ({ ...v, title: titulos.get(v.kiId) || v.kiId }))]);
  } else {
    // Sin fusión no hay deduplicado por firma (el servidor tampoco lo hace en esta rama).
    fused = lex.map((c, i) => ({
      kiId: c.kiId, title: c.title, text: c.text,
      rrf: 1 / (K0 + i + 1), lexRank: i, vecRank: null, vecScore: null,
    }));
  }

  fused = ponderarNavegacion(fused, query, pesoNavegacion);

  const fragments = toparPorKI(fused, perKI, limit).map(c => ({
    kiId: c.kiId,
    title: c.title || '',
    text: String(c.text || ''),
    rrf: c.rrf,
    lexRank: c.lexRank,
    vecRank: c.vecRank,
    vecScore: c.vecScore,
  }));
  return { engine, fragments };
}

/**
 * Ids de KI únicos, en orden de primera aparición. Es el ranking a nivel de KI que compara el
 * evaluador (recall@k, MRR) y el que usa el hook para no repetir un KI.
 * @param {Array<{kiId:string}>} fragments
 * @returns {string[]}
 */
export function rankKIs(fragments) {
  return [...new Set((fragments || []).map(f => f.kiId))];
}

/**
 * Titulares para inyectar en contexto: uno por KI, en orden de aparición, solo los que pasan
 * el filtro de relevancia. Un KI pasa si
 *   - aparece en las DOS listas (algún fragmento suyo con lexRank y alguno con vecRank; no
 *     hace falta que sea el mismo fragmento) → motivo 'acuerdo', o
 *   - su mejor vecScore es ≥ minVecScore → motivo 'semántico'.
 * Con exigirAcuerdo solo vale lo primero. Un KI que solo sale por el léxico no pasa nunca: una
 * palabra suelta que casa no demuestra que el KI venga a cuento, y el score BM25 no es
 * comparable entre consultas. Por eso con el motor solo-léxico no hay titulares.
 *
 * minVecScore NO tiene valor por defecto, a propósito: sin él solo pasa el acuerdo. El umbral
 * SE CALIBRA APARTE, con el juego de preguntas del evaluador (npm run eval:rag) sobre el
 * almacén real, y lo trae quien llama. No se puede poner a ojo: el coseno de
 * multilingual-e5-small se mueve en una franja alta y estrecha, y lo relevante y lo que no lo
 * es se solapan. Medido el 22-nov-2026 sobre el almacén real (1.871 KIs), coseno del primer
 * vecino: 0,88–0,96 si la consulta es el título de un KI, 0,85–0,92 en diez preguntas reales
 * y 0,80–0,89 en ocho consultas ajenas al Brain o sin sentido. Hay que recalibrarlo si cambia
 * el modelo de embeddings, el troceo o el texto que se embebe.
 *
 * Solo ve los fragmentos que recibe: con la salida ya recortada de searchHybrid, un KI cuyo
 * fragmento vectorial cayó por el tope cuenta como solo-léxico (ver la nota en searchHybrid).
 *
 * @param {Array<{kiId:string, title?:string, lexRank?:(number|null), vecRank?:(number|null),
 *   vecScore?:(number|null)}>} fragments  salida de searchHybrid() o de rrf()
 * @param {object} [opts]
 * @param {number} [opts.max=5]                máximo de titulares
 * @param {number} [opts.minVecScore]          umbral de coseno calibrado (sin él, solo acuerdo)
 * @param {boolean} [opts.exigirAcuerdo=false] ignora minVecScore: solo pasa el acuerdo
 * @returns {Array<{kiId:string, title:string, motivo:string}>}
 */
export function titularesDe(fragments, { max = 5, minVecScore, exigirAcuerdo = false, minAcuerdo } = {}) {
  const tope = Number.isNaN(Number(max)) ? 5 : Math.max(0, Number(max));
  // Suelo de coseno también para el acuerdo (calibrado el 26-nov-2026 con 72 preguntas y 24
  // mensajes negativos): el acuerdo a secas colaba titulares en 9 de 24 negativos —basta una
  // palabra común—; con 0,88 no cuela ninguno y 52 de 72 preguntas reciben una ficha relevante.
  const suelo = typeof minAcuerdo === 'number' && Number.isFinite(minAcuerdo) ? minAcuerdo : null;
  // Un umbral que no es un número (NaN) no abre la vía semántica: toda comparación da false.
  const sinUmbral = exigirAcuerdo || minVecScore === undefined || minVecScore === null || minVecScore === '';
  const umbral = sinUmbral ? null : Number(minVecScore);

  // Un KI puede traer varios fragmentos: se juntan sus señales antes de decidir.
  const porKI = new Map();
  for (const f of fragments || []) {
    let k = porKI.get(f.kiId);
    if (!k) {
      k = { kiId: f.kiId, title: '', enLex: false, enVec: false, vecScore: null };
      porKI.set(f.kiId, k);
    }
    if (!k.title && f.title) k.title = f.title;
    if (f.lexRank !== null && f.lexRank !== undefined) k.enLex = true;
    if (f.vecRank !== null && f.vecRank !== undefined) k.enVec = true;
    if (typeof f.vecScore === 'number' && (k.vecScore === null || f.vecScore > k.vecScore)) k.vecScore = f.vecScore;
  }

  const titulares = [];
  for (const k of porKI.values()) {
    if (titulares.length >= tope) break;
    let motivo = null;
    if (k.enLex && k.enVec && (suelo === null || (k.vecScore !== null && k.vecScore >= suelo))) motivo = MOTIVO_ACUERDO;
    else if (umbral !== null && k.vecScore !== null && k.vecScore >= umbral) motivo = MOTIVO_SEMANTICO;
    if (motivo) titulares.push({ kiId: k.kiId, title: k.title || k.kiId, motivo });
  }
  return titulares;
}
