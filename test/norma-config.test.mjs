// Tests de lib/norma/config.mjs: la configuración de «la norma» (leer y escribir siempre en el
// Brain). Fijan la precedencia del modo, el despliegue por fechas y por proyecto, y a qué
// proyecto pertenece una carpeta. Todo con ficheros temporales: nunca tocan ~/.openbrain.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CONFIG_POR_DEFECTO, DIR_NORMA, MODOS, RUTA_NORMA, cargarConfig, dirNorma, hubsConocidos, modoEfectivo,
  resolverProyecto, rutaNorma, slugProyecto,
} from '../lib/norma/config.mjs';

const MODULO = fileURLToPath(new URL('../lib/norma/config.mjs', import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'norma-config-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// Entorno con el que se importó el módulo (las constantes RUTA_NORMA y DIR_NORMA son de entonces).
const AL_IMPORTAR = { fichero: process.env.OPENBRAIN_NORMA_FILE, carpeta: process.env.OPENBRAIN_NORMA_DIR };
// Red de seguridad: si algún test olvidara pasar la ruta, caería aquí y no en el almacén real.
process.env.OPENBRAIN_NORMA_FILE = path.join(TMP, 'norma-por-entorno.json');
process.env.OPENBRAIN_NORMA_DIR = path.join(TMP, 'norma-por-entorno');
delete process.env.OPENBRAIN_NORMA;

const POR_DEFECTO = {
  interruptor: 'auto',
  despliegue: [{ desde: '2026-11-22', modo: 'aviso', ambito: 'todo' }],
  lectura: { maxDenegaciones: 3, caducaHoras: 4 },
  escritura: { minEdiciones: 1, graciaMin: 20, maxBloqueosPorSesion: 6 },
  titulares: { activo: true, max: 5, maxCaracteres: 1200, minVecScore: 0.86, timeoutMs: 1500 },
  inicio: { maxCaracteres: 1500 },
  proyectos: [],
};
const CLAVES_DE_PROYECTO = ['id', 'nombre', 'hub', 'maestro', 'conocido'];

let contador = 0;
function escribeNorma(contenido) {
  const ruta = path.join(TMP, `norma-${++contador}.json`);
  fs.writeFileSync(ruta, typeof contenido === 'string' ? contenido : JSON.stringify(contenido));
  return ruta;
}

function conEntorno(cambios, fn) {
  const previo = {};
  for (const [clave, valor] of Object.entries(cambios)) {
    previo[clave] = process.env[clave];
    if (valor === undefined) delete process.env[clave]; else process.env[clave] = valor;
  }
  try { return fn(); } finally {
    for (const [clave, valor] of Object.entries(previo)) {
      if (valor === undefined) delete process.env[clave]; else process.env[clave] = valor;
    }
  }
}

const regla = (desde, modo, ambito = 'todo') => ({ desde, modo, ambito });
const dia = (anio, mes, d, hora = 12, min = 0, seg = 0) => new Date(anio, mes - 1, d, hora, min, seg); // hora LOCAL

// ── Rutas ────────────────────────────────────────────────────────────────────

test('rutaNorma y dirNorma: por defecto en ~/.openbrain y se recalculan en cada llamada', () => {
  const casa = path.join(os.homedir(), '.openbrain');
  conEntorno({ OPENBRAIN_NORMA_FILE: undefined, OPENBRAIN_NORMA_DIR: undefined }, () => {
    assert.equal(rutaNorma(), path.join(casa, 'norma.json'));
    assert.equal(dirNorma(), path.join(casa, 'norma'));
  });
  conEntorno({ OPENBRAIN_NORMA_FILE: '/srv/acme/otra-norma.json', OPENBRAIN_NORMA_DIR: '/srv/acme/estado' }, () => {
    assert.equal(rutaNorma(), '/srv/acme/otra-norma.json');
    assert.equal(dirNorma(), '/srv/acme/estado');
  });
  // Una variable vacía o en blanco no es una ruta: vale la de por defecto.
  conEntorno({ OPENBRAIN_NORMA_FILE: '', OPENBRAIN_NORMA_DIR: '   ' }, () => {
    assert.equal(rutaNorma(), path.join(casa, 'norma.json'));
    assert.equal(dirNorma(), path.join(casa, 'norma'));
  });
  // Las constantes son la foto del momento de importar.
  assert.equal(RUTA_NORMA, AL_IMPORTAR.fichero?.trim() ? AL_IMPORTAR.fichero : path.join(casa, 'norma.json'));
  assert.equal(DIR_NORMA, AL_IMPORTAR.carpeta?.trim() ? AL_IMPORTAR.carpeta : path.join(casa, 'norma'));
});

// ── Valores por defecto ──────────────────────────────────────────────────────

test('CONFIG_POR_DEFECTO: forma exacta, modo aviso y congelada', () => {
  assert.deepEqual(CONFIG_POR_DEFECTO, POR_DEFECTO);
  assert.deepEqual([...MODOS], ['off', 'aviso', 'candado']);
  assert.equal(modoEfectivo(CONFIG_POR_DEFECTO, { env: {} }), 'aviso');
  assert.throws(() => { CONFIG_POR_DEFECTO.interruptor = 'candado'; }, TypeError);
  assert.throws(() => { CONFIG_POR_DEFECTO.lectura.maxDenegaciones = 99; }, TypeError);
  assert.throws(() => { CONFIG_POR_DEFECTO.despliegue[0].modo = 'candado'; }, TypeError);
  assert.throws(() => { CONFIG_POR_DEFECTO.proyectos.push({ id: 'acme' }); }, TypeError);
  assert.deepEqual(CONFIG_POR_DEFECTO, POR_DEFECTO);
});

// ── cargarConfig ─────────────────────────────────────────────────────────────

test('cargarConfig: sin fichero devuelve los valores por defecto, en una copia propia', () => {
  const ruta = path.join(TMP, 'no-existe.json');
  const config = cargarConfig({ ruta });
  assert.deepEqual(config, POR_DEFECTO);
  assert.equal('_error' in config, false);
  assert.equal('_descartes' in config, false);
  // Quien la recibe puede cambiarla sin estropear ni los valores por defecto ni la siguiente carga.
  config.lectura.maxDenegaciones = 99;
  config.proyectos.push({ id: 'acme' });
  config.despliegue[0].modo = 'candado';
  assert.deepEqual(cargarConfig({ ruta }), POR_DEFECTO);
  assert.deepEqual(CONFIG_POR_DEFECTO, POR_DEFECTO);
  // Un fichero «dentro» de otro fichero tampoco existe.
  assert.deepEqual(cargarConfig({ ruta: path.join(escribeNorma({}), 'norma.json') }), POR_DEFECTO);
});

test('cargarConfig: sin `ruta` lee la de OPENBRAIN_NORMA_FILE', () => {
  const ruta = escribeNorma({ interruptor: 'candado' });
  conEntorno({ OPENBRAIN_NORMA_FILE: ruta }, () => {
    assert.equal(cargarConfig().interruptor, 'candado');
    assert.equal(cargarConfig({}).interruptor, 'candado');
    assert.equal(cargarConfig({ ruta: '' }).interruptor, 'candado');
  });
  assert.equal(cargarConfig().interruptor, 'auto'); // la del entorno de estos tests no existe
});

test('cargarConfig: fusiona en profundidad las secciones y sustituye enteras las listas', () => {
  const proyecto = { id: 'acme', nombre: 'Acme', hub: 'demo', carpetas: ['/srv/trabajo/acme'], alias: ['la-acme'], maestro: 'demo-acme-maestro' };
  const config = cargarConfig({ ruta: escribeNorma({
    interruptor: 'candado',
    lectura: { maxDenegaciones: 5 },
    escritura: { graciaMin: 0 },
    titulares: { activo: false, minVecScore: 0.9 },
    despliegue: [regla('2026-12-01', 'candado', ['acme'])],
    proyectos: [proyecto],
  }) });
  assert.deepEqual(config, {
    interruptor: 'candado',
    despliegue: [regla('2026-12-01', 'candado', ['acme'])], // la regla por defecto ya no está
    lectura: { maxDenegaciones: 5, caducaHoras: 4 },
    escritura: { minEdiciones: 1, graciaMin: 0, maxBloqueosPorSesion: 6 },
    titulares: { activo: false, max: 5, maxCaracteres: 1200, minVecScore: 0.9, timeoutMs: 1500 },
    inicio: { maxCaracteres: 1500 },
    proyectos: [proyecto],
  });
  // Una lista vacía es válida y también sustituye a la de por defecto.
  assert.deepEqual(cargarConfig({ ruta: escribeNorma({ despliegue: [] }) }).despliegue, []);
});

test('cargarConfig: descarta lo inválido campo a campo y dice qué ha descartado', () => {
  const config = cargarConfig({ ruta: escribeNorma({
    interruptor: 'encendido',
    lectura: { maxDenegaciones: 'tres' },
    escritura: { minEdiciones: 0, graciaMin: -5, maxBloqueosPorSesion: 4 },
    titulares: { activo: 'sí', max: 2.5, maxCaracteres: 800, minVecScore: 7, timeoutMs: 0 },
    inicio: 'mucho',
    despliegue: 'mañana',
    proyectos: { id: 'acme' },
  }) });
  const { _descartes, ...resto } = config;
  assert.deepEqual(resto, {
    ...POR_DEFECTO,
    escritura: { minEdiciones: 1, graciaMin: 20, maxBloqueosPorSesion: 4 }, // lo válido sí entra
    titulares: { activo: true, max: 5, maxCaracteres: 800, minVecScore: 0.86, timeoutMs: 1500 },
  });
  assert.equal('_error' in config, false);
  const esperados = [/^interruptor:/, /^lectura\.maxDenegaciones:/, /^escritura\.minEdiciones:/, /^escritura\.graciaMin:/,
    /^titulares\.activo:/, /^titulares\.max:/, /^titulares\.minVecScore:/, /^titulares\.timeoutMs:/, /^inicio:/, /^despliegue:/, /^proyectos:/];
  assert.equal(_descartes.length, esperados.length, _descartes.join('\n'));
  for (const patron of esperados) assert.ok(_descartes.some((linea) => patron.test(linea)), `falta ${patron} en ${_descartes.join(' | ')}`);
});

test('cargarConfig: ningún norma.json puede convertir la norma en un bloqueo sin salida', () => {
  const config = cargarConfig({ ruta: escribeNorma({
    lectura: { maxDenegaciones: 100000 },
    escritura: { maxBloqueosPorSesion: 100000 },
    titulares: { maxCaracteres: 5000000, timeoutMs: 3600000 },
    inicio: { maxCaracteres: 5000000 },
  }) });
  assert.equal(config.lectura.maxDenegaciones, 3);
  assert.equal(config.escritura.maxBloqueosPorSesion, 6);
  assert.equal(config.titulares.maxCaracteres, 1200);
  assert.equal(config.titulares.timeoutMs, 1500);
  assert.equal(config.inicio.maxCaracteres, 1500);
  assert.equal(config._descartes.length, 5);
});

test('cargarConfig: las reglas de despliegue inválidas se quitan una a una', () => {
  const buena = regla('2026-11-25', 'aviso');
  const config = cargarConfig({ ruta: escribeNorma({ despliegue: [
    buena,
    regla('2026-02-30', 'candado'), // ese día no existe
    regla('2026-12-01', 'bloqueo'), // ese modo no existe
    { desde: '2026-12-01', modo: 'candado' }, // sin ámbito no vale: podría aplicarse a todo sin querer
    'candado ya',
    null,
    { desde: ' 2026-12-05 ', modo: 'CANDADO', ambito: 'acme', nota: 'se conserva' },
  ] }) });
  assert.deepEqual(config.despliegue, [buena, { desde: '2026-12-05', modo: 'candado', ambito: ['acme'], nota: 'se conserva' }]);
  assert.equal(config._descartes.length, 5);
  assert.ok(config._descartes.every((linea) => /^despliegue\[[1-5]\]:/.test(linea)), config._descartes.join('\n'));
});

test('cargarConfig: proyectos — tipos, repetidos y campos que faltan', () => {
  const config = cargarConfig({ ruta: escribeNorma({ proyectos: [
    { id: ' acme ', hub: ' Demo ', carpetas: ['/srv/trabajo/acme/', 'relativa/acme', 7, '~/acme'], alias: 'la-acme', propio: { a: 1 } },
    { nombre: 'sin id' },
    'tienda-demo',
    { id: 'ACME', nombre: 'el mismo id con otras mayúsculas' },
    { id: 'tienda-demo', nombre: 'Tienda Demo', carpetas: '/srv/PROYECTOS ', alias: ['td', '', 5, ' tienda '], maestro: ' tiendas-maestro ' },
  ] }) });
  assert.deepEqual(config.proyectos, [
    { id: 'acme', nombre: 'acme', hub: 'demo', carpetas: ['/srv/trabajo/acme/', '~/acme'], alias: ['la-acme'], maestro: null, propio: { a: 1 } },
    // La carpeta conserva su espacio final: forma parte del nombre.
    { id: 'tienda-demo', nombre: 'Tienda Demo', hub: null, carpetas: ['/srv/PROYECTOS '], alias: ['td', 'tienda'], maestro: 'tiendas-maestro' },
  ]);
  const notas = config._descartes.join('\n');
  assert.match(notas, /proyectos\[0\]\.carpetas: se ignora "relativa\/acme"/);
  assert.match(notas, /proyectos\[0\]\.carpetas: se ignora 7/);
  assert.match(notas, /proyectos\[1\]: no es un proyecto con «id»/);
  assert.match(notas, /proyectos\[2\]: no es un proyecto con «id»/);
  assert.match(notas, /proyectos\[3\]: id repetido «ACME»/);
  assert.equal(config._descartes.length, 5);
});

test('cargarConfig: JSON corrupto, vacío o que no es un objeto → por defecto con _error', () => {
  const corruptos = ['{ "interruptor": "candado", ', '', '   ', '[{"interruptor":"candado"}]', '"candado"', 'null', '42', 'interruptor = candado'];
  for (const texto of corruptos) {
    const config = cargarConfig({ ruta: escribeNorma(texto) });
    const { _error, ...resto } = config;
    assert.equal(typeof _error, 'string', JSON.stringify(texto));
    assert.ok(_error.length > 10, _error);
    assert.deepEqual(resto, POR_DEFECTO, JSON.stringify(texto));
    // Un fichero roto nunca deja la norma en candado.
    assert.equal(modoEfectivo(config, { env: {} }), 'aviso');
  }
});

test('cargarConfig: tolera el BOM, ignora las claves «_» y conserva las de otros módulos', () => {
  assert.equal(cargarConfig({ ruta: escribeNorma('﻿{"interruptor":"off"}') }).interruptor, 'off');

  const config = cargarConfig({ ruta: escribeNorma(`{
    "_nota": "las claves con guion bajo sirven de comentario",
    "_error": "esto no es un error de carga",
    "__proto__": { "contaminado": true },
    "constructor": "no se copia",
    "medicion": { "activa": true, "__proto__": { "contaminado": true } },
    "lectura": { "_nota": "tampoco aquí", "otraOpcion": 7 }
  }`) });
  assert.deepEqual(config, { ...POR_DEFECTO, medicion: { activa: true }, lectura: { maxDenegaciones: 3, caducaHoras: 4, otraOpcion: 7 } });
  assert.equal(Object.getPrototypeOf(config), Object.prototype);
  assert.equal(Object.getPrototypeOf(config.medicion), Object.prototype);
  assert.equal({}.contaminado, undefined);
  assert.equal(typeof config.constructor, 'function');

  // null quiere decir «no lo fijo»: ni cambia nada ni cuenta como error.
  assert.deepEqual(cargarConfig({ ruta: escribeNorma({ interruptor: null, lectura: null, titulares: { max: null }, proyectos: null }) }), POR_DEFECTO);
});

test('cargarConfig: un directorio, un fichero enorme o sin permiso no lanzan', (t) => {
  const carpeta = cargarConfig({ ruta: TMP });
  assert.match(carpeta._error, /no es un fichero/);
  assert.equal(carpeta.interruptor, 'auto');

  const enorme = cargarConfig({ ruta: escribeNorma(JSON.stringify({ interruptor: 'candado', relleno: 'x'.repeat(600 * 1024) })) });
  assert.match(enorme._error, /demasiado grande/);
  assert.equal(enorme.interruptor, 'auto');

  for (const basura of [null, undefined, 'norma.json', 42, [], { ruta: 42 }, { ruta: null, usarCache: 'no' }]) {
    assert.deepEqual(cargarConfig(basura), POR_DEFECTO);
  }

  if (process.getuid?.() === 0) { t.diagnostic('como root no se puede probar un fichero sin permiso'); return; }
  const sinPermiso = escribeNorma({ interruptor: 'candado' });
  fs.chmodSync(sinPermiso, 0o000);
  try {
    const config = cargarConfig({ ruta: sinPermiso });
    assert.match(config._error, /no se puede leer/);
    assert.equal(config.interruptor, 'auto');
  } finally {
    fs.chmodSync(sinPermiso, 0o600);
  }
});

test('cargarConfig: caché por mtime y tamaño', (t) => {
  const ruta = escribeNorma('{"interruptor":"candado"}');
  const fecha = new Date('2026-11-01T10:00:00Z');
  fs.utimesSync(ruta, fecha, fecha);
  const lecturas = () => espia.mock.calls.filter((llamada) => llamada.arguments[0] === ruta).length;
  const espia = t.mock.method(fs, 'readFileSync');

  assert.equal(cargarConfig({ ruta }).interruptor, 'candado');
  assert.equal(cargarConfig({ ruta }).interruptor, 'candado');
  assert.equal(cargarConfig({ ruta, usarCache: true }).interruptor, 'candado');
  assert.equal(lecturas(), 1, 'con caché solo se lee el fichero una vez');

  // Cada llamada devuelve una copia: tocar una no cambia lo que hay en la caché.
  const copia = cargarConfig({ ruta });
  copia.interruptor = 'off';
  copia.lectura.maxDenegaciones = 0;
  assert.equal(cargarConfig({ ruta }).interruptor, 'candado');
  assert.equal(cargarConfig({ ruta }).lectura.maxDenegaciones, 3);
  assert.equal(lecturas(), 1);

  // Mismo tamaño y mismo mtime: la caché no puede notar el cambio (es su contrato)…
  fs.writeFileSync(ruta, '{"interruptor":"aviso"  }');
  fs.utimesSync(ruta, fecha, fecha);
  assert.equal(cargarConfig({ ruta }).interruptor, 'candado');
  assert.equal(lecturas(), 1);
  // …pero sin caché se lee siempre, y esa lectura la refresca.
  assert.equal(cargarConfig({ ruta, usarCache: false }).interruptor, 'aviso');
  assert.equal(lecturas(), 2);
  assert.equal(cargarConfig({ ruta }).interruptor, 'aviso');
  assert.equal(lecturas(), 2);

  // Cambia el mtime (mismo tamaño) → se vuelve a leer.
  fs.writeFileSync(ruta, '{"interruptor":"off"    }');
  const despues = new Date('2026-11-01T10:00:05Z');
  fs.utimesSync(ruta, despues, despues);
  assert.equal(cargarConfig({ ruta }).interruptor, 'off');
  assert.equal(lecturas(), 3);

  // Cambia el tamaño (mismo mtime) → se vuelve a leer.
  fs.writeFileSync(ruta, '{"interruptor":"candado","lectura":{"maxDenegaciones":4}}');
  fs.utimesSync(ruta, despues, despues);
  assert.equal(cargarConfig({ ruta }).lectura.maxDenegaciones, 4);
  assert.equal(lecturas(), 4);

  // Cada fichero tiene su entrada, y uno borrado no se sirve de la caché.
  const otra = escribeNorma('{"interruptor":"aviso"}');
  assert.equal(cargarConfig({ ruta: otra }).interruptor, 'aviso');
  assert.equal(cargarConfig({ ruta }).interruptor, 'candado');
  fs.rmSync(ruta);
  assert.deepEqual(cargarConfig({ ruta }), POR_DEFECTO);
});

test('cargarConfig: un JSON corrupto también se cachea y se recupera al arreglarlo', (t) => {
  const ruta = escribeNorma('{ roto');
  const espia = t.mock.method(fs, 'readFileSync');
  assert.equal(typeof cargarConfig({ ruta })._error, 'string');
  assert.equal(typeof cargarConfig({ ruta })._error, 'string');
  assert.equal(espia.mock.calls.filter((llamada) => llamada.arguments[0] === ruta).length, 1);
  fs.writeFileSync(ruta, '{"interruptor":"candado"}');
  const config = cargarConfig({ ruta });
  assert.equal(config.interruptor, 'candado');
  assert.equal('_error' in config, false);
});

// ── modoEfectivo ─────────────────────────────────────────────────────────────

test('modoEfectivo: precedencia entorno > interruptor > despliegue > aviso (todas las combinaciones)', () => {
  const entornos = [undefined, '', 'cualquiera', 'auto', 'off', 'aviso', 'candado', ' CANDADO '];
  const interruptores = [undefined, 'auto', 'raro', 7, 'off', 'aviso', 'candado', 'Off'];
  const despliegues = [undefined, [], [regla('2026-11-01', 'off')], [regla('2026-11-01', 'aviso')], [regla('2026-11-01', 'candado')]];
  const valido = (valor) => (typeof valor === 'string' && MODOS.includes(valor.trim().toLowerCase()) ? valor.trim().toLowerCase() : null);
  let combinaciones = 0;
  for (const entorno of entornos) {
    for (const interruptor of interruptores) {
      for (const despliegue of despliegues) {
        const esperado = valido(entorno) ?? valido(interruptor) ?? despliegue?.[0]?.modo ?? 'aviso';
        const env = entorno === undefined ? {} : { OPENBRAIN_NORMA: entorno };
        const obtenido = modoEfectivo({ interruptor, despliegue }, { env, ahora: dia(2026, 11, 22) });
        assert.equal(obtenido, esperado, `entorno=${entorno} interruptor=${interruptor} despliegue=${JSON.stringify(despliegue)}`);
        combinaciones += 1;
      }
    }
  }
  assert.equal(combinaciones, 320);
});

test('modoEfectivo: los casos de precedencia, uno a uno', () => {
  const ahora = dia(2026, 11, 22);
  const candado = [regla('2026-11-01', 'candado')];
  // 1) El entorno gana a todo, también para apagar un candado.
  assert.equal(modoEfectivo({ interruptor: 'candado', despliegue: candado }, { env: { OPENBRAIN_NORMA: 'off' }, ahora }), 'off');
  assert.equal(modoEfectivo({ interruptor: 'off', despliegue: [] }, { env: { OPENBRAIN_NORMA: 'candado' }, ahora }), 'candado');
  // 2) Sin entorno válido, el interruptor gana al despliegue.
  assert.equal(modoEfectivo({ interruptor: 'aviso', despliegue: candado }, { env: {}, ahora }), 'aviso');
  assert.equal(modoEfectivo({ interruptor: 'off', despliegue: candado }, { env: { OPENBRAIN_NORMA: 'apagado' }, ahora }), 'off');
  // 3) Con el interruptor en auto mandan las reglas.
  assert.equal(modoEfectivo({ interruptor: 'auto', despliegue: candado }, { env: {}, ahora }), 'candado');
  // 4) Sin nada que aplicar, aviso.
  assert.equal(modoEfectivo({ interruptor: 'auto', despliegue: [] }, { env: {}, ahora }), 'aviso');
  assert.equal(modoEfectivo({}, { env: {}, ahora }), 'aviso');
});

test('modoEfectivo: sin `env` mira process.env', () => {
  conEntorno({ OPENBRAIN_NORMA: 'off' }, () => {
    assert.equal(modoEfectivo({ interruptor: 'candado' }), 'off');
    assert.equal(modoEfectivo({ interruptor: 'candado' }, {}), 'off');
  });
  conEntorno({ OPENBRAIN_NORMA: undefined }, () => assert.equal(modoEfectivo({ interruptor: 'candado' }), 'candado'));
});

test('modoEfectivo: despliegue por fechas — manda la regla aplicable más reciente', () => {
  const despliegue = [regla('2026-12-10', 'off'), regla('2026-11-22', 'aviso'), regla('2026-11-25', 'candado')]; // desordenadas a propósito
  const modo = (ahora, reglas = despliegue) => modoEfectivo({ despliegue: reglas }, { env: {}, ahora });
  assert.equal(modo(dia(2026, 11, 22, 0, 0, 0)), 'aviso');
  assert.equal(modo(dia(2026, 11, 24, 23, 59, 59)), 'aviso');
  assert.equal(modo(dia(2026, 11, 25, 0, 0, 0)), 'candado', 'una regla empieza a las 00:00 locales de su día');
  assert.equal(modo(dia(2026, 12, 9, 23, 59, 59)), 'candado');
  assert.equal(modo(dia(2026, 12, 10, 0, 0, 1)), 'off');
  assert.equal(modo(dia(2031, 1, 1)), 'off');
  // El orden en la lista no cambia nada.
  for (const reglas of [[...despliegue].reverse(), [despliegue[1], despliegue[2], despliegue[0]]]) {
    assert.equal(modo(dia(2026, 11, 24), reglas), 'aviso');
    assert.equal(modo(dia(2026, 11, 30), reglas), 'candado');
    assert.equal(modo(dia(2026, 12, 25), reglas), 'off');
  }
  // Antes de la primera regla no aplica ninguna: aviso.
  const soloCandado = [regla('2026-11-25', 'candado')];
  assert.equal(modo(dia(2026, 11, 24, 23, 59, 59), soloCandado), 'aviso');
  assert.equal(modo(dia(2026, 11, 25, 0, 0, 0), soloCandado), 'candado');
  // `ahora` también puede llegar como número o como texto; si no vale, se usa el momento actual.
  assert.equal(modo(dia(2026, 11, 26).getTime(), soloCandado), 'candado');
  assert.equal(modo(dia(2026, 11, 26).toISOString(), soloCandado), 'candado');
  assert.equal(modo(dia(2026, 11, 24).getTime(), soloCandado), 'aviso');
  for (const invalido of ['nunca', NaN, null, {}, new Date('x')]) {
    assert.equal(modo(invalido, [regla('2000-01-01', 'candado')]), 'candado');
    assert.equal(modo(invalido, [regla('2999-01-01', 'candado')]), 'aviso');
  }
});

test('modoEfectivo: el día es el del reloj LOCAL, no el de UTC', () => {
  const guion = `
    import { modoEfectivo } from ${JSON.stringify(pathToFileURL(MODULO).href)};
    const config = { despliegue: [{ desde: '2026-11-25', modo: 'candado', ambito: 'todo' }] };
    const modo = (iso) => modoEfectivo(config, { env: {}, ahora: new Date(iso) });
    console.log(JSON.stringify([modo('2026-11-24T23:30:00Z'), modo('2026-11-25T05:00:00Z')]));
  `;
  const enZona = (zona) => {
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', guion], { env: { ...process.env, TZ: zona }, encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  // 23:30 UTC del 24 ya es día 25 en Madrid; 05:00 UTC del 25 todavía es día 24 en Los Ángeles.
  assert.deepEqual(enZona('Europe/Madrid'), ['candado', 'candado']);
  assert.deepEqual(enZona('America/Los_Angeles'), ['aviso', 'aviso']);
  assert.deepEqual(enZona('UTC'), ['aviso', 'candado']);
});

test('modoEfectivo: despliegue por ámbito', () => {
  const ahora = dia(2026, 11, 24);
  const modo = (despliegue, proyectoId) => modoEfectivo({ despliegue }, { env: {}, ahora, proyectoId });
  const porProyecto = [regla('2026-11-22', 'aviso'), regla('2026-11-23', 'candado', ['acme', 'tienda-demo'])];
  assert.equal(modo(porProyecto, 'acme'), 'candado');
  assert.equal(modo(porProyecto, 'tienda-demo'), 'candado');
  assert.equal(modo(porProyecto, 'panel-ejemplo'), 'aviso');
  // Un proyecto desconocido solo casa con «todo».
  for (const desconocido of [null, undefined, '', '   ', 7, {}, ['acme']]) assert.equal(modo(porProyecto, desconocido), 'aviso');
  // Los ids se comparan sin mayúsculas, acentos ni separadores.
  assert.equal(modo(porProyecto, 'ACME'), 'candado');
  assert.equal(modo(porProyecto, 'Tienda Demo'), 'candado');
  assert.equal(modo([regla('2026-11-23', 'candado', ['Señalización Norte'])], 'senalizacion-norte'), 'candado');

  // La más reciente gana aunque sea menos específica.
  assert.equal(modo([regla('2026-11-22', 'candado', ['acme']), regla('2026-11-23', 'aviso')], 'acme'), 'aviso');
  // A igualdad de fecha gana la que nombra al proyecto, esté antes o después en la lista.
  const empate = [regla('2026-11-23', 'aviso'), regla('2026-11-23', 'candado', ['acme'])];
  for (const reglas of [empate, [...empate].reverse()]) {
    assert.equal(modo(reglas, 'acme'), 'candado');
    assert.equal(modo(reglas, 'tienda-demo'), 'aviso');
    assert.equal(modo(reglas, null), 'aviso');
  }
  // Empate total (misma fecha y mismo ámbito): vale la que está más abajo.
  assert.equal(modo([regla('2026-11-23', 'aviso'), regla('2026-11-23', 'candado')], 'acme'), 'candado');
  assert.equal(modo([regla('2026-11-23', 'candado'), regla('2026-11-23', 'aviso')], 'acme'), 'aviso');
  assert.equal(modo([regla('2026-11-23', 'off', ['acme']), regla('2026-11-23', 'candado', ['acme'])], 'acme'), 'candado');

  // Un id suelto vale por una lista; una lista vacía no nombra a nadie; ['todo'] es el proyecto «todo».
  assert.equal(modo([regla('2026-11-23', 'candado', 'acme')], 'acme'), 'candado');
  assert.equal(modo([regla('2026-11-23', 'candado', 'acme')], 'tienda-demo'), 'aviso');
  assert.equal(modo([regla('2026-11-23', 'candado', [])], 'acme'), 'aviso');
  assert.equal(modo([regla('2026-11-23', 'candado', ['todo'])], 'acme'), 'aviso');
  assert.equal(modo([regla('2026-11-23', 'candado', ' TODO ')], 'acme'), 'candado');
});

test('modoEfectivo: las reglas inválidas se ignoran', () => {
  const ahora = dia(2026, 12, 31);
  const invalidas = [
    regla('2026-13-01', 'candado'), regla('2026-02-30', 'candado'), regla('2026-11-31', 'candado'), regla('25-11-2026', 'candado'),
    regla('2026-11-25T00:00:00Z', 'candado'), regla('mañana', 'candado'), regla(20261125, 'candado'), regla(null, 'candado'),
    regla(undefined, 'candado'), regla('', 'candado'), regla('0026-11-25', 'candado'),
    regla('2026-11-25', 'bloqueo'), regla('2026-11-25', null), regla('2026-11-25', 'auto'),
    { desde: '2026-11-25', modo: 'candado' }, regla('2026-11-25', 'candado', 7), regla('2026-11-25', 'candado', { acme: true }),
    null, undefined, 'candado', 7, [], [regla('2026-11-25', 'candado')],
  ];
  for (const invalida of invalidas) {
    assert.equal(modoEfectivo({ despliegue: [invalida] }, { env: {}, ahora, proyectoId: 'acme' }), 'aviso', JSON.stringify(invalida));
  }
  // Una válida entre todas las inválidas sigue contando.
  assert.equal(modoEfectivo({ despliegue: [...invalidas, regla('2026-11-25', 'candado'), ...invalidas] }, { env: {}, ahora }), 'candado');
  // Un año bisiesto de verdad sí vale.
  assert.equal(modoEfectivo({ despliegue: [regla('2028-02-29', 'candado')] }, { env: {}, ahora: dia(2028, 3, 1) }), 'candado');
  for (const despliegue of ['candado', 7, { 0: regla('2026-11-25', 'candado') }, null]) {
    assert.equal(modoEfectivo({ despliegue }, { env: {}, ahora }), 'aviso');
  }
});

test('modoEfectivo: nunca lanza con argumentos basura', () => {
  const llamadas = [
    () => modoEfectivo(),
    () => modoEfectivo(null),
    () => modoEfectivo(undefined, null),
    () => modoEfectivo('candado', 7),
    () => modoEfectivo([], 'x'),
    () => modoEfectivo({ interruptor: {}, despliegue: 'x' }, { ahora: 'nunca', env: null, proyectoId: {} }),
    () => modoEfectivo({ despliegue: [{ desde: {}, modo: [], ambito: [null, 7, {}] }] }, { env: 7 }),
  ];
  conEntorno({ OPENBRAIN_NORMA: undefined }, () => {
    for (const llamada of llamadas) assert.equal(llamada(), 'aviso');
  });
});

// ── slugProyecto ─────────────────────────────────────────────────────────────

test('slugProyecto: minúsculas, sin acentos, solo [a-z0-9-] y sin guiones en los bordes', () => {
  const casos = [
    ['Tienda Demo', 'tienda-demo'], ['  Panel_Ejemplo v2  ', 'panel-ejemplo-v2'], ['Ñandú Çedilla Über', 'nandu-cedilla-uber'],
    ['acme.com/web', 'acme-com-web'], ['--acme--', 'acme'], ['ACME', 'acme'], ['a', 'a'], ['Café de señalización', 'cafe-de-senalizacion'],
    ['¡¡Hola!! ¿qué tal?', 'hola-que-tal'], ['acme   ---   web', 'acme-web'], [42, '42'], [-3.5, '3-5'], ['日本語 acme', 'acme'],
  ];
  for (const [texto, esperado] of casos) assert.equal(slugProyecto(texto), esperado, String(texto));
  for (const vacio of ['', '   ', '¡¡¡!!!', '日本語', '---', null, undefined, {}, [], ['acme'], NaN, Infinity, true, () => 'acme']) {
    assert.equal(slugProyecto(vacio), '', String(vacio));
  }
});

test('slugProyecto: como mucho 40 caracteres y nunca acaba en guion', () => {
  assert.equal(slugProyecto('a'.repeat(100)), 'a'.repeat(40));
  assert.equal(slugProyecto('palabra '.repeat(20)), 'palabra-palabra-palabra-palabra-palabra'); // el corte caía en un guion
  assert.equal(slugProyecto(`${'x'.repeat(39)} y`), `${'x'.repeat(39)}`);
  assert.equal(slugProyecto(`${'x'.repeat(38)} yz`), `${'x'.repeat(38)}-y`);
  // Un texto descomunal no lanza ni tarda: solo se mira el principio.
  assert.equal(slugProyecto('Acme '.repeat(1000000)).length <= 40, true);
});

test('slugProyecto: cualquier texto da un slug bien formado y repetirlo no lo cambia', () => {
  const alfabeto = [...'abcXYZ019 -_./\\áÉñÜç¡?()[]{}\'"\t\n', '😀', '日', '́', '​'];
  let semilla = 20261122;
  const azar = () => { semilla = (semilla * 1103515245 + 12345) % 2147483648; return semilla / 2147483648; };
  for (let i = 0; i < 500; i++) {
    const largo = Math.floor(azar() * 70);
    let texto = '';
    for (let j = 0; j < largo; j++) texto += alfabeto[Math.floor(azar() * alfabeto.length)];
    const slug = slugProyecto(texto);
    assert.match(slug, /^$|^[a-z0-9]+(?:-[a-z0-9]+)*$/, JSON.stringify(texto));
    assert.ok(slug.length <= 40, JSON.stringify(texto));
    assert.equal(slugProyecto(slug), slug, JSON.stringify(texto));
  }
});

// ── resolverProyecto ─────────────────────────────────────────────────────────

const PROYECTOS = [
  { id: 'acme', nombre: 'Acme', hub: 'demo', carpetas: ['/srv/trabajo/acme'], alias: ['la-acme', 'Acme Corp'], maestro: 'demo-acme-maestro' },
  { id: 'acme-web', nombre: 'Web de Acme', hub: 'demo', carpetas: ['/srv/trabajo/acme/web'], alias: [], maestro: null },
  { id: 'tienda-demo', nombre: 'Tienda Demo', hub: 'tiendas', carpetas: ['/srv/PROYECTOS /Tienda Demo', '/srv/otra copia/tienda/'], alias: ['td'], maestro: 'tiendas-maestro' },
  { id: 'panel-ejemplo', nombre: 'Panel de Señalización', hub: 'paneles', carpetas: ['/srv/trabajo/señalización'], alias: ['el panel'], maestro: null },
];
const CONFIG = { proyectos: PROYECTOS };
const ACME = { id: 'acme', nombre: 'Acme', hub: 'demo', maestro: 'demo-acme-maestro', conocido: true };
const idDe = (opciones, config = CONFIG) => resolverProyecto(config, opciones).id;
const desconocido = (id, nombre = id) => ({ id, nombre, hub: null, maestro: null, conocido: false });

test('resolverProyecto: por carpeta gana el prefijo más largo, por segmentos', () => {
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/trabajo/acme' }), ACME);
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/trabajo/acme/lib/norma' }), ACME);
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/trabajo/acme/web' }), { id: 'acme-web', nombre: 'Web de Acme', hub: 'demo', maestro: null, conocido: true });
  assert.equal(idDe({ carpeta: '/srv/trabajo/acme/web/src/app' }), 'acme-web');
  // «/a/b» es prefijo de «/a/b/c», pero no de «/a/bc».
  assert.equal(idDe({ carpeta: '/srv/trabajo/acme/webs' }), 'acme');
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/trabajo/acmecorp' }), desconocido('acmecorp'));
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/trabajo/acme-web' }), desconocido('acme-web'));
  // La carpeta de arriba no es del proyecto.
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/trabajo' }), desconocido('trabajo'));
  // El orden de los proyectos en la lista no cambia el resultado.
  const alReves = { proyectos: [...PROYECTOS].reverse() };
  assert.equal(idDe({ carpeta: '/srv/trabajo/acme/web/src' }, alReves), 'acme-web');
  assert.equal(idDe({ carpeta: '/srv/trabajo/acme/src' }, alReves), 'acme');
  // Varias carpetas para un mismo proyecto.
  assert.equal(idDe({ carpeta: '/srv/otra copia/tienda/assets' }), 'tienda-demo');
});

test('resolverProyecto: barras finales, «//» y «..» no cambian el resultado', () => {
  for (const carpeta of ['/srv/trabajo/acme/', '/srv/trabajo/acme//', '/srv//trabajo/./acme', '/srv/trabajo/otro/../acme/lib', '/srv/trabajo/acme/web/..']) {
    assert.equal(idDe({ carpeta }), 'acme', carpeta);
  }
  assert.equal(idDe({ carpeta: '/srv/otra copia/tienda' }), 'tienda-demo', 'la carpeta del proyecto lleva barra final en la configuración');
  assert.equal(idDe({ carpeta: '/srv/trabajo/acme/../acmecorp' }), 'acmecorp');
});

test('resolverProyecto: en un worktree de Claude Code cuenta la raíz del proyecto', () => {
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/trabajo/acme/.claude/worktrees/rama-azul-1a2b3c' }), ACME);
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/trabajo/acme/.claude/worktrees/rama-azul-1a2b3c/lib/norma' }), ACME);
  assert.equal(idDe({ carpeta: '/srv/PROYECTOS /Tienda Demo/.claude/worktrees/rama-1/' }), 'tienda-demo');
  // Proyecto sin configurar: el nombre sale de la raíz, no del nombre aleatorio del worktree.
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/otros/Proyecto Nuevo/.claude/worktrees/rama-1/src' }), desconocido('proyecto-nuevo', 'Proyecto Nuevo'));
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/otros/cosa/.claude/worktrees/rama-1' }), desconocido('cosa'));
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/otros/cosa/.claude/worktrees' }), desconocido('cosa'));
  // Solo cuenta la carpeta «.claude/worktrees» exacta.
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/otros/cosa/.claude/worktreesX/rama' }), desconocido('rama'));
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/otros/cosa/x.claude/worktrees/rama' }), desconocido('rama'));
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/.claude/worktrees/rama' }), desconocido('sin-proyecto'));
});

test('resolverProyecto: rutas con espacios y acentos (NFC y NFD)', () => {
  assert.equal(idDe({ carpeta: '/srv/PROYECTOS /Tienda Demo/src' }), 'tienda-demo');
  assert.equal(idDe({ carpeta: '/srv/PROYECTOS/Tienda Demo/src' }), 'src', 'sin el espacio es otra carpeta');
  assert.equal(idDe({ carpeta: '/srv/PROYECTOS /Tienda Demos' }), 'tienda-demos');
  // macOS puede entregar los acentos descompuestos (NFD); la configuración suele estar en NFC.
  const nfc = '/srv/trabajo/señalización/planos';
  const nfd = nfc.normalize('NFD');
  assert.notEqual(nfc, nfd);
  assert.equal(idDe({ carpeta: nfc }), 'panel-ejemplo');
  assert.equal(idDe({ carpeta: nfd }), 'panel-ejemplo');
  const configEnNfd = { proyectos: [{ id: 'panel-ejemplo', carpetas: ['/srv/trabajo/señalización'.normalize('NFD')] }] };
  assert.equal(idDe({ carpeta: nfc }, configEnNfd), 'panel-ejemplo');
  assert.equal(idDe({ carpeta: nfd }, configEnNfd), 'panel-ejemplo');
  // Una carpeta que acaba en espacio: el espacio forma parte del prefijo.
  const conPadre = { proyectos: [...PROYECTOS, { id: 'todos', carpetas: ['/srv/PROYECTOS '] }] };
  assert.equal(idDe({ carpeta: '/srv/PROYECTOS /otro proyecto' }, conPadre), 'todos');
  assert.equal(idDe({ carpeta: '/srv/PROYECTOS /Tienda Demo/src' }, conPadre), 'tienda-demo');
  assert.equal(idDe({ carpeta: '/srv/PROYECTOS/otro proyecto' }, conPadre), 'otro-proyecto');
});

test('resolverProyecto: mayúsculas de la ruta — primero exactas y, si nada casa, sin distinguirlas', () => {
  assert.equal(idDe({ carpeta: '/SRV/Trabajo/ACME/lib' }), 'acme');
  assert.equal(idDe({ carpeta: '/srv/proyectos /tienda demo' }), 'tienda-demo');
  const dos = { proyectos: [{ id: 'con-mayuscula', carpetas: ['/srv/caso/Proyecto'] }, { id: 'con-minuscula', carpetas: ['/srv/caso/proyecto'] }] };
  assert.equal(idDe({ carpeta: '/srv/caso/Proyecto/src' }, dos), 'con-mayuscula');
  assert.equal(idDe({ carpeta: '/srv/caso/proyecto/src' }, dos), 'con-minuscula');
});

test('resolverProyecto: «~» en las carpetas de norma.json es la carpeta personal', () => {
  const config = { proyectos: [{ id: 'acme', carpetas: ['~/carpeta-inventada-acme'] }, { id: 'casa', carpetas: ['~'] }] };
  assert.equal(idDe({ carpeta: path.join(os.homedir(), 'carpeta-inventada-acme', 'src') }, config), 'acme');
  assert.equal(idDe({ carpeta: path.join(os.homedir(), 'otra-carpeta') }, config), 'casa');
  assert.equal(idDe({ carpeta: `${os.homedir()}-vecino` }, config), slugProyecto(`${path.basename(os.homedir())}-vecino`));
});

test('resolverProyecto: por nombre casa con id, nombre o alias, sin mayúsculas ni acentos', () => {
  for (const nombre of ['acme', 'ACME', '  Acme  ', 'la-acme', 'LA ACME', 'la_acme', 'acme corp', 'Acme-Corp']) {
    assert.deepEqual(resolverProyecto(CONFIG, { nombre }), ACME, nombre);
  }
  for (const nombre of ['tienda-demo', 'Tienda Demo', 'TIENDA_DEMO', 'tiénda démo', 'td', 'TD']) assert.equal(idDe({ nombre }), 'tienda-demo', nombre);
  for (const nombre of ['panel-ejemplo', 'Panel de Señalización', 'panel de senalizacion', 'Panel de Señalización'.normalize('NFD'), 'El Panel']) {
    assert.equal(idDe({ nombre }), 'panel-ejemplo', nombre);
  }
  assert.equal(idDe({ nombre: 'web de acme' }), 'acme-web');
  // El id manda sobre el nombre de otro proyecto, y el nombre sobre un alias.
  const cruzados = { proyectos: [{ id: 'uno', nombre: 'tres', alias: ['dos'] }, { id: 'dos', alias: ['tres'] }, { id: 'tres-b', alias: ['uno'] }] };
  assert.equal(idDe({ nombre: 'dos' }, cruzados), 'dos');
  assert.equal(idDe({ nombre: 'tres' }, cruzados), 'uno');
  assert.equal(idDe({ nombre: 'uno' }, cruzados), 'uno');
  // Nombres largos que solo se distinguen pasado el carácter 40 no se confunden.
  const largos = { proyectos: [{ id: 'a', alias: [`${'migracion-'.repeat(5)}v1`] }, { id: 'b', alias: [`${'migracion-'.repeat(5)}v2`] }] };
  assert.equal(idDe({ nombre: `${'migracion-'.repeat(5)}v2` }, largos), 'b');
  // Un nombre en otro alfabeto casa consigo mismo y con nada más.
  const otroAlfabeto = { proyectos: [{ id: 'jp', nombre: '日本語' }, { id: 'ru', nombre: 'проект' }] };
  assert.equal(idDe({ nombre: 'проект' }, otroAlfabeto), 'ru');
  assert.equal(idDe({ nombre: '日本語' }, otroAlfabeto), 'jp');
  assert.deepEqual(resolverProyecto(otroAlfabeto, { nombre: '中文' }), desconocido('sin-proyecto', '中文'));
});

test('resolverProyecto: el nombre de un hub vale como proyecto', () => {
  assert.deepEqual(resolverProyecto(CONFIG, { nombre: 'demo' }), { id: 'demo', nombre: 'demo', hub: 'demo', maestro: null, conocido: true });
  assert.deepEqual(resolverProyecto(CONFIG, { nombre: ' TIENDAS ' }), { id: 'tiendas', nombre: 'tiendas', hub: 'tiendas', maestro: null, conocido: true });
  // Si hay un proyecto que se llama igual que un hub, gana el proyecto.
  const config = { proyectos: [{ id: 'acme', hub: 'demo' }, { id: 'demo', hub: 'otro-hub', maestro: 'otro-maestro' }] };
  assert.deepEqual(resolverProyecto(config, { nombre: 'Demo' }), { id: 'demo', nombre: 'demo', hub: 'otro-hub', maestro: 'otro-maestro', conocido: true });
  // El hub se devuelve en minúsculas, como se compara en el resto del Brain.
  assert.equal(resolverProyecto({ proyectos: [{ id: 'acme', hub: ' Demo ' }] }, { nombre: 'acme' }).hub, 'demo');
});

test('resolverProyecto: si llegan nombre y carpeta, manda el nombre', () => {
  assert.equal(idDe({ carpeta: '/srv/trabajo/acme', nombre: 'tienda-demo' }), 'tienda-demo');
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/trabajo/acme', nombre: 'no-existe' }), desconocido('no-existe'));
  // Un nombre vacío o que no es texto es como no dar nombre.
  for (const nombre of ['', '   ', null, undefined, 7, {}, ['acme-web']]) assert.equal(idDe({ carpeta: '/srv/trabajo/acme', nombre }), 'acme', String(nombre));
});

test('resolverProyecto: sin coincidencia devuelve un proyecto desconocido con su slug', () => {
  assert.deepEqual(resolverProyecto(CONFIG, { nombre: ' Proyecto Nuevo ¡Ya! ' }), desconocido('proyecto-nuevo-ya', 'Proyecto Nuevo ¡Ya!'));
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: '/srv/otros/Cosa Rara' }), desconocido('cosa-rara', 'Cosa Rara'));
  assert.deepEqual(resolverProyecto(CONFIG, { nombre: '¡¡¡' }), desconocido('sin-proyecto', '¡¡¡'));
  for (const opciones of [undefined, null, {}, { carpeta: '' }, { carpeta: '/' }, { carpeta: 7 }, { carpeta: null, nombre: null }]) {
    assert.deepEqual(resolverProyecto(CONFIG, opciones), desconocido('sin-proyecto'), JSON.stringify(opciones));
  }
  assert.deepEqual(resolverProyecto(CONFIG, { carpeta: 'relativa/acme' }), desconocido('acme'));
  // Sin proyectos configurados, todo es desconocido pero con un id utilizable.
  assert.deepEqual(resolverProyecto(CONFIG_POR_DEFECTO, { carpeta: '/srv/trabajo/acme' }), desconocido('acme'));
});

