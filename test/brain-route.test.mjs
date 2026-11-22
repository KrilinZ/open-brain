// Tests del hook UserPromptSubmit (scripts/brain-route.mjs).
// Fijan el área de Jev (17-sep-2026): el Brain debe PROPONER Jev cuando el mensaje trata de
// que el software decida algo acotado, y callarse en el resto (incluidas palabras que solo
// contienen «jev» como subcadena).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/brain-route.mjs', import.meta.url));

function route(prompt) {
  const r = spawnSync(process.execPath, [SCRIPT], { input: JSON.stringify({ prompt }), encoding: 'utf8', timeout: 10000 });
  assert.equal(r.status, 0, `el hook debe salir con 0 (stderr: ${r.stderr})`);
  return r.stdout;
}

test('calla ante avisos automáticos del sistema (no son prompts de Nacho)', () => {
  assert.equal(route('<task-notification><summary>Agent "Verifica bloque SEO/GEO" finished</summary><result>SEO, GEO, CSS del modal, React</result></task-notification>'), '');
  assert.equal(route('[SYSTEM NOTIFICATION - NOT USER INPUT] Agent finished: arregla el bug de React'), '');
  // un prompt real que cita la palabra notificación sigue funcionando
  assert.match(route('arregla el bug del login en react, salta una notificación'), /CALIDAD DE CÓDIGO/);
});

test('Head Hunter: salta al buscar empleo y calla cuando se descarta', () => {
  assert.match(route('ayúdame con la búsqueda de empleo y mi currículum'), /Head Hunter/);
  assert.doesNotMatch(route('No es para búsqueda de empleo, sino para programar más eficiente'), /Head Hunter/);
  assert.doesNotMatch(route('esto no es de empleo, es de mi stack'), /Head Hunter/);
});

test('propone Jev cuando se nombra el modelo', () => {
  const out = route('¿Cómo usamos Jev en los proyectos?');
  assert.match(out, /PROPUESTA JEV/);
  assert.match(out, /Jev \(decisiones tipadas con IA, TypeSafe\)/);
});

test('propone Jev ante una decisión automatizable (cualificar leads, clasificar, enrutar)', () => {
  assert.match(route('quiero cualificar los leads que entran por el formulario'), /PROPUESTA JEV/);
  assert.match(route('necesito clasificar los mensajes de Slack antes de responder'), /PROPUESTA JEV/);
  assert.match(route('monta un router de agentes para el bot'), /PROPUESTA JEV/);
  assert.match(route('Hazme el triaje de alertas del Vigía'), /PROPUESTA JEV/);
});

test('TypeSafe y Jev casan como palabra entera, con mayúsculas y tildes', () => {
  assert.match(route('Probemos TYPESAFE en el pipeline'), /PROPUESTA JEV/);
  assert.match(route('¿Qué opinas de JEV?'), /PROPUESTA JEV/);
});

test('no propone Jev cuando «jev» solo es parte de otra palabra', () => {
  assert.doesNotMatch(route('háblame de la paradoja de jevons y el carbón'), /PROPUESTA JEV/);
});

test('no dice nada en mensajes sin área', () => {
  assert.equal(route('hola, ¿qué tal?'), '');
});

test('las demás áreas siguen funcionando igual y sin la propuesta de Jev', () => {
  const out = route('audita el SEO de la home');
  assert.match(out, /especialista propio: SEO/);
  assert.doesNotMatch(out, /PROPUESTA JEV/);
});

// ── Palabra entera (Fase 0, 17-sep-2026) ──
const areas = (out) => {
  const m = out.match(/especialista propio: ([^\n]*)\./);
  return m ? m[1] : '';
};

test('ya no hay falsos positivos por subcadena', () => {
  assert.doesNotMatch(areas(route('el storage del servidor va lleno')), /AI Engineering/, '«rag» dentro de «storage»');
  assert.doesNotMatch(areas(route('limpia la cache del navegador')), /Growth Marketing/, '«cac» dentro de «cache»');
  assert.doesNotMatch(areas(route('mi deseo es aprender a cocinar')), /SEO/, '«seo» dentro de «deseo»');
  assert.doesNotMatch(areas(route('revisa la web de simonslead')), /Simón/, '«simon» dentro de «simonslead»');
  assert.doesNotMatch(areas(route('es un tema micro, nada grave')), /CRO/, '«cro» dentro de «micro»');
});

test('«AI Growth OS» es Simón, no Growth Marketing; «growth» suelto sí es Growth', () => {
  const aio = areas(route('revisa AI Growth OS'));
  assert.match(aio, /Simón/);
  assert.doesNotMatch(aio, /Growth Marketing/);
  assert.match(areas(route('necesito una estrategia de growth para retener usuarios')), /Growth Marketing/);
});

