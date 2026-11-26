// Guardas del servidor MCP (lib/norma/guardas.mjs): freno de update_ki, copias de seguridad
// y registro de llamadas.
// update_ki SUSTITUYE el cuerpo entero de la ficha y ya ha destruido fichas completas. Estas
// pruebas fijan las tres redes: el freno a los clientes identificados, la copia del cuerpo
// anterior y el registro con el que se mide si la norma se cumple. Todo ocurre en carpetas
// temporales: el almacén real no se toca.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluarActualizacion, respaldarArtefacto, apuntarLlamada, resumirLlamadas,
  MIN_CARACTERES_PROTEGIDOS, PROPORCION_MINIMA, MAX_COPIAS, CARPETA_COPIAS,
  ARCHIVO_LLAMADAS, MAX_BYTES_REGISTRO, MAX_DETALLE,
  HERRAMIENTAS_LECTURA, HERRAMIENTAS_ESCRITURA, CLIENTE_SIN_IDENTIFICAR, HERRAMIENTA_DESCONOCIDA,
} from '../lib/norma/guardas.mjs';

function carpetaTemporal(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-guardas-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const x = (n) => 'x'.repeat(n);
const dosCifras = (i) => String(i).padStart(2, '0');
const leer = (ruta) => fs.readFileSync(ruta, 'utf8');

/* ─── Freno de update_ki ─────────────────────────────────────── */

test('freno: los umbrales son constantes exportadas (400 caracteres y 0,6)', () => {
  assert.equal(MIN_CARACTERES_PROTEGIDOS, 400);
  assert.equal(PROPORCION_MINIMA, 0.6);
});

const CUERPO = x(1000);
// Cada caso se aparta del primero (el recorte que SÍ se frena) en una sola cosa: así cada
// regla se prueba aislada y ningún caso pasa por la razón equivocada.
const CASOS_FRENO = [
  ['un cliente identificado recorta la ficha a la décima parte → se frena', { actual: CUERPO, nuevo: x(100), cliente: 'claude-code' }, false, 0.1],
  ['el mismo recorte con reemplazar: true → pasa', { actual: CUERPO, nuevo: x(100), cliente: 'claude-code', reemplazar: true }, true, 0.1],
  ['el mismo recorte de un cliente sin identificar → pasa', { actual: CUERPO, nuevo: x(100), cliente: null }, true, 0.1],
  ['nuevo undefined (no se toca el contenido) → pasa', { actual: CUERPO, nuevo: undefined, cliente: 'claude-code' }, true, 1],
  ['nuevo null (no se toca el contenido) → pasa', { actual: CUERPO, nuevo: null, cliente: 'claude-code' }, true, 1],
  ['"" de un cliente sin identificar (null): el editor humano puede vaciar → pasa', { actual: CUERPO, nuevo: '', cliente: null }, true, 0],
  ['"" de un cliente sin identificar ("") → pasa', { actual: CUERPO, nuevo: '', cliente: '' }, true, 0],
  ['"" sin campo cliente → pasa', { actual: CUERPO, nuevo: '' }, true, 0],
  ['"" de un cliente identificado → se frena', { actual: CUERPO, nuevo: '', cliente: 'claude-code' }, false, 0],
  ['"" de un cliente identificado con reemplazar: true → pasa', { actual: CUERPO, nuevo: '', cliente: 'claude-code', reemplazar: true }, true, 0],
  ['justo en el umbral (600 de 1000) → pasa', { actual: CUERPO, nuevo: x(600), cliente: 'cursor' }, true, 0.6],
  ['un carácter por debajo del umbral (599 de 1000) → se frena', { actual: CUERPO, nuevo: x(599), cliente: 'cursor' }, false, 0.599],
  ['cuerpo actual de 399 caracteres: no se protege → pasa', { actual: x(399), nuevo: '', cliente: 'cursor' }, true, 0],
  ['cuerpo actual de 400 caracteres: ya se protege → se frena', { actual: x(400), nuevo: '', cliente: 'cursor' }, false, 0],
  ['cuerpo actual vacío → pasa', { actual: '', nuevo: 'hola', cliente: 'cursor' }, true, 1],
  ['ficha sin cuerpo (actual undefined) → pasa', { nuevo: 'hola', cliente: 'cursor' }, true, 1],
  ['texto nuevo más largo que el actual → pasa', { actual: CUERPO, nuevo: x(1500), cliente: 'cursor' }, true, 1.5],
  ['texto nuevo de la misma longitud → pasa', { actual: CUERPO, nuevo: x(1000), cliente: 'cursor' }, true, 1],
];

for (const [nombre, peticion, permitir, proporcion] of CASOS_FRENO) {
  test(`freno: ${nombre}`, () => {
    const juicio = evaluarActualizacion(peticion);
    assert.deepEqual(Object.keys(juicio).sort(), ['motivo', 'permitir', 'proporcion']);
    assert.equal(juicio.permitir, permitir);
    assert.equal(juicio.proporcion, proporcion);
    if (permitir) assert.equal(juicio.motivo, null);
    else assert.ok(typeof juicio.motivo === 'string' && juicio.motivo.length > 0);
  });
}

test('freno: el umbral no depende del redondeo', () => {
  // 0,6 × 401 = 240,6 → 241 pasa y 240 se frena
  const base = { actual: x(401), cliente: 'cursor' };
  assert.equal(evaluarActualizacion({ ...base, nuevo: x(241) }).permitir, true);
  assert.equal(evaluarActualizacion({ ...base, nuevo: x(240) }).permitir, false);
  // en todos los múltiplos de 5 el 60 % exacto pasa y un carácter menos se frena
  for (let largo = 400; largo <= 3000; largo += 5) {
    const justo = (largo * 3) / 5;
    assert.equal(evaluarActualizacion({ actual: x(largo), nuevo: x(justo), cliente: 'cursor' }).permitir, true, `${justo} de ${largo}`);
    assert.equal(evaluarActualizacion({ actual: x(largo), nuevo: x(justo - 1), cliente: 'cursor' }).permitir, false, `${justo - 1} de ${largo}`);
  }
});

test('freno: reemplazar sigue la conversión estricta del servidor ("false" en texto no es verdadero)', () => {
  const recorte = { actual: CUERPO, nuevo: x(100), cliente: 'claude-code' };
  for (const no of ['false', 'no', 'yes', 0, '0', {}, [], null, undefined]) {
    assert.equal(evaluarActualizacion({ ...recorte, reemplazar: no }).permitir, false, `reemplazar: ${JSON.stringify(no)}`);
  }
  for (const si of [true, 'true', 1, '1']) {
    assert.equal(evaluarActualizacion({ ...recorte, reemplazar: si }).permitir, true, `reemplazar: ${JSON.stringify(si)}`);
  }
});

test('freno: qué cuenta como cliente identificado', () => {
  const recorte = { actual: CUERPO, nuevo: x(100) };
  for (const anonimo of [null, undefined, '', '   ', 0, {}, { name: '' }, { name: null }, []]) {
    assert.equal(evaluarActualizacion({ ...recorte, cliente: anonimo }).permitir, true, `cliente: ${JSON.stringify(anonimo)}`);
  }
  // cualquier nombre no vacío identifica; también si llega el clientInfo entero por descuido
  for (const identificado of ['claude-code', 'claude-ai', 'x', { name: 'cursor', version: '1.0' }]) {
    assert.equal(evaluarActualizacion({ ...recorte, cliente: identificado }).permitir, false, `cliente: ${JSON.stringify(identificado)}`);
  }
});

test('freno: el motivo dice las dos longitudes y las dos salidas correctas', () => {
  const { motivo } = evaluarActualizacion({ actual: x(5300), nuevo: x(120), cliente: 'claude-code' });
  assert.match(motivo, /el texto nuevo tiene 120 caracteres/);
  assert.match(motivo, /el cuerpo actual 5300\b/);
  assert.match(motivo, /se quedaría en el 2 %/);
  assert.match(motivo, /por debajo del 60 %/);
  assert.match(motivo, /update_ki SUSTITUYE el cuerpo entero/);
  assert.match(motivo, /Para AÑADIR usa registrar \(o un artefacto nuevo\)/);
  assert.match(motivo, /repite la llamada con reemplazar: true/);
});

test('freno: nunca lanza, llegue lo que llegue', () => {
  const rarezas = [undefined, null, 0, '', 'texto', [], {}, { actual: 5, nuevo: {} }, { actual: {}, nuevo: 7, cliente: {} }];
  for (const rareza of rarezas) {
    const juicio = evaluarActualizacion(rareza);
    assert.equal(typeof juicio.permitir, 'boolean');
    assert.ok(Number.isFinite(juicio.proporcion));
  }
  // un objeto con trampa falla en abierto: un fallo del freno no deja a nadie sin escribir
  const trampa = { get nuevo() { throw new Error('boom'); } };
  assert.deepEqual(evaluarActualizacion(trampa), { permitir: true, motivo: null, proporcion: 1 });
  // un Buffer como cuerpo actual (artefacto leído sin codificación) sigue protegido
  assert.equal(evaluarActualizacion({ actual: Buffer.from(CUERPO), nuevo: 'x', cliente: 'cursor' }).permitir, false);
});

/* ─── Copias de seguridad ────────────────────────────────────── */

const dirDeFicha = (dirPapelera, kiId) => path.join(dirPapelera, CARPETA_COPIAS, kiId);
const copiasDe = (dirPapelera, kiId) => {
  try { return fs.readdirSync(dirDeFicha(dirPapelera, kiId)).sort(); } catch { return []; }
};
const contenidosDe = (dirPapelera, kiId) => copiasDe(dirPapelera, kiId).map((f) => leer(path.join(dirDeFicha(dirPapelera, kiId), f)));
const MINUTO = 60_000;
const BASE_COPIAS = Date.UTC(2026, 10, 22, 9, 0, 0);

test('copia: guarda el contenido anterior en <papelera>/update_ki/<ficha>/<sello UTC>-<artefacto>', (t) => {
  const dirPapelera = path.join(carpetaTemporal(t), 'papelera'); // aún no existe: la crea
  const anterior = '# Tienda demo\n\ncuerpo anterior con eñe y 🧠\n';
  const r = respaldarArtefacto({ kiId: 'acme-tienda-demo', nombre: 'context.md', contenido: anterior }, { dirPapelera, ahora: new Date('2026-11-22T10:15:30.042Z') });
  assert.equal(CARPETA_COPIAS, 'update_ki');
  assert.deepEqual(r, { ok: true, ruta: path.join(dirPapelera, 'update_ki', 'acme-tienda-demo', '20261122-101530-042-context.md') });
  assert.equal(leer(r.ruta), anterior);
});

test('copia: sin reloj inyectado el sello es la hora real en UTC', (t) => {
  const dirPapelera = carpetaTemporal(t);
  const antes = Date.now();
  const r = respaldarArtefacto({ kiId: 'acme', nombre: 'content.md', contenido: 'anterior' }, { dirPapelera });
  const despues = Date.now();
  assert.equal(r.ok, true);
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})-content\.md$/.exec(path.basename(r.ruta));
  assert.ok(m, `nombre con formato de sello: ${path.basename(r.ruta)}`);
  const [anio, mes, dia, hora, minuto, segundo, mili] = m.slice(1).map(Number);
  const sello = Date.UTC(anio, mes - 1, dia, hora, minuto, segundo, mili);
  assert.ok(sello >= antes && sello <= despues, 'el sello cae entre el antes y el después de la llamada');
});

