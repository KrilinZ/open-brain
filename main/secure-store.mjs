/**
 * secure-store.mjs — Cifrado de API keys en reposo con Electron safeStorage (Keychain de macOS).
 *
 * Es el ÚNICO punto del sistema que descifra keys, y solo en el proceso main.
 * Persiste ~/.openbrain/secrets.enc = { "<apiId>": "<base64 de safeStorage.encryptString>" }, chmod 600.
 * El renderer nunca recibe la key en claro (salvo revealConfigKey, bajo click explícito del usuario).
 */
import { safeStorage } from 'electron';
import fs from 'fs';
import path from 'path';
import os from 'os';

// OPENBRAIN_BASE_DIR solo lo usa la prueba de humo: mover HOME dejaría a la app sin llavero.
const AG_BASE = process.env.OPENBRAIN_BASE_DIR || path.join(os.homedir(), '.openbrain');
const SECRETS_FILE = path.join(AG_BASE, 'secrets.enc');
const APIS_FILE = path.join(AG_BASE, 'apis.json');

/*
 * API asíncrona de safeStorage (Electron 45; la síncrona queda obsoleta). El resto de la app
 * consulta las claves de forma síncrona en muchos sitios, así que al arrancar se descifran todas
 * una vez (init) y se sirven desde memoria: nadie más espera al llavero. Lo cifrado con la API
 * antigua se descifra con la nueva, de modo que secrets.enc no cambia de formato.
 * Si la API asíncrona no existe (Electron anterior) todo cae a la síncrona, como antes.
 */
const HAY_ASYNC = typeof safeStorage?.encryptStringAsync === 'function' && typeof safeStorage?.decryptStringAsync === 'function';
const _claro = new Map();   // id -> clave descifrada (solo en memoria del proceso main)
let _iniciado = false;
let _disponible = null;      // resultado de isAsyncEncryptionAvailable() tras init
let _cola = Promise.resolve(); // las escrituras a secrets.enc van en serie

export function isEncryptionAvailable() {
  if (_disponible !== null) return _disponible;
  try { return safeStorage.isEncryptionAvailable(); } catch { return false; }
}

/** Descifra todo secrets.enc una vez. Llamar tras app.whenReady(). Nunca lanza. */
export async function init() {
  if (_iniciado) return { available: isEncryptionAvailable(), cargadas: _claro.size };
  try {
    if (HAY_ASYNC && typeof safeStorage.isAsyncEncryptionAvailable === 'function') _disponible = await safeStorage.isAsyncEncryptionAvailable();
  } catch { _disponible = null; }
  if (HAY_ASYNC && isEncryptionAvailable()) {
    const store = readStore();
    let reescribir = false;
    for (const [id, b64] of Object.entries(store)) {
      try {
        const r = await safeStorage.decryptStringAsync(Buffer.from(b64, 'base64'));
        _claro.set(id, r.result);
        // La clave del llavero ha rotado: se vuelve a cifrar con la vigente.
        if (r.shouldReEncrypt) { store[id] = (await safeStorage.encryptStringAsync(r.result)).toString('base64'); reescribir = true; }
      } catch { /* entrada ilegible: se queda como está y getSecret devolverá null */ }
    }
    if (reescribir) writeStore(store);
  }
  _iniciado = true;
  return { available: isEncryptionAvailable(), cargadas: _claro.size };
}

/** Cifra y guarda una clave. Es la vía buena; setSecret la usa por debajo. */
export async function setSecretAsync(id, plain) {
  if (!id || typeof plain !== 'string' || plain.trim() === '') return false;
  if (!isEncryptionAvailable()) return false;
  const valor = plain.trim();
  if (!HAY_ASYNC) return setSecret(id, valor);
  _claro.set(id, valor);
  const tarea = _cola.then(async () => {
    const cifrado = (await safeStorage.encryptStringAsync(valor)).toString('base64');
    const store = readStore();
    store[id] = cifrado;
    writeStore(store);
    publishToApisJson(id, valor);
    return true;
  });
  _cola = tarea.catch(() => false);
  return _cola;
}

function readStore() {
  try { if (fs.existsSync(SECRETS_FILE)) return JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf-8')); }
  catch { /* corrupto → tratar como vacío */ }
  return {};
}

function writeStore(obj) {
  fs.mkdirSync(AG_BASE, { recursive: true });
  const tmp = SECRETS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, SECRETS_FILE);
  try { fs.chmodSync(SECRETS_FILE, 0o600); } catch { /* best-effort */ }
}

export function maskString(v) {
  if (!v) return null;
  const s = String(v);
  if (s.length <= 8) return '••••';
  return s.slice(0, 4) + '…' + s.slice(-4);
}

