// Tests de la bitácora (lib/norma/bitacora.mjs): la escritura segura del Brain.
// Fijan lo que la norma del 22-nov-2026 necesita para poder obligar a escribir siempre:
// que `registrar` solo AÑADE (nunca pisa una entrada ni el cuerpo de una ficha), que no se sale
// del almacén, que no guarda credenciales, que aguanta varias sesiones a la vez y que lo
// escrito se vuelve a leer bien aunque alguien lo haya editado a mano.
// Todo en carpetas temporales y con nombres inventados: aquí no se toca el almacén real.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { idBitacora, leerBitacora, normalizarFallos, normalizarLista, registrar } from '../lib/norma/bitacora.mjs';

// La fecha y la hora visibles van en hora LOCAL. Se fija la zona para poder comparar el fichero
// con una cadena exacta en cualquier máquina (node --test lanza cada fichero en su proceso).
process.env.TZ = 'Europe/Madrid';

const MODULO = fileURLToPath(new URL('../lib/norma/bitacora.mjs', import.meta.url));
const ACME = { id: 'acme', nombre: 'Acme', hub: 'acme' };
const DIA_22 = new Date('2026-11-22T14:40:12Z'); // 15:40 en Madrid
const AVISO_CREDENCIALES = 'se ocultaron credenciales: guárdalas en la ficha de credenciales del proyecto, no en la bitácora';

const leer = (ruta) => fs.readFileSync(ruta, 'utf-8');
const leerJson = (ruta) => JSON.parse(leer(ruta));
const cuenta = (texto, trozo) => texto.split(trozo).length - 1;

/** Almacén vacío dentro de una carpeta temporal que se borra al acabar el test. */
function almacenTemporal(t) {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'norma-bitacora-'));
  t.after(() => fs.rmSync(raiz, { recursive: true, force: true }));
  const dirKIs = path.join(raiz, 'almacen');
  fs.mkdirSync(dirKIs);
  return dirKIs;
}

