const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ponte', {
  state: () => ipcRenderer.invoke('ui:state'),
  onState: (cb) => ipcRenderer.on('state', (_e, s) => cb(s)),
  setServer: (url) => ipcRenderer.invoke('ui:setServer', url),
  rename: (name) => ipcRenderer.invoke('ui:rename', name),
  generateCode: () => ipcRenderer.invoke('ui:generateCode'),
  cancelCode: () => ipcRenderer.invoke('ui:cancelCode'),
  unpair: () => ipcRenderer.invoke('ui:unpair'),
  endSession: () => ipcRenderer.invoke('ui:endSession'),
  openPermission: (which) => ipcRenderer.invoke('ui:openPermission', which),
  setOpenAtLogin: (on) => ipcRenderer.invoke('ui:setOpenAtLogin', on),
});
