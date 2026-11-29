/**
 * abrir_proyecto: el resumen con el que se empieza a trabajar en un proyecto.
 *
 * Por qué existe (22-nov-2026). «Leer el Brain siempre» no puede querer decir volcar fichas
 * enteras en el contexto al abrir cada sesión. Esto devuelve, en un texto corto y con tope duro,
 * lo que hace falta para no repetir un error ni olvidar nada: las reglas vigentes del proyecto,
 * sus pendientes abiertos y las últimas entradas de su bitácora, con los enlaces para seguir
 * leyendo. Mientras la bitácora no existe, apunta a los maestros del índice del hub.
 *
 * Solo lee, y con tope de bytes. Nunca lanza: ante cualquier problema devuelve un texto corto
 * que recuerda la norma. Lo que se muestra pasa por el detector de credenciales ANTES de
 * truncarse (una clave cortada por la mitad ya no se reconoce) y otra vez al final.
 */

import fs from 'node:fs';
import path from 'node:path';
import { redactCredentials } from '../rag/sensitivity.mjs';
import { fechaLocal, idBitacora, leerBitacora, rutaDeKi, slugDeProyecto, truncar } from './bitacora.mjs';

const MAX_CARACTERES = 2000;
const MAX_REGLAS = 6;
const MAX_PENDIENTES = 8;
const MAX_ENTRADAS = 5;
const MAX_ENLACES = 5;
const LARGO_REGLA = 180;
const LARGO_PENDIENTE = 160;
const LARGO_ENTRADA = 160;
const LARGO_ENLACE = 110;

// Un año de bitácora: un pendiente de hace ocho meses sigue siendo un pendiente.
const MESES_RESUMEN = 12;
// Del índice del hub solo hace falta el principio: los maestros y el «Estado a …» van arriba.
const BYTES_INDICE = 64 * 1024;