/** Crea un KI cualquiera (no una bitácora) con su cuerpo. */
function crearKi(dirKIs, id, { titulo = id, cuerpo = '# Cuerpo\n', extra = {} } = {}) {
  fs.mkdirSync(path.join(dirKIs, id, 'artifacts'), { recursive: true });
  const meta = { title: titulo, summary: 'resumen', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', references: ['ref-1'], ...extra };
  fs.writeFileSync(path.join(dirKIs, id, 'metadata.json'), JSON.stringify(meta, null, 2));
  fs.writeFileSync(path.join(dirKIs, id, 'artifacts', 'context.md'), cuerpo);
}

/** registrar con lo mínimo, para los tests que solo miran un detalle. */
function registrarEn(dirKIs, extra = {}, ahora = DIA_22) {
  return registrar({ proyecto: ACME, titulo: 'Tarea de prueba', hecho: ['Algo hecho'], ...extra }, { dirKIs, ahora });
}

/* ─── idBitacora y normalizadores ────────────────────────────── */

test('idBitacora: slug ASCII del id del proyecto, siempre con forma de id válido', () => {
  assert.equal(idBitacora({ id: 'acme' }), 'bitacora-acme');
  assert.equal(idBitacora({ id: 'Tienda Demo' }), 'bitacora-tienda-demo');
  assert.equal(idBitacora({ id: 'Diseño_Web 2.0' }), 'bitacora-diseno-web-2-0');
  assert.equal(idBitacora('panel-ejemplo'), 'bitacora-panel-ejemplo');
  assert.equal(idBitacora({ id: '../../etc/passwd' }), 'bitacora-etc-passwd');
  for (const raro of [undefined, null, {}, { id: '' }, { id: '***' }, 7, [], { id: {} }, { get id() { throw new Error('no'); } }]) {
    assert.match(idBitacora(raro), /^[a-z0-9][a-z0-9-]*$/, 'nunca lanza y nunca devuelve una cadena vacía');
  }
  assert.ok(idBitacora({ id: 'x'.repeat(500) }).length <= 80, 'el id tiene tope de longitud');
});

test('normalizarLista: acepta vacío, texto, viñetas, arrays y el JSON de un array', () => {
  assert.deepEqual(normalizarLista(undefined), []);
  assert.deepEqual(normalizarLista(null), []);
  assert.deepEqual(normalizarLista(''), []);
  assert.deepEqual(normalizarLista('   \n  '), []);
  assert.deepEqual(normalizarLista('Una sola cosa'), ['Una sola cosa']);
  assert.deepEqual(normalizarLista('Un texto\nde dos líneas sin viñetas'), ['Un texto\nde dos líneas sin viñetas'], 'sin viñetas es un solo elemento');
  assert.deepEqual(normalizarLista('- uno\n- dos\n* tres\n1. cuatro\n2) cinco'), ['uno', 'dos', 'tres', 'cuatro', 'cinco']);
  assert.deepEqual(normalizarLista('- uno\n  sigue en otra línea\n\n- dos'), ['uno sigue en otra línea', 'dos'], 'una línea sin viñeta continúa el elemento');
  assert.deepEqual(normalizarLista('Antes de la lista:\n- uno'), ['Antes de la lista:', 'uno'], 'lo que precede a la lista no se pierde');
  assert.deepEqual(normalizarLista('-5 grados y 1.5 veces'), ['-5 grados y 1.5 veces'], 'un guion o un número pegados no son viñeta');
  assert.deepEqual(normalizarLista(['  a  ', '', null, ['b', ['c']], 5, '- d\n- e']), ['a', 'b', 'c', '5', 'd', 'e']);
  assert.deepEqual(normalizarLista('["a", "b", ["c"]]'), ['a', 'b', 'c'], 'hay clientes MCP que mandan la lista como texto');
  assert.deepEqual(normalizarLista('[no es json]'), ['[no es json]']);
  assert.deepEqual(normalizarLista('[p-3] entre corchetes pero no es JSON'), ['[p-3] entre corchetes pero no es JSON']);
});

test('normalizarLista y normalizarFallos nunca lanzan, llegue lo que llegue', () => {
  const circular = {};
  circular.yo = circular;
  const hostil = { get fallo() { throw new Error('no'); } };
  for (const raro of [Symbol('x'), () => 1, circular, 10n, NaN, new Date(0), [[[[[[['hondo']]]]]]], hostil, 'x'.repeat(300000)]) {
    assert.ok(Array.isArray(normalizarLista(raro)));
    assert.ok(Array.isArray(normalizarFallos(raro)));
  }
  assert.equal(normalizarLista(Array.from({ length: 2000 }, (_, i) => `e${i}`)).length, 500, 'tope de elementos analizados');
});

test('normalizarFallos: objetos, «fallo → regla», «fallo => regla», «fallo. Regla: …» y varias líneas', () => {
  assert.deepEqual(normalizarFallos(undefined), []);
  assert.deepEqual(normalizarFallos([{ fallo: ' Se borró la caché ', regla: ' Avisar antes ' }]), [{ fallo: 'Se borró la caché', regla: 'Avisar antes' }]);
  assert.deepEqual(normalizarFallos({ fallo: 'Uno solo', regla: 'Su regla' }), [{ fallo: 'Uno solo', regla: 'Su regla' }]);
  assert.deepEqual(normalizarFallos([
    'Se rompió el build → lanzar los tests antes',
    'Faltaba el índice => crear el índice con la tabla',
    'Se subió sin revisar. Regla: revisar el diff siempre',
    'Fallo sin regla',
  ]), [
    { fallo: 'Se rompió el build', regla: 'lanzar los tests antes' },
    { fallo: 'Faltaba el índice', regla: 'crear el índice con la tabla' },
    { fallo: 'Se subió sin revisar', regla: 'revisar el diff siempre' },
    { fallo: 'Fallo sin regla', regla: '' },
  ]);
  assert.deepEqual(normalizarFallos('- Fallo: primero → Regla: regla uno\n- segundo\nRegla: regla dos\n\ntercero'), [
    { fallo: 'primero', regla: 'regla uno' },
    { fallo: 'segundo', regla: 'regla dos' },
    { fallo: 'tercero', regla: '' },
  ], 'un texto de varias líneas da un fallo por línea, y «Regla:» sola se cuelga del anterior');
  assert.deepEqual(normalizarFallos('[{"fallo":"en json","regla":"vale"}]'), [{ fallo: 'en json', regla: 'vale' }]);
  assert.deepEqual(normalizarFallos([{ regla: 'Regla sin fallo' }]), [{ fallo: '', regla: 'Regla sin fallo' }]);
  assert.deepEqual(normalizarFallos([{ fallo: '', regla: '' }, {}, '  ']), [], 'los vacíos se quitan');
  assert.deepEqual(normalizarFallos(['const f = (x) => x * 2 falla con null']), [{ fallo: 'const f = (x)', regla: 'x * 2 falla con null' }], 'la flecha entre espacios separa (documentado)');
  assert.deepEqual(normalizarFallos(['p->campo es nulo']), [{ fallo: 'p->campo es nulo', regla: '' }], 'sin espacios no es separador');
});

/* ─── Creación y formato ─────────────────────────────────────── */

test('registrar crea la ficha de bitácora y el fichero del mes', (t) => {
  const dirKIs = almacenTemporal(t);
  const llamadas = [];
  const r = registrar({
    proyecto: ACME, titulo: 'Primera tarea', hecho: ['Montado el esqueleto'], pendiente: ['Falta el despliegue'], sesion: 'abc123',
  }, { dirKIs, ahora: DIA_22, reindexar: (id) => llamadas.push(id) });

  assert.equal(r.ok, true);
  assert.deepEqual(
    { kiId: r.kiId, artefacto: r.artefacto, creadoKI: r.creadoKI, ampliacion: r.ampliacion, enlaceIndice: r.enlaceIndice, resueltos: r.resueltos, avisos: r.avisos },
    { kiId: 'bitacora-acme', artefacto: '2026-11.md', creadoKI: true, ampliacion: false, enlaceIndice: 'sin_indice', resueltos: [], avisos: [] },
  );
  assert.equal(r.ruta, path.join(dirKIs, 'bitacora-acme', 'artifacts', '2026-11.md'));
  assert.match(r.entradaId, /^20261122T144012Z-[0-9a-f]{4}$/, 'instante UTC compacto + 4 hex');
  assert.deepEqual(r.pendientes, [{ id: 'p-1', texto: 'Falta el despliegue' }]);
  assert.deepEqual(llamadas, ['bitacora-acme'], 'avisa al índice vectorial una vez, con el KI escrito');

  assert.deepEqual(leerJson(path.join(dirKIs, 'bitacora-acme', 'metadata.json')), {
    title: '[acme] Bitácora — Acme',
    summary: 'Bitácora del proyecto Acme: una entrada por tarea con lo hecho, lo pendiente, las decisiones de Nacho y los fallos con su regla. La escribe la herramienta registrar; se lee con abrir_proyecto.',
    createdAt: '2026-11-22T14:40:12.000Z',
    updatedAt: '2026-11-22T14:40:12.000Z',
    references: [],
    norma: { tipo: 'bitacora', proyecto: 'acme', ultimoPendiente: 1 },
  });
  const cuerpo = leer(path.join(dirKIs, 'bitacora-acme', 'artifacts', 'context.md'));
  assert.match(cuerpo, /^# Bitácora — Acme\n/);
  assert.match(cuerpo, /registrar/);
  assert.match(cuerpo, /abrir_proyecto/);
  assert.deepEqual(fs.readdirSync(path.join(dirKIs, 'bitacora-acme')).sort(), ['artifacts', 'metadata.json'], 'ni candado ni temporales olvidados');
  assert.deepEqual(fs.readdirSync(path.join(dirKIs, 'bitacora-acme', 'artifacts')).sort(), ['2026-11.md', 'context.md']);
});

test('una segunda llamada no vuelve a crear nada ni toca el cuerpo fijo', (t) => {
  const dirKIs = almacenTemporal(t);
  registrarEn(dirKIs);
  const cuerpo = path.join(dirKIs, 'bitacora-acme', 'artifacts', 'context.md');
  fs.writeFileSync(cuerpo, 'cuerpo retocado a mano\n');
  const r = registrarEn(dirKIs, { titulo: 'Segunda' }, new Date('2026-11-23T10:00:00Z'));
  assert.equal(r.creadoKI, false);
  assert.equal(r.enlaceIndice, 'no_aplica');
  assert.equal(leer(cuerpo), 'cuerpo retocado a mano\n');
  const meta = leerJson(path.join(dirKIs, 'bitacora-acme', 'metadata.json'));
  assert.equal(meta.createdAt, '2026-11-22T14:40:12.000Z', 'createdAt se conserva');
  assert.equal(meta.updatedAt, '2026-11-23T10:00:00.000Z', 'updatedAt se pone al día');
});

test('formato EXACTO: entrada nueva, bloque Resuelto y ampliación de la misma sesión', (t) => {
  const dirKIs = almacenTemporal(t);
  const opciones = (iso) => ({ dirKIs, ahora: new Date(iso) });
  const uno = registrar({
    proyecto: ACME,
    titulo: 'Título de la entrada',
    hecho: ['Primera cosa hecha', 'Segunda cosa hecha'],
    pendiente: ['Queda revisar el despliegue', 'Falta el test de carga'],
    decisiones: ['Se queda la versión corta'],
    fallos: [{ fallo: 'Se rompió el build', regla: 'Lanzar los tests antes de subir' }, 'Fallo sin regla'],
    sesion: 'abc123',
  }, opciones('2026-11-22T14:40:12Z'));
  const dos = registrar({
    proyecto: ACME, titulo: 'Cierre de pendientes', hecho: 'Despliegue revisado', resueltos: ['p-1: desplegado', 'p-2'], sesion: 'def456',
  }, opciones('2026-11-22T15:05:30Z'));
  const tres = registrar({
    proyecto: ACME, titulo: 'Otra cosa más', hecho: ['Añadido el test de carga'], pendiente: ['Medirlo en producción'], sesion: 'def456',
  }, opciones('2026-11-22T15:20:59Z'));

  for (const r of [uno, dos, tres]) assert.equal(r.ok, true, r.error);
  assert.match(dos.entradaId, /^20261122T150530Z-[0-9a-f]{4}$/);
  assert.deepEqual([uno.ampliacion, dos.ampliacion, tres.ampliacion], [false, false, true]);
  assert.deepEqual(dos.resueltos, ['p-1', 'p-2']);
  assert.deepEqual(tres.pendientes, [{ id: 'p-3', texto: 'Medirlo en producción' }]);

  const esperado = `# Bitácora — Acme · 2026-11

## 2026-11-22 15:40 · Título de la entrada
<!-- norma:entrada id=${uno.entradaId} sesion=abc123 auto=0 -->

**Hecho**
- Primera cosa hecha
- Segunda cosa hecha

**Pendiente**
- [p-1] Queda revisar el despliegue
- [p-2] Falta el test de carga

**Decisiones de Nacho**
- Se queda la versión corta

**Fallos y reglas**
- Fallo: Se rompió el build → Regla: Lanzar los tests antes de subir
- Fallo: Fallo sin regla

## 2026-11-22 16:05 · Cierre de pendientes
<!-- norma:entrada id=${dos.entradaId} sesion=def456 auto=0 -->

**Hecho**
- Despliegue revisado

**Resuelto**
- p-1 — desplegado
- p-2

### ↳ 16:20 · Otra cosa más
<!-- norma:ampliacion id=${tres.entradaId} sesion=def456 -->

**Hecho**
- Añadido el test de carga

**Pendiente**
- [p-3] Medirlo en producción

`;
  assert.equal(leer(uno.ruta), esperado);
});

test('los bloques vacíos se omiten y auto = true marca la entrada como automática', (t) => {
  const dirKIs = almacenTemporal(t);
  const r = registrarEn(dirKIs, { titulo: 'Cierre sin registro', hecho: ['Ficheros tocados: 3'], pendiente: [], decisiones: '', fallos: null, auto: true });
  assert.equal(leer(r.ruta), `# Bitácora — Acme · 2026-11

## 2026-11-22 15:40 · (automática) Cierre sin registro
<!-- norma:entrada id=${r.entradaId} sesion=- auto=1 -->

**Hecho**
- Ficheros tocados: 3

`);
  // Booleano estricto: un "false" en texto no puede marcar la entrada como automática.
  const otra = registrarEn(dirKIs, { auto: 'false' }, new Date('2026-11-22T15:00:00Z'));
  assert.match(leer(otra.ruta), new RegExp(`id=${otra.entradaId} sesion=- auto=0 -->`));
  assert.doesNotMatch(leer(otra.ruta), /\(automática\) Tarea de prueba/);
});

/* ─── Pendientes numerados y resueltos ───────────────────────── */

test('los pendientes se numeran seguidos entre llamadas y entre meses', (t) => {
  const dirKIs = almacenTemporal(t);
  const a = registrarEn(dirKIs, { pendiente: ['uno', 'dos'] }, new Date('2026-11-22T10:00:00Z'));
  const b = registrarEn(dirKIs, { pendiente: ['tres'] }, new Date('2026-11-25T10:00:00Z'));
  const c = registrarEn(dirKIs, { pendiente: ['cuatro', 'cinco'] }, new Date('2026-12-02T10:00:00Z'));
  assert.deepEqual(a.pendientes.map((p) => p.id), ['p-1', 'p-2']);
  assert.deepEqual(b.pendientes.map((p) => p.id), ['p-3']);
  assert.deepEqual(c.pendientes.map((p) => p.id), ['p-4', 'p-5']);
  assert.equal(c.artefacto, '2026-12.md');
  assert.equal(leerJson(path.join(dirKIs, 'bitacora-acme', 'metadata.json')).norma.ultimoPendiente, 5);
});

test('si el contador falta en los metadatos se recalcula de los artefactos; si va atrasado, manda el fichero', (t) => {
  const dirKIs = almacenTemporal(t);
  const metaRuta = path.join(dirKIs, 'bitacora-acme', 'metadata.json');
  registrarEn(dirKIs, { pendiente: ['uno', 'dos', 'tres'] }, new Date('2026-10-05T10:00:00Z'));
  registrarEn(dirKIs, { pendiente: ['cuatro'] }, new Date('2026-11-05T10:00:00Z'));

  // 1) Sin contador (metadatos de una versión vieja): se busca el mayor [p-N] en los artefactos.
  const sinContador = leerJson(metaRuta);
  delete sinContador.norma;
  fs.writeFileSync(metaRuta, JSON.stringify(sinContador));
  const a = registrarEn(dirKIs, { pendiente: ['cinco'] }, new Date('2026-11-06T10:00:00Z'));
  assert.deepEqual(a.pendientes.map((p) => p.id), ['p-5']);
  assert.equal(leerJson(metaRuta).norma.ultimoPendiente, 5);

  // 2) Contador atrasado (metadatos restaurados de una copia): no puede repetir un id ya escrito.
  fs.writeFileSync(metaRuta, JSON.stringify({ ...leerJson(metaRuta), norma: { tipo: 'bitacora', proyecto: 'acme', ultimoPendiente: 2 } }));
  const b = registrarEn(dirKIs, { pendiente: ['seis'] }, new Date('2026-11-07T10:00:00Z'));
  assert.deepEqual(b.pendientes.map((p) => p.id), ['p-6']);

  // 3) metadata.json ilegible: se aparta (no se pisa), se regenera y la numeración sigue.
  fs.writeFileSync(metaRuta, '{ esto no es json');
  const c = registrarEn(dirKIs, { pendiente: ['siete'] }, new Date('2026-11-08T10:00:00Z'));
  assert.equal(c.ok, true);
  assert.deepEqual(c.pendientes.map((p) => p.id), ['p-7']);
  assert.equal(c.creadoKI, false);
  assert.ok(c.avisos.some((a2) => /metadata\.json .* no se podía leer/.test(a2)));
  assert.equal(leerJson(metaRuta).title, '[acme] Bitácora — Acme');
  const apartado = fs.readdirSync(path.join(dirKIs, 'bitacora-acme')).find((n) => n.startsWith('metadata.json.ilegible-'));
  assert.equal(leer(path.join(dirKIs, 'bitacora-acme', apartado)), '{ esto no es json', 'el fichero ilegible se conserva tal cual');
});

test('resueltos: acepta «p-N», «[p-N]», «p-N: nota», «p-N — nota» y varios ids; avisa sin fallar', (t) => {
  const dirKIs = almacenTemporal(t);
  registrarEn(dirKIs, { pendiente: ['uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis'] }, new Date('2026-11-20T10:00:00Z'));
  const r = registrarEn(dirKIs, {
    titulo: 'Cierres',
    resueltos: ['p-1: hecho en el commit de ayer', 'P-2 — ya no hace falta', '[p-3]', 'p-4, p-5', 'p-1', 'p-99', 'no es un id'],
  }, new Date('2026-11-21T10:00:00Z'));

  assert.equal(r.ok, true);
  assert.deepEqual(r.resueltos, ['p-1', 'p-2', 'p-3', 'p-4', 'p-5']);
  assert.match(leer(r.ruta), /\*\*Resuelto\*\*\n- p-1 — hecho en el commit de ayer\n- p-2 — ya no hace falta\n- p-3\n- p-4\n- p-5\n\n$/);
  assert.equal(r.avisos.length, 2);
  assert.ok(r.avisos.some((a) => a.includes('«no es un id»') && a.includes('p-N')), 'lo que no es un id se avisa');
  assert.ok(r.avisos.some((a) => a.startsWith('p-99 no existe') && a.includes('p-6')), 'un id que nunca existió no se anota');
  assert.deepEqual(leerBitacora('bitacora-acme', { dirKIs, ahora: new Date('2026-11-21T12:00:00Z') }).abiertos.map((p) => p.id), ['p-6']);

  // Resolver otra vez algo ya resuelto no es un error: se anota y se avisa.
  const otra = registrarEn(dirKIs, { titulo: 'Repite', resueltos: 'p-2' }, new Date('2026-11-22T10:00:00Z'));
  assert.equal(otra.ok, true);
  assert.deepEqual(otra.resueltos, ['p-2']);
  assert.ok(otra.avisos.some((a) => a.startsWith('p-2 no figura como pendiente abierto')));
});

test('un «resuelto» de un id que aún no existe no deja cerrado el pendiente que luego recibe ese id', (t) => {
  const dirKIs = almacenTemporal(t);
  const a = registrarEn(dirKIs, { resueltos: ['p-1'] }, new Date('2026-11-20T10:00:00Z'));
  assert.deepEqual(a.resueltos, []);
  assert.doesNotMatch(leer(a.ruta), /Resuelto/);
  const b = registrarEn(dirKIs, { pendiente: ['el primero de verdad'] }, new Date('2026-11-21T10:00:00Z'));
  assert.deepEqual(b.pendientes, [{ id: 'p-1', texto: 'el primero de verdad' }]);
  assert.deepEqual(leerBitacora('bitacora-acme', { dirKIs, ahora: new Date('2026-11-21T12:00:00Z') }).abiertos, [{ id: 'p-1', texto: 'el primero de verdad', fecha: '2026-11-21' }]);
});

/* ─── Ampliación, días y meses ───────────────────────────────── */

test('ampliación: solo si la ÚLTIMA entrada es de la misma sesión y del mismo día', (t) => {
  const dirKIs = almacenTemporal(t);
  const llamar = (sesion, iso, extra = {}) => registrarEn(dirKIs, { sesion, ...extra }, new Date(iso));
  assert.equal(llamar('ses-a', '2026-11-22T09:00:00Z').ampliacion, false, 'primera entrada');
  assert.equal(llamar('ses-a', '2026-11-22T09:30:00Z').ampliacion, true, 'misma sesión, mismo día');
  assert.equal(llamar('ses-a', '2026-11-22T10:00:00Z', { auto: true }).ampliacion, true, 'una automática también amplía');
  assert.equal(llamar('ses-b', '2026-11-22T10:30:00Z').ampliacion, false, 'otra sesión abre entrada');
  assert.equal(llamar('ses-a', '2026-11-22T11:00:00Z').ampliacion, false, 'la última ya no es de ses-a');
  assert.equal(llamar(undefined, '2026-11-22T11:30:00Z').ampliacion, false, 'sin sesión');
  assert.equal(llamar(undefined, '2026-11-22T11:45:00Z').ampliacion, false, 'dos entradas sin sesión no se funden');
  assert.equal(llamar('ses-c', '2026-11-22T12:00:00Z').ampliacion, false);
  assert.equal(llamar('ses-c', '2026-11-23T08:00:00Z').ampliacion, false, 'misma sesión pero otro día');
  assert.equal(llamar('ses-c', '2026-11-23T08:30:00Z').ampliacion, true);

  const texto = leer(path.join(dirKIs, 'bitacora-acme', 'artifacts', '2026-11.md'));
  assert.equal(cuenta(texto, '\n## '), 7, 'siete entradas');
  assert.equal(cuenta(texto, '\n### ↳ '), 3, 'tres ampliaciones');
  assert.match(texto, /\n### ↳ 11:00 · \(automática\) Tarea de prueba\n<!-- norma:ampliacion id=20261122T100000Z-[0-9a-f]{4} sesion=ses-a -->\n\n\*\*Hecho\*\*\n/);

  const entradas = leerBitacora('bitacora-acme', { dirKIs, ahora: new Date('2026-11-23T09:00:00Z') }).entradas;
  assert.deepEqual(entradas.map((e) => [e.fecha, e.hora, e.sesion, e.ampliaciones]), [
    ['2026-11-23', '09:00', 'ses-c', 1],
    ['2026-11-22', '13:00', 'ses-c', 0],
    ['2026-11-22', '12:45', '-', 0],
    ['2026-11-22', '12:30', '-', 0],
    ['2026-11-22', '12:00', 'ses-a', 0],
    ['2026-11-22', '11:30', 'ses-b', 0],
    ['2026-11-22', '10:00', 'ses-a', 2],
  ]);
  assert.equal(entradas.at(-1).hecho.length, 3, 'las ampliaciones se funden en su entrada');
  assert.equal(entradas.at(-1).auto, false, 'una entrada con partes escritas a mano no es automática');
});

test('una entrada escrita a mano al final corta la ampliación', (t) => {
  const dirKIs = almacenTemporal(t);
  const a = registrarEn(dirKIs, { sesion: 'ses-a' }, new Date('2026-11-22T09:00:00Z'));
  fs.appendFileSync(a.ruta, '## Notas mías\n\n- una nota a mano, sin salto final');
  const b = registrarEn(dirKIs, { sesion: 'ses-a' }, new Date('2026-11-22T09:30:00Z'));
  assert.equal(b.ampliacion, false, 'no se cuelga de un encabezado que no es suyo');
  assert.match(leer(a.ruta), /- una nota a mano, sin salto final\n\n## 2026-11-22 10:30 · Tarea de prueba\n/, 'se separa con una línea en blanco aunque el fichero no acabe en salto');
});

test('cambio de mes: fichero nuevo con su cabecera, y manda la hora LOCAL', (t) => {
  const dirKIs = almacenTemporal(t);
  const nov = registrarEn(dirKIs, { sesion: 'ses-a' }, new Date('2026-11-30T22:30:00Z')); // 23:30 del 30-nov en Madrid
  const dic = registrarEn(dirKIs, { sesion: 'ses-a' }, new Date('2026-11-30T23:30:00Z')); // 00:30 del 1-dic en Madrid
  assert.equal(nov.artefacto, '2026-11.md');
  assert.equal(dic.artefacto, '2026-12.md');
  assert.equal(dic.ampliacion, false, 'otro día y otro fichero: entrada nueva');
  assert.match(dic.entradaId, /^20261130T233000Z-/, 'el id sigue en UTC');
  assert.match(leer(dic.ruta), /^# Bitácora — Acme · 2026-12\n\n## 2026-12-01 00:30 · Tarea de prueba\n/);
  assert.equal(cuenta(leer(nov.ruta), '\n## '), 1);
});

/* ─── Modo «ki» ──────────────────────────────────────────────── */

test('modo ki: escribe en bitacora-AAAA-MM.md de una ficha existente sin tocar su cuerpo', (t) => {
  const dirKIs = almacenTemporal(t);
  crearKi(dirKIs, 'panel-ejemplo-ficha-maestra', { titulo: '[acme] Panel de ejemplo — ficha maestra', cuerpo: '# Cuerpo original\n', extra: { source: 'manual' } });
  const llamadas = [];
  const r = registrar({
    ki: 'panel-ejemplo-ficha-maestra', proyecto: ACME, titulo: 'Nota en la ficha', hecho: ['Anotado el cambio'], pendiente: ['Revisar el panel'], sesion: 's1',
  }, { dirKIs, ahora: DIA_22, reindexar: (id) => llamadas.push(id) });

  assert.equal(r.ok, true, r.error);
  assert.deepEqual([r.kiId, r.artefacto, r.creadoKI, r.enlaceIndice], ['panel-ejemplo-ficha-maestra', 'bitacora-2026-11.md', false, 'no_aplica']);
  assert.deepEqual(llamadas, ['panel-ejemplo-ficha-maestra']);
  assert.equal(leer(path.join(dirKIs, 'panel-ejemplo-ficha-maestra', 'artifacts', 'context.md')), '# Cuerpo original\n', 'context.md intacto');
  assert.match(leer(r.ruta), /^# Bitácora — Panel de ejemplo — ficha maestra · 2026-11\n\n## 2026-11-22 15:40 · Nota en la ficha\n/);
  assert.equal(fs.existsSync(path.join(dirKIs, 'bitacora-acme')), false, 'con "ki" no se crea la bitácora del proyecto');
  assert.deepEqual(leerJson(path.join(dirKIs, 'panel-ejemplo-ficha-maestra', 'metadata.json')), {
    title: '[acme] Panel de ejemplo — ficha maestra',
    summary: 'resumen',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-11-22T14:40:12.000Z',
    references: ['ref-1'],
    source: 'manual',
    norma: { ultimoPendiente: 1 },
  }, 'conserva los campos de la ficha y solo añade updatedAt y el contador');

  // Sin pendientes ni resueltos no hace falta contador: los metadatos no ganan campos.
  crearKi(dirKIs, 'otra-ficha');
  assert.equal(registrar({ ki: 'otra-ficha', titulo: 'Sin pendientes', hecho: ['x'] }, { dirKIs, ahora: DIA_22 }).ok, true);
  assert.equal('norma' in leerJson(path.join(dirKIs, 'otra-ficha', 'metadata.json')), false);

  const leida = leerBitacora('panel-ejemplo-ficha-maestra', { dirKIs, ahora: DIA_22 });
  assert.equal(leida.entradas.length, 1);
  assert.deepEqual(leida.abiertos, [{ id: 'p-1', texto: 'Revisar el panel', fecha: '2026-11-22' }]);
});

test('modo ki: el KI tiene que existir, y si es una bitácora se usa su fichero del mes de siempre', (t) => {
  const dirKIs = almacenTemporal(t);
  const falta = registrar({ ki: 'no-existe', titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: DIA_22 });
  assert.equal(falta.ok, false);
  assert.match(falta.error, /No existe el KI «no-existe»/);
  assert.deepEqual(fs.readdirSync(dirKIs), [], 'un KI inexistente no se crea');

  fs.mkdirSync(path.join(dirKIs, 'sin-metadatos', 'artifacts'), { recursive: true });
  assert.match(registrar({ ki: 'sin-metadatos', titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: DIA_22 }).error, /No existe el KI/);
  crearKi(dirKIs, 'meta-rota');
  fs.writeFileSync(path.join(dirKIs, 'meta-rota', 'metadata.json'), 'no json');
  assert.match(registrar({ ki: 'meta-rota', titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: DIA_22 }).error, /metadata\.json ilegible/);
  assert.equal(leer(path.join(dirKIs, 'meta-rota', 'metadata.json')), 'no json', 'en una ficha ajena no se regenera nada');
  assert.match(registrar({ ki: 42, titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: DIA_22 }).error, /"ki" debe ser/);

  registrarEn(dirKIs, { sesion: 's1' });
  const r = registrar({ ki: 'bitacora-acme', titulo: 'Por id', hecho: ['x'], sesion: 's1' }, { dirKIs, ahora: new Date('2026-11-22T15:00:00Z') });
  assert.deepEqual([r.ok, r.artefacto, r.ampliacion], [true, '2026-11.md', true], 'mismo fichero y mismo hilo que por "proyecto"');
});

/* ─── Seguridad: ids, saneado y límites ──────────────────────── */

test('ids maliciosos: nada se escribe fuera del almacén', (t) => {
  const dirKIs = almacenTemporal(t);
  const raiz = path.dirname(dirKIs);
  crearKi(dirKIs, 'ficha-buena');
  const malos = ['../fuera', '..', '.', '/etc/passwd', path.join(raiz, 'fuera'), 'ficha-buena/../../fuera', 'a\\b', 'Ficha-Buena', 'con espacio', 'ficha-buena/', '-empieza-con-guion', 'x'.repeat(300), 'ñandú/../x', '%2e%2e'];
  for (const ki of malos) {
    const r = registrar({ ki, titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: DIA_22 });
    assert.equal(r.ok, false, `debe rechazar ${JSON.stringify(ki.slice(0, 40))}`);
    assert.match(r.error, /no es un id de KI válido/);
  }
  assert.deepEqual(fs.readdirSync(raiz), ['almacen'], 'nada fuera del almacén');
  assert.deepEqual(fs.readdirSync(dirKIs), ['ficha-buena'], 'nada nuevo dentro');
  assert.deepEqual(fs.readdirSync(path.join(dirKIs, 'ficha-buena', 'artifacts')), ['context.md']);

  // El id del proyecto se convierte en slug: por raro que sea, la bitácora cae dentro del almacén.
  const r = registrar({ proyecto: { id: '../../fuera', nombre: 'Fuera', hub: '../../hub' }, titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: DIA_22 });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.kiId, 'bitacora-fuera');
  assert.equal(path.dirname(path.dirname(path.dirname(r.ruta))), dirKIs);
  assert.equal(leerJson(path.join(dirKIs, 'bitacora-fuera', 'metadata.json')).title, 'Bitácora — Fuera', 'un hub inválido se descarta');
  assert.equal(r.enlaceIndice, 'no_aplica');
  assert.ok(r.avisos.some((a) => a.startsWith('el hub del proyecto no es válido')));
  assert.deepEqual(fs.readdirSync(raiz), ['almacen']);

  for (const proyecto of [{ id: '///' }, { id: '' }, {}, { id: null }, '***', 7, []]) {
    const sinId = registrar({ proyecto, titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: DIA_22 });
    assert.equal(sinId.ok, false);
    assert.match(sinId.error, /proyecto/);
  }
  assert.equal(registrar({ proyecto: 'tienda-demo', titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: DIA_22 }).kiId, 'bitacora-tienda-demo', 'el proyecto también puede llegar como texto');
});

test('un enlace simbólico en el sitio del fichero del mes no saca la escritura del almacén', (t) => {
  const dirKIs = almacenTemporal(t);
  const fuera = path.join(path.dirname(dirKIs), 'fuera.md');
  fs.writeFileSync(fuera, 'no tocar\n');
  fs.mkdirSync(path.join(dirKIs, 'bitacora-acme', 'artifacts'), { recursive: true });
  fs.symlinkSync(fuera, path.join(dirKIs, 'bitacora-acme', 'artifacts', '2026-11.md'));
  const r = registrarEn(dirKIs);
  assert.equal(r.ok, false);
  assert.equal(leer(fuera), 'no tocar\n');
  assert.equal(fs.existsSync(path.join(dirKIs, 'bitacora-acme', '.norma.lock')), false, 'el candado se suelta también cuando falla');
});

test('saneado: una línea por elemento, sin marcas de comentario y sin poder falsificar entradas', (t) => {
  const dirKIs = almacenTemporal(t);
  const r = registrarEn(dirKIs, {
    titulo: '  Título\ncon salto y <!-- comentario -->  ',
    hecho: [
      'uno\ndos\r\ntres\ty   cuatro',
      'antes <!-- norma:entrada id=falso sesion=x auto=1 --> después',
      '<!<!---- anidado, y con campana' + String.fromCharCode(7) + 'dentro',
      'x\n## 2026-01-01 00:00 · Entrada falsa\n<!-- norma:entrada id=f sesion=f auto=0 -->\n\n**Pendiente**\n- [p-50] pendiente falso',
    ],
    pendiente: ['[p-99] con id pegado'],
    sesion: 'ab/c..$%1 --> <!--',
  });
  assert.equal(r.ok, true, r.error);
  const texto = leer(r.ruta);
  assert.match(texto, /\n## 2026-11-22 15:40 · Título con salto y comentario\n/);
  assert.match(texto, /\n- uno dos tres y cuatro\n/);
  assert.match(texto, /\n- antes norma:entrada id=falso sesion=x auto=1 después\n/);
  assert.match(texto, /\n- anidado, y con campana dentro\n/);
  assert.match(texto, / sesion=abc1 auto=0 -->\n/, 'la sesión solo admite [A-Za-z0-9_-], sin guiones repetidos ni al borde');
  assert.equal(cuenta(texto, '<!--'), 1, 'la única marca de comentario es la de la entrada');
  assert.equal(cuenta(texto, '-->'), 1);
  assert.equal(cuenta(texto, '\n## '), 1, 'el salto de línea no cuela un encabezado');

  const leida = leerBitacora('bitacora-acme', { dirKIs, ahora: DIA_22 });
  assert.equal(leida.entradas.length, 1);
  assert.deepEqual(leida.entradas[0].pendiente, [{ id: 'p-1', texto: '[p-99] con id pegado' }], 'el id lo pone registrar, no el texto');
  assert.equal(leida.entradas[0].sesion, 'abc1');
});

test('la sesión se sanea: solo [A-Za-z0-9_-], máximo 40, y «-» si no queda nada', (t) => {
  const dirKIs = almacenTemporal(t);
  const sesionDe = (sesion, minuto) => {
    const r = registrarEn(dirKIs, { sesion }, new Date(`2026-11-22T10:${minuto}:00Z`));
    return /sesion=(\S+) auto=0 -->\n[^]*$/.exec(leer(r.ruta).slice(leer(r.ruta).lastIndexOf('\n## ')))[1];
  };
  assert.equal(sesionDe('0f8c2a54-7d1e-4b6a-9c3f-2e1d0a9b8c7d', '01'), '0f8c2a54-7d1e-4b6a-9c3f-2e1d0a9b8c7d');
  assert.equal(sesionDe('s'.repeat(90), '02'), 's'.repeat(40));
  assert.equal(sesionDe('--- ---', '03'), '-');
  assert.equal(sesionDe('', '04'), '-');
  assert.equal(sesionDe(null, '05'), '-');
  assert.equal(sesionDe(12345, '06'), '12345');
  assert.equal(sesionDe({ id: 'x' }, '07'), 'idx');
});

test('credenciales: se ocultan, se avisa y no quedan ni partidas por el truncado', (t) => {
  const dirKIs = almacenTemporal(t);
  const token = 'abc123def456ghi789jkl012';
  const r = registrarEn(dirKIs, {
    hecho: [`Guardado el Token: \`${token}\` en el gestor`, `${'relleno '.repeat(123)}Token: \`${token}\` al final`],
    decisiones: ['La base usa password: Sup3rS3cr3tXyz en pruebas'],
    fallos: [{ fallo: 'Se pegó sk-ant-api03-ABCDEFGHIJKLMNOP en un commit', regla: 'Nunca pegar claves' }],
  });
  assert.equal(r.ok, true, r.error);
  const texto = leer(r.ruta);
  assert.equal(texto.includes(token), false);
  assert.equal(texto.includes(token.slice(0, 8)), false, 'ni un trozo: se tapa antes de truncar a 1000');
  assert.equal(texto.includes('Sup3rS3cr3tXyz'), false);
  assert.equal(texto.includes('sk-ant-api03'), false);
  assert.match(texto, /\n- Guardado el ‹redactado› en el gestor\n/);
  assert.equal(cuenta(r.avisos.join('\n'), AVISO_CREDENCIALES), 1, 'un solo aviso, con el texto exacto');
  assert.equal(registrarEn(dirKIs, { hecho: ['la clave: revisar la retención'] }, new Date('2026-11-23T10:00:00Z')).avisos.length, 0, 'la prosa normal no dispara el aviso');
});

test('validación: título, hecho, destino y almacén', (t) => {
  const dirKIs = almacenTemporal(t);
  const error = (args, opciones = { dirKIs, ahora: DIA_22 }) => {
    const r = registrar(args, opciones);
    assert.equal(r.ok, false);
    assert.deepEqual(Object.keys(r), ['ok', 'error']);
    return r.error;
  };
  for (const titulo of [undefined, null, '', '   \n ', 123, ['x'], '<!-- -->']) {
    assert.match(error({ proyecto: ACME, titulo, hecho: ['x'] }), /Falta "titulo"/);
  }
  assert.match(error({ proyecto: ACME, titulo: 't'.repeat(121), hecho: ['x'] }), /121 caracteres y el máximo es 120/);
  for (const hecho of [undefined, null, [], '', ['  ', ''], '[]']) {
    assert.match(error({ proyecto: ACME, titulo: 'x', hecho }), /Falta "hecho"/);
  }
  assert.match(error({ titulo: 'x', hecho: ['x'] }), /Falta "proyecto" \(o "ki"\)/);
  assert.match(error({ ki: '  ', titulo: 'x', hecho: ['x'] }), /Falta "proyecto" \(o "ki"\)/);
  assert.match(error({ proyecto: ACME, titulo: 'x', hecho: ['x'] }, {}), /dirKIs/);
  assert.match(error({ proyecto: ACME, titulo: 'x', hecho: ['x'] }, { dirKIs: path.join(dirKIs, 'no-existe') }), /dirKIs/);
  assert.equal(fs.existsSync(path.join(dirKIs, 'no-existe')), false, 'un almacén que no existe no se crea');
  assert.deepEqual(fs.readdirSync(dirKIs), [], 'ninguna llamada rechazada deja nada en el disco');

  const justo = registrar({ proyecto: ACME, titulo: `  ${'t'.repeat(120)}  `, hecho: 'x' }, { dirKIs, ahora: DIA_22 });
  assert.equal(justo.ok, true, '120 caracteres tras recortar los espacios sí caben');
});

test('límites: 1000 caracteres por elemento, 20 elementos por lista y 8000 por entrada', (t) => {
  const dirKIs = almacenTemporal(t);
  const r = registrarEn(dirKIs, {
    hecho: ['h'.repeat(1500), 'corto'],
    pendiente: Array.from({ length: 25 }, (_, i) => `pendiente ${i + 1}`),
    fallos: Array.from({ length: 21 }, (_, i) => ({ fallo: `fallo ${i + 1}`, regla: `regla ${i + 1}` })),
    resueltos: [],
  });
  assert.equal(r.ok, true, r.error);
  const leida = leerBitacora('bitacora-acme', { dirKIs, ahora: DIA_22 }).entradas[0];
  assert.equal(leida.hecho[0], `${'h'.repeat(999)}…`, 'truncado a 1000 con puntos suspensivos');
  assert.equal(leida.pendiente.length, 20);
  assert.equal(leida.pendiente.at(-1).texto, 'pendiente 20');
  assert.equal(leida.fallos.length, 20);
  assert.deepEqual(r.avisos, [
    '1 elemento(s) pasaban de 1000 caracteres y se han truncado',
    '"pendiente" traía 25 elementos: se guardan los 20 primeros',
    '"fallos" traía 21 elementos: se guardan los 20 primeros',
  ]);
  assert.equal(registrarEn(dirKIs, { hecho: Array.from({ length: 20 }, (_, i) => `h${i}`) }, new Date('2026-11-23T10:00:00Z')).avisos.length, 0, '20 justos no avisan');

  const antes = leer(r.ruta);
  const demasiado = registrarEn(dirKIs, { titulo: 'Enorme', hecho: Array.from({ length: 9 }, () => 'x'.repeat(1000)) }, new Date('2026-11-24T10:00:00Z'));
  assert.equal(demasiado.ok, false);
  assert.match(demasiado.error, /máximo es 8000: resume/);
  assert.equal(leer(r.ruta), antes, 'una entrada rechazada no escribe nada');

  // Y si la bitácora ni existía, tampoco se crea su carpeta.
  const otro = registrar({ proyecto: { id: 'tienda-demo' }, titulo: 'Enorme', hecho: Array.from({ length: 9 }, () => 'x'.repeat(1000)) }, { dirKIs, ahora: DIA_22 });
  assert.equal(otro.ok, false);
  assert.equal(fs.existsSync(path.join(dirKIs, 'bitacora-tienda-demo')), false);

  // Un texto desmesurado no tumba nada: se trunca como cualquier otro.
  const enorme = registrarEn(dirKIs, { titulo: 'Gigante', hecho: ['palabra '.repeat(200000)] }, new Date('2026-11-25T10:00:00Z'));
  assert.equal(enorme.ok, true, enorme.error);
});

test('registrar nunca lanza: con argumentos absurdos devuelve { ok: false, error }', (t) => {
  const dirKIs = almacenTemporal(t);
  const circular = {};
  circular.yo = circular;
  const hostil = { get titulo() { throw new Error('getter hostil'); } };
  const casos = [
    [], [null, null], [undefined, { dirKIs }], [5, 'x'], ['texto', { dirKIs }], [[], { dirKIs }], [hostil, { dirKIs }],
    [{ proyecto: ACME, titulo: {}, hecho: Symbol('x') }, { dirKIs }],
    [{ proyecto: circular, titulo: 'x', hecho: [circular] }, { dirKIs }],
    [{ proyecto: ACME, titulo: 'x', hecho: ['x'] }, { dirKIs: 42 }],
    [{ proyecto: ACME, titulo: 'x', hecho: ['x'] }, null],
  ];
  for (const [args, opciones] of casos) {
    const r = registrar(args, opciones);
    assert.equal(r.ok, false);
    assert.equal(typeof r.error, 'string');
  }
  // Una fecha imposible o un reindexar que falla no impiden registrar.
  const promesaRota = () => Promise.reject(new Error('índice caído'));
  const lanza = () => { throw new Error('índice caído'); };
  assert.equal(registrar({ proyecto: ACME, titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: new Date(NaN), reindexar: promesaRota }).ok, true);
  assert.equal(registrar({ proyecto: ACME, titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: 'ayer', reindexar: lanza }).ok, true);
  assert.equal(registrar({ proyecto: ACME, titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: DIA_22.getTime(), reindexar: 'no es función' }).ok, true);
});

/* ─── Índice del hub ─────────────────────────────────────────── */

const LINEA_ACME = '- [[bitacora-acme]] — **Bitácora de Acme** · lo hecho, lo pendiente, las decisiones y los fallos con su regla, por tarea (la escribe `registrar`)';
const LINEA_TIENDA = '- [[bitacora-tienda-demo]] — **Bitácora de Tienda demo** · lo hecho, lo pendiente, las decisiones y los fallos con su regla, por tarea (la escribe `registrar`)';

test('índice del hub: la línea se añade una vez, bajo «📓 Bitácoras», sin tocar el resto', (t) => {
  const dirKIs = almacenTemporal(t);
  const original = '# [acme] ÍNDICE del hub — Acme\n\n## ⭐ Empieza por aquí\n\n- [[acme-maestro]] — **Maestro** · todo lo importante\n\n## 📌 Estado a 2026-11-01\n\n- sin salto final';
  crearKi(dirKIs, 'indice-hub-acme', { titulo: '[acme] ÍNDICE del hub — Acme', cuerpo: original });
  const rutaIndice = path.join(dirKIs, 'indice-hub-acme', 'artifacts', 'context.md');
  const metaIndice = () => leerJson(path.join(dirKIs, 'indice-hub-acme', 'metadata.json'));

  // 1) Primera bitácora del hub: la sección no existe y se crea al final (solo se añade).
  const uno = registrarEn(dirKIs);
  assert.equal(uno.enlaceIndice, 'añadido');
  assert.equal(leer(rutaIndice), `${original}\n\n## 📓 Bitácoras\n\n${LINEA_ACME}\n`);
  assert.equal(metaIndice().updatedAt, '2026-11-22T14:40:12.000Z', 'el índice figura como actualizado');
  assert.deepEqual(metaIndice().references, ['ref-1'], 'el resto de sus metadatos se conserva');

  // 2) Segunda bitácora del mismo hub: la línea va bajo la sección que ya existe.
  const dos = registrar({ proyecto: { id: 'tienda-demo', nombre: 'Tienda demo', hub: 'acme' }, titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: new Date('2026-11-23T10:00:00Z') });
  assert.equal(dos.enlaceIndice, 'añadido');
  assert.equal(leer(rutaIndice), `${original}\n\n## 📓 Bitácoras\n\n${LINEA_ACME}\n${LINEA_TIENDA}\n`);
  assert.equal(metaIndice().updatedAt, '2026-11-23T10:00:00.000Z');

  // 3) Más entradas no vuelven a tocar el índice.
  assert.equal(registrarEn(dirKIs, {}, new Date('2026-11-24T10:00:00Z')).enlaceIndice, 'no_aplica');
  assert.equal(cuenta(leer(rutaIndice), '[[bitacora-acme]]'), 1);

  // 4) Si la ficha se vuelve a crear y la línea ya estaba, no se duplica.
  fs.rmSync(path.join(dirKIs, 'bitacora-acme'), { recursive: true });
  const otraVez = registrarEn(dirKIs, {}, new Date('2026-11-25T10:00:00Z'));
  assert.deepEqual([otraVez.creadoKI, otraVez.enlaceIndice], [true, 'ya_estaba']);
  assert.equal(cuenta(leer(rutaIndice), '[[bitacora-acme]]'), 1);
  assert.equal(cuenta(leer(rutaIndice), '## 📓 Bitácoras'), 1);
  assert.equal(metaIndice().updatedAt, '2026-11-23T10:00:00.000Z', 'sin cambio no se toca la fecha');
  assert.deepEqual(fs.readdirSync(path.join(dirKIs, 'indice-hub-acme')).sort(), ['artifacts', 'metadata.json'], 'ni candado ni temporales en el índice');
  assert.deepEqual(fs.readdirSync(path.join(dirKIs, 'indice-hub-acme', 'artifacts')), ['context.md']);
});

test('índice del hub: con la sección en medio del fichero, la línea entra en su sitio y lo demás queda igual', (t) => {
  const dirKIs = almacenTemporal(t);
  const antes = '# Índice\n\n## 📓 Bitácoras de los proyectos\n\n- [[bitacora-otra]] — **Bitácora de Otra** · ya estaba\n\n### Notas\ncon texto libre\n\n\n## 🗄️ Histórico\n\n- [[viejo]] — no tocar\n';
  crearKi(dirKIs, 'indice-hub-acme', { cuerpo: antes });
  const rutaIndice = path.join(dirKIs, 'indice-hub-acme', 'artifacts', 'context.md');
  fs.chmodSync(rutaIndice, 0o600);
  assert.equal(registrarEn(dirKIs).enlaceIndice, 'añadido');
  assert.equal(leer(rutaIndice), antes.replace('con texto libre\n', `con texto libre\n${LINEA_ACME}\n`));
  assert.equal(fs.statSync(rutaIndice).mode & 0o777, 0o600, 'al reescribir se conservan los permisos');

  // Sección vacía y finales de línea de Windows: se respeta el estilo del fichero.
  const crlf = '# Índice\r\n\r\n## 📓 Bitácoras\r\n\r\n## Otra\r\n- x\r\n';
  crearKi(dirKIs, 'indice-hub-demo', { cuerpo: crlf });
  const r = registrar({ proyecto: { id: 'tienda-demo', nombre: 'Tienda demo', hub: 'demo' }, titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: DIA_22 });
  assert.equal(r.enlaceIndice, 'añadido');
  assert.equal(leer(path.join(dirKIs, 'indice-hub-demo', 'artifacts', 'context.md')), `# Índice\r\n\r\n## 📓 Bitácoras\r\n\r\n${LINEA_TIENDA}\r\n\r\n## Otra\r\n- x\r\n`);
});

test('índice del hub: sin hub no aplica, sin índice lo dice, y un índice raro no impide registrar', (t) => {
  const dirKIs = almacenTemporal(t);
  assert.equal(registrar({ proyecto: { id: 'sin-hub', nombre: 'Sin hub' }, titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: DIA_22 }).enlaceIndice, 'no_aplica');
  assert.equal(registrarEn(dirKIs).enlaceIndice, 'sin_indice');

  // Sección ya existente + bytes que no son UTF-8: reescribirlo podría estropearlo, así que no se toca.
  fs.mkdirSync(path.join(dirKIs, 'indice-hub-demo', 'artifacts'), { recursive: true });
  const raro = Buffer.concat([Buffer.from('## 📓 Bitácoras\n\n- algo '), Buffer.from([0xff, 0xfe]), Buffer.from('\n')]);
  const rutaIndice = path.join(dirKIs, 'indice-hub-demo', 'artifacts', 'context.md');
  fs.writeFileSync(rutaIndice, raro);
  const r = registrar({ proyecto: { id: 'tienda-demo', nombre: 'Tienda demo', hub: 'demo' }, titulo: 'x', hecho: ['x'] }, { dirKIs, ahora: DIA_22 });
  assert.deepEqual([r.ok, r.enlaceIndice], [true, 'sin_indice']);
  assert.ok(r.avisos.some((a) => a.includes('no se pudo añadir la línea al índice del hub') && a.includes('[[bitacora-tienda-demo]]')));
  assert.ok(fs.readFileSync(rutaIndice).equals(raro), 'el índice queda byte a byte como estaba');
});

/* ─── Concurrencia y candado ─────────────────────────────────── */

const HIJO = `
import { registrar } from ${JSON.stringify(pathToFileURL(MODULO).href)};
const { NORMA_DIR, NORMA_N, NORMA_INICIO } = process.env;
const espera = Number(NORMA_INICIO) - Date.now();
if (espera > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, espera);
const r = registrar({
  proyecto: { id: 'tienda-demo', nombre: 'Tienda demo' },
  titulo: 'Proceso ' + NORMA_N,
  hecho: ['hecho del proceso ' + NORMA_N],
  pendiente: ['pendiente A del proceso ' + NORMA_N, 'pendiente B del proceso ' + NORMA_N],
  sesion: 'sesion-' + NORMA_N,
}, { dirKIs: NORMA_DIR });
process.stdout.write(JSON.stringify(r));
`;

/** Lanza n procesos que registran a la vez (todos esperan al mismo instante) y devuelve sus resultados. */
async function registrarEnParalelo(dirKIs, n) {
  const inicio = Date.now() + 1500;
  const hijos = Array.from({ length: n }, (_, i) => new Promise((resolve, reject) => {
    const hijo = spawn(process.execPath, ['--input-type=module', '-e', HIJO], {
      env: { ...process.env, NORMA_DIR: dirKIs, NORMA_N: String(i + 1), NORMA_INICIO: String(inicio) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let salida = '';
    let errores = '';
    hijo.stdout.on('data', (d) => { salida += d; });
    hijo.stderr.on('data', (d) => { errores += d; });
    hijo.on('error', reject);
    hijo.on('close', (codigo) => {
      if (codigo !== 0) reject(new Error(`el proceso ${i + 1} salió con ${codigo}: ${errores}`));
      else resolve(JSON.parse(salida));
    });
  }));
  return Promise.all(hijos);
}

const RE_ENTRADA_HIJO = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} · Proceso (\d)\n<!-- norma:entrada id=\d{8}T\d{6}Z-[0-9a-f]{4} sesion=sesion-\1 auto=0 -->\n\n\*\*Hecho\*\*\n- hecho del proceso \1\n\n\*\*Pendiente\*\*\n- \[p-(\d+)\] pendiente A del proceso \1\n- \[p-(\d+)\] pendiente B del proceso \1\n\n$/;

/** Comprueba que el fichero tiene n entradas enteras (ninguna mezclada con otra) y devuelve los ids de pendiente. */
function comprobarFicheroDeHijos(texto, n) {
  const [cabecera, ...trozos] = texto.split(/^## /m);
  assert.match(cabecera, /^# Bitácora — Tienda demo · \d{4}-\d{2}\n\n$/, 'una sola cabecera, al principio');
  assert.equal(trozos.length, n);
  const procesos = new Set();
  const ids = [];
  for (const trozo of trozos) {
    const m = RE_ENTRADA_HIJO.exec(trozo);
    assert.ok(m, `entrada mal formada:\n${trozo}`);
    procesos.add(m[1]);
    assert.equal(Number(m[3]), Number(m[2]) + 1, 'los dos pendientes de una entrada son consecutivos');
    ids.push(Number(m[2]), Number(m[3]));
  }
  assert.equal(procesos.size, n, 'una entrada por proceso');
  return ids.sort((a, b) => a - b);
}

test('concurrencia: 8 procesos registran a la vez en la misma bitácora sin pisarse', async (t) => {
  const dirKIs = almacenTemporal(t);
  const resultados = await registrarEnParalelo(dirKIs, 8);
  for (const r of resultados) assert.equal(r.ok, true, r.error);
  assert.equal(new Set(resultados.map((r) => r.ruta)).size, 1, 'todos en el mismo fichero');
  assert.equal(resultados.filter((r) => r.creadoKI).length, 1, 'la ficha se crea una sola vez');

  const ids = comprobarFicheroDeHijos(leer(resultados[0].ruta), 8);
  assert.deepEqual(ids, Array.from({ length: 16 }, (_, i) => i + 1), 'ids de pendiente únicos y seguidos: p-1 … p-16');
  assert.deepEqual(resultados.flatMap((r) => r.pendientes.map((p) => Number(p.id.slice(2)))).sort((a, b) => a - b), ids, 'cada proceso recibió los ids que se escribieron');
  const kiDir = path.join(dirKIs, 'bitacora-tienda-demo');
  assert.equal(leerJson(path.join(kiDir, 'metadata.json')).norma.ultimoPendiente, 16);
  assert.deepEqual(fs.readdirSync(kiDir).sort(), ['artifacts', 'metadata.json'], 'sin candados ni temporales olvidados');

  const leida = leerBitacora('bitacora-tienda-demo', { dirKIs });
  assert.equal(leida.entradas.length, 8);
  assert.equal(leida.abiertos.length, 16);
});

test('concurrencia: un candado huérfano no bloquea ni deja que dos procesos lo rompan a la vez', async (t) => {
  const dirKIs = almacenTemporal(t);
  const kiDir = path.join(dirKIs, 'bitacora-tienda-demo');
  const candado = path.join(kiDir, '.norma.lock');
  fs.mkdirSync(candado, { recursive: true });
  const haceMedioMinuto = new Date(Date.now() - 30000);
  fs.utimesSync(candado, haceMedioMinuto, haceMedioMinuto);

  const resultados = await registrarEnParalelo(dirKIs, 6);
  for (const r of resultados) assert.equal(r.ok, true, r.error);
  const ids = comprobarFicheroDeHijos(leer(resultados[0].ruta), 6);
  assert.deepEqual(ids, Array.from({ length: 12 }, (_, i) => i + 1));
  assert.deepEqual(fs.readdirSync(kiDir).sort(), ['artifacts', 'metadata.json']);
});

test('candado: si otra sesión lo tiene cogido, no se escribe nada y se dice', (t) => {
  const dirKIs = almacenTemporal(t);
  const primera = registrarEn(dirKIs);
  const antes = leer(primera.ruta);
  const candado = path.join(dirKIs, 'bitacora-acme', '.norma.lock');
  fs.mkdirSync(candado); // reciente: es de alguien que está escribiendo ahora

  const inicio = Date.now();
  const r = registrarEn(dirKIs, { titulo: 'No debería entrar' }, new Date('2026-11-22T16:00:00Z'));
  const tardado = Date.now() - inicio;
  assert.equal(r.ok, false);
  assert.match(r.error, /ocupada por otra sesión/);
  assert.ok(tardado >= 900 && tardado < 5000, `espera en torno a 1 s antes de rendirse (tardó ${tardado} ms)`);
  assert.equal(leer(primera.ruta), antes);
  assert.equal(fs.existsSync(candado), true, 'el candado ajeno no se toca');

  fs.rmdirSync(candado);
  assert.equal(registrarEn(dirKIs, { titulo: 'Ahora sí' }, new Date('2026-11-22T16:05:00Z')).ok, true);
  assert.equal(fs.existsSync(candado), false, 'el propio se suelta al terminar');
});

/* ─── leerBitacora ───────────────────────────────────────────── */

test('leerBitacora: devuelve lo que escribió registrar, de más reciente a más antiguo', (t) => {
  const dirKIs = almacenTemporal(t);
  const leerAhora = (extra = {}) => leerBitacora('bitacora-acme', { dirKIs, ahora: new Date('2026-12-10T12:00:00Z'), ...extra });
  assert.deepEqual(leerAhora(), { existe: false, entradas: [], abiertos: [], reglas: [], decisiones: [] }, 'sin bitácora');

  const a = registrarEn(dirKIs, {
    titulo: 'Arranque', hecho: ['Montado el repo', 'Primer despliegue'], pendiente: ['Poner dominio', 'Configurar copias'],
    decisiones: ['Se usa la base gestionada'], fallos: [{ fallo: 'Se desplegó sin migrar', regla: 'Migrar antes de desplegar' }], sesion: 's1',
  }, new Date('2026-11-10T09:00:00Z'));
  registrarEn(dirKIs, {
    titulo: 'Dominio', hecho: ['Dominio apuntado'], resueltos: ['p-1'], pendiente: ['Renovar el certificado'],
    decisiones: ['El dominio lo paga Nacho'], fallos: ['Se desplegó otra vez sin migrar → Migrar antes de desplegar', 'El DNS tardó → Avisar de la espera'], sesion: 's2',
  }, new Date('2026-11-12T09:00:00Z'));
  registrarEn(dirKIs, { titulo: 'Retoque', hecho: ['Ajustado el pie'], sesion: 's2', auto: true }, new Date('2026-11-12T09:30:00Z'));
  registrarEn(dirKIs, { titulo: 'Cierre automático', hecho: ['Ficheros tocados: 2'], sesion: 's3', auto: true }, new Date('2026-12-01T09:00:00Z'));

  const b = leerAhora();
  assert.equal(b.existe, true);
  assert.deepEqual(b.entradas.map((e) => e.titulo), ['(automática) Cierre automático', 'Dominio', 'Arranque']);
  assert.deepEqual(b.entradas.map((e) => e.auto), [true, false, false], 'la entrada ampliada tiene una parte escrita a mano');
  assert.deepEqual(b.entradas[2], {
    id: a.entradaId,
    fecha: '2026-11-10',
    hora: '10:00',
    titulo: 'Arranque',
    sesion: 's1',
    auto: false,
    ampliaciones: 0,
    hecho: ['Montado el repo', 'Primer despliegue'],
    pendiente: [{ id: 'p-1', texto: 'Poner dominio' }, { id: 'p-2', texto: 'Configurar copias' }],
    decisiones: ['Se usa la base gestionada'],
    fallos: [{ fallo: 'Se desplegó sin migrar', regla: 'Migrar antes de desplegar' }],
    resueltos: [],
  });
  assert.equal(b.entradas[1].ampliaciones, 1);
  assert.deepEqual(b.entradas[1].hecho, ['Dominio apuntado', 'Ajustado el pie']);
  assert.deepEqual(b.entradas[1].resueltos, ['p-1']);
  assert.deepEqual(b.abiertos, [
    { id: 'p-3', texto: 'Renovar el certificado', fecha: '2026-11-12' },
    { id: 'p-2', texto: 'Configurar copias', fecha: '2026-11-10' },
  ]);
  assert.deepEqual(b.reglas, [
    { regla: 'Migrar antes de desplegar', fallo: 'Se desplegó otra vez sin migrar', fecha: '2026-11-12' },
    { regla: 'Avisar de la espera', fallo: 'El DNS tardó', fecha: '2026-11-12' },
  ], 'sin duplicados exactos: de la regla repetida queda la aparición más reciente');
  assert.deepEqual(b.decisiones, [
    { texto: 'El dominio lo paga Nacho', fecha: '2026-11-12' },
    { texto: 'Se usa la base gestionada', fecha: '2026-11-10' },
  ]);
});

const A_MANO = `# Bitácora — Panel de ejemplo · 2026-11

Texto suelto que alguien dejó aquí.
- y una viñeta que no es de ninguna entrada

## 2026-11-03 · Entrada escrita a mano

**Hecho:**
Montado el panel, sin viñeta
- Segundo punto
  que continúa en la línea siguiente

**Pendientes**
- [p-4] Revisar permisos
- Pendiente sin id

**Decisiones**
* Nacho prefiere el tema claro

**Una etiqueta que no existe**
- esto se ignora

**Fallos**
- Se borró la caché sin avisar. Regla: avisar antes de borrar
- Fallo: otro distinto → Regla: avisar antes de borrar

## Notas mías

**Hecho**
- esto no es de ninguna entrada

## 2026-11-05 9:05 - Otra a mano
<!-- un comentario cualquiera -->

**Hecho**
- Cerrado lo de permisos

#### Un subtítulo raro
- esto tampoco cuenta

**Resuelto**:
- p-4 — hecho
`;

test('leerBitacora: entiende un fichero editado a mano (sin marca, sin hora, etiquetas distintas, CRLF)', (t) => {
  const dirKIs = almacenTemporal(t);
  crearKi(dirKIs, 'bitacora-panel-ejemplo');
  const ruta = path.join(dirKIs, 'bitacora-panel-ejemplo', 'artifacts', '2026-11.md');
  const esperado = {
    existe: true,
    entradas: [
      {
        id: '', fecha: '2026-11-05', hora: '09:05', titulo: 'Otra a mano', sesion: '-', auto: false, ampliaciones: 0,
        hecho: ['Cerrado lo de permisos'], pendiente: [], decisiones: [], fallos: [], resueltos: ['p-4'],
      },
      {
        id: '', fecha: '2026-11-03', hora: '', titulo: 'Entrada escrita a mano', sesion: '-', auto: false, ampliaciones: 0,
        hecho: ['Montado el panel, sin viñeta', 'Segundo punto que continúa en la línea siguiente'],
        pendiente: [{ id: 'p-4', texto: 'Revisar permisos' }, { id: '', texto: 'Pendiente sin id' }],
        decisiones: ['Nacho prefiere el tema claro'],
        fallos: [{ fallo: 'Se borró la caché sin avisar', regla: 'avisar antes de borrar' }, { fallo: 'otro distinto', regla: 'avisar antes de borrar' }],
        resueltos: [],
      },
    ],
    abiertos: [{ id: '', texto: 'Pendiente sin id', fecha: '2026-11-03' }],
    reglas: [{ regla: 'avisar antes de borrar', fallo: 'Se borró la caché sin avisar', fecha: '2026-11-03' }],
    decisiones: [{ texto: 'Nacho prefiere el tema claro', fecha: '2026-11-03' }],
  };
  for (const [nombre, texto] of [['LF', A_MANO], ['CRLF', A_MANO.replaceAll('\n', '\r\n')]]) {
    fs.writeFileSync(ruta, texto);
    assert.deepEqual(leerBitacora('bitacora-panel-ejemplo', { dirKIs, ahora: DIA_22 }), esperado, nombre);
  }
  // Y registrar sigue escribiendo detrás de lo editado a mano, sin repetir el id que ya existe.
  const r = registrar({ proyecto: { id: 'panel-ejemplo' }, titulo: 'Sigue', hecho: ['x'], pendiente: ['nuevo'] }, { dirKIs, ahora: DIA_22 });
  assert.deepEqual(r.pendientes, [{ id: 'p-5', texto: 'nuevo' }]);
});

test('leerBitacora: un id repetido no nace cerrado, y los pendientes repetidos no se duplican', (t) => {
  const dirKIs = almacenTemporal(t);
  crearKi(dirKIs, 'bitacora-acme');
  fs.writeFileSync(path.join(dirKIs, 'bitacora-acme', 'artifacts', '2026-11.md'), [
    '## 2026-11-01 10:00 · Uno', '**Pendiente**', '- [p-1] el viejo', '',
    '## 2026-11-02 10:00 · Dos', '**Resuelto**', '- p-1', '',
    '## 2026-11-03 10:00 · Tres (el contador volvió a empezar)', '**Pendiente**', '- [p-1] el nuevo', '- [p-2] repetido', '',
    '## 2026-11-04 10:00 · Cuatro', '**Pendiente**', '- [p-2] repetido', '- [p-2] mismo id, otro texto', '',
  ].join('\n'));
  assert.deepEqual(leerBitacora('bitacora-acme', { dirKIs, ahora: DIA_22 }).abiertos, [
    { id: 'p-2', texto: 'mismo id, otro texto', fecha: '2026-11-04' },
    { id: 'p-2', texto: 'repetido', fecha: '2026-11-03' },
    { id: 'p-1', texto: 'el nuevo', fecha: '2026-11-03' },
  ]);
});

test('leerBitacora: con basura no lanza, no se cuelga y sigue leyendo lo que sí entiende', (t) => {
  const dirKIs = almacenTemporal(t);
  const buena = registrarEn(dirKIs, { pendiente: ['el bueno'] }, new Date('2026-11-20T10:00:00Z'));
  const art = path.dirname(buena.ruta);
  const basura = Buffer.alloc(200000);
  for (let i = 0; i < basura.length; i++) basura[i] = (i * 7919 + 13) % 256;
  fs.writeFileSync(path.join(art, '2026-10.md'), basura);
  fs.writeFileSync(path.join(art, '2026-09.md'), [
    `## ${' '.repeat(50000)}`,
    `## 2026-09-01 10:00 · ${'t'.repeat(100000)}`,
    `**${' '.repeat(50000)}`,
    `**Hecho${' '.repeat(50000)}**${' '.repeat(50000)}x`,
    `- ${'-'.repeat(100000)} x`,
    `**Fallos**`,
    `- ${'.'.repeat(60000)}x Regla: ${'-'.repeat(60000)}`,
    `<!-- norma:entrada ${'>'.repeat(50000)}`,
    `<!--${' '.repeat(50000)}norma:entrada`,
    '**Resuelto**',
    `- p-${'9'.repeat(5000)}`,
    `- ${'p-1, '.repeat(20000)}`,
  ].join('\n'));
  fs.writeFileSync(path.join(art, '2026-08.md'), '');
  fs.mkdirSync(path.join(art, '2026-07.md'));
  fs.writeFileSync(path.join(art, '2026-13.md'), '## 2026-13-01 10:00 · mes imposible\n**Hecho**\n- no\n');
  fs.writeFileSync(path.join(art, 'notas-2026-11.md'), '## 2026-11-01 10:00 · no es un fichero mensual\n**Pendiente**\n- [p-70] no\n');

  const inicio = Date.now();
  const leida = leerBitacora('bitacora-acme', { dirKIs, meses: 12, ahora: new Date('2026-11-21T10:00:00Z') });
  assert.ok(Date.now() - inicio < 3000, `sin retroceso catastrófico (tardó ${Date.now() - inicio} ms)`);
  assert.equal(leida.existe, true);
  assert.equal(leida.entradas[0].titulo, 'Tarea de prueba');
  assert.ok(leida.abiertos.some((p) => p.id === 'p-1' && p.texto === 'el bueno'));
  assert.equal(leida.entradas.some((e) => e.titulo.includes('mes imposible') || e.titulo.includes('no es un fichero mensual')), false);
  for (const e of leida.entradas) assert.ok(e.titulo.length <= 4000 && e.hecho.every((h) => h.length <= 2000), 'lo leído va acotado');

  // Ids imposibles, almacenes que no existen y argumentos absurdos: bitácora vacía, sin lanzar.
  const vacia = { existe: false, entradas: [], abiertos: [], reglas: [], decisiones: [] };
  for (const id of ['../bitacora-acme', '', null, undefined, {}, 'A', 'a/b']) assert.deepEqual(leerBitacora(id, { dirKIs }), vacia);
  assert.deepEqual(leerBitacora('bitacora-acme'), vacia);
  assert.deepEqual(leerBitacora('bitacora-acme', null), vacia);
  assert.deepEqual(leerBitacora('bitacora-acme', { dirKIs: path.join(dirKIs, 'no-existe') }), vacia);
  assert.equal(leerBitacora('bitacora-acme', { dirKIs, meses: 'muchos', ahora: 'ayer' }).existe, true);
});

test('leerBitacora: solo los últimos N meses, y las dos familias de ficheros mensuales', (t) => {
  const dirKIs = almacenTemporal(t);
  crearKi(dirKIs, 'ficha-con-notas');
  const art = path.join(dirKIs, 'ficha-con-notas', 'artifacts');
  const entrada = (dia, titulo) => `## ${dia} 10:00 · ${titulo}\n\n**Hecho**\n- algo\n\n`;
  fs.writeFileSync(path.join(art, '2026-12.md'), entrada('2026-12-01', 'futuro'));
  fs.writeFileSync(path.join(art, '2026-11.md'), entrada('2026-11-10', 'noviembre') + entrada('2026-11-20', 'noviembre tarde'));
  fs.writeFileSync(path.join(art, 'bitacora-2026-11.md'), entrada('2026-11-15', 'noviembre, modo ki'));
  fs.writeFileSync(path.join(art, '2026-06.md'), entrada('2026-06-10', 'junio'));
  fs.writeFileSync(path.join(art, 'bitacora-2026-05.md'), entrada('2026-05-10', 'mayo'));
  fs.writeFileSync(path.join(art, '2025-11.md'), entrada('2025-11-10', 'hace un año'));
  const titulos = (meses) => leerBitacora('ficha-con-notas', { dirKIs, meses, ahora: DIA_22 }).entradas.map((e) => e.titulo);

  assert.deepEqual(titulos(undefined), ['futuro', 'noviembre tarde', 'noviembre, modo ki', 'noviembre', 'junio'], 'por defecto, 6 meses');
  assert.deepEqual(titulos(1), ['futuro', 'noviembre tarde', 'noviembre, modo ki', 'noviembre']);
  assert.deepEqual(titulos(7).at(-1), 'mayo');
  assert.deepEqual(titulos(13).at(-1), 'hace un año');
  assert.deepEqual(titulos(-3), titulos(6), 'un número de meses absurdo vale por el de defecto');
});
