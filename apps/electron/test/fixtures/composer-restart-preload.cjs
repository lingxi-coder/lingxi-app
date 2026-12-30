const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('fixtureDrafts', {
  index: () => ipcRenderer.invoke('drafts:index'),
  select: id => ipcRenderer.invoke('drafts:select', id),
  read: (scope, id) => ipcRenderer.invoke('drafts:read', scope, id),
  save: (scope, owner, content) => ipcRenderer.invoke('drafts:save', scope, owner, content),
});
