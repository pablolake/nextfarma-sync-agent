'use strict';

const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, shell } = require('electron');
const { autoUpdater } = require('electron-updater');
const path  = require('path');
const Store = require('electron-store');

const API_BASE = process.env.OVERRIDE_API_BASE || 'https://api-production-3d66.up.railway.app';

let store              = null;
let mainWindow         = null;
let tray               = null;
let syncTimer          = null;
let isSyncing          = false;
let lastSyncAt         = null;
let tenantName         = null;
let syncEnabled        = false;
let localServerStarted = false;
let lastSyncResults    = null;
let logListenerAttached = false;
let pendingUpdate      = false;
// Bug real (21/09/2026, reportado: "cuando esté minimizado sync no me deja cerrarlo desde
// el menú minimizado") — antes se llamaba isQuittingForUpdate y el handler de before-quit
// (más abajo) solo la ponía a true SI había una actualización pendiente
// (`if (pendingUpdate) isQuittingForUpdate = true`). Pulsar "Salir" en la bandeja sin
// ninguna actualización pendiente disparaba before-quit igual, pero la bandera se quedaba en
// false, así que el cierre de la ventana (mainWindow.on('close') más abajo) lo interceptaba
// con preventDefault() y solo la ocultaba otra vez: "Salir" no salía nunca, solo volvía a
// minimizar. before-quit disparándose YA significa que se pidió salir de verdad (desde
// "Salir", desde instalar actualización, o desde Windows cerrando sesión) — se pone a true
// siempre, sin condición.
let isQuitting = false;

// ── Single instance lock ─────────────────────────────────────────────────────
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); }
app.on('second-instance', () => { mainWindow?.show(); mainWindow?.focus(); });

// ── Config helpers ───────────────────────────────────────────────────────────
function applyConfig(cfg) {
  process.env.API_BASE_URL  = API_BASE;
  process.env.API_KEY       = cfg.apiKey       || '';
  process.env.TENANT_ID     = cfg.tenantId     || '';
  process.env.DB_SERVER     = cfg.db?.server   || 'localhost';
  process.env.DB_NAME       = cfg.db?.name     || 'Farmatic';
  process.env.DB_CONSEJO    = cfg.db?.consejo  || 'Consejo';
  process.env.DB_USER       = cfg.db?.user     || 'sa';
  process.env.DB_PASSWORD   = cfg.db?.password || '';
  process.env.DB_PORT       = String(cfg.db?.port || 1433);
  process.env.DB_INSTANCE     = cfg.db?.instance    || '';
  process.env.DB_WINDOWS_AUTH = String(cfg.db?.windowsAuth === true);
  process.env.DB_ENCRYPT      = 'false';
  process.env.DB_TRUST_CERT   = 'true';
  process.env.BATCH_SIZE    = '500';
  process.env.LOG_LEVEL     = 'info';
  process.env.USERDATA_PATH = app.getPath('userData');

  const w = cfg.wizard || {};
  if (w.excludedVendors?.length)     process.env.EXCLUDED_VENDORS       = w.excludedVendors.join(',');
  if (w.labKern)                     process.env.LAB_KERN               = w.labKern;
  if (w.labNormon)                   process.env.LAB_NORMON             = w.labNormon;
  if (w.labTeva)                     process.env.LAB_TEVA               = w.labTeva;
  if (w.labCinfa)                    process.env.LAB_CINFA              = w.labCinfa;
  if (w.labSecundarios)              process.env.LAB_SECUNDARIOS        = w.labSecundarios;
  if (w.listIncentivadosStar)        process.env.LIST_INCENTIVADOS_STAR = String(w.listIncentivadosStar);
  if (w.listIncentivados)            process.env.LIST_INCENTIVADOS      = String(w.listIncentivados);
  if (w.listMaxRotA)                 process.env.LIST_MAX_ROT_A         = String(w.listMaxRotA);
  if (w.listMaxRotB)                 process.env.LIST_MAX_ROT_B         = String(w.listMaxRotB);
  if (w.listResto)                   process.env.LIST_RESTO             = String(w.listResto);
  if (w.listParados)                 process.env.LIST_PARADOS           = String(w.listParados);
  if (w.listConsolidado)             process.env.LIST_CONSOLIDADO       = String(w.listConsolidado);
  if (w.listColorVerde)              process.env.LIST_COLOR_VERDE       = String(w.listColorVerde);
  if (w.listColorAmarillo)           process.env.LIST_COLOR_AMARILLO    = String(w.listColorAmarillo);
  if (w.listColorGris)               process.env.LIST_COLOR_GRIS        = String(w.listColorGris);
  if (w.listColorNegro)              process.env.LIST_COLOR_NEGRO       = String(w.listColorNegro);
  if (w.listNegra)                   process.env.LIST_NEGRA             = String(w.listNegra);
  // Publicitarios (30/08/2026) — igual que las de color de Receta: se autocrean y se
  // autoguardan solas (ver el bloque de más abajo que persiste listasPublicitariosCreadas
  // tras un sync), nunca hay un <select> en el wizard para configurarlas a mano.
  if (w.listPubFavoritos)            process.env.LIST_PUB_FAVORITOS     = String(w.listPubFavoritos);
  if (w.listPubVerde)                process.env.LIST_PUB_VERDE         = String(w.listPubVerde);
  if (w.listPubAmarillo)             process.env.LIST_PUB_AMARILLO      = String(w.listPubAmarillo);
  if (w.listPubGris)                 process.env.LIST_PUB_GRIS          = String(w.listPubGris);
  if (w.scUmbral)                    process.env.SC_UMBRAL              = String(w.scUmbral);
  if (w.opcRGPD)                     process.env.RGPD_OPCION            = String(w.opcRGPD);
  if (w.scCinfaNormon)               process.env.SC_CINFA_NORMON        = String(w.scCinfaNormon);
  if (w.scKernTeva)                  process.env.SC_KERN_TEVA           = String(w.scKernTeva);
}