test('copia: si el contenido anterior está vacío no hace nada', (t) => {
  const dirPapelera = path.join(carpetaTemporal(t), 'papelera');
  for (const vacio of ['', null, undefined, Buffer.alloc(0)]) {
    assert.deepEqual(respaldarArtefacto({ kiId: 'acme', nombre: 'context.md', contenido: vacio }, { dirPapelera }), { ok: true, ruta: null });
  }
  assert.equal(fs.existsSync(dirPapelera), false, 'no crea ni la carpeta');
});

test('copia: conserva solo las 10 más recientes por defecto', (t) => {
  const dirPapelera = carpetaTemporal(t);
  for (let i = 1; i <= 13; i++) {
    const r = respaldarArtefacto({ kiId: 'acme', nombre: 'context.md', contenido: `versión ${i}` }, { dirPapelera, ahora: new Date(BASE_COPIAS + i * MINUTO) });
    assert.equal(r.ok, true);
    assert.equal(leer(r.ruta), `versión ${i}`, 'la copia recién hecha sigue ahí después de rotar');
  }
  assert.equal(MAX_COPIAS, 10);
  assert.deepEqual(contenidosDe(dirPapelera, 'acme'), Array.from({ length: 10 }, (_, k) => `versión ${k + 4}`));
});

test('copia: max a medida, y un max inválido nunca borra la copia recién hecha', (t) => {
  const dirPapelera = carpetaTemporal(t);
  const respaldar = (i, max) => respaldarArtefacto({ kiId: 'acme', nombre: 'context.md', contenido: `versión ${i}` }, { dirPapelera, max, ahora: new Date(BASE_COPIAS + i * MINUTO) });
  for (let i = 1; i <= 6; i++) respaldar(i, 3);
  assert.deepEqual(contenidosDe(dirPapelera, 'acme'), ['versión 4', 'versión 5', 'versión 6']);
  respaldar(7, 1);
  assert.deepEqual(contenidosDe(dirPapelera, 'acme'), ['versión 7']);
  // 0, negativos, NaN o texto no son un tope: se usa el de por defecto (10) y no se borra nada
  [0, -5, NaN, '1', null].forEach((invalido, k) => {
    const r = respaldar(8 + k, invalido);
    assert.equal(r.ok, true);
    assert.equal(leer(r.ruta), `versión ${8 + k}`);
  });
  assert.equal(copiasDe(dirPapelera, 'acme').length, 6);
});

