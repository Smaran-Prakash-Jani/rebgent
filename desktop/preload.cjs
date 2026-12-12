'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (cb) => {
  const fn = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, fn);
  return () => ipcRenderer.removeListener(channel, fn);
};

contextBridge.exposeInMainWorld('rebgent', {
  window: (action) => ipcRenderer.invoke('window:control', action),
  agents: () => ipcRenderer.invoke('app:agents'),
  info: () => ipcRenderer.invoke('app:info'),
  doc: () => ipcRenderer.invoke('app:doc'),
  pickFolder: () => ipcRenderer.invoke('app:pickFolder'),
  open: (p) => ipcRenderer.invoke('app:open', p),
  openExternal: (url) => ipcRenderer.invoke('app:openExternal', url),
  ollamaModels: () => ipcRenderer.invoke('ollama:models'),
  models: (id, refresh) => ipcRenderer.invoke('models:list', id, refresh),
  project: {
    preview: (o) => ipcRenderer.invoke('project:preview', o),
    prepare: (dir) => ipcRenderer.invoke('project:prepare', dir),
  },
  ollama: {
    status: () => ipcRenderer.invoke('ollama:status'),
    start: () => ipcRenderer.invoke('ollama:start'),
    stop: () => ipcRenderer.invoke('ollama:stop'),
    installed: () => ipcRenderer.invoke('ollama:installed'),
    library: (o) => ipcRenderer.invoke('ollama:library', o),
    tags: (name) => ipcRenderer.invoke('ollama:tags', name),
    hardware: () => ipcRenderer.invoke('ollama:hardware'),
    remove: (name) => ipcRenderer.invoke('ollama:remove', name),
    test: (name) => ipcRenderer.invoke('ollama:test', name),
    pull: (name) => ipcRenderer.invoke('ollama:pull', name),
    cancelPull: (name) => ipcRenderer.invoke('ollama:cancelPull', name),
    onProgress: on('ollama:progress'),
  },
  keys: () => ipcRenderer.invoke('keys:list'),
  setKey: (id, value) => ipcRenderer.invoke('keys:set', { id, value }),
  doctor: (live) => ipcRenderer.invoke('doctor:run', { live }),
  geminiLimits: () => ipcRenderer.invoke('agy:limits'),
  vault: {
    index: () => ipcRenderer.invoke('vault:index'),
    read: (rel) => ipcRenderer.invoke('vault:read', rel),
    write: (rel, text) => ipcRenderer.invoke('vault:write', rel, text),
    create: (title, folder) => ipcRenderer.invoke('vault:create', title, folder),
    rename: (rel, title) => ipcRenderer.invoke('vault:rename', rel, title),
    trash: (rel) => ipcRenderer.invoke('vault:trash', rel),
    search: (q) => ipcRenderer.invoke('vault:search', q),
    backlinks: (rel) => ipcRenderer.invoke('vault:backlinks', rel),
    openFolder: () => ipcRenderer.invoke('vault:openFolder'),
  },
  history: () => ipcRenderer.invoke('history:list'),
  lastKnown: () => ipcRenderer.invoke('history:lastKnown'),
  loadSession: (id) => ipcRenderer.invoke('history:load', id),
  startWork: (o) => ipcRenderer.invoke('work:start', o),
  startCouncil: (o) => ipcRenderer.invoke('council:start', o),
  stop: (id) => ipcRenderer.invoke('session:stop', id),
  onEvent: on('rebgent:event'),
  onFinished: on('rebgent:finished'),
  onDoctorRow: on('doctor:row'),
  onWindowState: on('window:state'),
});
