'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (fn) => {
  const h = (_e, payload) => fn(payload);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

contextBridge.exposeInMainWorld('desk', {
  init: () => ipcRenderer.invoke('desk:init'),
  op: (name, ...args) => ipcRenderer.invoke('desk:op', name, ...args),
  checkInbox: () => ipcRenderer.invoke('desk:inbox'),
  setSync: (cfg) => ipcRenderer.invoke('desk:sync-config', cfg),
  syncNow: () => ipcRenderer.invoke('desk:sync-now'),
  exportCover: (bytes, name) => ipcRenderer.invoke('desk:export-cover', bytes, name),
  reveal: (which) => ipcRenderer.invoke('desk:reveal', which),
  selectCover: (id, choice, mode = 'x') => ipcRenderer.invoke('desk:cover-select', id, choice, mode),
  coverSettings: (s) => ipcRenderer.invoke('desk:cover-settings', s),
  suggestCovers: (id, mode = 'x') => ipcRenderer.invoke('desk:cover-suggest', id, mode),
  considerCovers: (id, mode = 'x') => ipcRenderer.invoke('desk:cover-consider', id, mode),
  coverImage: (file) => ipcRenderer.invoke('desk:cover-image', file),
  saveImage: (bytes) => ipcRenderer.invoke('desk:image-save', bytes),
  pickImages: () => ipcRenderer.invoke('desk:image-pick'),
  readImage: (hash, ext) => ipcRenderer.invoke('desk:image-read', hash, ext),
  copy: (forms) => ipcRenderer.invoke('desk:clipboard-write', forms),
  copyImage: (bytes) => ipcRenderer.invoke('desk:clipboard-image', bytes),
  prepareDrag: (bytes, name) => ipcRenderer.invoke('desk:drag-prepare', bytes, name),
  startDrag: (what) => ipcRenderer.send('desk:drag-start', what),
  onCovers: on('desk:covers'),
  onState: on('desk:state'),
  onSync: on('desk:sync'),
  onInbox: on('desk:inbox'),
  onCommand: on('desk:command'),
  onToast: on('desk:toast'),
  onFocus: on('desk:focus'),
});
