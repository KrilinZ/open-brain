#!/usr/bin/env node
/**
 * brain-route.mjs — Hook UserPromptSubmit de Claude Code.
 *
 * En cada mensaje del usuario detecta si el tema encaja con un ÁREA cubierta por
 * un especialista de Open Brain. Si coincide, inyecta (por stdout) una directiva
 * para que Claude CONSULTE ese KI automáticamente vía el MCP "open-brain"
 * (search_brain / get_ki) y fundamente la respuesta — sin que el usuario lo pida.
 *
 * Silencioso (no imprime nada) si el mensaje no toca ningún área → no molesta en
 * trabajo no relacionado. Siempre sale con código 0 (no bloquea el prompt).
 */
import fs from 'fs';

// Lee el JSON del hook por stdin (campo .prompt = mensaje del usuario)
let raw = '';
try { raw = fs.readFileSync(0, 'utf-8'); } catch { /* sin stdin */ }
let prompt = '';
try { const j = JSON.parse(raw); prompt = j.prompt || j.user_prompt || j.message || ''; }
catch { prompt = raw; }

const norm = s => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
const p = norm(prompt);
if (!p.trim()) process.exit(0);
// Avisos automáticos del sistema (fin de un subagente o tarea en segundo plano) llegan por el
// mismo evento que un prompt. No son peticiones de Nacho: inyectar especialistas ahí solo gasta
// contexto (medido 18-nov-2026: 1,5–3,5 KB por aviso, a veces con áreas que no tocan).
if (/<task-notification>|\[system notification - not user input\]/.test(p)) process.exit(0);

// KIs de Jev en el Brain (ficha de especialista + propuestas por proyecto).
const JEV_AREA = 'Jev (decisiones tipadas con IA, TypeSafe)';
const JEV_KI_FICHA = 'ref-especialista-jev-typesafe-ai-decisiones-tipada';
const JEV_KI_PROPUESTAS = 'simon-jev-en-los-proyectos-de-nacho-propuestas-pri';

/*
 * Formato de las palabras clave (el mensaje ya va en minúsculas y sin tildes):
 *  - 'texto'  → palabras ENTERAS (17-sep-2026: antes casaba por subcadena y «rag» saltaba en
 *               «storage», «cac» en «aplicación», «ux» en «linux»…). Cada palabra admite plural
 *               (-s/-es), así que 'tasa de conversion' también casa «tasas de conversiones».
 *  - 'raiz*'  → la última palabra es un PREFIJO (raíz verbal o nominal: 'redact*' → redacta,
 *               redactado, redactor).
 *  - RegExp   → casos finos, normalmente con exclusiones («código» salvo «código postal»).
 * Y un área puede llevar `pares`: [{ si, y, salvo }] → salta si el mensaje tiene algo de `si`
 * Y algo de `y`, y nada de `salvo`. Sirve para palabras polisémicas («clasificar» solo cuenta
 * si hay contexto de software: leads, tickets, mensajes, un bot…).
 */
const W = (cuerpo) => new RegExp(`(?<![a-z0-9])(?:${cuerpo})(?![a-z0-9])`);

