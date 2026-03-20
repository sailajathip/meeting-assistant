'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron:          true,
  getApiKey:           () => ipcRenderer.invoke('get-api-key'),
  saveApiKey:          (key) => ipcRenderer.invoke('save-api-key', key),
  getGroqKey:          () => ipcRenderer.invoke('get-groq-key'),
  saveGroqKey:         (key) => ipcRenderer.invoke('save-groq-key', key),
  openTranscriptFile:  (opts) => ipcRenderer.invoke('open-transcript-file', opts),
  saveTranscriptFile:  (content, defaultName) => ipcRenderer.invoke('save-transcript-file', { content, defaultName }),
  openSettings:        () => ipcRenderer.invoke('open-settings'),
  notifyApiKeySaved:   () => ipcRenderer.send('api-key-saved'),
});