test('resolverProyecto: nunca lanza con configuraciones o argumentos basura', () => {
  const configs = [undefined, null, 'x', 7, [], {}, { proyectos: 'acme' }, { proyectos: { id: 'acme' } },
    { proyectos: [null, 7, 'acme', [], { id: 5 }, { id: '' }, { carpetas: ['/srv/trabajo/acme'] }, { id: 'ok', carpetas: [null, 5, {}, '', 'relativa'], alias: [null, {}, 3], hub: {}, nombre: [], maestro: 9 }] }];
  const opciones = [undefined, null, 'x', 7, {}, { carpeta: 12, nombre: {} }, { carpeta: '/srv/trabajo/acme' }, { nombre: 'ok' },
    { carpeta: `/${'a/'.repeat(5000)}` }, { nombre: 'n'.repeat(100000) }, { carpeta: '\u0000' }];
  for (const config of configs) {
    for (const opcion of opciones) {
      const ficha = resolverProyecto(config, opcion);
      assert.deepEqual(Object.keys(ficha), CLAVES_DE_PROYECTO);
      assert.equal(typeof ficha.id, 'string');
      assert.ok(ficha.id.length > 0);
      assert.equal(typeof ficha.conocido, 'boolean');
    }
  }
  // El proyecto sin «id» no cuenta aunque su carpeta case; el que tiene campos raros, sí.
  const ultima = configs[configs.length - 1];
  assert.equal(resolverProyecto(ultima, { carpeta: '/srv/trabajo/acme' }).conocido, false);
  assert.deepEqual(resolverProyecto(ultima, { nombre: 'OK' }), { id: 'ok', nombre: 'ok', hub: null, maestro: null, conocido: true });
});

