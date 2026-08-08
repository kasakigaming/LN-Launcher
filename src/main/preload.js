const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  window: {
    minimize: () => ipcRenderer.send('window:minimize'),
    maximize: () => ipcRenderer.send('window:maximize'),
    close: () => ipcRenderer.send('window:close')
  },
  catalog: {
    companies: () => ipcRenderer.invoke('catalog:companies'),
    bypassGames: (company) => ipcRenderer.invoke('catalog:bypassGames', company),
    onlineFixGames: () => ipcRenderer.invoke('catalog:onlineFixGames')
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (patch) => ipcRenderer.invoke('settings:set', patch)
  },
  artwork: (appId) => ipcRenderer.invoke('nexus:artwork', appId),
  pickFolder: (title) => ipcRenderer.invoke('dialog:pickFolder', title),
  install: (options) => ipcRenderer.invoke('install:run', options),
  onInstallProgress: (handler) => {
    const listener = (_event, payload) => handler(payload);
    ipcRenderer.on('install:progress', listener);
    return () => ipcRenderer.removeListener('install:progress', listener);
  },
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url)
});
