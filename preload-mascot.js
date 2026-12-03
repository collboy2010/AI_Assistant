const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mascotApi', {
  getState:      () => ipcRenderer.invoke('mascot-get-state'),
  toggleChat:    () => ipcRenderer.invoke('mascot-toggle-chat'),
  disableWidget: () => ipcRenderer.invoke('mascot-disable'),
  dragStart:     () => ipcRenderer.send('mascot-drag-start'),
  dragEnd:       () => ipcRenderer.invoke('mascot-drag-end'),
  onAnimChanged: (cb) => {
    const handler = (_, enabled) => cb(enabled);
    ipcRenderer.on('mascot-anim-changed', handler);
    return () => ipcRenderer.removeListener('mascot-anim-changed', handler);
  },
});