// ── IPC utilities ────────────────────────────────────────────────────────────
function send(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, data);
  }
}

// ── Sync engine ──────────────────────────────────────────────────────────────
// Rediseño (23/09/2026): el ciclo COMPLETO (leer ventas/catálogo/recepciones y subirlos) es
// costoso, así que corre UNA vez al día a la hora local del PC (por defecto 00:00, config
// syncNightlyHour) — o al arrancar si esa toma ya se perdió (PC apagado a esa hora). Aparte, un
// ciclo LIGERO cada minuto (tickSync) aplica en Farmatic lo que se haya pedido desde XestFarma
// (listas, lista negra, stock, empleados) sin leer nada pesado.
async function runSyncOnce() {
  if (isSyncing) return;
  isSyncing = true;
  send('sync-status', { running: true });
  tray?.setToolTip('XestFarma Sync · sincronizando…');
  try {
    const { runSync } = require('../src/sync');
    const remoteLogger = require('../src/remote-logger');
    lastSyncResults = await runSync({
      onStep: (stepData) => {
        remoteLogger.setCurrentStep(stepData.key);
        send('sync-step', stepData);
      },
    });
    remoteLogger.setCurrentStep(null);
    // Si este ciclo creó listas de categoría y/o de color en Farmatic (ver sync.js), se
    // persisten en la config local para que getCategoriaLista()/getListaCategoria() las
    // reconozcan desde ya, sin reiniciar la app — y para que un reinicio no las vuelva a
    // crear duplicadas (el id solo vive en process.env mientras el proceso sigue vivo).
    if (
      (lastSyncResults?.listasCreadas && Object.keys(lastSyncResults.listasCreadas).length) ||
      (lastSyncResults?.listasColorCreadas && Object.keys(lastSyncResults.listasColorCreadas).length) ||
      (lastSyncResults?.listasPublicitariosCreadas && Object.keys(lastSyncResults.listasPublicitariosCreadas).length) ||
      (lastSyncResults?.listaRojaCreada && Object.keys(lastSyncResults.listaRojaCreada).length)
    ) {
      const CATEGORIA_A_CAMPO = {
        INCENTIVADOS_STAR: 'listIncentivadosStar', INCENTIVADOS: 'listIncentivados',
        MAX_ROTACION_A:    'listMaxRotA',           MAX_ROTACION_B: 'listMaxRotB',
        RESTO:             'listResto',             PARADOS:        'listParados',
        CONSOLIDADO:       'listConsolidado',
      };
      const COLOR_A_CAMPO = {
        verde: 'listColorVerde', amarillo: 'listColorAmarillo', gris: 'listColorGris', negro: 'listColorNegro',
      };
      const PUBLICITARIOS_A_CAMPO = {
        favoritos: 'listPubFavoritos', verde: 'listPubVerde', amarillo: 'listPubAmarillo', gris: 'listPubGris',
      };
      const cfg = store.get('config', {});
      cfg.wizard = cfg.wizard || {};
      for (const [categoria, id] of Object.entries(lastSyncResults.listasCreadas || {})) {
        if (CATEGORIA_A_CAMPO[categoria]) cfg.wizard[CATEGORIA_A_CAMPO[categoria]] = id;
      }
      for (const [color, id] of Object.entries(lastSyncResults.listasColorCreadas || {})) {
        if (COLOR_A_CAMPO[color]) cfg.wizard[COLOR_A_CAMPO[color]] = id;
      }
      for (const [bucket, id] of Object.entries(lastSyncResults.listasPublicitariosCreadas || {})) {
        if (PUBLICITARIOS_A_CAMPO[bucket]) cfg.wizard[PUBLICITARIOS_A_CAMPO[bucket]] = id;
      }
      if (lastSyncResults.listaRojaCreada?.rojo) {
        cfg.wizard.listNegra = lastSyncResults.listaRojaCreada.rojo;
      }
      store.set('config', cfg);
      applyConfig(cfg);
    }
    lastSyncAt = new Date().toISOString();
    store.set('lastFullSyncAt', lastSyncAt);
    fullRetryAfter = 0;
    send('sync-status', { running: false, lastSyncAt });
    tray?.setToolTip('XestFarma Sync · activo');
    send('sync-enabled', { enabled: true, nextFullAt: nextFullSyncAt().toISOString() });
  } catch (err) {
    const log = require('../src/logger');
    const farmatic = require('../src/farmatic-client');
    const diagnostico = farmatic.diagnosticarErrorConexion(err);
    log.error('Error en sync:', err.message);
    if (diagnostico) {
      log.error('Diagnóstico:', diagnostico.mensaje);
      diagnostico.sugerencias.forEach(s => log.error('  → ' + s));
    }
    send('sync-status', { running: false, error: err.message, diagnostico });
    tray?.setToolTip('XestFarma Sync · error');
    fullRetryAfter = Date.now() + 30 * 60 * 1000; // no reintentar el ciclo pesado cada minuto
  } finally {
    isSyncing = false;
    refreshTray();
  }
}

