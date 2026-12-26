/**
 * xf_sync.js — Fase 1 y 2 de la nueva agenda de sync (22/12/2026):
 *   · Pacientes del protocolo (PACIENTE + FPACIENTE + ClienteRGPD, Farmatic)
 *   · Avisos (XF_Mostrador.AvisoPaciente, incremental por Id)
 *   · Bajas  (XF_Mostrador.BajaPaciente, entera en cada sync)
 *   · Desabastecimientos (XF_Mostrador.Desabastecimiento, incremental por Id)
 *
 * Diseño:
 *   - El pool a XF_Mostrador se abre desde la MISMA config de Farmatic cambiando
 *     database. Si la BD no existe (farmacia sin XF Mostrador), cada fetch cae
 *     en error y se devuelve una lista vacía — no rompe el ciclo.
 *   - El estado de los lotes incrementales (último Id subido) vive en
 *     xf_sync_state.json en USERDATA_PATH.
 */

const sql = require('mssql');
const fs  = require('fs');
const path = require('path');
const log = require('./logger');

// ── Pool XF_Mostrador (lazy) ─────────────────────────────────────────────────
let xfPool = null;

function buildXFConfig() {
  const instance    = process.env.DB_INSTANCE || '';
  const windowsAuth = process.env.DB_WINDOWS_AUTH === 'true';
  const cfg = {
    server:   process.env.DB_SERVER || 'localhost',
    database: 'XF_Mostrador',
    options: {
      encrypt:                process.env.DB_ENCRYPT    === 'true',
      trustServerCertificate: process.env.DB_TRUST_CERT !== 'false',
      instanceName:           instance || undefined,
      trustedConnection:      windowsAuth,
      multiSubnetFailover:    true,
    },
    connectionTimeout: 15000,
    requestTimeout:    60000,
  };
  if (!instance) cfg.port = parseInt(process.env.DB_PORT, 10) || 1433;
  if (!windowsAuth) { cfg.user = process.env.DB_USER; cfg.password = process.env.DB_PASSWORD; }
  return cfg;
}

async function getXFPool() {
  if (xfPool) {
    try { await xfPool.request().query('SELECT 1'); return xfPool; }
    catch { xfPool = null; }
  }
  try {
    xfPool = await new sql.ConnectionPool(buildXFConfig()).connect();
    return xfPool;
  } catch (err) {
    // Base no instalada / permisos: ningun apartado XF se puede ejecutar — devolvemos null
    log.debug?.(`[xf_sync] XF_Mostrador no accesible: ${err.message}`);
    return null;
  }
}

// ── Estado persistente para incrementales ───────────────────────────────────
function statePath() {
  return path.join(process.env.USERDATA_PATH || __dirname, 'xf_sync_state.json');
}
function loadState() {
  try { return JSON.parse(fs.readFileSync(statePath(), 'utf8')); } catch { return {}; }
}
function saveState(st) {
  try { fs.writeFileSync(statePath(), JSON.stringify(st, null, 2)); }
  catch (e) { log.warn(`[xf_sync] no pude guardar estado: ${e.message}`); }
}

// ── 3. Pacientes del protocolo (Farmatic) ───────────────────────────────────
// Lee de PACIENTE + ClienteRGPD + FPACIENTE.OBSERVACIONES. "pref" = primera linea
// de observaciones si empieza por "[XF]", recortada a 200 chars.
async function fetchPacientes(farmaticPool) {
  const r = await farmaticPool.request().query(`
    SELECT RTRIM(p.XClie_IdCliente) AS id_cliente,
           p.IdPaciente             AS id_paciente,
           CASE WHEN EXISTS (
             SELECT 1 FROM ClienteRGPD r
              WHERE r.XClie_IdCliente = p.XClie_IdCliente AND r.OpcRGPD = 31
           ) THEN 1 ELSE 0 END      AS lopd,
           LEFT(CAST(f.OBSERVACIONES AS varchar(400)), 400) AS observaciones
      FROM PACIENTE p
      LEFT JOIN FPACIENTE f ON f.IDPACIENTE = p.IdPaciente
  `);
  return r.recordset.map(row => {
    let pref = null;
    const obs = row.observaciones || '';
    const primera = obs.split(/\r?\n/)[0] || '';
    if (/^\[XF\]/i.test(primera)) pref = primera.slice(0, 200);
    return {
      id_cliente: row.id_cliente,
      id_paciente: row.id_paciente,
      lopd: row.lopd === 1,
      pref,
    };
  });
}

// ── 2.1 Avisos (XF_Mostrador.AvisoPaciente, incremental por Id) ─────────────
async function fetchAvisos(xfp, lastId) {
  const r = await xfp.request()
    .input('lastId', sql.BigInt, lastId || 0)
    .query(`
      SELECT Id, IdCliente, Lista, Ciclo, Ref, Resultado, Fecha, Puesto, Vendedor
        FROM AvisoPaciente
       WHERE Id > @lastId
       ORDER BY Id ASC
    `);
  return r.recordset.map(row => ({
    id: Number(row.Id),
    id_cliente: row.IdCliente ? String(row.IdCliente).trim() : null,
    lista: row.Lista,                   // A | P | E
    ciclo: row.Ciclo ? toIsoDate(row.Ciclo) : null,
    ref: row.Ref,
    resultado: row.Resultado,           // mensaje | contesta | no_contesta
    fecha: row.Fecha ? row.Fecha.toISOString() : null,
    puesto: row.Puesto,
    vendedor: row.Vendedor != null ? Number(row.Vendedor) : null,
  }));
}