test('copia: la rotación es por ficha y por artefacto, y no toca lo que no es suyo', (t) => {
  const dirPapelera = carpetaTemporal(t);
  const dirFicha = dirDeFicha(dirPapelera, 'acme');
  fs.mkdirSync(dirFicha, { recursive: true });
  const vecinos = ['apuntes.txt', '.DS_Store', '20200101-000000-000-x-context.md', '20200101-000000-000-content.md', '2020-context.md'];
  for (const vecino of vecinos) fs.writeFileSync(path.join(dirFicha, vecino), `soy ${vecino}`);
  fs.mkdirSync(path.join(dirFicha, '20200101-000000-001-context.md')); // una carpeta con nombre de copia
  respaldarArtefacto({ kiId: 'panel-ejemplo', nombre: 'context.md', contenido: 'de otra ficha' }, { dirPapelera, max: 2, ahora: new Date(BASE_COPIAS) });
  for (let i = 1; i <= 6; i++) {
    respaldarArtefacto({ kiId: 'acme', nombre: 'context.md', contenido: `versión ${i}` }, { dirPapelera, max: 2, ahora: new Date(BASE_COPIAS + i * MINUTO) });
  }
  for (const vecino of vecinos) assert.equal(leer(path.join(dirFicha, vecino)), `soy ${vecino}`);
  assert.ok(fs.statSync(path.join(dirFicha, '20200101-000000-001-context.md')).isDirectory());
  const deContext = copiasDe(dirPapelera, 'acme').filter((f) => /^2026\d{4}-\d{6}-\d{3}-context\.md$/.test(f));
  assert.deepEqual(deContext.map((f) => leer(path.join(dirFicha, f))), ['versión 5', 'versión 6']);
  assert.deepEqual(contenidosDe(dirPapelera, 'panel-ejemplo'), ['de otra ficha']);
});

test('copia: dos copias en el mismo milisegundo no se pisan y la última sigue siendo la más reciente', (t) => {
  const dirPapelera = carpetaTemporal(t);
  const ahora = new Date('2026-11-22T10:00:00.000Z');
  const rutas = [];
  for (let i = 1; i <= 5; i++) {
    rutas.push(respaldarArtefacto({ kiId: 'acme', nombre: 'context.md', contenido: `versión ${i}` }, { dirPapelera, ahora, max: 3 }).ruta);
  }
  assert.equal(new Set(rutas).size, 5, 'cinco nombres distintos');
  assert.deepEqual([...rutas].sort(), rutas, 'cada copia ordena después de la anterior');
  assert.deepEqual(contenidosDe(dirPapelera, 'acme'), ['versión 3', 'versión 4', 'versión 5']);
});

test('copia: si el reloj retrocede, la copia nueva sigue siendo la última por nombre', (t) => {
  const dirPapelera = carpetaTemporal(t);
  const artefacto = (contenido) => ({ kiId: 'acme', nombre: 'context.md', contenido });
  respaldarArtefacto(artefacto('versión 1'), { dirPapelera, ahora: new Date('2026-11-22T12:00:00.000Z') });
  const r = respaldarArtefacto(artefacto('versión 2'), { dirPapelera, ahora: new Date('2026-11-22T11:00:00.000Z'), max: 1 });
  assert.equal(path.basename(r.ruta), '20261122-120000-001-context.md');
  assert.deepEqual(contenidosDe(dirPapelera, 'acme'), ['versión 2'], 'la rotación se lleva la vieja, no la recién hecha');
});

test('copia: si el nombre ya está cogido usa el milisegundo siguiente, y si no queda ninguno lo dice', (t) => {
  const dirPapelera = carpetaTemporal(t);
  const ahora = new Date('2026-11-22T10:00:00.000Z');
  const artefacto = { kiId: 'acme', nombre: 'context.md', contenido: 'anterior' };
  // Una carpeta con el nombre exacto de la copia hace de «otro proceso llegó antes»
  // (la lista de copias solo ve ficheros, así que no la esquiva de antemano).
  fs.mkdirSync(path.join(dirDeFicha(dirPapelera, 'acme'), '20261122-100000-000-context.md'), { recursive: true });
  const r = respaldarArtefacto(artefacto, { dirPapelera, ahora });
  assert.equal(path.basename(r.ruta), '20261122-100000-001-context.md');
  assert.equal(leer(r.ruta), 'anterior');
  // veinte nombres seguidos ocupados: se rinde con un error, sin pisar nada
  const dirOtra = dirDeFicha(dirPapelera, 'panel-ejemplo');
  for (let i = 0; i < 20; i++) fs.mkdirSync(path.join(dirOtra, `20261122-100000-0${dosCifras(i)}-context.md`), { recursive: true });
  assert.deepEqual(respaldarArtefacto({ ...artefacto, kiId: 'panel-ejemplo' }, { dirPapelera, ahora }), { ok: false, error: 'no queda un nombre libre para la copia' });
  assert.equal(fs.readdirSync(dirOtra).length, 20);
});

test('copia: rechaza ids y nombres con barras, «..» o caracteres de control, y no escribe nada', (t) => {
  const raiz = carpetaTemporal(t);
  const dirPapelera = path.join(raiz, 'papelera');
  const malos = ['', '.', '..', '../fuera', '../../etc/passwd', 'a/b', 'a\\b', '/etc/passwd', 'a..b', 'con\nsalto', 'con\0nulo', 42, null, undefined, {}, ['context.md']];
  for (const malo of malos) {
    const porId = respaldarArtefacto({ kiId: malo, nombre: 'context.md', contenido: 'anterior' }, { dirPapelera });
    assert.equal(porId.ok, false, `kiId ${JSON.stringify(malo)}`);
    assert.match(porId.error, /^kiId inválido/);
    const porNombre = respaldarArtefacto({ kiId: 'acme', nombre: malo, contenido: 'anterior' }, { dirPapelera });
    assert.equal(porNombre.ok, false, `nombre ${JSON.stringify(malo)}`);
    assert.match(porNombre.error, /^nombre de artefacto inválido/);
  }
  // un nombre inválido es un error aunque no hubiera nada que copiar
  assert.equal(respaldarArtefacto({ kiId: '../fuera', nombre: 'context.md', contenido: '' }, { dirPapelera }).ok, false);
  assert.deepEqual(fs.readdirSync(raiz), [], 'ni la papelera ni nada fuera de ella');
});

test('copia: acepta ids con acentos y guiones y artefactos con puntos, y los rota igual', (t) => {
  const dirPapelera = carpetaTemporal(t);
  const artefacto = (contenido) => ({ kiId: 'auditoría-demo-2026-', nombre: 'bitácora-2026.11.md', contenido });
  assert.equal(respaldarArtefacto(artefacto('versión 1'), { dirPapelera, max: 1, ahora: new Date(BASE_COPIAS) }).ok, true);
  const r = respaldarArtefacto(artefacto('versión 2'), { dirPapelera, max: 1, ahora: new Date(BASE_COPIAS + MINUTO) });
  assert.equal(path.basename(r.ruta), '20261122-090100-000-bitácora-2026.11.md');
  assert.deepEqual(contenidosDe(dirPapelera, 'auditoría-demo-2026-'), ['versión 2']);
});

test('copia: acepta un Buffer y deja copia y carpeta solo para el usuario', { skip: process.platform === 'win32' }, (t) => {
  const dirPapelera = path.join(carpetaTemporal(t), 'papelera');
  const r = respaldarArtefacto({ kiId: 'acme', nombre: 'context.md', contenido: Buffer.from('anterior en bytes, con eñe') }, { dirPapelera });
  assert.equal(leer(r.ruta), 'anterior en bytes, con eñe');
  assert.equal(fs.statSync(r.ruta).mode & 0o077, 0, 'la copia lleva lo mismo que la ficha: nadie más la lee');
  assert.equal(fs.statSync(path.dirname(r.ruta)).mode & 0o077, 0);
});