let fullRetryAfter = 0;      // tras un fallo del ciclo completo, no reintentar antes de esta hora
let lightPausedUntil = 0;    // tras un fallo del ciclo ligero (p. ej. Farmatic no conecta), pausa
let isLightRunning = false;

function nightlyHour() {
  const h = parseInt(store.get('config', {}).syncNightlyHour, 10);
  return Number.isInteger(h) && h >= 0 && h <= 23 ? h : 0;
}
// Última toma programada ya pasada (hora local del PC) y la siguiente.
function lastFullSlot(now = new Date()) {
  const d = new Date(now); d.setHours(nightlyHour(), 0, 0, 0);
  if (d > now) d.setDate(d.getDate() - 1);
  return d;
}
function nextFullSyncAt(now = new Date()) {
  const d = lastFullSlot(now); d.setDate(d.getDate() + 1);
  return d;
}
function fullSyncDue() {
  const last = store.get('lastFullSyncAt');
  return !last || new Date(last) < lastFullSlot();
}

async function runLightOnce() {
  if (isSyncing || isLightRunning) return;
  isLightRunning = true;
  try {
    const { runLight } = require('../src/sync');
    await runLight();
  } catch (err) {
    const log = require('../src/logger');
    log.warn('Ciclo ligero omitido (se reintenta en 10 min):', err.message);
    lightPausedUntil = Date.now() + 10 * 60 * 1000;
  } finally {
    isLightRunning = false;
  }
}

async function tickSync() {
  if (!syncEnabled || isSyncing || isLightRunning) return;
  if (fullSyncDue() && Date.now() >= fullRetryAfter) return runSyncOnce();
  if (Date.now() >= lightPausedUntil) return runLightOnce();
}

function startAutoSync() {
  stopAutoSync();
  syncEnabled = true;
  tickSync();
  syncTimer = setInterval(() => tickSync(), 60 * 1000);
  send('sync-enabled', { enabled: true, nextFullAt: nextFullSyncAt().toISOString() });
  refreshTray();
}

function stopAutoSync() {
  if (syncTimer) { clearInterval(syncTimer); syncTimer = null; }
  syncEnabled = false;
  send('sync-enabled', { enabled: false });
  refreshTray();
}

function startLocalServerIfNeeded() {
  if (localServerStarted) return;
  const log = require('../src/logger');
  try {
    const { startLocalServer } = require('../src/local-server');
    startLocalServer(log, (port) => {
      localServerStarted = true;
      if (port && port !== 3001) {
        log.warn(`Servidor local iniciado en puerto ${port} (3001 estaba ocupado)`);
        process.env.LOCAL_SERVER_PORT = String(port);
      }
    });
  } catch (err) {
    log.error('Error iniciando servidor local:', err.message);
  }
}

function startServicesIfConfigured(cfg) {
  if (!cfg.apiKey) return;
  applyConfig(cfg);
  if (!logListenerAttached) {
    logListenerAttached = true;
    const log = require('../src/logger');
    log.emitter.on('log', (entry) => send('log', entry));
  }
  try { require('../src/remote-logger').start(); } catch {}
  startLocalServerIfNeeded();
  startXfMostradorAutoCheck();
}