const RE_HUB = /^[a-z0-9áéíóúñü][a-z0-9áéíóúñü-]{0,39}$/;
const RE_ENLACE = /\[\[([^\]|#\n]+)(?:[|#][^\]\n]*)?\]\]/;
const RE_ESTADO = /Estado a[ \t]+\**(\d{4}-\d{2}-\d{2}|\d{1,2}-[a-záéíóú]{3,12}-\d{4})/i;

const esObjeto = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Texto de una línea y sin credenciales, truncado a `max`. Todo lo que se muestra pasa por aquí. */
function limpio(valor, max) {
  if (typeof valor !== 'string' && typeof valor !== 'number') return '';
  const unaLinea = String(valor).slice(0, 4000).replace(/\s+/g, ' ').trim();
  return truncar(redactCredentials(unaLinea), max);
}

function norma(id) {
  const proyecto = id ? `proyecto="${id}"` : 'proyecto';
  return `Norma: antes de tocar nada busca en el Brain lo que vayas a cambiar (search_brain). Al terminar, registrar(${proyecto}, titulo, hecho, pendiente, decisiones, fallos).`;
}

/** El proyecto ya resuelto que llega de fuera, con sus campos saneados. null si no tiene id utilizable. */
function normalizarProyecto(crudo) {
  const p = typeof crudo === 'string' ? { id: crudo } : crudo;
  if (!esObjeto(p)) return null;
  const id = limpio(p.id, 60).replace(/"/g, '');
  if (!slugDeProyecto(id)) return null;
  const hub = typeof p.hub === 'string' ? p.hub.trim().toLowerCase().normalize('NFC') : '';
  return {
    id,
    nombre: limpio(p.nombre, 80) || id,
    hub: RE_HUB.test(hub) ? hub : '',
    maestro: typeof p.maestro === 'string' ? p.maestro.trim().normalize('NFC') : '',
    conocido: p.conocido !== false,
  };
}

/** Un KI existe si su carpeta está dentro del almacén y tiene metadata.json (lo mismo que exige el almacén). */
function existeKi(dirKIs, id) {
  const dir = rutaDeKi(dirKIs, id);
  if (!dir) return false;
  try {
    return fs.statSync(path.join(dir, 'metadata.json')).isFile();
  } catch {
    return false;
  }
}

/** Primeros maxBytes de un fichero ('' si no se puede leer). Nunca el fichero entero: hay índices de más de 100 KB. */
function leerPrincipio(ruta, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(ruta, 'r');
    const buf = Buffer.alloc(maxBytes);
    let leido = 0;
    while (leido < maxBytes) {
      const n = fs.readSync(fd, buf, leido, maxBytes - leido, leido);
      if (n <= 0) break;
      leido += n;
    }
    const texto = buf.toString('utf-8', 0, leido);
    // Si el fichero sigue, la última línea puede venir partida: se descarta.
    return leido === maxBytes ? texto.slice(0, texto.lastIndexOf('\n') + 1) : texto;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ya estaba cerrado */ }
    }
  }
}

/* ─── Lo que se saca del índice del hub ──────────────────────── */

/** Fecha del encabezado «Estado a …» del índice, tal como está escrita. */
function fechaDeEstado(texto) {
  for (const linea of texto.split('\n')) {
    if (!/^#{2,3}[ \t]/.test(linea)) continue;
    const estado = RE_ESTADO.exec(linea.slice(0, 300));
    if (estado) return estado[1];
  }
  return '';
}

/** Línea «- [[id]] — texto» a partir de una línea del índice que enlaza un maestro. */
function lineaDeEnlace(id, linea, enlace) {
  const resto = linea.slice(0, enlace.index) + linea.slice(enlace.index + enlace[0].length);
  const texto = limpio(resto.replace(/^[ \t]*[-*+•]?[ \t]*/, '').replace(/^[—–·:|-]+[ \t]*/, ''), LARGO_ENLACE);
  return texto ? `- [[${id}]] — ${texto}` : `- [[${id}]]`;
}

/** Hasta 5 enlaces de la sección «## ⭐ …» del índice, con su texto. Solo los que existen en el almacén. */
function enlacesMaestros(texto, dirKIs) {
  const lineas = texto.split('\n');
  const inicio = lineas.findIndex((l) => /^##[ \t]+⭐/u.test(l));
  if (inicio < 0) return [];
  const salida = [];
  const vistos = new Set();
  for (let i = inicio + 1; i < lineas.length && salida.length < MAX_ENLACES; i++) {
    const linea = lineas[i].slice(0, 1000);
    if (/^#{1,2}[ \t]/.test(linea)) break;
    const enlace = RE_ENLACE.exec(linea);
    const id = enlace ? enlace[1].trim().normalize('NFC') : '';
    if (!id || vistos.has(id) || !existeKi(dirKIs, id)) continue;
    vistos.add(id);
    salida.push(lineaDeEnlace(id, linea, enlace));
  }
  return salida;
}

function lineasParaEmpezar(dirKIs, indiceHub) {
  if (!indiceHub) return [];
  const texto = leerPrincipio(path.join(rutaDeKi(dirKIs, indiceHub), 'artifacts', 'context.md'), BYTES_INDICE);
  const estado = fechaDeEstado(texto);
  const enlaces = enlacesMaestros(texto, dirKIs);
  const fecha = estado ? ` (estado a ${estado})` : '';
  return [`Empieza por el índice del hub [[${indiceHub}]]${fecha}${enlaces.length ? ' y sus maestros:' : '.'}`, ...enlaces];
}

/* ─── Lo que se saca de la bitácora ──────────────────────────── */

const lineasDeReglas = (bit) => bit.reglas.slice(0, MAX_REGLAS).map((r) => `- ${limpio(r.regla, LARGO_REGLA)}`);

const lineasDePendientes = (bit) => bit.abiertos.slice(0, MAX_PENDIENTES)
  .map((p) => `- ${p.id ? `[${p.id}] ` : ''}${limpio(p.texto, LARGO_PENDIENTE)} (${p.fecha})`);

function lineasDeEntradas(bit) {
  return bit.entradas.slice(0, MAX_ENTRADAS).map((e) => {
    const titulo = e.titulo ? ` · ${e.titulo}` : '';
    const hecho = e.hecho[0] ? ` — ${e.hecho[0]}` : '';
    return `- ${limpio(`${e.fecha}${titulo}${hecho}`, LARGO_ENTRADA)}`;
  });
}

/* ─── Composición y recorte ──────────────────────────────────── */

function cabecera(proyecto, hoy, enlaces) {
  const titulo = `# ${proyecto.nombre}${proyecto.hub ? ` (hub ${proyecto.hub})` : ''} — estado a ${hoy}`;
  const partes = [];
  if (enlaces.indiceHub) partes.push(`Índice del hub: [[${enlaces.indiceHub}]]`);
  if (enlaces.kiBitacora) partes.push(`Bitácora: [[${enlaces.kiBitacora}]]`);
  if (enlaces.maestro) partes.push(`Ficha maestra: [[${enlaces.maestro}]]`);
  return partes.length ? `${titulo}\n${partes.join(' · ')}` : titulo;
}

function componer(inicio, secciones, final) {
  const partes = [inicio];
  for (const s of secciones) {
    if (!s.lineas.length) continue;
    const ocultos = (s.total ?? 0) - s.lineas.length;
    const resto = ocultos > 0 ? [`… y ${ocultos} más en [[${s.masEn}]]`] : [];
    partes.push([s.titulo, ...s.lineas, ...resto].join('\n'));
  }
  partes.push(final);
  return partes.join('\n\n');
}

/**
 * Ajusta el texto al tope quitando líneas por prioridad. Las secciones llegan de más a menos
 * importante, así que se vacía primero la última (por dónde empezar), luego las entradas, luego
 * los pendientes y al final las reglas. La cabecera y la línea de la norma no se tocan aquí.
 */
function ajustar(inicio, secciones, final, max) {
  let texto = componer(inicio, secciones, final);
  let truncado = false;
  for (const s of [...secciones].reverse()) {
    while (texto.length > max && s.lineas.length) {
      s.lineas.pop();
      truncado = true;
      texto = componer(inicio, secciones, final);
    }
  }
  return { texto, truncado };
}

/** Último filtro: sin credenciales y, pase lo que pase, dentro del tope. */
function cerrar(texto, truncado, max) {
  const seguro = redactCredentials(texto);
  return seguro.length > max ? { texto: truncar(seguro, max), truncado: true } : { texto: seguro, truncado };
}

const topeValido = (n) => (Number.isFinite(n) && n >= 1 ? Math.floor(n) : MAX_CARACTERES);

const SIN_DATOS = { kiBitacora: null, indiceHub: null, abiertos: 0, reglas: 0, entradas: 0 };

/** Proyecto desconocido o sin nada en el Brain: un texto corto que lo dice y recuerda la norma. */
function respuestaCorta(proyecto, hoy, max) {
  const partes = proyecto
    ? [
      cabecera(proyecto, hoy, {}),
      proyecto.conocido
        ? 'Todavía no hay nada de este proyecto en el Brain: ni índice del hub, ni bitácora, ni ficha maestra. La bitácora se crea sola con el primer registrar.'
        : 'Proyecto desconocido para el Brain: no está dado de alta y no tiene bitácora, índice del hub ni ficha maestra. La bitácora se crea sola con el primer registrar.',
      norma(proyecto.id),
    ]
    : [
      `# Proyecto sin identificar — ${hoy}`,
      'Esta carpeta no corresponde a ningún proyecto conocido del Brain: no hay bitácora ni índice que abrir.',
      norma(''),
    ];
  return { ...cerrar(partes.join('\n\n'), false, max), ...SIN_DATOS };
}

function resumen(proyecto, opciones, hoy, max) {
  if (!proyecto) return respuestaCorta(null, hoy, max);
  const { dirKIs, ahora } = opciones;
  const kiId = idBitacora(proyecto);
  const idIndice = proyecto.hub ? `indice-hub-${proyecto.hub}` : '';
  const enlaces = {
    indiceHub: idIndice && existeKi(dirKIs, idIndice) ? idIndice : null,
    kiBitacora: existeKi(dirKIs, kiId) ? kiId : null,
    maestro: proyecto.maestro && existeKi(dirKIs, proyecto.maestro) ? proyecto.maestro : null,
  };
  const bit = leerBitacora(kiId, { dirKIs, meses: MESES_RESUMEN, ahora });
  if (!enlaces.indiceHub && !enlaces.kiBitacora && !enlaces.maestro && !bit.entradas.length) {
    return respuestaCorta(proyecto, hoy, max);
  }
  // De más a menos importante: el recorte empieza por el final.
  const secciones = [
    { titulo: '## Reglas vigentes', lineas: lineasDeReglas(bit), total: bit.reglas.length, masEn: kiId },
    { titulo: '## Pendientes abiertos', lineas: lineasDePendientes(bit), total: bit.abiertos.length, masEn: kiId },
    { titulo: '## Últimas entradas', lineas: lineasDeEntradas(bit) },
    { titulo: '## Por dónde empezar', lineas: bit.entradas.length < 2 ? lineasParaEmpezar(dirKIs, enlaces.indiceHub) : [] },
  ];
  const ajustado = ajustar(cabecera(proyecto, hoy, enlaces), secciones, norma(proyecto.id), max);
  return {
    ...cerrar(ajustado.texto, ajustado.truncado, max),
    kiBitacora: enlaces.kiBitacora,
    indiceHub: enlaces.indiceHub,
    abiertos: bit.abiertos.length,
    reglas: bit.reglas.length,
    entradas: bit.entradas.length,
  };
}

/**
 * Resumen de arranque de un proyecto, en Markdown y SIEMPRE dentro de `maxCaracteres`.
 *
 * @param {{ proyecto: { id, nombre, hub, maestro, conocido } }} entrada  El proyecto ya resuelto.
 * @param {{ dirKIs: string, ahora?: Date, maxCaracteres?: number }} opciones
 * @returns {{ texto: string, kiBitacora: string|null, indiceHub: string|null, abiertos: number,
 *            reglas: number, entradas: number, truncado: boolean }}
 *   `abiertos`, `reglas` y `entradas` son los totales de la bitácora, no solo lo que cabe en el texto.
 */
export function abrirProyecto(entrada, opciones) {
  let proyecto = null;
  let hoy = '';
  let max = MAX_CARACTERES;
  try {
    const o = esObjeto(opciones) ? opciones : {};
    max = topeValido(o.maxCaracteres);
    hoy = fechaLocal(o.ahora).dia;
    proyecto = normalizarProyecto(esObjeto(entrada) ? entrada.proyecto : undefined);
    return resumen(proyecto, o, hoy, max);
  } catch {
    return respuestaCorta(proyecto, hoy, max);
  }
}