test('copia: nunca lanza; devuelve { ok: false, error }', (t) => {
  const raiz = carpetaTemporal(t);
  const artefacto = { kiId: 'acme', nombre: 'context.md', contenido: 'anterior' };
  for (const opciones of [undefined, null, {}, { dirPapelera: '' }, { dirPapelera: 42 }]) {
    assert.deepEqual(respaldarArtefacto(artefacto, opciones), { ok: false, error: 'falta dirPapelera' });
  }
  for (const nada of [undefined, null, 0, 'texto', []]) {
    const r = respaldarArtefacto(nada, { dirPapelera: raiz });
    assert.equal(r.ok, false);
    assert.equal(typeof r.error, 'string');
  }
  for (const raro of [42, {}, [], true]) {
    assert.deepEqual(respaldarArtefacto({ ...artefacto, contenido: raro }, { dirPapelera: raiz }), { ok: false, error: 'el contenido anterior no es texto' });
  }
  assert.deepEqual(fs.readdirSync(raiz), [], 'ningún fallo anterior ha escrito nada');
  // la papelera es un FICHERO: no se puede crear la carpeta y se devuelve el error del sistema
  const fichero = path.join(raiz, 'no-es-carpeta');
  fs.writeFileSync(fichero, 'x');
  const r = respaldarArtefacto(artefacto, { dirPapelera: fichero });
  assert.equal(r.ok, false);
  assert.ok(typeof r.error === 'string' && r.error.length > 0);
  // un «ahora» que no es una fecha no rompe: se usa el reloj real
  const conRelojRoto = respaldarArtefacto(artefacto, { dirPapelera: path.join(raiz, 'papelera'), ahora: new Date('no es una fecha') });
  assert.equal(conRelojRoto.ok, true);
  assert.match(path.basename(conRelojRoto.ruta), /^20\d{6}-\d{6}-\d{3}-context\.md$/);
});

test('copia: sin permiso de escritura devuelve el error y no deja restos', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const dirPapelera = carpetaTemporal(t);
  const dirFicha = dirDeFicha(dirPapelera, 'acme');
  fs.mkdirSync(dirFicha, { recursive: true });
  fs.chmodSync(dirFicha, 0o500);
  try {
    const r = respaldarArtefacto({ kiId: 'acme', nombre: 'context.md', contenido: 'anterior' }, { dirPapelera });
    assert.equal(r.ok, false);
    assert.match(r.error, /EACCES|EPERM/);
    assert.deepEqual(fs.readdirSync(dirFicha), []);
  } finally {
    fs.chmodSync(dirFicha, 0o700);
  }
});

test('flujo de update_ki: el recorte se frena sin tocar nada; con reemplazar se copia antes de pisar', (t) => {
  const raiz = carpetaTemporal(t);
  const dirPapelera = path.join(raiz, '_papelera');
  const cuerpo = path.join(raiz, 'context.md');
  const original = `# Panel ejemplo\n\n${'Línea con conocimiento que no se puede perder.\n'.repeat(40)}`;
  fs.writeFileSync(cuerpo, original);
  // Lo que hará el servidor: juzgar ANTES de escribir; si pasa, copiar y solo entonces pisar.
  const actualizar = (nuevo, reemplazar) => {
    const actual = leer(cuerpo);
    const juicio = evaluarActualizacion({ actual, nuevo, reemplazar, cliente: 'claude-code' });
    if (!juicio.permitir) return { ...juicio, copia: null };
    const copia = respaldarArtefacto({ kiId: 'panel-ejemplo', nombre: 'context.md', contenido: actual }, { dirPapelera });
    if (copia.ok) fs.writeFileSync(cuerpo, nuevo);
    return { ...juicio, copia };
  };
  const frenado = actualizar('Hecho hoy: tres líneas nuevas.', false);
  assert.equal(frenado.permitir, false);
  assert.equal(leer(cuerpo), original, 'la ficha sigue entera');
  assert.equal(fs.existsSync(dirPapelera), false, 'un rechazo no deja copias');
  const sustituido = actualizar('Ficha rehecha a propósito.', true);
  assert.equal(sustituido.permitir, true);
  assert.equal(leer(cuerpo), 'Ficha rehecha a propósito.');
  assert.equal(leer(sustituido.copia.ruta), original, 'lo anterior se puede recuperar de la papelera');
});

/* ─── Registro de llamadas ───────────────────────────────────── */

const ficheroDe = (dir) => path.join(dir, ARCHIVO_LLAMADAS);
const lineasDe = (ruta) => leer(ruta).split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('registro: apunta una línea JSON por llamada con los siete campos, en su orden', (t) => {
  const dir = path.join(carpetaTemporal(t), 'norma'); // aún no existe: la crea
  assert.equal(apuntarLlamada(
    { cliente: 'claude-code', version: '2.1.0', herramienta: 'search_brain', ms: 41.6, ok: true, detalle: 'consulta de prueba' },
    { dir, ahora: new Date('2026-11-22T10:15:30.042Z') },
  ), true);
  assert.equal(apuntarLlamada(
    { cliente: 'cursor', version: '0.9', herramienta: 'update_ki', ms: 7, ok: false, detalle: 'frenado' },
    { dir, ahora: new Date('2026-11-22T10:15:31.000Z') },
  ), true);
  assert.equal(ARCHIVO_LLAMADAS, 'mcp-llamadas.jsonl');
  assert.equal(MAX_BYTES_REGISTRO, 5 * 1024 * 1024);
  const texto = leer(ficheroDe(dir));
  assert.ok(texto.endsWith('\n'));
  assert.equal(texto.split('\n').length, 3, 'dos líneas y el salto final');
  const [una, otra] = lineasDe(ficheroDe(dir));
  assert.deepEqual(una, { ts: '2026-11-22T10:15:30.042Z', cliente: 'claude-code', version: '2.1.0', herramienta: 'search_brain', ms: 42, ok: true, detalle: 'consulta de prueba' });
  assert.deepEqual(Object.keys(una), ['ts', 'cliente', 'version', 'herramienta', 'ms', 'ok', 'detalle']);
  assert.deepEqual(otra, { ts: '2026-11-22T10:15:31.000Z', cliente: 'cursor', version: '0.9', herramienta: 'update_ki', ms: 7, ok: false, detalle: 'frenado' });
});

test('registro: lo que no llega se apunta como null y la herramienta como desconocida', (t) => {
  const dir = carpetaTemporal(t);
  assert.equal(apuntarLlamada({}, { dir, ahora: new Date('2026-11-22T10:00:00.000Z') }), true);
  assert.equal(apuntarLlamada({ cliente: { name: 'claude-ai', version: '1' }, version: 3, herramienta: 'get_ki', ms: -5, ok: 'sí', detalle: { a: 1 } }, { dir }), true);
  const [vacia, rara] = lineasDe(ficheroDe(dir));
  assert.deepEqual(vacia, { ts: '2026-11-22T10:00:00.000Z', cliente: null, version: null, herramienta: HERRAMIENTA_DESCONOCIDA, ms: null, ok: null, detalle: null });
  assert.equal(rara.cliente, 'claude-ai', 'del clientInfo entero se queda con el nombre');
  assert.equal(rara.version, '3');
  assert.deepEqual([rara.ms, rara.ok, rara.detalle], [null, null, null]);
  assert.match(rara.ts, /^20\d\d-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, 'sin reloj inyectado, la hora real');
});