// ── 2.2 Bajas (XF_Mostrador.BajaPaciente, entera) ───────────────────────────
async function fetchBajas(xfp) {
  const r = await xfp.request().query(`
    SELECT IdCliente, Motivo, Fecha, Puesto, Aplicada
      FROM BajaPaciente
  `);
  return r.recordset.map(row => ({
    id_cliente: row.IdCliente ? String(row.IdCliente).trim() : null,
    motivo: row.Motivo,
    fecha: row.Fecha ? row.Fecha.toISOString() : null,
    puesto: row.Puesto,
    aplicada: row.Aplicada === 1 || row.Aplicada === true,
  }));
}

// ── 2.3 Desabastecimientos (XF_Mostrador.Desabastecimiento, incremental) ────
async function fetchDesabastecimientos(xfp, lastId) {
  const r = await xfp.request()
    .input('lastId', sql.BigInt, lastId || 0)
    .query(`
      SELECT Id, Fecha, Tipo, IdGrupo, CnFaltaba, CnDado, Unidades, IdCliente, Puesto
        FROM Desabastecimiento
       WHERE Id > @lastId
       ORDER BY Id ASC
    `);
  return r.recordset.map(row => ({
    id: Number(row.Id),
    fecha: row.Fecha ? row.Fecha.toISOString() : null,
    tipo: row.Tipo,                           // favorito | ofrecer
    id_grupo: row.IdGrupo != null ? Number(row.IdGrupo) : null,
    cn_faltaba: row.CnFaltaba ? String(row.CnFaltaba).trim() : null,
    cn_dado:    row.CnDado    ? String(row.CnDado).trim()    : null,
    unidades: row.Unidades != null ? Number(row.Unidades) : null,
    id_cliente: row.IdCliente ? String(row.IdCliente).trim() : null,
    puesto: row.Puesto,
  }));
}

function toIsoDate(d) {
  if (!d) return null;
  if (typeof d === 'string') return d.slice(0, 10);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

// ── Orquestador: todo el bloque XF en orden ─────────────────────────────────
async function syncXFBloque(farmaticPool, apiClient, logger = log) {
  // 3. Pacientes (lista completa, Farmatic — siempre se intenta)
  try {
    const pacientes = await fetchPacientes(farmaticPool);
    // body va como objeto: api.request ya hace el JSON.stringify (hacerlo tambien aqui daba HTTP 400).
    await apiClient.request('/api/sync/xf/pacientes', {
      method: 'POST',
      body: { pacientes },
    });
    logger.info(`✓ XF pacientes: ${pacientes.length} subidos (altas/bajas detecta Railway)`);
  } catch (e) {
    logger.warn(`XF pacientes omitido: ${e.message}`);
  }

  const xfp = await getXFPool();
  if (!xfp) {
    logger.info('[xf_sync] XF_Mostrador no disponible — avisos/bajas/desabastecimientos saltados');
    return;
  }

  const st = loadState();

  // 2.1 Avisos incrementales
  try {
    const last = st.avisosLastId || 0;
    const avisos = await fetchAvisos(xfp, last);
    if (avisos.length > 0) {
      await apiClient.request('/api/sync/xf/avisos', {
        method: 'POST',
        body: { avisos },
      });
      st.avisosLastId = avisos[avisos.length - 1].id;
      saveState(st);
      logger.info(`✓ XF avisos: ${avisos.length} nuevos (hasta Id ${st.avisosLastId})`);
    } else {
      logger.info('XF avisos: sin novedades');
    }
  } catch (e) {
    logger.warn(`XF avisos omitido: ${e.message}`);
  }

  // 2.2 Bajas enteras
  try {
    const bajas = await fetchBajas(xfp);
    await apiClient.request('/api/sync/xf/bajas', {
      method: 'POST',
      body: { bajas },
    });
    logger.info(`✓ XF bajas: ${bajas.length} subidas`);
  } catch (e) {
    logger.warn(`XF bajas omitido: ${e.message}`);
  }

  // 2.3 Desabastecimientos incrementales
  try {
    const last = st.desabLastId || 0;
    const desab = await fetchDesabastecimientos(xfp, last);
    if (desab.length > 0) {
      await apiClient.request('/api/sync/xf/desabastecimientos', {
        method: 'POST',
        body: { desabastecimientos: desab },
      });
      st.desabLastId = desab[desab.length - 1].id;
      saveState(st);
      logger.info(`✓ XF desabastecimientos: ${desab.length} nuevos (hasta Id ${st.desabLastId})`);
    } else {
      logger.info('XF desabastecimientos: sin novedades');
    }
  } catch (e) {
    logger.warn(`XF desabastecimientos omitido: ${e.message}`);
  }
}

// ── Sal fija por farmacia para hashear el NUSS de Receta XXI ────────────────
// Se genera aleatoria la primera vez y se guarda en xf_sync_state. No sale
// de la farmacia; Railway solo recibe el hash, nunca el NUSS. Si se pierde el
// state (reinstalacion) se regenera y los hashes antiguos ya no casan: por
// eso idealmente se respalda con el resto del state del agente.
function getSalNuss() {
  const st = loadState();
  if (st.salNuss && typeof st.salNuss === 'string' && st.salNuss.length >= 32) return st.salNuss;
  const nueva = require('crypto').randomBytes(32).toString('hex');
  st.salNuss = nueva;
  saveState(st);
  log.info('[xf_sync] sal NUSS generada para esta farmacia (guardada en xf_sync_state.json)');
  return nueva;
}

module.exports = {
  syncXFBloque,
  getSalNuss,
  // Expuestos para tests / usos externos:
  getXFPool,
  fetchPacientes, fetchAvisos, fetchBajas, fetchDesabastecimientos,
};
