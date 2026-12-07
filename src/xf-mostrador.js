'use strict';

// XF Mostrador — setup automático desde el sync-agent (06/12/2026).
// Descarga los scripts SQL del backend, los ejecuta contra la instancia SQL Server de
// Farmatic (reutilizando las credenciales de la config del sync-agent, que suele tener
// permisos de sa) y deja el servidor preparado para que los puestos puedan conectar su
// panel sin tocar SSMS manualmente.
//
// Los scripts crean:
//   1. Sesión Extended Events `xf_mostrador` que escucha las queries de Farmatic en todos
//      los puestos (fichero .xel en el log path de SQL Server).
//   2. Login SQL `xf_mostrador` (solo lectura sobre Farmatic) + VIEW SERVER STATE para
//      poder leer la sesión XE. La contraseña se genera aleatoria y se guarda cifrada
//      en la config local del agente.
//   3. Base propia `XF_Mostrador` con tabla `NotaCliente` para notas compartidas entre
//      puestos.
//
// Es idempotente: si la sesión XE ya existe no re-ejecuta nada (se puede forzar con
// opts.force).

const sql    = require('mssql');
const crypto = require('crypto');
const log    = require('./logger');

function buildMasterConfig() {
  // Misma config que farmatic-client pero apuntando a la base `master` (necesario para
  // CREATE LOGIN y CREATE DATABASE del script 01/02/03).
  const instance = process.env.DB_INSTANCE || '';
  const windowsAuth = process.env.DB_WINDOWS_AUTH === 'true';
  const cfg = {
    server: process.env.DB_SERVER || 'localhost',
    database: 'master',
    options: {
      encrypt: process.env.DB_ENCRYPT === 'true',
      trustServerCertificate: process.env.DB_TRUST_CERT !== 'false',
      instanceName: instance || undefined,
      trustedConnection: windowsAuth,
      multiSubnetFailover: true,
    },
    connectionTimeout: 30000,
    requestTimeout: 120000,
  };
  if (!instance) cfg.port = parseInt(process.env.DB_PORT, 10) || 1433;
  if (!windowsAuth) { cfg.user = process.env.DB_USER; cfg.password = process.env.DB_PASSWORD; }
  return cfg;
}

function generarPasswordSeguro() {
  // 24 bytes aleatorios → 32 chars base64. Password lo suficientemente largo y sin
  // caracteres problemáticos para SQL Server (sin comillas simples).
  return crypto.randomBytes(24).toString('base64').replace(/[+/=]/g, '').slice(0, 24);
}

async function descargarScript(nombre) {
  const api = require('./api-client');
  const base = (process.env.API_BASE_URL || '').replace(/\/$/, '');
  if (!base || !process.env.API_KEY) throw new Error('API_BASE_URL / API_KEY no configuradas');
  // request() devuelve JSON por defecto — los SQL son texto plano, uso fetch directo.
  const res = await fetch(base + '/api/download/xf-mostrador-sql/' + nombre, {
    headers: { 'X-API-Key': process.env.API_KEY, 'Accept': 'text/plain' },
  });
  if (!res.ok) throw new Error(`descargando ${nombre}: HTTP ${res.status}`);
  const texto = await res.text();
  if (!texto || !texto.trim()) throw new Error(`${nombre} vacío`);
  return texto;
}

async function ejecutarBatches(pool, scriptSql, descripcion) {
  // SQL Server separa batches con GO en línea propia. mssql no lo hace automáticamente.
  const batches = scriptSql
    .split(/^\s*GO\s*$/gim)
    .map(s => s.trim())
    .filter(s => s.length > 0 && !/^\s*--/.test(s.split('\n')[0]));
  for (let i = 0; i < batches.length; i++) {
    try {
      await pool.request().batch(batches[i]);
    } catch (err) {
      log.error(`[xf-mostrador] batch ${i + 1}/${batches.length} de ${descripcion} falló: ${err.message}`);
      throw err;
    }
  }
}

async function sesionExiste(pool, nombreSesion) {
  const r = await pool.request()
    .input('n', sql.NVarChar, nombreSesion)
    .query(`SELECT 1 FROM sys.server_event_sessions WHERE name = @n`);
  return r.recordset.length > 0;
}

