// Prueba de humo del almacén de claves con el Electron instalado (npm run smoke:secure-store).
// Usa una carpeta temporal (OPENBRAIN_BASE_DIR): no toca ~/.openbrain. Comprueba la API asíncrona de safeStorage, que lo
// cifrado con la API antigua se sigue leyendo (compatibilidad de secrets.enc) y la migración.
const { app, safeStorage } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-secure-'));
process.env.OPENBRAIN_BASE_DIR = path.join(home, '.openbrain');
process.env.OPENBRAIN_NO_KEY_BRIDGE = '';
app.setPath('userData', path.join(home, 'userData'));
const fallo = (m) => { console.error('FALLO: ' + m); fs.rmSync(home, { recursive: true, force: true }); app.exit(1); };
setTimeout(() => fallo('tiempo agotado (¿aviso del llavero?)'), 40000);

app.whenReady().then(async () => {
  try {
    const ob = path.join(home, '.openbrain');
    fs.mkdirSync(ob, { recursive: true });
    // Una clave cifrada «a la antigua» (API síncrona), como las de un secrets.enc existente.
    fs.writeFileSync(path.join(ob, 'secrets.enc'), JSON.stringify({ vieja: safeStorage.encryptString('clave-de-antes-123456').toString('base64') }));
    fs.writeFileSync(path.join(ob, 'apis.json'), JSON.stringify([{ id: 'nueva', apiKey: 'clave-en-claro-abcdef' }, { id: 'vieja', apiKey: '' }]));
    const s = await import(require('url').pathToFileURL(path.join(__dirname, '..', 'main', 'secure-store.mjs')).href);
    const mig = await s.migrateFromApisJson();
    if (!mig.available) return fallo('cifrado no disponible');
    if (s.getSecret('vieja') !== 'clave-de-antes-123456') return fallo('no lee lo cifrado con la API antigua');
    if (mig.migrated !== 1 || s.getSecret('nueva') !== 'clave-en-claro-abcdef') return fallo('migración: ' + JSON.stringify(mig));
    if (!(await s.setSecretAsync('otra', '  valor-otra-98765  '))) return fallo('setSecretAsync devolvió false');
    if (s.getSecret('otra') !== 'valor-otra-98765') return fallo('getSecret tras setSecretAsync');
    const disco = fs.readFileSync(path.join(ob, 'secrets.enc'), 'utf8');
    if (/valor-otra|clave-en-claro|clave-de-antes/.test(disco)) return fallo('hay claves en claro en secrets.enc');
    const guardado = JSON.parse(disco);
    const r = typeof safeStorage.decryptStringAsync === 'function'
      ? (await safeStorage.decryptStringAsync(Buffer.from(guardado.otra, 'base64'))).result
      : safeStorage.decryptString(Buffer.from(guardado.otra, 'base64'));
    if (r !== 'valor-otra-98765') return fallo('lo guardado no se descifra');
    if (s.maskOf('otra') !== 'valo…8765' || !s.hasSecret('otra')) return fallo('máscara o hasSecret');
    s.deleteSecret('otra');
    if (s.getSecret('otra') !== null || s.hasSecret('otra')) return fallo('deleteSecret');
    console.log(`OK secure-store · Electron ${process.versions.electron} · API asíncrona: ${typeof safeStorage.encryptStringAsync === 'function'} · compatibilidad con lo cifrado antes · migración · sin claves en claro en disco`);
    fs.rmSync(home, { recursive: true, force: true });
    app.exit(0);
  } catch (e) { fallo(e.stack || e.message); }
});
