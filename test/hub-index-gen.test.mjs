// Tests de scripts/hub-index-gen.mjs (índices de hub que se mantienen solos) con almacenes
// sintéticos. Cada almacén vive en <tmp>/knowledge para que la papelera (<dir>/../_papelera)
// caiga dentro de la carpeta temporal y se borre con ella.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generarIndices, planificarIndice, sanearTitulo, corregirCabecera, construirArtefacto, formatearInforme,
  MARCA_INICIO, MARCA_FIN, ARTEFACTO_AUTO, POR_DEFECTO,
} from '../scripts/hub-index-gen.mjs';
import { analyzeHubIndexes, extractLinks, splitAutoBlock, loadStore } from '../scripts/hub-index-lint.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'hub-index-gen.mjs');
const DIA = 86400000;
const AHORA = Date.parse('2026-11-22T12:00:00Z');
const INDICE = 'indice-hub-acme';

function almacen() {
  const raiz = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-index-gen-'));
  const dir = path.join(raiz, 'knowledge');
  fs.mkdirSync(dir);
  return { raiz, dir, papelera: path.join(raiz, '_papelera', 'hub-index-gen') };
}

function ki(dir, id, meta, cuerpo = 'x', artefacto = 'context.md') {
  fs.mkdirSync(path.join(dir, id, 'artifacts'), { recursive: true });
  fs.writeFileSync(path.join(dir, id, 'metadata.json'), JSON.stringify(meta, null, 2));
  if (cuerpo !== null) fs.writeFileSync(path.join(dir, id, 'artifacts', artefacto), cuerpo);
}

const ruta = (dir, id, artefacto = 'context.md') => path.join(dir, id, 'artifacts', artefacto);
const leer = (dir, id, artefacto = 'context.md') => fs.readFileSync(ruta(dir, id, artefacto), 'utf-8');
const meta = (dir, id) => JSON.parse(fs.readFileSync(path.join(dir, id, 'metadata.json'), 'utf-8'));
const ficha = (dir, id, titulo, creada, resumen = 'resumen') => ki(dir, id, { title: titulo, summary: resumen, createdAt: creada });

// Contenido, fecha de modificación e inodo de cada fichero: un rename atómico cambia el inodo
// aunque el contenido sea idéntico, así que «foto igual» significa «no se ha escrito nada».
function foto(raiz) {
  const out = {};
  const anda = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) anda(p);
      else {
        const st = fs.statSync(p);
        out[path.relative(raiz, p)] = `${fs.readFileSync(p).toString('base64')}|${st.mtimeMs}|${st.ino}`;
      }
    }
  };
  anda(raiz);
  return out;
}

const CURADO = [
  '# [acme] ÍNDICE del hub — Acme',
  '',
  '> 2026-09-09 · **3 KIs** en el hub · lee esto ANTES de buscar',
  '',
  '## ⭐ Empieza por aquí',
  '',
  '- [[acme-maestro]] — el maestro vivo',
  '- [[acme-viejo]] — maestro que ya está sellado',
  '',
  '## 📌 Estado a 2026-09-09',
  '',
  '- [[acme-plan|el plan]] y un enlace roto: [[acme-fantasma]]',
].join('\n'); // sin salto de línea final, como 9 de los 13 índices reales

// Hub «acme»: 7 fichas (3 enlazadas, 2 recientes sin enlazar, 1 antigua y 1 sellada) y otra de otro hub.
function acme(dir, curado = CURADO) {
  ki(dir, INDICE, { title: '[acme] ÍNDICE del hub — Acme', summary: 'Mapa del hub', createdAt: '2026-08-01T00:00:00Z', updatedAt: '2026-09-09T00:00:00.000Z', references: ['una-referencia'] }, curado);
  ficha(dir, 'acme-maestro', '[acme] Maestro', '2026-08-01T00:00:00Z');
  ficha(dir, 'acme-viejo', '[acme] Viejo', '2026-08-01T00:00:00Z', '⚠️ DESFASADO (9-sep-2026): la verdad está en [[acme-maestro]]');
  ficha(dir, 'acme-plan', '[acme] Plan', '2026-08-10T00:00:00Z');
  ficha(dir, 'acme-nueva-1', '[acme] Nueva uno', '2026-11-20T08:00:00Z', 'Token: sk-ESTO-NO-DEBE-COPIARSE');
  ficha(dir, 'acme-nueva-2', '[acme] Nueva dos', '2026-11-10T08:00:00Z');
  ficha(dir, 'acme-antigua', '[Acme] Antigua', '2026-06-15T00:00:00Z');
  ficha(dir, 'acme-sellada', '[acme] Sellada sin enlazar', '2026-11-15T00:00:00Z', '⚠️ DESFASADO (16-nov-2026): motivo');
  ficha(dir, 'otra-cosa', '[tienda-demo] De otro hub', '2026-11-15T00:00:00Z');
  return curado;
}

const limpiar = (a) => fs.rmSync(a.raiz, { recursive: true, force: true });
const aplicar = (dir, extra = {}) => generarIndices(dir, { aplicar: true, ahora: AHORA, ...extra });
const copias = (a, indice = INDICE) => (fs.existsSync(path.join(a.papelera, indice)) ? fs.readdirSync(path.join(a.papelera, indice)).sort() : []);

test('sanearTitulo: una sola línea, sin enlaces, imágenes ni HTML', () => {
  const malos = [
    'Título\ncon salto\r\ny otro\u{2028}más',
    'Con [[enlace-colado]] dentro',
    'Corchetes ]] sueltos [[ y anidados [[[[x]]]]',
    'Imagen ![rastro](http://ejemplo.test/p.png) y [enlace](http://ejemplo.test)',
    'Cierra el bloque <!-- auto:hub-index:fin --> y abre <script>alert(1)</script>',
    'Controles \x00\x07\x1b y sentido \u{202e} invertido \u{2066}',
    `Largo ${'ñ'.repeat(5000)}`,
    `Emoji al borde ${'🤖'.repeat(400)}`,
    '[\u{200e}[separados por una marca invisible]\u{200f}]',
  ];
  for (const malo of malos) {
    const t = sanearTitulo(malo);
    assert.doesNotMatch(t, /[\p{Cc}\p{Zl}\p{Zp}\u{202e}\u{2066}]/u, `caracteres de control en: ${t}`);
    assert.ok(!t.includes('[[') && !t.includes(']]'), `dobles corchetes en: ${t}`);
    assert.ok(!t.includes(']('), `enlace o imagen en: ${t}`);
    assert.ok(!t.includes('<!--') && !t.includes('<script'), `HTML en: ${t}`);
    assert.ok(Array.from(t).length <= 200, `demasiado largo: ${Array.from(t).length}`);
    assert.deepEqual(extractLinks(`- [[ficha]] — ${t} (2026-11-22)`), ['ficha'], 'el título no debe añadir enlaces a la línea');
    assert.equal(t.isWellFormed(), true, 'no debe partir un par suplente');
  }
  assert.equal(sanearTitulo('  [acme]   Normal, con `código` y 2 < 3  '), '[acme] Normal, con `código` y 2 < 3');
  assert.equal(sanearTitulo(''), '(sin título)');
  assert.equal(sanearTitulo(null), '(sin título)');
  assert.equal(sanearTitulo(undefined), '(sin título)');
  assert.equal(sanearTitulo(42), '42');
  assert.equal(sanearTitulo({ a: 1 }), '[object Object]');
  const inicio = Date.now();
  sanearTitulo('[['.repeat(500000));
  assert.ok(Date.now() - inicio < 2000, 'un título enorme no debe atascar el generador');
});