export function setSecret(id, plain) {
  if (!id || typeof plain !== 'string' || plain.trim() === '') return false;
  if (!isEncryptionAvailable()) return false;
  if (HAY_ASYNC) {
    // Quien llama no espera: la clave ya se sirve desde memoria y el cifrado se guarda en segundo plano.
    setSecretAsync(id, plain);
    return true;
  }
  const store = readStore();
  store[id] = safeStorage.encryptString(plain.trim()).toString('base64');
  writeStore(store);
  publishToApisJson(id, plain.trim());
  return true;
}

/**
 * Puente para otras apps locales (CLI-QUE): safeStorage ata el descifrado a ESTA
 * app firmada, así que ningún otro proceso puede leer secrets.enc. Para que el
 * resto del stack pueda autenticarse, el valor se refleja también en apis.json,
 * que es el fichero que esas apps leen. Fichero en 0600, solo el usuario.
 * Desactivable con OPENBRAIN_NO_KEY_BRIDGE=1.
 */
export function publishToApisJson(id, plain) {
  if (process.env.OPENBRAIN_NO_KEY_BRIDGE === '1') return false;
  try {
    const apis = JSON.parse(fs.readFileSync(APIS_FILE, 'utf-8'));
    if (!Array.isArray(apis)) return false;
    const entry = apis.find(a => a && a.id === id);
    if (!entry) return false;
    if (entry.apiKey === plain) return true;   // ya al día
    entry.apiKey = plain;
    entry.hasKey = true;
    entry.keyMask = maskString(plain);
    const tmp = APIS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(apis, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, APIS_FILE);
    try { fs.chmodSync(APIS_FILE, 0o600); } catch { /* best-effort */ }
    return true;
  } catch {
    return false;
  }
}

/** Refleja en apis.json todos los secretos descifrables. Devuelve cuántos publicó. */
export function publishAllToApisJson() {
  if (process.env.OPENBRAIN_NO_KEY_BRIDGE === '1') return 0;
  let n = 0;
  for (const id of Object.keys(readStore())) {
    const v = getSecret(id);
    if (v && publishToApisJson(id, v)) n++;
  }
  return n;
}

export function getSecret(id) {
  if (_claro.has(id)) return _claro.get(id);
  if (_iniciado && HAY_ASYNC) return null; // ya se descifró todo: lo que no está en memoria no existe o es ilegible
  const b64 = readStore()[id];
  if (!b64 || !isEncryptionAvailable()) return null;
  try { return safeStorage.decryptString(Buffer.from(b64, 'base64')); }
  catch { return null; }
}

export function hasSecret(id) {
  return !!readStore()[id];
}

export function deleteSecret(id) {
  const store = readStore();
  if (store[id] === undefined) return false;
  delete store[id];
  writeStore(store);
  _claro.delete(id);
  return true;
}

export function maskOf(id) {
  return maskString(getSecret(id));
}

/**
 * Migra idempotentemente las keys en claro de apis.json → secrets.enc.
 * Solo vacía apiKey si el round-trip (encrypt→decrypt) coincide exactamente.
 * Devuelve { available, migrated, skipped }.
 */
export async function migrateFromApisJson() {
  await init();
  if (!isEncryptionAvailable()) return { available: false, migrated: 0, skipped: 0 };

  let apis;
  try { apis = JSON.parse(fs.readFileSync(APIS_FILE, 'utf-8')); }
  catch { return { available: true, migrated: 0, skipped: 0 }; }
  if (!Array.isArray(apis)) return { available: true, migrated: 0, skipped: 0 };

  let migrated = 0, skipped = 0, changed = false;
  for (const api of apis) {
    if (!api || !api.id) continue;
    const key = (api.apiKey || '').trim();
    if (key) {
      // Ya guardada e igual: no se vuelve a cifrar en cada arranque.
      const ok = getSecret(api.id) === key && hasSecret(api.id) ? true : await setSecretAsync(api.id, key);
      if (ok && getSecret(api.id) === key) {
        // Con el puente activo la clave se mantiene en apis.json: es la única vía
        // por la que las demás apps locales (CLI-QUE) pueden autenticarse, ya que
        // secrets.enc solo lo descifra esta app. Vaciarla las dejaba sin credencial.
        if (process.env.OPENBRAIN_NO_KEY_BRIDGE === '1') api.apiKey = '';
        api.hasKey = true;
        api.keyMask = maskString(key);
        migrated++; changed = true;
      } else {
        skipped++; // no vaciar si no se pudo verificar el cifrado
      }
    } else {
      const has = hasSecret(api.id);
      if (api.hasKey !== has) { api.hasKey = has; changed = true; }
      if (has && !api.keyMask) { api.keyMask = maskOf(api.id); changed = true; }
    }
  }
  if (changed) { try { fs.writeFileSync(APIS_FILE, JSON.stringify(apis, null, 2)); } catch { /* best-effort */ } }
  return { available: true, migrated, skipped };
}