test('registro: el detalle queda en una línea, sin caracteres de control y en 200 caracteres', (t) => {
  const dir = carpetaTemporal(t);
  apuntarLlamada({ herramienta: 'get_ki', detalle: `primera línea\nsegunda\r\n\ttabulada\u2028separador\u0000nulo   ${x(500)}` }, { dir });
  apuntarLlamada({ herramienta: 'get_ki', detalle: `${'a'.repeat(199)}🧠 cola` }, { dir });
  apuntarLlamada({ herramienta: 'get_ki', detalle: ' \n\t ' }, { dir });
  apuntarLlamada({ herramienta: 'get_ki\nfalsa', cliente: 'acme\r\ncorp', version: '1\n2' }, { dir });
  assert.equal(leer(ficheroDe(dir)).split('\n').length, 5, 'cuatro llamadas, cuatro líneas');
  const [largo, emoji, blanco, nombres] = lineasDe(ficheroDe(dir));
  assert.equal(MAX_DETALLE, 200);
  assert.equal(largo.detalle.length, 200);
  assert.ok(largo.detalle.startsWith('primera línea segunda tabulada separador nulo xxx'));
  assert.doesNotMatch(largo.detalle, /[^\S ]|\p{Cc}/u, 'ni saltos, ni tabuladores, ni caracteres de control');
  assert.equal(emoji.detalle, 'a'.repeat(199), 'al cortar no deja medio emoji');
  assert.equal(blanco.detalle, null);
  assert.deepEqual([nombres.herramienta, nombres.cliente, nombres.version], ['get_ki falsa', 'acme corp', '1 2']);
});

test('registro: el detalle no guarda credenciales', (t) => {
  const dir = carpetaTemporal(t);
  apuntarLlamada({ herramienta: 'search_brain', detalle: 'acceso al panel-ejemplo contraseña: Falsa-1234-de-prueba y sigue' }, { dir });
  assert.doesNotMatch(leer(ficheroDe(dir)), /Falsa-1234/);
  assert.equal(lineasDe(ficheroDe(dir))[0].detalle, 'acceso al panel-ejemplo ‹redactado› y sigue');
});

test('registro: cuando la línea no cabe rota a .1 y pisa la .1 anterior', (t) => {
  const dir = carpetaTemporal(t);
  const maxBytes = 700; // caben cinco líneas de unos 126 bytes
  const base = Date.UTC(2026, 10, 22, 8, 0, 0);
  for (let i = 0; i < 30; i++) {
    const apuntada = apuntarLlamada({ cliente: 'acme', herramienta: 'get_ki', ms: 3, ok: true, detalle: `llamada ${dosCifras(i)}` }, { dir, maxBytes, ahora: new Date(base + i * 1000) });
    assert.equal(apuntada, true);
  }
  assert.deepEqual(fs.readdirSync(dir).sort(), [ARCHIVO_LLAMADAS, `${ARCHIVO_LLAMADAS}.1`], 'solo el activo y una .1');
  const activo = ficheroDe(dir);
  assert.ok(fs.statSync(activo).size <= maxBytes, 'el fichero activo no pasa del tope');
  assert.ok(fs.statSync(`${activo}.1`).size <= maxBytes);
  const detalles = [...lineasDe(`${activo}.1`), ...lineasDe(activo)].map((l) => l.detalle);
  assert.ok(detalles.length >= 6 && detalles.length < 30, 'ha rotado varias veces y los tramos viejos se han pisado');
  const primera = 30 - detalles.length;
  assert.deepEqual(detalles, detalles.map((_, k) => `llamada ${dosCifras(primera + k)}`), 'quedan las últimas, seguidas y en orden');
});

test('registro: una línea mayor que el tope se apunta igual, sola en su fichero', (t) => {
  const dir = carpetaTemporal(t);
  for (let i = 0; i < 4; i++) assert.equal(apuntarLlamada({ herramienta: 'get_ki', detalle: `llamada ${i}` }, { dir, maxBytes: 20 }), true);
  assert.deepEqual(lineasDe(ficheroDe(dir)).map((l) => l.detalle), ['llamada 3']);
  assert.deepEqual(lineasDe(`${ficheroDe(dir)}.1`).map((l) => l.detalle), ['llamada 2']);
});

test('registro: si no puede rotar sigue apuntando, pero solo hasta cuatro veces el tope', (t) => {
  const dir = carpetaTemporal(t);
  fs.mkdirSync(path.join(dir, `${ARCHIVO_LLAMADAS}.1`, 'ocupada'), { recursive: true }); // una .1 que no se puede pisar
  const maxBytes = 300; // caben dos líneas de unos 105 bytes
  const resultados = Array.from({ length: 30 }, (_, i) => apuntarLlamada({ herramienta: 'get_ki', detalle: `llamada ${dosCifras(i)}` }, { dir, maxBytes }));
  const apuntadas = resultados.filter(Boolean).length;
  assert.deepEqual(resultados, resultados.map((_, i) => i < apuntadas), 'primero todas las que caben bajo el techo; después, ninguna');
  assert.ok(apuntadas > 2, 'un fallo al rotar no deja huecos en la medida: se pasa del tope');
  assert.ok(apuntadas < 30, 'pero no crece sin fin');
  const tamano = fs.statSync(ficheroDe(dir)).size;
  assert.ok(tamano > 3 * maxBytes && tamano <= 4 * maxBytes, `se queda bajo el techo (${tamano} bytes)`);
  assert.deepEqual(lineasDe(ficheroDe(dir)).map((l) => l.detalle), Array.from({ length: apuntadas }, (_, i) => `llamada ${dosCifras(i)}`));
  assert.deepEqual(fs.readdirSync(dir).sort(), [ARCHIVO_LLAMADAS, `${ARCHIVO_LLAMADAS}.1`], 'no queda candado');
});

// Varios servidores MCP (uno por sesión) apuntan en el mismo fichero. Dos que lo ven lleno a la
// vez no pueden rotar dos veces: el segundo pisaría el tramo recién guardado con un fichero casi vacío.
for (const mirada of [1, 2]) {
  test(`registro: si otro servidor rota justo después de la ${mirada}.ª mirada al tamaño, el tramo guardado no se pisa`, (t) => {
    const dir = carpetaTemporal(t);
    const activo = ficheroDe(dir);
    const opciones = { dir, maxBytes: 700 };
    for (let i = 0; i < 5; i++) apuntarLlamada({ cliente: 'acme', herramienta: 'get_ki', ms: 3, ok: true, detalle: `llamada ${dosCifras(i)}` }, opciones);
    const tramoLleno = leer(activo); // la sexta línea ya no cabe
    const delOtro = `${JSON.stringify({ ts: '2026-11-22T08:00:05.000Z', herramienta: 'get_ki', detalle: 'del otro servidor' })}\n`;
    // El «otro servidor» rota entre que este mira el tamaño y actúa: se cuela en esa mirada, que devuelve lo que vio antes.
    const statReal = fs.statSync;
    let miradas = 0;
    fs.statSync = (ruta, ...resto) => {
      const visto = statReal(ruta, ...resto);
      if (ruta === activo && ++miradas === mirada) {
        fs.renameSync(activo, `${activo}.1`);
        fs.writeFileSync(activo, delOtro);
      }
      return visto;
    };
    try {
      assert.equal(apuntarLlamada({ herramienta: 'registrar', detalle: 'la mía' }, opciones), true);
    } finally {
      fs.statSync = statReal;
    }
    assert.equal(leer(`${activo}.1`), tramoLleno, 'la .1 sigue siendo el tramo lleno');
    assert.deepEqual(lineasDe(activo).map((l) => l.detalle), ['del otro servidor', 'la mía']);
    assert.deepEqual(fs.readdirSync(dir).sort(), [ARCHIVO_LLAMADAS, `${ARCHIVO_LLAMADAS}.1`], 'no queda candado');
  });
}

