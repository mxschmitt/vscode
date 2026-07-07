'use strict';
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');

app.commandLine.appendSwitch('disable-gpu');

app.whenReady().then(async () => {
  const osr = new BrowserWindow({
    width: 400, height: 300, show: false,
    webPreferences: { offscreen: true, nodeIntegration: true, contextIsolation: false }
  });
  osr.webContents.on('console-message', (e, l, msg) => console.log('OSR:', msg));
  osr.webContents.on('crashed', () => { console.log('OSR CRASHED'); app.quit(); });
  osr.webContents.on('did-fail-load', (e, c, desc) => { console.log('OSR FAIL LOAD:', desc); app.quit(); });

  ipcMain.on('osr-ready', () => console.log('GOT osr-ready signal'));
  ipcMain.on('osr-error', (ev, msg) => { console.log('GOT osr-error:', msg); app.quit(); });

  console.log('Loading OSR page...');
  await osr.loadFile(path.join(__dirname, 'osr-terminal.html'));
  console.log('loadFile resolved');

  setTimeout(() => { console.log('5s timeout, quitting'); app.quit(); }, 5000);
});
app.on('window-all-closed', () => {});
