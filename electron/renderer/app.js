/* XestFarma Sync — renderer (UI minimalista, 05/12/2026) */

// ── State ────────────────────────────────────────────────────────────
const state = {
  config:         {},
  tenantName:     '',
  syncing:        false,
  lastSyncAt:     null,
  lastSyncStatus: null,
  nextFullAt:     null,
  apiVerified:    false,
  dbVerified:     false,
  wizardStep:     1,
  advSection:     null,
  advVendors:     { all: [], excluded: new Set() },
  advLabs:        { all: [] },
};

// ── Init ─────────────────────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', async () => {
  const status = await window.sync.getStatus();
  if (status?.version) document.getElementById('app-version').textContent = 'v' + status.version;
  if (status?.lastSyncAt) state.lastSyncAt = status.lastSyncAt;
  state.syncing = !!status?.isSyncing;

  const cfg = await window.sync.loadConfig();
  state.config = cfg || {};

  if (state.config.apiKey) {
    showScreen('main');
    state.tenantName = state.config.tenantName || 'Farmacia';
    renderTenantChip();
    refreshMainScreen();
  } else {
    showScreen('wizard');
  }

  window.sync.onSyncStatus(onSyncStatus);
  window.sync.onSyncEnabled(onSyncEnabled);
  window.sync.onSyncStep(onSyncStep);
  window.sync.onUpdateAvailable(onUpdateAvailable);
  window.sync.onUpdateDownloaded(onUpdateDownloaded);
  window.sync.onShowSetup(() => showScreen('wizard'));

  // refresco del contador "hace X min" cada 20s
  setInterval(refreshMainScreen, 20 * 1000);
});

// ── Screen switching ─────────────────────────────────────────────────
function showScreen(name) {
  for (const id of ['main', 'wizard', 'advanced']) {
    document.getElementById('screen-' + id).style.display = (id === name) ? '' : 'none';
  }
  if (name === 'wizard') {
    prefillWizard();
    state.wizardStep = 1;
    renderWizardStep();
  }
}

function renderTenantChip() {
  const chip = document.getElementById('tenant-chip');
  if (state.tenantName) {
    chip.style.display = '';
    document.getElementById('tenant-name').textContent = state.tenantName;
  } else {
    chip.style.display = 'none';
  }
}

// ── MAIN SCREEN ──────────────────────────────────────────────────────
function refreshMainScreen() {
  const dot    = document.getElementById('main-dot');
  const text   = document.getElementById('main-status-text');
  const sub    = document.getElementById('main-status-sub');
  const errBox = document.getElementById('main-error');
  const progr  = document.getElementById('main-sync-progress');
  const btnSync = document.getElementById('btn-sync-now');

  dot.className = 'status-dot-big';

  if (state.syncing) {
    dot.classList.add('running');
    text.textContent = 'Sincronizando…';
    sub.textContent = '';
    progr.style.display = '';
    btnSync.disabled = true;
    btnSync.textContent = 'Sincronizando…';
  } else {
    progr.style.display = 'none';
    btnSync.disabled = false;
    btnSync.textContent = 'Sincronizar ahora';
    if (state.lastSyncStatus === 'error') {
      dot.classList.add('error');
      text.textContent = 'Error en el último sync';
      sub.textContent = state.lastSyncError || '';
    } else if (state.lastSyncStatus === 'warn') {
      dot.classList.add('warn');
      text.textContent = 'Sincronización con avisos';
      sub.textContent = 'Revisa en el panel de admin.';
    } else {
      dot.classList.add('ok');
      text.textContent = 'Sincronización activa';
      sub.textContent = '';
    }
    errBox.style.display = state.lastSyncError ? '' : 'none';
    errBox.textContent   = state.lastSyncError || '';
  }

  document.getElementById('main-last-sync').textContent = formatRelative(state.lastSyncAt);
  document.getElementById('main-next-sync').textContent = formatNext(state.nextFullAt);
}

function onSyncStatus(data) {
  state.syncing = !!data?.running;
  if (!data.running && data.lastSyncAt) {
    state.lastSyncAt = data.lastSyncAt;
    state.lastSyncStatus = data.error ? 'error' : 'ok';
    state.lastSyncError  = data.error || null;
  }
  refreshMainScreen();
}

