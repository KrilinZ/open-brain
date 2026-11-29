// Tests de lib/norma/estado.mjs: el estado por sesión con el que los hooks de «la norma»
// recuerdan si se consultó el Brain y si hay cambios sin registrar. Fijan la escritura atómica,
// que nada lanza con datos corruptos y que un id de sesión raro no escribe fuera de su carpeta.
// Todo en carpetas temporales: nunca tocan ~/.openbrain.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  MAX_BYTES_AVISOS, MAX_BYTES_ERRORES, MAX_FICHEROS, VERSION_ESTADO, actualizarEstado, apuntar, estadoInicial,
  hayCambiosSinRegistrar, leerEstado, limpiarAntiguos, registrarAviso, registrarError, rutaEstado,
} from '../lib/norma/estado.mjs';

const MODULO = fileURLToPath(new URL('../lib/norma/estado.mjs', import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'norma-estado-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

// Red de seguridad: si algún test olvidara pasar `dir`, escribiría aquí y no en el almacén real.
const DIR_POR_ENTORNO = path.join(TMP, 'por-entorno');
process.env.OPENBRAIN_NORMA_DIR = DIR_POR_ENTORNO;

const SESION = '3f0c1b7e-1a2b-4c3d-8e9f-0123456789ab'; // lo que manda Claude Code: un UUID
const MINUTO = 60000;
const DIA = 86400000;
const AHORA = new Date('2026-11-22T12:00:00.000Z');
const ESTADO_VACIO = {
  v: 1, sessionId: SESION, creado: 'X', cwd: null, proyecto: null, lecturas: 0, primeraLectura: null, ultimaLectura: null,
  escrituras: 0, ultimoRegistro: null, ediciones: 0, ultimaEdicion: null, edicionesSinRegistrar: 0, ficheros: [],
  denegaciones: 0, bloqueosParar: 0, avisos: 0, titularesVistos: [], transcripcionRevisada: false,
};

let contador = 0;
const carpetaNueva = () => path.join(TMP, `caso-${++contador}`);
const sesiones = (dir) => path.join(dir, 'sesiones');
const listar = (carpeta) => (fs.existsSync(carpeta) ? fs.readdirSync(carpeta).sort() : []);
const enDisco = (dir, sessionId = SESION) => JSON.parse(fs.readFileSync(rutaEstado(sessionId, { dir }), 'utf-8'));
const lineas = (fichero) => fs.readFileSync(fichero, 'utf-8').split('\n').filter(Boolean);
const esRoot = () => process.getuid?.() === 0;

function escribeCrudo(dir, texto, sessionId = SESION) {
  fs.mkdirSync(sesiones(dir), { recursive: true });
  fs.writeFileSync(rutaEstado(sessionId, { dir }), texto);
}

function envejecer(fichero, ms, desde = Date.now()) {
  const fecha = new Date(desde - ms);
  fs.utimesSync(fichero, fecha, fecha);
}

function congelar(valor) {
  if (valor && typeof valor === 'object') Object.values(valor).forEach(congelar);
  return Object.freeze(valor);
}

// Lanza un proceso node con un guion ESM y espera a que termine.
function lanzar(guion, alAvanzar = () => {}) {
  return new Promise((resolve, reject) => {
    const hijo = spawn(process.execPath, ['--input-type=module', '-e', guion], { stdio: ['ignore', 'pipe', 'pipe'] });
    let salida = '';
    let errores = '';
    hijo.stdout.on('data', (trozo) => { salida += trozo; alAvanzar(); });
    hijo.stderr.on('data', (trozo) => { errores += trozo; });
    hijo.on('error', reject);
    hijo.on('close', (codigo) => (codigo === 0 ? resolve(salida) : reject(new Error(`el proceso salió con ${codigo}: ${errores}`))));
  });
}

const IMPORTAR = `import { actualizarEstado, apuntar } from ${JSON.stringify(pathToFileURL(MODULO).href)};`;

// ── rutaEstado ───────────────────────────────────────────────────────────────

test('rutaEstado: <dir>/sesiones/<id>.json, y sin `dir` en la carpeta de la norma', () => {
  assert.equal(rutaEstado(SESION, { dir: '/srv/acme/norma' }), `/srv/acme/norma/sesiones/${SESION}.json`);
  assert.equal(rutaEstado(SESION), path.join(DIR_POR_ENTORNO, 'sesiones', `${SESION}.json`));
  assert.equal(rutaEstado(SESION, {}), path.join(DIR_POR_ENTORNO, 'sesiones', `${SESION}.json`));
  assert.equal(rutaEstado(SESION, null), path.join(DIR_POR_ENTORNO, 'sesiones', `${SESION}.json`));
  // Se calcula en cada llamada: sigue al entorno.
  const previo = process.env.OPENBRAIN_NORMA_DIR;
  delete process.env.OPENBRAIN_NORMA_DIR;
  try {
    assert.equal(rutaEstado(SESION), path.join(os.homedir(), '.openbrain', 'norma', 'sesiones', `${SESION}.json`));
  } finally {
    process.env.OPENBRAIN_NORMA_DIR = previo;
  }
  // Los ids limpios se usan tal cual (hasta 80 caracteres).
  for (const id of ['abc', 'ABC_def-123', '_', '-', 'x'.repeat(80)]) {
    assert.equal(path.basename(rutaEstado(id, { dir: '/srv/n' })), `${id}.json`);
  }
});

test('rutaEstado: un id de sesión raro nunca sale de la carpeta', () => {
  const dir = '/srv/acme/norma';
  const raros = ['../../x', '', ' ', '.', '..', '/etc/passwd', 'a/b', 'a\\b', 'con espacio', 'ñandú', 'a.json', 'nul\u0000o', '%2e%2e', 'x'.repeat(81),
    'a'.repeat(500), 'a'.repeat(501), null, undefined, 42, 0, true, {}, [], ['a'], { id: 'x' }, Symbol('sesion'), 10n, Object.create(null), () => 'x', NaN];
  const vistos = new Map();
  for (const raro of raros) {
    const ruta = rutaEstado(raro, { dir });
    assert.equal(path.dirname(ruta), path.join(dir, 'sesiones'), String(typeof raro));
    assert.match(path.basename(ruta), /^x-[0-9a-f]{16}\.json$/);
    assert.equal(rutaEstado(raro, { dir }), ruta, 'siempre la misma ruta para el mismo id');
    vistos.set(ruta, [...(vistos.get(ruta) ?? []), raro]);
  }
  // No se «limpian»: dos ids distintos no acaban en el mismo fichero (salvo {} y un objeto sin
  // prototipo, que son el mismo valor vacío).
  assert.equal(vistos.size, raros.length - 1);
  assert.notEqual(rutaEstado('../../x', { dir }), rutaEstado('x', { dir }));
  assert.equal(path.basename(rutaEstado('x', { dir })), 'x.json');
  assert.notEqual(rutaEstado(null, { dir }), rutaEstado('null', { dir }));
});

// ── estadoInicial ────────────────────────────────────────────────────────────

test('estadoInicial: forma exacta, `base` por encima y listas propias', () => {
  const estado = estadoInicial(SESION);
  assert.deepEqual({ ...estado, creado: 'X' }, ESTADO_VACIO);
  assert.deepEqual(Object.keys(estado), Object.keys(ESTADO_VACIO));
  assert.equal(VERSION_ESTADO, 1);
  assert.equal(new Date(estado.creado).toISOString(), estado.creado);
  assert.ok(Math.abs(Date.parse(estado.creado) - Date.now()) < 5000);

  const conBase = estadoInicial(SESION, { cwd: '/srv/trabajo/acme', proyecto: 'acme', lecturas: 2, propio: true });
  assert.deepEqual({ ...conBase, creado: 'X' }, { ...ESTADO_VACIO, cwd: '/srv/trabajo/acme', proyecto: 'acme', lecturas: 2, propio: true });

  const otro = estadoInicial(SESION);
  assert.notEqual(estado.ficheros, otro.ficheros);
  assert.notEqual(estado.titularesVistos, otro.titularesVistos);
  for (const basura of [null, undefined, 'x', 7, [], ['a']]) assert.deepEqual({ ...estadoInicial(SESION, basura), creado: 'X' }, ESTADO_VACIO);
  assert.equal(estadoInicial(null).sessionId, null);
  assert.equal(estadoInicial(undefined).sessionId, null);
  assert.equal(estadoInicial('a'.repeat(500)).sessionId.length, 200);
});

// ── leerEstado ───────────────────────────────────────────────────────────────

test('leerEstado: null si no hay estado, si está corrupto o si no es un objeto', () => {
  const dir = carpetaNueva();
  assert.equal(leerEstado(SESION, { dir }), null, 'sin carpeta');
  fs.mkdirSync(sesiones(dir), { recursive: true });
  assert.equal(leerEstado(SESION, { dir }), null, 'sin fichero');
  for (const corrupto of ['{ "lecturas": 3, ', '', '   ', '[1,2]', '"texto"', 'null', '7', 'lecturas=3', '\u0000\u0000\u0000']) {
    escribeCrudo(dir, corrupto);
    assert.equal(leerEstado(SESION, { dir }), null, JSON.stringify(corrupto));
  }
  // Algo enorme en su sitio no es un estado: ni se lee.
  escribeCrudo(dir, JSON.stringify({ lecturas: 3, relleno: 'x'.repeat(1024 * 1024 + 10) }));
  assert.equal(leerEstado(SESION, { dir }), null);
  // Una carpeta donde debería haber un fichero.
  fs.rmSync(rutaEstado(SESION, { dir }));
  fs.mkdirSync(rutaEstado(SESION, { dir }));
  assert.equal(leerEstado(SESION, { dir }), null);
  // Argumentos basura.
  for (const id of ['../../x', '', null, undefined, 7, {}]) assert.equal(leerEstado(id, { dir }), null);
  assert.equal(leerEstado(SESION), null);
  assert.equal(leerEstado(SESION, null), null);
  assert.equal(leerEstado(SESION, { dir: path.join(dir, 'sesiones', 'no', 'existe') }), null);
});

test('leerEstado: arregla los tipos de lo que conoce y respeta lo que no', () => {
  const dir = carpetaNueva();
  escribeCrudo(dir, JSON.stringify({
    sessionId: 7, lecturas: 'muchas', escrituras: null, ediciones: -3, edicionesSinRegistrar: 2.9, denegaciones: Infinity,
    primeraLectura: 12345, ultimoRegistro: 'ayer por la tarde', ultimaEdicion: '2026-11-22T10:00:00.000Z',
    ficheros: 'ninguno', titularesVistos: { a: 1 }, propio: { de: 'otro módulo' }, _noGuardado: true,
  }));
  const estado = leerEstado(SESION, { dir });
  assert.deepEqual({ ...estado, creado: 'X' }, {
    ...ESTADO_VACIO, sessionId: null, edicionesSinRegistrar: 2, ultimaEdicion: '2026-11-22T10:00:00.000Z', propio: { de: 'otro módulo' },
  });
  // Un estado mínimo sale completo.
  escribeCrudo(dir, '{}');
  assert.deepEqual({ ...leerEstado(SESION, { dir }), creado: 'X' }, { ...ESTADO_VACIO, sessionId: null });
  // Las listas se acotan aunque el fichero traiga más.
  escribeCrudo(dir, JSON.stringify({ ficheros: Array.from({ length: 80 }, (_, i) => `/srv/acme/f${i}.js`).concat([7, null, '']) }));
  const acotado = leerEstado(SESION, { dir });
  assert.equal(acotado.ficheros.length, MAX_FICHEROS);
  assert.equal(acotado.ficheros.at(-1), '/srv/acme/f79.js');
});

// ── actualizarEstado ─────────────────────────────────────────────────────────

test('actualizarEstado: crea con la base, aplica el mutador y lo deja en disco', () => {
  const dir = carpetaNueva();
  const primero = actualizarEstado(SESION, (estado) => { estado.lecturas += 1; }, { dir, base: { cwd: '/srv/trabajo/acme', proyecto: 'acme' } });
  assert.deepEqual({ ...primero, creado: 'X' }, { ...ESTADO_VACIO, cwd: '/srv/trabajo/acme', proyecto: 'acme', lecturas: 1 });
  assert.equal('_noGuardado' in primero, false);
  assert.deepEqual(enDisco(dir), primero);
  assert.deepEqual(leerEstado(SESION, { dir }), primero);

  // El mutador también puede devolver un estado nuevo; la base ya solo cuenta al crear.
  const segundo = actualizarEstado(SESION, (estado) => ({ ...estado, denegaciones: 4 }), { dir, base: { cwd: '/otra', lecturas: 50 } });
  assert.deepEqual(segundo, { ...primero, denegaciones: 4 });
  assert.deepEqual(enDisco(dir), segundo);

  // Si devuelve algo que no es un estado, vale lo que haya modificado.
  for (const devuelto of [undefined, null, 7, 'texto', true, [1, 2]]) {
    const estado = actualizarEstado(SESION, (e) => { e.avisos += 1; return devuelto; }, { dir });
    assert.equal(estado.denegaciones, 4);
    assert.deepEqual(enDisco(dir), estado);
  }
  assert.equal(enDisco(dir).avisos, 6);
  assert.equal(enDisco(dir).creado, primero.creado, 'la fecha de creación no cambia');

  // Sin mutador, o con algo que no es una función, deja el estado como está (y lo crea si falta).
  for (const noFuncion of [undefined, null, 'x', {}]) assert.deepEqual(actualizarEstado(SESION, noFuncion, { dir }), enDisco(dir));
  const nueva = actualizarEstado('sesion-nueva', undefined, { dir });
  assert.deepEqual(enDisco(dir, 'sesion-nueva'), nueva);
  assert.equal(nueva.sessionId, 'sesion-nueva');
});

test('actualizarEstado: devuelve lo que queda guardado, sin marcas ni valores que JSON no admite', () => {
  const dir = carpetaNueva();
  const estado = actualizarEstado(SESION, (e) => {
    e.propio = { fecha: new Date(0), nada: undefined, lista: [1, undefined] };
    e._marca = 'del momento';
    e.lecturas = 'tres';
    e.titularesVistos = Array.from({ length: 400 }, (_, i) => `ki-${i}`);
  }, { dir, base: { _noGuardado: true, _error: 'viejo' } });
  assert.deepEqual(estado.propio, { fecha: '1970-01-01T00:00:00.000Z', lista: [1, null] });
  assert.equal('_marca' in estado, false);
  assert.equal('_noGuardado' in estado, false);
  assert.equal('_error' in estado, false);
  assert.equal(estado.lecturas, 0, 'un contador que no es un número vuelve a cero');
  assert.equal(estado.titularesVistos.length, 300);
  assert.equal(estado.titularesVistos.at(-1), 'ki-399');
  assert.deepEqual(enDisco(dir), estado);
  assert.equal(fs.readFileSync(rutaEstado(SESION, { dir }), 'utf-8').includes('_marca'), false);
});

test('actualizarEstado: escritura atómica — cada guardado es un fichero nuevo y no deja restos', () => {
  const dir = carpetaNueva();
  const inodos = new Set();
  for (let i = 1; i <= 40; i++) {
    const estado = actualizarEstado(SESION, (e) => apuntar(e, { tipo: 'edicion', via: 'Edit', fichero: `/srv/acme/f${i}.js` }), { dir });
    assert.equal(estado.ediciones, i);
    // Sustituir con rename deja siempre un JSON entero en la ruta, y nada más en la carpeta.
    assert.equal(enDisco(dir).ediciones, i);
    assert.deepEqual(listar(sesiones(dir)), [`${SESION}.json`]);
    inodos.add(fs.statSync(rutaEstado(SESION, { dir })).ino);
  }
  assert.ok(inodos.size > 1, 'se sustituye el fichero; no se reescribe encima del que ya hay');
  assert.equal(fs.statSync(rutaEstado(SESION, { dir })).mode & 0o077, 0, 'el estado solo lo lee su dueño');
});

test('actualizarEstado: quien lee mientras otro proceso escribe nunca ve un JSON a medias', async () => {
  const dir = carpetaNueva();
  const VUELTAS = 300;
  // Estado grande a propósito: con una escritura que no fuera atómica, la ventana sería amplia.
  const guion = `${IMPORTAR}
    const relleno = 'x'.repeat(300000);
    for (let i = 1; i <= ${VUELTAS}; i++) {
      actualizarEstado(${JSON.stringify(SESION)}, (e) => { e.vuelta = i; e.relleno = relleno; }, { dir: ${JSON.stringify(dir)} });
    }
    console.log('fin');`;
  let terminado = false;
  const escritor = lanzar(guion).finally(() => { terminado = true; });
  let lecturas = 0;
  let ultima = 0;
  while (!terminado) {
    const estado = leerEstado(SESION, { dir });
    if (estado === null) {
      assert.equal(ultima, 0, `lectura a medias después de la vuelta ${ultima}`);
    } else {
      assert.equal(estado.relleno.length, 300000);
      assert.ok(estado.vuelta >= ultima, `el estado retrocedió de ${ultima} a ${estado.vuelta}`);
      ultima = estado.vuelta;
      lecturas += 1;
    }
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  await escritor;
  assert.equal(leerEstado(SESION, { dir }).vuelta, VUELTAS);
  assert.ok(lecturas > 0);
  assert.deepEqual(listar(sesiones(dir)), [`${SESION}.json`]);
});

test('actualizarEstado: si no puede escribir no lanza y marca _noGuardado', (t) => {
  // La «carpeta» de la norma es un fichero: no hay forma de crear nada dentro.
  const estorbo = path.join(TMP, `estorbo-${++contador}`);
  fs.writeFileSync(estorbo, 'no soy una carpeta');
  const sinCarpeta = actualizarEstado(SESION, (e) => apuntar(e, { tipo: 'lectura', via: 'search_brain' }), { dir: estorbo, base: { proyecto: 'acme' } });
  assert.equal(sinCarpeta._noGuardado, true);
  assert.equal(sinCarpeta.lecturas, 1, 'el estado calculado se devuelve igualmente');
  assert.equal(sinCarpeta.proyecto, 'acme');
  assert.equal(fs.readFileSync(estorbo, 'utf-8'), 'no soy una carpeta');

  if (esRoot()) { t.diagnostic('como root no se puede probar una carpeta de solo lectura'); return; }
  const dir = carpetaNueva();
  const guardado = actualizarEstado(SESION, (e) => { e.lecturas = 1; }, { dir });
  fs.chmodSync(sesiones(dir), 0o500);
  try {
    const estado = actualizarEstado(SESION, (e) => { e.lecturas += 1; }, { dir });
    assert.equal(estado._noGuardado, true);
    assert.equal(estado.lecturas, 2);
    assert.deepEqual(enDisco(dir), guardado, 'en disco sigue lo anterior, entero');
  } finally {
    fs.chmodSync(sesiones(dir), 0o700);
  }
  // Recuperado el permiso, vuelve a guardar y la marca no se arrastra.
  const despues = actualizarEstado(SESION, (e) => { e.lecturas += 1; }, { dir });
  assert.equal(despues.lecturas, 2);
  assert.equal('_noGuardado' in despues, false);
  assert.deepEqual(listar(sesiones(dir)), [`${SESION}.json`]);
});

test('actualizarEstado: un mutador que lanza, o asíncrono, no rompe ni guarda nada', async () => {
  const dir = carpetaNueva();
  const guardado = actualizarEstado(SESION, (e) => { e.lecturas = 1; }, { dir });

  const conError = actualizarEstado(SESION, (e) => { e.lecturas = 99; throw new Error('fallo inventado del mutador'); }, { dir });
  assert.equal(conError._noGuardado, true);
  assert.equal(conError._error, 'fallo inventado del mutador');
  assert.equal(conError.lecturas, 1, 'se devuelve el estado anterior, no el que quedó a medias');
  assert.deepEqual(enDisco(dir), guardado);
  assert.match(fs.readFileSync(path.join(dir, 'errores.log'), 'utf-8'), /\[actualizarEstado \(mutador\)\] Error: fallo inventado del mutador/);

  const asincrono = actualizarEstado(SESION, async (e) => { e.lecturas = 50; throw new Error('rechazo que nadie espera'); }, { dir });
  assert.equal(asincrono._noGuardado, true);
  assert.match(asincrono._error, /síncrono/);
  assert.deepEqual(enDisco(dir), guardado);
  await new Promise((resolve) => { setImmediate(resolve); }); // el rechazo no debe tumbar el proceso

  // En una sesión nueva tampoco deja un fichero a medias.
  const nueva = actualizarEstado('sesion-con-error', () => { throw new TypeError('otro fallo'); }, { dir });
  assert.equal(nueva._noGuardado, true);
  assert.equal(nueva.sessionId, 'sesion-con-error');
  assert.equal(fs.existsSync(rutaEstado('sesion-con-error', { dir })), false);
  assert.deepEqual(listar(sesiones(dir)), [`${SESION}.json`]);

  // Un estado que JSON no sabe escribir: tampoco lanza.
  const ciclo = {};
  ciclo.yo = ciclo;
  const imposible = actualizarEstado(SESION, (e) => { e.ciclo = ciclo; }, { dir });
  assert.equal(imposible._noGuardado, true);
  assert.equal(typeof imposible._error, 'string');
  assert.deepEqual(enDisco(dir), guardado);
});

test('actualizarEstado: si el estado guardado está corrupto, empieza uno nuevo', () => {
  const dir = carpetaNueva();
  escribeCrudo(dir, '{ "lecturas": 7, "ficheros": [');
  assert.equal(leerEstado(SESION, { dir }), null);
  const estado = actualizarEstado(SESION, (e) => apuntar(e, { tipo: 'lectura', via: 'search_brain' }), { dir, base: { proyecto: 'acme' } });
  assert.equal(estado.lecturas, 1);
  assert.equal(estado.proyecto, 'acme');
  assert.deepEqual(enDisco(dir), estado);
});

test('actualizarEstado: varios procesos a la vez no se pisan los apuntes', async () => {
  const dir = carpetaNueva();
  const PROCESOS = 4;
  const VUELTAS = 60;
  const guion = (n) => `${IMPORTAR}
    for (let i = 0; i < ${VUELTAS}; i++) {
      const estado = actualizarEstado(${JSON.stringify(SESION)}, (e) => {
        const siguiente = apuntar(e, { tipo: i % 2 ? 'lectura' : 'edicion', via: 'prueba', fichero: '/srv/acme/p${n}-' + i + '.js' });
        siguiente.total = (siguiente.total ?? 0) + 1;
        return siguiente;
      }, { dir: ${JSON.stringify(dir)}, esperaMs: 30000 });
      if (estado._noGuardado) throw new Error('no se guardó la vuelta ' + i);
    }`;
  await Promise.all(Array.from({ length: PROCESOS }, (_, n) => lanzar(guion(n))));
  const estado = leerEstado(SESION, { dir });
  assert.equal(estado.total, PROCESOS * VUELTAS);
  assert.equal(estado.lecturas, PROCESOS * VUELTAS / 2);
  assert.equal(estado.ediciones, PROCESOS * VUELTAS / 2);
  assert.equal(estado.ficheros.length, MAX_FICHEROS);
  assert.deepEqual(listar(sesiones(dir)), [`${SESION}.json`], 'no quedan cerrojos ni temporales');
});

test('cerrojo: el de un proceso muerto se retira; el de uno vivo se respeta sin quedarse esperando', () => {
  const dir = carpetaNueva();
  actualizarEstado(SESION, (e) => { e.lecturas = 1; }, { dir });
  const cerrojo = `${rutaEstado(SESION, { dir })}.lock`;

  // Caducado (nadie tiene un cerrojo más de unos milisegundos): se quita y se sigue con normalidad.
  fs.writeFileSync(cerrojo, '');
  envejecer(cerrojo, 10000);
  let t0 = performance.now();
  let estado = actualizarEstado(SESION, (e) => { e.lecturas += 1; }, { dir });
  assert.ok(performance.now() - t0 < 100, 'un cerrojo caducado no hace esperar');
  assert.equal(estado.lecturas, 2);
  assert.equal('_noGuardado' in estado, false);
  assert.equal(fs.existsSync(cerrojo), false);

  // Vivo: se espera lo indicado y se sigue sin cerrojo, sin quitárselo a su dueño.
  fs.writeFileSync(cerrojo, '');
  t0 = performance.now();
  estado = actualizarEstado(SESION, (e) => { e.lecturas += 1; }, { dir, esperaMs: 40 });
  const esperado = performance.now() - t0;
  assert.ok(esperado >= 30, `debía esperar unos 40 ms y esperó ${esperado}`);
  assert.equal(estado.lecturas, 3);
  assert.equal('_noGuardado' in estado, false);
  assert.equal(fs.existsSync(cerrojo), true, 'el cerrojo ajeno sigue en su sitio');

  // Con espera cero ni siquiera se detiene.
  t0 = performance.now();
  estado = actualizarEstado(SESION, (e) => { e.lecturas += 1; }, { dir, esperaMs: 0 });
  assert.ok(performance.now() - t0 < 25);
  assert.equal(estado.lecturas, 4);
  assert.equal(enDisco(dir).lecturas, 4);
  fs.rmSync(cerrojo);
});

// ── apuntar ──────────────────────────────────────────────────────────────────

test('apuntar: es pura — no toca el estado que recibe ni el disco', () => {
  const dir = carpetaNueva();
  const original = congelar(estadoInicial(SESION, { ficheros: ['/srv/acme/a.js'], denegaciones: 2, propio: { a: 1 } }));
  const copia = JSON.parse(JSON.stringify(original));
  for (const tipo of ['lectura', 'escritura', 'edicion']) {
    const siguiente = apuntar(original, { tipo, via: 'prueba', fichero: '/srv/acme/b.js' }, { ahora: AHORA });
    assert.notEqual(siguiente, original);
    assert.notEqual(siguiente.ficheros, original.ficheros);
    assert.deepEqual(original, copia);
  }
  assert.deepEqual(listar(dir), []);
  assert.deepEqual(listar(DIR_POR_ENTORNO), []);
});

test('apuntar: lectura — cuenta, fecha la primera y la última y levanta las denegaciones', () => {
  const inicial = estadoInicial(SESION, { denegaciones: 3, bloqueosParar: 2, edicionesSinRegistrar: 4, ediciones: 4 });
  const una = apuntar(inicial, { tipo: 'lectura', via: 'search_brain' }, { ahora: AHORA });
  assert.deepEqual(una, { ...inicial, lecturas: 1, primeraLectura: AHORA.toISOString(), ultimaLectura: AHORA.toISOString(), denegaciones: 0 });
  const despues = new Date(AHORA.getTime() + 5 * MINUTO);
  const dos = apuntar(una, { tipo: 'lectura', via: 'get_ki' }, { ahora: despues });
  assert.deepEqual(dos, { ...una, lecturas: 2, ultimaLectura: despues.toISOString() });
  assert.equal(dos.primeraLectura, AHORA.toISOString(), 'la primera lectura no se mueve');
  assert.equal('via' in dos, false);
});

test('apuntar: escritura — cuenta el registro y deja a cero lo pendiente', () => {
  const inicial = estadoInicial(SESION, { ediciones: 5, edicionesSinRegistrar: 5, bloqueosParar: 2, denegaciones: 1, ficheros: ['/srv/acme/a.js'] });
  const registrado = apuntar(inicial, { tipo: 'escritura', via: 'registrar' }, { ahora: AHORA });
  assert.deepEqual(registrado, { ...inicial, escrituras: 1, ultimoRegistro: AHORA.toISOString(), edicionesSinRegistrar: 0, bloqueosParar: 0 });
  assert.equal(registrado.ediciones, 5, 'el total de ediciones de la sesión se conserva');
  assert.equal(registrado.denegaciones, 1, 'registrar no cuenta como haber leído');
});

test('apuntar: edicion — cuenta, deja pendiente y recuerda los 50 ficheros más recientes sin repetir', () => {
  const inicial = estadoInicial(SESION);
  let estado = apuntar(inicial, { tipo: 'edicion', via: 'Edit', fichero: '/srv/acme/a.js' }, { ahora: AHORA });
  assert.deepEqual(estado, { ...inicial, ediciones: 1, edicionesSinRegistrar: 1, ultimaEdicion: AHORA.toISOString(), ficheros: ['/srv/acme/a.js'] });
  estado = apuntar(estado, { tipo: 'edicion', via: 'Write', fichero: '/srv/acme/b.js' }, { ahora: AHORA });
  estado = apuntar(estado, { tipo: 'edicion', via: 'Edit', fichero: '/srv/acme/a.js' }, { ahora: AHORA });
  assert.deepEqual(estado.ficheros, ['/srv/acme/b.js', '/srv/acme/a.js'], 'sin repetidos y con el último tocado al final');
  assert.equal(estado.ediciones, 3);
  assert.equal(estado.edicionesSinRegistrar, 3);
  // Sin fichero (un Bash que modifica algo) también cuenta, pero no hay nada que apuntar en la lista.
  for (const fichero of [undefined, null, '', 7, {}, ['/srv/acme/c.js']]) estado = apuntar(estado, { tipo: 'edicion', via: 'Bash', fichero });
  assert.equal(estado.ediciones, 9);
  assert.deepEqual(estado.ficheros, ['/srv/acme/b.js', '/srv/acme/a.js']);
  // Solo los 50 más recientes.
  for (let i = 1; i <= 60; i++) estado = apuntar(estado, { tipo: 'edicion', via: 'Edit', fichero: `/srv/acme/f${i}.js` });
  assert.equal(estado.ficheros.length, MAX_FICHEROS);
  assert.equal(MAX_FICHEROS, 50);
  assert.equal(estado.ficheros[0], '/srv/acme/f11.js');
  assert.equal(estado.ficheros.at(-1), '/srv/acme/f60.js');
  assert.equal(new Set(estado.ficheros).size, 50);
  // Una ruta descomunal no engorda el estado.
  assert.equal(apuntar(estado, { tipo: 'edicion', fichero: `/${'a'.repeat(50000)}` }).ficheros.at(-1).length, 1024);
});

test('apuntar: sin tipo (o con uno desconocido) devuelve el mismo estado', () => {
  const estado = congelar(estadoInicial(SESION, { lecturas: 2 }));
  for (const clasificacion of [null, undefined, {}, { tipo: null }, { tipo: undefined }, { tipo: 'otra' }, { tipo: 'LECTURA' }, { tipo: 7 },
    { tipo: 'constructor' }, { tipo: ['lectura'] }, 'lectura', 7, [], ['lectura']]) {
    assert.equal(apuntar(estado, clasificacion), estado, JSON.stringify(clasificacion));
  }
});

test('apuntar: la hora por defecto es la actual, y un estado roto no la hace lanzar', () => {
  const antes = Date.now();
  const estado = apuntar(estadoInicial(SESION), { tipo: 'lectura' });
  assert.ok(Date.parse(estado.ultimaLectura) >= antes && Date.parse(estado.ultimaLectura) <= Date.now());
  // `ahora` como número o texto; si no vale, la hora actual.
  assert.equal(apuntar(estado, { tipo: 'escritura' }, { ahora: AHORA.getTime() }).ultimoRegistro, AHORA.toISOString());
  assert.equal(apuntar(estado, { tipo: 'escritura' }, { ahora: AHORA.toISOString() }).ultimoRegistro, AHORA.toISOString());
  for (const invalido of ['nunca', NaN, null, {}, new Date('x')]) {
    assert.ok(Date.parse(apuntar(estado, { tipo: 'escritura' }, { ahora: invalido }).ultimoRegistro) >= antes);
  }
  assert.ok(Date.parse(apuntar(estado, { tipo: 'escritura' }, null).ultimoRegistro) >= antes);

  for (const roto of [null, undefined, 'x', 7, [], { lecturas: 'muchas', ficheros: 'ninguno', primeraLectura: 'ayer' }]) {
    assert.equal(apuntar(roto, { tipo: 'lectura' }, { ahora: AHORA }).lecturas, 1);
    assert.equal(apuntar(roto, { tipo: 'lectura' }, { ahora: AHORA }).primeraLectura, AHORA.toISOString());
    assert.deepEqual(apuntar(roto, { tipo: 'edicion', fichero: '/srv/acme/a.js' }).ficheros, ['/srv/acme/a.js']);
  }
  // Sin estado y sin nada que apuntar devuelve uno vacío, no la basura que recibió.
  assert.deepEqual({ ...apuntar(null, null), creado: 'X' }, { ...ESTADO_VACIO, sessionId: null });
  assert.deepEqual({ ...apuntar('x', { tipo: null }), creado: 'X' }, { ...ESTADO_VACIO, sessionId: null });
});

// ── hayCambiosSinRegistrar ───────────────────────────────────────────────────

test('hayCambiosSinRegistrar: ediciones mínimas y minutos de gracia', () => {
  const hace = (minutos, extraMs = 0) => new Date(AHORA.getTime() - minutos * MINUTO - extraMs).toISOString();
  const con = (campos) => estadoInicial(SESION, campos);
  const hay = (estado, opciones) => hayCambiosSinRegistrar(estado, { ahora: AHORA, ...opciones });

  assert.equal(hay(con({})), false, 'sin ediciones no hay nada que registrar');
  assert.equal(hay(con({ ediciones: 9, edicionesSinRegistrar: 0, ultimoRegistro: hace(500) })), false, 'todo lo editado está registrado');
  assert.equal(hay(con({ edicionesSinRegistrar: 1 })), true, 'nunca hubo registro');
  // Con registro: solo cuenta pasada la gracia (por defecto, 20 minutos).
  assert.equal(hay(con({ edicionesSinRegistrar: 1, ultimoRegistro: hace(10) })), false);
  assert.equal(hay(con({ edicionesSinRegistrar: 1, ultimoRegistro: hace(20) })), false, '«más de» 20 minutos: justo 20 aún es gracia');
  assert.equal(hay(con({ edicionesSinRegistrar: 1, ultimoRegistro: hace(20, 1) })), true);
  assert.equal(hay(con({ edicionesSinRegistrar: 1, ultimoRegistro: hace(600) })), true);
  // Gracia a medida.
  assert.equal(hay(con({ edicionesSinRegistrar: 1, ultimoRegistro: hace(6) }), { graciaMin: 5 }), true);
  assert.equal(hay(con({ edicionesSinRegistrar: 1, ultimoRegistro: hace(4) }), { graciaMin: 5 }), false);
  assert.equal(hay(con({ edicionesSinRegistrar: 1, ultimoRegistro: hace(0.4) }), { graciaMin: 0.5 }), false);
  // Sin gracia: siempre que haya cambios sin registrar, aunque el registro sea de ahora mismo.
  assert.equal(hay(con({ edicionesSinRegistrar: 1, ultimoRegistro: hace(0) }), { graciaMin: 0 }), true);
  assert.equal(hay(con({ edicionesSinRegistrar: 1, ultimoRegistro: hace(-5) }), { graciaMin: 0 }), true);
  assert.equal(hay(con({ edicionesSinRegistrar: 0, ultimoRegistro: hace(0) }), { graciaMin: 0 }), false);
  // Mínimo de ediciones.
  assert.equal(hay(con({ edicionesSinRegistrar: 2 }), { minEdiciones: 3 }), false);
  assert.equal(hay(con({ edicionesSinRegistrar: 3 }), { minEdiciones: 3 }), true);
  assert.equal(hay(con({ edicionesSinRegistrar: 3, ultimoRegistro: hace(5) }), { minEdiciones: 3 }), false);
  assert.equal(hay(con({ edicionesSinRegistrar: 3, ultimoRegistro: hace(25) }), { minEdiciones: 3 }), true);
});

test('hayCambiosSinRegistrar: valores por defecto y datos rotos', () => {
  const pendiente = estadoInicial(SESION, { edicionesSinRegistrar: 1 });
  // Por defecto: una edición, 20 minutos y la hora actual.
  assert.equal(hayCambiosSinRegistrar(pendiente), true);
  assert.equal(hayCambiosSinRegistrar({ ...pendiente, ultimoRegistro: new Date(Date.now() - 19 * MINUTO).toISOString() }), false);
  assert.equal(hayCambiosSinRegistrar({ ...pendiente, ultimoRegistro: new Date(Date.now() - 21 * MINUTO).toISOString() }), true);
  for (const opciones of [null, undefined, 'x', 7, {}, { minEdiciones: NaN }, { minEdiciones: 'una' }, { minEdiciones: 0 }, { minEdiciones: -4 },
    { graciaMin: NaN }, { graciaMin: -1 }, { graciaMin: 'veinte' }, { ahora: 'nunca' }]) {
    assert.equal(hayCambiosSinRegistrar(pendiente, opciones), true, JSON.stringify(opciones));
    assert.equal(hayCambiosSinRegistrar(estadoInicial(SESION), opciones), false, JSON.stringify(opciones));
  }
  // Un registro con una fecha ilegible cuenta como no tener registro: hay que volver a registrar.
  assert.equal(hayCambiosSinRegistrar({ ...pendiente, ultimoRegistro: 'ayer' }, { ahora: AHORA }), true);
  assert.equal(hayCambiosSinRegistrar({ ...pendiente, ultimoRegistro: 12345 }, { ahora: AHORA }), true);
  for (const roto of [null, undefined, 'x', 7, [], {}, { edicionesSinRegistrar: 'muchas' }, { edicionesSinRegistrar: -1 }]) {
    assert.equal(hayCambiosSinRegistrar(roto), false, JSON.stringify(roto));
  }
});

test('hayCambiosSinRegistrar: el recorrido de una sesión (editar, registrar, retocar)', () => {
  const a = (minutos) => ({ ahora: new Date(AHORA.getTime() + minutos * MINUTO) });
  let estado = estadoInicial(SESION);
  estado = apuntar(estado, { tipo: 'lectura', via: 'search_brain' }, a(0));
  assert.equal(hayCambiosSinRegistrar(estado, a(1)), false, 'leer no deja nada pendiente');
  estado = apuntar(estado, { tipo: 'edicion', via: 'Edit', fichero: '/srv/acme/a.js' }, a(2));
  assert.equal(hayCambiosSinRegistrar(estado, a(2)), true, 'editó y no ha registrado nunca');
  estado = apuntar(estado, { tipo: 'escritura', via: 'registrar' }, a(10));
  assert.equal(hayCambiosSinRegistrar(estado, a(10)), false);
  assert.equal(hayCambiosSinRegistrar(estado, a(500)), false, 'registrado y sin tocar nada más');
  estado = apuntar(estado, { tipo: 'edicion', via: 'Edit', fichero: '/srv/acme/a.js' }, a(12));
  assert.equal(hayCambiosSinRegistrar(estado, a(13)), false, 'un retoque dentro de la gracia no pide otro registro');
  assert.equal(hayCambiosSinRegistrar(estado, a(13), { graciaMin: 0 }), false, 'las opciones van en el segundo argumento');
  assert.equal(hayCambiosSinRegistrar(estado, { ...a(13), graciaMin: 0 }), true, 'sin gracia sí lo pide');
  assert.equal(hayCambiosSinRegistrar(estado, a(31)), true, 'pasada la gracia, lo pide');
  estado = apuntar(estado, { tipo: 'escritura', via: 'registrar' }, a(32));
  assert.equal(hayCambiosSinRegistrar(estado, a(60)), false);
});

// ── limpiarAntiguos ──────────────────────────────────────────────────────────

test('limpiarAntiguos: borra solo los *.json antiguos de la carpeta de sesiones', () => {
  const dir = carpetaNueva();
  const carpeta = sesiones(dir);
  fs.mkdirSync(path.join(carpeta, 'carpeta.json'), { recursive: true });
  const crea = (nombre, dias, base = carpeta) => { const f = path.join(base, nombre); fs.writeFileSync(f, '{}'); envejecer(f, dias * DIA, AHORA.getTime()); };
  crea('vieja.json', 15);
  crea('muy-vieja.json', 400);
  crea('reciente.json', 13);
  crea('hoy.json', 0);
  crea('nota.txt', 15);
  crea('vieja.json.bak', 15);
  crea('copia.json.tmp', 15); // un temporal que no es de este módulo
  crea('z.json.lock', 15); // restos de este módulo: cerrojo y temporal de un proceso que murió
  crea('z.json.12345.ab12cd9.tmp', 15);
  crea('y.json.lock', 1);
  crea('otra.json', 15, dir); // fuera de «sesiones»
  crea('avisos.jsonl', 15, dir);
  envejecer(path.join(carpeta, 'carpeta.json'), 15 * DIA, AHORA.getTime());

  assert.equal(limpiarAntiguos({ dir, dias: 14, ahora: AHORA }), 2, 'solo cuentan los estados de sesión');
  assert.deepEqual(listar(carpeta), ['carpeta.json', 'copia.json.tmp', 'hoy.json', 'nota.txt', 'reciente.json', 'vieja.json.bak', 'y.json.lock']);
  assert.deepEqual(listar(dir), ['avisos.jsonl', 'otra.json', 'sesiones']);
  assert.equal(limpiarAntiguos({ dir, dias: 14, ahora: AHORA }), 0, 'repetirlo no borra nada más');

  // El plazo se puede cambiar.
  assert.equal(limpiarAntiguos({ dir, dias: 12, ahora: AHORA }), 1);
  assert.equal(fs.existsSync(path.join(carpeta, 'reciente.json')), false);
  assert.equal(limpiarAntiguos({ dir, dias: 0, ahora: new Date(AHORA.getTime() + 1000) }), 1);
  assert.deepEqual(listar(carpeta), ['carpeta.json', 'copia.json.tmp', 'nota.txt', 'vieja.json.bak']);
});

test('limpiarAntiguos: por defecto 14 días desde ahora; nunca lanza', () => {
  const dir = carpetaNueva();
  fs.mkdirSync(sesiones(dir), { recursive: true });
  const crea = (nombre, dias) => { const f = path.join(sesiones(dir), nombre); fs.writeFileSync(f, '{}'); envejecer(f, dias * DIA); };
  crea('a.json', 15);
  crea('b.json', 13);
  assert.equal(limpiarAntiguos({ dir }), 1);
  assert.deepEqual(listar(sesiones(dir)), ['b.json']);
  // Un plazo o una fecha que no valen se quedan en los valores por defecto.
  crea('c.json', 15);
  for (const opciones of [{ dir, dias: 'siempre' }, { dir, dias: -1 }, { dir, dias: NaN }]) {
    crea('c.json', 15);
    assert.equal(limpiarAntiguos(opciones), 1, JSON.stringify(opciones));
    assert.deepEqual(listar(sesiones(dir)), ['b.json']);
  }
  crea('c.json', 15);
  assert.equal(limpiarAntiguos({ dir, ahora: 'nunca' }), 1);
  // Sin carpeta, o con argumentos basura, devuelve 0.
  assert.equal(limpiarAntiguos({ dir: carpetaNueva() }), 0);
  assert.equal(limpiarAntiguos({ dir: path.join(sesiones(dir), 'b.json') }), 0);
  for (const basura of [undefined, null, 'x', 7, [], {}]) assert.equal(limpiarAntiguos(basura), 0);
  assert.deepEqual(listar(sesiones(dir)), ['b.json']);
});

test('limpiarAntiguos: una sesión que sigue viva no se borra', () => {
  const dir = carpetaNueva();
  actualizarEstado(SESION, (e) => apuntar(e, { tipo: 'lectura' }), { dir });
  actualizarEstado('sesion-abandonada', (e) => apuntar(e, { tipo: 'lectura' }), { dir });
  envejecer(rutaEstado(SESION, { dir }), 20 * DIA);
  envejecer(rutaEstado('sesion-abandonada', { dir }), 20 * DIA);
  actualizarEstado(SESION, (e) => apuntar(e, { tipo: 'edicion' }), { dir }); // actividad: el fichero vuelve a ser de hoy
  assert.equal(limpiarAntiguos({ dir }), 1);
  assert.deepEqual(listar(sesiones(dir)), [`${SESION}.json`]);
  assert.equal(leerEstado(SESION, { dir }).lecturas, 1);
});

// ── registrarAviso ───────────────────────────────────────────────────────────

test('registrarAviso: una línea JSON por aviso, con las claves fijas', () => {
  const dir = path.join(carpetaNueva(), 'aun', 'no', 'existe');
  const fichero = path.join(dir, 'avisos.jsonl');
  const evento = { sessionId: SESION, proyecto: 'acme', tipo: 'lectura', modo: 'aviso', accion: 'aviso', detalle: 'Edit sin consultar el Brain' };
  const antes = Date.now();
  assert.equal(registrarAviso(evento, { dir }), true);
  let apuntes = lineas(fichero).map((linea) => JSON.parse(linea));
  assert.equal(apuntes.length, 1);
  assert.deepEqual(Object.keys(apuntes[0]), ['ts', 'sessionId', 'proyecto', 'tipo', 'modo', 'accion', 'detalle']);
  assert.deepEqual({ ...apuntes[0], ts: 'X' }, { ts: 'X', ...evento });
  assert.ok(Date.parse(apuntes[0].ts) >= antes && Date.parse(apuntes[0].ts) <= Date.now());

  // Añade, no sobrescribe; y cada aviso ocupa exactamente una línea.
  assert.equal(registrarAviso({ ...evento, ts: '2026-11-22T10:00:00.000Z', tipo: 'escritura', modo: 'candado', accion: 'bloqueado',
    proyecto: { id: 'tienda-demo', nombre: 'Tienda Demo', hub: 'tiendas' }, detalle: 'dos\nlíneas\r\ny «comillas» "dobles"' }, { dir }), true);
  assert.equal(registrarAviso({ accion: 'paso_por_tope', detalle: { denegaciones: 3 }, sobra: 'no se guarda' }, { dir }), true);
  assert.equal(registrarAviso({ ...evento, ts: 'ayer', detalle: 'd'.repeat(50000), sessionId: 's'.repeat(5000) }, { dir }), true);
  assert.equal(fs.readFileSync(fichero, 'utf-8').endsWith('\n'), true);
  apuntes = lineas(fichero).map((linea) => JSON.parse(linea));
  assert.equal(apuntes.length, 4);
  assert.deepEqual(apuntes[1], { ts: '2026-11-22T10:00:00.000Z', sessionId: SESION, proyecto: 'tienda-demo', tipo: 'escritura', modo: 'candado',
    accion: 'bloqueado', detalle: 'dos\nlíneas\r\ny «comillas» "dobles"' });
  assert.deepEqual({ ...apuntes[2], ts: 'X' }, { ts: 'X', sessionId: null, proyecto: null, tipo: null, modo: null, accion: 'paso_por_tope', detalle: '{"denegaciones":3}' });
  assert.equal(apuntes[3].detalle.length, 1000);
  assert.equal(apuntes[3].sessionId.length, 200);
  assert.ok(Date.parse(apuntes[3].ts) >= antes, 'una fecha ilegible se cambia por la actual');
  assert.deepEqual(listar(dir), ['avisos.jsonl']);
  assert.equal(fs.statSync(fichero).mode & 0o077, 0);
});

test('registrarAviso: sin `dir` escribe en la carpeta de la norma; con basura devuelve false sin lanzar', () => {
  assert.equal(registrarAviso({ accion: 'aviso', tipo: 'lectura' }), true);
  assert.equal(lineas(path.join(DIR_POR_ENTORNO, 'avisos.jsonl')).length, 1);
  assert.equal(registrarAviso({ accion: 'aviso' }, null), true);
  assert.equal(lineas(path.join(DIR_POR_ENTORNO, 'avisos.jsonl')).length, 2);
  fs.rmSync(DIR_POR_ENTORNO, { recursive: true, force: true });

  const dir = carpetaNueva();
  for (const basura of [null, undefined, 'aviso', 7, [], [{ accion: 'aviso' }], true]) assert.equal(registrarAviso(basura, { dir }), false);
  assert.deepEqual(listar(dir), []);
  // No se puede escribir: la «carpeta» es un fichero.
  const estorbo = path.join(TMP, `estorbo-${++contador}`);
  fs.writeFileSync(estorbo, 'no soy una carpeta');
  assert.equal(registrarAviso({ accion: 'aviso' }, { dir: estorbo }), false);
  assert.equal(registrarError('prueba', new Error('x'), { dir: estorbo }), false);
  // Valores imposibles de serializar tampoco lanzan.
  const ciclo = {};
  ciclo.yo = ciclo;
  assert.equal(registrarAviso({ accion: 'aviso', detalle: ciclo, proyecto: 10n, sessionId: Symbol('s'), tipo: () => 1 }, { dir }), true);
  assert.equal(lineas(path.join(dir, 'avisos.jsonl')).length, 1);
});

test('registrarAviso: al superar 2 MB rota a avisos.jsonl.1 antes de escribir', () => {
  const dir = carpetaNueva();
  fs.mkdirSync(dir, { recursive: true });
  const fichero = path.join(dir, 'avisos.jsonl');
  assert.equal(MAX_BYTES_AVISOS, 2 * 1024 * 1024);

  // Justo en el tope todavía no rota («supera»).
  fs.writeFileSync(fichero, `${'a'.repeat(MAX_BYTES_AVISOS - 1)}\n`);
  assert.equal(registrarAviso({ accion: 'aviso', detalle: 'primera' }, { dir }), true);
  assert.deepEqual(listar(dir), ['avisos.jsonl']);
  const tamano = fs.statSync(fichero).size;
  assert.ok(tamano > MAX_BYTES_AVISOS);

  // Ya lo supera: el siguiente aviso empieza fichero nuevo y el anterior queda en .1, entero.
  assert.equal(registrarAviso({ accion: 'denegado', detalle: 'segunda' }, { dir }), true);
  assert.deepEqual(listar(dir), ['avisos.jsonl', 'avisos.jsonl.1']);
  assert.equal(fs.statSync(`${fichero}.1`).size, tamano);
  assert.match(lineas(`${fichero}.1`).at(-1), /"detalle":"primera"/);
  assert.equal(lineas(fichero).length, 1);
  assert.equal(JSON.parse(lineas(fichero)[0]).detalle, 'segunda');

  // Mientras no vuelva a superarlo, se sigue añadiendo al nuevo.
  assert.equal(registrarAviso({ accion: 'aviso', detalle: 'tercera' }, { dir }), true);
  assert.equal(lineas(fichero).length, 2);
  // En la siguiente rotación, el .1 anterior se sustituye (solo se guarda una generación).
  fs.appendFileSync(fichero, `${'b'.repeat(MAX_BYTES_AVISOS)}\n`);
  assert.equal(registrarAviso({ accion: 'aviso', detalle: 'cuarta' }, { dir }), true);
  assert.deepEqual(listar(dir), ['avisos.jsonl', 'avisos.jsonl.1']);
  assert.match(lineas(`${fichero}.1`)[1], /"detalle":"tercera"/);
  assert.deepEqual(lineas(fichero).map((linea) => JSON.parse(linea).detalle), ['cuarta']);
});

// ── registrarError ───────────────────────────────────────────────────────────

test('registrarError: una línea con la fecha, el sitio y el error; nunca lanza', () => {
  const dir = path.join(carpetaNueva(), 'sin', 'crear');
  const fichero = path.join(dir, 'errores.log');
  assert.equal(registrarError('hook-lectura', new Error('fallo inventado'), { dir }), true);
  let apuntes = lineas(fichero);
  assert.equal(apuntes.length, 1);
  assert.match(apuntes[0], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z \[hook-lectura\] Error: fallo inventado \| at /);

  const sinPrototipo = Object.create(null);
  const ciclo = {};
  ciclo.yo = ciclo;
  const tramposo = new Error('x');
  Object.defineProperty(tramposo, 'stack', { get() { throw new Error('ni la traza se deja leer'); } });
  const raros = [null, undefined, 'solo un texto', 42, { codigo: 'E_INVENTADO' }, ciclo, sinPrototipo, Symbol('s'), 10n, tramposo,
    new TypeError('varias\nlíneas\nen el mensaje'), 'x'.repeat(100000), () => {}];
  for (const [i, raro] of raros.entries()) {
    assert.equal(registrarError(`caso-${i}`, raro, { dir }), true);
    apuntes = lineas(fichero);
    assert.equal(apuntes.length, i + 2, `cada error ocupa una sola línea (caso ${i})`);
    assert.ok(apuntes.at(-1).includes(`[caso-${i}]`));
    assert.ok(apuntes.at(-1).length < 2200);
  }
  assert.match(apuntes[3], /\[caso-2\] solo un texto$/);
  assert.match(apuntes[5], /\[caso-4\] \{"codigo":"E_INVENTADO"\}$/);
  // El «dónde» también puede venir roto.
  for (const donde of [null, undefined, 7, {}, 'd'.repeat(5000)]) assert.equal(registrarError(donde, new Error('x'), { dir }), true);
  assert.equal(registrarError('sin opciones', new Error('x'), null), true);
  assert.equal(lineas(path.join(DIR_POR_ENTORNO, 'errores.log')).length, 1);
  fs.rmSync(DIR_POR_ENTORNO, { recursive: true, force: true });
});

test('registrarError: al superar 1 MB rota a errores.log.1', () => {
  const dir = carpetaNueva();
  fs.mkdirSync(dir, { recursive: true });
  const fichero = path.join(dir, 'errores.log');
  assert.equal(MAX_BYTES_ERRORES, 1024 * 1024);
  fs.writeFileSync(fichero, `${'e'.repeat(MAX_BYTES_ERRORES - 1)}\n`);
  assert.equal(registrarError('antes', 'todavía cabe', { dir }), true);
  assert.deepEqual(listar(dir), ['errores.log']);
  assert.equal(registrarError('despues', 'ya no cabe', { dir }), true);
  assert.deepEqual(listar(dir), ['errores.log', 'errores.log.1']);
  assert.ok(fs.statSync(`${fichero}.1`).size > MAX_BYTES_ERRORES);
  assert.match(lineas(`${fichero}.1`).at(-1), /\[antes\] todavía cabe$/);
  assert.equal(lineas(fichero).length, 1);
  assert.match(lineas(fichero)[0], /\[despues\] ya no cabe$/);
});

// ── De punta a punta y rendimiento ───────────────────────────────────────────

test('ids de sesión raros de punta a punta: «../../x», vacío y 500 caracteres', () => {
  const raiz = carpetaNueva();
  const dir = path.join(raiz, 'a', 'b', 'norma'); // «../../x» desde sesiones/ caería en raiz/a/b/x
  const raros = ['../../x', '', 'a'.repeat(500), '../../../../../../tmp/norma-fuga', '/etc/norma-fuga', 'sesion con espacios', null, undefined];
  for (const [i, id] of raros.entries()) {
    for (let vuelta = 1; vuelta <= 2; vuelta++) {
      const estado = actualizarEstado(id, (e) => apuntar(e, { tipo: 'edicion', via: 'Edit', fichero: `/srv/acme/f${i}.js` }), { dir, base: { proyecto: 'acme' } });
      assert.equal('_noGuardado' in estado, false, String(id));
      assert.equal(estado.ediciones, vuelta, 'cada id tiene su propio estado');
      assert.deepEqual(leerEstado(id, { dir }), estado);
    }
    assert.equal(leerEstado(id, { dir }).sessionId, typeof id === 'string' ? id.slice(0, 200) : null);
  }
  // Todo lo escrito está en <dir>/sesiones y en ningún otro sitio.
  const todo = fs.readdirSync(raiz, { recursive: true }).map(String).sort();
  const ficheros = todo.filter((relativa) => fs.statSync(path.join(raiz, relativa)).isFile());
  assert.equal(ficheros.length, raros.length);
  for (const relativa of ficheros) assert.match(relativa, /^a\/b\/norma\/sesiones\/x-[0-9a-f]{16}\.json$/);
  assert.equal(fs.existsSync('/etc/norma-fuga'), false);
  assert.equal(fs.existsSync('/tmp/norma-fuga'), false);
  // La limpieza también los alcanza.
  assert.equal(limpiarAntiguos({ dir, dias: 0, ahora: Date.now() + 1000 }), raros.length);
  assert.deepEqual(listar(sesiones(dir)), []);
});

test('rendimiento: leerEstado y actualizarEstado cuestan mucho menos de 5 ms', (t) => {
  const dir = carpetaNueva();
  // Un estado realista: 50 ficheros editados y 100 titulares vistos.
  for (let i = 0; i < 50; i++) actualizarEstado(SESION, (e) => apuntar(e, { tipo: 'edicion', fichero: `/srv/trabajo/acme/lib/modulo-${i}/fichero-con-nombre-largo-${i}.mjs` }), { dir });
  actualizarEstado(SESION, (e) => { e.titularesVistos = Array.from({ length: 100 }, (_, i) => `ki-de-ejemplo-con-un-id-bastante-largo-${i}`); }, { dir });
  const mediana = (fn, veces = 300) => {
    const tiempos = [];
    for (let i = 0; i < veces; i++) { const t0 = performance.now(); fn(); tiempos.push(performance.now() - t0); }
    return tiempos.sort((a, b) => a - b)[Math.floor(veces / 2)];
  };
  const leer = mediana(() => leerEstado(SESION, { dir }));
  const actualizar = mediana(() => actualizarEstado(SESION, (e) => apuntar(e, { tipo: 'lectura', via: 'search_brain' }), { dir }));
  const puro = mediana(() => apuntar(leerEstado(SESION, { dir }), { tipo: 'edicion', fichero: '/srv/trabajo/acme/a.js' }));
  const aviso = mediana(() => registrarAviso({ sessionId: SESION, proyecto: 'acme', tipo: 'lectura', modo: 'aviso', accion: 'aviso', detalle: 'Edit sin consulta' }, { dir }));
  const bytes = fs.statSync(rutaEstado(SESION, { dir })).size;
  t.diagnostic(`medianas con un estado de ${bytes} bytes: leerEstado ${leer.toFixed(4)} ms · actualizarEstado ${actualizar.toFixed(4)} ms · leer+apuntar ${puro.toFixed(4)} ms · registrarAviso ${aviso.toFixed(4)} ms`);
  assert.ok(leer < 5, `leerEstado: ${leer} ms`);
  assert.ok(actualizar < 5, `actualizarEstado: ${actualizar} ms`);
  assert.ok(aviso < 5, `registrarAviso: ${aviso} ms`);
});
