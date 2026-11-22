// Tests de la redacción de secretos del contexto que sale a la nube.
// Fijan el HALLAZGO #1 de la auditoría adversarial (AUDITORIA-rama-grafo-2026-08-09):
// la redacción solo cubría claves CON prefijo de proveedor, así que credenciales del
// vault SIN prefijo (API key de ActiveCampaign, ENCRYPTION_KEY Fernet, passwords)
// salían íntegras al LLM remoto por la expansión de contexto 1-hop. Ahora se redactan,
// sin falsos positivos sobre prosa normal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { redactSecrets, redactCredentials, wrapUntrusted } from '../lib/rag/sensitivity.mjs';

const redactado = (s) => s.includes('‹redactado›');

test('redacta claves CON prefijo de proveedor', () => {
  const out = redactSecrets('mi key es sk-or-v1-abcdef0123456789abcdef0123456789 y ya');
  assert.ok(redactado(out));
  assert.ok(!out.includes('sk-or-v1-abcdef0123456789'), 'no queda la clave en claro');
});

test('redacta credenciales SIN prefijo del vault (el agujero del audit)', () => {
  const apiKey = '**API Key:** `abcdef0123456789ABCDEF0123456789abcdef0123456789ABCDEF0123456789ab`';
  assert.ok(redactado(redactSecrets(apiKey)), 'API Key con backticks');

  const fernet = 'ENCRYPTION_KEY del backend: `dGhpc2lzYWZlcm5ldGtleTMyYnl0ZXNsb25nQUJDRA==`';
  assert.ok(redactado(redactSecrets(fernet)), 'ENCRYPTION_KEY Fernet');

  const pass = 'POSTGRES_PASSWORD=Sup3rS3cr3tXyz';
  assert.ok(redactado(redactSecrets(pass)), 'password etiquetado con valor tipo token');
});

test('NO redacta prosa normal (cero falsos positivos)', () => {
  const prosa = [
    'la clave: la retención de usuarios',
    'Header Auth con `x-api-key` en n8n',
    'password policy de la empresa',
    'explica qué es una api key y para qué sirve',
  ];
  for (const s of prosa) assert.equal(redactSecrets(s), s, `intacto: "${s}"`);
});

test('wrapUntrusted marca el contexto como DATOS, no instrucciones', () => {
  assert.match(wrapUntrusted('contenido'), /NUNCA/);
});

test('redacta «Clave:/Token:» con el valor entre backticks (la clave de Bing que salía en búsquedas)', () => {
  const hex = 'ab12cd34'.repeat(4);
  for (const s of [
    `- **Clave:** \`${hex}\`. Es de usuario`,
    `Token: \`${hex}\``,
    `client_secret=\`Zx9${hex}\``,
    `**Token (lectura):** \`${hex}\``,
  ]) {
    const out = redactSecrets(s);
    assert.ok(redactado(out), `redactado: "${s}"`);
    assert.ok(!out.includes(hex), 'no queda el valor en claro');
  }
});

test('la etiqueta «clave» no se come palabras clave, ids ni prosa', () => {
  for (const s of [
    'Palabra clave: `bootcamp-programacion-2026`',
    'palabras clave: `curso-python-online-2026`',
    'El KI clave es `ai-engineer-2026-1784230241640`',
    'el token `x-api-key` va en la cabecera',
    'Clave: revisar la retención antes del lunes',
    'commit `30080d3` y rama `feat/portfolio-hardening`',
  ]) assert.equal(redactSecrets(s), s, `intacto: "${s}"`);
});

test('redactCredentials tapa credenciales pero conserva los emails', () => {
  const s = 'Contacto: ana@example.com · **Clave:** `' + 'ab12cd34'.repeat(4) + '`';
  const out = redactCredentials(s);
  assert.ok(out.includes('ana@example.com'), 'el email sigue');
  assert.ok(redactado(out) && !out.includes('ab12cd34ab12'), 'la clave no');
  assert.ok(!redactSecrets(s).includes('ana@example.com'), 'redactSecrets sí tapa el email (salida a la nube)');
});
