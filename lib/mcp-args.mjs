/**
 * Conversión y validación de argumentos del servidor MCP del Brain.
 *
 * Por qué existe (repaso del 17-sep-2026): los clientes MCP a veces mandan los
 * booleanos como texto. Con la desestructuración directa, `force: "false"` era
 * un string no vacío → verdadero → create_ki SOBRESCRIBÍA el KI. Aquí la
 * conversión es estricta: solo true, "true", 1 y "1" cuentan como verdadero.
 */

const TRUE_VALUES = new Set([true, 'true', 1, '1']);

/**
 * Booleano estricto. undefined/null → valor por defecto; true, "true", 1 y "1"
 * → true; cualquier otra cosa (incluido "false", "yes", 0, {}, []) → false.
 */
export function toStrictBool(value, defaultValue = false) {
  if (value === undefined || value === null) return defaultValue;
  return TRUE_VALUES.has(value);
}

function typeName(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

// Especificación mínima de tipos por herramienta.
//   required: string obligatorio y no vacío
//   optional: string opcional (undefined o null = no enviado)
//   (en los opcionales el "" es un valor válido: update_ki lo usa para vaciar)
const SPECS = {
  get_ki: {
    required: ['id'],
    optional: ['artifact', 'format'],
    flags: { full: true },
  },
  create_ki: {
    required: ['titulo', 'resumen', 'contenido'],
    optional: ['format'],
    flags: { force: false, sin_hub: false },
  },
  update_ki: {
    required: ['id'],
    optional: ['titulo', 'resumen', 'contenido', 'format'],
    flags: { reemplazar: false },
  },
  // list_kis solo convierte su booleano: no se valida para no romper clientes.
  list_kis: {
    flags: { verbose: false },
    noValidate: true,
  },
};

/**
 * Valida los tipos básicos de una llamada. Devuelve un mensaje de error claro
 * (string) o null si todo es correcto. Las herramientas sin especificación no
 * se validan aquí.
 */
export function validateToolArgs(tool, args) {
  const spec = SPECS[tool];
  if (!spec || spec.noValidate) return null;
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return `${tool}: los argumentos deben ser un objeto (recibido: ${typeName(args)})`;
  }
  const errors = [];
  const missing = [];
  for (const key of spec.required) {
    const v = args[key];
    if (v === undefined || v === null || v === '') { missing.push(key); continue; }
    if (typeof v !== 'string') {
      errors.push(`«${key}» debe ser texto (recibido: ${typeName(v)})`);
    } else if (!v.trim()) {
      errors.push(`«${key}» no puede estar vacío`);
    }
  }
  for (const key of spec.optional) {
    const v = args[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'string') {
      errors.push(`«${key}» debe ser texto si se envía (recibido: ${typeName(v)})`);
    }
  }
  const parts = [];
  if (missing.length) parts.push(`Faltan parámetros obligatorios: ${missing.join(', ')}`);
  if (errors.length) parts.push(`Parámetros inválidos: ${errors.join('; ')}`);
  return parts.length ? `${tool}: ${parts.join('. ')}` : null;
}

/**
 * Devuelve una copia de args con los booleanos de la herramienta ya
 * convertidos de forma estricta (con su valor por defecto si faltan).
 */
export function normalizeToolFlags(tool, args) {
  const spec = SPECS[tool];
  const out = { ...(args || {}) };
  if (!spec) return out;
  for (const [flag, def] of Object.entries(spec.flags)) {
    out[flag] = toStrictBool(out[flag], def);
  }
  return out;
}