test('registro: si otro servidor está rotando no espera ni rota: apunta su línea', (t) => {
  const dir = carpetaTemporal(t);
  const activo = ficheroDe(dir);
  const opciones = { dir, maxBytes: 300 };
  apuntarLlamada({ herramienta: 'get_ki', detalle: 'llamada 0' }, opciones);
  fs.writeFileSync(`${activo}.rotando`, ''); // el candado lo tiene otro proceso
  for (let i = 1; i < 6; i++) assert.equal(apuntarLlamada({ herramienta: 'get_ki', detalle: `llamada ${i}` }, opciones), true);
  assert.equal(lineasDe(activo).length, 6, 'no se pierde ninguna línea');
  assert.equal(fs.existsSync(`${activo}.1`), false, 'rotar le toca al que tiene el candado');
  assert.equal(fs.existsSync(`${activo}.rotando`), true, 'un candado reciente no se toca');
});

test('registro: un candado de rotación abandonado se retira y se vuelve a rotar', (t) => {
  const dir = carpetaTemporal(t);
  const activo = ficheroDe(dir);
  const opciones = { dir, maxBytes: 300 };
  for (let i = 0; i < 2; i++) apuntarLlamada({ herramienta: 'get_ki', detalle: `llamada ${i}` }, opciones);
  fs.writeFileSync(`${activo}.rotando`, '');
  const haceUnMinuto = new Date(Date.now() - 60_000);
  fs.utimesSync(`${activo}.rotando`, haceUnMinuto, haceUnMinuto); // lo dejó un proceso que murió a mitad
  assert.equal(apuntarLlamada({ herramienta: 'get_ki', detalle: 'llamada 2' }, opciones), true); // retira el candado
  assert.equal(fs.existsSync(`${activo}.rotando`), false);
  assert.equal(apuntarLlamada({ herramienta: 'get_ki', detalle: 'llamada 3' }, opciones), true); // y esta ya rota
  assert.deepEqual(lineasDe(`${activo}.1`).map((l) => l.detalle), ['llamada 0', 'llamada 1', 'llamada 2']);
  assert.deepEqual(lineasDe(activo).map((l) => l.detalle), ['llamada 3']);
});

test('registro: nunca lanza; devuelve false si no puede apuntar', (t) => {
  const raiz = carpetaTemporal(t);
  const entrada = { herramienta: 'get_ki' };
  for (const opciones of [undefined, null, {}, { dir: '' }, { dir: 42 }]) assert.equal(apuntarLlamada(entrada, opciones), false);
  for (const nada of [undefined, null, 0, 'texto', [], Symbol('x')]) assert.equal(apuntarLlamada(nada, { dir: raiz }), false);
  assert.equal(apuntarLlamada({ get herramienta() { throw new Error('boom'); } }, { dir: raiz }), false);
  assert.deepEqual(fs.readdirSync(raiz), [], 'ningún fallo anterior ha escrito nada');
  // la carpeta del registro es un fichero
  const fichero = path.join(raiz, 'no-es-carpeta');
  fs.writeFileSync(fichero, 'x');
  assert.equal(apuntarLlamada(entrada, { dir: fichero }), false);
  // el registro es una carpeta
  const dirRaro = path.join(raiz, 'raro');
  fs.mkdirSync(path.join(dirRaro, ARCHIVO_LLAMADAS), { recursive: true });
  assert.equal(apuntarLlamada(entrada, { dir: dirRaro }), false);
  // opciones inválidas pero salvables: tope por defecto y reloj real
  const dir = path.join(raiz, 'norma');
  assert.equal(apuntarLlamada(entrada, { dir, maxBytes: -1, ahora: 'ayer' }), true);
  assert.equal(apuntarLlamada(entrada, { dir, maxBytes: 'mucho', ahora: new Date(NaN) }), true);
  assert.equal(lineasDe(ficheroDe(dir)).length, 2, 'un maxBytes inválido no hace rotar');
});

test('registro: el fichero es solo para el usuario', { skip: process.platform === 'win32' }, (t) => {
  const dir = path.join(carpetaTemporal(t), 'norma');
  apuntarLlamada({ herramienta: 'get_ki' }, { dir });
  assert.equal(fs.statSync(ficheroDe(dir)).mode & 0o077, 0);
  assert.equal(fs.statSync(dir).mode & 0o077, 0);
});

/* ─── Resumen del registro ───────────────────────────────────── */

const DIA = 24 * 60 * 60 * 1000;
const AHORA = new Date('2026-11-22T12:00:00.000Z');
const hace = (dias) => new Date(AHORA.getTime() - dias * DIA).toISOString();
const linea = (campos) => JSON.stringify({ ts: hace(0), cliente: 'claude-code', version: '2.1.0', herramienta: 'search_brain', ms: 5, ok: true, detalle: null, ...campos });
const escribirRegistro = (dir, lineas, sufijo = '') => fs.writeFileSync(ficheroDe(dir) + sufijo, lineas.map((l) => `${l}\n`).join(''));
const CEROS = { total: 0, porCliente: {}, porHerramienta: {}, lecturas: 0, escrituras: 0, primerTs: null, ultimoTs: null };

test('resumen: sin registro devuelve ceros y ningún error', (t) => {
  const dir = path.join(carpetaTemporal(t), 'no-existe');
  assert.deepEqual(resumirLlamadas({ dir, ahora: AHORA }), CEROS);
  assert.deepEqual(resumirLlamadas({ dir }), CEROS);
});

test('resumen: cuenta por cliente y por herramienta dentro de la ventana de días', (t) => {
  const dir = carpetaTemporal(t);
  escribirRegistro(dir, [
    linea({ ts: hace(8), herramienta: 'create_ki', cliente: 'cursor' }), // fuera de la semana
    linea({ ts: new Date(AHORA.getTime() - 7 * DIA - 1).toISOString(), herramienta: 'get_ki' }), // fuera por un milisegundo
    linea({ ts: hace(7), herramienta: 'list_kis' }), // justo en el borde: entra
    linea({ ts: hace(6), herramienta: 'search_brain' }),
    linea({ ts: hace(3), herramienta: 'get_ki' }),
    linea({ ts: hace(2), herramienta: 'update_ki', ok: false }),
    linea({ ts: hace(1), herramienta: 'registrar', cliente: 'cursor' }),
    linea({ ts: hace(0.5), herramienta: 'delete_ki', cliente: null }), // ni lectura ni escritura
    linea({ ts: new Date(AHORA.getTime() + 3_600_000).toISOString(), herramienta: 'abrir_proyecto' }), // posterior a «ahora»
  ]);
  assert.deepEqual(resumirLlamadas({ dir, ahora: AHORA }), {
    total: 6,
    porCliente: { 'claude-code': 4, cursor: 1, [CLIENTE_SIN_IDENTIFICAR]: 1 },
    porHerramienta: { list_kis: 1, search_brain: 1, get_ki: 1, update_ki: 1, registrar: 1, delete_ki: 1 },
    lecturas: 3,
    escrituras: 2,
    primerTs: hace(7),
    ultimoTs: hace(0.5),
  });
  const mes = resumirLlamadas({ dir, dias: 30, ahora: AHORA });
  assert.deepEqual([mes.total, mes.lecturas, mes.escrituras, mes.primerTs], [8, 4, 3, hace(8)]);
  assert.deepEqual(mes.porCliente, { 'claude-code': 5, cursor: 2, [CLIENTE_SIN_IDENTIFICAR]: 1 });
  const ayer = resumirLlamadas({ dir, dias: 1, ahora: AHORA });
  assert.deepEqual(ayer.porHerramienta, { registrar: 1, delete_ki: 1 });
  assert.equal(resumirLlamadas({ dir, dias: 0.75, ahora: AHORA }).total, 1, 'admite fracciones de día');
  assert.equal(resumirLlamadas({ dir, dias: Infinity, ahora: AHORA }).total, 8, 'todo el historial hasta «ahora»');
  for (const invalido of [0, -3, NaN, 'siete', null]) {
    assert.equal(resumirLlamadas({ dir, dias: invalido, ahora: AHORA }).total, 6, `dias ${String(invalido)} → 7 por defecto`);
  }
});

