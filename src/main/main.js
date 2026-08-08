const path = require('path');
const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');

const catalog = require('./catalog');
const installer = require('./installer');
const settings = require('./settings');
const nexus = require('./nexus');

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 780,
    minWidth: 1024,
    minHeight: 640,
    backgroundColor: '#0d0d10',
    show: false,
    frame: false,
    icon: path.join(__dirname, '..', '..', 'assets', 'icons', 'app.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());

  if (process.argv.includes('--dev')) mainWindow.webContents.openDevTools({ mode: 'detach' });

  // Images and API calls are the only outbound traffic; everything else opens
  // in the user's browser instead of a new Electron window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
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

// ---- window chrome ----
ipcMain.on('window:minimize', () => mainWindow && mainWindow.minimize());
ipcMain.on('window:maximize', () => {
  if (!mainWindow) return;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.on('window:close', () => mainWindow && mainWindow.close());

// ---- catalog ----
ipcMain.handle('catalog:companies', () => catalog.bypassCompanies());
ipcMain.handle('catalog:bypassGames', (_e, company) => catalog.bypassGames(company));
ipcMain.handle('catalog:onlineFixGames', () => catalog.onlineFixGames());

// ---- settings ----
ipcMain.handle('settings:get', () => settings.read());
ipcMain.handle('settings:set', (_e, patch) => settings.write(patch));

// ---- artwork ----
ipcMain.handle('nexus:artwork', (_e, appId) => nexus.fetchArtwork(appId));

// ---- install ----
ipcMain.handle('dialog:pickFolder', async (_e, title) => {
  const saved = settings.read().lastFolder;
  const result = await dialog.showOpenDialog(mainWindow, {
    title: title || 'Select the game folder',
    properties: ['openDirectory'],
    defaultPath: saved || undefined
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  settings.write({ lastFolder: result.filePaths[0] });
  return result.filePaths[0];
});

ipcMain.handle('install:run', async (_e, options) => {
  const { installId } = options;
  const report = (progress) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('install:progress', { installId, ...progress });
    }
  };

  try {
    await installer.install(options, report);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('shell:openExternal', (_e, url) => shell.openExternal(url));
