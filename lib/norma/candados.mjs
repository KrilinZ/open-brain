/**
 * Decisiones de «la norma» en los hooks de Claude Code: funciones PURAS (sin disco ni reloj
 * propio) para poder probarlas una a una. scripts/norma/hook.mjs pone la entrada y la salida.
 *
 * La norma (Nacho, 22-nov-2026): «que Claude lea siempre el Brain y escriba siempre en él».
 *   - Candado de lectura: no se modifica un fichero sin haber consultado antes el Brain.
 *   - Candado de escritura: no se da el turno por terminado con cambios sin registrar.
 * Dos reglas de diseño que no hay que deshacer:
 *   1. Nunca un bloqueo sin salida: tras N denegaciones o bloqueos se deja pasar avisando, y si
 *      algo falla el hook calla (fallo en abierto).
 *   2. Los candados solo bloquean donde hay una persona delante: las sesiones programadas se
 *      quedan en aviso, porque nadie podría desatascarlas.
 */
import { hayCambiosSinRegistrar } from './estado.mjs';

const numero = (valor, porDefecto) => (Number.isFinite(valor) ? valor : porDefecto);

/** Avisos que llegan por el mismo canal que un mensaje pero no los escribe una persona. */
export function esAvisoDelSistema(prompt) {
  return /<task-notification>|\[system notification - not user input\]|<local-command-stdout>/i.test(String(prompt || ''));
}

/** Las tareas programadas de la app llegan envueltas en <scheduled-task name="…">. */
export function esTareaProgramada(prompt) {
  return /<scheduled-task\b/i.test(String(prompt || ''));
}

/**
 * Consulta para buscar titulares a partir de un mensaje: sin bloques de código ni etiquetas,
 * en una línea y recortada. Devuelve '' si el mensaje no da para buscar («sí, hazlo»).
 */
export function consultaDe(prompt, { maxCaracteres = 400, minPalabras = 3 } = {}) {
  const texto = String(prompt || '').slice(0, 20000)
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/<[a-z][a-z0-9_-]{0,40}[^>]{0,200}>/gi, ' ').replace(/<\/[a-z][a-z0-9_-]{0,40}>/gi, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, maxCaracteres);
  const palabras = texto.match(/[\p{L}\p{N}]{4,}/gu) || [];
  return new Set(palabras.map((p) => p.toLowerCase())).size >= minPalabras ? texto : '';
}

/**
 * ¿Sigue valiendo la consulta al Brain que hizo la sesión? Una lectura caduca a las
 * `lectura.caducaHoras` horas (0 = no caduca): «leer siempre» no es haber leído el lunes en una
 * conversación que sigue abierta el jueves. Un estado antiguo sin fecha de lectura se da por bueno.
 */
export function lecturaVigente(estado, config, ahora = new Date()) {
  if ((estado?.lecturas || 0) < 1) return false;
  const horas = numero(config?.lectura?.caducaHoras, 0);
  if (horas <= 0) return true;
  const ultima = Date.parse(estado?.ultimaLectura || '');
  if (!Number.isFinite(ultima)) return true;
  return new Date(ahora).getTime() - ultima <= horas * 3600000;
}

/**
 * Al cerrarse la sesión, ¿queda trabajo sin registrar que merezca una entrada automática? Un
 * retoque hecho dentro de la gracia tras el último registro ya está cubierto por ese registro.
 */
export function quedaSinRegistrarAlCerrar(estado, config) {
  if (!estado || (estado.edicionesSinRegistrar || 0) < 1) return false;
  const gracia = numero(config?.escritura?.graciaMin, 20);
  const registro = Date.parse(estado.ultimoRegistro || '');
  const edicion = Date.parse(estado.ultimaEdicion || '');
  if (gracia > 0 && Number.isFinite(registro) && Number.isFinite(edicion) && edicion - registro <= gracia * 60000) return false;
  return true;
}

/**
 * ¿Qué hacer ante una llamada que va a MODIFICAR ficheros?
 * → { accion: 'permitir' | 'avisar' | 'denegar' | 'paso_por_tope' }
 */