// ── hubsConocidos ────────────────────────────────────────────────────────────

test('hubsConocidos: lista única, en minúsculas y en orden de aparición', () => {
  assert.deepEqual(hubsConocidos(CONFIG), ['demo', 'tiendas', 'paneles']);
  assert.deepEqual(hubsConocidos({ proyectos: [{ id: 'a', hub: 'Demo ' }, { id: 'b', hub: 'demo' }, { hub: 'tiendas' }, { id: 'c', hub: null }, { id: 'd' }, { id: 'e', hub: 7 }, { id: 'f', hub: '  ' }, 'x', null] }), ['demo', 'tiendas']);
  for (const basura of [undefined, null, 'x', 7, [], {}, { proyectos: 'demo' }, { proyectos: [] }]) assert.deepEqual(hubsConocidos(basura), []);
  assert.deepEqual(hubsConocidos(CONFIG_POR_DEFECTO), []);
});

// ── De punta a punta y rendimiento ───────────────────────────────────────────

test('de norma.json al modo: cargar, resolver el proyecto por su carpeta y aplicar el despliegue', () => {
  const raiz = path.join(TMP, 'PROYECTOS ', 'tienda-demo');
  const ruta = escribeNorma({
    despliegue: [regla('2026-11-22', 'aviso'), regla('2026-11-25', 'candado', ['tienda-demo']), regla('2026-12-01', 'candado')],
    proyectos: [{ id: 'tienda-demo', nombre: 'Tienda Demo', hub: 'tiendas', carpetas: [raiz], maestro: 'tiendas-maestro' }],
  });
  const config = cargarConfig({ ruta });
  assert.equal('_descartes' in config, false);
  const enWorktree = resolverProyecto(config, { carpeta: path.join(raiz, '.claude', 'worktrees', 'rama-azul-1a2b3c', 'lib') });
  assert.deepEqual(enWorktree, { id: 'tienda-demo', nombre: 'Tienda Demo', hub: 'tiendas', maestro: 'tiendas-maestro', conocido: true });
  const fuera = resolverProyecto(config, { carpeta: path.join(TMP, 'PROYECTOS ', 'panel-ejemplo') });
  assert.equal(fuera.conocido, false);
  const modo = (proyecto, ahora) => modoEfectivo(config, { env: {}, ahora, proyectoId: proyecto.conocido ? proyecto.id : null });
  assert.equal(modo(enWorktree, dia(2026, 11, 24)), 'aviso');
  assert.equal(modo(enWorktree, dia(2026, 11, 26)), 'candado', 'el candado llega antes al proyecto piloto');
  assert.equal(modo(fuera, dia(2026, 11, 26)), 'aviso');
  assert.equal(modo(fuera, dia(2026, 12, 1)), 'candado', 'y después a todos');
  assert.deepEqual(hubsConocidos(config), ['tiendas']);
});