function onSyncEnabled(data) {
  if (data?.nextFullAt) {
    state.nextFullAt = data.nextFullAt;
    refreshMainScreen();
  }
}

function onSyncStep(step) {
  const label = document.getElementById('progress-label');
  if (label) label.textContent = step?.label || step?.key || '…';
}

async function syncNow() {
  await window.sync.runSyncNow();
}

// ── Wizard ───────────────────────────────────────────────────────────
function prefillWizard() {
  const cfg = state.config || {};
  setVal('cfg-apikey',      cfg.apiKey        || '');
  setVal('cfg-db-server',   cfg.db?.server    || 'localhost');
  setVal('cfg-db-instance', cfg.db?.instance  || '');
  setVal('cfg-db-port',     cfg.db?.port      || 1433);
  setVal('cfg-db-user',     cfg.db?.user      || 'sa');
  setVal('cfg-db-password', cfg.db?.password  || '');
  setVal('cfg-db-name',     cfg.db?.name      || 'Farmatic');
  setVal('cfg-db-consejo',  cfg.db?.consejo   || 'Consejo');
  setChk('cfg-autosync',    cfg.autosync      !== false);
  setChk('cfg-autostart',   cfg.autostart     !== false);
  setVal('cfg-interval',    Number.isInteger(cfg.syncNightlyHour) ? cfg.syncNightlyHour : 0);

  // Si ya hay apiKey guardada, considera ambos pasos verificados — reconfigurar no obliga a repetir.
  state.apiVerified = !!cfg.apiKey;
  state.dbVerified  = !!cfg.db?.server;
  if (cfg.apiKey) {
    document.getElementById('api-verify-result').className = 'verify-result result-ok';
    document.getElementById('api-verify-result').textContent = '✓ ' + (cfg.tenantName || 'Farmacia');
  }
  refreshNavButtons();
}

function wizardGo(step) {
  state.wizardStep = step;
  renderWizardStep();
}

function renderWizardStep() {
  for (let i = 1; i <= 3; i++) {
    document.getElementById('ws-' + i).classList.remove('active', 'done');
    document.getElementById('wp-' + i).classList.remove('active');
    if (i < state.wizardStep) document.getElementById('ws-' + i).classList.add('done');
    if (i === state.wizardStep) {
      document.getElementById('ws-' + i).classList.add('active');
      document.getElementById('wp-' + i).classList.add('active');
    }
  }
  refreshNavButtons();
}

function refreshNavButtons() {
  const b1 = document.getElementById('btn-next-1');
  const b2 = document.getElementById('btn-next-2');
  if (b1) b1.disabled = !state.apiVerified;
  if (b2) b2.disabled = !state.dbVerified;
}

async function verifyApiKey() {
  const key = document.getElementById('cfg-apikey').value.trim();
  if (!key) return showResult('api-verify-result', 'Introduce la API Key', 'error');
  showResult('api-verify-result', 'Verificando…', 'warn');
  const res = await window.sync.testApiKey(key);
  if (res.ok) {
    showResult('api-verify-result', '✓ Farmacia: ' + res.nombre, 'ok');
    state.apiVerified = true;
    state.tenantName = res.nombre;
    renderTenantChip();
  } else {
    showResult('api-verify-result', '✗ ' + res.error, 'error');
    state.apiVerified = false;
  }
  refreshNavButtons();
}

async function testDbConnection() {
  const dbCfg = currentDbCfg();
  showResult('db-test-result', 'Conectando…', 'warn');
  const res = await window.sync.testDb(dbCfg);
  if (res.ok) {
    const falta = res.tablas?.farmatic?.faltan?.length ? ' (faltan: ' + res.tablas.farmatic.faltan.join(', ') + ')' : '';
    showResult('db-test-result', '✓ Conectado · Farmatic' + falta, 'ok');
    state.dbVerified = true;
  } else {
    let texto = '✗ ' + res.error;
    if (res.diagnostico) {
      texto += '\n\n' + res.diagnostico.mensaje;
      for (const s of res.diagnostico.sugerencias) texto += '\n• ' + s;
    }
    showResult('db-test-result', texto, 'error');
    state.dbVerified = false;
  }
  refreshNavButtons();
}

