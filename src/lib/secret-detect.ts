/**
 * secret-detect.ts — Clasifica el texto del chat ANTES de que salga de la máquina.
 *
 * Principio de diseño (aprendido a base de auditar la versión anterior): NO se
 * puede enumerar todos los formatos de API key del mundo. Un detector basado en
 * lista de prefijos siempre irá por detrás, y cada formato que falta se traduce
 * en una credencial viajando a OpenRouter. Por eso aquí NO se decide
 * "esto es una clave / esto no": se decide **si es seguro enviarlo**.
 *
 * Tres veredictos:
 *   - `certain`  → es una credencial reconocible o el usuario pidió guardarla.
 *                  Se cifra y NO se llama al modelo.
 *   - `suspect`  → parece una credencial de formato desconocido. NO se envía;
 *                  se pregunta al usuario. Fallar aquí cuesta una pregunta;
 *                  no preguntar costaría una clave filtrada.
 *   - `none`     → texto normal, sigue su curso.
 *
 * Regla de oro: ante la duda, NO enviar.
 */

export type DetectedSecret = {
  /** La credencial en claro. Solo viaja renderer → main por IPC; nunca al modelo. */
  value: string;
  /** Nombre legible del proveedor, p. ej. "OpenRouter". */
  provider: string;
  /** Id de almacenamiento en secure-store / apis.json. */
  id: string;
  /** Versión enmascarada, apta para mostrar. */
  masked: string;
};

export type SecretVerdict =
  | { kind: 'none' }
  | { kind: 'certain'; secret: DetectedSecret }
  | { kind: 'suspect'; masked: string };

/**
 * Reglas por prefijo: identifican proveedor con certeza. El orden importa —
 * la genérica `sk-…` va la última para no comerse a OpenRouter/Anthropic/OpenAI.
 * Solo estas reglas asignan un **id canónico** (ver nota en `detectSecret`).
 */
const RULES: Array<{ re: RegExp; provider: string; id: string }> = [
  { re: /sk-or-v1-[A-Za-z0-9]{16,}/,                   provider: 'OpenRouter',    id: 'openrouter' },
  { re: /sk-ant-[A-Za-z0-9_-]{16,}/,                   provider: 'Anthropic',     id: 'anthropic' },
  { re: /sk-proj-[A-Za-z0-9_-]{16,}/,                  provider: 'OpenAI',        id: 'openai' },
  { re: /gsk_[A-Za-z0-9]{20,}/,                        provider: 'Groq',          id: 'groq' },
  { re: /AIza[0-9A-Za-z_-]{35}/,                       provider: 'Google',        id: 'google' },
  { re: /github_pat_[A-Za-z0-9_]{20,}/,                provider: 'GitHub',        id: 'github' },
  { re: /gh[pousr]_[A-Za-z0-9]{20,}/,                  provider: 'GitHub',        id: 'github' },
  { re: /xox[baprs]-[A-Za-z0-9-]{10,}/,                provider: 'Slack',         id: 'slack' },
  { re: /sk_(?:live|test)_[A-Za-z0-9]{16,}/,           provider: 'Stripe',        id: 'stripe' },
  { re: /rk_(?:live|test)_[A-Za-z0-9]{16,}/,           provider: 'Stripe',        id: 'stripe' },
  { re: /AKIA[0-9A-Z]{16}/,                            provider: 'AWS',           id: 'aws' },
  { re: /SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/,  provider: 'SendGrid',      id: 'sendgrid' },
  { re: /hf_[A-Za-z0-9]{20,}/,                         provider: 'Hugging Face',  id: 'huggingface' },
  { re: /r8_[A-Za-z0-9]{20,}/,                         provider: 'Replicate',     id: 'replicate' },
  { re: /tvly-[A-Za-z0-9_-]{16,}/,                     provider: 'Tavily',        id: 'tavily' },
  { re: /key-[A-Za-z0-9]{24,}/,                        provider: 'Mailgun',       id: 'mailgun' },
  { re: /shpat_[A-Za-z0-9]{24,}/,                      provider: 'Shopify',       id: 'shopify' },
  { re: /GOCSPX-[A-Za-z0-9_-]{6,}/,                    provider: 'Google OAuth',  id: 'google-oauth' },
  { re: /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/, provider: 'JWT', id: 'jwt' },
  { re: /sk-[A-Za-z0-9]{32,}/,                         provider: 'OpenAI',        id: 'openai' },
];