test('siguen casando plurales, tildes y prefijos marcados', () => {
  assert.match(areas(route('Audita el SEO y los backlinks')), /SEO/);
  assert.match(areas(route('queremos gamificación en la app')), /Gamificación/, 'prefijo gamifica*');
  assert.match(areas(route('hay que grabarlo mañana')), /Vídeo/, 'prefijo grabar*');
  assert.match(areas(route('pregunta a Simón')), /Simón/, 'tilde');
  assert.match(areas(route('mejora los dashboards y los KPIs')), /Data & Analytics/, 'plurales');
  assert.match(route('añade tests unitarios'), /REGLA DE CALIDAD DE CÓDIGO/, 'plural de test');
  assert.match(route('hay que refactorizar este módulo'), /REGLA DE CALIDAD DE CÓDIGO/, 'prefijo refactor*');
  assert.match(route('implementar el login con react'), /REGLA DE CALIDAD DE CÓDIGO/, 'prefijo implementa* y «react»');
  assert.match(route('no puedes usar python3 -m vncdotool'), /REGLA DE CALIDAD DE CÓDIGO/, 'python3');
  assert.match(route('sigue montando y testeando'), /REGLA DE CALIDAD DE CÓDIGO/, 'testea*');
  assert.match(route('no me funciona la app, que pasa'), /REGLA DE CALIDAD DE CÓDIGO/, 'informe de fallo de una app');
  assert.doesNotMatch(route('no me funciona el wifi de casa'), /REGLA DE CALIDAD DE CÓDIGO/, '«funciona» sin software no es código');
  assert.match(areas(route('usa DataForSEO para los volúmenes')), /SEO/, 'dataforseo');
});

test('la regla de calidad de código convive con la propuesta de Jev', () => {
  const out = route('implementa en python un clasificador de spam para el endpoint de leads');
  assert.match(out, /PROPUESTA JEV/);
  assert.match(out, /REGLA DE CALIDAD DE CÓDIGO/);
});

// ── Casos de la prueba adversarial del 17-sep-2026 ──
const JEV = /PROPUESTA JEV/;
const CODE = /REGLA DE CALIDAD DE CÓDIGO/;

test('Jev: verbos conjugados y en inglés, con contexto de software', () => {
  for (const m of [
    'clasifica los leads de simonslead',
    'clasificaría los tickets por hub',
    'quiero que Simón clasifique los tickets de soporte de AccesoPro en urgente, normal o spam',
    'enrutamos cada mensaje al agente',
    'cualifica los leads de AccesoPro',
    'filtra el spam de los formularios de accesopro antes de mandarlo a slack',
    'puntua los leads de simonslead del 0 al 100',
    'prioriza las alertas del vigia por gravedad',
    'categoriza los backlinks en toxicos o sanos para el disavow',
    'classify support tickets by urgency with an LLM',
    'como verifico que la respuesta del LLM es segura antes de publicarla',
    'que el modelo decida el hub del articulo',
  ]) assert.match(route(m), JEV, m);
});

test('Jev: no salta con sentidos no automatizables', () => {
  for (const m of [
    'Ayudame a clasificar la ropa de invierno para donarla a Caritas',
    'Configura el enrutamiento de Next.js para que /blog/[slug] sirva los posts',
    'configura el router wifi para enrutar el trafico por tailscale',
    'En urgencias el triaje tardo 3 horas con mi padre',
    '¿se va a clasificar España para el mundial?',
    'queremos cualificar al personal de la empresa con cursos de Fundae',
    'Tengo intencion de compra de un piso en Valencia',
    'Pon un antispam en Postfix del servidor de correo de cocreta',
    'filtra los articulos por fecha en el panel',
  ]) assert.doesNotMatch(route(m), JEV, m);
});

test('polisemia: palabras con otro sentido no disparan áreas', () => {
  const casos = [
    ['Veo 3 errores en el log de nginx de AccesoPro, miralos', /Vídeo/],
    ['Hay que grabar el disco del NAS con la copia de seguridad', /Vídeo/],
    ['Mañana voy al cine a la premiere de la peli de Almodovar', /Vídeo/],
    ['Haz git checkout de la rama chore/gitignore-home-whitelist', /CRO/],
    ['El titular de la cuenta bancaria soy yo', /Copywriting/],
    ['Necesito redactar un contrato de alquiler para el local', /Copywriting/],
    ['Dame el numero de tracking del paquete de Amazon', /Data/],
    ['Me han hecho una analitica de sangre', /Data/],
    ['Me ha llegado la tarjeta nueva, como hago la activacion de la tarjeta?', /Growth/],
    ['Instala Windows XP en una maquina virtual', /Gamificación/],
    ['Anade badges de shields.io al README del repo', /Gamificación/],
    ['Mi amigo Simón Bolívar se casa en octubre', /Simón/],
    ['Los bots de Google no rastrean vidaalnatural desde el hackeo', /Simón/],
    ['sube la landing de Simon\'s Lead', /Simón/],
    ['Hicimos una contraoferta por el piso de 180.000', /Head Hunter/],
    ['La accesibilidad del local: hace falta rampa', /UX/],
  ];
  for (const [m, area] of casos) assert.doesNotMatch(areas(route(m)), area, m);
});

