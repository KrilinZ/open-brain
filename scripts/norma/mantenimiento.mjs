#!/usr/bin/env node
/**
 * mantenimiento.mjs — lo que el Brain hace solo, sin que nadie se acuerde:
 *   cada día  → rehace el bloque automático de los índices de hub (scripts/hub-index-gen.mjs)
 *               y comprueba que la norma sigue puesta y obligando (scripts/norma/doctor.mjs)
 *   cada 7 d  → informe de salud (scripts/brain-salud.mjs) en la ficha simon-brain-salud
 * Lo lanza, como proceso aparte, el hook de inicio de sesión cuando hace más de 20 h de la última
 * vez: así no hace falta ningún servicio del sistema y solo corre los días que se trabaja.
 * Marca y registro en ~/.openbrain/norma/ (mantenimiento.json, mantenimiento.log).
 *   node scripts/norma/mantenimiento.mjs [--forzar]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirNorma } from '../../lib/norma/config.mjs';

const DIA = 86400000;
const DIR_KIS = process.env.OPENBRAIN_KI_DIR || path.join(os.homedir(), '.openbrain', 'knowledge');
const marca = () => path.join(dirNorma(), 'mantenimiento.json');
const leer = () => { try { return JSON.parse(fs.readFileSync(marca(), 'utf8')) || {}; } catch { return {}; } };
const guardarMarca = (m) => { try { fs.mkdirSync(dirNorma(), { recursive: true, mode: 0o700 }); fs.writeFileSync(`${marca()}.tmp`, JSON.stringify(m)); fs.renameSync(`${marca()}.tmp`, marca()); } catch { /* sin marca: se repetirá, no pasa nada */ } };
const log = (texto) => { try { fs.appendFileSync(path.join(dirNorma(), 'mantenimiento.log'), `[${new Date().toISOString()}] ${texto}\n`); } catch { /* sin registro */ } };

/** ¿Toca lanzarlo? (lo consulta el hook de inicio; barato y sin efectos). */
export function tocaMantenimiento(ahora = Date.now(), horas = 20) {
  const m = leer();
  const ultimo = Math.max(Date.parse(m.ultimoDiario || '') || 0, Date.parse(m.lanzado || '') || 0);
  return ahora - ultimo > horas * 3600000;
}
/** Deja constancia de que ya se ha lanzado, para que dos sesiones a la vez no lo lancen dos veces. */
export function marcarLanzado(ahora = Date.now()) { guardarMarca({ ...leer(), lanzado: new Date(ahora).toISOString() }); }

export async function mantener({ forzar = false, ahora = Date.now() } = {}) {
  const m = leer();
  const hecho = {};
  try {
    const { generarIndices } = await import(new URL('../hub-index-gen.mjs', import.meta.url));
    const r = generarIndices(DIR_KIS, { aplicar: true, ahora });
    const res = r.resumen || {};
    hecho.indices = `índices: ${JSON.stringify(res)}`;
    m.ultimoDiario = new Date(ahora).toISOString();
  } catch (e) { hecho.indices = `índices: ERROR ${e.message}`; }
  try {
    const doctor = await import(new URL('./doctor.mjs', import.meta.url));
    const r = doctor.revisar({ ahora: new Date(ahora) });
    doctor.guardar(r);
    hecho.doctor = r.ok ? 'norma: en orden' : `norma: ${r.fallos.length} FALLO(S) — ${r.fallos.join(' | ')}`;
  } catch (e) { hecho.doctor = `norma: ERROR ${e.message}`; }
  if (forzar || ahora - (Date.parse(m.ultimaSalud || '') || 0) > 7 * DIA) {
    try {
      const salud = await import(new URL('../brain-salud.mjs', import.meta.url));
      await salud.guardar(await salud.reunir({ ahora }));
      hecho.salud = 'salud: informe guardado';
      m.ultimaSalud = new Date(ahora).toISOString();
    } catch (e) { hecho.salud = `salud: ERROR ${e.message}`; }
  }
  guardarMarca(m);
  log(Object.values(hecho).join(' · '));
  return hecho;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await mantener({ forzar: process.argv.includes('--forzar') });
  process.exit(0);
}