export function decidirAntes({ estado, modo, config, programada = false, ahora = new Date() } = {}) {
  if (modo === 'off') return { accion: 'permitir' };
  if (lecturaVigente(estado, config, ahora)) return { accion: 'permitir' };
  if (modo !== 'candado' || programada) return { accion: estado?.avisadoLectura ? 'permitir' : 'avisar' };
  const tope = numero(config?.lectura?.maxDenegaciones, 3);
  if ((estado?.denegaciones || 0) >= tope) return { accion: 'paso_por_tope' };
  return { accion: 'denegar' };
}

/**
 * ¿Qué hacer cuando Claude va a dar el turno por terminado?
 * → { accion: 'nada' | 'avisar' | 'bloquear' }
 */
export function decidirParar({ estado, modo, config, stopHookActive = false, hayTareasDeFondo = false, ahora = new Date() } = {}) {
  if (modo === 'off' || !estado || stopHookActive || hayTareasDeFondo) return { accion: 'nada' };
  const minEdiciones = numero(config?.escritura?.minEdiciones, 1);
  const graciaMin = numero(config?.escritura?.graciaMin, 20);
  if (!hayCambiosSinRegistrar(estado, { ahora, minEdiciones, graciaMin })) return { accion: 'nada' };
  const tope = numero(config?.escritura?.maxBloqueosPorSesion, 6);
  if (modo === 'candado' && !estado.programada && (estado.bloqueosParar || 0) < tope) return { accion: 'bloquear' };
  // En aviso (o agotado el tope) se avisa como mucho una vez por periodo de gracia.
  const ultimo = Date.parse(estado.ultimoAvisoParar || '');
  const haceMin = Number.isFinite(ultimo) ? (ahora.getTime() - ultimo) / 60000 : Infinity;
  return { accion: haceMin >= Math.max(graciaMin, 5) ? 'avisar' : 'nada' };
}

const nombreDe = (ruta) => String(ruta || '').split('/').filter(Boolean).slice(-2).join('/');

/** Lista corta de ficheros tocados, para los mensajes. */
export function listaDeFicheros(ficheros, max = 4) {
  const lista = (Array.isArray(ficheros) ? ficheros : []).filter((f) => typeof f === 'string' && f);
  const visibles = lista.slice(-max).map(nombreDe);
  return visibles.length ? visibles.join(', ') + (lista.length > max ? ` y ${lista.length - max} más` : '') : '';
}

const etiquetaProyecto = (proyecto) => (proyecto ? `proyecto="${proyecto}"` : 'proyecto="<el de esta tarea>"');

export function textoDenegacion({ proyecto, cli, restantes, caducada = 0 }) {
  return [
    caducada
      ? `🔒 Norma del Brain: esta sesión va a modificar ficheros y hace más de ${caducada} h que no consulta el Brain.`
      : '🔒 Norma del Brain: esta sesión va a modificar ficheros y todavía no ha consultado el Brain.',
    `Antes de seguir: 1) llama a mcp__open-brain__abrir_proyecto con ${etiquetaProyecto(proyecto)}; 2) llama a mcp__open-brain__search_brain con lo que vas a tocar; 3) repite esta acción.`,
    cli ? `Si las herramientas del Brain no están en esta sesión: node "${cli}" abrir "${proyecto || '<proyecto>'}" y node "${cli}" buscar "<lo que vas a tocar>".` : '',
    `Si el Brain no responde, díselo a Nacho y sigue: tras ${restantes} intento(s) más se deja pasar.`,
  ].filter(Boolean).join('\n');
}

export function textoAvisoLectura({ proyecto, candadoDesde }) {
  return `🧠 Norma del Brain (aviso): vas a modificar ficheros sin haber consultado el Brain en esta sesión. Consúltalo ahora —mcp__open-brain__abrir_proyecto con ${etiquetaProyecto(proyecto)} y search_brain con lo que vas a tocar— y sigue.${candadoDesde ? ` Desde el ${candadoDesde} esto se bloqueará.` : ''}`;
}

export function textoPasoPorTope() {
  return '🧠 Norma del Brain: se deja pasar esta modificación sin consulta previa porque el Brain no ha podido consultarse tras varios intentos. Dile a Nacho que el Brain no respondía.';
}

