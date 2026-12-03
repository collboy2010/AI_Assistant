const { contextBridge, ipcRenderer, webFrame } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getConfig:      ()      => ipcRenderer.invoke('get-config'),
  saveConfig:     (data)  => ipcRenderer.invoke('save-config', data),
  getAppInfo:     ()      => ipcRenderer.invoke('get-app-info'),
  streamMessage:  (data)  => ipcRenderer.invoke('stream-message', data),
  stopStream:     (id)    => ipcRenderer.invoke('stop-stream', id),
  onStreamToken:  (cb)    => {
    const handler = (_, data) => cb(data);
    ipcRenderer.on('stream-token', handler);
    return () => ipcRenderer.removeListener('stream-token', handler);
  },
  onWindowVisibility: (cb) => {
    const handler = (_, visible) => cb(visible);
    ipcRenderer.on('window-visibility', handler);
    return () => ipcRenderer.removeListener('window-visibility', handler);
  },
  setDesktopMascot: (enabled) => ipcRenderer.invoke('set-desktop-mascot', enabled),
  setDesktopMascotSize: (size, persist) => ipcRenderer.invoke('set-desktop-mascot-size', size, persist),
  onDesktopMascotChanged: (cb) => {
    const handler = (_, enabled) => cb(enabled);
    ipcRenderer.on('desktop-mascot-changed', handler);
    return () => ipcRenderer.removeListener('desktop-mascot-changed', handler);
  },
  setAutoStart: (enabled) => ipcRenderer.invoke('set-autostart', enabled),
  onAutoStartChanged: (cb) => {
    const handler = (_, enabled) => cb(enabled);
    ipcRenderer.on('autostart-changed', handler);
    return () => ipcRenderer.removeListener('autostart-changed', handler);
  },
  betaConnect:    (opts)  => ipcRenderer.invoke('beta-connect', opts),
  takeScreenshot: ()      => ipcRenderer.invoke('take-screenshot'),
  exportChat:     (data)  => ipcRenderer.invoke('export-chat', data),
  hideWindow:     ()      => ipcRenderer.invoke('hide-window'),
  openExternal:   (url)   => ipcRenderer.invoke('open-external', url),
  setWindowScale: (scale) => ipcRenderer.invoke('set-window-scale', scale),
  setZoomFactor:  (f)     => webFrame.setZoomFactor(f),
  setHotkey:      (k)     => ipcRenderer.invoke('set-hotkey', k),
});
