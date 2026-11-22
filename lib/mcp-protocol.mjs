/**
 * Piezas puras del servidor MCP del Brain (sin E/S, para poder probarlas).
 *
 * 1) negotiateProtocol — negociación de versión del handshake `initialize`.
 *    Antes el servidor respondía siempre '2024-11-05', pidiera lo que pidiera el cliente
 *    (22-nov-2026). La especificación dice: si el servidor soporta la versión pedida,
 *    responde ESA; si no, la más reciente que soporte.
 *    Este servidor solo usa `tools` sobre stdio, sin sesiones ni batching, así que es
 *    compatible con las revisiones con handshake listadas abajo. La 2026-07-28 (núcleo sin
 *    handshake) NO se anuncia: no se ha validado contra su especificación. Aun así,
 *    `tools/list` y `tools/call` ya responden sin `initialize` previo.
 *
 * 2) selectPatterns — qué patrones devuelve `get_patterns`.
 *    Antes eran los 50 ÚLTIMOS del array: las reglas obligatorias, guardadas al principio,
 *    no las veía ningún LLM. Ahora las reglas fijadas van SIEMPRE, y detrás los más recientes.
 */

export const SUPPORTED_PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
export const LATEST_PROTOCOL = SUPPORTED_PROTOCOLS[SUPPORTED_PROTOCOLS.length - 1];

/** Versión con la que responde `initialize` a un cliente que pide `requested`. */
export function negotiateProtocol(requested) {
  return typeof requested === 'string' && SUPPORTED_PROTOCOLS.includes(requested) ? requested : LATEST_PROTOCOL;
}

const text = (pt) => (typeof pt === 'string' ? pt : JSON.stringify(pt));

/**
 * Regla fijada: el patrón empieza por dos o más palabras en MAYÚSCULAS
 * («REGLA OBLIGATORIA …», «MODERN WEB GUIDANCE …», «PROGRAMAR EFICIENTE …»).
 * Una sola sigla («AIDA Framework», «GA4 Setup», «HTTPS & Security») no cuenta.
 */
export function isPinnedPattern(pt) {
  return /^(?:[A-ZÁÉÍÓÚÑ]{3,}\s+)+[A-ZÁÉÍÓÚÑ]{3,}(?![a-záéíóúñ])/.test(text(pt));
}

/**
 * Devuelve { pinned, recent, total }: todas las reglas fijadas (en su orden) y, aparte,
 * los `limit` patrones más recientes que no estén fijados.
 */
export function selectPatterns(patterns, limit = 50) {
  const all = Array.isArray(patterns) ? patterns : [];
  const pinned = all.filter(isPinnedPattern).map(text);
  const rest = all.filter((pt) => !isPinnedPattern(pt)).map(text);
  const n = Math.max(0, Number.isFinite(limit) ? Math.floor(limit) : 50);
  return { pinned, recent: n === 0 ? [] : rest.slice(-n), total: all.length };
}