test('resumen: suma el tramo rotado (.1) y el fichero activo', (t) => {
  const dir = carpetaTemporal(t);
  escribirRegistro(dir, [linea({ ts: hace(5), herramienta: 'get_ki' }), linea({ ts: hace(4), herramienta: 'get_ki' })], '.1');
  escribirRegistro(dir, [linea({ ts: hace(1), herramienta: 'registrar' })]);
  const r = resumirLlamadas({ dir, ahora: AHORA });
  assert.deepEqual([r.total, r.lecturas, r.escrituras, r.primerTs, r.ultimoTs], [3, 2, 1, hace(5), hace(1)]);
  fs.rmSync(ficheroDe(dir)); // recién rotado: solo existe la .1
  assert.equal(resumirLlamadas({ dir, ahora: AHORA }).total, 2);
});

test('resumen: tolera líneas corruptas y cuenta las buenas', (t) => {
  const dir = carpetaTemporal(t);
  const basura = [
    'esto no es JSON',
    '{"ts":"2026-11-22T10:00:00.000Z","herramienta":"get_ki"', // truncada
    '[1,2,3]', '42', 'null', '"texto"', '', '   ',
    JSON.stringify({ herramienta: 'get_ki' }), // sin fecha
    JSON.stringify({ ts: 'ayer', herramienta: 'get_ki' }),
    JSON.stringify({ ts: '1', herramienta: 'get_ki' }), // Date.parse a secas lo daría por bueno
    JSON.stringify({ ts: AHORA.getTime(), herramienta: 'get_ki' }), // fecha numérica
    JSON.stringify({ ts: '2026-13-45T99:99:99.000Z', herramienta: 'get_ki' }), // fecha imposible
    '\u0000\u0001\u0002',
    JSON.stringify({ ts: 'Nov 21, 2026 10:00:00 UTC', herramienta: 'get_ki' }), // Date.parse la entiende, pero no es ISO
    JSON.stringify({ ts: '2026-11-21', herramienta: 'get_ki' }), // solo el día
    x(200_000), // una línea desmesurada no se carga en memoria ni se lleva por delante a la siguiente
  ];
  const mezcla = [...basura.slice(0, 8), linea({ ts: hace(1), herramienta: 'get_ki' }), ...basura.slice(8), linea({ ts: hace(2), herramienta: 'registrar' }), '{"ts":"2026-11-2'];
  fs.writeFileSync(ficheroDe(dir), mezcla.join('\n')); // sin salto final: la última línea está a medio escribir
  const r = resumirLlamadas({ dir, ahora: AHORA });
  assert.equal(r.error, undefined);
  assert.equal(r.total, 2);
  assert.deepEqual(r.porHerramienta, { get_ki: 1, registrar: 1 });
  assert.equal(resumirLlamadas({ dir, dias: Infinity, ahora: AHORA }).total, 2, 'ni con todo el historial cuentan las fechas ilegibles');
  // una última línea completa cuenta aunque le falte el salto final
  fs.writeFileSync(ficheroDe(dir), linea({ ts: hace(1) }));
  assert.equal(resumirLlamadas({ dir, ahora: AHORA }).total, 1);
  // una fecha ISO con desfase horario también vale, y sale normalizada a UTC
  fs.writeFileSync(ficheroDe(dir), `${linea({ ts: '2026-11-22T12:30:00+01:00' })}\n`);
  const conDesfase = resumirLlamadas({ dir, ahora: AHORA });
  assert.deepEqual([conDesfase.total, conDesfase.ultimoTs], [1, '2026-11-22T11:30:00.000Z']);
});

test('resumen: una línea de más de 64 KB se ignora entera, aunque acabe en algo con pinta de válido', (t) => {
  const dir = carpetaTemporal(t);
  const buena = linea({ ts: hace(1), herramienta: 'registrar' });
  // relleno sin salto de línea seguido de una entrada bien formada: todo ello es UNA línea corrupta
  fs.writeFileSync(ficheroDe(dir), `${x(2 * 64 * 1024)}${linea({ ts: hace(1), herramienta: 'get_ki' })}\n${buena}\n`);
  assert.deepEqual(resumirLlamadas({ dir, ahora: AHORA }).porHerramienta, { registrar: 1 });
  // y una entrada válida pero gigantesca tampoco cuenta: ninguna línea nuestra pasa de 1 KB
  fs.writeFileSync(ficheroDe(dir), `${linea({ ts: hace(1), herramienta: 'get_ki', detalle: x(70_000) })}\n${buena}\n`);
  assert.deepEqual(resumirLlamadas({ dir, ahora: AHORA }).porHerramienta, { registrar: 1 });
});

test('resumen: agrupa lo no identificado bajo etiquetas fijas y resiste nombres con trampa', (t) => {
  const dir = carpetaTemporal(t);
  assert.equal(CLIENTE_SIN_IDENTIFICAR, '(sin identificar)');
  assert.equal(HERRAMIENTA_DESCONOCIDA, '(desconocida)');
  escribirRegistro(dir, [
    linea({ cliente: null }), linea({ cliente: '' }), linea({ cliente: 42 }), linea({ cliente: '  ' }),
    linea({ herramienta: null }), linea({ herramienta: {} }),
    linea({ herramienta: '__proto__', cliente: '__proto__' }),
    linea({ herramienta: 'constructor', cliente: 'constructor' }),
    linea({ herramienta: 'constructor', cliente: 'toString' }),
  ]);
  const r = resumirLlamadas({ dir, ahora: AHORA });
  assert.equal(r.total, 9);
  assert.deepEqual(new Map(Object.entries(r.porCliente)), new Map([[CLIENTE_SIN_IDENTIFICAR, 4], ['claude-code', 2], ['__proto__', 1], ['constructor', 1], ['toString', 1]]));
  assert.deepEqual(new Map(Object.entries(r.porHerramienta)), new Map([['search_brain', 4], [HERRAMIENTA_DESCONOCIDA, 2], ['constructor', 2], ['__proto__', 1]]));
  assert.deepEqual(Object.keys(r.porHerramienta), ['search_brain', HERRAMIENTA_DESCONOCIDA, 'constructor', '__proto__'], 'de mayor a menor y, a igualdad, por nombre');
  assert.equal(Object.getPrototypeOf(r.porHerramienta), Object.prototype, 'un «__proto__» del fichero no cambia el prototipo');
});