test('rendimiento: cargarConfig con caché cuesta mucho menos de 2 ms', (t) => {
  const proyectos = Array.from({ length: 15 }, (_, i) => ({
    id: `proyecto-${i}`, nombre: `Proyecto ${i}`, hub: `hub-${i % 4}`, carpetas: [`/srv/trabajo/proyecto-${i}`, `/srv/copias/proyecto-${i}`], alias: [`p${i}`], maestro: `maestro-${i}`,
  }));
  const ruta = escribeNorma({ despliegue: [regla('2026-11-22', 'aviso'), regla('2026-11-25', 'candado', ['proyecto-3'])], proyectos });
  const mediana = (fn, veces = 400) => {
    const tiempos = [];
    for (let i = 0; i < veces; i++) { const t0 = performance.now(); fn(); tiempos.push(performance.now() - t0); }
    return tiempos.sort((a, b) => a - b)[Math.floor(veces / 2)];
  };
  cargarConfig({ ruta });
  const conCache = mediana(() => cargarConfig({ ruta }));
  const sinCache = mediana(() => cargarConfig({ ruta, usarCache: false }));
  const config = cargarConfig({ ruta });
  const resolver = mediana(() => resolverProyecto(config, { carpeta: '/srv/trabajo/proyecto-14/.claude/worktrees/rama/lib' }));
  const modo = mediana(() => modoEfectivo(config, { env: {}, proyectoId: 'proyecto-3' }));
  t.diagnostic(`medianas: cargarConfig con caché ${conCache.toFixed(4)} ms · sin caché ${sinCache.toFixed(4)} ms · resolverProyecto ${resolver.toFixed(4)} ms · modoEfectivo ${modo.toFixed(4)} ms`);
  assert.ok(conCache < 2, `cargarConfig con caché: ${conCache} ms`);
  assert.ok(sinCache < 5, `cargarConfig sin caché: ${sinCache} ms`);
  assert.ok(resolver < 2, `resolverProyecto: ${resolver} ms`);
  assert.ok(modo < 2, `modoEfectivo: ${modo} ms`);
});