async function wizardFinish() {
  const cfg = {
    ...state.config,
    apiKey:          document.getElementById('cfg-apikey').value.trim(),
    tenantName:      state.tenantName,
    db:              currentDbCfg(),
    syncNightlyHour: Math.min(23, Math.max(0, parseInt(document.getElementById('cfg-interval').value) || 0)),
    autostart:       document.getElementById('cfg-autostart').checked,
    autosync:        document.getElementById('cfg-autosync').checked,
  };
  await window.sync.saveConfig(cfg);
  state.config = cfg;
  // Inicia o reinicia sync con la nueva config
  await window.sync.stopSync();
  if (cfg.autosync) await window.sync.startSync();
  showScreen('main');
  refreshMainScreen();
}

function currentDbCfg() {
  return {
    server:   document.getElementById('cfg-db-server').value.trim() || 'localhost',
    instance: document.getElementById('cfg-db-instance').value.trim(),
    port:     parseInt(document.getElementById('cfg-db-port').value) || 1433,
    user:     document.getElementById('cfg-db-user').value.trim() || 'sa',
    password: document.getElementById('cfg-db-password').value,
    name:     document.getElementById('cfg-db-name').value.trim() || 'Farmatic',
    consejo:  document.getElementById('cfg-db-consejo').value.trim() || 'Consejo',
  };
}

function openWizard() { showScreen('wizard'); }

// ── ADVANCED ─────────────────────────────────────────────────────────
function openAdvanced() { showScreen('advanced'); closeAdvSection(); }
function closeAdvanced() { showScreen('main'); refreshMainScreen(); }

function openAdvSection(name) {
  state.advSection = name;
  for (const n of ['vendors', 'labs', 'rgpd', 'tables', 'mostrador']) {
    document.getElementById('adv-' + n).style.display = (n === name) ? '' : 'none';
  }
  document.querySelector('.adv-cards').style.display = 'none';
  if (name === 'vendors') loadAdvVendors();
  if (name === 'labs')    loadAdvLabs();
  if (name === 'rgpd')    loadAdvRGPD();
  if (name === 'tables')  loadAdvTables();
  if (name === 'mostrador') loadAdvMostrador();
}

function closeAdvSection() {
  state.advSection = null;
  for (const n of ['vendors', 'labs', 'rgpd', 'tables', 'mostrador']) {
    document.getElementById('adv-' + n).style.display = 'none';
  }
  document.querySelector('.adv-cards').style.display = '';
}

// Vendors
async function loadAdvVendors() {
  const list = document.getElementById('adv-vendors-list');
  const loading = document.getElementById('adv-vendors-loading');
  loading.style.display = ''; list.style.display = 'none';
  const res = await window.sync.wizardGetVendors();
  if (!res.ok) { loading.textContent = '✗ ' + res.error; return; }
  state.advVendors.all = res.data || [];
  state.advVendors.excluded = new Set(state.config.wizard?.excludedVendors || []);
  list.innerHTML = state.advVendors.all.map(v => `
    <label>
      <input type="checkbox" data-id="${v.id}" ${state.advVendors.excluded.has(String(v.id)) ? 'checked' : ''}>
      <span>${escapeHtml(v.nombre || '')} <span class="muted">· id ${v.id}${v.operaciones ? ' · ' + v.operaciones + ' ops' : ''}</span></span>
    </label>
  `).join('');
  loading.style.display = 'none'; list.style.display = '';
}
async function saveAdvVendors() {
  const excluded = [];
  document.querySelectorAll('#adv-vendors-list input[type=checkbox]').forEach(cb => {
    if (cb.checked) excluded.push(cb.dataset.id);
  });
  const wizard = { ...(state.config.wizard || {}), excludedVendors: excluded };
  await window.sync.wizardSave(wizard);
  state.config.wizard = wizard;
  closeAdvSection();
}