test('corregirCabecera: cambia solo el número y respeta lo que cuenta cada cabecera', () => {
  const caso = (cabecera, fichas) => corregirCabecera(`# t\n\n${cabecera}\n\ncuerpo con 99 KIs que no es cabecera\n`, fichas);

  let r = caso('> 2026-09-09 · **3 KIs** en el hub (2 + este índice) · lee esto', 7);
  assert.equal(r.estado, 'corregida');
  assert.deepEqual([r.antes, r.despues], [3, 8]);
  assert.equal(r.texto, '# t\n\n> 2026-09-09 · **8 KIs** en el hub (2 + este índice) · lee esto\n\ncuerpo con 99 KIs que no es cabecera\n');

  r = caso('> Estado · 156 **KIs** en total', 288);
  assert.match(r.texto, /> Estado · 289 \*\*KIs\*\* en total/);

  // Con punto de millar se conserva el formato; sin él, tampoco se inventa.
  assert.match(caso('> 9-sep · **1.156 KIs** en el hub', 1289).texto, /\*\*1\.290 KIs\*\*/);
  assert.match(caso('> 9-sep · **999 KIs** en el hub', 1289).texto, /\*\*1290 KIs\*\*/);

  // Cabeceras que dejan el índice fuera de la cuenta: se escribe el número de fichas, sin sumar.
  r = caso('> Actualizado el **2026-10-11** · **11 KIs de contenido + este índice** (`indice-hub-acme`)', 30);
  assert.deepEqual([r.antes, r.despues], [11, 30]);
  assert.match(r.texto, /\*\*30 KIs de contenido \+ este índice\*\*/);
  r = caso('> Puesto al día · **245 KIs** con prefijo `[acme]` (más este índice). Lo demás', 245);
  assert.equal(r.estado, 'correcta');
  r = caso('> Actualizado · 18 KIs en el hub (17 + este índice; antes 11)', 18);
  assert.deepEqual([r.estado, r.despues], ['corregida', 19]);

  // Ya está bien: el texto vuelve idéntico.
  const bien = '> 2026-09-09 · 8 KIs en el hub';
  r = corregirCabecera(bien, 7);
  assert.equal(r.estado, 'correcta');
  assert.equal(r.texto, bien);

  // Sin recuento en la PRIMERA línea «>» no se toca nada, aunque otra cita posterior lo tenga.
  const sinRecuento = '# t\n\n> 🐧 **Novedades (17-sep-2026):**\n> otra cita con 5 KIs\n';
  r = corregirCabecera(sinRecuento, 7);
  assert.equal(r.estado, 'sin-recuento');
  assert.equal(r.texto, sinRecuento);

  r = corregirCabecera('# t\n\nsin cita, aunque diga 5 KIs\n', 7);
  assert.equal(r.estado, 'sin-cabecera');
  assert.equal(r.texto, '# t\n\nsin cita, aunque diga 5 KIs\n');
});

test('simulación (por defecto): informa de lo que cambiaría y no escribe nada', () => {
  const a = almacen();
  try {
    acme(a.dir);
    const antes = foto(a.raiz);
    const res = generarIndices(a.dir, { ahora: AHORA });
    assert.deepEqual(foto(a.raiz), antes, 'la simulación no debe tocar el almacén ni crear la papelera');
    assert.equal(res.aplicar, false);
    assert.equal(res.error, null);
    assert.deepEqual(res.resumen, { indices: 1, actualizados: 0, cambiarian: 1, sinCambios: 0, omitidos: 0, errores: 0 });
    const r = res.indices[0];
    assert.equal(r.estado, 'cambiaria');
    assert.deepEqual([r.hub, r.indice, r.fichas, r.total, r.enlazadas, r.sinEnlazar, r.selladasSinEnlazar], ['acme', INDICE, 7, 8, 3, 4, 1]);
    assert.deepEqual(r.recientes, { total: 2, enBloque: 2 });
    assert.deepEqual(r.cabecera, { estado: 'corregida', antes: 3, despues: 8 });
    assert.equal(r.contexto.accion, 'insertado');
    assert.equal(r.contexto.bytesAntes, Buffer.byteLength(CURADO));
    assert.ok(r.contexto.bytesDespues > r.contexto.bytesAntes);
    assert.deepEqual([r.artefacto.accion, r.artefacto.fichas, r.artefacto.bytesAntes], ['escrito', 4, 0]);
    assert.deepEqual(r.enlacesRotos, ['acme-fantasma']);
    assert.deepEqual(r.maestrosSellados, ['acme-viejo']);
    assert.equal(r.copia, null);
    const texto = formatearInforme(res);
    assert.match(texto, /simulación \(no se ha escrito nada\)/);
    assert.match(texto, /\| acme \| 7 \| 3 \| 4 \| 2 de 2 \| 3 → 8 \|/);
    assert.match(texto, /Usa --aplicar para escribir\./);
  } finally { limpiar(a); }
});