test('resumen: clasifica lecturas y escrituras según las listas exportadas', (t) => {
  const dir = carpetaTemporal(t);
  assert.deepEqual([...HERRAMIENTAS_LECTURA].sort(), ['abrir_proyecto', 'brain_list', 'brain_read', 'brain_search', 'enumerar_fichas', 'get_ai_profile', 'get_ki', 'get_patterns', 'list_kis', 'search_brain', 'search_kis']);
  assert.deepEqual([...HERRAMIENTAS_ESCRITURA].sort(), ['brain_create', 'create_ki', 'registrar', 'update_ki']);
  assert.throws(() => HERRAMIENTAS_LECTURA.push('otra'), TypeError, 'las listas no se pueden alterar desde fuera');
  escribirRegistro(dir, [...HERRAMIENTAS_LECTURA, ...HERRAMIENTAS_ESCRITURA, 'delete_ki', 'herramienta_inventada'].map((herramienta) => linea({ herramienta })));
  const r = resumirLlamadas({ dir, ahora: AHORA });
  assert.deepEqual([r.total, r.lecturas, r.escrituras], [17, 11, 4]);
});

test('resumen: lee lo que escribe apuntarLlamada, también después de rotar', (t) => {
  const dir = carpetaTemporal(t);
  const base = AHORA.getTime() - DIA;
  for (let i = 0; i < 60; i++) {
    const entrada = { cliente: i % 2 ? 'claude-code' : 'cursor', version: '1.0', herramienta: i % 3 === 0 ? 'registrar' : 'search_brain', ms: i, ok: true, detalle: `consulta ${i}\ncon salto` };
    assert.equal(apuntarLlamada(entrada, { dir, maxBytes: 6000, ahora: new Date(base + i * 1000) }), true);
  }
  // 60 líneas de unos 155 bytes con un tope de 6000: una sola rotación, no se pierde ninguna
  assert.ok(fs.existsSync(`${ficheroDe(dir)}.1`), 'ha rotado');
  assert.deepEqual(resumirLlamadas({ dir, ahora: AHORA }), {
    total: 60,
    porCliente: { 'claude-code': 30, cursor: 30 },
    porHerramienta: { search_brain: 40, registrar: 20 },
    lecturas: 40,
    escrituras: 20,
    primerTs: new Date(base).toISOString(),
    ultimoTs: new Date(base + 59_000).toISOString(),
  });
});

test('resumen: lee ficheros mayores que un trozo de lectura sin romper caracteres de varios bytes', (t) => {
  const dir = carpetaTemporal(t);
  const herramienta = 'búsqueda-ñ-🧠';
  const cliente = 'cañón-€-🧠';
  escribirRegistro(dir, Array.from({ length: 3000 }, (_, i) => linea({ ts: hace(1), herramienta, cliente, detalle: `ñ🧠€ ${'á'.repeat(i % 97)}` })));
  assert.ok(fs.statSync(ficheroDe(dir)).size > 3 * 64 * 1024, 'ocupa varios trozos de 64 KB');
  const r = resumirLlamadas({ dir, ahora: AHORA });
  assert.equal(r.total, 3000);
  assert.deepEqual(r.porHerramienta, { [herramienta]: 3000 }, 'ningún nombre ha salido roto por caer entre dos trozos');
  assert.deepEqual(r.porCliente, { [cliente]: 3000 });
});

test('resumen: de un registro desmesurado solo lee el final, que es lo reciente', (t) => {
  const dir = carpetaTemporal(t);
  const tresCifras = (i) => String(i).padStart(3, '0');
  const lineas = Array.from({ length: 100 }, (_, i) => linea({ ts: new Date(AHORA.getTime() - (100 - i) * 1000).toISOString(), herramienta: `h${tresCifras(i)}` }));
  escribirRegistro(dir, lineas);
  const bytesLinea = Buffer.byteLength(lineas[0]) + 1; // todas miden lo mismo
  const r = resumirLlamadas({ dir, ahora: AHORA, maxLecturaBytes: 10 * bytesLinea + Math.floor(bytesLinea / 2) });
  assert.equal(r.total, 10, 'diez líneas enteras; la que queda a medias no cuenta');
  assert.deepEqual(Object.keys(r.porHerramienta).sort(), Array.from({ length: 10 }, (_, k) => `h${tresCifras(90 + k)}`));
  assert.equal(resumirLlamadas({ dir, ahora: AHORA }).total, 100, 'sin tope a medida se lee entero');
  // si el corte cae justo entre dos líneas, la primera está entera y cuenta
  assert.equal(resumirLlamadas({ dir, ahora: AHORA, maxLecturaBytes: 10 * bytesLinea }).total, 10);
  assert.equal(resumirLlamadas({ dir, ahora: AHORA, maxLecturaBytes: 10 * bytesLinea - 1 }).total, 9);
  // la cola de una línea que no se ha visto empezar no cuenta, aunque tenga pinta de entrada válida
  const cola = `${linea({ ts: hace(1), herramienta: 'get_ki' })}\n${linea({ ts: hace(1), herramienta: 'registrar' })}\n`;
  fs.writeFileSync(ficheroDe(dir), `${x(500)}${cola}`);
  assert.deepEqual(resumirLlamadas({ dir, ahora: AHORA, maxLecturaBytes: Buffer.byteLength(cola) }).porHerramienta, { registrar: 1 });
});

test('resumen: nunca lanza; sin dir o con un registro ilegible devuelve lo contado y el error', (t) => {
  const raiz = carpetaTemporal(t);
  for (const opciones of [undefined, null, {}, { dir: '' }, { dir: 42 }, 'texto', 7]) {
    assert.deepEqual(resumirLlamadas(opciones), { ...CEROS, error: 'falta dir' });
  }
  fs.mkdirSync(ficheroDe(raiz)); // el registro es una carpeta: no se puede leer
  const ilegible = resumirLlamadas({ dir: raiz, ahora: AHORA });
  assert.equal(ilegible.total, 0);
  assert.ok(typeof ilegible.error === 'string' && ilegible.error.length > 0);
  fs.writeFileSync(`${ficheroDe(raiz)}.1`, `${linea({ ts: hace(1) })}\n`); // la .1 sí se lee
  const parcial = resumirLlamadas({ dir: raiz, ahora: AHORA });
  assert.equal(parcial.total, 1);
  assert.equal(typeof parcial.error, 'string');
  assert.equal(typeof resumirLlamadas({ dir: raiz, ahora: 'mañana', dias: {}, maxLecturaBytes: 'todo' }).total, 'number');
});

/* ─── El módulo no conoce el almacén real ────────────────────── */

test('el módulo no tiene rutas por defecto: no nombra el home ni el almacén', () => {
  const fuente = leer(fileURLToPath(new URL('../lib/norma/guardas.mjs', import.meta.url)));
  assert.doesNotMatch(fuente, /homedir|\.openbrain|process\.env/);
  // y sin dirPapelera ni dir no escribe en ningún sitio
  assert.equal(respaldarArtefacto({ kiId: 'acme', nombre: 'context.md', contenido: 'anterior' }).ok, false);
  assert.equal(apuntarLlamada({ herramienta: 'get_ki' }), false);
});