// Labs
async function loadAdvLabs() {
  const loading = document.getElementById('adv-labs-loading');
  const form    = document.getElementById('adv-labs-form');
  loading.style.display = ''; form.style.display = 'none';
  const res = await window.sync.wizardGetLabs();
  if (!res.ok) { loading.textContent = '✗ ' + res.error; return; }
  state.advLabs.all = res.data || [];
  const opts = ['<option value="">— sin asignar —</option>']
    .concat(state.advLabs.all.map(l => `<option value="${l.id}">${escapeHtml(l.nombre || '')} · ${l.id}</option>`))
    .join('');
  const w = state.config.wizard || {};
  for (const [lab, id] of [['cinfa', w.labCinfa], ['normon', w.labNormon], ['kern', w.labKern], ['teva', w.labTeva]]) {
    const el = document.getElementById('adv-lab-' + lab);
    el.innerHTML = opts;
    if (id) el.value = id;
  }
  setVal('adv-lab-secundarios', w.labSecundarios || '');
  setVal('adv-sc-umbral',        w.scUmbral || 2500);
  setVal('adv-sc-cn',            w.scCinfaNormon || 5);
  setVal('adv-sc-kt',            w.scKernTeva || 10);
  loading.style.display = 'none'; form.style.display = '';
}
async function saveAdvLabs() {
  const wizard = {
    ...(state.config.wizard || {}),
    labCinfa:        document.getElementById('adv-lab-cinfa').value,
    labNormon:       document.getElementById('adv-lab-normon').value,
    labKern:         document.getElementById('adv-lab-kern').value,
    labTeva:         document.getElementById('adv-lab-teva').value,
    labSecundarios:  document.getElementById('adv-lab-secundarios').value.trim(),
    scUmbral:        +document.getElementById('adv-sc-umbral').value || 2500,
    scCinfaNormon:   +document.getElementById('adv-sc-cn').value || 5,
    scKernTeva:      +document.getElementById('adv-sc-kt').value || 10,
  };
  await window.sync.wizardSave(wizard);
  state.config.wizard = wizard;
  closeAdvSection();
}

// RGPD
function loadAdvRGPD() {
  const w = state.config.wizard || {};
  setVal('adv-rgpd', w.opcRGPD || 31);
  const el = document.getElementById('adv-rgpd-result');
  if (el) el.textContent = '';
}
async function verifyAdvRGPD() {
  const opcion = parseInt(document.getElementById('adv-rgpd').value) || 31;
  const el = document.getElementById('adv-rgpd-result');
  el.textContent = 'Comprobando…';
  const res = await window.sync.wizardVerifyRGPD(opcion);
  if (res.ok) el.textContent = '✓ ' + res.count + ' pacientes con consentimiento';
  else        el.textContent = '✗ ' + res.error;
}
async function saveAdvRGPD() {
  const wizard = { ...(state.config.wizard || {}), opcRGPD: parseInt(document.getElementById('adv-rgpd').value) || 31 };
  await window.sync.wizardSave(wizard);
  state.config.wizard = wizard;
  closeAdvSection();
}

// Tablas diagnóstico
function loadAdvTables() {
  const list = document.getElementById('adv-diag-list');
  const items = [
    { key: 'ventas_recientes',    label: 'Ventas (últimos 30 días)' },
    { key: 'encargos_activos',    label: 'Encargos activos' },
    { key: 'recepciones_recientes', label: 'Recepciones recientes' },
    { key: 'grupos_homogeneos',   label: 'Grupos homogéneos (Consejo)' },
  ];
  list.innerHTML = items.map(it => `
    <details class="adv-diag-item" data-key="${it.key}">
      <summary>${escapeHtml(it.label)}</summary>
      <div class="adv-diag-body" id="adv-diag-${it.key}">
        <button class="btn btn-sm btn-secondary" onclick="runAdvDiag('${it.key}')">Consultar</button>
      </div>
    </details>
  `).join('');
}
async function runAdvDiag(key) {
  const container = document.getElementById('adv-diag-' + key);
  container.innerHTML = 'Consultando…';
  const res = await window.sync.wizardRunDiagnostic(key);
  if (!res.ok) { container.innerHTML = '<span class="result-error">✗ ' + escapeHtml(res.error || '') + '</span>'; return; }
  const rows = res.rows || [];
  if (!rows.length) { container.innerHTML = '<span class="muted">0 resultados.</span>'; return; }
  const headers = Object.keys(rows[0]);
  container.innerHTML = `
    <table>
      <thead><tr>${headers.map(h => '<th>' + escapeHtml(h) + '</th>').join('')}</tr></thead>
      <tbody>
        ${rows.slice(0, 50).map(r => '<tr>' + headers.map(h => '<td>' + escapeHtml(String(r[h] ?? '')) + '</td>').join('') + '</tr>').join('')}
      </tbody>
    </table>
    <div class="muted" style="margin-top:6px">${rows.length} fila(s)${rows.length > 50 ? ' · mostrando 50' : ''}</div>
  `;
}