/** Verbos de "guárdame esto" (con y sin tilde: el usuario escribe rápido). */
const INTENT = /\b(guarda|guardar|guardame|gu[aá]rdame|almacena|almacenar|apunta|memoriza|registra|save|store|a[nñ]ade|a[nñ]adir)\b/i;
/**
 * Palabras que nombran una credencial. `client_secret` y variantes van aparte
 * porque `\bsecret\b` no casa pegado a un guion bajo (el `_` es carácter de
 * palabra y anula el límite `\b`).
 */
const CREDENTIAL = /\b(api[\s_-]?key|apikey|api|token|clave|llave|secret|secreto|credencial|password|contrase(?:ñ|n)a|bearer)\b|client[_-]?secret|secret[_-]?key|access[_-]?key/i;

/** Escotilla explícita: permite forzar el envío de algo marcado como sospechoso. */
export const BYPASS_PREFIX = '!enviar';
const BYPASS_RE = /^\s*!enviar\b[:,]?\s*/i;

/** Proveedores reconocibles por su NOMBRE en texto libre (solo para etiquetar). */
const NAME_HINTS: Array<[RegExp, string]> = [
  [/openrouter/i, 'OpenRouter'], [/anthropic|claude/i, 'Anthropic'],
  [/openai|chatgpt/i, 'OpenAI'], [/gemini|google/i, 'Google'],
  [/groq/i, 'Groq'], [/replicate/i, 'Replicate'],
  [/hugging\s*face/i, 'Hugging Face'], [/eleven\s*labs/i, 'ElevenLabs'],
  [/runway/i, 'Runway'], [/stripe/i, 'Stripe'], [/github/i, 'GitHub'],
  [/slack/i, 'Slack'], [/bright\s*data/i, 'BrightData'],
  [/data\s*impulse/i, 'DataImpulse'], [/tavily/i, 'Tavily'],
  [/fal\.?\s*ai/i, 'fal.ai'], [/kling/i, 'Kling'], [/luma/i, 'Luma'],
  [/suno/i, 'Suno'], [/topaz/i, 'Topaz'], [/midjourney/i, 'Midjourney'],
];