// Auto-check periódico de nuevas versiones de XF Mostrador (cada 6h). Solo arranca si ya
// hay instalación previa (cfg.xfMostradorSetupDone). Si hay nueva versión, baja el .exe al
// share automáticamente → los puestos la cogen con su updater nativo sin intervención.
let xfMostradorCheckTimer = null;
function startXfMostradorAutoCheck() {
  if (xfMostradorCheckTimer) return;
  const check = async () => {
    try {
      const cfg = store.get('config', {});
      if (!cfg.xfMostradorSetupDone || !process.env.API_KEY || !process.env.API_BASE_URL) return;
      const base = process.env.API_BASE_URL.replace(/\/$/, '');
      const r = await fetch(base + '/api/download/xf-mostrador-latest', {
        headers: { 'X-API-Key': process.env.API_KEY },
      });
      if (!r.ok) return;
      const { tag_name } = await r.json();
      if (!tag_name) return;
      store.set('config', { ...store.get('config', {}), xfMostradorUltimaComprobacion: new Date().toISOString() });
      if (cfg.xfMostradorVersionInstalada && cfg.xfMostradorVersionInstalada === tag_name) return; // misma versión
      try { require('../src/logger').info(`[xf-mostrador] nueva versión disponible: ${tag_name} (instalada: ${cfg.xfMostradorVersionInstalada || '—'}) · descargando al share`); } catch {}
      // Dispara el mismo flujo que el botón "Instalar" — baja .exe al share y actualiza
      // config.json + instalar.cmd. Los puestos se auto-actualizarán con el updater nativo.
      const { spawn } = require('child_process');
      // Reusamos el handler IPC de desplegar (más simple que duplicar la lógica)
      const ev = { sender: { send: () => {} } };
      // Nota: no tenemos acceso directo al handler fuera del IPC. Mejor replicar el core:
      const r1 = await fetch(base + '/api/download/xf-mostrador-installer', { headers: { 'X-API-Key': process.env.API_KEY } });
      if (!r1.ok) return;
      const { url, tag_name: tag } = await r1.json();
      const r2 = await fetch(url);
      if (!r2.ok) return;
      const buf = Buffer.from(await r2.arrayBuffer());
      const fs = require('fs');
      const carpeta = path.join('C:\\', 'XF Mostrador');
      fs.mkdirSync(carpeta, { recursive: true });
      fs.writeFileSync(path.join(carpeta, 'XF-Mostrador-setup.exe'), buf);
      const xf = require('../src/xf-mostrador');
      fs.writeFileSync(path.join(carpeta, 'config.json'), JSON.stringify(xf.generarConfigPuesto(store), null, 2), 'utf8');
      store.set('config', { ...store.get('config', {}), xfMostradorVersionInstalada: tag });
      try { require('../src/logger').info(`[xf-mostrador] auto-actualizado al share: ${tag}`); } catch {}
    } catch (e) {
      try { require('../src/logger').warn('[xf-mostrador] auto-check falló: ' + e.message); } catch {}
    }
  };
  // Primera comprobación 2 min después de arrancar (deja tiempo al sync-agent a estabilizarse)
  setTimeout(check, 2 * 60 * 1000);
  // Luego cada 6h
  xfMostradorCheckTimer = setInterval(check, 6 * 60 * 60 * 1000);
  if (xfMostradorCheckTimer.unref) xfMostradorCheckTimer.unref();
}

// ── IPC handlers ─────────────────────────────────────────────────────────────
ipcMain.handle('load-config', () => store.get('config', {}));

ipcMain.handle('save-config', (_, cfg) => {
  store.set('config', cfg);
  startServicesIfConfigured(cfg);
  app.setLoginItemSettings({ openAtLogin: cfg.autostart === true });
});