// ── Mostrador ────────────────────────────────────────────────────────
async function loadAdvMostrador() {
  // Chip con el nombre de la farmacia junto al título
  const tenantChip = document.getElementById('mostrador-tenant-name');
  if (tenantChip) tenantChip.textContent = state.tenantName ? `· ${state.tenantName}` : '';

  const versionEl = document.getElementById('mostrador-version');
  versionEl.textContent = 'Consultando última versión…';
  try {
    const info = await window.sync.mostradorInfo();
    const chunks = [];
    if (info.versionInstalada) chunks.push(`Instalada: ${info.versionInstalada}`);
    if (info.ultimaVersion) chunks.push(`Última publicada: ${info.ultimaVersion}`);
    if (info.setupHecho) chunks.push(`Servidor preparado: ${new Date(info.setupAt).toLocaleString('es-ES')}`);
    versionEl.textContent = chunks.join(' · ') || 'Sin información';
    if (info.configPuesto) {
      document.getElementById('mostrador-config-json').textContent = JSON.stringify(info.configPuesto, null, 2);
    }
    // Banner "actualización disponible" si la última publicada > la instalada
    const btn = document.getElementById('btn-mostrador-install');
    if (info.hayActualizacion && btn) {
      btn.textContent = `Actualizar a ${info.ultimaVersion} (instalada ${info.versionInstalada})`;
      btn.classList.add('btn-attention');
    } else if (info.setupHecho && btn) {
      btn.textContent = 'Reinstalar XF Mostrador';
    }
  } catch (e) {
    versionEl.textContent = '✗ ' + (e.message || e);
  }
}

// Instalación en 1 clic: preparar SQL → descargar .exe → copiar a C:\XF Mostrador\.
async function mostradorInstalarTodo() {
  const btn = document.getElementById('btn-mostrador-install');
  const progEl = document.getElementById('mostrador-progreso');
  const resEl = document.getElementById('mostrador-resultado');
  const resOkEl = document.getElementById('mostrador-resultado-ok');
  btn.disabled = true;
  btn.textContent = 'Instalando…';
  progEl.style.display = '';
  resEl.style.display = 'none';
  progEl.textContent = '';
  const linea = (t) => { progEl.textContent += (progEl.textContent ? '\n' : '') + t; };
  try {
    linea('1/3 · Preparando servidor SQL (sesión XE, usuario, BD XF_Mostrador)…');
    const r1 = await window.sync.mostradorPreparar();
    if (!r1.ok) throw new Error('setup: ' + (r1.error || 'error desconocido'));
    linea(r1.saltado ? '     ✓ ya estaba preparado' : '     ✓ hecho (password generada)');

    linea('2/3 · Desplegando a C:\\XF Mostrador\\ (descarga .exe + config.json)…');
    const r2 = await window.sync.mostradorDesplegar();
    if (!r2.ok) throw new Error('desplegar: ' + (r2.error || 'error desconocido'));
    linea(`     ✓ ${(r2.bytes/1024/1024).toFixed(1)} MB en ${r2.carpeta}`);

    linea('3/3 · Refrescando info…');
    await loadAdvMostrador();
    linea('     ✓ listo');

    // Resultado final
    const share = `\\\\${r2.hostname}\\XF Mostrador`;
    document.getElementById('mostrador-share-path').textContent = share;
    resOkEl.textContent = `✓ XF Mostrador instalado correctamente\n\nCarpeta: ${r2.carpeta}\nShare para los puestos: ${share}\nVersión: ${r1.saltado ? '(ya estaba preparado)' : 'nuevo setup'}`;
    resOkEl.style.display = '';
    resEl.style.display = '';
    btn.textContent = 'Reinstalar';
  } catch (e) {
    linea('\n✗ ERROR: ' + (e.message || e));
    btn.textContent = 'Reintentar';
  } finally {
    btn.disabled = false;
  }
}

function mostradorAbrirCarpeta() {
  // El desplegar ya abre el Explorer en la carpeta, pero el usuario puede quererlo reabrir.
  window.sync.mostradorDesplegar().catch(() => {});
}