test('--aplicar: inserta el bloque al final, corrige la cabecera y no toca nada más', () => {
  const a = almacen();
  try {
    const original = acme(a.dir);
    const res = aplicar(a.dir);
    assert.equal(res.indices[0].estado, 'actualizado');
    assert.equal(res.indices[0].contexto.accion, 'insertado');

    const nuevo = leer(a.dir, INDICE);
    const curadoEsperado = original.replace('**3 KIs**', '**8 KIs**');
    // Fuera de los marcadores: el número de la cabecera y los saltos de línea que separan el bloque.
    assert.ok(nuevo.startsWith(`${curadoEsperado}\n\n${MARCA_INICIO}\n`), 'lo curado debe quedar intacto delante del bloque');
    assert.ok(nuevo.endsWith(`\n${MARCA_FIN}\n`));
    const partes = splitAutoBlock(nuevo);
    assert.equal(partes.state, 'ok');
    assert.equal(partes.curated, `${curadoEsperado}\n\n\n`);

    const bloque = partes.block.split('\n');
    assert.deepEqual(bloque.filter((l) => l.startsWith('#')), [
      '## 🤖 Mantenido automáticamente — 2026-11-22',
      '### Fichas recientes sin enlazar arriba',
      '### Enlaces rotos',
      '### Maestros sellados',
    ]);
    assert.ok(bloque.includes('**Fichas del hub:** 7 (+ este índice) · **enlazadas desde este índice:** 3 · **sin enlazar:** 4 (1 de ellas selladas)'));
    assert.ok(bloque.includes('Creadas en los últimos 45 días: 2.'));
    // Más recientes primero; la sellada y la antigua no son «recientes».
    assert.deepEqual(bloque.filter((l) => l.startsWith('- [[acme-nueva')), [
      '- [[acme-nueva-1]] — [acme] Nueva uno (2026-11-20)',
      '- [[acme-nueva-2]] — [acme] Nueva dos (2026-11-10)',
    ]);
    assert.ok(bloque.includes('Todas las fichas sin enlazar (4): ver el artefacto `auto-sin-enlazar.md` de este índice.'));
    assert.ok(bloque.includes('- `acme-fantasma`'), 'el enlace roto va como código para no crear otro enlace roto');
    assert.ok(bloque.includes('- [[acme-viejo]] — [acme] Viejo'));
    assert.ok(!partes.block.split('\n').some((l) => l.startsWith('>')), 'el bloque no debe tener líneas «>»: la cabecera es la primera');

    // Solo id, título y fecha: nada de resúmenes (pueden llevar credenciales).
    const artefacto = leer(a.dir, INDICE, ARTEFACTO_AUTO);
    for (const texto of [nuevo, artefacto]) {
      assert.ok(!texto.includes('sk-ESTO-NO-DEBE-COPIARSE'));
      assert.ok(!texto.includes('motivo'));
    }

    // Copia de lo que había, fuera del almacén.
    assert.equal(copias(a).length, 1);
    assert.match(copias(a)[0], /^\d{8}T\d{9}Z-context\.md$/);
    assert.equal(fs.readFileSync(path.join(a.papelera, INDICE, copias(a)[0]), 'utf-8'), original);
    assert.equal(res.indices[0].copia, path.join(a.papelera, INDICE, copias(a)[0]));

    // metadata.json: solo cambia updatedAt.
    const m = meta(a.dir, INDICE);
    assert.notEqual(m.updatedAt, '2026-09-09T00:00:00.000Z');
    assert.ok(Number.isFinite(Date.parse(m.updatedAt)));
    assert.deepEqual({ ...m, updatedAt: null }, { title: '[acme] ÍNDICE del hub — Acme', summary: 'Mapa del hub', createdAt: '2026-08-01T00:00:00Z', updatedAt: null, references: ['una-referencia'] });
    assert.match(fs.readFileSync(path.join(a.dir, INDICE, 'metadata.json'), 'utf-8'), /^\{\n {2}"title"/);

    // Ni temporales olvidados ni ficheros de más.
    assert.deepEqual(fs.readdirSync(path.join(a.dir, INDICE)).sort(), ['artifacts', 'metadata.json']);
    assert.deepEqual(fs.readdirSync(path.join(a.dir, INDICE, 'artifacts')).sort(), [ARTEFACTO_AUTO, 'context.md']);
    assert.equal(fs.readFileSync(ruta(a.dir, 'acme-maestro'), 'utf-8'), 'x', 'las demás fichas no se tocan');
  } finally { limpiar(a); }
});

test('artefacto auto-sin-enlazar.md: lista completa por mes, y se borra cuando ya no hace falta', () => {
  const a = almacen();
  try {
    acme(a.dir);
    aplicar(a.dir);
    const artefacto = leer(a.dir, INDICE, ARTEFACTO_AUTO);
    assert.match(artefacto, /^# \[acme\] Fichas sin enlazar en el índice \(lista automática\)\n/);
    assert.match(artefacto, /\*\*4 fichas sin enlazar\*\* \(1 con ⚠️: selladas como desfasadas\)\./);
    assert.deepEqual(artefacto.split('\n').filter((l) => l.startsWith('## ') || l.startsWith('- ')), [
      '## 2026-11 (3)',
      '- [[acme-nueva-1]] — [acme] Nueva uno',
      '- [[acme-sellada]] — [acme] Sellada sin enlazar · ⚠️ sellada',
      '- [[acme-nueva-2]] — [acme] Nueva dos',
      '## 2026-06 (1)',
      '- [[acme-antigua]] — [Acme] Antigua',
    ]);
    assert.ok(artefacto.endsWith('\n'));
    assert.doesNotMatch(artefacto, /2026-11-22/, 'sin fecha de generación: solo cambia si cambia la lista');

    // Se enlaza todo a mano en la parte curada: ya no queda nada sin enlazar.
    const conTodo = leer(a.dir, INDICE).replace('## 📌 Estado a 2026-09-09', '## 📌 Estado a 2026-11-22\n\n- [[acme-nueva-1]] · [[acme-nueva-2]] · [[acme-antigua]] · [[acme-sellada]]');
    fs.writeFileSync(ruta(a.dir, INDICE), conTodo);
    const res = aplicar(a.dir);
    const r = res.indices[0];
    assert.equal(r.estado, 'actualizado');
    assert.deepEqual([r.sinEnlazar, r.enlazadas, r.artefacto.accion, r.contexto.accion], [0, 7, 'borrado', 'sustituido']);
    assert.equal(fs.existsSync(ruta(a.dir, INDICE, ARTEFACTO_AUTO)), false);
    const bloque = splitAutoBlock(leer(a.dir, INDICE)).block;
    assert.match(bloque, /\*\*sin enlazar:\*\* 0$/m);
    assert.doesNotMatch(bloque, /Fichas recientes sin enlazar|ver el artefacto/);
    assert.equal(aplicar(a.dir).indices[0].artefacto.accion, 'no-hace-falta');
    assert.equal(construirArtefacto('acme', []), null);
  } finally { limpiar(a); }
});

test('idempotencia: sin novedades no reescribe; la fecha sola solo se renueva con el latido', () => {
  const a = almacen();
  try {
    acme(a.dir);
    aplicar(a.dir);
    const tras1 = foto(a.raiz);

    let res = aplicar(a.dir);
    assert.equal(res.indices[0].estado, 'sin-cambios');
    assert.equal(res.indices[0].contexto.accion, 'sin-cambios');
    assert.equal(res.indices[0].artefacto.accion, 'sin-cambios');
    assert.deepEqual(foto(a.raiz), tras1, 'la segunda pasada no debe escribir nada (ni metadata ni copias)');

    // Tres días después, sin fichas nuevas: la fecha del bloque NO es motivo para reescribir.
    res = aplicar(a.dir, { ahora: AHORA + 3 * DIA });
    assert.equal(res.indices[0].estado, 'sin-cambios');
    assert.equal(res.indices[0].contexto.fechaBloque, '2026-11-22');
    // Un mes después y sin latido: tampoco.
    res = aplicar(a.dir, { ahora: AHORA + 30 * DIA, refrescarDias: 0 });
    assert.equal(res.indices[0].estado, 'sin-cambios');
    assert.deepEqual(foto(a.raiz), tras1);

    // Latido: a los 7 días se renueva la fecha (el lint da por viejo un bloque de más de 7).
    const antes = leer(a.dir, INDICE);
    res = aplicar(a.dir, { ahora: AHORA + 7 * DIA });
    assert.equal(res.indices[0].estado, 'actualizado');
    assert.equal(res.indices[0].contexto.accion, 'latido');
    const despues = leer(a.dir, INDICE);
    assert.equal(despues, antes.replace('automáticamente — 2026-11-22', 'automáticamente — 2026-11-29'), 'el latido solo cambia la fecha');
    assert.equal(copias(a).length, 2);
    assert.equal(aplicar(a.dir, { ahora: AHORA + 7 * DIA }).indices[0].estado, 'sin-cambios');

    // Cuando una reciente deja de serlo (pasan los 45 días), eso sí es un cambio de verdad.
    res = aplicar(a.dir, { ahora: Date.parse('2026-12-27T12:00:00Z'), refrescarDias: 0 });
    assert.equal(res.indices[0].contexto.accion, 'sustituido');
    assert.deepEqual(res.indices[0].recientes, { total: 1, enBloque: 1 });
  } finally { limpiar(a); }
});

test('sustitución: rehace solo lo que hay entre los marcadores, esté donde esté el bloque', () => {
  const a = almacen();
  try {
    acme(a.dir);
    aplicar(a.dir);
    // Alguien cura el índice: enlaza una ficha arriba y escribe una sección DESPUÉS del bloque.
    const editado = `${leer(a.dir, INDICE).replace('- [[acme-maestro]] — el maestro vivo', '- [[acme-maestro]] — el maestro vivo\n- [[acme-nueva-1]] — recién enlazada a mano')}\n## Notas al pie\n\nTexto curado detrás del bloque, sin salto final.`;
    fs.writeFileSync(ruta(a.dir, INDICE), editado);
    ficha(a.dir, 'acme-nueva-3', '[acme] Nueva tres', '2026-11-22T09:00:00Z');
    const previo = splitAutoBlock(editado);

    const res = aplicar(a.dir);
    const r = res.indices[0];
    assert.equal(r.contexto.accion, 'sustituido');
    assert.deepEqual([r.fichas, r.enlazadas, r.sinEnlazar], [8, 4, 4]);
    assert.deepEqual(r.cabecera, { estado: 'corregida', antes: 8, despues: 9 });

    const nuevo = leer(a.dir, INDICE);
    const partes = splitAutoBlock(nuevo);
    assert.equal(partes.state, 'ok', 'debe seguir habiendo un único par de marcadores');
    assert.equal(nuevo.split(MARCA_INICIO).length, 2);
    assert.equal(nuevo.split(MARCA_FIN).length, 2);
    assert.equal(partes.before, previo.before.replace('**8 KIs**', '**9 KIs**'));
    assert.equal(partes.after, previo.after, 'lo que hay detrás del bloque no se toca');
    assert.ok(nuevo.endsWith('Texto curado detrás del bloque, sin salto final.'));
    assert.deepEqual(partes.block.split('\n').filter((l) => l.startsWith('- [[acme-nueva')), [
      '- [[acme-nueva-3]] — [acme] Nueva tres (2026-11-22)',
      '- [[acme-nueva-2]] — [acme] Nueva dos (2026-11-10)',
    ]);
    assert.ok(!partes.block.includes('acme-nueva-1'), 'lo enlazado arriba sale del bloque');
    assert.ok(!leer(a.dir, INDICE, ARTEFACTO_AUTO).includes('acme-nueva-1'));
    assert.equal(copias(a).length, 2);
    assert.equal(fs.readFileSync(path.join(a.papelera, INDICE, copias(a)[1]), 'utf-8'), editado);
    assert.equal(aplicar(a.dir).indices[0].estado, 'sin-cambios');
  } finally { limpiar(a); }
});

test('bloque colocado arriba: la cabecera se busca también detrás del bloque', () => {
  const a = almacen();
  try {
    acme(a.dir);
    aplicar(a.dir);
    // Alguien sube el bloque al principio del fichero y, de paso, deja mal el recuento.
    const bloque = splitAutoBlock(leer(a.dir, INDICE)).block;
    fs.writeFileSync(ruta(a.dir, INDICE), `${bloque}\n\n${CURADO.replace('**3 KIs**', '**5 KIs**')}\n`);
    const r = aplicar(a.dir).indices[0];
    assert.equal(r.contexto.accion, 'sustituido');
    assert.deepEqual(r.cabecera, { estado: 'corregida', antes: 5, despues: 8 });
    const nuevo = leer(a.dir, INDICE);
    assert.equal(nuevo, `${bloque}\n\n${CURADO.replace('**3 KIs**', '**8 KIs**')}\n`, 'el bloque sigue arriba y solo cambia el número');
    assert.equal(aplicar(a.dir).indices[0].estado, 'sin-cambios');
  } finally { limpiar(a); }
});

test('cabecera sin recuento o sin cita: no se toca; con recuento correcto, tampoco', () => {
  const a = almacen();
  try {
    const sinRecuento = '# [acme] ÍNDICE\n\n> 🐧 **Novedades (17-sep-2026):** lee esto antes\n> segunda línea de la cita con 5 KIs\n\n- [[acme-a]]\n';
    ki(a.dir, INDICE, { title: '[acme] ÍNDICE', summary: 's' }, sinRecuento);
    ficha(a.dir, 'acme-a', '[acme] A', '2026-08-01T00:00:00Z');
    ki(a.dir, 'indice-hub-panel-ejemplo', { title: '[panel-ejemplo] ÍNDICE', summary: 's' }, '# [panel-ejemplo] ÍNDICE\n\nSin cita. Tiene 7 KIs, dice el texto.\n\n- [[panel-ejemplo-a]]\n');
    ficha(a.dir, 'panel-ejemplo-a', '[panel-ejemplo] A', '2026-08-01T00:00:00Z');
    ki(a.dir, 'indice-hub-tienda-demo', { title: '[tienda-demo] ÍNDICE', summary: 's' }, '# [tienda-demo] ÍNDICE\n\n> 2 KIs en el hub\n\n- [[tienda-demo-a]]\n');
    ficha(a.dir, 'tienda-demo-a', '[tienda-demo] A', '2026-08-01T00:00:00Z');

    const res = aplicar(a.dir);
    const por = Object.fromEntries(res.indices.map((r) => [r.hub, r]));
    assert.equal(por.acme.cabecera.estado, 'sin-recuento');
    assert.equal(por['panel-ejemplo'].cabecera.estado, 'sin-cabecera');
    assert.deepEqual(por['tienda-demo'].cabecera, { estado: 'correcta', antes: 2, despues: 2 });
    assert.ok(leer(a.dir, INDICE).startsWith(`${sinRecuento}\n${MARCA_INICIO}\n`), 'ya acababa en salto de línea: solo se añade uno más');
    assert.ok(leer(a.dir, 'indice-hub-panel-ejemplo').startsWith('# [panel-ejemplo] ÍNDICE\n\nSin cita. Tiene 7 KIs, dice el texto.\n'));
    assert.ok(leer(a.dir, 'indice-hub-tienda-demo').startsWith('# [tienda-demo] ÍNDICE\n\n> 2 KIs en el hub\n'));
    assert.match(formatearInforme(res), /\| acme \| 1 \| 1 \| 0 \| 0 de 0 \| sin recuento \|/);
  } finally { limpiar(a); }
});

test('títulos maliciosos: no rompen el bloque ni inventan enlaces', () => {
  const a = almacen();
  try {
    acme(a.dir);
    const veneno = `[acme] Mala\n## Inyectado\n${MARCA_FIN}\n${MARCA_INICIO}\n> 999 KIs\n[[acme-maestro]] ]] [[acme-inexistente|x]] ![p](http://ejemplo.test/p.png) <!-- c --> <script>`;
    ficha(a.dir, 'acme-mala', veneno, '2026-11-21T00:00:00Z');
    ficha(a.dir, 'acme-sin-titulo-util', '[acme]\n\n', '2026-11-21T01:00:00Z');
    const res = aplicar(a.dir);
    assert.equal(res.indices[0].estado, 'actualizado');

    const nuevo = leer(a.dir, INDICE);
    const partes = splitAutoBlock(nuevo);
    assert.equal(partes.state, 'ok', 'un título no puede abrir ni cerrar el bloque');
    assert.equal(nuevo.split('\n').filter((l) => l.trim() === MARCA_INICIO || l.trim() === MARCA_FIN).length, 2);
    assert.doesNotMatch(partes.block, /^## Inyectado/m);
    assert.doesNotMatch(partes.block, /^>/m);
    assert.ok(!partes.block.includes('](http'));
    assert.ok(!partes.block.includes('<!-- c') && !partes.block.includes('<script'));
    // Los únicos enlaces del bloque son los de las fichas que lista, una vez cada una.
    assert.deepEqual(extractLinks(partes.block), ['acme-sin-titulo-util', 'acme-mala', 'acme-nueva-1', 'acme-nueva-2', 'acme-viejo']);
    const artefacto = leer(a.dir, INDICE, ARTEFACTO_AUTO);
    assert.deepEqual(extractLinks(artefacto).sort(), ['acme-antigua', 'acme-mala', 'acme-nueva-1', 'acme-nueva-2', 'acme-sellada', 'acme-sin-titulo-util']);
    assert.equal(artefacto.split('\n').filter((l) => l.startsWith('## ')).length, 2, 'solo los encabezados de mes');
    // El «> 999 KIs» del título no se convierte en cabecera ni en enlace roto.
    assert.deepEqual(res.indices[0].cabecera, { estado: 'corregida', antes: 3, despues: 10 });
    assert.deepEqual(res.indices[0].enlacesRotos, ['acme-fantasma']);
    assert.equal(aplicar(a.dir).indices[0].estado, 'sin-cambios');

    const lint = analyzeHubIndexes(a.dir, { now: AHORA }).reports[0];
    assert.deepEqual(lint.coverageDetail, { curated: 3, autoOnly: 6, outside: 0 });
    assert.deepEqual(lint.brokenLinks, ['acme-fantasma']);
  } finally { limpiar(a); }
});

test('ids que no se pueden enlazar: van como texto y no apuntan a otra ficha', () => {
  const a = almacen();
  try {
    acme(a.dir);
    ficha(a.dir, 'acme-maestro]]cola', '[acme] Id raro', '2026-11-21T00:00:00Z');
    aplicar(a.dir);
    const bloque = splitAutoBlock(leer(a.dir, INDICE)).block;
    assert.match(bloque, /^- `acme-maestro\]cola` \(id no enlazable\) — \[acme\] Id raro \(2026-11-21\)$/m);
    assert.ok(!extractLinks(bloque).includes('acme-maestro'), 'no debe nacer un enlace a acme-maestro');
    const lint = analyzeHubIndexes(a.dir, { now: AHORA }).reports[0];
    assert.equal(lint.coverageDetail.outside, 1, 'el lint la sigue viendo fuera: hay que renombrarla a mano');
    assert.equal(aplicar(a.dir).indices[0].estado, 'sin-cambios');
  } finally { limpiar(a); }
});

test('papelera: una copia por cada context.md modificado y solo las 5 últimas', () => {
  const a = almacen();
  try {
    acme(a.dir);
    const carpeta = path.join(a.papelera, INDICE);
    const previos = [];
    for (let i = 0; i < 7; i++) {
      ficha(a.dir, `acme-tanda-${i}`, `[acme] Tanda ${i}`, '2026-11-21T00:00:00Z');
      previos.push(leer(a.dir, INDICE));
      assert.equal(aplicar(a.dir).indices[0].estado, 'actualizado');
      if (i === 0) fs.writeFileSync(path.join(carpeta, 'notas-de-nacho.txt'), 'esto no es una copia');
    }
    const nombres = copias(a).filter((n) => n !== 'notas-de-nacho.txt');
    assert.equal(nombres.length, 5);
    assert.deepEqual(nombres.map((n) => fs.readFileSync(path.join(carpeta, n), 'utf-8')), previos.slice(2), 'quedan las 5 más recientes, en orden');
    assert.equal(fs.readFileSync(path.join(carpeta, 'notas-de-nacho.txt'), 'utf-8'), 'esto no es una copia', 'solo se podan ficheros con el nombre de una copia');
    // Si solo cambia el artefacto (título de una ficha antigua), no hay copia nueva: context.md no se toca.
    const contexto = foto(path.join(a.dir, INDICE, 'artifacts'))['context.md'];
    ki(a.dir, 'acme-antigua', { title: '[acme] Antigua con otro título', summary: 's', createdAt: '2026-06-15T00:00:00Z' });
    const r = aplicar(a.dir).indices[0];
    assert.deepEqual([r.estado, r.contexto.accion, r.artefacto.accion, r.copia], ['actualizado', 'sin-cambios', 'escrito', null]);
    assert.equal(foto(path.join(a.dir, INDICE, 'artifacts'))['context.md'], contexto);
    assert.equal(copias(a).filter((n) => n !== 'notas-de-nacho.txt').length, 5);
    assert.match(leer(a.dir, INDICE, ARTEFACTO_AUTO), /Antigua con otro título/);
  } finally { limpiar(a); }
});

test('hub sin fichas e índice sin context.md', () => {
  const a = almacen();
  try {
    ki(a.dir, 'indice-hub-vacio', { title: '[vacio] ÍNDICE', summary: 's', updatedAt: '2026-09-09T00:00:00.000Z' }, '# [vacio] ÍNDICE\n\n> 5 KIs en el hub\n');
    ki(a.dir, 'indice-hub-hueco', { title: '[hueco] ÍNDICE', summary: 's' }, null);
    ki(a.dir, 'indice-hub-antiguo', { title: '[antiguo] ÍNDICE', summary: 's' }, '# solo content.md\n\n> 3 KIs\n', 'content.md');
    ficha(a.dir, 'antiguo-a', '[antiguo] A', '2026-11-20T00:00:00Z');
    const antes = foto(a.raiz);

    const res = aplicar(a.dir);
    const por = Object.fromEntries(res.indices.map((r) => [r.hub, r]));
    assert.deepEqual(res.resumen, { indices: 3, actualizados: 1, cambiarian: 0, sinCambios: 0, omitidos: 2, errores: 0 });

    // Sin fichas: bloque mínimo, cabecera a 1 (el índice) y ningún artefacto.
    assert.deepEqual([por.vacio.fichas, por.vacio.sinEnlazar, por.vacio.artefacto.accion], [0, 0, 'no-hace-falta']);
    assert.deepEqual(por.vacio.cabecera, { estado: 'corregida', antes: 5, despues: 1 });
    const vacio = leer(a.dir, 'indice-hub-vacio');
    assert.ok(vacio.startsWith('# [vacio] ÍNDICE\n\n> 1 KIs en el hub\n\n'));
    assert.match(vacio, /\*\*Fichas del hub:\*\* 0 \(\+ este índice\) · \*\*enlazadas desde este índice:\*\* 0 · \*\*sin enlazar:\*\* 0\n/);
    assert.doesNotMatch(vacio, /###/);
    assert.equal(fs.existsSync(ruta(a.dir, 'indice-hub-vacio', ARTEFACTO_AUTO)), false);
    const lint = analyzeHubIndexes(a.dir, { now: AHORA }).reports.find((r) => r.hub === 'vacio');
    assert.deepEqual(lint.staleReasons, []);
    assert.equal(lint.coverage.pct, 100);

    // Sin context.md (ni artefactos, o solo content.md): se omite sin escribir nada.
    for (const hub of ['hueco', 'antiguo']) {
      assert.equal(por[hub].estado, 'omitido');
      assert.match(por[hub].motivo, /context\.md: no existe/);
    }
    const despues = foto(a.raiz);
    for (const f of Object.keys(antes).filter((k) => !k.includes('indice-hub-vacio'))) assert.equal(despues[f], antes[f], `${f} no debía tocarse`);
    assert.equal(fs.existsSync(ruta(a.dir, 'indice-hub-antiguo', ARTEFACTO_AUTO)), false);
    assert.match(formatearInforme(res), /\| hueco \| — .* omitido: context\.md: no existe \|/);
  } finally { limpiar(a); }
});

test('marcadores corruptos: no escribe; citados dentro de una frase no cuentan', () => {
  const a = almacen();
  try {
    const casos = {
      'solo-inicio': `# t\n\n- [[solo-inicio-a]]\n\n${MARCA_INICIO}\n\ncontenido curado que NO debe perderse\n`,
      'solo-fin': `# t\n\ncontenido\n\n${MARCA_FIN}\n`,
      repetido: `# t\n\n${MARCA_INICIO}\nuno\n${MARCA_FIN}\n\nentre medias\n\n${MARCA_INICIO}\ndos\n${MARCA_FIN}\n`,
      'al-reves': `# t\n\n${MARCA_FIN}\nentre medias\n${MARCA_INICIO}\n`,
    };
    for (const [hub, texto] of Object.entries(casos)) ki(a.dir, `indice-hub-${hub}`, { title: `[${hub}] ÍNDICE`, summary: 's' }, texto);
    ficha(a.dir, 'solo-inicio-a', '[solo-inicio] A', '2026-11-20T00:00:00Z');
    const citado = `# t\n\nEl bloque que va entre \`${MARCA_INICIO}\` y \`${MARCA_FIN}\` se rehace solo.\n`;
    ki(a.dir, 'indice-hub-citado', { title: '[citado] ÍNDICE', summary: 's' }, citado);
    const antes = foto(a.raiz);

    const res = aplicar(a.dir);
    const por = Object.fromEntries(res.indices.map((r) => [r.hub, r]));
    for (const hub of Object.keys(casos)) {
      assert.equal(por[hub].estado, 'error', hub);
      assert.match(por[hub].motivo, /marcadores del bloque automático corruptos/);
      assert.equal(leer(a.dir, `indice-hub-${hub}`), casos[hub], `${hub}: no se toca`);
    }
    assert.equal(res.resumen.errores, 4);
    const despues = foto(a.raiz);
    for (const f of Object.keys(antes).filter((k) => !k.includes('indice-hub-citado'))) assert.equal(despues[f], antes[f]);
    assert.equal(fs.existsSync(a.papelera) && fs.readdirSync(a.papelera).some((n) => n !== 'indice-hub-citado'), false);

    assert.equal(por.citado.estado, 'actualizado');
    const nuevo = leer(a.dir, 'indice-hub-citado');
    assert.ok(nuevo.startsWith(`${citado}\n${MARCA_INICIO}\n`));
    assert.equal(splitAutoBlock(nuevo).state, 'ok');
    assert.equal(aplicar(a.dir, { hubs: ['citado'] }).indices[0].estado, 'sin-cambios');
    assert.match(formatearInforme(res), /\| repetido \| — .* ERROR: marcadores/);
  } finally { limpiar(a); }
});

test('ficheros CRLF: el bloque usa sus saltos de línea y lo curado queda byte a byte', () => {
  const a = almacen();
  try {
    const original = `${CURADO.split('\n').join('\r\n')}\r\n`;
    acme(a.dir, original);
    aplicar(a.dir);
    const nuevo = leer(a.dir, INDICE);
    assert.doesNotMatch(nuevo, /[^\r]\n/, 'no debe mezclar saltos de línea');
    const partes = splitAutoBlock(nuevo);
    assert.equal(partes.state, 'ok');
    assert.equal(partes.before, `${original.replace('**3 KIs**', '**8 KIs**')}\r\n`);
    assert.equal(partes.after, '\r\n');
    assert.ok(partes.block.startsWith(`${MARCA_INICIO}\r\n`) && partes.block.endsWith(`\r\n${MARCA_FIN}`));
    assert.equal(aplicar(a.dir).indices[0].estado, 'sin-cambios');
    const lint = analyzeHubIndexes(a.dir, { now: AHORA }).reports[0];
    assert.deepEqual([lint.auto.block, lint.auto.date, lint.declaredCount, lint.estado], [true, '2026-11-22', 8, '2026-09-09']);
  } finally { limpiar(a); }
});

test('tope de tamaño: el bloque se recorta para no ser él quien pase del tope', () => {
  const a = almacen();
  try {
    const curado = `# [acme] ÍNDICE\n\n> 1 KIs\n\n${'Texto curado de relleno. '.repeat(20)}\n`;
    ki(a.dir, INDICE, { title: '[acme] ÍNDICE', summary: 's' }, curado);
    for (let i = 0; i < 10; i++) ficha(a.dir, `acme-reciente-${i}`, `[acme] Ficha reciente número ${i} con título`, `2026-11-${10 + i}T00:00:00Z`);
    const tope = 1.5; // KB

    let r = aplicar(a.dir, { maxKb: tope }).indices[0];
    assert.equal(r.recientes.total, 10);
    assert.ok(r.recientes.enBloque > 0 && r.recientes.enBloque < 10, `debe recortar: ${r.recientes.enBloque}`);
    const nuevo = leer(a.dir, INDICE);
    assert.ok(Buffer.byteLength(nuevo) <= tope * 1024);
    assert.equal(r.contexto.bytesDespues, Buffer.byteLength(nuevo));
    assert.ok(nuevo.includes(`Creadas en los últimos 45 días: 10 (se muestran ${r.recientes.enBloque}).`));
    assert.ok(nuevo.includes('Todas las fichas sin enlazar (10): ver el artefacto'));
    // Las que se muestran son las más recientes; las diez están en el artefacto.
    assert.ok(nuevo.includes('[[acme-reciente-9]]') && !nuevo.includes('[[acme-reciente-0]]'));
    assert.equal(extractLinks(leer(a.dir, INDICE, ARTEFACTO_AUTO)).length, 10);
    assert.equal(aplicar(a.dir, { maxKb: tope }).indices[0].estado, 'sin-cambios', 'el recorte es estable');
    const lint = analyzeHubIndexes(a.dir, { now: AHORA, maxKb: tope }).reports[0];
    assert.deepEqual(lint.staleReasons, []);
    assert.deepEqual(lint.coverageDetail, { curated: 0, autoOnly: 10, outside: 0 });

    // Sin tope caben todas; con --max-recientes, las que se pidan.
    r = aplicar(a.dir, { maxKb: 0 }).indices[0];
    assert.deepEqual(r.recientes, { total: 10, enBloque: 10 });
    r = aplicar(a.dir, { maxKb: 0, maxRecientes: 3 }).indices[0];
    assert.deepEqual(r.recientes, { total: 10, enBloque: 3 });
    assert.ok(leer(a.dir, INDICE).includes('(se muestran 3)'));
    // Si lo curado ya supera el tope por sí solo, recortar no arregla nada: se muestran todas.
    r = aplicar(a.dir, { maxKb: 0.2 }).indices[0];
    assert.deepEqual(r.recientes, { total: 10, enBloque: 10 });
    // Lo mismo si lo curado cabe por los pelos y ni el bloque vacío entraría.
    const bytesCurado = Buffer.byteLength(splitAutoBlock(leer(a.dir, INDICE)).curated);
    r = generarIndices(a.dir, { ahora: AHORA, maxKb: (bytesCurado + 200) / 1024 }).indices[0];
    assert.deepEqual(r.recientes, { total: 10, enBloque: 10 });
    assert.ok(analyzeHubIndexes(a.dir, { now: AHORA, maxKb: 0.2 }).reports[0].staleReasons.some((s) => s.includes('tamaño')));
  } finally { limpiar(a); }
});

test('--hub: solo los hubs pedidos; uno que no existe es un error y no crea nada', () => {
  const a = almacen();
  try {
    acme(a.dir);
    ki(a.dir, 'indice-hub-tienda-demo', { title: '[tienda-demo] ÍNDICE', summary: 's' }, '# [tienda-demo] ÍNDICE\n\n> 1 KIs\n');
    const tienda = foto(path.join(a.dir, 'indice-hub-tienda-demo'));
    const res = aplicar(a.dir, { hubs: ['ACME', 'indice-hub-acme', ' no-existe '] });
    assert.deepEqual(res.indices.map((r) => [r.hub, r.estado]), [['acme', 'actualizado'], ['no-existe', 'error']]);
    assert.match(res.indices[1].motivo, /no existe ese índice de hub/);
    assert.equal(res.resumen.errores, 1);
    assert.deepEqual(foto(path.join(a.dir, 'indice-hub-tienda-demo')), tienda);
    assert.equal(fs.existsSync(path.join(a.dir, 'indice-hub-no-existe')), false);
    assert.deepEqual(res.opciones.hubs, ['acme', 'no-existe']);
  } finally { limpiar(a); }
});

test('no pisa un context.md que otra sesión ha cambiado entre la lectura y la escritura', () => {
  const a = almacen();
  try {
    acme(a.dir);
    const deOtraSesion = `${CURADO}\n\n## Añadido por otra sesión\n`;
    const res = aplicar(a.dir, { alAplicar: ({ rutas }) => fs.writeFileSync(rutas.contexto, deOtraSesion) });
    assert.equal(res.indices[0].estado, 'error');
    assert.match(res.indices[0].motivo, /ha cambiado mientras se generaba/);
    assert.equal(leer(a.dir, INDICE), deOtraSesion, 'gana lo que escribió la otra sesión');
    assert.deepEqual(fs.readdirSync(path.join(a.dir, INDICE)).sort(), ['artifacts', 'metadata.json'], 'sin temporales olvidados');
    assert.deepEqual(fs.readdirSync(path.join(a.dir, INDICE, 'artifacts')), ['context.md']);
    assert.equal(meta(a.dir, INDICE).updatedAt, '2026-09-09T00:00:00.000Z');
    // En la siguiente pasada ya parte de lo nuevo y lo conserva.
    assert.equal(aplicar(a.dir).indices[0].estado, 'actualizado');
    assert.ok(leer(a.dir, INDICE).includes('## Añadido por otra sesión\n'));
  } finally { limpiar(a); }
});

test('datos rotos: nunca lanza y nunca escribe a ciegas', () => {
  const a = almacen();
  try {
    // context.md que no es UTF-8: reescribirlo cambiaría bytes de lo curado.
    acme(a.dir);
    const binario = Buffer.concat([Buffer.from('# índice\n\n> 3 KIs\n'), Buffer.from([0xff, 0xfe, 0x0a])]);
    fs.writeFileSync(ruta(a.dir, INDICE), binario);
    let res = aplicar(a.dir);
    assert.equal(res.indices[0].estado, 'error');
    assert.match(res.indices[0].motivo, /UTF-8/);
    assert.ok(fs.readFileSync(ruta(a.dir, INDICE)).equals(binario));

    // context.md que es una carpeta.
    fs.rmSync(ruta(a.dir, INDICE));
    fs.mkdirSync(ruta(a.dir, INDICE));
    res = aplicar(a.dir);
    assert.equal(res.indices[0].estado, 'error');
    assert.match(res.indices[0].motivo, /no es un fichero normal/);
    fs.rmdirSync(ruta(a.dir, INDICE));

    // metadata.json estropeado a mitad de pasada: el contenido se escribe y queda un aviso.
    fs.writeFileSync(ruta(a.dir, INDICE), CURADO);
    res = aplicar(a.dir, { alAplicar: () => fs.writeFileSync(path.join(a.dir, INDICE, 'metadata.json'), '{ roto') });
    assert.equal(res.indices[0].estado, 'actualizado');
    assert.match(res.indices[0].avisos[0], /updatedAt/);
    assert.equal(splitAutoBlock(leer(a.dir, INDICE)).state, 'ok');
    assert.equal(fs.readFileSync(path.join(a.dir, INDICE, 'metadata.json'), 'utf-8'), '{ roto');

    // Almacén que no existe, que es un fichero o que no es ni una ruta; opciones sin sentido.
    for (const malo of [path.join(a.raiz, 'no-hay'), path.join(a.dir, 'acme-plan', 'metadata.json'), undefined, null, 42]) {
      const r = generarIndices(malo, { aplicar: true });
      assert.match(r.error, /no existe el almacén/);
      assert.deepEqual(r.indices, []);
      assert.equal(r.resumen.indices, 0);
    }
    // Las funciones exportadas tampoco lanzan con basura.
    assert.match(planificarIndice().error, /no se pudo planificar/);
    assert.match(planificarIndice({ texto: 'x', miembros: 'no es una lista', kis: null }).error, /no se pudo planificar/);
    assert.equal(typeof formatearInforme(undefined), 'string');
    assert.equal(sanearTitulo({ toString: 1 }), '(sin título)');
    assert.equal(corregirCabecera(undefined, 3).estado, 'sin-cabecera');
    // Un metadata.json retorcido no tumba la pasada: esa ficha se queda sin hub y ya está.
    assert.deepEqual(generarIndices(a.dir, { ahora: AHORA }).indices, [], 'con el metadata.json roto, el índice no existe para nadie');
    fs.writeFileSync(path.join(a.dir, INDICE, 'metadata.json'), JSON.stringify({ title: '[acme] ÍNDICE', summary: 's' }));
    fs.writeFileSync(path.join(a.dir, 'acme-plan', 'metadata.json'), JSON.stringify({ title: { toString: 1 }, summary: { toString: 2 }, createdAt: { toString: 3 } }));
    res = generarIndices(a.dir, { ahora: AHORA });
    assert.equal(res.error, null);
    assert.equal(res.indices[0].fichas, 6);
    assert.deepEqual(res.indices[0].enlacesRotos, ['acme-fantasma']);

    res = generarIndices(a.dir, { ahora: NaN, dias: 'x', maxRecientes: -3, maxKb: null, refrescarDias: {}, hubs: 'acme', aplicar: 'sí' });
    assert.equal(res.aplicar, false, 'solo aplicar === true escribe');
    assert.deepEqual({ ...res.opciones, hubs: null }, { ...POR_DEFECTO, hubs: null });
    assert.equal(res.error, null);
  } finally { limpiar(a); }
});

test('planificarIndice: función pura, con fichas sin fecha y almacén a medias', () => {
  const a = almacen();
  try {
    acme(a.dir);
    ki(a.dir, 'acme-sin-fecha', { title: '[acme] Sin fecha', summary: 's' });
    ki(a.dir, 'acme-fecha-rara', { title: '[acme] Fecha rara', summary: 's', createdAt: 'ayer por la tarde' });
    const antes = foto(a.raiz);
    const kis = loadStore(a.dir);
    const miembros = [...kis.values()].filter((k) => k.hub === 'acme' && k.id !== INDICE);
    const plan = planificarIndice({ texto: CURADO, hub: 'acme', miembros, kis, opciones: { ahora: AHORA } });
    assert.deepEqual(foto(a.raiz), antes);
    assert.equal(plan.error, null);
    assert.equal(plan.accion, 'insertado');
    assert.deepEqual([plan.fichas, plan.sinEnlazar, plan.recientes.total], [9, 6, 2]);
    // Las que no tienen fecha van al final, en su propio grupo, y nunca cuentan como recientes.
    assert.match(plan.artefacto, /## Sin fecha de creación \(2\)\n\n- \[\[acme-fecha-rara\]\] — \[acme\] Fecha rara\n- \[\[acme-sin-fecha\]\] — \[acme\] Sin fecha\n$/);
    assert.equal(planificarIndice({ texto: `${MARCA_INICIO}\nsin cierre`, hub: 'acme', miembros, kis }).error.includes('corruptos'), true);
    // Fichero vacío: el bloque es todo el fichero.
    const vacio = planificarIndice({ texto: '', hub: 'acme', miembros: [], kis: new Map(), opciones: { ahora: AHORA } });
    assert.ok(vacio.nuevoTexto.startsWith(`${MARCA_INICIO}\n`) && vacio.nuevoTexto.endsWith(`${MARCA_FIN}\n`));
    assert.equal(vacio.artefacto, null);
  } finally { limpiar(a); }
});

test('generador + lint: el índice queda al día y la narrativa vieja pasa a aviso', () => {
  const a = almacen();
  try {
    // Un hub sano: sin enlaces rotos ni maestros sellados, pero con el «Estado a» de hace 74 días.
    const curado = '# [acme] ÍNDICE\n\n> 2026-09-09 · **2 KIs** en el hub\n\n## ⭐ Maestros\n\n- [[acme-maestro]]\n\n## 📌 Estado a 2026-09-09\n';
    ki(a.dir, INDICE, { title: '[acme] ÍNDICE', summary: 's' }, curado);
    ficha(a.dir, 'acme-maestro', '[acme] Maestro', '2026-08-01T00:00:00Z');
    ficha(a.dir, 'acme-nueva', '[acme] Nueva', '2026-11-20T00:00:00Z');
    ficha(a.dir, 'acme-antigua', '[acme] Antigua', '2026-03-01T00:00:00Z');

    let lint = analyzeHubIndexes(a.dir, { now: AHORA }).reports[0];
    assert.equal(lint.upToDate, false);
    assert.ok(lint.staleReasons.some((s) => s.includes('«Estado a 2026-09-09» tiene 74 días')));
    assert.ok(lint.staleReasons.some((s) => s.includes('la cabecera dice 2 KIs y el hub tiene 3')));
    assert.ok(lint.staleReasons.some((s) => s.includes('1 KIs recientes sin enlazar')));
    assert.deepEqual(lint.coverage, { linked: 1, total: 3, pct: 33.3 });

    aplicar(a.dir);
    lint = analyzeHubIndexes(a.dir, { now: AHORA }).reports[0];
    assert.deepEqual(lint.staleReasons, []);
    assert.equal(lint.upToDate, true);
    assert.deepEqual(lint.coverage, { linked: 3, total: 3, pct: 100 });
    assert.deepEqual(lint.coverageDetail, { curated: 1, autoOnly: 2, outside: 0 });
    assert.deepEqual([lint.declaredCount, lint.missingCount, lint.recentMissing.length], [4, 0, 0]);
    assert.deepEqual(lint.warnings, ['narrativa de hace 74 días (> 45)']);
    assert.equal(lint.auto.artifact, true);

    // Llega una ficha nueva y el generador no ha pasado: el lint lo ve; tras pasar, vuelve a estar al día.
    ficha(a.dir, 'acme-recien-llegada', '[acme] Recién llegada', '2026-11-22T11:00:00Z');
    lint = analyzeHubIndexes(a.dir, { now: AHORA }).reports[0];
    assert.ok(lint.staleReasons.some((s) => s.includes('1 fichas fuera del índice')));
    aplicar(a.dir);
    assert.deepEqual(analyzeHubIndexes(a.dir, { now: AHORA }).reports[0].staleReasons, []);

    // Ocho días sin que pase el generador: bloque viejo. Si pasa (latido), al día otra vez.
    const luego = AHORA + 8 * DIA;
    lint = analyzeHubIndexes(a.dir, { now: luego }).reports[0];
    assert.ok(lint.staleReasons.some((s) => s.includes('bloque automático del 2026-11-22 tiene 8 días (> 7)')));
    assert.equal(aplicar(a.dir, { ahora: luego }).indices[0].contexto.accion, 'latido');
    assert.deepEqual(analyzeHubIndexes(a.dir, { now: luego }).reports[0].staleReasons, []);
  } finally { limpiar(a); }
});

test('CLI: simulación por defecto, --aplicar, --json, --ahora y errores de opciones', () => {
  const a = almacen();
  try {
    acme(a.dir);
    ficha(a.dir, 'acme-de-hoy', '[acme] Creada hoy mismo', '2026-11-22T10:00:00Z');
    const antes = foto(a.raiz);
    const cli = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf-8' });

    const simulacion = cli('--dir', a.dir, '--ahora', '2026-11-22');
    assert.equal(simulacion.status, 0, simulacion.stderr);
    assert.match(simulacion.stdout, /^# hub-index-gen — simulación \(no se ha escrito nada\)/);
    assert.match(simulacion.stdout, /\| acme \| 8 \| 3 \| 5 \| 3 de 3 \| 3 → 9 \|/);
    assert.deepEqual(foto(a.raiz), antes);

    const json = cli('--dir', a.dir, '--ahora', '2026-11-22', '--json', '--hub', 'acme', '--max-recientes', '2', '--dias', '10', '--max-kb', '0', '--refrescar-dias', '3');
    assert.equal(json.status, 0, json.stderr);
    const simulado = JSON.parse(json.stdout);
    assert.deepEqual(simulado.opciones, { dias: 10, maxRecientes: 2, maxKb: 0, refrescarDias: 3, hubs: ['acme'] });
    assert.deepEqual(simulado.indices[0].recientes, { total: 2, enBloque: 2 });
    assert.deepEqual(foto(a.raiz), antes);

    const aplicado = cli('--dir', a.dir, '--ahora', '2026-11-22', '--aplicar', '--json');
    assert.equal(aplicado.status, 0, aplicado.stderr);
    const res = JSON.parse(aplicado.stdout);
    assert.equal(res.aplicar, true);
    assert.equal(res.fecha, '2026-11-22');
    assert.equal(res.indices[0].estado, 'actualizado');
    // «--ahora AAAA-MM-DD» vale por el final del día: lo creado ese día cuenta como reciente.
    assert.match(leer(a.dir, INDICE), /- \[\[acme-de-hoy\]\] — \[acme\] Creada hoy mismo \(2026-11-22\)/);
    assert.match(cli('--dir', a.dir, '--ahora', '2026-11-22', '--aplicar').stdout, /1 sin cambios/);

    const errorDeHub = cli('--dir', a.dir, '--hub', 'no-existe');
    assert.equal(errorDeHub.status, 1);
    assert.match(errorDeHub.stdout, /ERROR: no existe ese índice de hub/);
    for (const [args, mensaje] of [
      [['--borrar'], /Opción desconocida: --borrar/],
      [['--dias', 'x'], /--dias necesita un número/],
      [['--max-recientes'], /Falta el valor de --max-recientes/],
      [['--ahora', 'mañana'], /--ahora necesita una fecha/],
      [['--dir', path.join(a.raiz, 'no-hay')], /no existe el almacén/],
    ]) {
      const r = cli(...args);
      assert.equal(r.status, 2, args.join(' '));
      assert.match(r.stderr, mensaje);
    }
    assert.match(cli('--help').stdout, /^Uso: node scripts\/hub-index-gen\.mjs/);
  } finally { limpiar(a); }
});