test('regla de código: no salta con «código postal», «librería», «clase de yoga» ni dominios .net', () => {
  for (const m of [
    'Cual es el codigo postal de la oficina de 4Geeks en Madrid?',
    'No me llega el codigo de verificacion de Google al movil',
    'He ido a la libreria a comprar el libro de Kahneman',
    'Me he apuntado a una clase de yoga los martes',
    'Me hice un test de personalidad en una revista',
    'Apunta el dominio cocreta.net al servidor de correo',
    'Vamos a implementar una politica de vacaciones nueva en la empresa',
    'Mi amigo Simón se casa en octubre, ayudame con el discurso',
  ]) assert.doesNotMatch(route(m), CODE, m);
});

test('regla de código: salta con scripts, SQL, npm, bloques de código e informes de fallo', () => {
  for (const m of [
    'hazme un script que borre logs',
    'consulta SQL lenta en el AIO',
    'falla el npm install',
    'depura el error del login',
    'la programación del bot de Slack',
    "mira:\n```js\nconst x = await fetch('/api');\n```\npor que peta?",
    'De la web no estan funcionando los botones',
    'instala la dependencia con npm',
  ]) assert.match(route(m), CODE, m);
});

test('áreas: palabras clave nuevas y conjugaciones', () => {
  const casos = [
    ['que keywords atacamos este mes para el comparador', /SEO/],
    ['por que no se indexan las paginas nuevas de simonslead', /SEO/],
    ['linkbuilding para 4geeks en españa', /SEO/],
    ['plan SEO/GEO para simonslead', /AIO\/GEO/],
    ['quiero que ChatGPT cite a simonslead', /AIO\/GEO/],
    ['las campañas de Facebook no convierten', /Meta Ads/],
    ['el front-end de simonslead', /Full Stack/],
    ['generar el embedding de cada KI', /AI Engineering/],
    ['hazme el logo de simonslead', /Diseño/],
    ['redáctame un email para leads', /Copywriting/],
    ['este copy no convence', /Copywriting/],
    ['hacer un A/B testing del hero', /CRO/],
    ['optimizar el funnel', /CRO/],
    ['analytics de simonslead', /Data/],
    ['la grabación del webinar', /Vídeo/],
    ['el vídeo con Veo3', /Vídeo/],
    ['reinicia el contenedor growthos_api que no responde', /Simón/],
    ['el link-builder falla', /Simón/],
    ['el AIO no aplica la propuesta', /Simón/],
    ['busco trabajo de Head of SEO', /Head Hunter/],
  ];
  for (const [m, area] of casos) assert.match(areas(route(m)), area, m);
});

// ── Modern Web Guidance (12-nov-2026) ──
const MWG = /MODERN WEB GUIDANCE/;
test('MWG: salta con trabajo de frontend web', () => {
  for (const m of [
    'haz un modal de confirmación para borrar',
    'el tooltip se sale de la pantalla',
    'mejora el INP de la home',
    'pon dark mode en la web',
    'maqueta la landing en HTML y CSS',
    'añade una animación al botón al hacer hover',
    'valida el formulario web y muestra los errores',
    'la UI del componente de React no es accesible',
  ]) assert.match(route(m), MWG, m);
});
test('MWG: no salta con backend, infra ni sentidos no web', () => {
  for (const m of [
    'crea un endpoint en FastAPI que guarde en SQL',
    'sube el contenedor de docker al VPS',
    'hola, ¿qué tal?',
    'redáctame un email para leads',
    'transición de carrera a AI engineer',
    'la animación del vídeo para el reel',
    'la interfaz de la API devuelve 500',
  ]) assert.doesNotMatch(route(m), MWG, m);
});
test('MWG convive con la regla de calidad de código', () => {
  const out = route('implementa el popover del menú en React');
  assert.match(out, MWG);
  assert.match(out, /REGLA DE CALIDAD DE CÓDIGO/);
});
