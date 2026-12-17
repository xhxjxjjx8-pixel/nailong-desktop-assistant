const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('bridge', {
  loadStore: () => ipcRenderer.invoke('store:load'),
  saveStore: (d) => ipcRenderer.invoke('store:save', d),
  openUrl: (u) => ipcRenderer.invoke('tool:open-url', u),
  pickFile: () => ipcRenderer.invoke('tool:pick-file'),
  openPath: (p) => ipcRenderer.invoke('tool:open-path', p),
  readPreview: (p) => ipcRenderer.invoke('tool:read-preview', p),
  trashFile: (p) => ipcRenderer.invoke('tool:trash-file', p),
  copy: (t) => ipcRenderer.invoke('tool:copy', t),
  notify: (t, b) => ipcRenderer.invoke('tool:notify', t, b),
  tts: (text, voice, moss) => ipcRenderer.invoke('tts:synthesize', text, voice, moss),
  ttsStream: (id, text, voice, moss) => ipcRenderer.invoke('tts:stream', id, text, voice, moss),
  onTtsChunk: (cb) => ipcRenderer.on('tts:chunk', (_e, chunk) => cb(chunk)),
  ttsWarm: (moss) => ipcRenderer.invoke('tts:warm', moss).catch(() => {}),
  info: () => ipcRenderer.invoke('app:info'),
  updatePatch: () => ipcRenderer.invoke('update:pick-patch'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  winMinimize: () => ipcRenderer.invoke('win:minimize'),
  winMaximizeToggle: () => ipcRenderer.invoke('win:maximize-toggle'),
  winClose: () => ipcRenderer.invoke('win:close'),
  onWinState: (cb) => ipcRenderer.on('win:state', (_e, st) => cb(st)),
  onUpdateStatus: (cb) => ipcRenderer.on('update:status', (_e, msg) => cb(msg))
});