/** Enmascara igual que `maskString` del proceso main: 4 primeros … 4 últimos. */
export function maskSecret(v: string): string {
  const s = String(v || '');
  if (!s || s.length <= 8) return '••••';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

/**
 * ¿Este "trozo sin espacios" tiene pinta de credencial?
 *
 * Se toman secuencias no-espacio completas (no `\b…\b`) porque muchas claves
 * llevan `+`, `/` o `=` (base64) y recortarlas guardaría una clave truncada
 * dejando el resto en claro.
 *
 * Excluye a propósito hex puro (hashes de commit, MD5/SHA) y URLs, que son
 * frecuentes en un chat técnico; para esos hace falta intención explícita.
 */
function looksLikeCredential(tok: string, hasCredentialWords: boolean): boolean {
  const t = tok.replace(/^["'`<(\[]+|["'`>)\].,;:]+$/g, ''); // quita puntuación envolvente
  if (t.length < 20) return false;
  if (/^https?:\/\//i.test(t)) return false;                  // URL
  if (/^[0-9]+$/.test(t)) return false;                       // solo dígitos
  if (/^[0-9a-f]+$/i.test(t)) return hasCredentialWords;      // hex puro: hash… salvo que lo llamen clave
  if (/^[\p{L}]+$/u.test(t)) return false;                    // una sola palabra alfabética
  const upper = /[A-Z]/.test(t), lower = /[a-z]/.test(t), digit = /[0-9]/.test(t);
  if (upper && lower && digit) return true;                   // forma clásica de API key
  if (/[-_.]/.test(t) && digit && (upper || lower) && t.length >= 24) return true;
  return hasCredentialWords && t.length >= 24;
}

/** Devuelve el token con mejor pinta de credencial del texto (el más largo). */
function bestCandidate(text: string, hasCredentialWords: boolean): string | null {
  const runs = String(text || '').match(/\S+/g) || [];
  let best: string | null = null;
  for (const raw of runs) {
    const tok = raw.replace(/^["'`<(\[]+|["'`>)\].,;:]+$/g, '');
    if (!looksLikeCredential(tok, hasCredentialWords)) continue;
    if (!best || tok.length > best.length) best = tok;
  }
  return best;
}

/**
 * Con intención explícita de guardar, extrae el valor SIN filtros de forma.
 * Una contraseña humana ("hunter2", "Sevilla1982", "correcthorsebatterystaple")
 * no pasa looksLikeCredential — y no debe hacer falta: si el usuario ha dicho
 * "guarda mi contraseña: X", X es el secreto, tenga la forma que tenga.
 * Se toma el token que sigue a ":"/"=" tras la palabra de credencial; si no hay
 * separador, el último token del mensaje (patrón "guarda la clave de X <valor>").
 */
function forcedCandidate(text: string): string | null {
  const t = String(text || '');
  // CREDENTIAL.source lleva alternancia de nivel superior (a|b|c): hay que
  // envolverlo en (?:…) o el sufijo [:=] solo aplicaría a la última alternativa
  // (y el grupo capturaría la palabra "contraseña" en vez del valor).
  const sep = t.match(new RegExp('(?:' + CREDENTIAL.source + String.raw`)[^:=\n]{0,40}?[:=]\s*(?<val>\S+)`, 'iu'));
  const strip = (s: string) => s.replace(/^["'`<(\[]+|["'`>)\].,;:]+$/g, '');
  if (sep && sep.groups && sep.groups.val) {
    const v = strip(sep.groups.val);
    if (v) return v;
  }
  const runs = t.match(/\S+/g) || [];
  const last = runs.length ? strip(runs[runs.length - 1]) : '';
  // El último token vale si no es la propia palabra de credencial ni texto trivial.
  if (last && last.length >= 6 && !CREDENTIAL.test(last) && !INTENT.test(last) && !/^https?:\/\//i.test(last)) return last;
  return null;
}

/** ¿El usuario ha forzado el envío con `!enviar`? Devuelve el texto ya limpio. */
export function stripBypass(text: string): { bypassed: boolean; text: string } {
  const t = String(text || '');
  return BYPASS_RE.test(t) ? { bypassed: true, text: t.replace(BYPASS_RE, '') } : { bypassed: false, text: t };
}

/**
 * Clasifica el mensaje. NUNCA lanza: ante un error inesperado devuelve `suspect`
 * si había algo largo, porque el modo seguro es no enviar.
 */
export function classify(text: string): SecretVerdict {
  const t = String(text || '');
  if (!t.trim()) return { kind: 'none' };

  // 1) Prefijo de proveedor conocido → certeza, con id canónico.
  for (const rule of RULES) {
    const m = t.match(rule.re);
    if (m && m[0]) {
      return { kind: 'certain', secret: { value: m[0], provider: rule.provider, id: rule.id, masked: maskSecret(m[0]) } };
    }
  }

  const wantsSave = INTENT.test(t) && CREDENTIAL.test(t);
  const hasCredentialWords = CREDENTIAL.test(t);
  const candidate = bestCandidate(t, hasCredentialWords);

  // 2) Intención explícita de guardar → se guarda, pero SIEMPRE con id nuevo.
  //    Nunca se reutiliza un id canónico (openrouter, anthropic…) a partir de una
  //    corazonada: hacerlo permitiría que un token cualquiera pisara —de forma
  //    irrecuperable— la clave real que la app está usando. El nombre sí se
  //    aprovecha para etiquetar la entrada en la pestaña APIs.
  if (wantsSave) {
    // Con intención explícita los filtros de forma no aplican: una contraseña
    // humana también es un secreto. Y si ni así se aísla el valor, el mensaje
    // se marca sospechoso — con "guarda mi contraseña…" delante, terminar en
    // 'none' (enviar a OpenRouter) es exactamente el fallo que no puede pasar.
    const value = candidate || forcedCandidate(t);
    if (value) {
      const hint = NAME_HINTS.find(([re]) => re.test(t));
      const provider = hint ? hint[1] : 'Credencial';
      const slug = provider.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      return {
        kind: 'certain',
        secret: { value, provider, id: `${slug}-${Date.now()}`, masked: maskSecret(value) },
      };
    }
    return { kind: 'suspect', masked: '••••' };
  }

  // 3) Token AISLADO (el mensaje entero es una cadena larga sin espacios): se
  //    trata siempre como sospechoso. Nadie escribe eso salvo para pegar una
  //    clave, y es justo el caso donde una lista de prefijos falla: cubre
  //    proveedores sin formato reconocible (ElevenLabs, Runway, BrightData…).
  //    Un hash de commit pegado a pelo también cae aquí: cuesta un `!enviar`.
  const lone = t.trim();
  if (
    !/\s/.test(lone) && lone.length >= 20 &&
    !/^https?:\/\//i.test(lone) && !/^[0-9]+$/.test(lone) && !/^[\p{L}]+$/u.test(lone)
  ) {
    return { kind: 'suspect', masked: maskSecret(lone) };
  }

  // 4) Parece credencial pero no hay intención → NO enviar; preguntar.
  if (candidate) return { kind: 'suspect', masked: maskSecret(candidate) };

  return { kind: 'none' };
}
