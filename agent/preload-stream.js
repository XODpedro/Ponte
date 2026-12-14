const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bridge', {
  onStart: (cb) => ipcRenderer.on('start', (_e, d) => cb(d)),
  onStop: (cb) => ipcRenderer.on('stop', () => cb()),
  answer: (d) => ipcRenderer.send('stream:answer', d),
  state: (d) => ipcRenderer.send('stream:state', d),
  input: (data) => ipcRenderer.send('stream:input', data),
});