async function setup(store, opts = {}) {
  const log_ = log;
  if (!process.env.DB_SERVER) throw new Error('DB_SERVER no configurado — completa la config del sync-agent primero');
  const cfgLocal = store.get('config', {});
  const yaHecho = cfgLocal.xfMostradorSetupDone === true;
  if (yaHecho && !opts.force) {
    return { ok: true, saltado: true, motivo: 'Ya instalado anteriormente' };
  }

  log_.info('[xf-mostrador] descargando scripts SQL del backend…');
  const [sql01, sql02raw, sql03] = await Promise.all([
    descargarScript('01_sesion_xe.sql'),
    descargarScript('02_usuario_panel.sql'),
    descargarScript('03_notas_clientes.sql'),
  ]);

  // Password aleatorio para el login xf_mostrador. Se inyecta en el script 02 antes
  // de ejecutarlo y se persiste para que luego se pueda rellenar config.json en cada puesto.
  const password = (cfgLocal.xfMostradorPassword) || generarPasswordSeguro();
  const sql02 = sql02raw.replace(/CAMBIA_ESTA_CONTRASEÑA/g, password);

  const poolMaster = await new sql.ConnectionPool(buildMasterConfig()).connect();
  try {
    const existia = await sesionExiste(poolMaster, 'xf_mostrador');
    if (existia && !opts.force) {
      log_.info('[xf-mostrador] sesión XE xf_mostrador ya existe — se omite 01');
    } else {
      log_.info('[xf-mostrador] ejecutando 01_sesion_xe.sql…');
      await ejecutarBatches(poolMaster, sql01, '01_sesion_xe');
    }

    log_.info('[xf-mostrador] ejecutando 02_usuario_panel.sql (password aleatoria)…');
    await ejecutarBatches(poolMaster, sql02, '02_usuario_panel');

    log_.info('[xf-mostrador] ejecutando 03_notas_clientes.sql…');
    await ejecutarBatches(poolMaster, sql03, '03_notas_clientes');
  } finally {
    await poolMaster.close().catch(() => {});
  }

  // Persistir en el store para futuras consultas (generar config.json de cada puesto)
  const nueva = { ...cfgLocal, xfMostradorPassword: password, xfMostradorSetupDone: true, xfMostradorSetupAt: new Date().toISOString() };
  store.set('config', nueva);

  log_.info('[xf-mostrador] setup completado ✓');
  return { ok: true, password, setupAt: nueva.xfMostradorSetupAt };
}

// Devuelve el config.json listo para copiar a %APPDATA%\XF Mostrador\config.json en
// cada puesto. Rellena todos los campos que el sync-agent conoce; los que son por puesto
// (anchoPanel, lado) quedan con default y el titular puede editarlos.
function generarConfigPuesto(store, override = {}) {
  const cfg = store.get('config', {});
  if (!cfg.xfMostradorPassword) throw new Error('XF Mostrador aún no instalado — ejecuta setup primero');
  const servidor = process.env.DB_SERVER || cfg.db?.server || 'localhost';
  const instancia = process.env.DB_INSTANCE || cfg.db?.instance || '';
  const puerto = process.env.DB_PORT ? parseInt(process.env.DB_PORT, 10) : (cfg.db?.port || null);
  const baseFarmatic = process.env.DB_NAME || cfg.db?.name || 'Farmatic';
  return {
    // Nombre de la farmacia (informativo — XF Mostrador lo ignora hoy, útil para que el
    // titular reconozca de qué farmacia es el config si tiene varios).
    tenantNombre: cfg.tenantName || '',
    servidor,
    instancia,
    puerto: puerto === 1433 ? null : puerto, // el default de XF Mostrador es 1433
    usuario: 'xf_mostrador',
    password: cfg.xfMostradorPassword,
    baseFarmatic,
    sesionXE: 'xf_mostrador',
    puesto: '', // vacío = autodetecta hostname
    anchoPanel: 300,
    lado: 'derecha',
    campoNombreCliente: '',
    listas: {
      verde: 'XF VERDE',
      amarillo: 'XF AMARILLO',
      gris: 'XF GRIS',
      negro: 'XF NEGRO',
      rojo: 'XF ROJO',
    },
    clientesGenericos: ['2664'],
    prefijoVentasCruzadas: '',
    marcaPedidoXF: 'XESTFARMA',
    whatsapp: 'escritorio',
    // El sync-agent conoce su propio hostname — carpeta de auto-update convencional
    carpetaActualizacion: `\\\\${process.env.COMPUTERNAME || 'SERVIDOR'}\\XF Mostrador`,
    ...override,
  };
}

module.exports = { setup, generarConfigPuesto };