async function mostradorPreparar() {
  const btn = document.getElementById('btn-mostrador-sql');
  const out = document.getElementById('mostrador-sql-result');
  btn.disabled = true;
  showResult('mostrador-sql-result', 'Ejecutando scripts SQL contra Farmatic…', 'warn');
  try {
    const r = await window.sync.mostradorPreparar();
    if (!r.ok) throw new Error(r.error || 'Error desconocido');
    if (r.saltado) showResult('mostrador-sql-result', 'Ya estaba preparado (' + r.motivo + ')', 'ok');
    else showResult('mostrador-sql-result', '✓ Servidor preparado — password generada y guardada', 'ok');
    // Refresca la vista para actualizar config.json
    await loadAdvMostrador();
  } catch (e) {
    showResult('mostrador-sql-result', '✗ ' + (e.message || e), 'error');
  } finally {
    btn.disabled = false;
  }
}

async function mostradorDescargar() {
  try {
    const r = await window.sync.mostradorDescargar();
    if (!r.ok) throw new Error(r.error || 'No se pudo descargar');
    alert('Descargado en:\n' + r.ruta);
  } catch (e) {
    alert('✗ ' + (e.message || e));
  }
}

async function mostradorDesplegar() {
  const btn = document.getElementById('btn-mostrador-share');
  btn.disabled = true;
  showResult('mostrador-share-result', 'Desplegando a C:\\XF Mostrador…', 'warn');
  try {
    const r = await window.sync.mostradorDesplegar();
    if (!r.ok) throw new Error(r.error || 'Error desconocido');
    showResult('mostrador-share-result',
      `✓ Desplegado en ${r.carpeta}\n` +
      `.exe (${(r.bytes/1024/1024).toFixed(1)} MB) + config.json\n\n` +
      `Ahora comparte esa carpeta como "XF Mostrador" para que los puestos la vean como \\\\${r.hostname}\\XF Mostrador`,
      'ok');
  } catch (e) {
    showResult('mostrador-share-result', '✗ ' + (e.message || e), 'error');
  } finally {
    btn.disabled = false;
  }
}

async function mostradorCopiarConfig() {
  const texto = document.getElementById('mostrador-config-json').textContent;
  try {
    await navigator.clipboard.writeText(texto);
    const btn = document.getElementById('btn-mostrador-copy');
    const orig = btn.textContent;
    btn.textContent = '✓ Copiado';
    setTimeout(() => { btn.textContent = orig; }, 1500);
  } catch (e) {
    alert('No se pudo copiar: ' + e.message);
  }
}

// ── Update banner ────────────────────────────────────────────────────
function onUpdateAvailable(info) {
  const b = document.getElementById('update-banner');
  b.style.display = '';
  document.getElementById('update-msg').textContent = 'Descargando actualización v' + info.version + '…';
}
function onUpdateDownloaded(info) {
  document.getElementById('update-msg').textContent = 'Actualización v' + info.version + ' lista.';
  document.getElementById('btn-update-install').style.display = '';
}
async function installUpdate() { await window.sync.installUpdate(); }

// ── Utils ────────────────────────────────────────────────────────────
function setVal(id, v)  { const el = document.getElementById(id); if (el) el.value = v; }
function setChk(id, v)  { const el = document.getElementById(id); if (el) el.checked = !!v; }

function showResult(id, msg, kind) {
  const el = document.getElementById(id);
  if (!el) return;
  el.className = 'verify-result result-' + (kind || 'ok');
  if (el.id === 'db-test-result') el.className = 'test-result result-' + (kind || 'ok');
  el.textContent = msg;
}

function formatRelative(iso) {
  if (!iso) return 'Sin sincronizar aún';
  const diff = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (diff < 60)     return 'hace ' + diff + ' s';
  if (diff < 3600)   return 'hace ' + Math.round(diff / 60) + ' min';
  if (diff < 86400)  return 'hace ' + Math.round(diff / 3600) + ' h';
  return new Date(iso).toLocaleString('es-ES');
}

function formatNext(iso) {
  if (!iso) return 'Pendiente';
  const d = new Date(iso);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const hora = d.toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  return sameDay ? ('hoy a las ' + hora) : ('mañana a las ' + hora);
}

function toggleInfo(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.style.display = (el.style.display === 'none' || !el.style.display) ? '' : 'none';
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
