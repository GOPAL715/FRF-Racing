'use strict';
/**
 * FRF Race — Electron shell skeleton (Phase 28).
 *
 * Loads the web build (../index.html) in a desktop window. The game code
 * already handles non-Node origins: on file:// it talks to the production
 * API (PROD_API_BASE) and the hosted race URL baked into game.js, so the
 * shell needs no bridging. Native builds/packaging are intentionally out
 * of scope here — see docs/CROSS-PLATFORM.md.
 *
 * Run (dev):  npx electron electron/main.cjs
 * Fullscreen: FRF_ELECTRON_FULLSCREEN=1 npx electron electron/main.cjs
 */
const { app, BrowserWindow, shell } = require('electron');
const path = require('path');

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 720,
    minWidth: 854,
    minHeight: 480,
    title: 'FRF Race',
    backgroundColor: '#0b1020',
    fullscreen: process.env.FRF_ELECTRON_FULLSCREEN === '1',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  // External links (privacy/terms) open in the system browser, not in-app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.loadFile(path.join(__dirname, '..', 'index.html'));
  return win;
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
