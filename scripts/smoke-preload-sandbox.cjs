// Prueba de humo: el preload real (preload.cjs) funciona dentro de un renderer con sandbox.
// Uso: npx electron scripts/smoke-preload-sandbox.cjs   → sale con 0 si va bien.
// No toca los datos de la app: usa un userData temporal y una ventana oculta.
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');

app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'ob-smoke-')));
const fail = (msg) => { console.error('FALLO:', msg); app.exit(1); };
setTimeout(() => fail('tiempo agotado'), 20000);

app.whenReady().then(async () => {
  ipcMain.handle('ag:get-config', () => ({ ok: 'desde-main' }));
  const win = new BrowserWindow({
    show: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, preload: path.join(__dirname, '..', 'preload.cjs') },
  });
  win.webContents.on('preload-error', (_e, p, err) => fail(`preload-error: ${err && err.message}`));
  await win.loadURL('data:text/html,<title>smoke</title>');
  const r = await win.webContents.executeJavaScript(`(async () => {
    const api = window.antigravity;
    if (!api) return { error: 'window.antigravity no existe' };
    const fns = Object.keys(api).filter(k => typeof api[k] === 'function');
    const cfg = await api.getConfig();
    if (!cfg || cfg.ok !== 'desde-main') return { error: 'la llamada IPC getConfig no llegó al proceso main' };
    return { n: Object.keys(api).length, fns: fns.length, resolveFilePath: typeof api.resolveFilePath,
             nodeLeak: typeof require !== 'undefined' || typeof process !== 'undefined' };
  })()`);
  if (r.error) return fail(r.error);
  if (r.nodeLeak) return fail('el renderer tiene acceso a require/process');
  if (r.resolveFilePath !== 'function') return fail('falta resolveFilePath');
  console.log(`OK sandbox:true · window.antigravity con ${r.n} claves (${r.fns} funciones) · IPC main↔renderer OK · sin require/process en la página`);
  app.exit(0);
});