ipcMain.handle('test-api-key', async (_, apiKey) => {
  const prev = process.env.API_KEY;
  process.env.API_KEY = apiKey;
  process.env.API_BASE_URL = API_BASE;
  try {
    const api = require('../src/api-client');
    const s   = await api.status();
    const nombre = s.tenant?.nombre || s.nombre || 'Farmacia';
    tenantName = nombre;
    return { ok: true, nombre };
  } catch (err) {
    process.env.API_KEY = prev;
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('test-db', async (_, dbCfg) => {
  const farmatic = require('../src/farmatic-client');
  const prevEnv  = {
    DB_SERVER: process.env.DB_SERVER, DB_NAME:         process.env.DB_NAME,
    DB_USER:   process.env.DB_USER,   DB_PASSWORD:     process.env.DB_PASSWORD,
    DB_PORT:   process.env.DB_PORT,   DB_INSTANCE:     process.env.DB_INSTANCE,
    DB_CONSEJO: process.env.DB_CONSEJO, DB_WINDOWS_AUTH: process.env.DB_WINDOWS_AUTH,
  };
  process.env.DB_SERVER       = dbCfg.server   || 'localhost';
  process.env.DB_NAME         = dbCfg.name     || 'Farmatic';
  process.env.DB_CONSEJO      = dbCfg.consejo  || 'Consejo';
  process.env.DB_USER         = dbCfg.user     || 'sa';
  process.env.DB_PASSWORD     = dbCfg.password || '';
  process.env.DB_PORT         = String(dbCfg.port || 1433);
  process.env.DB_INSTANCE     = dbCfg.instance || '';
  process.env.DB_WINDOWS_AUTH = String(dbCfg.windowsAuth === true);
  try {
    await farmatic.closePool();
    const tablas = await farmatic.verificarTablas();
    await farmatic.closePool();
    return { ok: true, tablas };
  } catch (err) {
    Object.assign(process.env, prevEnv);
    await farmatic.closePool();
    return { ok: false, error: err.message, diagnostico: farmatic.diagnosticarErrorConexion(err) };
  }
});

ipcMain.handle('run-sync-now', async () => {
  await runSyncOnce();
  return { ok: true };
});

ipcMain.handle('start-sync', () => {
  startAutoSync();
  return { ok: true };
});

ipcMain.handle('stop-sync', () => {
  stopAutoSync();
  return { ok: true };
});

ipcMain.handle('cancel-sync', () => {
  if (!isSyncing) return { ok: false, error: 'No hay ningún sync en curso' };
  const api = require('../src/api-client');
  api.requestAbort();
  return { ok: true };
});

ipcMain.handle('get-status', () => ({
  isSyncing,
  lastSyncAt,
  tenantName,
  syncEnabled,
  lastSyncResults,
  version: app.getVersion(),
}));

// ── Wizard IPC ────────────────────────────────────────────────────────────────
ipcMain.handle('wizard-get-vendors', async () => {
  try {
    const farmatic = require('../src/farmatic-client');
    return { ok: true, data: await farmatic.fetchVendedoresWizard() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('wizard-get-labs', async () => {
  try {
    const farmatic = require('../src/farmatic-client');
    return { ok: true, data: await farmatic.fetchLabsWizard() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('wizard-run-diagnostic', async (_, key) => {
  try {
    const farmatic = require('../src/farmatic-client');
    const result = await farmatic.runDiagnostic(key);
    return { ok: true, ...result };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('wizard-verify-rgpd', async (_, opcion) => {
  try {
    const farmatic = require('../src/farmatic-client');
    const count = await farmatic.fetchRGPDCount(opcion);
    return { ok: true, count };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Campos de lista que el sync también autogestiona (ver runSyncOnce más arriba: tras crear
// listas, las persiste en cfg.wizard sin que el titular pase por este wizard). Bug real
// confirmado 09/10/2026 en jose: un "Guardar configuración" del Asistente con el paso de
// Listas sin cargar bien (desplegables vacíos, p. ej. por un fallo pasajero leyendo Farmatic)
// mandaba wizardCfg con estos 8 campos a null — como esto sobreescribía cfg.wizard ENTERO,
// borraba los IDs de listas ya creadas y funcionando. El siguiente ciclo completo, al no
// encontrar ningún id configurado, las volvió a crear de cero — DUPLICADAS (138-144 → 161-167).
// Ahora un valor null/vacío en estos campos concretos NUNCA borra lo que ya había: solo un
// valor real (el titular eligiendo otra lista del desplegable) lo sustituye. El resto de
// campos del wizard (vendedores, laboratorios, RGPD...) sigue siendo reemplazo completo, como
// siempre — ahí sí tiene sentido que "vacío" signifique "lo he quitado a propósito".
const CAMPOS_LISTA_AUTOGESTIONADOS = [
  'listIncentivadosStar', 'listIncentivados', 'listMaxRotA', 'listMaxRotB',
  'listResto', 'listParados', 'listConsolidado',
  'listColorVerde', 'listColorAmarillo', 'listColorGris', 'listColorNegro',
  'listNegra', 'listPubFavoritos', 'listPubVerde', 'listPubAmarillo', 'listPubGris',
];
ipcMain.handle('wizard-save', async (_, wizardCfg) => {
  const cfg = store.get('config', {});
  const anterior = cfg.wizard || {};
  for (const campo of CAMPOS_LISTA_AUTOGESTIONADOS) {
    if (!wizardCfg[campo] && anterior[campo]) wizardCfg[campo] = anterior[campo];
  }
  cfg.wizard = wizardCfg;
  store.set('config', cfg);
  applyConfig(cfg);
  return { ok: true };
});

// ── XF Mostrador IPC (06/12/2026) ────────────────────────────────────────────
// Integración ligera: el sync-agent sirve de "launcher" para XF Mostrador.
// - info: devuelve estado de setup + última versión disponible + config.json generado
// - preparar: ejecuta los scripts SQL (crea user, sesión XE, BD propia)
// - descargar: baja el .exe del backend y lo deja en el Desktop del usuario
ipcMain.handle('mostrador-info', async () => {
  const resultado = { ok: true };
  try {
    const xf = require('../src/xf-mostrador');
    const cfg = store.get('config', {});
    resultado.setupHecho = cfg.xfMostradorSetupDone === true;
    resultado.setupAt = cfg.xfMostradorSetupAt || null;
    resultado.versionInstalada = cfg.xfMostradorVersionInstalada || null;
    if (resultado.setupHecho) {
      try { resultado.configPuesto = xf.generarConfigPuesto(store); } catch {}
    }
  } catch (e) {
    resultado.setupHecho = false;
  }
  // Última versión publicada: consulta al backend
  try {
    if (process.env.API_KEY && process.env.API_BASE_URL) {
      const base = process.env.API_BASE_URL.replace(/\/$/, '');
      const r = await fetch(base + '/api/download/xf-mostrador-latest', {
        headers: { 'X-API-Key': process.env.API_KEY },
      });
      if (r.ok) {
        const data = await r.json();
        resultado.ultimaVersion = data.tag_name || null;
      }
    }
  } catch {}
  resultado.hayActualizacion = !!(resultado.ultimaVersion && resultado.versionInstalada && resultado.ultimaVersion !== resultado.versionInstalada);
  return resultado;
});

ipcMain.handle('mostrador-preparar', async () => {
  try {
    if (!process.env.API_KEY || !process.env.DB_SERVER) {
      return { ok: false, error: 'Completa la configuración del sync-agent primero (API Key y Farmatic)' };
    }
    const xf = require('../src/xf-mostrador');
    const r = await xf.setup(store);
    return { ok: true, ...r };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

ipcMain.handle('mostrador-descargar', async () => {
  try {
    if (!process.env.API_KEY || !process.env.API_BASE_URL) {
      return { ok: false, error: 'Falta API Key' };
    }
    const base = process.env.API_BASE_URL.replace(/\/$/, '');
    // Paso 1: pedir URL firmada al backend
    const r1 = await fetch(base + '/api/download/xf-mostrador-installer', {
      headers: { 'X-API-Key': process.env.API_KEY },
    });
    if (!r1.ok) return { ok: false, error: `Backend: ${r1.status}` };
    const { url } = await r1.json();
    if (!url) return { ok: false, error: 'Backend no devolvió URL' };
    // Paso 2: descargar binario desde S3 a Desktop
    const r2 = await fetch(url);
    if (!r2.ok) return { ok: false, error: `Descarga: ${r2.status}` };
    const buf = Buffer.from(await r2.arrayBuffer());
    const destino = path.join(app.getPath('desktop'), 'XF-Mostrador-setup.exe');
    require('fs').writeFileSync(destino, buf);
    shell.showItemInFolder(destino);
    return { ok: true, ruta: destino, bytes: buf.length };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// Despliega el .exe y el config.json a C:\XF Mostrador para que los puestos auto-actualicen
// desde ahí vía SMB (\\<HOSTNAME>\XF Mostrador). El titular comparte esa carpeta manualmente
// una vez (crear SMB share requiere elevación que Electron no tiene por defecto).
ipcMain.handle('mostrador-desplegar', async () => {
  try {
    if (!process.env.API_KEY || !process.env.API_BASE_URL) return { ok: false, error: 'Falta API Key' };
    const xf = require('../src/xf-mostrador');
    const cfg = store.get('config', {});
    if (!cfg.xfMostradorSetupDone) return { ok: false, error: 'Prepara el servidor primero (paso 1)' };
    const base = process.env.API_BASE_URL.replace(/\/$/, '');
    // 1. Baja el .exe
    const r1 = await fetch(base + '/api/download/xf-mostrador-installer', {
      headers: { 'X-API-Key': process.env.API_KEY },
    });
    if (!r1.ok) return { ok: false, error: `Backend: ${r1.status}` };
    const { url, tag_name } = await r1.json();
    if (!url) return { ok: false, error: 'Backend no devolvió URL' };
    const r2 = await fetch(url);
    if (!r2.ok) return { ok: false, error: `Descarga: ${r2.status}` };
    const buf = Buffer.from(await r2.arrayBuffer());
    // 2. Crea la carpeta y escribe .exe + config.json
    const carpeta = path.join('C:\\', 'XF Mostrador');
    require('fs').mkdirSync(carpeta, { recursive: true });
    require('fs').writeFileSync(path.join(carpeta, 'XF-Mostrador-setup.exe'), buf);
    const configPuesto = xf.generarConfigPuesto(store);
    require('fs').writeFileSync(path.join(carpeta, 'config.json'), JSON.stringify(configPuesto, null, 2), 'utf8');
    // Script instalar.cmd: el titular hace doble-click en este archivo en cada puesto
    // (no en el .exe directo). El script copia PRIMERO el config.json a
    // %APPDATA%\XF Mostrador\ y DESPUÉS lanza el .exe. Así cuando XF Mostrador arranca por
    // primera vez encuentra el config ya puesto y NO crea el default con SERVIDOR-CARMEN
    // que trae hardcoded el repo de Jose (xf-mostrador/electron/config.js POR_DEFECTO).
    const instalarCmd = `@echo off
setlocal
set "SCRIPTDIR=%~dp0"
set "DEST=%APPDATA%\\XF Mostrador"

echo Preparando configuracion para esta farmacia...
if not exist "%DEST%" mkdir "%DEST%"
copy /Y "%SCRIPTDIR%config.json" "%DEST%\\config.json" >nul
if errorlevel 1 (
  echo ERROR: no se pudo copiar config.json
  pause
  exit /b 1
)

echo Lanzando instalador de XF Mostrador...
start "" "%SCRIPTDIR%XF-Mostrador-setup.exe"
echo Listo. El panel arrancara con la configuracion correcta.
endlocal
`;
    require('fs').writeFileSync(path.join(carpeta, 'instalar.cmd'), instalarCmd, 'utf8');

    // Archivo marcador visible al abrir la carpeta: deja claro de qué farmacia es este
    // despliegue (útil si Jose tiene varias farmacias con la misma estructura de carpeta).
    const tenantNombre = cfg.tenantName || '';
    if (tenantNombre) {
      const safe = tenantNombre.replace(/[\\/:"*?<>|]/g, '').trim();
      try {
        // Borrar marcadores anteriores por si cambia el tenant
        for (const f of require('fs').readdirSync(carpeta)) {
          if (f.startsWith('FARMACIA - ') && f.endsWith('.txt')) {
            require('fs').unlinkSync(path.join(carpeta, f));
          }
        }
        require('fs').writeFileSync(
          path.join(carpeta, `FARMACIA - ${safe}.txt`),
          `Instalador y config.json de XF Mostrador para la farmacia:\n${tenantNombre}\n\n` +
          `INSTRUCCIONES para instalar en un puesto:\n` +
          `  1. Copia esta carpeta completa (o accede via \\\\${process.env.COMPUTERNAME || 'SERVIDOR'}\\XF Mostrador)\n` +
          `  2. Haz DOBLE-CLICK en "instalar.cmd" (NO en el .exe directo)\n` +
          `  3. El script copia el config.json y lanza el instalador\n\n` +
          `Generado: ${new Date().toISOString()}\n`,
          'utf8'
        );
      } catch {}
    }
    // Persistir la versión descargada para el auto-check posterior
    if (tag_name) {
      const cfgNueva = { ...cfg, xfMostradorVersionInstalada: tag_name, xfMostradorUltimaComprobacion: new Date().toISOString() };
      store.set('config', cfgNueva);
    }
    shell.openPath(carpeta);
    return { ok: true, carpeta, hostname: process.env.COMPUTERNAME || require('os').hostname(), bytes: buf.length, tenantNombre, version: tag_name };
  } catch (e) {
    return { ok: false, error: e.message };
  }
});

// ── Auto-updater ──────────────────────────────────────────────────────────────
function setupAutoUpdater() {
  if (!app.isPackaged) return;

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('update-available', (info) => {
    try { require('../src/logger').info(`Nueva versión disponible: v${info.version}`); } catch {}
    send('update-available', { version: info.version });
  });

  autoUpdater.on('update-downloaded', (info) => {
    try { require('../src/logger').info(`Actualización v${info.version} descargada — se instalará sola en el próximo hueco libre`); } catch {}
    pendingUpdate = true;
    send('update-downloaded', { version: info.version });
    refreshTray();
    programarReinicioAutomatico();
  });

  autoUpdater.on('error', (err) => {
    try { require('../src/logger').warn('auto-updater:', err.message); } catch {}
  });

  setTimeout(() => autoUpdater.checkForUpdates().catch(() => {}), 8000);
  // 07/09/2026: la app se queda corriendo indefinidamente en la bandeja (cerrar la ventana
  // solo la oculta, ver mainWindow.on('close') más abajo) — sin esto, una versión publicada
  // DESPUÉS de que la farmacia ya tenga la app abierta nunca se detecta hasta el próximo
  // arranque real (reinicio de Windows), obligando a pedir la actualización manual cada vez.
  // Repetir el chequeo cada 3h la descubre sola sin más esfuerzo que un vistazo periódico a
  // GitHub Releases; sigue sin forzar el reinicio (autoInstallOnAppQuit ya lo deja pendiente
  // hasta que la farmacia cierre la app de verdad o pulse "Instalar" en la bandeja).
  setInterval(() => {
    if (pendingUpdate) return
    autoUpdater.checkForUpdates().catch(() => {})
  }, 3 * 60 * 60 * 1000);
}

// Reinicio automático de la actualización (08/10/2026, petición explícita: que no haga falta
// tocar la bandeja a mano) — en cuanto la descarga termina, se espera al próximo hueco en el que
// el agente no esté sincronizando (ni ciclo completo ni ligero) y se reinicia solo, en silencio
// (isSilent=true: no abre el asistente del instalador) y vuelve a abrirse sola después
// (isForceRunAfter=true). El botón "Instalar actualización" de la bandeja sigue ahí para quien
// quiera forzarlo antes de que le toque su turno.
let reinicioAutomaticoProgramado = false;
function programarReinicioAutomatico() {
  if (reinicioAutomaticoProgramado) return;
  reinicioAutomaticoProgramado = true;
  const intervalo = setInterval(() => {
    if (isSyncing || isLightRunning) return;
    clearInterval(intervalo);
    try { require('../src/logger').info('Hueco libre detectado — reiniciando en silencio para aplicar la actualización.'); } catch {}
    isQuitting = true;
    autoUpdater.quitAndInstall(true, true);
  }, 30 * 1000);
}

ipcMain.handle('install-update', () => {
  if (!pendingUpdate) return { ok: false };
  isQuitting = true;
  autoUpdater.quitAndInstall(false, true);
  return { ok: true };
});

// ── Window ────────────────────────────────────────────────────────────────────
function createWindow() {
  mainWindow = new BrowserWindow({
    width:     940,
    height:    680,
    minWidth:  700,
    minHeight: 520,
    webPreferences: {
      preload:          path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration:  false,
      sandbox:          false,
    },
    title:           'XestFarma Sync',
    backgroundColor: '#0f172a',
    show:            false,
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => mainWindow.show());

  mainWindow.on('close', (e) => { if (!isQuitting) { e.preventDefault(); mainWindow.hide(); } });
}

// ── Tray ──────────────────────────────────────────────────────────────────────
function buildTrayMenu() {
  return Menu.buildFromTemplate([
    {
      label: 'Abrir XestFarma Sync',
      click: () => { mainWindow?.show(); mainWindow?.focus(); },
    },
    { type: 'separator' },
    {
      label: syncEnabled ? '⏸ Detener sincronización' : '▶ Iniciar sincronización',
      click: () => syncEnabled ? stopAutoSync() : startAutoSync(),
    },
    {
      label:   '🔄 Sincronizar ahora',
      enabled: !isSyncing,
      click:   () => runSyncOnce(),
    },
    {
      label:   '✕ Cancelar sync en curso',
      visible: isSyncing,
      click:   () => require('../src/api-client').requestAbort(),
    },
    { type: 'separator' },
    {
      label: pendingUpdate ? '⟳ Instalar actualización y reiniciar' : 'Buscar actualizaciones',
      click: () => {
        // Mismo bug que "Salir" (ver comentario junto a `isQuitting` arriba) — este botón
        // llamaba a quitAndInstall() sin poner isQuitting a true primero, así que
        // mainWindow.on('close') podía interceptarlo igual que interceptaba "Salir". También
        // sin (false, true) no fuerza que la app se reabra sola tras instalar, a diferencia
        // del botón "Reiniciar y actualizar" del renderer (ipcMain 'install-update'), dejando
        // la app instalada pero cerrada hasta que alguien la abriera a mano — la otra mitad de
        // "a veces hay que cerrarla y volverla a abrir".
        if (pendingUpdate) { isQuitting = true; autoUpdater.quitAndInstall(false, true); return; }
        if (app.isPackaged) autoUpdater.checkForUpdates().catch(() => {});
      },
    },
    { type: 'separator' },
    { label: 'Salir', click: () => { app.quit(); } },
  ]);
}

function createTray() {
  let icon;
  try {
    icon = nativeImage.createFromPath(path.join(__dirname, 'tray-icon.png'));
    if (icon.isEmpty()) throw new Error('empty');
  } catch {
    try {
      const size = 16;
      const buf  = Buffer.alloc(size * size * 4);
      for (let i = 0; i < size * size; i++) {
        buf[i*4] = 129; buf[i*4+1] = 76; buf[i*4+2] = 15; buf[i*4+3] = 255;
      }
      icon = nativeImage.createFromBitmap(buf, { width: size, height: size });
    } catch {
      icon = nativeImage.createFromDataURL(
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='
      );
    }
  }
  tray = new Tray(icon);
  tray.setToolTip('XestFarma Sync');
  tray.setContextMenu(buildTrayMenu());
  tray.on('double-click', () => { mainWindow?.show(); mainWindow?.focus(); });
}

function refreshTray() { tray?.setContextMenu(buildTrayMenu()); }

// ── App lifecycle ─────────────────────────────────────────────────────────────
app.whenReady().then(() => {
  store = new Store({ name: 'nextfarma-sync', cwd: app.getPath('userData') });
  const cfg = store.get('config', {});

  startServicesIfConfigured(cfg);
  if (cfg.apiKey && cfg.autosync !== false) startAutoSync();

  createWindow();
  createTray();
  setupAutoUpdater();

  mainWindow.webContents.once('did-finish-load', () => {
    if (!cfg.apiKey) send('show-setup', {});
  });
});

// ── Quit ──────────────────────────────────────────────────────────────────────
app.on('before-quit', async () => {
  isQuitting = true;
  stopAutoSync();
  try { require('../src/remote-logger').stop(); } catch {}
  try {
    const farmatic = require('../src/farmatic-client');
    await farmatic.closePool();
  } catch {}
});

app.on('window-all-closed', (e) => e.preventDefault());
