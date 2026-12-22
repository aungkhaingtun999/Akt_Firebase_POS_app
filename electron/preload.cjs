const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('aktLanHost', {
  isElectron: true,
  getStatus: () => ipcRenderer.invoke('lan:get-status'),
  startHost: (opts) => ipcRenderer.invoke('lan:start', opts),
  stopHost: () => ipcRenderer.invoke('lan:stop'),
  regenerateToken: () => ipcRenderer.invoke('lan:regenerate-token'),
  pushCatalog: (catalog, meta) => ipcRenderer.invoke('lan:push-catalog', catalog, meta),
  getQueuedSales: () => ipcRenderer.invoke('lan:get-queued-sales'),
  ackSyncedSales: (clientSaleIds) => ipcRenderer.invoke('lan:ack-synced-sales', clientSaleIds),
  onHostEvent: (callback) => {
    const handler = (_event, payload) => {
      if (typeof callback === 'function') callback(payload);
    };
    ipcRenderer.on('lan:event', handler);
    return () => {
      ipcRenderer.removeListener('lan:event', handler);
    };
  },
});