const AREAS = [
  { area: 'SEO', kw: ['seo', 'dataforseo', 'posicionamiento organico', 'posicionamiento web', 'posicionamiento en google', 'serp', 'core web vitals', 'backlink', 'search console', 'indexa*', 'desindexa*', 'palabra clave', 'keyword*', 'rankea*', 'trafico organico', 'linkbuilding', 'link building', 'enlazado interno', 'enlace interno', 'canonical', 'meta title', 'meta description', 'sitemap', 'robots.txt', 'disavow'],
    pares: [{ si: ['posicionamiento', 'posicionar*'], y: ['google', 'buscador', 'organico', 'serp', 'keyword*', 'bing'] }] },
  { area: 'AIO/GEO (que las IAs citen tu marca)', kw: [
    W('seo\\s*/\\s*geo|geo\\s*/\\s*(seo|aio)|(estrategia|plan|hacer|el|posicionamiento|optimizacion)\\s+geo'),
    'geo (', 'aio', 'aeo', 'answer engine', 'generative engine', 'ai overview', 'que me cite', 'que me citen', 'share of model', 'citada por la ia', 'citado por la ia', 'respuestas de la ia', 'respuestas de chatgpt',
    /(chatgpt|perplexity|gemini|claude|copilot|las ias?|la ia|los llms?|ai overviews?)\b[^.\n]{0,40}\b(cite|citen|cita|citan|citar|mencione|mencionen)\b/,
    /\b(cite|citen|citar|mencion\w*)\b[^.\n]{0,40}\b(chatgpt|perplexity|gemini|las ias?|la ia|llms?)\b/,
  ] },
  { area: 'Google Ads', kw: ['google ads', 'gads', 'adwords', 'performance max', 'pmax', 'demand gen', 'campana de google', 'campana en google', 'anuncio de google', 'anuncio en google', 'shopping ad', 'smart bidding', 'keyword planner', 'ai max', 'cpc', 'campana de search', 'red de busqueda'] },
  { area: 'Meta Ads', kw: ['meta ads', 'facebook ads', 'instagram ads', 'advantage+', 'anuncio de facebook', 'anuncio de instagram', 'anuncio en facebook', 'anuncio en instagram', 'campana de facebook', 'campana de instagram', 'campana en facebook', 'campana en instagram', 'publicidad en meta', 'publicidad en facebook', 'publicidad en instagram', 'conversions api', 'api de conversiones', 'pixel de meta', 'pixel de facebook', 'ads manager'] },
  { area: 'Full Stack', kw: ['full stack', 'fullstack', 'next.js', 'nextjs', 'react', 'frontend', 'front-end', 'backend', 'back-end', 'tailwind', 'montar una web', 'app web', 'aplicacion web', 'componente de ui', 'drizzle', 'prisma', 'fastapi', 'vue', 'remix'] },
  { area: 'Software Engineering', kw: ['arquitectura de software', 'arquitectura del sistema', 'diseno de sistema', 'testing', 'ci/cd', 'pipeline de ci', 'deuda tecnica', 'observabilidad', 'microservicio', 'code review', 'revision de codigo', 'escalabilidad', 'patron de diseno'] },
  { area: 'AI Engineering', kw: ['rag', 'embedding', 'eval', 'vector store', 'base de datos vectorial', 'fine tuning', 'fine-tuning', 'finetuning', 'retrieval', 'prompt engineering', 'construir un agente', 'agente de ia', 'reranking', 'guardrail', 'modelo de lenguaje'] },
  { area: 'UX', kw: ['ux', 'usabilidad', 'experiencia de usuario', 'experiencia del usuario', 'research de usuario', 'user research', 'wireframe', 'flujo de usuario', 'arquitectura de informacion', 'jtbd', 'test de usabilidad',
    /(?<![a-z0-9])(accesibilidad|accesible)(?![a-z0-9])(?!\s+(del local|del edificio|fisica|para silla))/] },
  { area: 'Diseño', kw: ['diseno visual', 'branding', 'identidad visual', 'tipografia', 'design system', 'design token', 'figma', 'paleta de color', 'maquet*', 'ui de alta fidelidad', 'logo', 'logotipo', 'redisen*', 'diseno de la landing', 'diseno de la web', 'diseno de la home'] },
  { area: 'Copywriting y Edición', kw: ['copywriting', 'copywriter', 'copys',
    /(?<![a-z0-9])(el|un|los|del|este|ese|esos|mi|tu|su|nuestro|al|buen|mal|mejor|nuevo)\s+copys?(?![a-z0-9])/,
    /[«"'“]copys?[»"'”]/,
    'redaccion',
    /(?<![a-z0-9])redact\w*(?![a-z0-9])(?![^.\n]{0,30}\b(contrato|demanda|denuncia|acta|testamento|escritura)s?\b)/,
    /(?<![a-z0-9])titular(es)?(?![a-z0-9])(?!\s+(de la (cuenta|tarjeta|empresa|linea|licencia)|del (dominio|contrato|coche|piso|banco)|a\s))/,
    'headline', 'microcopy', 'ux writing', 'voz de marca', 'tono de voz', 'call to action', 'cta', 'newsletter', 'linea de asunto', 'asunto del email', 'suene humano', 'suene mas humano', 'suene a ia', 'suena a ia', 'parezca humano', 'parece escrito por una ia', 'humaniza*', 'libro de estilo', 'correccion de estilo', 'corrector de estilo', 'ortografia', 'texto persuasivo', 'escribir un articulo', 'escribe un articulo', 'articulo de blog', 'articulo sobre', 'storytelling', 'reescrib*'] },
  { area: 'Conversión (CRO)', kw: ['cro', 'tasa de conversion', 'optimizar conversion', 'optimizar la conversion', 'mejorar la conversion', 'mejora la conversion', 'conversion de la landing', 'mas conversiones', 'landing page', 'landing convierte', 'no convierte', 'convierte poco', 'a/b test*', 'test a/b', 'experimento ab', 'embudo', 'funnel',
    /(?<![a-z0-9])(?<!git\s)checkout(?![a-z0-9])(?!\s+(del hotel|de la rama|-b))/] },
  { area: 'Growth Marketing', kw: [
    /(?<![a-z0-9])growth(?![a-z0-9])(?!\s*os(?![a-z0-9]))/,
    'growth hacking', 'retencion de usuario', 'aarrr', 'north star', 'loop de crecimiento', 'estrategia de crecimiento', 'analisis de cohorte', 'por cohorte', 'cohorte de usuario', 'ltv', 'cac', 'product-led', 'product led',
  ],
  pares: [{ si: ['activacion'], y: ['usuario', 'onboarding', 'producto', 'app', 'funnel', 'embudo', 'retencion', 'saas', 'cohorte', 'metrica', 'aha', 'alumno', 'registro'] }] },
  { area: 'Data & Analytics', kw: ['analytics', 'ga4', 'plan de medicion', 'data warehouse', 'bigquery', 'dbt', 'kpi', 'metrica', 'looker', 'tag manager', 'gtm', 'mixpanel', 'amplitude',
    /(?<![a-z0-9])analitica(s)?(?![a-z0-9])(?!\s+de\s+(sangre|orina|heces))/,
    /(?<![a-z0-9])dashboards?(?![a-z0-9])(?!\s+del\s+coche)/,
    /(?<![a-z0-9])(?<!numero de\s)tracking(?![a-z0-9])(?!\s+(del paquete|de correos|de amazon|de seur|de mrw|del envio))/,
    /(?<![a-z0-9])atribucion(?![a-z0-9])(?![^.\n]{0,25}\b(autor|autoria|creditos|licencia|creative commons|cc)\b)/] },
  { area: 'Automatización de LinkedIn', kw: ['linkedin', 'outreach', 'automatizar linkedin', 'prospeccion', 'sales navigator', 'connection request', 'invitacion de conexion', 'baneo de linkedin', 'baneo en linkedin'] },
  { area: 'Gamificación', kw: ['gamifica*', 'gamification', 'streak', 'racha diaria', 'sistema de puntos', 'leaderboard', 'tabla de clasificacion', 'ranking de usuario', 'octalysis', 'loot box', 'programa de puntos', 'programa de fidelizacion', 'loyalty', 'sistema de niveles', 'subir de nivel', 'reto diario', 'desafio semanal', 'recompensa variable', 'referidos gamificado', 'waitlist viral', 'habito de uso', 'enganchar al usuario', 'retencion diaria', 'mecanica de juego', 'dinamica de juego', 'logros y niveles',
    /(?<![a-z0-9-])(?<!windows\s)xp(?![a-z0-9-])/,
    /(?<![a-z0-9])badges?(?![a-z0-9])(?![^.\n]{0,40}\b(shields|readme)\b)/,
    W('(como|tipo|estilo|al estilo de)\\s+duolingo')],
  pares: [{ si: ['racha', 'insignia'], y: ['usuario', 'alumno', 'app', 'panel', 'leccion', 'logro', 'duolingo'] }] },
  { area: 'Vídeo y Fotografía', kw: ['video', 'fotografia', 'editar un video', 'edicion de video', 'montar un video', 'thumbnail', 'miniatura de youtube', 'miniatura para youtube', 'reel', 'youtube short', 'short de youtube', 'short para youtube', 'b-roll', 'color grading', 'etalonaje', 'davinci resolve', 'adobe premiere', 'premiere pro', 'final cut', 'capcut', 'sora 2', 'openai sora', 'sora de openai', 'runway ml', 'runwayml', 'runway gen', 'kling', 'luma ai', 'dream machine', 'midjourney', 'flux.1', 'flux pro', 'flux kontext', 'black forest labs', 'nano banana', 'ideogram', 'lightroom', 'photoshop', 'affinity photo', 'topaz labs', 'topaz video', 'topaz photo', 'upscaling', 'upscaler', 'upscalear', 'hacer upscale', 'foto de producto', 'sesion de foto', 'iluminacion de 3 puntos', 'texto a video', 'imagen a video', 'generar imagen', 'imagen con ia', 'generar un video', 'lip-sync', 'elevenlabs', 'suno ai', 'con suno',
    W('google\\s+veo|veo\\s*3(\\.\\d)?\\s+de\\s+google|veo3(\\.\\d)?|con\\s+veo\\s*3'),
    /(?<![a-z0-9])grab(ar|a|o|e|ando|acion|aciones|ado|ada|arlo|arla|alo)(?![a-z0-9])(?![^.\n]{0,25}\b(disco|cd|dvd|usb|nas|iso|recetas?)\b)/] },
  { area: 'Simón (sistema de bots autónomos)', kw: [
    /(?<![a-z0-9])simon(?![a-z0-9'’])(?!\s+(bolivar|says))/,
    'mi-bot', 'simon.app', 'mac intel', 'bot autonomo', 'servidor de bots', 'ai growth os', 'aigrowthos', 'aigrowth os', 'growthos', 'growth os', 'autopublica*', 'linkbuilder', 'link builder', 'link-builder', 'rutina de simon', 'krilinz',
    /(?<![a-z0-9])(los|mis|nuestros)\s+bots(?![a-z0-9])(?!\s+de\s+(google|bing|busqueda|spam|scraping))/],
  // «AIO» es a la vez AI Optimization y el apodo de AI Growth OS: con contexto de la app, es Simón.
  pares: [{ si: ['aio'], y: ['propuesta', 'despachador', 'desplieg*', 'despliega', 'vps', 'contenedor', 'aprobar', 'borrador', 'panel', 'backend', 'frontend'] }] },
  { area: 'Head Hunter / marca de carrera ejecutiva',
    // 22-nov-2026: «no es para búsqueda de empleo» activaba el área justo cuando Nacho la descartaba.
    salvo: [/\bno (?:es|era|va|iba|se trata) (?:para|de|sobre) (?:la |el |lo de )?(?:busqueda de |buscar |busco )?(?:empleo|trabajo)\b/],
    kw: ['headhunter', 'head hunter', 'cazatalentos', 'reclutador', 'recruiter', 'executive search', 'curriculum vitae', 'mi curriculum', 'tu curriculum', 'resume ejecutivo', 'perfil de linkedin', 'ats de rrhh', 'buscar trabajo', 'busco trabajo', 'buscar empleo', 'busco empleo', 'busqueda de empleo', 'cambiar de trabajo', 'marca personal', 'personal branding', 'entrevista de trabajo', 'preparar la entrevista', 'prepara la entrevista', 'reposicionamiento profesional', 'reposicionamiento de carrera', 'que me contraten', 'que me busquen', 'oferta de empleo', 'negociacion salarial', 'carta de presentacion', 'titular de linkedin',
    W('(mi|el|tu|un|su)\\s+cv'),
    /negoci\w*\s+(el\s+|mi\s+|tu\s+)?(salario|sueldo)/,
    /(?<![a-z0-9])contraofertas?(?![a-z0-9])(?![^.\n]{0,40}\b(piso|casa|vivienda|inmueble|alquiler|compra)\b)/] },
  // Jev (TypeSafe AI, 17-sep-2026): decisiones tipadas en software. Salta cuando el mensaje trata
  // de que el código DECIDA algo acotado, para que el Brain proponga Jev en vez de un LLM que
  // escribe texto que luego hay que parsear. Los verbos solos son ambiguos (clasificar la ropa,
  // enrutar el wifi, triaje en urgencias), así que van por pares con contexto de software.
  { area: JEV_AREA, kw: ['jev', 'typesafe', 'system one model', 'decisiones tipadas', 'lead scoring', 'scoring de lead', 'llm as judge', 'llm-as-judge', 'llm como juez', 'juez llm', 'router de agentes', 'enrutador de agentes', 'decisiones automaticas', 'automatizar decisiones', 'clasificacion automatica', 'clasificador automatico', 'clasificador de ia'],
  pares: [
    // clasificar / priorizar / puntuar / cualificar algo que maneja el software
    { si: ['clasific*', 'clasifiq*', 'categoriz*', 'categoric*', 'etiquet*', 'classif*', 'triaj*', 'triage*', 'prioriz*', 'prioric*', 'cualific*', 'cualifiq*', 'puntu*', 'asign*'],
      y: ['lead', 'ticket', 'mensaje', 'email', 'correo', 'formulario', 'form', 'alerta', 'incidencia', 'spam', 'resena', 'review', 'backlink', 'articulo', 'post', 'propuesta', 'hub', 'con ia', 'llm', 'modelo de ia', 'agente', 'bot', 'automatic*', 'script', 'pipeline', 'slack', 'webhook', 'crm', 'urgencia', 'prioridad', 'ventas', 'comercial', 'oferta de empleo', 'candidato'],
      salvo: ['cualificar al personal', 'cualificar como', 'al personal', 'mundial', 'la liga', 'urgencias', 'hospital', 'a mano'] },
    // ordenar los KIs del Brain
    { si: ['clasific*', 'clasifiq*', 'categoriz*', 'categoric*'], y: ['ki'] },
    // enrutar mensajes/trabajo entre agentes (no redes ni rutas web)
    { si: ['enrut*', 'rout*'],
      y: ['mensaje', 'ticket', 'lead', 'email', 'correo', 'agente', 'bot', 'skill', 'subagente', 'herramienta', 'modelo', 'llm', 'slack', 'peticion', 'consulta', 'encargo', 'alerta', 'tarea'],
      salvo: ['router wifi', 'el router', 'open router', 'openrouter', 'trafico', 'cableado', 'centralita', 'nginx', 'next.js', 'nextjs', 'tailscale', 'dns', 'puerto', 'url', 'location'] },
    // filtrar / detectar spam, basura o fraude
    { si: ['filtr*', 'detect*', 'antispam', 'anti-spam', 'bloque*', 'moder*'],
      y: ['spam', 'lead basura', 'lead falso', 'fraude', 'toxic*', 'basura', 'fake', 'bot malicioso', 'simonslead', 'accesopro', 'formulario', 'comentario', 'automatic*'],
      salvo: ['postfix', 'spamassassin', 'rspamd'] },
    // decidir algo acotado de forma automática
    { si: ['decid*', 'elegi*', 'elija*', 'escog*', 'escoj*'], y: ['lead', 'ticket', 'hub', 'spam', 'categoria', 'automatic*', 'con ia', 'llm', 'modelo', 'bot', 'agente', 'si es', 'si se', 'si un', 'si una', 'proposal', 'propuesta', 'medio'],
      salvo: ['a mano', 'medio de transporte'] },
    // verificar la salida de un LLM (guardarraíl)
    { si: ['verific*', 'verifiq*', 'comprob*', 'comprueb*', 'valid*', 'check*'],
      y: ['salida del llm', 'salida del modelo', 'respuesta del llm', 'respuesta del modelo', 'respuesta de la ia', 'output del llm', 'llm output', 'alucinacion', 'alucina*'] },
    // detectar la intención de un lead o de una conversación
    { si: ['intencion de compra', 'intent'], y: ['lead', 'mensaje', 'email', 'correo', 'conversacion', 'formulario', 'chat', 'respuesta', 'sdr', 'linkedin'] },
  ] },
];

function kwRegex(k) {
  if (k instanceof RegExp) return k;
  let s = norm(k).trim();
  const prefijo = s.endsWith('*');
  if (prefijo) s = s.slice(0, -1);
  const palabras = s.split(/\s+/);
  const partes = palabras.map((w, i) => {
    const esc = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (prefijo && i === palabras.length - 1) return esc;
    return /[a-z0-9]$/.test(w) ? `${esc}(?:e?s)?` : esc;
  });
  const cola = prefijo || !/[a-z0-9]$/.test(s) ? '' : '(?![a-z0-9])';
  return new RegExp(`(?<![a-z0-9])${partes.join('\\s+')}${cola}`);
}
const casa = (lista = []) => lista.map(kwRegex);
const compilaPares = (pares = []) => pares.map(({ si, y, salvo }) => ({ si: casa(si), y: casa(y), salvo: casa(salvo) }));
const algo = (res) => res.some(r => r.test(p));
const tocaPar = (par) => algo(par.si) && algo(par.y) && !algo(par.salvo);

const hits = [];
for (const a of AREAS) {
  // `salvo` a nivel de área: RegExp que anulan el área (p. ej. una negación explícita).
  if (a.salvo && a.salvo.some(re => re.test(p))) continue;
  if (algo(casa(a.kw)) || compilaPares(a.pares).some(tocaPar)) hits.push(a.area);
}

// ── Regla de calidad de código: se fuerza cuando el prompt toca PROGRAMACIÓN ──
// (además del enrutado a especialista). Cubre áreas de código y palabras clave de coding.
// Simón ya no fuerza la regla por sí solo (17-sep-2026): se le menciona mucho sin programar.
const PROG = new Set(['Software Engineering', 'Full Stack', 'AI Engineering']);
const CODE_KW = [
  /(?<![a-z0-9])codigos?(?![a-z0-9])(?!\s+(postal|de verificacion|de descuento|promocional|penal|civil|de barras|qr|de seguridad|deontologico|de conducta|de vestimenta|de acceso|sms))/,
  /(?<![a-z0-9])funcion(es)?(?![a-z0-9])(?!\s+(de teatro|del comite|de la empresa|publica|del cargo|de tarde|de noche))/,
  /(?<![a-z0-9])(?<!a\/b\s)tests?(?![a-z0-9])(?!\s+(de|del)\s+(personalidad|embarazo|antigenos|drogas|coeficiente|usabilidad|iq|covid|velocidad))(?!\s+a\/b)/,
  /(?<![a-z0-9])depura\w*(?![a-z0-9])(?![^.\n]{0,20}\b(agua|piscina|sangre)\b)/,
  /(?<![a-z0-9])scripts?(?![a-z0-9])(?![^.\n]{0,30}\b(video|videos|reel|podcast|youtube|anuncio)\b)/,
  /```/,
  /(?<![a-z0-9])(function|const|async|await|def|import)\s+[a-z_{]/,
  'refactor*', 'bug', 'bugfix', 'debug*', 'endpoint', 'api rest', 'componente de ui', 'linter', 'formatter', 'test unitario', 'test de integracion', 'test e2e', 'testea*', 'testeo', 'pytest', 'vitest', 'jest', 'eslint', 'biome', 'ruff', 'zod', 'pydantic', 'python*', 'javascript', 'typescript', 'node.js', 'nodejs', 'npm', 'pip install', 'react', '.net', 'sql', 'regex', 'stack trace', 'traceback', 'error en produccion', 'variable de entorno', 'html', 'css', 'js', 'jsx', 'tsx', 'compila*', 'cron', 'crontab', 'dockerfile', 'docker', 'fastapi', 'git', 'commit', 'pull request',
];
const CODE_PARES = [
  // Informe de fallo de software: «la web no funciona», «peta el login»…
  { si: ['funciona*', 'no carga', 'no responde', 'da error', 'peta*', 'falla*', 'se cuelga', 'roto', 'rota', 'crash*'],
    y: ['web', 'app', 'boton', 'login', 'api', 'endpoint', 'servidor', 'formulario', 'pagina', 'deploy', 'despliegue', 'contenedor', 'docker', 'bot', 'header', 'frontend', 'backend', 'base de datos', 'bd', 'cron', 'hook', 'extension', 'panel', 'dashboard', 'npm', 'build', '502', '500', '404', 'redirect', 'redirige'],
    salvo: ['wifi', 'coche', 'lavadora', 'tarjeta'] },
  { si: ['libreria'], y: ['npm', 'pip', 'python', 'javascript', 'js', 'instal*', 'import', 'paquete', 'dependencia', 'version', 'node'] },
  { si: ['dependencia'], y: ['npm', 'pip', 'paquete', 'version', 'instal*', 'package', 'requirement', 'node', 'python', 'conflicto de'] },
  { si: ['una clase', 'la clase'], y: ['python', 'javascript', 'typescript', 'metodo', 'objeto', 'herencia', 'constructor', 'java', 'instancia'] },
  { si: ['implementa*'], y: ['feature', 'endpoint', 'funcion', 'api', 'boton', 'login', 'componente', 'modulo', 'integracion', 'script', 'python', 'react', 'backend', 'frontend', 'test', 'codigo', 'bot', 'web', 'app', 'pantalla', 'formulario'] },
  { si: ['programa que', 'programar', 'programacion'], y: ['script', 'python', 'javascript', 'codigo', 'funcion', 'terminal', 'cli', 'bot', 'cron', 'web', 'app', 'api'] },
];
const isCode = hits.some(a => PROG.has(a)) || algo(casa(CODE_KW)) || compilaPares(CODE_PARES).some(tocaPar);

// ── Modern Web Guidance (12-nov-2026): al tocar HTML/CSS/JS de cliente, consultar las guías
// oficiales de Chrome/Edge/Firefox/MDN (copia local en las KIs mwg-*). Solo con señal clara de
// frontend web; nada de backend/infra. Palabras polisémicas («transición», «animación») van en pares.
const MWG_KI = 'modern-web-guidance-hub';
const WEB_KW = [
  'html', 'css', 'frontend', 'front-end', 'modal', 'dialog', 'dialogo', 'popover', 'tooltip', 'dropdown',
  'menu desplegable', 'dark mode', 'modo oscuro', 'responsive', 'maquetacion', 'maqueta*', 'core web vitals',
  'inp', 'lcp', 'cls', 'tailwind', 'jsx', 'tsx', 'web component*', 'service worker', 'pwa', 'extension de chrome',
  'view transition*', 'anchor positioning', 'container quer*', 'scroll infinito', 'carrusel', 'parallax',
  'accesibilidad web', 'lector de pantalla', 'datepicker', 'date picker', 'autocompletado',
];
const WEB_PARES = [
  { si: ['animacion*', 'animar', 'transicion*'],
    y: ['web', 'css', 'pagina', 'boton', 'componente', 'modal', 'scroll', 'menu', 'react', 'frontend', 'hover', 'entre vistas', 'entre paginas'],
    salvo: ['video', 'reel', 'carrera', 'empleo', 'trabajo', 'logo animado'] },
  { si: ['formulario*'], y: ['web', 'html', 'validacion', 'validar', 'campo*', 'input', 'react', 'landing', 'accesib*', 'error*'] },
  { si: ['ui', 'interfaz'], y: ['web', 'css', 'html', 'componente', 'boton', 'react', 'pantalla', 'frontend', 'accesib*'], salvo: ['api', 'cli', 'terminal', 'linea de comandos'] },
];
const isWeb = algo(casa(WEB_KW)) || compilaPares(WEB_PARES).some(tocaPar);

if (!hits.length && !isCode && !isWeb) process.exit(0);

if (hits.length) {
  const list = hits.slice(0, 3).join(' · ');
  console.log(
`🧠 Open Brain — este mensaje toca área(s) con especialista propio: ${list}.
Antes de responder, CONSULTA automáticamente el/los KI de especialista en Open Brain usando el MCP "open-brain": llama a search_brain con el tema (o get_ki con su id) y fundamenta la respuesta en ese conocimiento, citando las fuentes como [[ki-id]]. Es un flujo automático: el usuario NO tiene que pedirlo.`
  );
}

if (hits.includes(JEV_AREA)) {
  console.log(
`💡 Open Brain — PROPUESTA JEV: si la tarea implica que el SOFTWARE tome una decisión acotada (clasificar, enrutar, puntuar, cualificar, filtrar spam, elegir entre N opciones o verificar la salida de un LLM), PROPÓN usar Jev de TypeSafe AI: devuelve la decisión tipada (choice/score/noul) con su confianza, sin generar texto que haya que parsear. Explica el encaje, el diseño de preguntas y opciones (con escape a humano) y los umbrales, y compáralo con el método actual. No lo propongas para tareas que exigen escribir texto.
Consulta la ficha [[${JEV_KI_FICHA}]] y las propuestas por proyecto [[${JEV_KI_PROPUESTAS}]] (search_brain "Jev TypeSafe decisiones tipadas").`
  );
}

if (isCode) {
  console.log(
`🛠️ Open Brain — REGLA DE CALIDAD DE CÓDIGO (obligatoria al programar; aplícala sin que el usuario la pida):
1) LINTER + FORMATTER del lenguaje: JS/TS → ESLint o Biome (+ Prettier); Python → Ruff; multi-lenguaje/seguridad → SonarQube/SonarLint. El estilo lo automatiza la herramienta, no el humano.
2) TESTS que cubran el cambio: JS/TS → Vitest/Jest; Python → pytest; Java → JUnit; .NET → xUnit/NUnit; web E2E → Playwright/Cypress. Sin test que lo fije, el cambio no está hecho.
3) VALIDACIÓN DE ESQUEMAS en los límites (todo dato externo: request, env, respuesta de API): JS/TS → Zod/Valibot; Python → Pydantic. Nunca confíes en datos externos sin validar su forma.
4) RESILIENCIA en llamadas a BBDD/APIs: timeout + retry con backoff/jitter + circuit breaker (.NET → Polly; Java → Resilience4j; React → TanStack Query para estado remoto/caché/reintentos). Degrada con gracia; no rompas en producción.
Fundaméntalo en el KI [[calidad-de-código-linters-testing-y-resiliencia-po]] (search_brain "calidad de código linters testing resiliencia").`
  );
}

if (isWeb) {
  console.log(
`🌐 Open Brain — MODERN WEB GUIDANCE (al escribir o cambiar HTML, CSS o JS de cliente): antes de implementar, consulta la guía oficial de Chrome/Edge/Firefox/MDN en lugar de patrones viejos o librerías. Hazlo con search_brain "modern web guidance <capacidad en 2-5 palabras>" (copia local en las KIs mwg-*) o con npx -y modern-web-guidance@latest search / retrieve. Aplica el patrón moderno con el fallback que pida Baseline, verifica el código contra la guía y cierra la entrega con una sección "### Modern Web Guidance" (id de la guía + error evitado). Hub: [[${MWG_KI}]]. No aplica a backend, infra ni tooling.`
  );
}

process.exit(0);
