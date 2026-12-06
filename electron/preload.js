const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sync', {
  loadConfig:     ()       => ipcRenderer.invoke('load-config'),
  saveConfig:     (cfg)    => ipcRenderer.invoke('save-config', cfg),
  testApiKey:     (key)    => ipcRenderer.invoke('test-api-key', key),
  testDb:         (dbCfg)  => ipcRenderer.invoke('test-db', dbCfg),
  runSyncNow:     ()       => ipcRenderer.invoke('run-sync-now'),
  cancelSync:     ()       => ipcRenderer.invoke('cancel-sync'),
  startSync:      ()       => ipcRenderer.invoke('start-sync'),
  stopSync:       ()       => ipcRenderer.invoke('stop-sync'),
  getStatus:      ()       => ipcRenderer.invoke('get-status'),

  // Wizard / Avanzado
  wizardGetVendors:    ()        => ipcRenderer.invoke('wizard-get-vendors'),
  wizardGetLabs:       ()        => ipcRenderer.invoke('wizard-get-labs'),
  wizardRunDiagnostic: (key)     => ipcRenderer.invoke('wizard-run-diagnostic', key),
  wizardVerifyRGPD:    (opcion)  => ipcRenderer.invoke('wizard-verify-rgpd', opcion),
  wizardSave:          (cfg)     => ipcRenderer.invoke('wizard-save', cfg),

  // XF Mostrador (integración desde el sync-agent)
  mostradorInfo:       ()        => ipcRenderer.invoke('mostrador-info'),
  mostradorPreparar:   ()        => ipcRenderer.invoke('mostrador-preparar'),
  mostradorDescargar:  ()        => ipcRenderer.invoke('mostrador-descargar'),
  mostradorDesplegar:  ()        => ipcRenderer.invoke('mostrador-desplegar'),

  onSyncStatus:       (cb) => { ipcRenderer.on('sync-status',      (_, d) => cb(d)); },
  onSyncEnabled:      (cb) => { ipcRenderer.on('sync-enabled',     (_, d) => cb(d)); },
  onShowSetup:        (cb) => { ipcRenderer.on('show-setup',       (_, d) => cb(d)); },
  onSyncStep:         (cb) => { ipcRenderer.on('sync-step',        (_, d) => cb(d)); },
  onUpdateAvailable:  (cb) => { ipcRenderer.on('update-available', (_, d) => cb(d)); },
  onUpdateDownloaded: (cb) => { ipcRenderer.on('update-downloaded',(_, d) => cb(d)); },
  installUpdate:      ()   => ipcRenderer.invoke('install-update'),
});