export function textoBloqueoParar({ estado, proyecto, sesion, cli }) {
  const n = estado?.edicionesSinRegistrar || 0;
  const lista = listaDeFicheros(estado?.ficheros);
  return [
    `🧠 Norma del Brain: en esta sesión hay ${n} modificación(es) sin registrar${lista ? ` (${lista})` : ''}.`,
    `Antes de terminar, llama a mcp__open-brain__registrar con ${etiquetaProyecto(proyecto)}, sesion="${sesion}", titulo, hecho (con su prueba), pendiente, decisiones de Nacho y fallos con su regla. Si el cambio es pequeño, basta una entrada de una línea.`,
    cli ? `Sin herramientas del Brain: node "${cli}" registrar --proyecto "${proyecto || '<proyecto>'}" --titulo "…" --hecho "…".` : '',
    'Si el Brain no responde, dilo en tu respuesta y termina.',
  ].filter(Boolean).join('\n');
}

export function textoAvisoParar({ estado }) {
  const n = estado?.edicionesSinRegistrar || 0;
  return `🧠 Brain (aviso): esta sesión tiene ${n} modificación(es) sin registrar en el Brain. Con el candado activo no podría terminar sin llamar a registrar.`;
}

export function textoRecordatorio({ estado, proyecto }) {
  const n = estado?.edicionesSinRegistrar || 0;
  return `🧠 Brain: hay ${n} modificación(es) de esta sesión sin registrar. Al terminar este turno, llama a mcp__open-brain__registrar con ${etiquetaProyecto(proyecto)} (hecho, pendiente, decisiones de Nacho y fallos con su regla).`;
}

export function textoInicioDesconocido() {
  return '🧠 Brain — esta carpeta no es de un proyecto dado de alta. Antes de editar o decidir: mcp__open-brain__abrir_proyecto con el proyecto de la tarea, o search_brain con lo que vayas a tocar. Al terminar: registrar(proyecto, titulo, hecho, pendiente, decisiones, fallos).';
}

/**
 * Titulares que se inyectan con un mensaje: solo los que la sesión no ha visto ya, con tope de
 * caracteres. → { texto, nuevos } (texto '' si no hay nada que enseñar).
 */
export function formatearTitulares(titulares, { vistos = [], maxCaracteres = 1200, max = 5 } = {}) {
  const yaVistos = new Set(Array.isArray(vistos) ? vistos : []);
  const cabecera = '🧠 Brain — fichas que pueden venir al caso (léelas con get_ki si aplican; un titular no es haberlas leído):';
  const lineas = []; const nuevos = [];
  let largo = cabecera.length;
  for (const t of Array.isArray(titulares) ? titulares : []) {
    if (nuevos.length >= max) break;
    if (!t || typeof t.kiId !== 'string' || yaVistos.has(t.kiId) || nuevos.includes(t.kiId)) continue;
    const titulo = String(t.title || '').replace(/\s+/g, ' ').replace(/\[\[|\]\]/g, '').trim().slice(0, 110);
    const linea = `- [[${t.kiId}]]${titulo ? ` ${titulo}` : ''}`;
    if (largo + 1 + linea.length > maxCaracteres) break;
    lineas.push(linea); nuevos.push(t.kiId); largo += 1 + linea.length;
  }
  return lineas.length ? { texto: [cabecera, ...lineas].join('\n'), nuevos } : { texto: '', nuevos: [] };
}

/** ¿La respuesta de una herramienta MCP es un error? (un registrar fallido no cuenta como registrar). */
export function respuestaEsError(respuesta) {
  try {
    if (respuesta === null || respuesta === undefined) return false;
    if (typeof respuesta === 'object' && respuesta.isError === true) return true;
    const texto = typeof respuesta === 'string' ? respuesta : JSON.stringify(respuesta).slice(0, 4000);
    return /"isError"\s*:\s*true/.test(texto) || /(?:^|["\s])(?:registrar|create_ki|update_ki): (?:indica|no se ha (?:creado|modificado))/.test(texto) || /Faltan parámetros obligatorios/.test(texto);
  } catch {
    return false;
  }
}

/** Fecha (AAAA-MM-DD) en que el candado alcanzará a este proyecto según el despliegue, o null. */
export function candadoDesde(config, proyectoId, hoy) {
  const reglas = (Array.isArray(config?.despliegue) ? config.despliegue : [])
    .filter((r) => r && r.modo === 'candado' && typeof r.desde === 'string' && r.desde > hoy)
    .filter((r) => r.ambito === 'todo' || (Array.isArray(r.ambito) && proyectoId && r.ambito.includes(proyectoId)))
    .map((r) => r.desde).sort();
  return reglas[0] || null;
}
