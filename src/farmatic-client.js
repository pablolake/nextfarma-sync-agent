/**
 * farmatic-client.js — Cliente SQL Server para Farmatic + BD del Consejo.
 * Compatible con cualquier instalación de Farmatic (no hay IDs hardcodeados).
 */

const sql  = require('mssql');
const log  = require('./logger');
const path = require('path');
const fs   = require('fs');

let XLSX;
try { XLSX = require('xlsx'); } catch { XLSX = null; }

const IVA_MEDICAMENTOS = 0.04;
const RE               = 0.005;
const PVL_FACTOR       = 0.6406;

// SC constants: configurable via env (set by wizard)
const UMBRAL_SC       = () => parseFloat(process.env.SC_UMBRAL)       || 2500;
const SC_CINFA_NORMON = () => parseFloat(process.env.SC_CINFA_NORMON) || 0.05;
const SC_KERN_TEVA    = () => parseFloat(process.env.SC_KERN_TEVA)    || 0.10;

// Vendor IDs to exclude from sales analysis (99 = autoconsumo por defecto)
const excludedVendors = () =>
  (process.env.EXCLUDED_VENDORS || '99')
    .split(',').map(Number).filter(n => !isNaN(n) && n > 0);

function buildConfig() {
  const instance    = process.env.DB_INSTANCE     || '';
  const windowsAuth = process.env.DB_WINDOWS_AUTH === 'true';
  const cfg = {
    server:   process.env.DB_SERVER || 'localhost',
    database: process.env.DB_NAME   || 'Farmatic',
    options: {
      encrypt:                process.env.DB_ENCRYPT    === 'true',
      trustServerCertificate: process.env.DB_TRUST_CERT !== 'false',
      instanceName:           instance || undefined,
      trustedConnection:      windowsAuth,
      // Sin efecto si el servidor resuelve a una única IP (el caso normal) — pero si es un
      // Listener de Always On Availability Groups con varias IP registradas (una por subred),
      // hace que el driver las pruebe todas en paralelo en vez de en secuencia. Recomendado
      // por Microsoft para cualquier conexión contra un Listener de AG, siempre seguro de activar.
      multiSubnetFailover: true,
    },
    connectionTimeout: 30000,   // era 15 000 — muy ajustado para SQL Server Express en arranque en frío
    requestTimeout:    120000,
  };
  // Con named instance el driver resuelve el puerto via SQL Browser; no pasar port explícito
  if (!instance) cfg.port = parseInt(process.env.DB_PORT, 10) || 1433;
  // Windows Auth no usa usuario/contraseña
  if (!windowsAuth) { cfg.user = process.env.DB_USER; cfg.password = process.env.DB_PASSWORD; }
  return cfg;
}

let pool = null;
async function getPool() {
  if (pool) {
    try { await pool.request().query('SELECT 1') }
    catch { pool = null }
  }
  if (!pool) pool = await new sql.ConnectionPool(buildConfig()).connect();
  return pool;
}
async function closePool() {
  if (pool) { await pool.close(); pool = null; }
}

// ── Diagnóstico de errores de conexión ──────────────────────────────────────
// El mensaje crudo del driver `mssql` (p.ej. "Login failed for user 'sa'.") no le dice a
// un titular sin conocimientos de SQL qué hacer ni a soporte qué mirar primero por
// teléfono. Traduce los códigos/números más frecuentes vistos en soporte a una causa
// probable + pasos concretos; si el error no coincide con ninguno, no se inventa nada —
// se deja que se muestre el mensaje crudo tal cual.
function diagnosticarErrorConexion(err) {
  const codigo = err?.code;
  const sqlNum = err?.originalError?.info?.number;

  if (sqlNum === 19456) {
    return {
      mensaje: 'El servidor SQL Server usa Always On Availability Groups y ninguna de las IP configuradas en el Listener corresponde a la subred desde la que te conectas — la conexión se acepta un instante y se corta enseguida.',
      sugerencias: [
        'Ya se ha activado MultiSubnetFailover en la conexión (versión 1.0.36+), que ayuda cuando el Listener SÍ tiene una IP válida en tu subred pero el driver probaba las IP en orden equivocado — si el error persiste, es que ninguna IP del Listener está en tu subred.',
        'Esto requiere una acción del administrador de red/clúster del cliente, no de NextFarma: en el Administrador de Clústeres de Conmutación por Error → Roles → recurso de Nombre de Red del Listener → Propiedades → añadir una IP estática libre dentro del mismo rango que este PC.',
        'Alternativa más simple si no necesitan failover automático: apuntar el campo "Servidor" directamente al nombre de un nodo concreto del clúster en vez de al nombre del Listener.',
      ],
    };
  }
  if (codigo === 'ELOGIN' || sqlNum === 18456 || sqlNum === 18452) {
    return {
      mensaje: 'Usuario o contraseña de SQL Server incorrectos (o ese login no tiene acceso).',
      sugerencias: [
        'Revisa que usuario y contraseña sean exactamente los que usa Farmatic (mayúsculas/minúsculas incluidas).',
        "Comprueba si el login está deshabilitado: en SSMS con Windows Authentication ejecuta " +
          "SELECT name, is_disabled FROM sys.server_principals WHERE type IN ('S','U').",
        'Si SQL Server solo permite Windows Authentication (modo no mixto), cualquier usuario SQL (incluido sa) fallará siempre — hay que activar "SQL Server and Windows Authentication mode" en las propiedades del servidor y reiniciar el servicio SQL Server.',
      ],
    };
  }
  if (sqlNum === 4060 || sqlNum === 4064) {
    return {
      mensaje: 'El usuario se autenticó bien, pero no tiene acceso a esa base de datos (o el nombre está mal escrito).',
      sugerencias: ['Revisa el campo "Base de datos Farmatic" — el nombre debe coincidir exactamente con el de SQL Server.'],
    };
  }
  if (codigo === 'ETIMEOUT' || codigo === 'ESOCKET') {
    return {
      mensaje: 'No se pudo alcanzar el servidor SQL Server (tiempo agotado o conexión rechazada).',
      sugerencias: [
        'Revisa que servidor/instancia/puerto sean correctos y que el servicio SQL Server esté arrancado.',
        'Comprueba el firewall del servidor — el puerto de SQL Server (1433 por defecto, o UDP 1434 de SQL Browser si usas instancia con nombre) debe estar abierto para conexiones entrantes.',
      ],
    };
  }
  if (codigo === 'EINSTLOOKUP') {
    return {
      mensaje: 'No se pudo resolver el nombre de instancia de SQL Server (SQL Browser no responde).',
      sugerencias: ['Comprueba que el servicio "SQL Server Browser" esté arrancado en el servidor, o indica el puerto TCP fijo en vez de depender del nombre de instancia.'],
    };
  }
  if (codigo === 'ENOTFOUND') {
    return { mensaje: 'No se encuentra el servidor — revisa que el nombre/IP esté bien escrito.', sugerencias: [] };
  }
  return null;
}

const CONSEJO_DB    = () => process.env.DB_CONSEJO || 'Consejo';
const DESCUENTOS_DIR = () => process.env.DESCUENTOS_DIR || path.join(process.env.USERDATA_PATH || process.cwd(), 'descuentos');

// ── Barrido de esquema ───────────────────────────────────────────────────────
// Farmatic no es uniforme entre instalaciones (tablas/columnas que en unas
// existen y en otras no — el caso real que motivó esto: Vendedor.Baja y
// Cliente.Telefono2 ausentes en una instalación). En vez de descubrir estas
// diferencias una a una cuando algo falla en producción, se hace un barrido al
// principio de cada sync sobre las tablas que el agente usa, y se manda a
// NextFarma para poder diagnosticar instalaciones concretas sin depender de
// que la farmacia pegue logs.
// 'Lista'/'Listas' NO están aquí a propósito: no existen como nombre de tabla real en
// ninguna instalación de Farmatic vista hasta ahora (la tabla de cabeceras de listas se
// llama ListaArticu, ya incluida) — tenerlas en la lista solo generaba un falso "tabla
// esperada faltante" en todas las farmacias, sin ser un problema real.
const TABLAS_ESPERADAS = [
  'Articu', 'GeneArti', 'LineaVenta', 'Venta', 'Vendedor', 'Cliente', 'ClienteRGPD',
  'Recep', 'LineaRecep', 'ListaArticu', 'ItemListaArticu',
  '_4DB_CAT_CatalogoArt', '_4DB_CAT_Models',
];

let schemaCache = null;
function resetSchemaCache() { schemaCache = null; }

async function discoverSchema() {
  if (schemaCache) return schemaCache;
  const p   = await getPool();
  const cdb = CONSEJO_DB();
  const tablas = {};

  try {
    const tablasR = await p.request().query(
      `SELECT name FROM sys.tables WHERE name IN (${TABLAS_ESPERADAS.map(t => `'${t}'`).join(',')})`
    );
    const existentes = new Set(tablasR.recordset.map(r => r.name));
    if (existentes.size > 0) {
      const colsR = await p.request().query(`
        SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_NAME IN (${[...existentes].map(t => `'${t}'`).join(',')})
      `);
      for (const t of existentes) tablas[t] = [];
      for (const row of colsR.recordset) tablas[row.TABLE_NAME].push({ nombre: row.COLUMN_NAME, tipo: row.DATA_TYPE });
    }

    // BP_CONJARTI/BP_CONJUNTOS viven en la BD del Consejo, no en la de Farmatic.
    const consejoR = await p.request().query(
      `SELECT name FROM ${cdb}.sys.tables WHERE name IN ('BP_CONJARTI','BP_CONJUNTOS')`
    ).catch(() => ({ recordset: [] }));
    const existentesConsejo = new Set(consejoR.recordset.map(r => r.name));
    if (existentesConsejo.size > 0) {
      const colsConsejoR = await p.request().query(`
        SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE FROM ${cdb}.INFORMATION_SCHEMA.COLUMNS
        WHERE TABLE_NAME IN (${[...existentesConsejo].map(t => `'${t}'`).join(',')})
      `).catch(() => ({ recordset: [] }));
      for (const t of existentesConsejo) tablas[t] = [];
      for (const row of colsConsejoR.recordset) tablas[row.TABLE_NAME].push({ nombre: row.COLUMN_NAME, tipo: row.DATA_TYPE });
    }

    // Comparación insensible a mayúsculas/minúsculas (06/09/2026, auditoría posterior al bug
    // real de LINEARECEP): `tablas` guarda las claves con el casing REAL de la instalación
    // (aquí, 'LINEARECEP'), así que `tablas['LineaRecep']` (el nombre esperado, mixed-case)
    // siempre salía undefined aunque la tabla existiera con 37K+ filas — el panel de admin
    // reportaba "tabla esperada faltante" de forma engañosa. Esto es solo diagnóstico (las
    // funciones de sync real ya usan resolverAtributoTabla, insensible a esto) pero merece
    // arreglarse para no confundir al leer el panel.
    const clavesReales = new Set(Object.keys(tablas).map(k => k.toUpperCase()));
    const faltantes = TABLAS_ESPERADAS.filter(t => !clavesReales.has(t.toUpperCase()));

    // Barrido COMPLETO (todas las tablas reales, no solo las esperadas) — para que el
    // panel admin pueda ofrecer un selector de "tabla.columna" real de esta instalación
    // concreta al fijar un atributo a mano, en vez de que alguien tenga que adivinar y
    // escribir el nombre a ciegas. Sin datos, solo metadata (nombre/tipo de columna).
    let tablasCompleto = {};
    try {
      const todasR = await p.request().query(`SELECT name FROM sys.tables`);
      const nombresTodas = todasR.recordset.map(r => r.name);
      if (nombresTodas.length) {
        const colsTodasR = await p.request().query(`
          SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS
          WHERE TABLE_NAME IN (${nombresTodas.map(t => `'${t}'`).join(',')})
        `);
        for (const t of nombresTodas) tablasCompleto[t] = []
        for (const row of colsTodasR.recordset) tablasCompleto[row.TABLE_NAME].push({ nombre: row.COLUMN_NAME, tipo: row.DATA_TYPE })
      }
    } catch (err) {
      log.warn('Barrido completo de tablas falló:', err.message);
    }

    let tablasConsejoCompleto = {};
    try {
      const todasConsejoR = await p.request().query(`SELECT name FROM ${cdb}.sys.tables`);
      const nombresConsejo = todasConsejoR.recordset.map(r => r.name);
      if (nombresConsejo.length) {
        const colsConsejoTodasR = await p.request().query(`
          SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE FROM ${cdb}.INFORMATION_SCHEMA.COLUMNS
          WHERE TABLE_NAME IN (${nombresConsejo.map(t => `'${t}'`).join(',')})
        `);
        for (const t of nombresConsejo) tablasConsejoCompleto[t] = [];
        for (const row of colsConsejoTodasR.recordset) tablasConsejoCompleto[row.TABLE_NAME].push({ nombre: row.COLUMN_NAME, tipo: row.DATA_TYPE });
      }
    } catch (err) {
      log.warn('Barrido completo de tablas Consejo falló:', err.message);
    }

    schemaCache = { tablas, tablas_esperadas_faltantes: faltantes, tablas_completo: tablasCompleto, tablas_consejo_completo: tablasConsejoCompleto };
    if (faltantes.length > 0) {
      log.warn(`Esquema Farmatic: no se encontraron estas tablas esperadas: ${faltantes.join(', ')}`);
    }
  } catch (err) {
    log.warn('discoverSchema falló:', err.message);
    schemaCache = { tablas: {}, tablas_esperadas_faltantes: TABLAS_ESPERADAS, tablas_completo: {}, tablas_consejo_completo: {}, error: err.message };
  }
  return schemaCache;
}

// ── Calidad de datos por tabla ────────────────────────────────────────────────
// Cuenta filas totales y nulos por columna de las tablas ya descubiertas.
// Nunca sale una fila real, solo números — pensado para detectar en remoto
// instalaciones donde una columna clave viene vacía (el caso real que motivó
// esto: dto_pct NULL en el 96% del catálogo de una farmacia) sin depender de
// que alguien lo reporte. Es una consulta pesada (recorre cada tabla entera),
// así que se limita a una vez al día por instalación, no en cada ciclo.
function ultimaEjecucionPath() {
  const dir = process.env.USERDATA_PATH || __dirname;
  return path.join(dir, 'schema-calidad-last-run.json');
}

function yaCorrioHoy() {
  try {
    const raw = fs.readFileSync(ultimaEjecucionPath(), 'utf8');
    const { fecha } = JSON.parse(raw);
    return fecha === new Date().toISOString().slice(0, 10);
  } catch {
    return false;
  }
}

function marcarEjecutadoHoy() {
  try {
    fs.writeFileSync(ultimaEjecucionPath(), JSON.stringify({ fecha: new Date().toISOString().slice(0, 10) }));
  } catch { /* no crítico */ }
}

async function discoverDataQuality(schema) {
  if (yaCorrioHoy()) return null;
  const p = await getPool();
  const cdb = CONSEJO_DB();
  const calidad = {};

  for (const [tabla, columnas] of Object.entries(schema.tablas || {})) {
    if (!columnas.length) continue;
    const esConsejo = tabla === 'BP_CONJARTI' || tabla === 'BP_CONJUNTOS';
    const prefijo = esConsejo ? `${cdb}.dbo.` : '';
    const nullExprs = columnas.map(c => `SUM(CASE WHEN [${c.nombre}] IS NULL THEN 1 ELSE 0 END) AS [${c.nombre}]`).join(',\n        ');
    try {
      const r = await p.request().query(`
        SELECT COUNT(*) AS total_filas,
        ${nullExprs}
        FROM ${prefijo}[${tabla}]
      `);
      const row = r.recordset[0] || {};
      calidad[tabla] = {
        total_filas: row.total_filas || 0,
        columnas: columnas.map(c => ({ nombre: c.nombre, tipo: c.tipo, nulos: row[c.nombre] || 0 })),
      };
    } catch (err) {
      log.warn(`discoverDataQuality falló en ${tabla}:`, err.message);
    }
  }

  // 4DB (Cofares Conecta 4D): hoy fetch4DBDescuentos() solo lee MAX(catalogo) — el más
  // reciente. Si Farmatic conserva más de un catálogo histórico en esta instalación,
  // se podría reconstruir el histórico real de precio/dto de meses pasados en vez de
  // partir de cero en cns_precio_historico (backend). Esto es solo diagnóstico — no
  // cambia qué catálogo usa el sync para escribir precios.
  try {
    const tabla4db = await p.request().query(`SELECT name FROM sys.tables WHERE name = '_4DB_CAT_CatalogoArt'`);
    if (tabla4db.recordset.length) {
      const cats = await p.request().query(
        `SELECT catalogo, COUNT(*) AS n FROM _4DB_CAT_CatalogoArt GROUP BY catalogo ORDER BY catalogo DESC`
      );
      calidad.__catalogos_4db = cats.recordset.map(r => ({ catalogo: r.catalogo, filas: r.n }));
    }
  } catch (err) {
    log.warn('Diagnóstico catálogos 4DB falló:', err.message);
  }

  marcarEjecutadoHoy();
  return calidad;
}

function cargarDescuentosExcel() {
  const dtos = new Map();
  const dir  = DESCUENTOS_DIR();
  if (!XLSX) { log.warn('xlsx no instalado, descuentos Excel omitidos'); return dtos; }
  if (!fs.existsSync(dir)) { log.warn(`Carpeta descuentos no encontrada: ${dir}`); return dtos; }
  const LABS = { cinfa: 'CINFA', kern: 'KERN', teva: 'TEVA', normon: 'NORMON' };
  const archivos = fs.readdirSync(dir).filter(f => f.match(/\.(xlsx|xls)$/i));
  for (const archivo of archivos) {
    const lab = Object.keys(LABS).find(k => archivo.toLowerCase().includes(k));
    if (!lab) continue;
    try {
      const wb   = XLSX.readFile(path.join(dir, archivo));
      const ws   = wb.Sheets[wb.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(ws, { defval: null });
      let cargados = 0;
      for (const row of rows) {
        const cols = Object.fromEntries(Object.entries(row).map(([k, v]) => [k.toUpperCase().trim(), v]));
        const cn   = cols['CN'] != null ? String(cols['CN']).trim() : null;
        const dto  = cols['DESCUENTO'] ?? cols['DESCUENTO_2026'] ?? cols['DTO'];
        if (!cn || dto == null) continue;
        const dtoRaw = parseFloat(String(dto).replace(',', '.'));
        if (isNaN(dtoRaw) || dtoRaw <= 0) continue;
        // Cofares exports can be % (5) or decimal (0.05) — normalize to decimal
        const dtoNum = dtoRaw > 1 ? +(dtoRaw / 100).toFixed(4) : +dtoRaw.toFixed(4);
        dtos.set(cn, { dto: dtoNum, lab: LABS[lab] });
        cargados++;
      }
      log.info(`Descuentos ${LABS[lab]}: ${cargados} CNs de ${archivo}`);
    } catch (err) {
      log.error(`Error leyendo ${archivo}:`, err.message);
    }
  }
  return dtos;
}

async function fetchProductos() {
  const p    = await getPool();
  const dtos = cargarDescuentosExcel();

  const colsR = await p.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'Articu'`
  );
  const colsArticu = new Set(colsR.recordset.map(r => String(r.COLUMN_NAME)));

  // PVL NO se lee de ninguna columna de Farmatic — se probó (resolverAtributoColumna con
  // candidatos Pvl/PVL/PVLIVA/...) y fue justo lo que corrompió el margen de farmacia
  // jose: la IA (con una descripción entonces ambigua) resolvió "pvl" como la columna
  // Pvp, dejando pvl=pvp en el 85% de su catálogo. La fórmula PVP × PVL_FACTOR (0.6406)
  // ya está verificada contra el catálogo real de 4DB (diferencia <0.01€ en el 99% de
  // los casos, ver doc "6.1 Cálculo PVL y MU") — no es un fallback de emergencia, es EL
  // cálculo. 4DB (más abajo, cuando cubre ese CN) sigue pisando esto con su propio
  // pvl_4db, que es siempre más preciso que cualquier columna que pudiéramos adivinar.
  const colPuc = await resolverAtributoColumna({
    entidad: 'ARTICU', atributo: 'puc', candidatos: ['Puc', 'PUC', 'PrecioCompra', 'PrecioUltimaCompra'],
    columnasReales: colsArticu, descripcion: 'Columna de la tabla Articu con el precio de última compra a la farmacia (PUC/coste de compra).',
  });
  const colPmc = await resolverAtributoColumna({
    entidad: 'ARTICU', atributo: 'pmc', candidatos: ['Pmc', 'PMC', 'PrecioMedioCompra'],
    columnasReales: colsArticu, descripcion: 'Columna de la tabla Articu con el precio medio de compra (PMC).',
  });
  const colIva = await resolverAtributoColumna({
    entidad: 'ARTICU', atributo: 'iva', candidatos: ['IVA', 'Iva', 'TipoIva', 'TipoIVA', 'XGrup_IdGrupoIva'],
    columnasReales: colsArticu, descripcion: 'Columna de la tabla Articu con el tipo/grupo de IVA del artículo.',
  });
  const selPuc  = colPuc ? `a.${colPuc} AS puc,` : `NULL AS puc,`;
  const selPmc  = colPmc ? `a.${colPmc} AS pmc,` : `NULL AS pmc,`;
  const selIva  = colIva ? `CAST(a.${colIva} AS VARCHAR(16)) AS iva,` : `NULL AS iva,`;

  // Stock — Módulo Receta (documento de diseño v4.0, Fase 4): StockActual/StockMinimo/
  // StockMaximo son nombres de campo fijos de Farmatic (a diferencia de Puc/Pmc/Iva, que sí
  // varían de instalación en instalación) — comprobación de existencia simple, sin pasar por
  // el resolvedor de IA, igual que se confirmó en el documento de diseño.
  const tieneStock = { actual: colsArticu.has('StockActual'), min: colsArticu.has('StockMinimo'), max: colsArticu.has('StockMaximo') };
  const selStock = `${tieneStock.actual ? 'a.StockActual' : 'NULL'} AS stock_actual, ` +
    `${tieneStock.min ? 'a.StockMinimo' : 'NULL'} AS stock_minimo_farmatic, ` +
    `${tieneStock.max ? 'a.StockMaximo' : 'NULL'} AS stock_maximo_farmatic,`;
  if (!tieneStock.actual && !tieneStock.min && !tieneStock.max) {
    log.warn('StockActual/StockMinimo/StockMaximo no existen en Articu de esta instalación — stock del Módulo Receta no disponible');
  }

  log.info(`Columnas Articu: pvl=PVP×${PVL_FACTOR} (calculado) puc=${colPuc||'—'} iva=${colIva||'—'}`);

  const cdb = CONSEJO_DB();

  // Nombre real del laboratorio, en vez de depender solo del mapa fijo (LAB_MAP en el
  // backend) que nunca puede cubrir todos los códigos posibles. Dos fuentes, por este orden:
  //   1. LABOR (BD del Consejo) — catálogo nacional código→nombre. Confirmado con datos
  //      reales (farmacia jose, agosto 2026): Articu.Laboratorio usa códigos del catálogo
  //      del Consejo (p.ej. "P0709"), NO el proveedor/mayorista local de Farmatic — por eso
  //      va primero, es la fuente correcta para la inmensa mayoría de los códigos.
  //   2. Proveedor (Farmatic local) — respaldo por si esta instalación concreta no tiene
  //      acceso a la BD del Consejo o LABOR no cubre ese código. IdProveedor/Nombre NO son
  //      universales — caso real Jose-2: su Proveedor tiene IDPROVEEDOR (mayúsculas, coincide
  //      igual por case-insensitive) pero el nombre está en PER_NOMBRE/FIS_NOMBRE, no en
  //      "Nombre" — un nombre de columna fijo rompió TODA la subida de catálogo (la consulta
  //      entera fallaba con "Invalid column name"), no solo el nombre del laboratorio.
  let joinLabor = '';
  let selLabor  = 'NULL';
  try {
    await p.request().query(`SELECT TOP 1 1 FROM ${cdb}.dbo.LABOR`);
    joinLabor = `LEFT JOIN ${cdb}.dbo.LABOR lab ON LTRIM(RTRIM(a.Laboratorio)) = LTRIM(RTRIM(lab.CODIGO))`;
    selLabor  = `LTRIM(RTRIM(lab.NOMBRE))`;
  } catch (e) {
    log.warn(`LABOR (Consejo) no disponible para nombre de laboratorio: ${e.message}`);
  }

  const tablaProveedorR = await p.request().query(`SELECT name FROM sys.tables WHERE name = 'Proveedor'`)
    .catch(() => ({ recordset: [] }));
  let joinProveedor = '';
  let selProveedor  = 'NULL';
  if (tablaProveedorR.recordset.length) {
    const colsProvR = await p.request().query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'Proveedor'`
    ).catch(() => ({ recordset: [] }));
    const colsProv = new Set(colsProvR.recordset.map(r => String(r.COLUMN_NAME)));
    const colProvId = await resolverAtributoColumna({
      entidad: 'PROVEEDOR', atributo: 'id', candidatos: ['IdProveedor', 'IDPROVEEDOR'],
      columnasReales: colsProv, descripcion: 'Columna de Proveedor con el código de proveedor/laboratorio (el mismo que Articu.Laboratorio).',
    });
    const colProvNombre = await resolverAtributoColumna({
      entidad: 'PROVEEDOR', atributo: 'nombre', candidatos: ['Nombre', 'PER_NOMBRE', 'FIS_NOMBRE'],
      columnasReales: colsProv, descripcion: 'Columna de Proveedor con el nombre visible del laboratorio/proveedor.',
    });
    if (colProvId && colProvNombre) {
      joinProveedor = `LEFT JOIN Proveedor prov ON LTRIM(RTRIM(a.Laboratorio)) = LTRIM(RTRIM(prov.${colProvId}))`;
      // Respaldo en cascada (06/09/2026) — ver comentario homónimo en
      // fetchRecepcionesDescuentoReal: Proveedor puede tener varias columnas de nombre a la
      // vez (PER_NOMBRE/FIS_NOMBRE) y la memoria persistida solo fija una; aquí queda
      // enmascarado por selLabor (línea de arriba) cuando esa fuente sí tiene dato, pero no
      // conviene depender de eso.
      const otrosCandidatosNombre = ['Nombre', 'PER_NOMBRE', 'FIS_NOMBRE'].filter(c => c !== colProvNombre && colsProv.has(c));
      const piezas = [colProvNombre, ...otrosCandidatosNombre].map(c => `NULLIF(LTRIM(RTRIM(prov.${c})), '')`);
      selProveedor = piezas.length > 1 ? `COALESCE(${piezas.join(', ')})` : piezas[0];
    }
  }
  const labExpr  = selLabor    === 'NULL' ? 'CAST(NULL AS VARCHAR(200))' : `NULLIF(${selLabor}, '')`;
  const provExpr = selProveedor === 'NULL' ? 'CAST(NULL AS VARCHAR(200))' : `NULLIF(${selProveedor}, '')`;
  const selLaboratorioNombre = `COALESCE(${labExpr}, ${provExpr}) AS laboratorio_nombre,`;

  // Próxima caducidad por CN — investigado 29/08/2026 (análisis de competencia, ver
  // documento de Intelia): Articu no sirve para esto, un producto puede tener varios lotes
  // en stock a la vez, cada uno con su propia fecha. LoteCaducidad sí es por lote (IdArticu +
  // Lote + Stock + FCaducidad) — se agrega al mínimo FCaducidad entre los lotes que TODAVÍA
  // tienen stock (Stock > 0): un lote ya agotado no debe marcar la fecha del producto aunque
  // caducara antes, ya no queda nada de él que vender/priorizar.
  let joinCaducidad = '';
  let selCaducidad  = 'NULL';
  try {
    await p.request().query(`SELECT TOP 1 1 FROM LoteCaducidad`);
    joinCaducidad = `LEFT JOIN (
        SELECT LTRIM(RTRIM(IdArticu)) AS cn, MIN(FCaducidad) AS proxima_caducidad
          FROM LoteCaducidad WHERE Stock > 0 GROUP BY LTRIM(RTRIM(IdArticu))
      ) lc ON lc.cn = LTRIM(RTRIM(a.IdArticu))`;
    selCaducidad = 'lc.proxima_caducidad';
  } catch (e) {
    log.warn(`LoteCaducidad no disponible para próxima caducidad: ${e.message}`);
  }

  // Clasificación EFG — SOLO el flag oficial, sin reglas de respaldo (decidido 31/7/2026,
  // tras confirmar dos veces con datos reales que cualquier regla de respaldo por
  // laboratorio sobre-clasifica):
  //   1. Si ESE producto concreto tiene ESPEPARA.EFG = 'EFG' → GENÉRICO. Por CN, no por
  //      grupo — si CUALQUIER miembro del GH tuviera EFG y se marcara el GH entero,
  //      arrastraría marcas originales (AIRTAL, ZOVIRAX, FOSAVANCE — caso real confirmado
  //      en farmacia jose) a GENÉRICO solo por compartir grupo con sus genéricos reales.
  //   2. Cualquier otro caso (sin EFG='EFG' en ESPEPARA para ese CN, o sin fila en
  //      absoluto) → ÉTICO. Hubo una "Regla 2" que trataba como genérico un producto sin
  //      EFG propio si su laboratorio superaba 200 conjuntos distintos en el catálogo del
  //      Consejo (Kern, Normon, Cinfa, Teva, Stada...) — se quitó definitivamente: esos
  //      laboratorios grandes también venden marcas/éticos propios, y la regla los
  //      clasificaba como genérico igual, sin mirar el producto en sí.
  // Si ESPEPARA no existe en esta instalación se usa GeneArti.EFG como fallback (por
  // instalación, no por producto — no hay forma de saber esto por CN sin ESPEPARA).
  let espeparaDisponible = false;
  try {
    await p.request().query(`SELECT TOP 1 1 FROM ${cdb}.dbo.ESPEPARA`);
    espeparaDisponible = true;
  } catch (e) {
    log.warn(`ESPEPARA no disponible, usando GeneArti.EFG como fallback: ${e.message}`);
  }

  // EFG por producto: se une por el mismo CODIGO que ya usa el JOIN principal a
  // BP_CONJARTI (bpc.CODIGO = a.IdArticu), directo por CN.
  // FECHABAJA IS NULL en el ON (no en el WHERE): una ficha de ESPEPARA dada de baja no debe
  // usarse para clasificar, pero el producto de Farmatic sigue existiendo igual — así el
  // LEFT JOIN simplemente no matchea esa fila (deja NULL) en vez de excluir el producto
  // entero, que es justo lo que pasaría si el filtro fuera un WHERE.
  // BUG corregido 2026-08-01: estaba unido por bpc.CODIGO (BP_CONJARTI), que es NULL para
  // cualquier CN sin grupo homogéneo — significaba que un huérfano (justo el caso que
  // Receta Fase 3 necesita clasificar como DISPENSACION='R' para incluirlo) nunca podía
  // tener fila de ESPEPARA, aunque existiera. El documento de diseño (§1.1) confirma el
  // join correcto: contra a.IdArticu directo, igual que ya hace BP_CONJARTI más abajo.
  const joinEspepara = espeparaDisponible
    ? `LEFT JOIN ${cdb}.dbo.ESPEPARA espe ON LTRIM(RTRIM(espe.CODIGO)) = LTRIM(RTRIM(a.IdArticu)) AND espe.FECHABAJA IS NULL`
    : '';
  // DISPENSACION/TIPO/APORTACION — Módulo Receta (documento de diseño v4.0, Fase 1): mismo join que
  // ya trae EFG, solo se amplía el SELECT. Solo se traen y envían a Railway aquí; el filtro
  // DISPENSACION='R' y el resto de la lógica de relevancia viven en Railway (Fase 2), no aquí.
  const selEspepara = espeparaDisponible
    ? `espe.EFG AS efg_consejo, espe.DISPENSACION AS dispensacion_consejo, espe.TIPO AS tipo_consejo, espe.APORTACION AS aportacion_consejo,`
    : `NULL AS efg_consejo, NULL AS dispensacion_consejo, NULL AS tipo_consejo, NULL AS aportacion_consejo,`;

  const result = await p.request().query(`
    SELECT
      LTRIM(RTRIM(a.IdArticu))          AS cn,
      LTRIM(RTRIM(a.Descripcion))       AS nombre,
      LTRIM(RTRIM(a.Laboratorio))       AS laboratorio,
      a.Pvp                             AS pvp,
      ${selPuc}
      ${selPmc}
      ${selIva}
      ${selStock}
      a.Efp                             AS efp,
      a.Receta                          AS receta,
      a.ExcluidoSS                      AS excluido_ss,
      COALESCE((
        SELECT TOP 1 ga2.EFG
        FROM GeneArti ga2
        WHERE LTRIM(RTRIM(ga2.IdArticu)) = LTRIM(RTRIM(a.IdArticu))
        ORDER BY ga2.EFG DESC
      ), 0)                             AS efg,
      CAST(bpc.CODConjunto AS VARCHAR)  AS ch,
      bpj.NOMBRE                        AS gh,
      bpj.PVPMENOR                      AS pvp_menor,
      bpj.TIPO                          AS tipo_conjunto,
      ${selEspepara}
      ${selLaboratorioNombre}
      ${selCaducidad} AS proxima_caducidad,
      (
        SELECT COUNT(*)
        FROM ${cdb}.dbo.BP_CONJARTI bpc2
        WHERE bpc2.CODConjunto = bpc.CODConjunto AND bpc2.CODCCAA = 0
      ) AS n_en_gh
    FROM Articu a
    LEFT JOIN ${cdb}.dbo.BP_CONJARTI bpc
      ON LTRIM(RTRIM(a.IdArticu)) = LTRIM(RTRIM(bpc.CODIGO)) AND bpc.CODCCAA = 0
    LEFT JOIN ${cdb}.dbo.BP_CONJUNTOS bpj
      ON bpc.CODConjunto = bpj.CODCONJUNTO AND bpj.CODCCAA = 0
    ${joinEspepara}
    ${joinLabor}
    ${joinProveedor}
    ${joinCaducidad}
    WHERE a.Baja = 0
  `);

  const LABS_SECUNDARIOS = new Set(
    (process.env.LAB_SECUNDARIOS || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
  );
  const vistos = new Set();
  let descartados = { sinCN: 0, cnInvalido: 0, sinNombre: 0, pvpInvalido: 0, duplicado: 0, pvpSuperior: 0 };

  const productos = result.recordset.map(r => {
    const cn     = String(r.cn  || '').trim();
    const pvp    = r.pvp != null ? Number(r.pvp) : null;
    const nombre = r.nombre ? String(r.nombre).trim() : '';

    if (!cn)                     { descartados.sinCN++;       return null; }
    if (!/^\d{5,}$/.test(cn))    { descartados.cnInvalido++;  return null; }
    if (!nombre)                 { descartados.sinNombre++;   return null; }
    if (pvp == null || pvp <= 0) { descartados.pvpInvalido++; return null; }
    if (vistos.has(cn))          { descartados.duplicado++;   return null; }

    const pvpMenor = r.pvp_menor != null ? Number(r.pvp_menor) : null;
    if (pvpMenor != null && pvp > pvpMenor * 1.01) {
      descartados.pvpSuperior++;
      return null;
    }

    vistos.add(cn);

    // PVL siempre calculado (ver comentario junto a fetchProductos más arriba) — 4DB lo
    // pisa más abajo en sync.js (prod.pvl = d.pvl_4db || prod.pvl) cuando tiene el dato
    // real para ese CN, que es más preciso que esta fórmula.
    let pvl = pvp != null ? +(pvp * PVL_FACTOR).toFixed(4) : null;
    if (pvl != null && pvl <= 0) pvl = null;

    const dtoEntry = dtos.get(cn);
    const dto      = dtoEntry ? dtoEntry.dto : 0;

    let pc;
    if (r.puc != null && Number(r.puc) > 0)     pc = +Number(r.puc).toFixed(4);
    else if (r.pmc != null && Number(r.pmc) > 0) pc = +Number(r.pmc).toFixed(4);
    else if (pvl != null)                         pc = +(pvl * (1 - dto)).toFixed(4);
    else                                          pc = null;

    const tieneGH = r.ch != null;
    const nEnGH   = Number(r.n_en_gh || 0);
    let universo;
    if      (tieneGH && nEnGH === 1)               universo = 'ÚNICO';
    else if (tieneGH && nEnGH > 1)                 universo = 'HOMOGÉNEO';
    else if (r.efp)                                universo = 'PUBLICITARIO';
    else if (r.receta && r.excluido_ss)            universo = 'HOMOGÉNEO';
    else if (!r.receta && r.excluido_ss && !r.efp) universo = 'PARAFARMACIA';
    else                                           universo = 'PARAFARMACIA';

    // EFG oficial de ESTE producto (por CN, no por grupo) — sin fallback de grupo/lab: si
    // ESPEPARA no tiene EFG='EFG' para este CN en concreto, es ÉTICO.
    const efgConsejo = r.efg_consejo != null ? String(r.efg_consejo).trim() : null;
    const esGenerico = espeparaDisponible
      ? efgConsejo === 'EFG'
      : (r.efg === 1 || r.efg === true);
    const tipo       = tieneGH ? (esGenerico ? 'GENÉRICO' : 'ÉTICO') : null;
    const tipoOrigen = tipo ? (espeparaDisponible ? 'consejo_espepara' : 'farmatic_efg') : null;
    const labNombreCorto   = (r.laboratorio || '').trim().toUpperCase();
    const es_secundario    = LABS_SECUNDARIOS.has(labNombreCorto);

    // Módulo Receta (Fase 1) — campos crudos de ESPEPARA, sin interpretar aquí: null si
    // ESPEPARA no está disponible en esta instalación o no tiene fila para este CN.
    const dispensacion = r.dispensacion_consejo != null ? String(r.dispensacion_consejo).trim() || null : null;
    const tipoConsejo  = r.tipo_consejo != null ? String(r.tipo_consejo).trim() || null : null;
    const aportacion   = r.aportacion_consejo != null ? String(r.aportacion_consejo).trim() || null : null;

    // Stock (Fase 4) — enteros o null si la instalación no tiene esas columnas.
    const stockActual         = r.stock_actual != null ? Math.round(Number(r.stock_actual)) : null;
    const stockMinimoFarmatic = r.stock_minimo_farmatic != null ? Math.round(Number(r.stock_minimo_farmatic)) : null;
    const stockMaximoFarmatic = r.stock_maximo_farmatic != null ? Math.round(Number(r.stock_maximo_farmatic)) : null;

    return {
      codigo_nacional:  cn,
      nombre,
      laboratorio:      r.laboratorio ? String(r.laboratorio).trim() : null,
      laboratorio_nombre: r.laboratorio_nombre ? String(r.laboratorio_nombre).trim() : null,
      // Caducidad más próxima entre los lotes de este CN que todavía tienen stock (ver
      // joinCaducidad más arriba) — null si LoteCaducidad no existe en esta instalación o si
      // el producto no tiene ningún lote con stock registrado.
      proxima_caducidad: r.proxima_caducidad ? new Date(r.proxima_caducidad).toISOString().slice(0, 10) : null,
      principio_activo: null,
      grupo_homogeneo:  r.gh      || null,
      codigo_gh:        r.ch      || null,
      // origen_gh: 'consejo' si viene de BP_CONJARTI, null si no tiene GH — se puede
      // sobreescribir a 'heredado_farmatic' por el bloque de herencia más abajo.
      origen_gh:        r.ch != null ? 'consejo' : null,
      grupo_farmatic_origen: null,
      pvp_menor:        pvpMenor,
      pvp,
      pvl,
      puc:              r.puc != null && Number(r.puc) > 0 ? +Number(r.puc).toFixed(4) : null,
      iva:              r.iva != null ? String(r.iva).trim() : null,
      dto:              dto > 0 ? dto : null,
      dto_origen:       dto > 0 ? 'excel' : null,
      sc:               null,
      pc,
      universo,
      tipo,
      tipo_origen:      tipoOrigen,
      es_generico:      esGenerico,
      es_secundario,
      // Módulo Receta (documento de diseño v4.0, Fase 1) — clasificación cruda del Consejo/BOT
      // PLUS, distinta de "tipo" (GENÉRICO/ÉTICO, ya calculado arriba): dispensacion decide
      // si el producto entra en el universo de Receta (Railway filtra DISPENSACION='R' en
      // Fase 2), tipo_consejo es el campo TIPO de ESPEPARA (no confundir con "tipo" de más
      // arriba), efg es el valor crudo (antes solo se usaba para decidir esGenerico, ahora
      // también se envía tal cual).
      dispensacion,
      tipo_consejo:     tipoConsejo,
      efg:              efgConsejo,
      aportacion,
      // Stock (Fase 4) — stock_minimo_farmatic/stock_maximo_farmatic son el valor TAL CUAL
      // en Farmatic ahora mismo, distinto de la propuesta propia de NextFarma (stock_objetivo
      // en Railway, calculada por velocidad de rotación) — ver documento §5.3/§7.
      stock_actual:            stockActual,
      stock_minimo_farmatic:   stockMinimoFarmatic,
      stock_maximo_farmatic:   stockMaximoFarmatic,
    };
  }).filter(Boolean);

  const totalDescartados = Object.values(descartados).reduce((a, b) => a + b, 0);
  if (totalDescartados > 0) {
    log.info(`Descartados: ${totalDescartados} (sinCN=${descartados.sinCN}, cnInvalido=${descartados.cnInvalido}, sinNombre=${descartados.sinNombre}, pvpInvalido=${descartados.pvpInvalido}, duplicado=${descartados.duplicado}, pvpSuperior=${descartados.pvpSuperior})`);
  }

  // ── Herencia de GH desde GrupoFarmatic (Change 4) ──────────────────────────────────────
  // Para los productos sin BP_CONJARTI (codigo_gh === null), intenta heredar el GH del
  // GrupoGenerico de Farmatic. Solo se hereda si el mapeo es unívoco (un IdGrupoGen → un único
  // CODConjunto en el Consejo). Envuelto en try/catch: si GeneArti no está disponible, se
  // salta la herencia en silencio y se devuelven los productos tal cual.
  try {
    const cnsSinGH = productos.filter(p => p.codigo_gh === null).map(p => p.codigo_nacional);
    if (cnsSinGH.length > 0) {
      // Paso 1: mapa IdGrupoGen → Set<CODConjunto> para todos los productos con BP_CONJARTI
      const mapaGrupoR = await p.request().query(`
        SELECT ga.IdGrupoGen, CAST(bpc.CODConjunto AS VARCHAR) AS cod_conjunto
        FROM GeneArti ga
        JOIN ${cdb}.dbo.BP_CONJARTI bpc
          ON LTRIM(RTRIM(ga.IdArticu)) = LTRIM(RTRIM(bpc.CODIGO)) AND bpc.CODCCAA = 0
        WHERE ga.IdGrupoGen IS NOT NULL AND ga.IdGrupoGen > 0
        GROUP BY ga.IdGrupoGen, bpc.CODConjunto
      `).catch(() => ({ recordset: [] }));

      // Construir mapa IdGrupoGen → Set<codConjunto>
      const mapaGrupo = new Map();
      for (const row of mapaGrupoR.recordset) {
        const idg = Number(row.IdGrupoGen);
        const cod = row.cod_conjunto != null ? String(row.cod_conjunto).trim() : null;
        if (!idg || !cod) continue;
        if (!mapaGrupo.has(idg)) mapaGrupo.set(idg, new Set());
        mapaGrupo.get(idg).add(cod);
      }
      // Solo mapeos unívocos; warn para ambiguos
      const mapeoUnivoco = new Map(); // IdGrupoGen → codConjunto
      for (const [idg, conjuntos] of mapaGrupo) {
        if (conjuntos.size === 1) {
          mapeoUnivoco.set(idg, [...conjuntos][0]);
        } else {
          log.warn(`GH herencia: IdGrupoGen ${idg} ambiguo (${conjuntos.size} CODConjunto: ${[...conjuntos].join(', ')}) — omitido`);
        }
      }

      // Paso 2: nombres de BP_CONJUNTOS (una sola query)
      const mapaGHNombre = new Map(); // codConjunto → nombre
      try {
        const conjuntosNombresR = await p.request().query(
          `SELECT CAST(CODCONJUNTO AS VARCHAR) AS cod, NOMBRE FROM ${cdb}.dbo.BP_CONJUNTOS WHERE CODCCAA = 0`
        );
        for (const row of conjuntosNombresR.recordset) {
          if (row.cod != null && row.NOMBRE != null) {
            mapaGHNombre.set(String(row.cod).trim(), String(row.NOMBRE).trim());
          }
        }
      } catch (e) {
        log.warn('GH herencia: no se pudo cargar BP_CONJUNTOS nombres:', e.message);
      }

      // Paso 3: IdGrupoGen de los CNs sin GH — en lotes de 500 para evitar IN() muy larga
      const mapaGeneArti = new Map(); // cn → idGrupoGen
      const LOTE = 500;
      for (let i = 0; i < cnsSinGH.length; i += LOTE) {
        const lote = cnsSinGH.slice(i, i + LOTE);
        const inClause = lote.map(c => `'${c.replace(/'/g, "''")}'`).join(',');
        const gaR = await p.request().query(`
          SELECT LTRIM(RTRIM(ga.IdArticu)) AS cn, ga.IdGrupoGen
          FROM GeneArti ga
          WHERE LTRIM(RTRIM(ga.IdArticu)) IN (${inClause})
            AND ga.IdGrupoGen IS NOT NULL AND ga.IdGrupoGen > 0
        `).catch(() => ({ recordset: [] }));
        for (const row of gaR.recordset) {
          const cn = String(row.cn || '').trim();
          if (cn) mapaGeneArti.set(cn, Number(row.IdGrupoGen));
        }
      }

      // Paso 4: aplicar herencia en memoria
      let heredados = 0, revisar = 0;
      for (const prod of productos) {
        if (prod.codigo_gh !== null) continue;
        const idg = mapaGeneArti.get(prod.codigo_nacional);
        if (idg == null) continue;
        if (mapeoUnivoco.has(idg)) {
          const codConjunto = mapeoUnivoco.get(idg);
          prod.codigo_gh            = codConjunto;
          prod.grupo_homogeneo      = mapaGHNombre.get(codConjunto) || null;
          prod.origen_gh            = 'heredado_farmatic';
          prod.grupo_farmatic_origen = idg;
          heredados++;
        } else if (mapaGrupo.has(idg)) {
          // El grupo existe pero es ambiguo
          prod.origen_gh = 'revisar';
          revisar++;
        }
      }
      log.info(`GH heredado: ${heredados} CNs de GrupoFarmatic, ${revisar} sin resolver (revisar)`);
    }
  } catch (e) {
    log.warn('GH herencia omitida (GeneArti no disponible o error):', e.message);
  }

  return productos;
}

async function detectarFiltroFacturada(p) {
  const r = await p.request().query(
    `SELECT COLUMN_NAME, DATA_TYPE FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'Venta'`
  );
  const cols = new Map(r.recordset.map(c => [String(c.COLUMN_NAME), String(c.DATA_TYPE)]));
  // Qué COLUMNA usar pasa por el resolvedor persistente (heurística → IA → panel de
  // admin); qué SIGNIFICA su valor (booleano vs. código de texto a muestrear) sigue
  // siendo lógica local, ya que depende de datos reales de esta sync, no de un nombre.
  const c = await resolverAtributoColumna({
    entidad: 'VENTA', atributo: 'facturada_columna',
    candidatos: ['Facturada', 'Facturado', 'EstadoFact', 'EstadoFactura', 'Estado'],
    columnasReales: new Set(cols.keys()),
    descripcion: 'Columna de la tabla Venta que marca si una venta está facturada/confirmada, no un borrador o venta anulada. Puede ser un booleano (0/1) o un código de texto.',
  });
  if (c) {
    const tipo = (cols.get(c) || '').toLowerCase();
    if (/char|text/.test(tipo)) {
      const sample = await p.request().query(`
        SELECT TOP 1 LTRIM(RTRIM(${c})) AS v
        FROM Venta WHERE ${c} IS NOT NULL AND LTRIM(RTRIM(${c})) <> ''
        GROUP BY LTRIM(RTRIM(${c})) ORDER BY COUNT(*) DESC
      `).catch(() => ({ recordset: [] }));
      const valor = sample.recordset[0]?.v;
      if (valor) {
        const valEsc = String(valor).replace(/'/g, "''");
        log.info(`Facturada: col="${c}" valor="${valor}"`);
        return { col: c, filtro: `LTRIM(RTRIM(v.${c})) = '${valEsc}'` };
      }
      return { col: c, filtro: '1 = 1' };
    } else {
      return { col: c, filtro: `v.${c} = 1` };
    }
  }
  log.warn('⚠ AVISO: no se detectó columna Facturada en tabla Venta — se sincronizarán TODAS las ventas (incluidos borradores/anulados). Revisa la configuración de Farmatic.');
  return { col: null, filtro: '1 = 1' };
}

// Últimos `n` meses (incluido el actual) como pares {ejercicio, mes} — p.ej. n=2 en marzo de
// 2026 devuelve [{2026,3},{2026,2}], y en enero de 2026 devuelve [{2026,1},{2025,12}] (cruza
// de año correctamente). Usado por fetchVentasMensuales() cuando farmatic_ventas_solo_reciente
// está activado, para no releer los 2 años completos en cada sync.
function ventanaMesesRecientes(n) {
  const out = [];
  const hoy = new Date();
  for (let i = 0; i < n; i++) {
    const d = new Date(hoy.getFullYear(), hoy.getMonth() - i, 1);
    out.push({ ejercicio: d.getFullYear(), mes: d.getMonth() + 1 });
  }
  return out;
}

async function fetchVentasMensuales(anio, opts = {}) {
  const p   = await getPool();
  const fac = await detectarFiltroFacturada(p);
  if (!fac.col) log.warn('No se detectó columna Facturada; se leen todas las ventas');

  const excl      = excludedVendors();
  const exclClause = excl.length ? `AND v.XVend_IdVendedor NOT IN (${excl.join(',')})` : '';

  // mesesRecientes: subconjunto de ventanaMesesRecientes() que cae en `anio` — si se pasa un
  // array vacío, ese año no aporta nada a la ventana y no hace falta ni consultar Farmatic.
  const { mesesRecientes } = opts;
  if (mesesRecientes && !mesesRecientes.length) return [];
  const filtroMeses = mesesRecientes?.length
    ? `AND v.Mes IN (${mesesRecientes.map(m => m.mes).join(',')})`
    : '';

  const result = await p.request()
    .input('anio', sql.Int, anio)
    .query(`
      SELECT
        LTRIM(RTRIM(lv.Codigo))  AS codigo_nacional,
        v.Ejercicio              AS anio,
        v.Mes                    AS mes,
        v.XVend_IdVendedor       AS vendedor_id,
        SUM(lv.Cantidad)         AS unidades,
        SUM(lv.ImporteNeto)      AS importe_neto
      FROM LineaVenta lv
      INNER JOIN Venta v ON lv.IdVenta = v.IdVenta
      WHERE v.Ejercicio = @anio
        AND ${fac.filtro}
        AND lv.Cantidad > 0
        AND lv.Codigo IS NOT NULL AND lv.Codigo != ''
        ${filtroMeses}
        ${exclClause}
      GROUP BY LTRIM(RTRIM(lv.Codigo)), v.Ejercicio, v.Mes, v.XVend_IdVendedor
    `).catch(err => { log.warn('fetchVentasMensuales falló:', err.message); return { recordset: [] }; });

  const anioActual = new Date().getFullYear();
  return result.recordset.map(r => ({
    codigo_nacional: String(r.codigo_nacional).trim(),
    anio:            Number(r.anio),
    mes:             Number(r.mes),
    vendedor_id:     Number(r.vendedor_id) || null,
    unidades:        Math.round(Number(r.unidades) || 0),
    importe_neto:    +(Number(r.importe_neto) || 0).toFixed(2),
  })).filter(v =>
    v.unidades > 0 && v.importe_neto >= 0 &&
    v.mes >= 1 && v.mes <= 12 &&
    v.anio >= 2000 && v.anio <= anioActual + 1 &&
    /^\d{5,}$/.test(v.codigo_nacional)
  );
}

async function fetchVentasAnuales(anio) {
  const p   = await getPool();
  const fac = await detectarFiltroFacturada(p);

  const result = await p.request()
    .input('anio', sql.Int, anio)
    .query(`
      SELECT
        LTRIM(RTRIM(lv.Codigo)) AS codigo_nacional,
        v.Ejercicio             AS anio,
        SUM(lv.Cantidad)        AS unidades,
        SUM(lv.ImporteNeto)     AS importe_neto
      FROM LineaVenta lv
      INNER JOIN Venta v ON lv.IdVenta = v.IdVenta
      WHERE v.Ejercicio = @anio AND ${fac.filtro}
        AND lv.Cantidad > 0 AND lv.Codigo IS NOT NULL
      GROUP BY LTRIM(RTRIM(lv.Codigo)), v.Ejercicio
    `).catch(err => { log.warn('fetchVentasAnuales falló:', err.message); return { recordset: [] }; });

  const anioActual = new Date().getFullYear();
  return result.recordset.map(r => ({
    codigo_nacional: String(r.codigo_nacional).trim(),
    anio:            Number(r.anio),
    unidades:        Math.round(Number(r.unidades) || 0),
    importe_neto:    +(Number(r.importe_neto) || 0).toFixed(2),
  })).filter(v =>
    v.unidades > 0 && v.importe_neto >= 0 &&
    v.anio >= 2000 && v.anio <= anioActual + 1 &&
    /^\d{5,}$/.test(v.codigo_nacional)
  );
}

// ventas_paciente — una fila por línea de venta (no agregada por mes), con CIP del paciente
// si está disponible. Alimenta el nuevo cálculo de fidelidad_marca y análisis por paciente
// en Railway. Backfill de 24 meses en el primer sync; a partir de entonces, solo el
// delta desde el último sync (o 30 días por defecto).
//
// hasta (opcional, exclusivo) acota la lectura para reenviar el histórico por meses. Con
// lanzarError, un fallo de la consulta se propaga en vez de devolver una lista vacía: quien
// reenvía el histórico necesita distinguir "mes sin ventas" de "no se pudo leer".
async function fetchVentasPaciente(desde, { hasta = null, lanzarError = false } = {}) {
  const p   = await getPool();
  const fac = await detectarFiltroFacturada(p);

  const excl      = excludedVendors();
  const exclClause = excl.length ? `AND v.XVend_IdVendedor NOT IN (${excl.join(',')})` : '';

  // CIP: tabla LineaVentaCip puede no existir en todas las instalaciones — se resuelve de
  // forma defensiva. Si no existe, se envía NULL sin fallar.
  let joinCip = '', selCip = 'NULL AS cip';
  try {
    const tablasDisponibles = new Set((await tablasCandidatas(p, ['LineaVentaCip'])).map(r => r.name));
    const nombreCipTabla = await resolverAtributoTabla({
      entidad: 'LINEA_VENTA_CIP', atributo: 'tabla', candidatos: ['LineaVentaCip'],
      tablasReales: tablasDisponibles,
      descripcion: 'Tabla de Farmatic que almacena el CIP (código de identificación personal) del paciente para cada línea de venta, si existe.',
    });
    if (nombreCipTabla) {
      const colsCipR = await p.request().query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${nombreCipTabla}'`
      );
      const colsCip = new Set(colsCipR.recordset.map(c => String(c.COLUMN_NAME)));
      const colCip = await resolverAtributoColumna({
        entidad: 'LINEA_VENTA_CIP', atributo: 'cip', candidatos: ['CIP', 'Cip', 'IdCIP'],
        columnasReales: colsCip,
        descripcion: 'Columna de LineaVentaCip con el CIP (código individual del paciente) para esa línea de venta.',
      });
      const colCipIdVenta = await resolverAtributoColumna({
        entidad: 'LINEA_VENTA_CIP', atributo: 'id_venta_fk', candidatos: ['IdVenta', 'XVen_IdVenta'],
        columnasReales: colsCip,
        descripcion: 'Columna de LineaVentaCip con el identificador de venta al que pertenece (FK hacia Venta).',
      });
      const colCipIdNLinea = await resolverAtributoColumna({
        entidad: 'LINEA_VENTA_CIP', atributo: 'id_nlinea_fk', candidatos: ['IdNLinea', 'XLin_IdNLinea'],
        columnasReales: colsCip,
        descripcion: 'Columna de LineaVentaCip con el número de línea dentro de la venta (FK hacia LineaVenta).',
      });
      if (colCip && colCipIdVenta && colCipIdNLinea) {
        joinCip = `LEFT JOIN ${nombreCipTabla} c ON c.${colCipIdVenta} = lv.IdVenta AND c.${colCipIdNLinea} = lv.IdNLinea`;
        selCip  = `c.${colCip} AS cip`;
      }
    }
  } catch (e) {
    log.warn('fetchVentasPaciente: LineaVentaCip no disponible, CIP se enviará como NULL:', e.message);
  }

  const desdeDate = desde ? new Date(desde) : (() => { const d = new Date(); d.setDate(d.getDate() - 30); return d; })();
  const desdeISO  = desdeDate.toISOString().slice(0, 10) + 'T00:00:00';

  // Tipo de receta (22/12/2026): LineaVenta.TipoAportacion. 99 o blanco = sin receta.
  // RXXI (Andalucia): si la venta esta en FilesRXXIVenta, es receta electronica andaluza.
  // Ambos son defensivos: si la columna/tabla no existe, dejamos NULL / false.
  // pvp, receta_ficha y tipo_venta (28/12/2026): los usa XF para repartir el margen con las
  // mismas reglas que la facturación diaria (ver facturacion_diaria_sync.js).
  let selTipoAportacion = 'NULL AS tipo_aportacion';
  let selPvp = 'NULL AS pvp', selTipoVenta = 'NULL AS tipo_venta';
  let selRecetaFicha = 'NULL AS receta_ficha', joinArticu = '';
  try {
    const cols = await p.request().query(`
      SELECT TABLE_NAME, COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
       WHERE (TABLE_NAME = 'LineaVenta' AND COLUMN_NAME IN ('TipoAportacion', 'PVP'))
          OR (TABLE_NAME = 'Venta'      AND COLUMN_NAME = 'TipoVenta')
          OR (TABLE_NAME = 'Articu'     AND COLUMN_NAME = 'Receta')
    `);
    const hay = new Set(cols.recordset.map(c => `${c.TABLE_NAME}.${c.COLUMN_NAME}`.toLowerCase()));
    if (hay.has('lineaventa.tipoaportacion')) selTipoAportacion = 'lv.TipoAportacion AS tipo_aportacion';
    if (hay.has('lineaventa.pvp'))            selPvp = 'lv.PVP AS pvp';
    if (hay.has('venta.tipoventa'))           selTipoVenta = 'v.TipoVenta AS tipo_venta';
    if (hay.has('articu.receta')) {
      joinArticu     = 'LEFT JOIN Articu a ON a.IdArticu = lv.Codigo';
      selRecetaFicha = 'CAST(CASE WHEN a.Receta = 1 THEN 1 ELSE 0 END AS bit) AS receta_ficha';
    }
  } catch { /* defensivo */ }

  let selRxxi = 'CAST(0 AS bit) AS es_rxxi', joinRxxi = '';
  try {
    const tR = await p.request().query(
      `SELECT TABLE_NAME FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_NAME = 'FilesRXXIVenta'`
    );
    if (tR.recordset.length > 0) {
      joinRxxi = 'LEFT JOIN FilesRXXIVenta rxv ON rxv.IdVenta = v.IdVenta';
      selRxxi  = 'CAST(CASE WHEN rxv.IdVenta IS NULL THEN 0 ELSE 1 END AS bit) AS es_rxxi';
    }
  } catch { /* defensivo */ }

  const req = p.request().input('desde', sql.DateTime, desdeISO);
  if (hasta) req.input('hasta', sql.DateTime, new Date(hasta).toISOString().slice(0, 10) + 'T00:00:00');

  const result = await req
    .query(`
      SELECT
        lv.IdVenta                           AS id_venta,
        lv.IdNLinea                          AS id_nlinea,
        v.FechaHora                          AS fecha_hora,
        LTRIM(RTRIM(lv.Codigo))              AS cn,
        lv.Cantidad                          AS uds,
        lv.ImporteNeto                       AS importe,
        v.XVend_IdVendedor                   AS vendedor_id,
        v.XClie_IdCliente                    AS id_cliente,
        ${selCip},
        ${selTipoAportacion},
        ${selPvp},
        ${selRecetaFicha},
        ${selTipoVenta},
        ${selRxxi}
      FROM LineaVenta lv
      INNER JOIN Venta v ON lv.IdVenta = v.IdVenta
      ${joinCip}
      ${joinRxxi}
      ${joinArticu}
      WHERE v.FechaHora >= @desde
        ${hasta ? 'AND v.FechaHora < @hasta' : ''}
        AND ${fac.filtro}
        AND lv.Cantidad > 0
        AND lv.Codigo IS NOT NULL
        ${exclClause}
    `).catch(err => {
      if (lanzarError) throw err;
      log.warn('fetchVentasPaciente falló:', err.message);
      return { recordset: [] };
    });

  const lineas = [];
  for (const r of result.recordset) {
    const cn = String(r.cn || '').trim();
    if (!cn || !/^\d{5,}$/.test(cn)) continue;
    const fechaHora = r.fecha_hora ? new Date(r.fecha_hora) : null;
    if (!fechaHora || isNaN(fechaHora.getTime())) continue;
    const uds = Number(r.uds);
    if (isNaN(uds) || uds <= 0) continue;
    // tipo_receta: TipoAportacion raw (99 o blanco = sin receta, Railway decide significado).
    // Guardamos como string para no perder leading zeros si los hay.
    const tipoRaw = r.tipo_aportacion;
    const tipoReceta = (tipoRaw == null || String(tipoRaw).trim() === '') ? null : String(tipoRaw).trim();
    lineas.push({
      id_venta:    r.id_venta != null ? String(r.id_venta) : null,
      id_nlinea:   r.id_nlinea != null ? Number(r.id_nlinea) : null,
      fecha_hora:  fechaHora.toISOString(),
      cn,
      uds,
      importe:     r.importe != null ? +Number(r.importe).toFixed(4) : null,
      vendedor_id: r.vendedor_id != null ? Number(r.vendedor_id) : null,
      id_cliente:  r.id_cliente != null ? String(r.id_cliente) : null,
      cip:         r.cip        != null ? String(r.cip).trim()   : null,
      tipo_receta: tipoReceta,
      pvp:             r.pvp != null ? +Number(r.pvp).toFixed(4) : null,
      tipo_aportacion: tipoReceta,
      receta_ficha:    r.receta_ficha == null ? null : (r.receta_ficha === true || r.receta_ficha === 1),
      tipo_venta:      String(r.tipo_venta ?? '').trim() || null,
      es_rxxi:     r.es_rxxi === true || r.es_rxxi === 1,
    });
  }
  log.info(`fetchVentasPaciente: ${lineas.length} líneas desde ${desdeISO.slice(0, 10)}`);
  return lineas;
}

async function fetchRecepcionesRecientes(mesesAtras = 12) {
  const p = await getPool();

  // Mismo bug real que fetchRecepcionesDescuentoReal (06/09/2026): el check case-sensitive
  // contra 'Recep'/'LineaRecep' no encontraba la instalación de farmacia jose (tabla real
  // 'LINEARECEP') — ahora vía tablasCandidatas+resolverAtributoTabla (mismo patrón que
  // fetchListasWizard), con heurística + IA + persistencia si el nombre real difiere.
  const tablasDisponibles = new Set((await tablasCandidatas(p, ['Recep', 'LineaRecep'])).map(r => r.name));
  const nombreRecep = await resolverAtributoTabla({
    entidad: 'RECEP', atributo: 'tabla', candidatos: ['Recep'], tablasReales: tablasDisponibles,
    descripcion: 'Tabla de Farmatic con las cabeceras de recepción/albarán de mercancía (proveedor, fecha).',
  });
  const nombreLineaRecep = await resolverAtributoTabla({
    entidad: 'LINEA_RECEP', atributo: 'tabla', candidatos: ['LineaRecep'], tablasReales: tablasDisponibles,
    descripcion: 'Tabla de Farmatic con las líneas de recepción/albarán (artículo, cantidad, importe recibido).',
  });
  if (!nombreRecep || !nombreLineaRecep) {
    log.warn('Tablas Recep/LineaRecep no encontradas.');
    return [];
  }

  const colsR = await p.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${nombreLineaRecep}'`
  );
  const colsLR = new Set(colsR.recordset.map(c => String(c.COLUMN_NAME)));

  const colCodigo = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'codigo', candidatos: ['Codigo', 'IdArticu'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep con el código nacional o identificador del artículo recibido en cada línea de recepción/albarán.',
  });
  const colCantidad = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'cantidad', candidatos: ['Cantidad'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep con la cantidad de unidades recibidas en cada línea.',
  });
  const colPrecio = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'precio', candidatos: ['PrecioNeto', 'Precio', 'PrecioUnit', 'PrecioCompra', 'Importe'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep con el precio neto de compra de cada línea de recepción.',
  });
  const colBonif = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'bonificacion', candidatos: ['Bonificacion', 'Dto', 'Descuento', 'PctBonif'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep con el porcentaje de bonificación/descuento del proveedor en la recepción, si existe.',
  });

  if (!colCodigo || !colCantidad || !colPrecio) {
    log.warn('LineaRecep sin columnas clave');
    return [];
  }

  const colsR2 = await p.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${nombreRecep}'`
  );
  const colsRec  = new Set(colsR2.recordset.map(c => String(c.COLUMN_NAME)));
  const colFecha = await resolverAtributoColumna({
    entidad: 'RECEP', atributo: 'fecha', candidatos: ['FechaAlbaran', 'Fecha', 'FechaRecep'],
    columnasReales: colsRec, descripcion: 'Columna de Recep con la fecha del albarán/recepción de mercancía.',
  });
  if (!colFecha) { log.warn('Recep sin columna de fecha.'); return []; }

  // Columna de unión Recep↔LineaRecep resuelta en vez de asumir 'IdRecep' en ambas (bug real
  // 06/09/2026: farmacia jose tiene 'IdRecepcion' en las dos tablas, no 'IdRecep' — el
  // comentario original de este archivo decía "ya probado en producción", una asunción nunca
  // verificada contra el esquema real de jose. XRecep_IdRecep como tercer candidato porque
  // otra consulta de este mismo fichero (recepciones_recientes, diagnóstico) asume ESE nombre
  // para el lado de LineaRecep — ningún nombre es universal, así que los tres se ofrecen).
  const colIdRecep = await resolverAtributoColumna({
    entidad: 'RECEP', atributo: 'id', candidatos: ['IdRecep', 'IdRecepcion'],
    columnasReales: colsRec, descripcion: 'Columna de Recep con su identificador único (clave primaria de la recepción/albarán).',
  });
  const colIdLineaRecep = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'id_recep_fk', candidatos: ['IdRecep', 'IdRecepcion', 'XRecep_IdRecep'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep que referencia la recepción/albarán a la que pertenece esta línea (misma clave que el identificador de Recep, para cruzar ambas tablas).',
  });
  if (!colIdRecep || !colIdLineaRecep) { log.warn('Recep/LineaRecep sin columna de identificador resoluble.'); return []; }

  const selBonif  = colBonif ? `lr.${colBonif} AS bonificacion,` : `NULL AS bonificacion,`;
  const fechaLim  = new Date();
  fechaLim.setMonth(fechaLim.getMonth() - mesesAtras);
  const fechaISO  = fechaLim.toISOString().slice(0, 10);

  const result = await p.request()
    .input('fecha', sql.Date, fechaISO)
    .query(`
      SELECT
        LTRIM(RTRIM(lr.${colCodigo})) AS codigo_nacional,
        r.${colFecha}                 AS fecha,
        lr.${colCantidad}             AS cantidad,
        lr.${colPrecio}               AS precio_neto,
        ${selBonif}
        r.${colIdRecep}               AS id_recep
      FROM ${nombreLineaRecep} lr
      INNER JOIN ${nombreRecep} r ON lr.${colIdLineaRecep} = r.${colIdRecep}
      WHERE r.${colFecha} >= @fecha
        AND lr.${colCantidad} > 0
        AND lr.${colCodigo} IS NOT NULL
    `).catch(err => { log.warn('fetchRecepciones falló:', err.message); return { recordset: [] }; });

  const porCN = new Map();
  for (const r of result.recordset) {
    const cn = String(r.codigo_nacional).trim();
    if (!cn || !/^\d{5,}$/.test(cn)) continue;
    const fecha  = new Date(r.fecha);
    if (isNaN(fecha.getTime())) continue;
    const precio = Number(r.precio_neto);
    if (isNaN(precio) || precio <= 0) continue;
    let bonif = r.bonificacion != null ? Number(r.bonificacion) : null;
    if (bonif != null && (isNaN(bonif) || bonif < 0 || bonif > 100)) bonif = null;
    const actual = porCN.get(cn);
    if (!actual || fecha > actual.fecha) {
      porCN.set(cn, { codigo_nacional: cn, fecha, precio_neto: +precio.toFixed(4), bonificacion: bonif });
    }
  }

  return Array.from(porCN.values()).map(r => ({
    codigo_nacional:        r.codigo_nacional,
    fecha_ultima_recepcion: r.fecha.toISOString().slice(0, 10),
    precio_compra_real:     r.precio_neto,
    bonificacion:           r.bonificacion,
  }));
}

// Hermana de fetchRecepcionesRecientes() — esa colapsa a una fila por CN (la recepción más
// reciente, para actualizar cns.pc). Esta NO colapsa: manda una fila por cada línea de
// albarán de los últimos `diasAtras` días, con su id_recep — es lo que necesita el backend
// (Módulo Compras, Fase 3) para saber si un pedido concreto ya ha llegado y cerrar solo la
// fase "Recibido"/"Recepcionado en Farmatic", sin depender de que alguien lo marque a mano.
// Ventana corta (45 días por defecto) a propósito: solo hace falta detectar recepciones de
// pedidos recientes, no un histórico largo como en fetchRecepcionesRecientes (12 meses).
async function fetchRecepcionesDetalle(diasAtras = 45) {
  const p = await getPool();

  // Mismo bug real que fetchRecepcionesRecientes/fetchRecepcionesDescuentoReal (06/09/2026) —
  // ver comentario ahí (resuelto vía tablasCandidatas+resolverAtributoTabla).
  const tablasDisponibles = new Set((await tablasCandidatas(p, ['Recep', 'LineaRecep'])).map(r => r.name));
  const nombreRecep = await resolverAtributoTabla({
    entidad: 'RECEP', atributo: 'tabla', candidatos: ['Recep'], tablasReales: tablasDisponibles,
    descripcion: 'Tabla de Farmatic con las cabeceras de recepción/albarán de mercancía (proveedor, fecha).',
  });
  const nombreLineaRecep = await resolverAtributoTabla({
    entidad: 'LINEA_RECEP', atributo: 'tabla', candidatos: ['LineaRecep'], tablasReales: tablasDisponibles,
    descripcion: 'Tabla de Farmatic con las líneas de recepción/albarán (artículo, cantidad, importe recibido).',
  });
  if (!nombreRecep || !nombreLineaRecep) {
    log.warn('Tablas Recep/LineaRecep no encontradas (detalle).');
    return [];
  }

  const colsR = await p.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${nombreLineaRecep}'`
  );
  const colsLR = new Set(colsR.recordset.map(c => String(c.COLUMN_NAME)));

  const colCodigo = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'codigo', candidatos: ['Codigo', 'IdArticu'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep con el código nacional o identificador del artículo recibido en cada línea de recepción/albarán.',
  });
  const colCantidad = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'cantidad', candidatos: ['Cantidad'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep con la cantidad de unidades recibidas en cada línea.',
  });
  if (!colCodigo || !colCantidad) {
    log.warn('LineaRecep sin columnas clave (detalle)');
    return [];
  }
  // Módulo Compras Fase 2 — verificación de discrepancia de PC en el albarán necesita el
  // precio real por línea, no solo si llegó o no. Mismos candidatos que fetchRecepcionesRecientes
  // (comparten mapeoEsquema, ya resuelto para la mayoría de instalaciones que sincronizan
  // catálogo antes de tener pedidos en Compras) — aquí opcional: si no se resuelve, se manda
  // la línea igual sin precio (el backend ya distingue "sin dato" de "discrepancia real").
  const colPrecio = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'precio', candidatos: ['PrecioNeto', 'Precio', 'PrecioUnit', 'PrecioCompra', 'Importe'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep con el precio neto de compra de cada línea de recepción.',
  });
  const colBonif = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'bonificacion', candidatos: ['Bonificacion', 'Dto', 'Descuento', 'PctBonif'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep con el porcentaje de bonificación/descuento del proveedor en la recepción, si existe.',
  });

  const colsR2 = await p.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${nombreRecep}'`
  );
  const colsRec  = new Set(colsR2.recordset.map(c => String(c.COLUMN_NAME)));
  const colFecha = await resolverAtributoColumna({
    entidad: 'RECEP', atributo: 'fecha', candidatos: ['FechaAlbaran', 'Fecha', 'FechaRecep'],
    columnasReales: colsRec, descripcion: 'Columna de Recep con la fecha del albarán/recepción de mercancía.',
  });
  if (!colFecha) { log.warn('Recep sin columna de fecha (detalle).'); return []; }

  // Columna de unión resuelta, no asumida — ver comentario en fetchRecepcionesRecientes
  // (bug real 06/09/2026, farmacia jose usa 'IdRecepcion' en ambas tablas, no 'IdRecep').
  const colIdRecep = await resolverAtributoColumna({
    entidad: 'RECEP', atributo: 'id', candidatos: ['IdRecep', 'IdRecepcion'],
    columnasReales: colsRec, descripcion: 'Columna de Recep con su identificador único (clave primaria de la recepción/albarán).',
  });
  const colIdLineaRecep = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'id_recep_fk', candidatos: ['IdRecep', 'IdRecepcion', 'XRecep_IdRecep'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep que referencia la recepción/albarán a la que pertenece esta línea (misma clave que el identificador de Recep, para cruzar ambas tablas).',
  });
  if (!colIdRecep || !colIdLineaRecep) { log.warn('Recep/LineaRecep sin columna de identificador resoluble (detalle).'); return []; }

  const fechaLim = new Date();
  fechaLim.setDate(fechaLim.getDate() - diasAtras);
  const fechaISO = fechaLim.toISOString().slice(0, 10);

  const selPrecio = colPrecio ? `lr.${colPrecio} AS precio_neto,` : `NULL AS precio_neto,`;
  const selBonif  = colBonif  ? `lr.${colBonif} AS bonificacion,`  : `NULL AS bonificacion,`;

  const result = await p.request()
    .input('fecha', sql.Date, fechaISO)
    .query(`
      SELECT
        LTRIM(RTRIM(lr.${colCodigo})) AS codigo_nacional,
        r.${colFecha}                 AS fecha,
        lr.${colCantidad}             AS cantidad,
        ${selPrecio}
        ${selBonif}
        r.${colIdRecep}               AS id_recep
      FROM ${nombreLineaRecep} lr
      INNER JOIN ${nombreRecep} r ON lr.${colIdLineaRecep} = r.${colIdRecep}
      WHERE r.${colFecha} >= @fecha
        AND lr.${colCantidad} > 0
        AND lr.${colCodigo} IS NOT NULL
    `).catch(err => { log.warn('fetchRecepcionesDetalle falló:', err.message); return { recordset: [] }; });

  const lineas = [];
  for (const r of result.recordset) {
    const cn = String(r.codigo_nacional).trim();
    if (!cn || !/^\d{5,}$/.test(cn)) continue;
    const fecha = new Date(r.fecha);
    if (isNaN(fecha.getTime())) continue;
    const cantidad = Number(r.cantidad);
    if (isNaN(cantidad) || cantidad <= 0) continue;
    if (r.id_recep == null) continue;
    const precioNeto = r.precio_neto != null && Number(r.precio_neto) > 0 ? +Number(r.precio_neto).toFixed(4) : null;
    let bonificacionPct = r.bonificacion != null ? Number(r.bonificacion) : null;
    if (bonificacionPct != null && (isNaN(bonificacionPct) || bonificacionPct < 0 || bonificacionPct > 100)) bonificacionPct = null;
    lineas.push({
      codigo_nacional: cn,
      fecha:           fecha.toISOString().slice(0, 10),
      cantidad,
      id_recep:        String(r.id_recep),
      precio_neto:     precioNeto,
      bonificacion_pct: bonificacionPct != null ? +(bonificacionPct > 1 ? bonificacionPct / 100 : bonificacionPct).toFixed(4) : null,
    });
  }
  return lineas;
}

// Predictor de descuentos (Publicitarios, pedido directo a laboratorio) — Fase 1, 02/09/2026.
// Hermana de fetchRecepcionesDetalle(), mismo join base LineaRecep+Recep — la columna de unión
// se resuelve en vivo (colIdRecep/colIdLineaRecep), NO se asume 'IdRecep' literal: esa asunción
// ("ya probado en producción") resultó falsa contra el esquema real de farmacia jose
// ('IdRecepcion' en ambas tablas, confirmado 06/09/2026 con el error real "Invalid column name
// 'IdRecep'"). El diagnóstico 'recepciones_recientes' (más abajo) sigue con el nombre hardcodeado
// XRecep_IdRecep/IdRecep sin resolver — es una consulta manual de admin, no bloquea el sync
// automático, pero tiene el mismo riesgo pendiente de arreglar. Añade tres
// cosas nuevas que fetchRecepcionesDetalle no necesita: el importe CON impuestos (ImportePuc,
// para poder reconstruir el PUC neto vía Piva/PReq), el proveedor real de la recepción (para
// filtrar cooperativa vs directo, servidor decide con qué patrones) y el tipo de IVA/RE del
// artículo (Articu → Grupoiva → Tablaiva, join sin precedente en este fichero — ver
// comentario de riesgo en el plan: cuál de IdTipoArt/IdTipoCli/IdTipoPro es el correcto no se
// puede confirmar sin ver el esquema real de una instalación, así que si algo no resuelve se
// manda null y el servidor descarta esa línea del cálculo en vez de arriesgar un dato
// contaminado (mismo criterio que ya costó caro con "pvl", ver comentario más arriba).
// Devuelve { lineas, diagnostico } en vez de solo el array (06/09/2026, encontrado auditando
// por qué el predictor de descuentos nunca produjo ni una sola fila en producción para NINGÚN
// tenant, semanas después de desplegarlo): todos los "return []" de más abajo antes solo hacían
// log.info/log.warn LOCAL — invisible para cualquiera que no tenga el log del cliente a mano,
// exactamente el mismo punto ciego que ya causó una vez el bug real de BP_CONJARTI (ver
// diagnóstico de gp_clasificacion/CTE_CN_EFECTIVO). `diagnostico`, si no es null, se manda como
// warning durable (last_sync_warnings_detalle) desde sync.js — así el próximo sync dice EXACTAMENTE
// qué guardarraíl no se resolvió, en vez de quedar en silencio otra vez.
async function fetchRecepcionesDescuentoReal(diasAtras = 90) {
  const p = await getPool();

  // Nombre real de Recep/LineaRecep vía tablasCandidatas+resolverAtributoTabla (06/09/2026,
  // bug real encontrado en producción: farmacia jose tiene la tabla como 'LINEARECEP', no
  // 'LineaRecep' — el viejo check `sys.tables WHERE name IN ('LineaRecep')` es sensible a
  // mayúsculas/minúsculas en esta instalación y nunca la encontraba, dejando este predictor
  // (y fetchRecepcionesRecientes/fetchRecepcionesDetalle/fetchComprasMensuales, mismo patrón)
  // sin datos para esta farmacia en concreto, invisible hasta que se auditó el aviso durable
  // de ayer). Mismo mecanismo ya usado para "ListaArticu" (ver fetchListasWizard) — heurística
  // de candidatos primero, IA + persistencia en farmatic_field_map si la heurística falla.
  const tablasDisponibles = new Set((await tablasCandidatas(p, ['Recep', 'LineaRecep'])).map(r => r.name));
  const nombreRecep = await resolverAtributoTabla({
    entidad: 'RECEP', atributo: 'tabla', candidatos: ['Recep'], tablasReales: tablasDisponibles,
    descripcion: 'Tabla de Farmatic con las cabeceras de recepción/albarán de mercancía (proveedor, fecha).',
  });
  const nombreLineaRecep = await resolverAtributoTabla({
    entidad: 'LINEA_RECEP', atributo: 'tabla', candidatos: ['LineaRecep'], tablasReales: tablasDisponibles,
    descripcion: 'Tabla de Farmatic con las líneas de recepción/albarán (artículo, cantidad, importe recibido).',
  });
  if (!nombreRecep || !nombreLineaRecep) {
    log.info('fetchRecepcionesDescuentoReal omitido: Recep/LineaRecep no encontradas.');
    return { lineas: [], diagnostico: 'Predictor de descuentos: esta instalación no tiene tablas Recep/LineaRecep — recepciones no disponibles.' };
  }

  const colsLR = new Set((await p.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${nombreLineaRecep}'`
  )).recordset.map(c => String(c.COLUMN_NAME)));
  // Nombres verificados contra datos reales (11/10/2026, "Guía de Extracción de Recepciones" —
  // dataset de validación: 54 recepciones de un CN con 4 proveedores distintos, 2021-2026) —
  // van primeros en la lista de candidatos (más confianza), nunca sustituyen el resolvedor
  // dinámico: otra instalación puede seguir llamándolo distinto.
  const colCodigo = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'codigo', candidatos: ['XArt_IdArticu', 'Codigo', 'IdArticu'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep con el código nacional del artículo recibido.',
  });
  const colCantidad = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'cantidad', candidatos: ['Recibidas', 'Cantidad'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep con la cantidad de unidades REALMENTE SERVIDAS en cada línea (no las pedidas).',
  });
  // Importe (TOTAL de la línea, no unitario — trampa real documentada: una recepción de 42
  // unidades trae Importe=94,3614, no 2,2467) es la fuente de verdad del coste; ImportePuc es
  // un campo aparte que coincide con Importe/Recibidas en las líneas servidas de la muestra
  // validada, se manda como cruce/respaldo pero el coste real se calcula siempre como
  // Importe/Recibidas, nunca confiando en ImportePuc a ciegas.
  const colImporteTotal = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'importe_total', candidatos: ['Importe'],
    columnasReales: colsLR,
    descripcion: 'Columna de LineaRecep con el importe TOTAL de la línea completa (con impuestos), NO el unitario — para una línea de 42 unidades, este campo trae el importe de las 42 juntas, se divide entre las unidades servidas para obtener el coste por unidad.',
  });
  const colImportePuc = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'importe_puc', candidatos: ['ImportePuc'],
    columnasReales: colsLR,
    descripcion: 'Columna de LineaRecep con el coste UNITARIO ya calculado de esa línea (con impuestos) — campo de cruce/respaldo, el coste real se calcula como Importe/Recibidas.',
  });
  // ImportePvp (crítico): el PVP vigente EL DÍA de esa recepción, no el de hoy (Articu.Pvp) —
  // trampa real documentada: un PVP que pasó de 6,37 a 6,71€ hace que todas las líneas
  // anteriores al cambio salgan con el descuento desplazado 5,3 puntos si se usa el PVP actual.
  const colImportePvp = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'importe_pvp', candidatos: ['ImportePvp'],
    columnasReales: colsLR,
    descripcion: 'Columna de LineaRecep con el PVP unitario (con IVA) VIGENTE EN EL MOMENTO de esa recepción concreta — no el PVP actual del artículo, que puede haber cambiado desde entonces. Es la base de precio correcta para calcular el descuento de una línea histórica.',
  });
  if (!colCodigo || !colCantidad || !colImportePuc) {
    log.warn('fetchRecepcionesDescuentoReal: LineaRecep sin columnas clave (falta importe con impuestos).');
    return { lineas: [], diagnostico: 'Predictor de descuentos: LineaRecep no tiene columna resuelta de código/cantidad/importe con impuestos — recepciones no disponibles.' };
  }
  // Descuento1-4 + DtoBonif (D8/D9, 12/10/2026, best-effort — NO son la condición de la compra,
  // ver §3.4 de la guía: en parte configuración del proveedor, en parte un valor que Farmatic
  // recalcula del importe. Se extraen solo para CONTRASTAR contra el importe real — si no
  // cuadran (D9), es una marca de auditoría, nunca se usan para calcular el coste.
  const colDescuentos = await Promise.all(['Descuento1', 'Descuento2', 'Descuento3', 'Descuento4', 'DtoBonif'].map(nombre =>
    resolverAtributoColumna({
      entidad: 'LINEA_RECEP', atributo: `descuento_${nombre.toLowerCase()}`, candidatos: [nombre],
      columnasReales: colsLR, descripcion: `Columna de LineaRecep "${nombre}" — un % de descuento compuesto multiplicativamente con los demás, NO la condición real de la compra (solo para contrastar contra el importe).`,
    }).catch(() => null)
  ));
  const [colD1, colD2, colD3, colD4, colDBonif] = colDescuentos;
  // UDevolver (D11, best-effort): unidades devueltas de esa línea — "para volumen de compra"
  // (§4 de la guía), nunca para el coste unitario. Se resta de Recibidas al decidir qué canal
  // tiene más volumen (§4.2 del documento de lógica), para no contar unidades que acabaron
  // devueltas como si fueran compra real.
  const colUDevolver = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'udevolver', candidatos: ['UDevolver'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep con las unidades DEVUELTAS de esa línea (para calcular el volumen neto de compra, nunca el coste unitario).',
  }).catch(() => null);
  const colBaja = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'baja', candidatos: ['Baja'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep que marca la línea como anulada (flag/bit) — una línea de baja no debe contar.',
  }).catch(() => null);

  const colsRec = new Set((await p.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${nombreRecep}'`
  )).recordset.map(c => String(c.COLUMN_NAME)));
  const colFecha = await resolverAtributoColumna({
    entidad: 'RECEP', atributo: 'fecha', candidatos: ['Fecha', 'FechaAlbaran', 'FechaRecep'],
    columnasReales: colsRec, descripcion: 'Columna de Recep con la fecha del albarán/recepción de mercancía (sin hora, o con hora a 00:00).',
  });
  // Hora (verificado): fecha+hora COMPLETAS, es la que de verdad vale para ordenar por recencia
  // — salvo en filas migradas de otro sistema, donde trae el centinela 1900-01-01 (se detecta y
  // se cae a Fecha para esas filas, nunca se usa el centinela tal cual).
  const colHora = await resolverAtributoColumna({
    entidad: 'RECEP', atributo: 'hora', candidatos: ['Hora'],
    columnasReales: colsRec, descripcion: 'Columna de Recep con la fecha Y hora completas de la recepción (más precisa que la columna de solo fecha) — en filas migradas de otro sistema puede traer el valor centinela 1900-01-01, que no debe usarse.',
  }).catch(() => null);
  const colProvIdRecep = await resolverAtributoColumna({
    entidad: 'RECEP', atributo: 'proveedor_id', candidatos: ['XProv_IdProveedor', 'IdProveedor'],
    columnasReales: colsRec, descripcion: 'Columna de Recep con el código del proveedor/distribuidor real de esa recepción (quien vendió la mercancía, puede ser una cooperativa como Cofares o el propio laboratorio).',
  });
  if (!colFecha) {
    log.warn('fetchRecepcionesDescuentoReal: Recep sin columna de fecha.');
    return { lineas: [], diagnostico: 'Predictor de descuentos: Recep no tiene columna de fecha resuelta — recepciones no disponibles.' };
  }
  // Columna de unión resuelta, no asumida — ver comentario en fetchRecepcionesRecientes
  // (bug real 06/09/2026, confirmado en producción: farmacia jose usa 'IdRecepcion' en ambas
  // tablas, no 'IdRecep' — este era el error real "Invalid column name 'IdRecep'" que se vio
  // en el primer sync de jose con el fix de mayúsculas ya aplicado).
  const colIdRecep = await resolverAtributoColumna({
    entidad: 'RECEP', atributo: 'id', candidatos: ['IdRecep', 'IdRecepcion'],
    columnasReales: colsRec, descripcion: 'Columna de Recep con su identificador único (clave primaria de la recepción/albarán).',
  });
  const colIdLineaRecep = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'id_recep_fk', candidatos: ['IdRecep', 'IdRecepcion', 'XRecep_IdRecep'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep que referencia la recepción/albarán a la que pertenece esta línea (misma clave que el identificador de Recep, para cruzar ambas tablas).',
  });
  if (!colIdRecep || !colIdLineaRecep) {
    log.warn('fetchRecepcionesDescuentoReal: Recep/LineaRecep sin columna de identificador resoluble.');
    return { lineas: [], diagnostico: 'Predictor de descuentos: no se pudo resolver la columna de identificador de Recep/LineaRecep — recepciones no disponibles.' };
  }

  // Proveedor: mismas columnas que ya resuelve fetchProductos() para laboratorio_nombre
  // (entidad 'PROVEEDOR') — si ya se resolvió en este mismo sync, esto es un hit de caché.
  let joinProveedor = '', selProveedorNombre = 'NULL';
  if (colProvIdRecep) {
    const tablaProvR = await p.request().query(`SELECT name FROM sys.tables WHERE name = 'Proveedor'`)
      .catch(() => ({ recordset: [] }));
    if (tablaProvR.recordset.length) {
      const colsProv = new Set((await p.request().query(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'Proveedor'`
      )).recordset.map(c => String(c.COLUMN_NAME)));
      const colProvId = await resolverAtributoColumna({
        entidad: 'PROVEEDOR', atributo: 'id', candidatos: ['IdProveedor', 'IDPROVEEDOR'],
        columnasReales: colsProv, descripcion: 'Columna de Proveedor con el código de proveedor.',
      });
      const colProvNombre = await resolverAtributoColumna({
        entidad: 'PROVEEDOR', atributo: 'nombre', candidatos: ['Nombre', 'PER_NOMBRE', 'FIS_NOMBRE'],
        columnasReales: colsProv, descripcion: 'Columna de Proveedor con el nombre visible del proveedor/distribuidor.',
      });
      if (colProvId && colProvNombre) {
        joinProveedor = `LEFT JOIN Proveedor prov ON prov.${colProvId} = r.${colProvIdRecep}`;
        // Respaldo (06/09/2026, bug real confirmado en jose: 19.871 recepciones capturadas,
        // TODAS con proveedor_nombre NULL) — Proveedor puede tener varias columnas de nombre a
        // la vez (PER_NOMBRE = nombre "personal"/comercial, FIS_NOMBRE = razón social fiscal);
        // el resolver (memoria persistida, un único valor por instalación) había fijado
        // PER_NOMBRE porque coincidía primero en la heurística, pero está en blanco para todos
        // los proveedores reales de jose — nunca se detecta porque resolverAtributoColumna solo
        // comprueba que la columna EXISTE, no que tenga datos. Se prueban aquí, en cascada, las
        // demás columnas de nombre candidatas presentes en la tabla — sin coste si la primera
        // ya tiene dato real.
        const otrosCandidatosNombre = ['Nombre', 'PER_NOMBRE', 'FIS_NOMBRE'].filter(c => c !== colProvNombre && colsProv.has(c));
        const piezas = [colProvNombre, ...otrosCandidatosNombre].map(c => `NULLIF(LTRIM(RTRIM(prov.${c})), '')`);
        selProveedorNombre = piezas.length > 1 ? `COALESCE(${piezas.join(', ')})` : piezas[0];
      }
    }
  }

  // IVA/Recargo de Equivalencia — Articu.<grupoiva> → Grupoiva.Tipo → Tablaiva.<tipo_articulo>.
  // Sin precedente en este fichero: si Grupoiva/Tablaiva no existen, o alguna columna no
  // resuelve, se manda piva/preq = null por línea y el servidor descarta esa línea del
  // cálculo de dto_real (no se inventa ningún IVA por defecto).
  let joinIva = '', selPiva = 'NULL', selPreq = 'NULL', diagnosticoIva = null;
  const tablasIvaR = await p.request().query(`SELECT name FROM sys.tables WHERE name IN ('Grupoiva', 'Tablaiva')`)
    .catch(() => ({ recordset: [] }));
  const tablasIva = new Set(tablasIvaR.recordset.map(r => r.name));
  if (tablasIva.has('Grupoiva') && tablasIva.has('Tablaiva')) {
    const colsArticuIva = new Set((await p.request().query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'Articu'`
    )).recordset.map(c => String(c.COLUMN_NAME)));
    const colsGrupoiva = new Set((await p.request().query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'Grupoiva'`
    )).recordset.map(c => String(c.COLUMN_NAME)));
    const colsTablaiva = new Set((await p.request().query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'Tablaiva'`
    )).recordset.map(c => String(c.COLUMN_NAME)));

    const colArticuGrupoIva = await resolverAtributoColumna({
      entidad: 'ARTICU', atributo: 'grupo_iva', candidatos: ['XGrup_IdGrupoIva', 'IdGrupoIva'],
      columnasReales: colsArticuIva, descripcion: 'Columna de Articu con el código de grupo de IVA del artículo (FK a Grupoiva).',
    });
    const colGrupoivaId = await resolverAtributoColumna({
      entidad: 'GRUPOIVA', atributo: 'id', candidatos: ['IdGrupoIva'],
      columnasReales: colsGrupoiva, descripcion: 'Columna de Grupoiva con su código/clave primaria (la misma que referencia Articu).',
    });
    const colTablaivaTipoArt = await resolverAtributoColumna({
      entidad: 'TABLAIVA', atributo: 'tipo_articulo', candidatos: ['IdTipoArt', 'IdTipo', 'Tipo'],
      columnasReales: colsTablaiva,
      descripcion: 'Columna de Tablaiva que corresponde al tipo de IVA de ARTÍCULOS específicamente — Tablaiva puede tener columnas separadas para artículos (IdTipoArt), clientes (IdTipoCli) y proveedores (IdTipoPro); debe usarse la de artículos, nunca las otras dos.',
    });
    const colPiva = await resolverAtributoColumna({
      entidad: 'TABLAIVA', atributo: 'piva', candidatos: ['Piva', 'PIva', 'PorcentajeIva'],
      columnasReales: colsTablaiva, descripcion: 'Columna de Tablaiva con el porcentaje de IVA (float, p.ej. 4, 10, 21).',
    });
    const colPreq = await resolverAtributoColumna({
      entidad: 'TABLAIVA', atributo: 'preq', candidatos: ['PReq', 'PRecargo', 'RecargoEquivalencia'],
      columnasReales: colsTablaiva, descripcion: 'Columna de Tablaiva con el porcentaje de recargo de equivalencia (float, p.ej. 0.5, 1.75, 5.2).',
    });

    if (colArticuGrupoIva && colGrupoivaId && colTablaivaTipoArt && colPiva && colPreq) {
      // BUG real (08/09/2026, encontrado auditando con datos reales de farmacia jose por qué
      // piva/preq salía NULL en el 100% de las líneas de las 5 farmacias, en TODOS los canales,
      // no solo receta — el intento de arreglo del 07/09 con LTRIM/RTRIM era inofensivo pero no
      // tocaba la causa real, comprobado con valores reales sin ningún relleno de espacios):
      // Grupoiva.Tipo vale 'A'/'C'/'P' (Artículo/Cliente/Proveedor — a qué tabla de Tablaiva
      // pertenece cada IVA), NUNCA los códigos '01'/'02'/'03'/'04' de Tablaiva.IdTipoArt — son
      // dominios de valores completamente distintos, el JOIN contra gi.Tipo no podía matchear
      // JAMÁS. El código real que sí coincide 1:1 con Tablaiva.IdTipoArt es Grupoiva.IdGrupoIva
      // (confirmado con 3 casos reales de jose: '01'→Exento/0%, '02'→4% IVA, '04'→21% IVA) — el
      // propio Tipo de Grupoiva ya sirvió para resolver qué columna de Tablaiva usar (IdTipoArt,
      // vía colTablaivaTipoArt más abajo), no hace falta cruzarlo de nuevo aquí.
      joinIva = `
        LEFT JOIN Grupoiva gi ON LTRIM(RTRIM(gi.${colGrupoivaId})) = LTRIM(RTRIM(a.${colArticuGrupoIva}))
        LEFT JOIN Tablaiva ti ON LTRIM(RTRIM(ti.${colTablaivaTipoArt})) = LTRIM(RTRIM(gi.${colGrupoivaId}))`;
      selPiva = `ti.${colPiva}`;
      selPreq = `ti.${colPreq}`;
    } else {
      log.warn('fetchRecepcionesDescuentoReal: join Articu→Grupoiva→Tablaiva no resoluble, se omite IVA/RE (piva/preq null).');
      diagnosticoIva = 'Predictor de descuentos: no se pudo resolver el cruce Articu→Grupoiva→Tablaiva — todas las recepciones se mandan sin IVA/RE, así que el servidor las descarta (motivo "sin_iva") en vez de calcular el descuento real.';
    }
  } else {
    // Llegados aquí, Recep/LineaRecep YA están confirmadas (si no, la función ya habría
    // devuelto arriba) — este `else` es simplemente "no hay Grupoiva/Tablaiva en absoluto".
    // (06/09/2026: esta rama referenciaba una variable `existe` que dejó de existir tras el
    // refactor de tablasCandidatas/resolverAtributoTabla del mismo día — ReferenceError real
    // en cualquier instalación sin Grupoiva/Tablaiva, encontrado en auditoría posterior.)
    diagnosticoIva = 'Predictor de descuentos: esta instalación no tiene tablas Grupoiva/Tablaiva — todas las recepciones se mandan sin IVA/RE, así que el servidor las descarta (motivo "sin_iva").';
  }

  // laboratorio/n_laboratorios/codigos_dto (11/10/2026, documento "XestFarma — Lógica de
  // compra, parte 1"): el servidor ya usaba esta tabla para Receta vía calcularCanalNoOptimo
  // (los datos crudos ya llegaban, solo se descartaban para el predictor de Publicitarios) —
  // estos 3 campos son lo que le falta para clasificar el CANAL por la FORMA de la recepción
  // (§1.2: nº de laboratorios distintos en el MISMO albarán, partición por id_recep — "el
  // proveedor no dice el canal") en vez de por el nombre del proveedor.
  // codigos_dto (regla 1, "ZDTR" marca tránsfer) NO es una columna de LineaRecep que adivinar:
  // la "Guía de Extracción de Recepciones" (D15) lo define como la concatenación de
  // Fedicom_Descuento.tipo, alcanzable solo vía el albarán electrónico (LineaRecepAE →
  // Fedicom_LineaAlbaran → Fedicom_Descuento). Esa cadena de tablas no está implementada
  // (deliberado, igual que el resto de la familia Fedicom: la propia muestra validada del
  // documento tiene LineaRecepAE.NumeroAlbaran NULL en el 100% de las líneas reales, así que
  // la regla 1 no dispararía en esa instalación ni implementándolo). Se manda NULL siempre y
  // esa regla simplemente nunca dispara, cae a la regla 2 (la que de verdad decide). Importante:
  // NO usar resolverAtributoColumna aquí — al no existir columna real que resuelva esto, su
  // fallback por IA recibiría una descripción inventada y podría fijar para siempre (vía
  // farmatic_field_map) una columna real pero semánticamente ajena.
  const selCodigosDto = `NULL`;

  const fechaLim = new Date();
  fechaLim.setDate(fechaLim.getDate() - diasAtras);
  const fechaISO = fechaLim.toISOString().slice(0, 10);

  // Fecha real de ordenación (verificado): Hora trae fecha+hora completas y es la que vale,
  // salvo en filas migradas (centinela 1900-01-01) — ahí se cae a Fecha. Si no hay columna Hora
  // resuelta, Fecha sola (puede venir a 00:00, pero sigue siendo correcta para filtrar/ordenar
  // por día).
  const selFechaReal = colHora
    ? `CASE WHEN r.${colHora} > '1901-01-01' THEN r.${colHora} ELSE r.${colFecha} END`
    : `r.${colFecha}`;
  const selImporteTotal = colImporteTotal ? `lr.${colImporteTotal}` : `NULL`;
  const selImportePvp = colImportePvp ? `lr.${colImportePvp}` : `NULL`;
  const selD1 = colD1 ? `lr.${colD1}` : `NULL`;
  const selD2 = colD2 ? `lr.${colD2}` : `NULL`;
  const selD3 = colD3 ? `lr.${colD3}` : `NULL`;
  const selD4 = colD4 ? `lr.${colD4}` : `NULL`;
  const selDBonif = colDBonif ? `lr.${colDBonif}` : `NULL`;
  const selUDevolver = colUDevolver ? `lr.${colUDevolver}` : `NULL`;
  // Baja/proveedor '8888' (verificado, §5 de la guía de extracción): línea anulada o histórico
  // migrado de otro sistema — sin importe real que inferir, se descartan en origen.
  const whereBaja = colBaja ? `AND ISNULL(lr.${colBaja}, 0) = 0` : ``;
  const whereNoMigrado = colProvIdRecep ? `AND LTRIM(RTRIM(r.${colProvIdRecep})) <> '8888'` : ``;
  // Importe > 0 (releído con más cuidado, 12/10/2026: la consulta VALIDADA del §9, Q2, usa
  // "AND l.Importe > 0" estricto — más estrecho que la frase de prosa del §5, "Importe = 0 con
  // Recibidas > 0", que no menciona negativos. Se seguro usar Q2, que el propio documento dice
  // que está "probada sobre SQL Server": excluye tanto 0 (regalo/error) como negativos
  // (devolución/abono reflejado como importe negativo en la misma línea, nunca visto en la
  // muestra pero tampoco un coste real). Importe NULL se deja pasar igual — el servidor cae a
  // importe_puc cuando no hay total.
  const whereImporteTotal = colImporteTotal ? `AND (lr.${colImporteTotal} IS NULL OR lr.${colImporteTotal} > 0)` : ``;

  let diagnosticoQuery = null
  const result = await p.request()
    .input('fecha', sql.Date, fechaISO)
    .query(`
      SELECT
        LTRIM(RTRIM(lr.${colCodigo})) AS codigo_nacional,
        ${selFechaReal}                AS fecha,
        lr.${colCantidad}             AS cantidad,
        lr.${colImportePuc}           AS importe_puc,
        ${selImporteTotal}            AS importe_total,
        ${selImportePvp}              AS importe_pvp,
        ${selD1} AS d1, ${selD2} AS d2, ${selD3} AS d3, ${selD4} AS d4, ${selDBonif} AS dbonif,
        ${selUDevolver} AS udevolver,
        ${selPiva}                    AS piva,
        ${selPreq}                    AS preq,
        ${selProveedorNombre}         AS proveedor_nombre,
        r.${colIdRecep}               AS id_recep,
        LTRIM(RTRIM(a.Laboratorio))   AS laboratorio,
        ${selCodigosDto}              AS codigos_dto,
        -- SQL Server no permite DISTINCT dentro de un agregado usado con OVER() (error real
        -- "Use of DISTINCT is not allowed with the OVER clause", 19/10/2026) — subconsulta
        -- correlacionada por id_recep en su lugar. Sin los filtros de Baja/importe/cantidad de
        -- la consulta principal a propósito: n_laboratorios describe la FORMA real del albarán
        -- completo (§1.2, "Lógica de compra" parte 1), no solo de las líneas que pasan el
        -- filtro de calidad para el coste.
        (SELECT COUNT(DISTINCT LTRIM(RTRIM(a2.Laboratorio)))
           FROM ${nombreLineaRecep} lr2
           INNER JOIN Articu a2 ON LTRIM(RTRIM(a2.IdArticu)) = LTRIM(RTRIM(lr2.${colCodigo}))
          WHERE lr2.${colIdLineaRecep} = r.${colIdRecep}) AS n_laboratorios
      FROM ${nombreLineaRecep} lr
      INNER JOIN ${nombreRecep} r ON lr.${colIdLineaRecep} = r.${colIdRecep}
      INNER JOIN Articu a ON LTRIM(RTRIM(a.IdArticu)) = LTRIM(RTRIM(lr.${colCodigo}))
      ${joinProveedor}
      ${joinIva}
      WHERE r.${colFecha} >= @fecha
        AND lr.${colCantidad} > 0
        AND lr.${colCodigo} IS NOT NULL
        ${whereBaja}
        ${whereNoMigrado}
        ${whereImporteTotal}
    `).catch(err => {
      log.warn('fetchRecepcionesDescuentoReal falló:', err.message);
      diagnosticoQuery = `Predictor de descuentos: la consulta de recepciones falló — ${err.message}`;
      return { recordset: [] };
    });

  // Control de filas descartadas (§5/Q3 de la guía de extracción: "el extractor no puede dejar
  // caer filas en silencio") — los filtros de arriba (Baja, '8888', Importe<=0) descartan en el
  // propio WHERE sin contar nada; esta segunda consulta, barata y best-effort, cuenta por
  // motivo dentro de la MISMA ventana para poder avisar si un volumen grande se está
  // perdiendo. No bloquea nada si falla.
  let diagnosticoDescartes = null;
  if (colBaja) {
    const motivoCase = `CASE
        WHEN ${colProvIdRecep ? `LTRIM(RTRIM(r.${colProvIdRecep})) = '8888'` : `0=1`} THEN 'HISTORICO MIGRADO'
        WHEN ISNULL(lr.${colBaja},0) <> 0 THEN 'LINEA DE BAJA'
        WHEN lr.${colCantidad} = 0 THEN 'FALTA (SIN SERVIR)'
        ${colImporteTotal ? `WHEN lr.${colImporteTotal} <= 0 THEN 'IMPORTE <= 0'` : ``}
        ELSE 'VALIDA' END`;
    const descartesR = await p.request()
      .input('fecha2', sql.Date, fechaISO)
      .query(`
        SELECT ${motivoCase} AS motivo, COUNT(*) AS lineas
          FROM ${nombreLineaRecep} lr
          INNER JOIN ${nombreRecep} r ON lr.${colIdLineaRecep} = r.${colIdRecep}
         WHERE r.${colFecha} >= @fecha2
         GROUP BY ${motivoCase}
      `).catch(() => ({ recordset: [] }));
    const descartes = descartesR.recordset.filter(d => d.motivo !== 'VALIDA' && Number(d.lineas) > 0);
    if (descartes.length) {
      diagnosticoDescartes = `Predictor de descuentos: líneas descartadas en origen — ${descartes.map(d => `${d.motivo}: ${d.lineas}`).join(', ')}.`;
    }
  }

  const lineas = [];
  for (const r of result.recordset) {
    const cn = String(r.codigo_nacional).trim();
    if (!cn || !/^\d{5,}$/.test(cn)) continue;
    const fecha = new Date(r.fecha);
    if (isNaN(fecha.getTime())) continue;
    const cantidad = Number(r.cantidad);
    if (isNaN(cantidad) || cantidad <= 0) continue;
    const importePuc = r.importe_puc != null ? Number(r.importe_puc) : null;
    if (importePuc == null || isNaN(importePuc) || importePuc <= 0) continue;
    const piva = r.piva != null && !isNaN(Number(r.piva)) ? Number(r.piva) : null;
    const preq = r.preq != null && !isNaN(Number(r.preq)) ? Number(r.preq) : null;
    // importe_total/importe_pvp (verificado, guía de extracción 11/10/2026): el coste real se
    // calcula SIEMPRE como importe_total/cantidad (nunca confiando en importe_puc a ciegas), y
    // importe_pvp es el PVP del DÍA de la recepción — crítico para no desplazar el descuento de
    // líneas históricas cuando el PVP ya cambió desde entonces. Ambos opcionales (si la columna
    // no resolvió en esta instalación, se manda null y el servidor cae a importe_puc/PVP actual
    // como antes).
    const importeTotal = r.importe_total != null && !isNaN(Number(r.importe_total)) ? Number(r.importe_total) : null;
    const importePvp = r.importe_pvp != null && !isNaN(Number(r.importe_pvp)) ? Number(r.importe_pvp) : null;
    // D8/D9 (best-effort): descuentos declarados, solo para que el servidor contraste contra el
    // importe real — nunca para calcular el coste (ver comentario en la resolución de columnas).
    const numOrNull = v => v != null && !isNaN(Number(v)) ? Number(v) : null;
    lineas.push({
      cn,
      fecha: fecha.toISOString().slice(0, 10),
      cantidad,
      importe_puc: +importePuc.toFixed(4),
      importe_total: importeTotal != null ? +importeTotal.toFixed(4) : null,
      importe_pvp: importePvp != null ? +importePvp.toFixed(4) : null,
      d1: numOrNull(r.d1), d2: numOrNull(r.d2), d3: numOrNull(r.d3), d4: numOrNull(r.d4), dbonif: numOrNull(r.dbonif),
      udevolver: numOrNull(r.udevolver),
      piva,
      preq,
      proveedor_nombre: r.proveedor_nombre ? String(r.proveedor_nombre).trim() : null,
      id_recep: String(r.id_recep),
      laboratorio: r.laboratorio ? String(r.laboratorio).trim() : null,
      codigos_dto: r.codigos_dto ? String(r.codigos_dto).trim() : null,
      n_laboratorios: Number(r.n_laboratorios) || 1,
    });
  }
  log.info(`fetchRecepcionesDescuentoReal: ${lineas.length} líneas de recepción (${diasAtras} días)`);
  // diagnosticoQuery (la consulta falló del todo) manda solo, es lo más grave. Si no, se
  // combinan diagnosticoIva (recepciones sí llegan pero sin IVA, se descartarán en el servidor)
  // y, si encima no llegó NINGUNA línea, una nota de "0 líneas" — puede ser normal (sin compra
  // directa reciente) pero también la única pista visible de un problema de fecha/columna que
  // los guardarraíles de arriba no detectaron.
  const notas = []
  if (diagnosticoQuery) notas.push(diagnosticoQuery)
  else {
    if (diagnosticoIva) notas.push(diagnosticoIva)
    if (diagnosticoDescartes) notas.push(diagnosticoDescartes)
    if (lineas.length === 0) notas.push(`Predictor de descuentos: 0 líneas de recepción en los últimos ${diasAtras} días (puede ser normal si no ha habido pedido directo reciente).`)
  }
  // _4DB_CAT_Historico (12/10/2026, §6.2 de la guía de extracción): condición de Cofares
  // VIGENTE en el momento de una compra PASADA — _4DB_CAT_Models es una foto de HOY y se
  // sobrescribe, así que para contrastar una recepción de hace meses hace falta esta tabla
  // histórica. Se pide solo para los CN que aparecen en este lote (no todo el catálogo). Si la
  // tabla no existe, o no resuelve columnas, se manda vacío y el servidor sigue con su
  // simplificación actual (COOPERATIVA respaldada solo si es Cofares, sin contraste numérico).
  const cnsDelLote = [...new Set(lineas.map(l => l.cn))];
  const historico4db = await fetch4DBHistoricoPorCns(p, cnsDelLote);

  return { lineas, historico4db, diagnostico: notas.length ? notas.join(' ') : null };
}

// _4DB_CAT_Historico: condición de Cofares vigente en una fecha pasada (PvfCli = neto previsto
// en el momento del pedido, OrderCode = modelo aplicado) — a diferencia de _4DB_CAT_Models/
// _4DB_CAT_CatalogoArt (fetch4DBDescuentos, una foto de HOY), esta tabla conserva histórico.
// Nombres de columna no confirmados más allá de PvfCli/OrderCode (la guía de extracción remite
// al documento anterior, ERPs_y_Mayoristas.docx, que no está disponible aquí) — resolución
// dinámica igual que el resto del fichero, nunca se asume nada sin comprobarlo. Los campos
// numéricos de estas tablas vienen como texto con coma decimal (verificado, §6.2): se
// normalizan con REPLACE antes de convertir.
async function fetch4DBHistoricoPorCns(p, cns) {
  if (!cns.length) return [];
  const cnsValidos = cns.filter(c => /^\d{5,}$/.test(c));
  if (!cnsValidos.length) return [];
  const tabla = await p.request().query(`SELECT name FROM sys.tables WHERE name = '_4DB_CAT_Historico'`).catch(() => ({ recordset: [] }));
  if (!tabla.recordset.length) return [];
  const cols = new Set((await p.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '_4DB_CAT_Historico'`
  )).recordset.map(c => String(c.COLUMN_NAME)));
  const colCn = await resolverAtributoColumna({
    entidad: '4DB_HISTORICO', atributo: 'codigo', candidatos: ['codigonacional', 'CodigoNacional'],
    columnasReales: cols, descripcion: 'Columna de _4DB_CAT_Historico con el código nacional del artículo.',
  }).catch(() => null);
  const colFecha = await resolverAtributoColumna({
    entidad: '4DB_HISTORICO', atributo: 'fecha', candidatos: ['Fecha', 'FechaCatalogo', 'FechaActualizacion'],
    columnasReales: cols, descripcion: 'Columna de _4DB_CAT_Historico con la fecha de esa foto histórica del catálogo (para saber qué condición regía en una fecha pasada).',
  }).catch(() => null);
  const colPvfCli = await resolverAtributoColumna({
    entidad: '4DB_HISTORICO', atributo: 'pvf_cli', candidatos: ['PvfCli'],
    columnasReales: cols, descripcion: 'Columna de _4DB_CAT_Historico con el neto previsto (PVF) vigente en el momento de ese pedido — numérico, pero puede venir como texto con coma decimal.',
  }).catch(() => null);
  if (!colCn || !colFecha || !colPvfCli) {
    log.warn('fetch4DBHistoricoPorCns: _4DB_CAT_Historico sin columnas clave resueltas (código/fecha/PvfCli).');
    return [];
  }
  const colOrderCode = await resolverAtributoColumna({
    entidad: '4DB_HISTORICO', atributo: 'order_code', candidatos: ['OrderCode'],
    columnasReales: cols, descripcion: 'Columna de _4DB_CAT_Historico con el modelo/condición de Cofares aplicada en ese pedido.',
  }).catch(() => null);
  const selOrderCode = colOrderCode ? `, LTRIM(RTRIM(CAST(h.${colOrderCode} AS VARCHAR(50)))) AS order_code` : '';
  // D1 (§4 de la guía de extracción, "Necesario en... los catálogos _4DB_*"): el código en
  // estas tablas puede venir como EAN-13 (empieza por 847 → quitar los 6 primeros dígitos y
  // los últimos, SUBSTRING 7,6) o con 7 dígitos (LEFT 6) en vez de los 6 que ya trae LINEARECEP
  // — sin esto, el cruce con las recepciones (normalizadas a 6) nunca encontraría nada en una
  // instalación donde el catálogo 4DB usa EAN, dejando el contraste con _4DB_CAT_Historico
  // silenciosamente vacío. Se normaliza en el WHERE (para que el filtro encuentre las filas) y
  // en el SELECT (para que el cn devuelto ya venga comparable).
  const normCn = `CASE
      WHEN LEN(LTRIM(RTRIM(CAST(h.${colCn} AS VARCHAR(20))))) = 13 AND LEFT(LTRIM(RTRIM(CAST(h.${colCn} AS VARCHAR(20)))), 3) = '847'
        THEN SUBSTRING(LTRIM(RTRIM(CAST(h.${colCn} AS VARCHAR(20)))), 7, 6)
      ELSE LEFT(LTRIM(RTRIM(CAST(h.${colCn} AS VARCHAR(20)))), 6)
    END`;
  // Lotes de 500 CNs: el CASE de normalización se evalúa UNA vez por fila en SELECT y OTRA
  // en el WHERE, multiplicado por N elementos del IN(). Con miles de CNs SQL Server dispara
  // "expression services limit" (caso real en jose 05/12/2026). 500 va bien en pruebas y
  // sigue siendo barato en nº de queries (3-4 lotes típicos).
  const LOTE_4DB = 500;
  const salida = [];
  for (let i = 0; i < cnsValidos.length; i += LOTE_4DB) {
    const lote = cnsValidos.slice(i, i + LOTE_4DB);
    const cnsIn = lote.map(c => `'${c}'`).join(',');
    const result = await p.request().query(`
      SELECT ${normCn} AS cn,
             h.${colFecha} AS fecha,
             CAST(REPLACE(CAST(h.${colPvfCli} AS VARCHAR(20)), ',', '.') AS decimal(10,3)) AS pvf_cli
             ${selOrderCode}
      FROM _4DB_CAT_Historico h
      WHERE ${normCn} IN (${cnsIn})
    `).catch(err => {
      log.warn(`fetch4DBHistoricoPorCns lote ${Math.floor(i/LOTE_4DB)+1} falló:`, err.message);
      return { recordset: [] };
    });
    for (const r of result.recordset) salida.push(r);
  }
  return salida
    .map(r => ({
      cn: String(r.cn).trim(),
      fecha: r.fecha ? new Date(r.fecha).toISOString().slice(0, 10) : null,
      pvf_cli: r.pvf_cli != null && !isNaN(Number(r.pvf_cli)) ? +Number(r.pvf_cli).toFixed(4) : null,
      order_code: r.order_code ? String(r.order_code).trim() : null,
    }))
    .filter(r => r.fecha && r.pvf_cli != null && r.pvf_cli > 0);
}

// Hermana de fetchRecepcionesRecientes()/fetchRecepcionesDetalle(): aquella colapsa a una
// fila por CN (precio más reciente) y esta manda el detalle línea a línea de los últimos 45
// días (para cerrar fases de pedido) — ninguna de las dos sirve para saber "cuánto se recibió
// de este CN cada mes durante los últimos 2 años", que es lo que necesita la reconstrucción
// histórica de favorito (sección 5 del documento de instrucciones, punto 29b: "la recepción
// confirma"). Esta función SÍ agrega por mes, igual que fetchVentasMensuales con las ventas —
// mismo detector de columnas ya resuelto para Recep/LineaRecep, ventana por defecto de 24
// meses (Farmatic puede no conservar tanto; si no lo tiene, simplemente salen menos filas).
async function fetchComprasMensuales(mesesAtras = 24) {
  const p = await getPool();

  // Mismo bug real que fetchRecepcionesRecientes/fetchRecepcionesDetalle/
  // fetchRecepcionesDescuentoReal (06/09/2026) — ver comentario ahí.
  const tablasDisponibles = new Set((await tablasCandidatas(p, ['Recep', 'LineaRecep'])).map(r => r.name));
  const nombreRecep = await resolverAtributoTabla({
    entidad: 'RECEP', atributo: 'tabla', candidatos: ['Recep'], tablasReales: tablasDisponibles,
    descripcion: 'Tabla de Farmatic con las cabeceras de recepción/albarán de mercancía (proveedor, fecha).',
  });
  const nombreLineaRecep = await resolverAtributoTabla({
    entidad: 'LINEA_RECEP', atributo: 'tabla', candidatos: ['LineaRecep'], tablasReales: tablasDisponibles,
    descripcion: 'Tabla de Farmatic con las líneas de recepción/albarán (artículo, cantidad, importe recibido).',
  });
  if (!nombreRecep || !nombreLineaRecep) {
    log.warn('Tablas Recep/LineaRecep no encontradas (compras mensuales).');
    return [];
  }

  const colsR = await p.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${nombreLineaRecep}'`
  );
  const colsLR = new Set(colsR.recordset.map(c => String(c.COLUMN_NAME)));
  const colCodigo = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'codigo', candidatos: ['Codigo', 'IdArticu'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep con el código nacional o identificador del artículo recibido en cada línea de recepción/albarán.',
  });
  const colCantidad = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'cantidad', candidatos: ['Cantidad'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep con la cantidad de unidades recibidas en cada línea.',
  });
  if (!colCodigo || !colCantidad) {
    log.warn('LineaRecep sin columnas clave (compras mensuales)');
    return [];
  }

  const colsR2 = await p.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${nombreRecep}'`
  );
  const colsRec  = new Set(colsR2.recordset.map(c => String(c.COLUMN_NAME)));
  const colFecha = await resolverAtributoColumna({
    entidad: 'RECEP', atributo: 'fecha', candidatos: ['FechaAlbaran', 'Fecha', 'FechaRecep'],
    columnasReales: colsRec, descripcion: 'Columna de Recep con la fecha del albarán/recepción de mercancía.',
  });
  if (!colFecha) { log.warn('Recep sin columna de fecha (compras mensuales).'); return []; }

  // Columna de unión resuelta, no asumida — ver comentario en fetchRecepcionesRecientes
  // (bug real 06/09/2026, farmacia jose usa 'IdRecepcion' en ambas tablas, no 'IdRecep').
  const colIdRecep = await resolverAtributoColumna({
    entidad: 'RECEP', atributo: 'id', candidatos: ['IdRecep', 'IdRecepcion'],
    columnasReales: colsRec, descripcion: 'Columna de Recep con su identificador único (clave primaria de la recepción/albarán).',
  });
  const colIdLineaRecep = await resolverAtributoColumna({
    entidad: 'LINEA_RECEP', atributo: 'id_recep_fk', candidatos: ['IdRecep', 'IdRecepcion', 'XRecep_IdRecep'],
    columnasReales: colsLR, descripcion: 'Columna de LineaRecep que referencia la recepción/albarán a la que pertenece esta línea (misma clave que el identificador de Recep, para cruzar ambas tablas).',
  });
  if (!colIdRecep || !colIdLineaRecep) { log.warn('Recep/LineaRecep sin columna de identificador resoluble (compras mensuales).'); return []; }

  const fechaLim = new Date();
  fechaLim.setMonth(fechaLim.getMonth() - mesesAtras);
  const fechaISO = fechaLim.toISOString().slice(0, 10);

  const result = await p.request()
    .input('fecha', sql.Date, fechaISO)
    .query(`
      SELECT
        LTRIM(RTRIM(lr.${colCodigo})) AS codigo_nacional,
        YEAR(r.${colFecha})           AS anio,
        MONTH(r.${colFecha})          AS mes,
        SUM(lr.${colCantidad})        AS unidades
      FROM ${nombreLineaRecep} lr
      INNER JOIN ${nombreRecep} r ON lr.${colIdLineaRecep} = r.${colIdRecep}
      WHERE r.${colFecha} >= @fecha
        AND lr.${colCantidad} > 0
        AND lr.${colCodigo} IS NOT NULL
      GROUP BY LTRIM(RTRIM(lr.${colCodigo})), YEAR(r.${colFecha}), MONTH(r.${colFecha})
    `).catch(err => { log.warn('fetchComprasMensuales falló:', err.message); return { recordset: [] }; });

  const anioActual = new Date().getFullYear();
  return result.recordset.map(r => ({
    codigo_nacional: String(r.codigo_nacional).trim(),
    anio:            Number(r.anio),
    mes:             Number(r.mes),
    unidades:        Math.round(Number(r.unidades) || 0),
  })).filter(c =>
    c.unidades > 0 && c.mes >= 1 && c.mes <= 12 &&
    c.anio >= 2000 && c.anio <= anioActual + 1 &&
    /^\d{5,}$/.test(c.codigo_nacional)
  );
}

async function verificarTablas() {
  const p   = await getPool();
  const cdb = CONSEJO_DB();
  const tablasFarmatic = ['Articu', 'GeneArti', 'LineaVenta', 'Venta'];
  const tablasConsejo  = ['BP_CONJARTI', 'BP_CONJUNTOS'];
  const rFarmatic = await p.request().query(
    `SELECT name FROM sys.tables WHERE name IN (${tablasFarmatic.map(t => `'${t}'`).join(',')})`
  );
  const rConsejo = await p.request().query(
    `SELECT name FROM ${cdb}.sys.tables WHERE name IN (${tablasConsejo.map(t => `'${t}'`).join(',')})`
  ).catch(() => ({ recordset: [] }));
  const fnd = rFarmatic.recordset.map(r => r.name);
  const fnc = rConsejo.recordset.map(r => r.name);
  return {
    farmatic: { ok: tablasFarmatic.every(t => fnd.includes(t)), encontradas: fnd, faltan: tablasFarmatic.filter(t => !fnd.includes(t)) },
    consejo:  { ok: tablasConsejo.every(t => fnc.includes(t)),  encontradas: fnc, faltan: tablasConsejo.filter(t => !fnc.includes(t)) },
  };
}

async function fetch4DBDescuentos(modeloReceta) {
  const p = await getPool();
  const tablas = await p.request().query(
    `SELECT name FROM sys.tables WHERE name IN ('_4DB_CAT_CatalogoArt', '_4DB_CAT_Models')`
  );
  const existe = new Set(tablas.recordset.map(r => r.name));
  if (!existe.has('_4DB_CAT_CatalogoArt') || !existe.has('_4DB_CAT_Models')) {
    log.warn('Tablas 4DB no encontradas.');
    return { registros: [], modelos: [] };
  }
  const catR = await p.request().query(`SELECT MAX(catalogo) AS cat FROM _4DB_CAT_CatalogoArt`);
  const catalogo = catR.recordset[0]?.cat;
  if (!catalogo) { log.warn('Catálogo 4DB vacío.'); return { registros: [], modelos: [] }; }
  log.info(`4DB: catálogo ${catalogo}`);

  // Diagnóstico (07/09/2026, Auxi Marbella): 'COFARES DIRECTO' es un literal fijo — el nombre
  // real de _4DB_CAT_Models.nombre en la instalación de jose, donde el match funciona bien
  // (~29% de genéricos con dto>0 vía 4DB). En Auxi Marbella, laboratorios con Selección
  // Genéricos real confirmada (CINFA/TEVA/NORMON/KERN, dto real del 30-60% visto vía
  // LineaRecep) no encuentran NADA por 4DB salvo un laboratorio suelto — indicio fuerte de que
  // esta instalación usa otro nombre de modelo para el mismo programa. Se reportan los nombres
  // reales disponibles en este catálogo (con cuántas filas tiene cada uno) para confirmarlo sin
  // depender del log local antes de tocar el filtro a ciegas.
  let modelos = [];
  try {
    const modelosR = await p.request()
      .input('catalogo', sql.Int, catalogo)
      .query(`SELECT nombre, COUNT(*) AS filas FROM _4DB_CAT_Models WHERE catalogo = @catalogo GROUP BY nombre ORDER BY COUNT(*) DESC`);
    modelos = modelosR.recordset.map(r => ({ nombre: r.nombre, filas: r.filas }));
  } catch (e) {
    log.warn('4DB: no se pudo listar los modelos disponibles:', e.message);
  }

  // NEXO (07/09/2026, confirmado con datos reales de Auxi Marbella vía el diagnóstico de
  // arriba): 'COFARES DIRECTO' no es el único modelo real de descuento genérico en
  // _4DB_CAT_Models — 'NEXO' es un programa de Cofares distinto y ya conocido (PVF + descuento
  // de nexo, ver tipo MejorCanal/COFARES_NEXO en nextfarma-api, hasta ahora sin ningún dato
  // real detrás) que en esta instalación concreta es el DOMINANTE (13.446 filas de NEXO frente
  // a solo 633 de COFARES DIRECTO) — los laboratorios de Selección Genéricos real (CINFA/TEVA/
  // NORMON/KERN) que no aparecían por COFARES DIRECTO están aquí. Se leen ambos modelos por
  // separado (no se mezclan/priorizan aquí — cada uno es un canal de compra distinto con su
  // propia fórmula de precio, PVL vs PVF) y se manda dto_nexo aparte para que el servidor
  // decida, igual que ya hace con pcDirecto/ccPct en calcMU.
  //
  // modeloReceta (07/09/2026, Rincon Abaurre): 'COFARES DIRECTO' era un literal fijo aquí
  // mismo — cada instalación nueva con un nombre de modelo distinto exigía subir versión del
  // agente para poder leerlo. Ahora es un parámetro (config del tenant, ver
  // farmatic_4db_modelo_receta en nextfarma-api, leída en sync.js vía obtenerConfigSync) con
  // 'COFARES DIRECTO' como valor por defecto — mismo comportamiento de siempre para cualquier
  // tenant sin configurar explícitamente.
  // Predicción fiel a la guía de extracción validada en El Carmen (29/09/2026, septiembre 2026,
  // 6.649 líneas de albarán): por CN+modelo se queda con la fila de MENOR discountBaseUnits (el
  // escalón que SIEMPRE se alcanza, sin importar cuánto se pida) y, si hay empate, la de menor
  // prioridad — nunca el descuento MÁXIMO sin más, que antes podía no ser alcanzable. `pvf` de
  // Models ya es el neto previsto, no hace falta recalcularlo desde el descuento. `discount=0,001`
  // se conserva tal cual (marca propia en el acuerdo, sin descuento real, pero SÍ pertenece al
  // modelo — cuenta para Más Cofares). margenEsp='M' del catálogo viaja aparte, más fiable que la
  // regla de PVP>143,05€ que usa el servidor (columna de texto: 'M' o espacio, no se puede tratar
  // como número).
  const result = await p.request()
    .input('catalogo', sql.Int, catalogo)
    .input('modeloReceta', sql.VarChar, modeloReceta || 'COFARES DIRECTO')
    .query(`
      SELECT
        LTRIM(RTRIM(CAST(cat.codigoNacional AS VARCHAR))) AS cn,
        cat.pvl,
        RTRIM(cat.margenEsp) AS margen_esp,
        cd.discount AS dto_cofares, cd.pvf AS pvf_cofares,
        nx.discount AS dto_nexo,    nx.pvf AS pvf_nexo
      FROM _4DB_CAT_CatalogoArt cat
      LEFT JOIN (
        SELECT m.codigonacional, m.discount, m.pvf,
               ROW_NUMBER() OVER (PARTITION BY m.codigonacional ORDER BY m.discountBaseUnits ASC, m.prioridad ASC) AS rn
        FROM _4DB_CAT_Models m
        WHERE m.catalogo = @catalogo AND m.nombre = @modeloReceta
      ) cd ON cd.codigonacional = cat.codigoNacional AND cd.rn = 1
      LEFT JOIN (
        -- pvf real del propio modelo NEXO (no cat.pvl) — Nexo es PVF + descuento, un canal de
        -- compra distinto con precio base propio, no el PVL de la ficha general del artículo.
        SELECT m.codigonacional, m.discount, m.pvf,
               ROW_NUMBER() OVER (PARTITION BY m.codigonacional ORDER BY m.discountBaseUnits ASC, m.prioridad ASC) AS rn
        FROM _4DB_CAT_Models m
        WHERE m.catalogo = @catalogo AND m.nombre = 'NEXO'
      ) nx ON nx.codigonacional = cat.codigoNacional AND nx.rn = 1
      WHERE cat.catalogo = @catalogo AND cat.iva = 'S'
    `);

  const normalizaDto = v => {
    if (v == null) return null;
    const n = +Number(v);
    if (n <= 0) return 0;
    // 4DB can store as % (5) or decimal (0.05) — normalize to decimal
    return n > 1 ? +(n / 100).toFixed(4) : +n.toFixed(4);
  };

  const registros = result.recordset.map(r => ({
    codigo_nacional: String(r.cn).trim(),
    pvl_4db:         r.pvl != null ? +Number(r.pvl).toFixed(4) : null,
    cofares_directo: r.dto_cofares != null,
    dto_pct:         normalizaDto(r.dto_cofares) || 0,
    // pvf del modelo Directo — el neto previsto ya resuelto por Cofares, sin recalcular (guía,
    // sección 2 "Reglas de predicción"). Server decide si lo usa o sigue derivando de pvl×dto.
    pvf_directo:     r.pvf_cofares != null ? +Number(r.pvf_cofares).toFixed(4) : null,
    dto_nexo:        normalizaDto(r.dto_nexo),
    pvf_nexo:        r.pvf_nexo != null ? +Number(r.pvf_nexo).toFixed(4) : null,
    // true solo si el catálogo trae 'M' de verdad (columna de texto, nunca vacío/espacio) — más
    // fiable que la regla de PVP>143,05€ que aplica el servidor cuando esto no llega.
    margen_especial_4db: (r.margen_esp || '').trim().toUpperCase() === 'M',
  })).filter(r => /^\d{5,}$/.test(r.codigo_nacional));

  return { registros, modelos };
}

// _4DB_ACD_Acuerdo (07/09/2026, Auxi Marbella/Rincon Abaurre): fuente de RELLENO, no de
// reemplazo — validada 3/3 sin contradicción contra dto_pct ya confiado (2 acuerdos reales de
// jose vía COFARES DIRECTO, 1 de Auxi) antes de escribir esta función. A diferencia de
// _4DB_CAT_Models (un catálogo completo por modelo/instalación), esta es la lista PEQUEÑA de
// acuerdos comerciales reales negociados con cada laboratorio (Estado='A' = vigente,
// FechaInicio/FechaFin = vigencia real) — en jose solo 2 filas, en Auxi 15. Nunca sustituye el
// dto de _4DB_CAT_Models: sync.js solo la usa para CN que siguen sin ningún dto tras el merge
// de arriba. Articu = codigoNacional directo (única correspondencia validada, sin tabla
// intermedia de Farmatic de por medio).
async function fetchAcuerdosDescuento() {
  const p = await getPool();
  const tabla = await p.request().query(`SELECT name FROM sys.tables WHERE name = '_4DB_ACD_Acuerdo'`);
  if (tabla.recordset.length === 0) {
    return { registros: [] };
  }
  const result = await p.request().query(`
    SELECT LTRIM(RTRIM(CAST(Articu AS VARCHAR))) AS cn, MAX(Porcentaje) AS porcentaje
      FROM _4DB_ACD_Acuerdo
     WHERE Estado = 'A' AND FechaFin >= GETDATE()
     GROUP BY Articu
  `);
  const registros = result.recordset
    .map(r => ({
      codigo_nacional: String(r.cn).trim(),
      dto_pct: r.porcentaje != null ? +(Number(r.porcentaje) / 100).toFixed(4) : 0,
    }))
    .filter(r => /^\d{5,}$/.test(r.codigo_nacional) && r.dto_pct > 0);
  return { registros };
}

// Módulo Publicitarios (OTC/parafarmacia) — Fase 3.2 del plan. Universo DISJUNTO del de
// Genéricos (codigo_gh/BP_CONJARTI con CODCCAA=0 en fetchProductos): aquí NO se filtra por
// CODCCAA=0 porque el filtro maestro de Publicitarios (DISPENSACION='_' AND TIPO='E') puede
// dejar un CN sin fila nacional — hay que decidir un CODConjunto canónico entre las filas de
// CCAA que sí existan.
//
// No hay acceso a un Farmatic real para verificar dos supuestos de la spec original antes de
// programar (decisión tomada explícitamente: no bloquear el desarrollo por eso, ver plan
// "Riesgos y huecos abiertos" 1 y 3):
//   1. Que DISPENSACION valga literalmente el carácter '_' (y no NULL, o algún otro valor).
//   2. Que la multiplicidad de CODCCAA sin fila nacional sea un caso raro.
// Por eso esta función empieza siempre con un diagnóstico defensivo (login estructurado, no
// bloqueante) de ambos puntos — la primera vez que corra contra un Farmatic real hay que
// revisar estos logs antes de confiar en el filtro/regla tal como están escritos (recordatorio
// explícito en el plan, sección "Seguimiento inmediato").
// Antes esta función devolvía solo el array de GP — cuando salía vacía (caso real: farmacia
// jose, sync-agent v1.0.73, 0 filas siempre) no había forma de saber desde el panel de admin
// SI era porque el módulo Consejo/ESPEPARA no está disponible en esa instalación de Farmatic,
// o porque sí está pero DISPENSACION/TIPO no coincide con el filtro maestro ('_'/'E'), o si
// simplemente no hay competencia real (todo queda "único") — las tres tienen el mismo síntoma
// visible (grupos_publicitarios vacío) pero acciones muy distintas. Ahora se devuelve también
// `diagnostico`, que sync.js manda como warning legible con warn() — visible en
// last_sync_warnings_detalle sin depender de pedirle el log local al cliente.
async function fetchPublicitariosGP() {
  const p   = await getPool();
  const cdb = CONSEJO_DB();

  let espeparaDisponible = false;
  try {
    await p.request().query(`SELECT TOP 1 1 FROM ${cdb}.dbo.ESPEPARA`);
    espeparaDisponible = true;
  } catch (e) {
    log.warn(`ESPEPARA no disponible — Publicitarios (OTC) no se puede clasificar: ${e.message}`);
    return { gps: [], diagnostico: { disponible: false, motivo: `ESPEPARA no disponible: ${e.message}` } };
  }

  // Diagnóstico defensivo 1/2: distribución real de DISPENSACION/TIPO en esta instalación.
  let distribucion = [];
  try {
    const distR = await p.request().query(
      `SELECT DISPENSACION, TIPO, COUNT(*) AS n FROM ${cdb}.dbo.ESPEPARA GROUP BY DISPENSACION, TIPO ORDER BY n DESC`
    );
    distribucion = distR.recordset.map(r => ({ dispensacion: r.DISPENSACION, tipo: r.TIPO, n: Number(r.n) }));
    log.info(`[diagnóstico Publicitarios] Distribución DISPENSACION/TIPO en ESPEPARA: ${
      distribucion.map(r => `${JSON.stringify(r.dispensacion)}/${JSON.stringify(r.tipo)}=${r.n}`).join(', ')
    }`);
  } catch (e) {
    log.warn(`No se pudo obtener el diagnóstico de DISPENSACION/TIPO: ${e.message}`);
  }

  // Filtro maestro (spec v1.0): mostrador OTC/parafarmacia, excluyendo el rango 140000-140999
  // (sin documentar por qué en la spec original — aplicado tal cual, revisar si el diagnóstico
  // de arriba muestra algo inesperado). TRY_CAST porque CODIGO puede no ser puramente numérico
  // en algunas instalaciones (mismo motivo por el que fetchProductos usa regex, no cast, para
  // validar el CN).
  const result = await p.request().query(`
    SELECT DISTINCT e.CODIGO AS cn, c.CODConjunto AS gp, c.CODCCAA AS ccaa, cj.NOMBRE AS gp_nombre,
      (SELECT COUNT(DISTINCT c2.CODIGO) FROM ${cdb}.dbo.BP_CONJARTI c2 WHERE c2.CODConjunto = c.CODConjunto) AS n_miembros
    FROM ${cdb}.dbo.ESPEPARA e
    JOIN ${cdb}.dbo.BP_CONJARTI c ON c.CODIGO = e.CODIGO
    LEFT JOIN ${cdb}.dbo.BP_CONJUNTOS cj ON cj.CODCONJUNTO = c.CODConjunto AND cj.CODCCAA = c.CODCCAA
    WHERE e.DISPENSACION = '_' AND e.TIPO = 'E'
      AND TRY_CAST(e.CODIGO AS BIGINT) NOT BETWEEN 140000 AND 140999
  `).catch(err => { log.warn('fetchPublicitariosGP falló:', err.message); return { recordset: [] }; });

  // Un CN puede traer varias filas (una por CODCCAA) — regla canónica (plan Fase 3, 3.2):
  // preferir CODCCAA=0 (nacional); si no existe, el CODConjunto mayoritario entre las filas
  // de CCAA de ese CN; empate → el numéricamente menor.
  const porCn = new Map();
  for (const row of result.recordset) {
    const cn = String(row.cn || '').trim();
    if (!cn || !/^\d{5,}$/.test(cn)) continue;
    // Causa raíz real del crash "Cannot read properties of undefined (reading 'gp')"
    // (farmacia jose, v1.0.73-75): BP_CONJARTI.CODConjunto/BP_CONJUNTOS.CODCONJUNTO son
    // VARCHAR en esta instalación (confirmado por farmatic_schema_info.tablas_consejo_completo),
    // y al menos algún valor no es puramente numérico. `Number(row.gp)` daba NaN, y
    // `gp == null` NO detecta NaN (NaN == null es false) — ese NaN pasaba como candidato
    // válido, y luego `filas.find(f => f.gp === mejorGp)` nunca lo encontraba (NaN === NaN
    // es siempre false), dejando `elegido` undefined. Number.isFinite() excluye NaN también.
    const gp = row.gp != null ? Number(row.gp) : NaN;
    if (!Number.isFinite(gp)) continue;
    if (!porCn.has(cn)) porCn.set(cn, []);
    porCn.get(cn).push({
      gp, ccaa: Number(row.ccaa),
      nombre: row.gp_nombre ? String(row.gp_nombre).trim() : null,
      nMiembros: Number(row.n_miembros || 0),
    });
  }

  let multiplesSinNacional = 0;
  let cnsSinElegido = 0;
  const ejemplosSinElegido = [];
  const gps = [];
  for (const [cn, filas] of porCn) {
    const nacional = filas.find(f => f.ccaa === 0);
    let elegido;
    if (nacional) {
      elegido = nacional;
    } else {
      if (filas.length > 1) multiplesSinNacional++;
      const conteo = new Map();
      for (const f of filas) conteo.set(f.gp, (conteo.get(f.gp) || 0) + 1);
      let mejorGp = null, mejorN = -1;
      for (const [gp, n] of conteo) {
        if (n > mejorN || (n === mejorN && gp < mejorGp)) { mejorGp = gp; mejorN = n; }
      }
      elegido = filas.find(f => f.gp === mejorGp);
    }
    // Salvaguarda defensiva — caso real: farmacia jose, v1.0.73/1.0.74, "Publicitarios (GP)
    // omitido: Cannot read properties of undefined (reading 'gp')" en CADA sync, silencioso
    // hasta que el diagnóstico empezó a mandarse como warning durable (antes solo log.warn
    // local). No se ha podido reproducir la causa exacta sin los datos reales de Farmatic de
    // esa instalación, pero sea cual sea (fila con ccaa no numérico, CN con filas
    // inconsistentes, etc.) un solo CN raro no debe tirar la clasificación de TODA la
    // farmacia — se salta ese CN y se sigue con el resto.
    if (!elegido) {
      cnsSinElegido++;
      if (ejemplosSinElegido.length < 3) ejemplosSinElegido.push({ cn, filas });
      log.warn(`[diagnóstico Publicitarios] CN ${cn}: no se pudo elegir GP (filas=${JSON.stringify(filas)}) — se omite este CN.`);
      continue;
    }
    gps.push({
      cn,
      codigo_gp: elegido.gp,
      gp_nombre: elegido.nombre,
      es_unico:  elegido.nMiembros <= 1,
    });
  }

  // Diagnóstico defensivo 2/2: frecuencia del caso "sin fila nacional y con más de un
  // CODConjunto candidato" — si es habitual, la regla canónica de v1 (mayoritario, empate por
  // menor) es una simplificación demasiado burda y hay que revisar (plan, riesgo 3).
  if (multiplesSinNacional > 0) {
    log.info(`[diagnóstico Publicitarios] ${multiplesSinNacional} CN con múltiples CODCCAA y sin fila nacional (CODCCAA=0) — regla canónica aplicada (GP mayoritario, empate=menor).`);
  }
  log.info(`Publicitarios (GP): ${gps.length} CN clasificados de ${porCn.size} candidatos tras filtro maestro`);

  const gpsUnicosConCompetencia = new Set(gps.filter(g => !g.es_unico).map(g => g.codigo_gp));
  return {
    gps,
    diagnostico: {
      disponible: true,
      distribucion,
      filasCrudas: result.recordset.length,
      cnsClasificados: gps.length,
      gpsConCompetenciaReal: gpsUnicosConCompetencia.size,
      cnsSinElegido,
      ejemplosSinElegido,
    },
  };
}

// Nombres de lista conocidos por categoría — caso real: farmacia jose ya tenía sus listas
// llamadas literalmente "INCENTIVADOS", "INCENTIVADOS ESTRELLA", "MAX ROTACION A/B",
// "RESTO" y "PARADOS", así que se detectan solas sin tocar el asistente. Si otra
// instalación usa nombres distintos, ningún patrón encuentra nada — no rompe nada, solo
// significa que hay que rellenar el asistente a mano como hasta ahora. Exactos (con ^…$)
// donde hay riesgo de falso positivo por substring (p.ej. "INCENTIVADOS" no debe
// confundirse con "INCENTIVADOS ESTRELLA", ni "RESTO" con "RESTO DESCUENTO").
const PATRONES_NOMBRE_LISTA = [
  ['LIST_INCENTIVADOS_STAR', [/^estrella$/i, /^star$/i]],
  ['LIST_INCENTIVADOS',      [/^incentivados?$/i]],
  ['LIST_MAX_ROT_A',         [/rotaci[oó]n\s*a\b/i]],
  ['LIST_MAX_ROT_B',         [/rotaci[oó]n\s*b\b/i]],
  ['LIST_RESTO',             [/^resto$/i]],
  ['LIST_PARADOS',           [/^parados?$/i]],
  ['LIST_CONSOLIDADO',       [/^consolidados?$/i]],
];

// Detecta por nombre qué lista de Farmatic corresponde a cada categoría, para no depender
// de que alguien rellene el asistente a mano cuando la farmacia ya usa nombres
// reconocibles. Nunca pisa una env var que ya esté puesta (manual o de una detección
// anterior) — solo rellena huecos. `listas` es la salida de fetchListasWizard()
// (id/nombre/n_items), la misma que ya se manda en el diagnóstico de cada sync.
function detectarListasPorNombre(listas) {
  const detectado = {};
  for (const [envKey, patrones] of PATRONES_NOMBRE_LISTA) {
    const encontrada = (listas || []).find(l => {
      const nombre = String(l.nombre || '').trim();
      return patrones.some(p => p.test(nombre));
    });
    if (encontrada) detectado[envKey] = encontrada.id;
  }
  return detectado;
}

// ── Mapeo de esquema Farmatic persistente (columnas/tablas) ─────────────────────────
// Antes, cada función que necesitaba adivinar el nombre real de una columna (Cliente,
// Venta, ListaArticu...) tenía su propia lista de candidatos hardcodeada y, si ninguno
// coincidía, se resignaba en silencio — el único que se enteraba era yo, revisando logs
// a mano en una farmacia concreta (caso real: jose con PER_NOMBRE/FIS_NOMBRE). Esto
// generaliza esa resolución con memoria persistente en el backend (farmatic_field_map):
// una vez resuelto un atributo para un tenant, no se vuelve a interpretar — se relee de
// aquí en cada sync. Solo se re-evalúa si el valor guardado deja de existir en las
// columnas reales de esta sync (p.ej. tras una actualización de Farmatic).
let mapeoEsquemaActual = {};
function setMapeoEsquema(mapeo) {
  mapeoEsquemaActual = mapeo || {};
}

// Toggle admin independiente (08/10/2026, petición explícita): pintar o no el círculo de color de
// las listas (RepresentaColor) sin dejar de gestionar qué CN tiene cada una — por defecto activo,
// para no cambiar el comportamiento de ninguna farmacia que ya lo tenía.
let pintarColoresListas = true;
function setPintarColoresListas(activo) {
  pintarColoresListas = activo !== false;
}

// Resuelve un atributo "de fontanería" (columna o tabla real) para `entidad.atributo`:
// 1) valor ya persistido y que sigue existiendo entre las opciones reales de esta sync
//    → se usa tal cual, sin más. Si dejó de existir (p.ej. Farmatic renombró la tabla de
//    un año a otro, caso "Venta" → "Ventas2026"), NO se confía a ciegas — se re-resuelve.
// 2) si no, heurística de candidatos conocidos (gratis, determinista) → si acierta, se
//    persiste en segundo plano (no bloquea el sync) y se devuelve.
// 3) si la heurística no encuentra nada, se pregunta a la IA (candidatos = TODAS las
//    opciones reales) — si responde con confianza alta, el backend la aplica y persiste
//    sola (marcada como pendiente de validar en el panel de admin); si no, la marca como
//    error visible ahí, y aquí se devuelve null, igual que el "omitir" de antes.
async function resolverAtributo({ entidad, atributo, candidatos, opciones, descripcion }) {
  const disponibles = opciones instanceof Set ? opciones : new Set(opciones || []);
  if (!disponibles.size) return null;

  const guardado = mapeoEsquemaActual?.[entidad]?.[atributo];
  if (guardado && disponibles.has(guardado)) return guardado;

  const encontrado = (candidatos || []).find(c => disponibles.has(c));
  if (encontrado) {
    require('./api-client').reportarMapeoResuelto(entidad, atributo, encontrado, 'alta').catch(() => {});
    return encontrado;
  }

  try {
    const r = await require('./api-client').resolverConIA(entidad, atributo, descripcion, [...disponibles].map(nombre => ({ nombre })));
    return (r && r.aplicar) ? r.valor_resuelto : null;
  } catch {
    return null;
  }
}

// Alias semánticos — misma lógica y mismo almacén (farmatic_field_map), solo cambia qué
// se está resolviendo: el nombre real de una COLUMNA dentro de una tabla ya conocida, o
// el nombre real de la propia TABLA (para cuando Farmatic renombra tablas enteras).
function resolverAtributoColumna({ entidad, atributo, candidatos, columnasReales, descripcion }) {
  return resolverAtributo({ entidad, atributo, candidatos, opciones: columnasReales, descripcion });
}
function resolverAtributoTabla({ entidad, atributo, candidatos, tablasReales, descripcion }) {
  return resolverAtributo({ entidad, atributo, candidatos, opciones: tablasReales, descripcion });
}

// Las 7 categorías y su env var — cada una es independiente. Antes exigíamos las 6
// principales completas o no se leía/escribía nada; eso hacía que, si una farmacia real
// no distinguía o no mapeaba bien una sola categoría (nombres de lista distintos a los
// esperados, categoría que no usan...), se perdiera TODO. Ahora cada categoría que tenga
// su env var puesta se lee/escribe; las que falten simplemente no aportan nada para esa
// categoría concreta — se sigue trayendo lo que sí hay y se afina el mapeo más adelante.
const CATEGORIA_ENV = {
  INCENTIVADOS_STAR: 'LIST_INCENTIVADOS_STAR',
  INCENTIVADOS:       'LIST_INCENTIVADOS',
  MAX_ROTACION_A:     'LIST_MAX_ROT_A',
  MAX_ROTACION_B:     'LIST_MAX_ROT_B',
  RESTO:              'LIST_RESTO',
  PARADOS:            'LIST_PARADOS',
  CONSOLIDADO:        'LIST_CONSOLIDADO',
};

// Mismo patrón que CATEGORIA_ENV pero para el color de margen del favorito (verde/amarillo/
// gris, ver asignarColoresPorMU en nextfarma-api) — clasificación independiente de la
// categoría de rotación: un mismo CN favorito puede estar a la vez en su lista de categoría
// (p.ej. MAX_ROTACION_A) y en su lista de color (p.ej. VERDE).
// COMPARTIDO entre Receta y Publicitarios (02/10/2026, petición explícita de Jose: "se meten
// publicitarios y receta juntos" — ver XF_LABEL más abajo para el porqué del esquema de 12
// listas). Antes Publicitarios tenía su propio PUBLICITARIOS_COLOR_ENV (LIST_PUB_VERDE/...)
// con un significado distinto (TODOS los CN del grupo, no solo el favorito) — eso habría
// ensuciado estas 3 listas compartidas con miles de no-favoritos, así que
// reconciliarColoresPublicitarios se restringió a solo el favorito de cada grupo (ver ahí) y
// ahora reutiliza este mismo COLOR_ENV, igual que Receta.
const COLOR_ENV = {
  verde:    'LIST_COLOR_VERDE',
  amarillo: 'LIST_COLOR_AMARILLO',
  gris:     'LIST_COLOR_GRIS',
  negro:    'LIST_COLOR_NEGRO',
};

// Lista Roja (30/08/2026) — hasta ahora LIST_NEGRA solo se podía asignar a mano en el wizard
// a una lista YA EXISTENTE en Farmatic (nunca se autocreaba, a diferencia de categoría/color).
// Ahora también se autocrea si falta, mismo patrón que las demás. Si una farmacia YA tiene
// LIST_NEGRA configurada (caso real: jose, con sus propias listas), esto no toca nada
// (asegurarListas solo crea lo que falta en el envMap, nunca reemplaza lo ya configurado).
const LISTA_ROJA_ENV = { rojo: 'LIST_NEGRA' };
const asegurarListaRoja = () => asegurarListas(LISTA_ROJA_ENV);

// Las 12 listas XF (02/10/2026, petición explícita de Jose — "tengo miles de listas que se
// llaman igual y es un caos... XF STAR / XF MARGEN A / XF ROTACIÓN A / XF ROTACIÓN B /
// XF CONSOLIDADO / XF RESTO / XF PARADO / XF VERDE / XF AMARILLO / XF GRIS / XF NEGRO /
// XF ROJO. Y ya. Se meten publicitarios y receta juntos"): nombre visible SIN guion (antes
// "NF - INCENTIVADOS_STAR"; ahora "XF STAR") y con el texto natural que pidió, no la clave
// interna cruda — ver resolverNombreLista más abajo, que es quien realmente usa este mapa.
// Las claves (INCENTIVADOS_STAR, verde...) siguen siendo las de siempre: solo cambia cómo se
// NOMBRAN en Farmatic, nunca el dato interno que ya usa el resto del código.
const XF_LABEL = {
  INCENTIVADOS_STAR: 'STAR',
  INCENTIVADOS:       'MARGEN A',
  MAX_ROTACION_A:     'ROTACIÓN A',
  MAX_ROTACION_B:     'ROTACIÓN B',
  CONSOLIDADO:        'CONSOLIDADO',
  RESTO:              'RESTO',
  PARADOS:            'PARADO',
  verde:              'VERDE',
  amarillo:           'AMARILLO',
  gris:               'GRIS',
  negro:              'NEGRO',
  rojo:               'ROJO',
};

// Color visual de la lista en Farmatic (dbo.RepresentaColor, documento del titular 02/10/2026)
// — círculo que se ve junto a la lista, independiente de qué artículos contenga. Entorno='L'
// (lista; 'A' es el color individual de artículo, no se toca). Solo los 5 buckets de color
// llevan círculo — las 7 de categoría no tienen un color propio que pintar.
const XF_REPRESENTA_COLOR = {
  verde:    4259584,
  amarillo: 65535,
  gris:     12632256,
  negro:    0,
  rojo:     255,
};
// Asigna (o cambia) el color de una lista en RepresentaColor — UPDATE si ya hay fila para esa
// lista, INSERT si no. Best-effort a propósito (igual que el resto de "aplicar X en Farmatic"
// de este fichero): si RepresentaColor no existe en esta instalación o la escritura falla, se
// loguea y se sigue — la lista en sí ya se creó bien, el círculo de color es un extra visual,
// nunca debe tirar abajo la creación/siembra de la lista.
async function aplicarColorALista(idLista, colorRGB) {
  const p = await getPool();
  const tblR = await p.request().query(`SELECT name FROM sys.tables WHERE name = 'RepresentaColor'`).catch(() => ({ recordset: [] }));
  if (!tblR.recordset.length) return { ok: false, motivo: 'no existe RepresentaColor' };
  try {
    const idStr = String(idLista);
    const upd = await p.request().input('id', sql.VarChar, idStr).input('color', sql.Int, colorRGB)
      .query(`UPDATE RepresentaColor SET Color = @color, Mostrar = 1 WHERE Entorno = 'L' AND IdCodigo = @id`);
    if (!upd.rowsAffected?.[0]) {
      await p.request().input('id', sql.VarChar, idStr).input('color', sql.Int, colorRGB)
        .query(`INSERT INTO RepresentaColor (IdCodigo, Entorno, Color, Mostrar) VALUES (@id, 'L', @color, 1)`);
    }
    return { ok: true };
  } catch (err) {
    log.warn(`No se pudo aplicar color a la lista ${idLista} en RepresentaColor:`, err.message);
    return { ok: false, motivo: err.message };
  }
}

// Quita cualquier círculo de color de una lista (09/10/2026, petición explícita: "las listas
// de favoritos no deberían tener color" — las 7 de categoría nunca tuvieron una entrada en
// XF_REPRESENTA_COLOR, así que nuestro código nunca les pintó nada). El círculo que se veía en
// jose venía de RepresentaColor.IdCodigo coincidiendo por pura casualidad numérica con el de
// una lista vieja ya borrada que SÍ tuvo color (IdLista no es autonumérico en esta instalación,
// se calcula a mano como MAX+1 — ver asegurarListas — así que un ID libre por borrado se
// reutiliza sin que nadie limpiara antes su fila huérfana en RepresentaColor). Idempotente: si
// no hay fila, no hace nada.
async function quitarColorDeLista(idLista) {
  const p = await getPool();
  const tblR = await p.request().query(`SELECT name FROM sys.tables WHERE name = 'RepresentaColor'`).catch(() => ({ recordset: [] }));
  if (!tblR.recordset.length) return { ok: false, motivo: 'no existe RepresentaColor' };
  try {
    await p.request().input('id', sql.VarChar, String(idLista))
      .query(`DELETE FROM RepresentaColor WHERE Entorno = 'L' AND IdCodigo = @id`);
    return { ok: true };
  } catch (err) {
    log.warn(`No se pudo quitar el color de la lista ${idLista} en RepresentaColor:`, err.message);
    return { ok: false, motivo: err.message };
  }
}

// Categorías que ni la config guardada ni la detección por nombre han resuelto todavía
// (sin env var puesta). Se usa para avisar al titular en el SaaS de que puede terminar
// de configurar el wizard — nunca para escribir ni para bloquear el sync.
function categoriasSinResolver() {
  return Object.entries(CATEGORIA_ENV)
    .filter(([, envKey]) => !process.env[envKey])
    .map(([categoria]) => categoria);
}

// Lista IDs → categoría (para leer favoritos de Farmatic). Sin ninguna configurada → null
// (leer desactivado del todo). Con al menos una configurada, se usa esa parcialmente.
function getListaCategoria() {
  const map = {};
  for (const [categoria, envKey] of Object.entries(CATEGORIA_ENV)) {
    if (process.env[envKey]) map[parseInt(process.env[envKey])] = categoria;
  }
  return Object.keys(map).length ? map : null;
}

async function fetchFavoritosListas() {
  const lcat = getListaCategoria();
  if (!lcat) { log.info('fetchFavoritosListas omitido: wizard Listas no configurado'); return []; }
  const p    = await getPool();
  const ids  = Object.keys(lcat).join(',');

  const result = await p.request().query(`
    SELECT
      i.XItem_IdLista  AS lista,
      i.XItem_IdArticu AS cn,
      g.IdGrupoGen     AS ch
    FROM ItemListaArticu i
    INNER JOIN GeneArti g
      ON CAST(g.IdArticu AS VARCHAR) = CAST(i.XItem_IdArticu AS VARCHAR)
    WHERE i.XItem_IdLista IN (${ids})
      AND g.IdGrupoGen IS NOT NULL
      AND g.IdGrupoGen > 0
  `);

  // Priority order: lower list ID = higher priority (can override higher IDs)
  const PRIORIDAD = Object.keys(lcat).map(Number).sort((a, b) => a - b);
  const porGH = new Map();
  for (const prioridad of PRIORIDAD) {
    for (const row of result.recordset) {
      if (Number(row.lista) !== prioridad) continue;
      if (!porGH.has(row.ch)) {
        porGH.set(row.ch, { cn: row.cn, categoria: lcat[prioridad] });
      }
    }
  }

  const favoritos = [...porGH.entries()].map(([ch, { cn, categoria }]) => ({ ch, cn, categoria }));
  log.info(`fetchFavoritosListas: ${favoritos.length} GHs con favorito`);
  return favoritos;
}

// Lectura remota (02/09/2026) — pertenencia cruda (lista_id, cn) de ItemListaArticu, SIN el
// JOIN a GeneArti que usa fetchFavoritosListas(). Motivo: en producción ese JOIN lleva
// semanas devolviendo 0 filas para todas las farmacias (auditoría de favoritos/categoría
// vacía en el panel de superadmin) y no hemos podido determinar la causa exacta sin acceso
// remoto a Farmatic. En vez de seguir depurando el JOIN a ciegas, NextFarma resuelve el ch
// del lado del servidor (ya tiene cns.ch sincronizado) a partir de este envío más simple.
// Independiente de fetchFavoritosListas(): si esta lectura falla, no debe afectar al flujo
// de favoritos que ya funciona (getCategoriaLista/procesarCambiosPendientes).
// Listas de PUBLICITARIOS + Lista Roja (24/09/2026; compartidas con Receta desde el 02/10/2026):
// contenido crudo (lista, cn) de VERDE/AMARILLO/GRIS (ahora LIST_COLOR_*, las mismas que ya lee
// Receta) y LIST_NEGRA, para que XestFarma se entere en cuanto se cambia algo directamente en
// Farmatic. Como son las MISMAS listas físicas que Receta, cada lado (este endpoint vía
// /api/sync/listas-publicitarios, y el de Receta vía /api/sync/favoritos) solo actúa sobre los
// CN que de verdad pertenecen a su propio universo (GP o GH) — un CN del otro módulo no
// encuentra match y se ignora en silencio, sin conflicto. 'favoritos' (LIST_PUB_FAVORITOS) ya
// no existe como lista propia — estar en VERDE/AMARILLO/GRIS ya implica ser favorito.
async function fetchMiembrosListasPublicitarios() {
  // 08/10/2026 (diagnóstico de listas): faltaba 'negro' — las otras 4 (verde/amarillo/gris/rojo)
  // ya se leían de vuelta aquí mismo, 'negro' se quedaba sin snapshot de comparación sin motivo.
  const mapa = { verde: 'LIST_COLOR_VERDE', amarillo: 'LIST_COLOR_AMARILLO', gris: 'LIST_COLOR_GRIS', negro: 'LIST_COLOR_NEGRO', rojo: 'LIST_NEGRA' };
  const idAlista = new Map();
  for (const [lista, envKey] of Object.entries(mapa)) {
    const id = parseInt(process.env[envKey]);
    if (Number.isFinite(id) && id > 0) idAlista.set(id, lista);
  }
  // Lista Roja sin configurar (08/10/2026): antes se omitía en silencio, igual que las demás sin
  // configurar — pero Lista Roja normalmente ya existe en Farmatic desde antes de XestFarma (una
  // lista propia de la farmacia), así que si falta suele ser que el wizard nunca llegó a apuntar a
  // ella, no que no exista. Mejor decirlo que quedarse callado.
  if (!Number.isFinite(parseInt(process.env.LIST_NEGRA))) {
    log.info('Lista Roja (LIST_NEGRA) no está configurada — no se puede leer su contenido real de Farmatic. Revisar el wizard de Listas.');
  }
  if (!idAlista.size) return { miembros: [], listas_configuradas: [] };
  const p = await getPool();
  const ids = [...idAlista.keys()].join(',');
  const result = await p.request().query(`
    SELECT i.XItem_IdLista AS lista, i.XItem_IdArticu AS cn
    FROM ItemListaArticu i
    WHERE i.XItem_IdLista IN (${ids})
  `);
  return {
    miembros: result.recordset.map(r => ({ lista: idAlista.get(Number(r.lista)), cn: Number(r.cn) })),
    listas_configuradas: [...new Set(idAlista.values())],
  };
}

// Artículos con el tick "Preferido en búsquedas y sustituciones" de Farmatic (Articu.MarcaEx bit 0x4000 = 16384) —
// es lo que se activa con la consulta SQL sobre los CN de una lista de favoritos (26/09/2026, farmacia Jose 2).
// Solo LECTURA. IdArticu es el CN (texto en Farmatic).
async function fetchArticulosPreferidosTick() {
  const p = await getPool();
  const r = await p.request().query(`SELECT IdArticu FROM Articu WHERE (MarcaEx & 16384) <> 0`);
  const cns = [];
  for (const row of r.recordset) {
    const n = parseInt(String(row.IdArticu).trim(), 10);
    if (Number.isFinite(n) && n > 0) cns.push(n);
  }
  return cns.sort((a, b) => a - b);
}

async function fetchMiembrosListasCategoria() {
  const lcat = getListaCategoria();
  if (!lcat) { log.info('fetchMiembrosListasCategoria omitido: wizard Listas no configurado'); return []; }
  const p   = await getPool();
  const ids = Object.keys(lcat).join(',');

  const result = await p.request().query(`
    SELECT
      i.XItem_IdLista  AS lista,
      i.XItem_IdArticu AS cn
    FROM ItemListaArticu i
    WHERE i.XItem_IdLista IN (${ids})
  `);

  const miembros = result.recordset.map(row => ({
    lista_id: Number(row.lista),
    categoria: lcat[Number(row.lista)],
    cn: Number(row.cn),
  }));
  log.info(`fetchMiembrosListasCategoria: ${miembros.length} miembros en ${ids.split(',').length} listas`);
  return miembros;
}

// Contexto de dominio compartido por TODOS los diagnósticos de "búsqueda amplia" de
// favoritos — no un texto genérico de una sola vez. Cuantos más casos reales vayamos
// viendo, más se enriquece (el titular pidió explícitamente ir mejorando el prompt con el
// tiempo en vez de dejarlo abstracto). Los ejemplos concretos (jose, jose-2) ayudan a la IA
// a reconocer variantes que una descripción puramente abstracta no sugiere.
const CONTEXTO_FAVORITOS_IA =
  'Contexto de instalaciones reales ya vistas: la farmacia "jose" tiene 7 listas separadas ' +
  'por categoría dentro de ListaArticu/ItemListaArticu (una por STAR/INCENTIVADOS/ROTACION_A/B/' +
  'RESTO/PARADOS/CONSOLIDADO) — el mecanismo estándar de Farmatic. Otro caso real ("jose-2") no ' +
  'tenía esas 7 categorías, sino UNA sola lista genérica dentro de ListaArticu, con un nombre que ' +
  'ni siquiera mencionaba "favorito" (se llamaba "SELECCION PROPIA") — la IA acertó igualmente ' +
  'razonando que era una selección manual sin categoría específica, no por coincidencia de texto. ' +
  'Puede haber un TERCER patrón: una tabla completamente propia/personalizada de la farmacia, fuera ' +
  'del mecanismo de listas de Farmatic, con nombres variados (FAVORIT_FARMACIA, SELECCION, ' +
  'PREFERENTES, etc. — el nombre puede no contener literalmente la palabra "favorito"). ' +
  'Señal de calidad importante en cualquiera de los tres casos: un favorito real es COMO MUCHO 1 por ' +
  'grupo homogéneo (CH) — si una tabla o lista tiene VARIOS códigos para el mismo grupo, es motivo ' +
  'fuerte para sospechar que NO es una lista de favoritos (podría ser stock, promociones, pedidos, u ' +
  'otra cosa), y debe bajar la confianza de esa candidata aunque el nombre suene prometedor. AVISO de ' +
  'un falso positivo real ya visto: la tabla "Encargo" (pedidos/encargos de clientes) puede tener por ' +
  'pura coincidencia códigos válidos con como mucho 1 por grupo (cada encargo es de un producto suelto) ' +
  'y aun así NO tiene nada que ver con favoritos — es una tabla operativa de pedidos, no de preferencias ' +
  'del titular. Lo mismo aplica a cualquier tabla de recepciones (Recep/LineaRecep), facturas o ventas: ' +
  'que los códigos sean válidos y sin duplicados por grupo es NECESARIO pero no SUFICIENTE — hace falta ' +
  'además que el NOMBRE o el CONTEXTO de la tabla sugiera selección/preferencia manual del titular, no ' +
  'una operación transaccional normal (pedir, recibir, vender). Ante la duda entre una tabla claramente ' +
  'operativa (Encargo, Recep, Venta, Factura...) y otra sin ese significado operativo evidente, prefiere ' +
  'siempre la segunda aunque tenga menos filas.'

// Cuenta, para una lista de ItemListaArticu concreta, cuántos grupos homogéneos tienen más
// de 1 CN — señal de alarma compartida por resolverListaFavoritosUnica y
// resolverTablaFavoritosGenerica (ver CONTEXTO_FAVORITOS_IA).
async function gruposConMasDeUnCn(p, idLista) {
  const r = await p.request().query(`
    SELECT COUNT(*) AS n FROM (
      SELECT g.IdGrupoGen FROM ItemListaArticu i
      JOIN GeneArti g ON CAST(g.IdArticu AS VARCHAR) = CAST(i.XItem_IdArticu AS VARCHAR)
      WHERE i.XItem_IdLista = ${idLista}
      GROUP BY g.IdGrupoGen HAVING COUNT(*) > 1
    ) x
  `).catch(() => ({ recordset: [{ n: 0 }] }));
  return Number(r.recordset[0]?.n || 0);
}

// Farmacias sin las 7 listas de categoría configuradas (getListaCategoria() → null) pueden
// tener en su lugar UNA sola lista genérica de favoritos, mezclando todas las categorías —
// la IA ayuda a localizarla entre las listas reales de la instalación, mismo patrón que
// resolverAtributoColumna/Tabla para columnas y tablas de Farmatic (candidatos_ia,
// aceptar/rechazar desde el panel admin). Solo aporta IDENTIDAD de favorito — nunca
// categoría: esos GH quedan para que el propio SaaS sugiera categoría con su lógica de
// rotación/ventas (categoria_sugerida), igual que cualquier GH sin categoría manual.
async function resolverListaFavoritosUnica() {
  const p = await getPool();
  const listas = await fetchListasWizard();
  const mapeadas = new Set(Object.keys(getListaCategoria() || {}).map(Number));
  const candidatas = listas.filter(l => !mapeadas.has(l.id) && l.n_items > 0);
  if (!candidatas.length) return null;

  // Atajo determinista: una lista literalmente llamada "Favoritos" (o muy parecido) con
  // contenido es, casi con toda seguridad, la que buscamos — se usa directamente, sin
  // gastar una llamada a la IA (ni las tandas de abajo) para algo tan obvio.
  const exacta = candidatas.find(l => /^favoritos?$/i.test(String(l.nombre || '').trim()));
  if (exacta) {
    // Se persiste igual que un acierto por heurística (aunque no se haya llamado a la
    // IA) — si no, este atajo es invisible en el panel admin, indistinguible de "no
    // detectado todavía".
    require('./api-client').reportarMapeoResuelto(
      'LISTA_ARTICU', 'lista_favoritos_unica', `${exacta.id} - ${exacta.nombre}`, 'alta'
    ).catch(() => {});
    return exacta.id;
  }

  // Si ya se resolvió en un sync anterior y esa lista sigue existiendo, se usa tal cual sin
  // llamar a la IA — el caché normal de resolverAtributo es por tanda (ver bucle de abajo),
  // no global, así que sin este atajo cada sync repetiría toda la búsqueda por tandas aunque
  // ya se supiera la respuesta.
  const todasOpciones = new Set(candidatas.map(l => `${l.id} - ${l.nombre}`));
  const guardado = mapeoEsquemaActual?.LISTA_ARTICU?.lista_favoritos_unica;
  if (guardado && todasOpciones.has(guardado)) {
    const idGuardado = parseInt(guardado.split(' - ')[0], 10);
    if (Number.isFinite(idGuardado)) return idGuardado;
  }

  const conAlarma = await Promise.all(
    candidatas.map(async l => ({ ...l, grupos_con_mas_de_1_cn: await gruposConMasDeUnCn(p, l.id) }))
  );

  // Farmacias con muchas listas (cientos, algunas con miles de artículos — caso real: 333
  // listas en una farmacia) mandaban TODAS como candidatas a la IA en un único prompt enorme
  // — lento y con más probabilidad de fallar. Una lista real de favoritos tiene, por
  // construcción, un favorito por grupo homogéneo — pocos o ningún grupo con más de un CN
  // dentro, a diferencia de catálogos/almacenes/listas de proveedor que mezclan muchos CN
  // por grupo. Se ordena por esa proporción y se manda a la IA en tandas pequeñas,
  // probando primero las más plausibles y parando en cuanto una tanda resuelve — así no
  // hace falta acertar el recorte a la primera, solo tener buen orden de búsqueda. Tope de
  // tandas para acotar el coste en el caso extremo de cientos de listas igual de "limpias".
  const TAM_TANDA = 20;
  const MAX_TANDAS = 10;
  const ranking = [...conAlarma].sort((a, b) =>
    (a.grupos_con_mas_de_1_cn / a.n_items) - (b.grupos_con_mas_de_1_cn / b.n_items) ||
    a.grupos_con_mas_de_1_cn - b.grupos_con_mas_de_1_cn
  );
  for (let i = 0; i < ranking.length && i / TAM_TANDA < MAX_TANDAS; i += TAM_TANDA) {
    const tanda = ranking.slice(i, i + TAM_TANDA);
    const heuristicos = tanda
      .filter(l => /favorit|preferen|recomend/i.test(l.nombre) && l.grupos_con_mas_de_1_cn === 0)
      .map(l => `${l.id} - ${l.nombre}`);
    const opciones = new Set(tanda.map(l => `${l.id} - ${l.nombre}`));
    const numTanda = Math.floor(i / TAM_TANDA) + 1;
    const elegido = await resolverAtributoTabla({
      entidad: 'LISTA_ARTICU', atributo: 'lista_favoritos_unica',
      candidatos: heuristicos, tablasReales: opciones,
      descripcion: `${CONTEXTO_FAVORITOS_IA} Esta farmacia no tiene configuradas las 7 listas de ` +
        'categoría de favoritos. De estas listas reales de Farmatic sin mapear a ninguna categoría ' +
        `(tanda ${numTanda}, ${tanda.length} de ${ranking.length} candidatas totales, ordenadas de más ` +
        'a menos plausible), ¿cuál es la más probable candidata a ser "la lista de favoritos" de la ' +
        'farmacia? Si ninguna de esta tanda encaja razonablemente, devuelve un array vacío — se seguirá ' +
        'buscando en el resto. Formato "id - nombre — nº de artículos, grupos con >1 CN [alarma]": ' +
        tanda.map(l => `${l.id} - ${l.nombre} — ${l.n_items} artículos, ${l.grupos_con_mas_de_1_cn} grupos con >1 CN`).join('; '),
    });
    if (elegido) {
      const id = parseInt(elegido.split(' - ')[0], 10);
      if (Number.isFinite(id)) return id;
    }
  }
  return null;
}

// Último recurso cuando ni las 7 categorías ni una lista dentro de ListaArticu resuelven el
// favorito: escanea TODAS las tablas reales de la instalación (no solo ListaArticu) buscando
// alguna que pueda representar "favoritos" fuera del mecanismo estándar de listas de Farmatic
// — caso real: una tabla propia/custom que la farmacia nunca gestionó como lista de Farmatic.
// Mucho más caro que los dos casos anteriores (por eso es el ÚLTIMO fallback, no el primero),
// pero necesario para no fallar nunca ante una instalación inesperada.
async function resolverTablaFavoritosGenerica() {
  const p = await getPool();

  // 1) Todas las tablas reales con nº de filas aproximado (metadata de SQL Server, barato —
  // nada de COUNT(*) por tabla). Se descartan vacías o enormes: una lista de favoritos real
  // es pequeña (decenas a pocos miles), nunca el catálogo entero.
  const tablasR = await p.request().query(`
    SELECT t.name AS tabla, SUM(p.rows) AS n_filas
    FROM sys.tables t
    JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0,1)
    GROUP BY t.name
    HAVING SUM(p.rows) BETWEEN 1 AND 200000
  `).catch(() => ({ recordset: [] }));
  if (!tablasR.recordset.length) return null;

  // 2) Columnas de esas tablas cuyo NOMBRE sugiere que podrían contener un código nacional
  // (heurística barata; el filtrado real y caro es el paso 3, contra datos de verdad).
  const nombresTablas = tablasR.recordset.map(r => r.tabla);
  const colsR = await p.request().query(`
    SELECT TABLE_NAME AS tabla, COLUMN_NAME AS columna
    FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_NAME IN (${nombresTablas.map(t => `'${t}'`).join(',')})
      AND (COLUMN_NAME LIKE '%CN%' OR COLUMN_NAME LIKE '%ARTIC%' OR COLUMN_NAME LIKE '%CODIGO%'
           OR COLUMN_NAME LIKE '%COD_NAC%' OR COLUMN_NAME LIKE '%NACIONAL%')
  `).catch(() => ({ recordset: [] }));
  if (!colsR.recordset.length) return null;

  // 3) Para cada (tabla, columna) candidata: cuántos valores casan de verdad con un CN real
  // del catálogo (GeneArti) — descarta columnas que por nombre parecían prometedoras pero en
  // la práctica no contienen CN reales — y cuántos grupos homogéneos tienen MÁS DE 1 CN en
  // esa tabla (señal de alarma, ver CONTEXTO_FAVORITOS_IA).
  const candidatas = [];
  for (const { tabla, columna } of colsR.recordset) {
    const check = await p.request().query(`
      SELECT
        COUNT(*) AS total,
        COUNT(DISTINCT g.IdGrupoGen) AS grupos_distintos,
        SUM(CASE WHEN g.IdGrupoGen IS NOT NULL THEN 1 ELSE 0 END) AS coinciden_cn
      FROM ${tabla} t
      LEFT JOIN GeneArti g ON CAST(g.IdArticu AS VARCHAR) = CAST(t.${columna} AS VARCHAR)
    `).catch(() => ({ recordset: [] }));
    const row = check.recordset[0];
    if (!row || !row.total || !row.coinciden_cn) continue;
    if (row.coinciden_cn / row.total < 0.5) continue; // la mayoría ni siquiera son CN reales

    const dupR = await p.request().query(`
      SELECT COUNT(*) AS n
      FROM (
        SELECT g.IdGrupoGen FROM ${tabla} t
        JOIN GeneArti g ON CAST(g.IdArticu AS VARCHAR) = CAST(t.${columna} AS VARCHAR)
        GROUP BY g.IdGrupoGen HAVING COUNT(*) > 1
      ) x
    `).catch(() => ({ recordset: [{ n: 0 }] }));

    candidatas.push({
      tabla, columna, n_items: Number(row.total), n_cn_validos: Number(row.coinciden_cn),
      grupos_distintos: Number(row.grupos_distintos),
      grupos_con_mas_de_1_cn: Number(dupR.recordset[0]?.n || 0),
    });
  }
  if (!candidatas.length) return null;

  const opciones = new Set(candidatas.map(c => `${c.tabla}.${c.columna}`));
  const elegido = await resolverAtributoTabla({
    entidad: 'TABLA_GENERICA', atributo: 'favoritos_fuera_de_listaarticu',
    candidatos: [], tablasReales: opciones,
    descripcion: `${CONTEXTO_FAVORITOS_IA} No se encontraron favoritos ni en las 7 listas de ` +
      'categoría ni en ninguna lista de ListaArticu — puede que esta farmacia use una tabla ' +
      'propia/personalizada. De las tablas reales de esta instalación con una columna que contiene ' +
      'códigos nacionales (CN) válidos, ¿cuál es la más probable candidata a representar "los ' +
      'favoritos"? Formato "tabla.columna — filas, CN válidos, grupos distintos, grupos con >1 CN ' +
      '[alarma]": ' +
      candidatas.map(c =>
        `${c.tabla}.${c.columna} — ${c.n_items} filas, ${c.n_cn_validos} CN válidos, ` +
        `${c.grupos_distintos} grupos distintos, ${c.grupos_con_mas_de_1_cn} grupos con >1 CN`
      ).join('; '),
  })
  if (!elegido) return null
  const [tabla, columna] = elegido.split('.')
  return { tabla, columna }
}

async function fetchFavoritosActuales() {
  const lcat = getListaCategoria();
  let idUnica = null
  let tablaGenerica = null
  if (!lcat) {
    idUnica = await resolverListaFavoritosUnica()
    if (idUnica == null) {
      tablaGenerica = await resolverTablaFavoritosGenerica()
      if (tablaGenerica == null) return new Map();
    }
  }
  const p   = await getPool();
  const cdb = CONSEJO_DB();
  // ch = grupo homogéneo OFICIAL (CODConjunto del Consejo General, el mismo que usa todo
  // el resto del SaaS vía cns.ch/grupos_homogeneos.ch — ver fetchProductos()) — NUNCA
  // GeneArti.IdGrupoGen, que es una agrupación interna y propietaria de Farmatic con su
  // propia numeración, completamente distinta e incompatible con la del Consejo (bug real
  // encontrado en jose-2: favoritos guardados con IdGrupoGen no encajaban con ningún grupo
  // real, y en 2 casos coincidían por pura casualidad numérica con OTRO grupo distinto).
  // Si el CN no tiene CODConjunto (no todo producto pertenece a un grupo homogéneo oficial
  // — típico en jose/jose-2, con ~70-90% del catálogo sin CODConjunto), se sintetiza un
  // "ch" negativo único a partir del propio CN — nunca colisiona con un ch real (siempre
  // positivo) para que favoritos-historico no pierda el favorito real del titular aunque
  // su CN no pertenezca a ningún grupo homogéneo oficial.
  if (tablaGenerica) {
    try {
      const r = await p.request().query(`
        SELECT t.${tablaGenerica.columna} AS cn,
               COALESCE(bpc.CODConjunto, -CAST(t.${tablaGenerica.columna} AS INT)) AS ch
        FROM ${tablaGenerica.tabla} t
        LEFT JOIN ${cdb}.dbo.BP_CONJARTI bpc
          ON LTRIM(RTRIM(bpc.CODIGO)) = LTRIM(RTRIM(CAST(t.${tablaGenerica.columna} AS VARCHAR)))
          AND bpc.CODCCAA = 0
      `);
      const porGH = new Map();
      for (const row of r.recordset) {
        if (!porGH.has(row.ch)) porGH.set(row.ch, row.cn);
      }
      return porGH;
    } catch (e) {
      log.warn('fetchFavoritosActuales (tabla genérica) falló:', e.message);
      return new Map();
    }
  }
  const ids  = lcat ? Object.keys(lcat).join(',') : String(idUnica);
  try {
    const result = await p.request().query(`
      SELECT i.XItem_IdLista AS lista, i.XItem_IdArticu AS cn,
             COALESCE(bpc.CODConjunto, -CAST(i.XItem_IdArticu AS INT)) AS ch
      FROM ItemListaArticu i
      LEFT JOIN ${cdb}.dbo.BP_CONJARTI bpc
        ON LTRIM(RTRIM(bpc.CODIGO)) = LTRIM(RTRIM(CAST(i.XItem_IdArticu AS VARCHAR)))
        AND bpc.CODCCAA = 0
      WHERE i.XItem_IdLista IN (${ids})
    `);
    const PRIORIDAD = lcat ? Object.keys(lcat).map(Number).sort((a, b) => a - b) : [idUnica];
    const porGH     = new Map();
    for (const prioridad of PRIORIDAD) {
      for (const row of result.recordset) {
        if (Number(row.lista) !== prioridad) continue;
        if (!porGH.has(row.ch)) porGH.set(row.ch, row.cn);
      }
    }
    return porGH;
  } catch (e) {
    log.warn('fetchFavoritosActuales falló:', e.message);
    return new Map();
  }
}

async function fetchTicketMedio(anio) {
  const p         = await getPool();
  const excl      = excludedVendors();
  const exclClause = excl.length ? `AND v.XVend_IdVendedor NOT IN (${excl.join(',')})` : '';
  const result = await p.request().input('anio', anio).query(`
    SELECT
      v.XVend_IdVendedor                             AS vendedor_id,
      MONTH(v.FechaHora)                             AS mes,
      YEAR(v.FechaHora)                              AS anio,
      COUNT(DISTINCT v.IdVenta)                      AS n_tickets,
      SUM(lv.PVP * lv.Cantidad) / COUNT(DISTINCT v.IdVenta) AS ticket_medio,
      SUM(lv.PVP * lv.Cantidad)                      AS importe_total,
      COUNT(lv.IdNLinea)                             AS n_operaciones
    FROM LineaVenta lv
    INNER JOIN Venta v ON v.IdVenta = lv.IdVenta
    WHERE v.TipoVenta = 'C'
      AND YEAR(v.FechaHora) = @anio
      ${exclClause}
    GROUP BY v.XVend_IdVendedor, MONTH(v.FechaHora), YEAR(v.FechaHora)
  `).catch(err => { log.warn('fetchTicketMedio falló:', err.message); return { recordset: [] }; });

  return result.recordset.map(r => ({
    vendedor_id:   Number(r.vendedor_id),
    mes:           Number(r.mes),
    anio:          Number(r.anio),
    n_tickets:     Number(r.n_tickets) || 0,
    ticket_medio:  +(Number(r.ticket_medio) || 0).toFixed(4),
    importe_total: +(Number(r.importe_total) || 0).toFixed(2),
    n_operaciones: Number(r.n_operaciones) || 0,
  }));
}

// Obtiene todos los vendedores activos de Farmatic (sin filtro de IDs)
async function fetchVendedoresFarmatic() {
  const p = await getPool();
  // La columna de baja de Vendedor no es uniforme entre instalaciones de Farmatic
  // (algunas no la tienen en absoluto) — se detecta antes de usarla, igual que ya
  // se hace con Articu en fetchProductos().
  const colsR = await p.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'Vendedor'`
  ).catch(() => ({ recordset: [] }));
  const colsVendedor = new Set(colsR.recordset.map(r => String(r.COLUMN_NAME)));
  const colBaja = await resolverAtributoColumna({
    entidad: 'VENDEDOR', atributo: 'baja_columna', candidatos: ['Baja', 'BajaVend', 'FechaBaja'],
    columnasReales: colsVendedor, descripcion: 'Columna de la tabla Vendedor que marca si un vendedor/empleado está de baja (inactivo). Puede ser un booleano o una fecha de baja.',
  });
  const whereBaja = colBaja
    ? (colBaja === 'FechaBaja' ? `${colBaja} IS NULL AND ` : `(${colBaja} IS NULL OR ${colBaja} = 0) AND `)
    : '';

  const result = await p.request().query(`
    SELECT IdVendedor AS id, LTRIM(RTRIM(Nombre)) AS nombre
    FROM Vendedor
    WHERE ${whereBaja}IdVendedor != 99
    ORDER BY IdVendedor
  `).catch(err => { log.warn('fetchVendedoresFarmatic falló:', err.message); return { recordset: [] }; });
  return result.recordset;
}

// Da de alta en Farmatic (tabla Vendedor) a un empleado creado desde NextFarma que
// todavía no existía allí. Mismo criterio defensivo que
// asegurarListasCategoria(): si IdVendedor no es autonumérico, no se
// adivina un id a mano — se aborta ese alta concreta y se reporta como error (queda
// visible para el titular, no se pierde en silencio). El nombre de columna se resuelve
// con el mismo mapeo persistente que el resto del esquema; los apellidos por separado
// solo se usan si esa instalación los tiene — si no, se concatenan en el único campo de
// nombre disponible (caso real: farmacia jose solo tiene NOMBRE, sin Apellido1/2).
async function procesarVendedoresPendientes(pendientes) {
  const p = await getPool();
  const resultados = [];
  if (!pendientes || !pendientes.length) return resultados;

  const identityR = await p.request().query(
    `SELECT COLUMNPROPERTY(OBJECT_ID('Vendedor'), 'IdVendedor', 'IsIdentity') AS es_identity`
  ).catch(() => ({ recordset: [] }));
  const esIdentity = identityR.recordset[0]?.es_identity === 1;

  const colsR = await p.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'Vendedor'`
  ).catch(() => ({ recordset: [] }));
  const colsVendedor = new Set(colsR.recordset.map(r => String(r.COLUMN_NAME)));

  const colNombre = await resolverAtributoColumna({
    entidad: 'VENDEDOR', atributo: 'nombre', candidatos: ['Nombre', 'NOMBRE'],
    columnasReales: colsVendedor, descripcion: 'Columna de la tabla Vendedor con el nombre completo del empleado.',
  });
  const colApellido1 = await resolverAtributoColumna({
    entidad: 'VENDEDOR', atributo: 'apellido1', candidatos: ['Apellido1', 'APELLIDO1'],
    columnasReales: colsVendedor, descripcion: 'Columna de la tabla Vendedor con el primer apellido, si existe por separado del nombre.',
  });
  const colApellido2 = await resolverAtributoColumna({
    entidad: 'VENDEDOR', atributo: 'apellido2', candidatos: ['Apellido2', 'APELLIDO2'],
    columnasReales: colsVendedor, descripcion: 'Columna de la tabla Vendedor con el segundo apellido, si existe por separado del nombre.',
  });

  if (!esIdentity || !colNombre) {
    const motivo = !esIdentity
      ? 'Vendedor.IdVendedor no es autonumérico — no se puede generar un id seguro'
      : 'No se encontró ninguna columna de nombre reconocible en Vendedor';
    log.warn('Alta de vendedores omitida: ' + motivo);
    return pendientes.map(v => ({ id: v.id, ok: false, error: motivo }));
  }

  for (const v of pendientes) {
    try {
      const nombreCompleto = [v.nombre, v.apellido1, v.apellido2].filter(Boolean).join(' ');
      const req = p.request();
      const cols = [colNombre], placeholders = ['@nombre'];
      req.input('nombre', sql.VarChar, (colApellido1 || colApellido2) ? v.nombre : nombreCompleto);
      if (colApellido1) { cols.push(colApellido1); placeholders.push('@apellido1'); req.input('apellido1', sql.VarChar, v.apellido1 || ''); }
      if (colApellido2) { cols.push(colApellido2); placeholders.push('@apellido2'); req.input('apellido2', sql.VarChar, v.apellido2 || ''); }
      const r = await req.query(
        `INSERT INTO Vendedor (${cols.join(', ')}) OUTPUT INSERTED.IdVendedor AS id VALUES (${placeholders.join(', ')})`
      );
      const nuevoId = r.recordset[0]?.id;
      log.info(`✓ Vendedor creado en Farmatic: ${nombreCompleto} (id ${nuevoId})`);
      resultados.push({ id: v.id, ok: true, vendedor_id_asignado: nuevoId });
    } catch (e) {
      log.warn(`Alta de vendedor "${v.nombre}" falló:`, e.message);
      resultados.push({ id: v.id, ok: false, error: e.message });
    }
  }
  return resultados;
}

// Categoría → lista ID (para escribir favoritos en Farmatic). Mismo criterio permisivo
// que getListaCategoria(): cada categoría configurada se escribe, las que falten se
// omiten individualmente (procesarCambiosPendientes ya loguea "categoría desconocida"
// por cada cambio que caiga en una categoría sin lista, sin tocar las demás).
function getCategoriaLista() {
  const map = {};
  for (const [categoria, envKey] of Object.entries(CATEGORIA_ENV)) {
    if (process.env[envKey]) map[categoria] = parseInt(process.env[envKey]);
  }
  return Object.keys(map).length ? map : null;
}

// Asegura que las 7 listas de categoría existan en Farmatic (ListaArticu), creando las
// que falten — idempotente, no vuelve a crear si ya existen (mira el env var antes).
// Cualquier duda sobre el esquema real (tabla, columna de nombre, autonumérico) aborta
// sin escribir nada — mejor no crear nada que crear algo mal en una BBDD de producción
// real. Devuelve el id de lista de CADA categoría (recién creada o ya existente antes),
// para que tanto la siembra de favoritos reales (fase A) como la de "más vendido" (fase
// B, al final del sync) puedan usarlas sin tener que volver a crear nada.
// Los "return null" de aquí antes eran invisibles fuera de esta función — solo un
// log.warn LOCAL del agente, nunca reportado al backend, así que un fallo aquí (tabla
// inexistente, columna no reconocida, IdLista sin autonumérico) no dejaba ningún rastro
// consultable desde el panel de admin (caso real: no se pudo confirmar si Jose-2 había
// creado sus listas o no sin pedirle capturas de pantalla al cliente). Ahora se devuelve
// el motivo explícito para que reconciliarFavoritosCategoria() lo propague y sync.js lo
// reporte con warn() — mismo mecanismo que ya usan los avisos de ventas (last_sync_warnings_detalle).
// Valor SQL seguro para rellenar una columna NOT NULL sin default, según su tipo — evita
// tener que adivinar de antemano el nombre de cada columna "rara" que pueda tener una
// instalación real de Farmatic (ver columnasObligatorias más abajo). Devuelve null para
// tipos que no sabemos rellenar razonablemente (binary, xml, tipos definidos por el usuario…)
// — en ese caso se deja que el INSERT falle y se reporte, mejor que adivinar mal.
function valorSeguroPorTipo(tipoSql) {
  const t = String(tipoSql || '').toLowerCase();
  if (['int', 'smallint', 'tinyint', 'bigint', 'bit', 'decimal', 'numeric', 'float', 'real', 'money', 'smallmoney'].includes(t)) return '0';
  if (['datetime', 'datetime2', 'date', 'smalldatetime', 'datetimeoffset'].includes(t)) return 'GETDATE()';
  if (['uniqueidentifier'].includes(t)) return 'NEWID()';
  if (['char', 'varchar', 'nchar', 'nvarchar', 'text', 'ntext'].includes(t)) return "''";
  return null;
}

// Tipo mssql para ligar como parámetro un valor ya existente (copiado de una fila de
// referencia o de una tabla referenciada por FK) — a diferencia de valorSeguroPorTipo (que
// genera un literal SQL de emergencia), aquí el valor es un dato real que hay que mandar tal
// cual, con el tipo correcto para que SQL Server no lo rechace por conversión.
function sqlTipoBind(tipoSql) {
  const t = String(tipoSql || '').toLowerCase();
  if (['int', 'smallint', 'tinyint', 'bigint'].includes(t)) return sql.Int;
  if (t === 'bit') return sql.Bit;
  if (['decimal', 'numeric', 'float', 'real', 'money', 'smallmoney'].includes(t)) return sql.Decimal;
  if (['datetime', 'datetime2', 'date', 'smalldatetime', 'datetimeoffset'].includes(t)) return sql.DateTime;
  if (t === 'uniqueidentifier') return sql.UniqueIdentifier;
  return sql.VarChar;
}

// A partir de INFORMATION_SCHEMA.COLUMNS (con IS_NULLABLE/COLUMN_DEFAULT), qué columnas hay
// que rellenar sí o sí en un INSERT — NOT NULL, sin default, y no ya cubiertas a mano
// (identity, la columna de nombre, o las que ya se van a insertar explícitamente). Sustituye
// a la lista fija de nombres "conocidos" (Fecha/NumElem/Tipo/EnviarGrupo) que antes había que
// ampliar a mano — y con ella, sacar una nueva versión — cada vez que una farmacia real tenía
// una columna NOT NULL distinta.
function columnasObligatorias(colsInfo, yaCubiertas) {
  return colsInfo
    .filter(c => c.IS_NULLABLE === 'NO' && !c.COLUMN_DEFAULT && !yaCubiertas.has(c.COLUMN_NAME))
    .map(c => ({ nombre: c.COLUMN_NAME, valor: valorSeguroPorTipo(c.DATA_TYPE) }))
    .filter(c => c.valor != null);
}

// Intenta el INSERT y, si SQL Server lo rechaza por una columna NOT NULL que
// columnasObligatorias no había detectado (metadata desactualizada, columna añadida después
// del barrido de esquema…), parsea el nombre de esa columna del propio mensaje de error de
// SQL Server ("Cannot insert the value NULL into column 'X'…") y reintenta añadiéndola — red
// de seguridad además del chequeo proactivo, no en vez de él. Hasta 5 columnas nuevas
// descubiertas así en una misma llamada (instalaciones reales pueden tener varias columnas
// NOT NULL que la metadata no reflejaba bien) — para la MISMA columna solo se prueba una vez;
// si vuelve a fallar (p.ej. un CHECK o FOREIGN KEY que un valor genérico no puede satisfacer),
// se rinde y devuelve el error de SQL Server tal cual para que quede reportado.
async function insertarConReintentoPorColumna(p, tabla, colsInfo, columnasBase, valoresBase, params, opts = {}) {
  const { outputCol, guardSql, idConocido } = opts;
  let columnas = [...columnasBase];
  let valores  = [...valoresBase];
  const yaProbadas = new Set(columnas);
  // Si el id ya se conoce de antemano (caso IdLista NO autonumérico: se calcula a mano
  // MAX(IdLista)+1 antes de insertar, ver asegurarListas) no hace falta pedirle nada a SQL
  // Server tras el INSERT — ni OUTPUT ni SCOPE_IDENTITY() — se devuelve tal cual.
  let usarOutput = !!outputCol && idConocido == null;
  for (let intento = 0; intento < 6; intento++) {
    const req = p.request();
    for (const prm of params) req.input(prm.nombre, prm.tipo, prm.valor);
    const outputClause = usarOutput ? ` OUTPUT INSERTED.${outputCol} AS id` : '';
    // SCOPE_IDENTITY() en la MISMA query (mismo lote/conexión) que el INSERT — una consulta
    // aparte podría caer en otra conexión del pool y devolver el identity de otra sesión.
    const selectIdentity = (outputCol && !usarOutput && idConocido == null) ? `; SELECT SCOPE_IDENTITY() AS id` : '';
    try {
      const r = await req.query(
        `${guardSql || ''}INSERT INTO ${tabla} (${columnas.join(', ')})${outputClause} VALUES (${valores.join(', ')})${selectIdentity}`
      );
      if (idConocido != null) return { ok: true, id: idConocido };
      const recordsets = r.recordsets && r.recordsets.length ? r.recordsets : [r.recordset];
      const ultimo = recordsets[recordsets.length - 1];
      return { ok: true, id: ultimo?.[0]?.id };
    } catch (err) {
      // Visto en producción (jose, 30/08/2026): ListaArticu con triggers activos en esa
      // instalación concreta — SQL Server no permite OUTPUT sin INTO si la tabla tiene
      // triggers habilitados. Se reintenta sin OUTPUT, recuperando el id con SCOPE_IDENTITY()
      // en su lugar (mismo intento, no cuenta como columna nueva descubierta).
      if (usarOutput && /OUTPUT clause without INTO clause/i.test(err.message)) {
        usarOutput = false;
        continue;
      }
      const colFaltante = /column '([^']+)'/i.exec(err.message)?.[1];
      const info = colFaltante && colsInfo.find(c => c.COLUMN_NAME === colFaltante);
      const valorExtra = info && valorSeguroPorTipo(info.DATA_TYPE);
      if (colFaltante && !yaProbadas.has(colFaltante) && valorExtra != null) {
        columnas.push(colFaltante);
        valores.push(valorExtra);
        yaProbadas.add(colFaltante);
        continue;
      }
      return { ok: false, error: err.message };
    }
  }
  return { ok: false, error: `Se agotaron los reintentos de columnas para ${tabla}` };
}

// Si una columna obligatoria es además clave foránea, un valor genérico (0, NEWID()…) casi
// siempre viola la FK — en vez de adivinar, se busca un valor real ya existente en la tabla
// referenciada. `topValoresFk` cachea por (tabla,columna) dentro de un mismo sync para no
// repetir la consulta en cada lista creada.
const cacheValoresFk = new Map();
async function valorFkExistente(p, tablaRef, columnaRef) {
  const clave = `${tablaRef}.${columnaRef}`;
  if (cacheValoresFk.has(clave)) return cacheValoresFk.get(clave);
  const r = await p.request().query(`SELECT TOP 1 ${columnaRef} AS v FROM ${tablaRef}`).catch(() => ({ recordset: [] }));
  const v = r.recordset[0]?.v ?? null;
  cacheValoresFk.set(clave, v);
  return v;
}

async function obtenerForeignKeys(p, tabla) {
  const r = await p.request().query(`
    SELECT c.name AS columna, rt.name AS tabla_ref, rc.name AS columna_ref
    FROM sys.foreign_keys fk
    JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
    JOIN sys.columns c  ON c.object_id  = fkc.parent_object_id     AND c.column_id  = fkc.parent_column_id
    JOIN sys.tables  rt ON rt.object_id = fk.referenced_object_id
    JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id
    WHERE fk.parent_object_id = OBJECT_ID('${tabla}')
  `).catch(() => ({ recordset: [] }));
  return r.recordset;
}

// Prefijo (21/09/2026, petición explícita del titular tras el rebrand a XestFarma: "a partir
// de ahora en las farmas nuevas cambiemos el prefijo") — "NF" es el histórico, "XF" el
// actual. Una farmacia que YA tiene alguna lista "NF - X" sigue usando ese prefijo (con el
// formato de nombre legacy, CON guion) para cualquier lista nueva que le falte — nunca se
// mezclan "NF - X" y "XF Y" dentro de la misma instalación. Solo una farmacia sin NINGUNA
// lista "NF - %" todavía (instalación nueva de verdad, o una que ya las borró todas — caso
// real Jose, 02/10/2026: "la voy a borrar todas... me las creas tú") arranca con el prefijo
// actual y el formato de nombre nuevo (ver resolverNombreLista). Deliberadamente no migra
// nada solo: las listas "NF - X" ya creadas se quedan así para siempre salvo homologación
// explícita (ver homologarNombresListas).
// 02/10/2026: ya NO distingue familia 'base'/'pub' — Receta y Publicitarios comparten ahora
// las mismas 12 listas XF (petición explícita: "se meten publicitarios y receta juntos"),
// así que ya no hace falta un prefijo distinto para no chocar de nombre.
async function resolverPrefijoListas(p, colNombre) {
  const r = await p.request()
    .input('patron', sql.VarChar, `NF - %`)
    .query(`SELECT TOP 1 1 AS x FROM ListaArticu WHERE ${colNombre} LIKE @patron`)
    .catch(() => ({ recordset: [] }));
  return r.recordset.length ? 'NF' : 'XF';
}
// Nombre visible de una lista: formato legacy "NF - BUCKET" (prefijo histórico, nunca se
// retoca) o el nuevo "XF ETIQUETA" sin guion y con el texto natural de XF_LABEL (petición
// explícita de Jose, ver XF_LABEL). `bucket` es la clave interna (INCENTIVADOS_STAR, verde...).
function resolverNombreLista(prefijo, bucket) {
  return prefijo === 'XF' ? `XF ${XF_LABEL[bucket] || bucket}` : `NF - ${bucket}`;
}

// Genérico: crea (si faltan) las listas de un "esquema" bucket→env var — usado para las 7 de
// categoría (CATEGORIA_ENV), las 4 de color de margen (COLOR_ENV) y la Lista Roja
// (LISTA_ROJA_ENV). Reutilizar esto en vez de duplicar la función evita que un fix (p.ej. las
// columnas extra de ListaArticu) se aplique a una y se olvide en la otra.
async function asegurarListas(envMap) {
  const p = await getPool();

  const tblR = await p.request().query(`SELECT name FROM sys.tables WHERE name = 'ListaArticu'`)
    .catch(() => ({ recordset: [] }));
  if (!tblR.recordset.length) {
    const motivo = 'no existe la tabla ListaArticu';
    log.warn('Auto-creación de listas omitida: ' + motivo);
    return { omitida: true, motivo };
  }
  const colsR = await p.request().query(
    `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT, CHARACTER_MAXIMUM_LENGTH FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'ListaArticu'`
  ).catch(() => ({ recordset: [] }));
  const colsInfo = colsR.recordset;
  const cols = new Set(colsInfo.map(r => String(r.COLUMN_NAME)));
  const colNombre = await resolverAtributoColumna({
    entidad: 'LISTA_ARTICU', atributo: 'nombre', candidatos: ['Nombre', 'Descripcion'],
    columnasReales: cols, descripcion: 'Columna de ListaArticu con el nombre/descripción visible de cada lista de artículos.',
  });
  if (!colNombre) {
    const motivo = 'ListaArticu no tiene columna Nombre/Descripcion reconocible';
    log.warn('Auto-creación de listas omitida: ' + motivo);
    return { omitida: true, motivo };
  }
  const identityR = await p.request().query(
    `SELECT COLUMNPROPERTY(OBJECT_ID('ListaArticu'), 'IdLista', 'IsIdentity') AS es_identity`
  ).catch(() => ({ recordset: [] }));
  // Caso real visto en Jose-2: IdLista es un INT PRIMARY KEY normal, NO autonumérico — antes
  // esto hacía renunciar a crear listas por completo. En vez de exigir identity, si no lo es
  // se calcula a mano el siguiente id libre (MAX(IdLista)+1) antes de cada INSERT — se
  // recalcula en cada vuelta del bucle, así que ve el id recién insertado de la lista
  // anterior dentro de este mismo ciclo (nunca colisiona consigo mismo).
  const esIdentity = identityR.recordset[0]?.es_identity === 1;

  // ListaArticu suele tener más columnas que Nombre/Descripcion (caso real visto en Jose-2:
  // Fecha, NumElem, Tipo, EnviarGrupo) — el barrido de esquema no captura si son NOT NULL sin
  // default, así que en vez de asumir que solo Nombre/Descripcion son obligatorias, se
  // detectan directamente por metadata (columnasObligatorias) y se rellenan con un valor
  // seguro según su tipo. El reintento por error (insertarConReintentoPorColumna) cubre
  // además cualquier NOT NULL que la metadata no reflejara.
  const obligatorias = columnasObligatorias(colsInfo, new Set(['IdLista', colNombre]));

  // Antes de adivinar por tipo, se mira si ya existe una lista real en Farmatic (una propia
  // de la farmacia, o una "NextFarma - X" creada en un ciclo anterior) y se copian sus
  // valores para las columnas obligatorias — un valor que YA está en una fila real es, por
  // definición, válido para cualquier CHECK/FOREIGN KEY que tenga la tabla, sin necesidad de
  // conocer esas restricciones de antemano. Si no hay ninguna fila (instalación sin listas
  // todavía), se cae a mirar si la columna es una FK con datos en la tabla referenciada, y
  // en último caso a un valor genérico por tipo (valorSeguroPorTipo).
  const referenciaR = await p.request().query(`SELECT TOP 1 * FROM ListaArticu`).catch(() => ({ recordset: [] }));
  const filaReferencia = referenciaR.recordset[0] || null;
  const fks = await obtenerForeignKeys(p, 'ListaArticu');
  const fkPorColumna = new Map(fks.map(f => [f.columna, f]));

  const obligatoriasResueltas = [];
  for (const c of obligatorias) {
    const info = colsInfo.find(ci => ci.COLUMN_NAME === c.nombre);
    if (filaReferencia && filaReferencia[c.nombre] != null) {
      obligatoriasResueltas.push({ ...c, valorReal: filaReferencia[c.nombre], tipoBind: sqlTipoBind(info?.DATA_TYPE) });
      continue;
    }
    const fk = fkPorColumna.get(c.nombre);
    if (fk) {
      const real = await valorFkExistente(p, fk.tabla_ref, fk.columna_ref);
      if (real != null) { obligatoriasResueltas.push({ ...c, valorReal: real, tipoBind: sqlTipoBind(info?.DATA_TYPE) }); continue; }
    }
    obligatoriasResueltas.push(c); // sin fila de referencia ni FK con datos — valor genérico por tipo
  }

  // La columna de nombre puede tener menos hueco del que ocupa "NextFarma - CATEGORIA" —
  // se recorta al límite real en vez de arriesgarse a un truncamiento que a veces ni siquiera
  // nombra la columna en el mensaje de error (no se podría reintentar sobre eso).
  const maxNombre = colsInfo.find(c => c.COLUMN_NAME === colNombre)?.CHARACTER_MAXIMUM_LENGTH;

  const columnasBase = [colNombre, ...obligatoriasResueltas.map(c => c.nombre)];

  // Detección de lista "fantasma" (02/10/2026, caso real Jose: "la voy a borrar todas... me
  // las creas tú") — hasta ahora, una vez un bucket tenía su env var puesta, se consideraba
  // "ya configurado" para siempre, aunque la lista hubiera desaparecido de Farmatic (borrada
  // a mano). Sin esto, borrar las listas nunca las volvía a crear: el env var seguía apuntando
  // a un IdLista que ya no existe. Se comprueba de una vez con un solo SELECT (no una consulta
  // por bucket) y se limpia el env var de cualquiera que ya no exista, para que caiga en
  // `faltantes` como si nunca se hubiera configurado.
  const idsConfigurados = Object.entries(envMap)
    .map(([bucket, envKey]) => ({ bucket, envKey, id: parseInt(process.env[envKey], 10) }))
    .filter(x => Number.isInteger(x.id));
  if (idsConfigurados.length) {
    const existenR = await p.request().query(
      `SELECT IdLista FROM ListaArticu WHERE IdLista IN (${idsConfigurados.map(x => x.id).join(',')})`
    ).catch(() => ({ recordset: [] }));
    const existentes = new Set(existenR.recordset.map(r => r.IdLista));
    for (const x of idsConfigurados) {
      if (!existentes.has(x.id)) {
        log.warn(`La lista configurada para "${x.bucket}" (IdLista ${x.id}) ya no existe en Farmatic — se vuelve a crear.`);
        delete process.env[x.envKey];
      }
    }
  }

  const creadas = [];
  const fallos = [];
  const faltantes = Object.keys(envMap).filter(bucket => !process.env[envMap[bucket]]);
  // Resuelto una sola vez por llamada (no por bucket) — solo si de verdad hay algo que
  // crear, para no gastar una consulta de más en el caso normal (todo ya configurado).
  const prefijoNombre = faltantes.length ? await resolverPrefijoListas(p, colNombre) : null;
  for (const bucket of faltantes) {
    // Nombre de ListaArticu suele ser un VARCHAR muy corto (visto en producción/test: 22
    // caracteres) — con nombres de bucket largos (INCENTIVADOS_STAR, MAX_ROTACION_A) el límite
    // real importa; se recorta al hueco real en vez de arriesgarse a un truncamiento silencioso.
    const nombreLista = resolverNombreLista(prefijoNombre, bucket);
    const nombreAjustado = (maxNombre > 0 && nombreLista.length > maxNombre)
      ? nombreLista.slice(0, maxNombre) : nombreLista;
    const columnas = [...columnasBase];
    const valores  = ['@nombre'];
    const params   = [{ nombre: 'nombre', tipo: sql.VarChar, valor: nombreAjustado }];
    obligatoriasResueltas.forEach((c, i) => {
      if (c.valorReal != null) {
        const pname = `real${i}`;
        valores.push(`@${pname}`);
        params.push({ nombre: pname, tipo: c.tipoBind, valor: c.valorReal });
      } else {
        valores.push(c.valor);
      }
    });
    let idConocido = null;
    if (!esIdentity) {
      const siguienteR = await p.request().query(`SELECT ISNULL(MAX(IdLista), 0) + 1 AS siguiente FROM ListaArticu`)
        .catch(() => ({ recordset: [{ siguiente: null }] }));
      const siguienteId = siguienteR.recordset[0]?.siguiente;
      if (!siguienteId) {
        log.warn(`No se pudo calcular el siguiente IdLista para ${bucket} (no autonumérico)`);
        fallos.push(`${bucket}: no se pudo calcular un IdLista libre`);
        continue;
      }
      columnas.push('IdLista');
      valores.push('@idlista');
      params.push({ nombre: 'idlista', tipo: sql.Int, valor: siguienteId });
      idConocido = siguienteId;
    }
    const resultado = await insertarConReintentoPorColumna(
      p, 'ListaArticu', colsInfo, columnas, valores, params, { outputCol: 'IdLista', idConocido }
    );
    if (resultado.ok && resultado.id) {
      creadas.push({ categoria: bucket, lista_id: resultado.id });
      process.env[envMap[bucket]] = String(resultado.id);
      // Círculo de color (02/10/2026, documento del titular) — solo los buckets de color
      // (verde/amarillo/gris/negro/rojo) tienen una entrada en XF_REPRESENTA_COLOR; las 7 de
      // categoría no. Best-effort: aplicarColorALista ya loguea y sigue si falla.
      if (pintarColoresListas && XF_REPRESENTA_COLOR[bucket] != null) await aplicarColorALista(resultado.id, XF_REPRESENTA_COLOR[bucket]);
    } else if (!resultado.ok) {
      log.warn(`No se pudo crear la lista de ${bucket}:`, resultado.error);
      fallos.push(`${bucket}: ${resultado.error}`);
    }
  }

  const listaIdPorBucket = new Map();
  for (const bucket of Object.keys(envMap)) {
    const id = process.env[envMap[bucket]];
    if (id) listaIdPorBucket.set(bucket, parseInt(id, 10));
  }
  return { creadas, fallos, listaIdPorBucket };
}
const asegurarListasCategoria = () => asegurarListas(CATEGORIA_ENV);
const asegurarListasColor     = () => asegurarListas(COLOR_ENV);

// Homologación de nombres (31/08/2026) — acción explícita, gated por su propio candado
// (farmatic_homologar_nombres_listas), NUNCA automática por defecto: farmacias que ya usaban
// el auto-creador desde antes del acortado de prefijos (ver asegurarListas más arriba) se
// quedaron con listas "NextFarma - X" en vez de "NF - X" (caso real: jose-2). Solo renombra
// listas YA configuradas (su variable LIST_* apunta a un IdLista real) — nunca crea ni borra
// nada, así que es seguro repetirlo en cada ciclo (si el nombre ya coincide, no toca la fila).
// Deliberadamente NO incluye LISTA_ROJA_ENV: esa lista suele ser una que la propia farmacia ya
// tenía con su propio nombre antes de que existiera este módulo (ver reconciliarColoresPublicitarios) —
// renombrarla sería tocar algo que el titular reconoce por su nombre, no una lista nuestra.
async function homologarNombresListas(envMap, prefijoNombre) {
  const p = await getPool();
  const colsR = await p.request().query(
    `SELECT COLUMN_NAME, CHARACTER_MAXIMUM_LENGTH FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'ListaArticu'`
  ).catch(() => ({ recordset: [] }));
  const cols = new Set(colsR.recordset.map(r => String(r.COLUMN_NAME)));
  const colNombre = await resolverAtributoColumna({
    entidad: 'LISTA_ARTICU', atributo: 'nombre', candidatos: ['Nombre', 'Descripcion'],
    columnasReales: cols, descripcion: 'Columna de ListaArticu con el nombre/descripción visible de cada lista de artículos.',
  });
  if (!colNombre) return { omitida: true, motivo: 'ListaArticu no tiene columna Nombre/Descripcion reconocible' };
  const maxNombre = colsR.recordset.find(c => c.COLUMN_NAME === colNombre)?.CHARACTER_MAXIMUM_LENGTH;

  let renombradas = 0;
  const fallos = [];
  for (const [bucket, envKey] of Object.entries(envMap)) {
    const id = parseInt(process.env[envKey], 10);
    if (!id) continue; // no configurada todavía — nada que homologar
    const nombreCanonico = resolverNombreLista(prefijoNombre || 'XF', bucket);
    const nombreAjustado = (maxNombre > 0 && nombreCanonico.length > maxNombre)
      ? nombreCanonico.slice(0, maxNombre) : nombreCanonico;
    try {
      const actualR = await p.request().input('id', sql.Int, id).query(`SELECT ${colNombre} AS nombre FROM ListaArticu WHERE IdLista = @id`);
      const nombreActual = actualR.recordset[0]?.nombre;
      if (nombreActual == null) continue; // la lista ya no existe en Farmatic — no recrear aquí
      if (nombreActual === nombreAjustado) continue; // ya homologada
      await p.request().input('id', sql.Int, id).input('nombre', sql.VarChar, nombreAjustado)
        .query(`UPDATE ListaArticu SET ${colNombre} = @nombre WHERE IdLista = @id`);
      renombradas++;
    } catch (err) {
      fallos.push(`${bucket}: ${err.message}`);
    }
  }
  return { renombradas, fallos };
}
// Limpieza de listas de Publicitarios anteriores al 02/10/2026 (reconciliarColoresPublicitarios
// pasó a compartir las 4 listas de color con Receta ese día, ver comentario ahí) — las "NF Pub -
// verde/amarillo/gris/favoritos" dejaron de usarse pero nadie las borraba (el sync nunca borra
// nada por su cuenta — excepción deliberada aquí, con candado propio y un patrón de nombre muy
// específico: solo listas que empiecen por "NF Pub - " o "NextFarma Pub - ", el prefijo EXCLUSIVO
// del esquema viejo de Publicitarios. Nunca coincide con una lista de categoría o de color
// compartida (no llevan "Pub"), ni con la Lista Roja, ni con una lista propia de la farmacia.
async function limpiarListasPublicitariosLegadas() {
  const p = await getPool();
  const tblR = await p.request().query(`SELECT name FROM sys.tables WHERE name = 'ListaArticu'`).catch(() => ({ recordset: [] }));
  if (!tblR.recordset.length) return { omitida: true, motivo: 'no existe ListaArticu' };
  const colsR = await p.request().query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'ListaArticu'`).catch(() => ({ recordset: [] }));
  const cols = new Set(colsR.recordset.map(r => String(r.COLUMN_NAME)));
  const colNombre = await resolverAtributoColumna({
    entidad: 'LISTA_ARTICU', atributo: 'nombre', candidatos: ['Nombre', 'Descripcion'],
    columnasReales: cols, descripcion: 'Columna de ListaArticu con el nombre/descripción visible de cada lista de artículos.',
  });
  if (!colNombre) return { omitida: true, motivo: 'ListaArticu no tiene columna Nombre/Descripcion reconocible' };
  const r = await p.request().query(
    `SELECT IdLista, ${colNombre} AS nombre FROM ListaArticu WHERE ${colNombre} LIKE 'NF Pub - %' OR ${colNombre} LIKE 'NextFarma Pub - %'`
  ).catch(() => ({ recordset: [] }));
  const borradas = [];
  const fallos = [];
  for (const row of r.recordset) {
    try {
      await p.request().input('id', sql.Int, row.IdLista).query(`DELETE FROM ItemListaArticu WHERE XItem_IdLista = @id`);
      await p.request().input('id', sql.Int, row.IdLista).query(`DELETE FROM ListaArticu WHERE IdLista = @id`);
      borradas.push({ id: row.IdLista, nombre: row.nombre });
    } catch (err) {
      fallos.push(`${row.nombre} (IdLista ${row.IdLista}): ${err.message}`);
    }
  }
  return { borradas, fallos };
}

const homologarNombresListasCategoria = () => homologarNombresListas(CATEGORIA_ENV, 'XF');
const homologarNombresListasColor     = () => homologarNombresListas(COLOR_ENV, 'XF');

// Limpieza de listas XF duplicadas (09/10/2026, caso real jose: "se le han duplicado las
// listas") — causa encontrada: un "Guardar configuración" del Asistente con el paso de Listas
// vacío (desplegables sin cargar) sobreescribía cfg.wizard entero, perdiendo los IdLista ya
// configurados; el siguiente ciclo, al no reconocer ninguno, volvía a crear las 12 de cero con
// IDs nuevos (138-144 → 161-167, p.ej.) — ya arreglado en el Electron (wizard-save deja de
// borrar estos campos con un valor vacío), pero esto limpia lo que ya quedó duplicado.
// Agrupa por NOMBRE exacto ("XF STAR", "XF VERDE"...): si hay más de un IdLista con el mismo
// nombre, se queda el que esté configurado ahora mismo (o si ninguno lo está, el que tenga más
// artículos) y se borran los demás — pero SOLO si están vacíos. Una duplicada con contenido
// real nunca se borra sola (podría ser una lista propia de la farmacia que coincide de nombre
// por casualidad, o un fallo a medias dejando CN huérfanos ahí) — se deja y se reporta para que
// alguien la mire a mano.
async function limpiarListasXFDuplicadas() {
  const p = await getPool();
  const tblR = await p.request().query(`SELECT name FROM sys.tables WHERE name = 'ListaArticu'`).catch(() => ({ recordset: [] }));
  if (!tblR.recordset.length) return { omitida: true, motivo: 'no existe ListaArticu' };
  const colsR = await p.request().query(`SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'ListaArticu'`).catch(() => ({ recordset: [] }));
  const cols = new Set(colsR.recordset.map(r => String(r.COLUMN_NAME)));
  const colNombre = await resolverAtributoColumna({
    entidad: 'LISTA_ARTICU', atributo: 'nombre', candidatos: ['Nombre', 'Descripcion'],
    columnasReales: cols, descripcion: 'Columna de ListaArticu con el nombre/descripción visible de cada lista de artículos.',
  });
  if (!colNombre) return { omitida: true, motivo: 'ListaArticu no tiene columna Nombre/Descripcion reconocible' };

  const r = await p.request().query(`
    SELECT l.IdLista AS id, LTRIM(RTRIM(l.${colNombre})) AS nombre, COUNT(i.XItem_IdArticu) AS n_items
      FROM ListaArticu l
      LEFT JOIN ItemListaArticu i ON i.XItem_IdLista = l.IdLista
     WHERE l.${colNombre} LIKE 'XF %'
     GROUP BY l.IdLista, l.${colNombre}
  `).catch(() => ({ recordset: [] }));
  if (!r.recordset.length) return { borradas: [], conservadas_con_contenido: [] };

  const TODOS_LOS_ENV = { ...CATEGORIA_ENV, ...COLOR_ENV, ...LISTA_ROJA_ENV };
  const idsConfigurados = new Set(
    Object.values(TODOS_LOS_ENV).map(envKey => parseInt(process.env[envKey], 10)).filter(Number.isFinite)
  );

  const porNombre = new Map();
  for (const row of r.recordset) {
    const nombre = row.nombre;
    if (!porNombre.has(nombre)) porNombre.set(nombre, []);
    porNombre.get(nombre).push({ id: row.id, n_items: Number(row.n_items) });
  }

  const borradas = [];
  const conservadasConContenido = [];
  for (const [nombre, filas] of porNombre) {
    if (filas.length < 2) continue;
    const configurada = filas.find(f => idsConfigurados.has(f.id));
    const aConservar = configurada || [...filas].sort((a, b) => b.n_items - a.n_items)[0];
    for (const fila of filas) {
      if (fila.id === aConservar.id) continue;
      if (fila.n_items > 0) {
        conservadasConContenido.push(`${nombre} (IdLista ${fila.id}, ${fila.n_items} artículos) — duplicada de ${aConservar.id} pero con contenido, no se borra sola`);
        continue;
      }
      try {
        await p.request().input('id', sql.Int, fila.id).query(`DELETE FROM ItemListaArticu WHERE XItem_IdLista = @id`);
        await p.request().input('id', sql.Int, fila.id).query(`DELETE FROM ListaArticu WHERE IdLista = @id`);
        // Se borra también su círculo (si tenía) — un IdLista borrado puede reciclarse para una
        // lista nueva más adelante (ver quitarColorDeLista), y sin esto esa lista nueva
        // heredaría el color de la que acabamos de borrar.
        await quitarColorDeLista(fila.id);
        borradas.push({ id: fila.id, nombre, conservada: aConservar.id });
      } catch (err) {
        conservadasConContenido.push(`${nombre} (IdLista ${fila.id}): no se pudo borrar — ${err.message}`);
      }
    }
  }
  return { borradas, conservadas_con_contenido: conservadasConContenido };
}

// Reconcilia el favorito_cn que YA calcula XestFarma (grupos_homogeneos, mandado por
// /api/sync/categorias-actuales) contra las 7 listas de categoría — mismo patrón de
// reconciliación completa que reconciliarCnsPorColor para VERDE/AMARILLO/GRIS/NEGRO (mueve de
// lista si la categoría cambió, nunca dos veces), en vez de depender de "cambios pendientes"
// (procesarCambiosPendientes es un DELTA: solo aplica cambios desde que se activa, nunca hace
// un backfill de lo que ya existía) ni de sembrarFavoritosReales/fetchFavoritosActuales
// (detectaba el favorito LEYENDO esas mismas listas — circular: si se crean vacías nunca hay
// nada que detectar ahí, confirmado en jose: NumElem NULL en las 7 desde su creación).
// 09/10/2026, petición explícita del titular: "los favs de xestfarma son los que tiene que
// poner en las listas de categorías" — ya no se detecta nada, se escribe directamente.
async function reconciliarFavoritosCategoria(categoriasActuales) {
  const aseguradas = await asegurarListasCategoria();
  if (aseguradas.omitida) return aseguradas;
  const { creadas, fallos, listaIdPorBucket } = aseguradas;
  const p = await getPool();
  const todasLasListas = [...listaIdPorBucket.values()];

  const pares = (categoriasActuales || [])
    .filter(r => r.favorito_cn != null)
    .map(r => ({ cn: Number(r.favorito_cn), categoria: r.categoria }));

  if (!pares.length) return { creadas, fallos_creacion: fallos, sembrados: 0, movidos: 0, fallos_siembra: [] };

  const itemColsR = await p.request().query(
    `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'ItemListaArticu'`
  ).catch(() => ({ recordset: [] }));
  const itemColsInfo = itemColsR.recordset;
  const itemObligatorias = columnasObligatorias(itemColsInfo, new Set(['XItem_IdLista', 'XItem_IdArticu']));
  const itemColumnasBase = ['XItem_IdLista', 'XItem_IdArticu', ...itemObligatorias.map(c => c.nombre)];
  const itemValoresBase  = ['@lista', '@cn', ...itemObligatorias.map(c => c.valor)];

  let sembrados = 0, movidos = 0;
  const fallosSiembra = [];
  for (const { cn, categoria } of pares) {
    const listaId = listaIdPorBucket.get(categoria) || listaIdPorBucket.get('RESTO');
    if (!listaId) continue;
    const listasAQuitar = todasLasListas.filter(id => id !== listaId);

    // Misma transacción borrado+inserción que reconciliarCnsPorColor (ver ahí el motivo):
    // un fallo a medias no debe dejar el CN fuera de todas las listas ni duplicado en dos.
    const tx = new sql.Transaction(p);
    await tx.begin();
    try {
      let movidosCn = 0;
      if (listasAQuitar.length) {
        const actualR = await tx.request()
          .input('cn', sql.Int, cn)
          .query(`SELECT XItem_IdLista FROM ItemListaArticu WHERE XItem_IdArticu = @cn AND XItem_IdLista IN (${listasAQuitar.join(',')})`);
        for (const row of actualR.recordset) {
          await tx.request()
            .input('lista', sql.Int, row.XItem_IdLista)
            .input('cn', sql.Int, cn)
            .query(`DELETE FROM ItemListaArticu WHERE XItem_IdLista = @lista AND XItem_IdArticu = @cn`);
          movidosCn++;
        }
      }
      const resultado = await insertarConReintentoPorColumna(
        tx, 'ItemListaArticu', itemColsInfo, itemColumnasBase, itemValoresBase,
        [{ nombre: 'lista', tipo: sql.Int, valor: listaId }, { nombre: 'cn', tipo: sql.Int, valor: cn }],
        { guardSql: 'IF NOT EXISTS (SELECT 1 FROM ItemListaArticu WHERE XItem_IdLista = @lista AND XItem_IdArticu = @cn) ' }
      );
      if (!resultado.ok) throw new Error(resultado.error);
      await tx.commit();
      movidos += movidosCn;
      sembrados++;
    } catch (err) {
      await tx.rollback().catch(() => {});
      log.warn(`No se pudo sembrar favorito CN ${cn} en categoría ${categoria} (revertido, se reintenta en el siguiente sync):`, err.message);
      fallosSiembra.push(`CN ${cn} (${categoria}): ${err.message}`);
    }
  }
  if (creadas.length) log.info(`✓ Listas de categoría creadas en Farmatic: ${creadas.length}`);
  if (sembrados > 0) log.info(`✓ Favoritos de categoría sembrados/confirmados: ${sembrados}`);
  if (movidos > 0) log.info(`✓ CN movidos de lista de categoría: ${movidos}`);
  return { creadas, fallos_creacion: fallos, sembrados, movidos, fallos_siembra: fallosSiembra };
}

// Reconcilia TODOS los CN de un color (verde/amarillo/gris) contra las listas XF compartidas
// — no solo el favorito (02/10/2026, petición explícita tras plantear el conflicto de
// significado con Publicitarios: "mejor no, no solo favs, todo los de ese color" — se acepta
// que las 5 listas ya no son "solo mis favoritos", son "todo lo que tiene ese color", igual en
// Receta que en Publicitarios). Compartida entre reconciliarFavoritosColor (Receta: un color
// por CN de cada GH, calculado en /api/sync/colores-actuales) y reconciliarColoresPublicitarios
// (Publicitarios: un color por CN de cada GP) — mismo propósito, mismas 3 listas físicas.
// Cada ciclo hay que comprobar si el CN ya está en OTRA lista de color (porque cambió desde el
// ciclo anterior) y, si es así, quitarlo de ahí antes de meterlo en la que le corresponde
// ahora — si no, un CN que pasa de verde a gris se quedaría "duplicado" para siempre. Un color
// null (p. ej. Publicitarios: ni top-2 ni supera al favorito) saca el CN de TODAS las listas
// de color en vez de dejarlo pegado donde estuviera.
async function reconciliarCnsPorColor(pares, etiqueta) {
  const aseguradas = await asegurarListasColor();
  if (aseguradas.omitida) return aseguradas;
  const { creadas, fallos, listaIdPorBucket } = aseguradas;
  const p = await getPool();
  const todasLasListasColor = [...listaIdPorBucket.values()];

  if (!pares.length) return { creadas, fallos_creacion: fallos, coloreados: 0, movidos: 0, fallos_siembra: [] };

  const itemColsR = await p.request().query(
    `SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'ItemListaArticu'`
  ).catch(() => ({ recordset: [] }));
  const itemColsInfo = itemColsR.recordset;
  const itemObligatorias = columnasObligatorias(itemColsInfo, new Set(['XItem_IdLista', 'XItem_IdArticu']));
  const itemColumnasBase = ['XItem_IdLista', 'XItem_IdArticu', ...itemObligatorias.map(c => c.nombre)];
  const itemValoresBase  = ['@lista', '@cn', ...itemObligatorias.map(c => c.valor)];

  let coloreados = 0, movidos = 0;
  const fallosSiembra = [];
  for (const { cn, color } of pares) {
    // color puede venir null desde el 31/08/2026 (regla nueva del semáforo: ni top-2 ni supera
    // al favorito → sin color, ni siquiera "gris" como antes). Antes esto se saltaba entero
    // (`if (!listaId) continue`) y un CN que dejaba de tener color se quedaba PEGADO para
    // siempre en la lista donde estuviera (nunca se volvía a tocar) — ahora, sin color, se
    // saca de TODAS las listas de color en vez de dejarlo intacto.
    const listaId = color != null ? listaIdPorBucket.get(color) : null;
    const listasAQuitar = listaId ? todasLasListasColor.filter(id => id !== listaId) : todasLasListasColor;
    if (!listasAQuitar.length && !listaId) continue; // nada que hacer para este CN

    // Borrado e inserción en una única transacción (mismo motivo que procesarCambiosPendientes,
    // ver ahí): antes eran pasos sueltos y un fallo justo entre medias dejaba el CN sin ningún
    // color asignado, o en dos listas a la vez, hasta el siguiente sync.
    const tx = new sql.Transaction(p);
    await tx.begin();
    try {
      let movidosCn = 0;
      if (listasAQuitar.length) {
        const actualR = await tx.request()
          .input('cn', sql.Int, cn)
          .query(`SELECT XItem_IdLista FROM ItemListaArticu WHERE XItem_IdArticu = @cn AND XItem_IdLista IN (${listasAQuitar.join(',')})`);
        for (const row of actualR.recordset) {
          await tx.request()
            .input('lista', sql.Int, row.XItem_IdLista)
            .input('cn', sql.Int, cn)
            .query(`DELETE FROM ItemListaArticu WHERE XItem_IdLista = @lista AND XItem_IdArticu = @cn`);
          movidosCn++;
        }
      }
      if (listaId) {
        const resultado = await insertarConReintentoPorColumna(
          tx, 'ItemListaArticu', itemColsInfo, itemColumnasBase, itemValoresBase,
          [{ nombre: 'lista', tipo: sql.Int, valor: listaId }, { nombre: 'cn', tipo: sql.Int, valor: cn }],
          { guardSql: 'IF NOT EXISTS (SELECT 1 FROM ItemListaArticu WHERE XItem_IdLista = @lista AND XItem_IdArticu = @cn) ' }
        );
        if (!resultado.ok) throw new Error(resultado.error);
      }
      await tx.commit();
      movidos += movidosCn;
      if (listaId) coloreados++;
    } catch (err) {
      await tx.rollback().catch(() => {});
      log.warn(`No se pudo recolorear CN ${cn} (${etiqueta}, revertido, se reintenta en el siguiente sync):`, err.message);
      fallosSiembra.push(`CN ${cn}: ${err.message}`);
    }
  }
  if (creadas.length) log.info(`✓ Listas de color creadas en Farmatic: ${creadas.length}`);
  if (coloreados > 0) log.info(`✓ CN coloreados (${etiqueta}): ${coloreados}`);
  if (movidos > 0) log.info(`✓ CN movidos de lista de color (${etiqueta}): ${movidos}`);
  return { creadas, fallos_creacion: fallos, coloreados, movidos, fallos_siembra: fallosSiembra };
}
// Receta: /api/sync/colores-actuales ya manda {cn, color} por CN (todos los de cada GH, no
// solo el favorito — ver comentario en el endpoint, nextfarma-api).
const reconciliarFavoritosColor = (coloresActuales) =>
  reconciliarCnsPorColor((coloresActuales || []).map(r => ({ cn: Number(r.cn), color: r.color })), 'Receta');
// Publicitarios: cada CN de cada grupo con su propio color (verde/amarillo/gris/null), 'rojo'
// excluido (Lista Roja manual, gestionada aparte por procesarListaNegraPendiente).
// Pone el color de cada una de las 4 listas de color (Receta y Publicitarios comparten las mismas).
// Idempotente: un UPDATE (o INSERT si no hay fila). Así una lista ya existente o creada a mano
// también queda con su color, no solo las que el sync crea de cero.
async function asegurarColoresDeListas() {
  if (!pintarColoresListas) return
  for (const bucket of Object.keys(COLOR_ENV)) {
    const id = process.env[COLOR_ENV[bucket]]
    if (id && XF_REPRESENTA_COLOR[bucket] != null) await aplicarColorALista(Number(id), XF_REPRESENTA_COLOR[bucket])
  }
  // Lista Roja (06/10/2026, petición explícita): el círculo rojo también se repinta aquí —
  // antes solo se pintaba al CREAR la lista desde cero, igual que pasaba con las 4 de color.
  for (const [bucket, envKey] of Object.entries(LISTA_ROJA_ENV)) {
    const id = process.env[envKey]
    if (id && XF_REPRESENTA_COLOR[bucket] != null) await aplicarColorALista(Number(id), XF_REPRESENTA_COLOR[bucket])
  }
  // Las 7 de categoría NUNCA deben tener círculo (09/10/2026, petición explícita: "las listas
  // de favoritos no deberían tener color") — se quita cualquiera que hayan heredado por
  // reciclaje de IdLista de una lista vieja ya borrada que sí tuvo color (ver quitarColorDeLista).
  for (const envKey of Object.values(CATEGORIA_ENV)) {
    const id = process.env[envKey]
    if (id) await quitarColorDeLista(Number(id))
  }
}
const reconciliarColoresPublicitarios = (grupos) =>
  reconciliarCnsPorColor(
    (grupos || []).flatMap(g => (g.cns || []).filter(c => c.color !== 'rojo').map(c => ({ cn: c.cn, color: c.color }))),
    'Publicitarios'
  );

// sembrarFavoritosPublicitarios (lista FAVORITOS dedicada, LIST_PUB_FAVORITOS) eliminada
// (02/10/2026, "se meten publicitarios y receta juntos", ver reconciliarColoresPublicitarios):
// con las 5 listas de color compartidas, estar en VERDE/AMARILLO/GRIS ya implica ser favorito
// — una lista aparte solo para "es favorito" sin color quedaba redundante, y Jose no la pidió
// entre las 12 (STAR/MARGEN A/ROTACIÓN A/ROTACIÓN B/CONSOLIDADO/RESTO/PARADO/VERDE/AMARILLO/
// GRIS/NEGRO/ROJO).

// Fase B — al FINAL del sync (con las ventas de este ciclo ya subidas): para los grupos
// que sigan sin ningún favorito en su lista de categoría (ni real de fase A, ni puesto a
// mano antes), se rellena con el más vendido — calculado en vivo contra el propio
// Farmatic (no depende de que nuestra copia sincronizada esté al día), con el mismo
// filtro anti-ético de siempre. Nunca pisa un favorito ya existente en la lista.
async function completarFavoritosConMasVendido(categoriasActuales) {
  const lcat = getListaCategoria();
  if (!lcat) return null;
  const p = await getPool();
  const listaIds = Object.keys(lcat).map(Number).filter(Number.isFinite);
  if (!listaIds.length) return null;

  const cdb = CONSEJO_DB();
  // ch = CODConjunto oficial del Consejo (igual que en fetchFavoritosActuales), no
  // GeneArti.IdGrupoGen — aquí SIN COALESCE/sintético: esta fase solo tiene sentido dentro
  // de un grupo homogéneo oficial real (no hay "más vendido del grupo" si no hay grupo).
  const yaCubiertosR = await p.request().query(`
    SELECT DISTINCT bpc.CODConjunto AS ch
    FROM ItemListaArticu i
    JOIN ${cdb}.dbo.BP_CONJARTI bpc
      ON LTRIM(RTRIM(bpc.CODIGO)) = LTRIM(RTRIM(CAST(i.XItem_IdArticu AS VARCHAR)))
      AND bpc.CODCCAA = 0
    WHERE i.XItem_IdLista IN (${listaIds.join(',')})
  `).catch(() => ({ recordset: [] }));
  const yaCubiertos = new Set(yaCubiertosR.recordset.map(r => Number(r.ch)));

  const fac = await detectarFiltroFacturada(p);
  const excl = excludedVendors();
  const exclClause = excl.length ? `AND v.XVend_IdVendedor NOT IN (${excl.join(',')})` : '';
  const hoy = new Date();
  const cutoff = (hoy.getFullYear() - 1) * 100 + (hoy.getMonth() + 1); // últimos ~12 meses

  // Un ético nunca puede quedar de favorito (misma regla que en el SaaS) — GeneArti.EFG es
  // la señal ya usada en todo el sistema para distinguir genérico/ético (EFG=1 → GENÉRICO,
  // EFG=0/NULL → ÉTICO, ver fetchProductos()). Sin este filtro, el producto de marca
  // original del grupo homogéneo (que suele tener más ventas históricas que sus genéricos)
  // podía quedar sembrado como favorito inicial de una farmacia nueva.
  const topR = await p.request().query(`
    SELECT ch, cn FROM (
      SELECT bpc.CODConjunto AS ch, lv.Codigo AS cn, SUM(lv.Cantidad) AS uds,
        ROW_NUMBER() OVER (PARTITION BY bpc.CODConjunto ORDER BY SUM(lv.Cantidad) DESC) AS rn
      FROM LineaVenta lv
      INNER JOIN Venta v ON v.IdVenta = lv.IdVenta
      INNER JOIN GeneArti g ON CAST(g.IdArticu AS VARCHAR) = CAST(lv.Codigo AS VARCHAR)
      INNER JOIN ${cdb}.dbo.BP_CONJARTI bpc
        ON LTRIM(RTRIM(bpc.CODIGO)) = LTRIM(RTRIM(CAST(lv.Codigo AS VARCHAR)))
        AND bpc.CODCCAA = 0
      WHERE (v.Ejercicio * 100 + v.Mes) >= ${cutoff}
        AND ${fac.filtro} ${exclClause}
        AND lv.Cantidad > 0
        AND g.EFG = 1
      GROUP BY bpc.CODConjunto, lv.Codigo
    ) t
    WHERE rn = 1
  `).catch(err => { log.warn('Top CN por grupo (completar favoritos) falló:', err.message); return { recordset: [] }; });

  const categoriaPorCh = new Map((categoriasActuales || []).map(r => [Number(r.ch), r.categoria]));
  const listaIdPorCategoria = new Map(Object.entries(lcat).map(([id, categoria]) => [categoria, parseInt(id, 10)]));

  // Diagnóstico (09/10/2026, caso jose: las 7 listas de categoría llevan desde su creación
  // con NumElem NULL, nunca se ha sembrado ni un favorito): completados=0 era indistinguible
  // de "no había nada que hacer" — sin saber si topR venía vacío (sin ventas/grupos que
  // casen), si todo caía en ya_cubiertos/sin_lista, o si el INSERT fallaba fila a fila (antes
  // solo log.warn local, invisible server-side). Se cuenta cada motivo para que
  // last_sync_warnings_detalle diga la causa real en vez de un silencio idéntico al éxito.
  let completados = 0, sinLista = 0, yaCubiertosSkip = 0;
  const fallos = [];
  for (const row of topR.recordset) {
    const ch = Number(row.ch);
    if (yaCubiertos.has(ch)) { yaCubiertosSkip++; continue; }
    const listaId = listaIdPorCategoria.get(categoriaPorCh.get(ch));
    if (!listaId) { sinLista++; continue; }
    try {
      await p.request()
        .input('lista', sql.Int, listaId)
        .input('cn',    sql.Int, Number(row.cn))
        .query(`
          IF NOT EXISTS (SELECT 1 FROM ItemListaArticu WHERE XItem_IdLista = @lista AND XItem_IdArticu = @cn)
          INSERT INTO ItemListaArticu (XItem_IdLista, XItem_IdArticu) VALUES (@lista, @cn)
        `);
      completados++;
    } catch (err) {
      log.warn(`No se pudo completar favorito de CH ${ch}:`, err.message);
      if (fallos.length < 5) fallos.push(`CH ${ch}: ${err.message}`);
    }
  }
  if (completados > 0) log.info(`✓ Favoritos completados con más vendido: ${completados}`);
  return {
    favoritos_completados: completados, candidatos_totales: topR.recordset.length,
    ya_cubiertos: yaCubiertosSkip, sin_lista: sinLista, fallos,
  };
}

// Marca el tick "Preferido en búsquedas y sustituciones" (Articu.MarcaEx bit 0x4000) del nuevo
// favorito y, si se pasa cnAnterior, apaga el del que deja de serlo — escritura, hermana de
// fetchArticulosPreferidosTick (solo lectura).
// CAMBIO (01/10/2026, petición explícita — "cada cambio de fav implique desactivar el
// Articu.MarcaEx 0x4000 del anterior fav y ponérselo al nuevo, a parte de sacar al viejo de las
// listas y poner el nuevo"): antes era aditivo a propósito (solo encendía el bit, nunca lo
// apagaba) para no perder un tick puesto a mano en Farmatic. En la práctica eso hacía que CADA
// cambio de favorito hecho desde XestFarma (incluida la propia reconstrucción algorítmica, no
// solo manual) dejara el tick viejo encendido para siempre — confirmado con datos reales de Jose
// 2: 154 de 1.373 GH con 2+ CN ticked a la vez. Ahora se apaga el del anterior igual que ya se
// saca de las listas (mismo criterio, misma transacción): un GH debe tener como mucho un tick
// vigente, el de su favorito actual.
async function marcarTickFavorito(cn, cnAnterior) {
  const p = await getPool();
  const tx = new sql.Transaction(p);
  await tx.begin();
  try {
    await new sql.Request(tx)
      .input('cn', sql.Int, cn)
      .query(`UPDATE Articu SET MarcaEx = MarcaEx | 0x4000 WHERE IdArticu = @cn AND (MarcaEx & 0x4000) = 0`);
    if (cnAnterior && cnAnterior !== cn) {
      await new sql.Request(tx)
        .input('cn', sql.Int, cnAnterior)
        .query(`UPDATE Articu SET MarcaEx = MarcaEx & ~0x4000 WHERE IdArticu = @cn AND (MarcaEx & 0x4000) <> 0`);
    }
    await tx.commit();
  } catch (err) {
    await tx.rollback().catch(() => {});
    throw err;
  }
}

async function procesarCambiosPendientes(cambios, tickActivo = false) {
  if (!cambios || cambios.length === 0) return { procesados: 0, errores: 0, ids_procesados: [] };
  const listas = getCategoriaLista();
  if (!listas) {
    // sinListas:true (01/09/2026) — antes esto era un log.warn puramente local: el servidor
    // ya había marcado estas filas 'aplicando' (ver getCambiosPendientes) así que se quedaban
    // colgadas sin que nadie en NextFarma viera POR QUÉ. Caso real: farmacia Jose, 0 cambios
    // aplicados en su historial completo pese a varios ciclos — este aviso es lo que lo habría
    // dejado ver desde el primer ciclo en vez de tener que deducirlo desde fuera.
    log.warn('procesarCambiosPendientes omitido: completa el wizard (paso Listas) para activar escritura en Farmatic');
    return { procesados: 0, errores: 0, ids_procesados: [], sinListas: true };
  }
  const p = await getPool();
  let procesados = 0, errores = 0;
  const ids_procesados = [];

  for (const cambio of cambios) {
    try {
      const { ch, favorito_cn_nuevo, favorito_cn_anterior, categoria_nueva } = cambio;

      // El backend ya rellena categoria_nueva con la categoría actual del GH aunque solo
      // cambie el favorito (no la categoría) — si aun así llega sin ella (agente viejo
      // hablando con backend nuevo, o dato incompleto), no hay lista de destino segura:
      // se marca como error explícito en vez de darlo por bueno sin escribir nada, que
      // es justo el bug que hizo que un cambio de favorito real se reportara "OK" sin
      // tocar Farmatic.
      if (!favorito_cn_nuevo) {
        procesados++;
        ids_procesados.push(cambio.id);
        continue;
      }
      if (!categoria_nueva) {
        log.warn(`Cambio CH ${ch} sin categoría de destino — no se puede escribir en Farmatic con seguridad`);
        errores++;
        continue;
      }

      const listaDestino = listas[categoria_nueva];
      if (!listaDestino) {
        log.warn('Categoria desconocida: ' + categoria_nueva);
        errores++;
        continue;
      }

      const listaIds = Object.values(listas).join(',');

      // Borrado (de la lista vieja) e inserción (en la nueva) en una única transacción SQL —
      // antes eran dos awaits sueltos: si el DELETE tenía éxito pero el INSERT fallaba después
      // (constraint, CN inválido…), el catch de abajo solo contaba error y seguía, dejando el
      // CN fuera de TODAS las listas de categoría hasta el siguiente sync. Con transacción, un
      // fallo en cualquiera de los dos pasos deshace también el otro — el CN se queda donde ya
      // estaba, nunca a medias.
      const tx = new sql.Transaction(p);
      await tx.begin();
      try {
        if (favorito_cn_anterior) {
          await new sql.Request(tx)
            .input('cn', sql.Int, favorito_cn_anterior)
            .query(`
              DELETE FROM ItemListaArticu
              WHERE XItem_IdArticu = @cn
                AND XItem_IdLista IN (${listaIds})
            `);
        }

        await new sql.Request(tx)
          .input('lista', sql.Int, listaDestino)
          .input('cn',    sql.Int, favorito_cn_nuevo)
          .query(`
            IF NOT EXISTS (
              SELECT 1 FROM ItemListaArticu
              WHERE XItem_IdLista = @lista AND XItem_IdArticu = @cn
            )
            INSERT INTO ItemListaArticu (XItem_IdLista, XItem_IdArticu)
            VALUES (@lista, @cn)
          `);

        await tx.commit();
      } catch (errTx) {
        await tx.rollback().catch(() => {});
        throw errTx;
      }

      // Aplicar tick (29/09/2026, petición explícita del titular): en farmacias con favoritos por
      // tick, un cambio hecho DESDE XestFarma también debe reflejarse en el tick de Farmatic, no
      // solo en la lista — si no, el próximo ciclo de lectura del tick (fetchArticulosPreferidosTick)
      // vería el CN viejo sin tick y el nuevo sin tick, y no tendría con qué confirmar el cambio.
      // Se apaga el tick del anterior igual que ya se le saca de las listas arriba (01/10/2026).
      // Best-effort: un fallo aquí no debe tirar el cambio de favorito/lista, que ya se aplicó bien.
      if (tickActivo) {
        try { await marcarTickFavorito(favorito_cn_nuevo, favorito_cn_anterior); }
        catch (errTick) { log.warn(`No se pudo aplicar el tick al CN ${favorito_cn_nuevo}: ${errTick.message}`); }
      }

      log.info(`Cambio procesado: CH ${ch} CN ${favorito_cn_nuevo} lista ${listaDestino} (${categoria_nueva})`);
      procesados++;
      ids_procesados.push(cambio.id);
    } catch (err) {
      log.error('Error procesando cambio CH ' + cambio.ch + ':', err.message);
      errores++;
    }
  }

  return { procesados, errores, ids_procesados };
}

// Módulo Receta (documento de diseño v4.0, Fase 6) — escritura de Mín/Máx de stock en
// Farmatic. A diferencia de favorito/categoría (que mueven el CN entre listas de Farmatic,
// ver procesarCambiosPendientes arriba), esto es un UPDATE directo y simple sobre
// Articu.StockMinimo/StockMaximo — no depende del wizard de listas (getCategoriaLista), así
// que puede escribir aunque ese wizard no esté configurado. El candado de "no escribir si el
// titular no quiere" ya lo aplica Railway (solo entrega cambios si farmatic_write_enabled).
async function procesarStockPendientes(cambios) {
  if (!cambios || cambios.length === 0) return { procesados: 0, errores: 0, ids_procesados: [] };
  const p = await getPool();
  let procesados = 0, errores = 0;
  const ids_procesados = [];

  for (const cambio of cambios) {
    try {
      const { cn, stock_min_nuevo, stock_max_nuevo } = cambio;
      if (stock_min_nuevo == null || stock_max_nuevo == null) {
        log.warn(`Cambio de stock CN ${cn} sin mín/máx completo — omitido`);
        errores++;
        continue;
      }
      await p.request()
        .input('cn',  sql.Int, cn)
        .input('min', sql.Int, Math.round(stock_min_nuevo))
        .input('max', sql.Int, Math.round(stock_max_nuevo))
        .query(`UPDATE Articu SET StockMinimo = @min, StockMaximo = @max WHERE IdArticu = @cn`);

      log.info(`Stock actualizado: CN ${cn} → mín ${stock_min_nuevo} / máx ${stock_max_nuevo}`);
      procesados++;
      ids_procesados.push(cambio.id);
    } catch (err) {
      log.error('Error procesando stock CN ' + cambio.cn + ':', err.message);
      errores++;
    }
  }

  return { procesados, errores, ids_procesados };
}

// Lista Negra: pipeline independiente de getCategoriaLista()/procesarCambiosPendientes.
// Usa su propio env var (LIST_NEGRA) y, si no está configurado, simplemente omite
// el procesado sin afectar al resto del sync (favoritos/categorías siguen su curso
// aunque la instalación no haya pasado por el 7º paso del wizard).
async function procesarListaNegraPendiente(cambios) {
  if (!cambios || cambios.length === 0) return { procesados: 0, errores: 0, ids_procesados: [] };
  const listaNegraId = parseInt(process.env.LIST_NEGRA, 10);
  if (!listaNegraId) {
    log.warn('Lista Negra omitida: configura la lista en el Asistente (paso Listas) para activar la escritura en Farmatic');
    return { procesados: 0, errores: 0, ids_procesados: [] };
  }
  // IDs de las listas de color para sacar el CN de ellas al meterlo en lista roja
  const listasColorIds = Object.values(COLOR_ENV)
    .map(envKey => parseInt(process.env[envKey], 10))
    .filter(id => id > 0);
  const p = await getPool();
  let procesados = 0, errores = 0;
  const ids_procesados = [];

  for (const cambio of cambios) {
    try {
      const { cn, lista_negra } = cambio;
      if (lista_negra) {
        await p.request()
          .input('lista', sql.Int, listaNegraId)
          .input('cn',    sql.Int, cn)
          .query(`
            IF NOT EXISTS (
              SELECT 1 FROM ItemListaArticu
              WHERE XItem_IdLista = @lista AND XItem_IdArticu = @cn
            )
            INSERT INTO ItemListaArticu (XItem_IdLista, XItem_IdArticu)
            VALUES (@lista, @cn)
          `);
        // Sacar de verde/amarillo/gris/negro en el mismo ciclo, sin esperar al siguiente sync de colores
        if (listasColorIds.length) {
          await p.request()
            .input('cn', sql.Int, cn)
            .query(`DELETE FROM ItemListaArticu WHERE XItem_IdArticu = @cn AND XItem_IdLista IN (${listasColorIds.join(',')})`);
        }
        log.info(`Lista Negra: CN ${cn} añadido y quitado de listas de color`);
      } else {
        await p.request()
          .input('lista', sql.Int, listaNegraId)
          .input('cn',    sql.Int, cn)
          .query(`DELETE FROM ItemListaArticu WHERE XItem_IdLista = @lista AND XItem_IdArticu = @cn`);
        log.info(`Lista Negra: CN ${cn} retirado`);
      }
      procesados++;
      ids_procesados.push(cambio.id);
    } catch (err) {
      log.error('Error procesando lista negra CN ' + cambio.cn + ':', err.message);
      errores++;
    }
  }

  return { procesados, errores, ids_procesados };
}

// ── Métodos del asistente de configuración ────────────────────────────────
// Devuelve todos los vendedores de Farmatic (sin filtros) para que el usuario
// identifique cuáles excluir del análisis
async function fetchVendedoresWizard() {
  const p = await getPool();
  const r = await p.request().query(`
    SELECT IdVendedor AS id, LTRIM(RTRIM(Nombre)) AS nombre
    FROM Vendedor
    ORDER BY IdVendedor
  `).catch(() => ({ recordset: [] }));
  return r.recordset;
}

// Devuelve los laboratorios distintos con cantidad de CNs vendidos (para mapear SC)
async function fetchLabsWizard() {
  const p = await getPool();
  const r = await p.request().query(`
    SELECT
      LTRIM(RTRIM(a.Laboratorio)) AS codigo,
      COUNT(DISTINCT a.IdArticu)  AS n_cns
    FROM Articu a
    WHERE a.Baja = 0
      AND a.Laboratorio IS NOT NULL
      AND LTRIM(RTRIM(a.Laboratorio)) <> ''
    GROUP BY LTRIM(RTRIM(a.Laboratorio))
    ORDER BY n_cns DESC
  `).catch(() => ({ recordset: [] }));
  return r.recordset.map(r => ({ codigo: r.codigo, n_cns: Number(r.n_cns) }));
}

// Consulta estrecha primero (nombres esperados — "caso jose"/estándar, rápida y gratis);
// si no cubre TODOS los nombres pedidos, cae a listar TODAS las tablas reales de la
// instalación, para que resolverAtributoTabla pueda ofrecerle a la IA el universo completo en
// vez de quedarse sin candidatos por culpa de un nombre de tabla inesperado. El caso habitual
// resuelve en el primer intento sin necesidad de la consulta amplia.
// Corregido 06/09/2026 (bug real, farmacia jose): antes caía a la consulta amplia solo si la
// estrecha devolvía CERO filas — con 2+ nombres pedidos y solo ALGUNOS coincidiendo por
// mayúsculas/minúsculas (aquí: 'Recep' sí, 'LineaRecep' no — la tabla real es 'LINEARECEP'),
// la estrecha devolvía una fila no vacía y el corte impedía que 'LINEARECEP' apareciera nunca
// entre las opciones ofrecidas a resolverAtributoTabla, ni siquiera a su respaldo de IA.
async function tablasCandidatas(p, nombresEsperados) {
  const estrecha = await p.request().query(
    `SELECT name FROM sys.tables WHERE name IN (${nombresEsperados.map(t => `'${t}'`).join(',')})`
  ).catch(() => ({ recordset: [] }));
  const cubreTodos = nombresEsperados.every(esperado =>
    estrecha.recordset.some(r => r.name === esperado)
  );
  if (cubreTodos) return estrecha.recordset;
  const amplia = await p.request().query(`SELECT name FROM sys.tables`).catch(() => ({ recordset: [] }));
  return amplia.recordset;
}

// Devuelve todas las listas de artículos de Farmatic con nombre y cantidad de ítems
async function fetchListasWizard() {
  const p = await getPool();
  // El nombre de la cabecera de lista varía por instalación: unas Farmatic la llaman
  // "Nombre", otras "Descripcion" (caso real: farmacia jose). Se detecta la columna real
  // en vez de asumir un nombre fijo — mismo patrón que Vendedor.Baja/Cliente.Telefono2.
  const tbl = { recordset: await tablasCandidatas(p, ['ListaArticu', 'Lista', 'Listas']) };
  const tablaNombres = await resolverAtributoTabla({
    entidad: 'TABLA', atributo: 'lista_articulos', candidatos: ['ListaArticu', 'Lista', 'Listas'],
    tablasReales: new Set(tbl.recordset.map(r => r.name)),
    descripcion: 'Tabla que almacena las listas de artículos de Farmatic (cabeceras de lista, cada una con un id y un nombre).',
  });

  if (tablaNombres) {
    const colsR = await p.request().query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${tablaNombres}'`
    ).catch(() => ({ recordset: [] }));
    const cols = new Set(colsR.recordset.map(r => r.COLUMN_NAME));
    const colNombre = await resolverAtributoColumna({
      entidad: 'LISTA_ARTICU', atributo: 'nombre', candidatos: ['Nombre', 'Descripcion'],
      columnasReales: cols, descripcion: 'Columna de la tabla de listas de artículos con el nombre/descripción visible de cada lista.',
    });

    if (colNombre) {
      const r = await p.request().query(`
        SELECT
          l.IdLista  AS id,
          LTRIM(RTRIM(l.${colNombre})) AS nombre,
          COUNT(i.XItem_IdArticu) AS n_items
        FROM ${tablaNombres} l
        LEFT JOIN ItemListaArticu i ON i.XItem_IdLista = l.IdLista
        GROUP BY l.IdLista, l.${colNombre}
        HAVING COUNT(i.XItem_IdArticu) > 0
        ORDER BY l.IdLista
      `).catch(() => ({ recordset: [] }));
      if (r.recordset.length) return r.recordset.map(r => ({ id: r.id, nombre: r.nombre || `Lista ${r.id}`, n_items: Number(r.n_items) }));
    }
  }

  // Fallback: inferir IDs y conteos directamente desde ItemListaArticu
  const r2 = await p.request().query(`
    SELECT XItem_IdLista AS id, COUNT(*) AS n_items
    FROM ItemListaArticu
    GROUP BY XItem_IdLista
    ORDER BY XItem_IdLista
  `).catch(() => ({ recordset: [] }));
  return r2.recordset.map(r => ({ id: Number(r.id), nombre: `Lista ${r.id}`, n_items: Number(r.n_items) }));
}

// Diagnóstico (07/09/2026, Auxi Marbella): algunas instalaciones mantienen su propia lista de
// ListaArticu con un nombre tipo "*** Cofares directo ***" (visto en Auxi Marbella, 3.311
// artículos — jose no tiene ninguna lista equivalente, así que no es un mecanismo estándar de
// Farmatic, sino algo que esa farmacia en concreto ya usa/mantiene). Es una fuente
// independiente de qué CN están realmente en el canal Cofares Directo, útil para validar (no
// para sustituir) el % de descuento real visto por otras vías (4DB/LineaRecep) cuando el match
// de 4DB falla — ver el bug de nombre de modelo 4DB investigado el mismo día. Solo diagnóstico
// por ahora: no se usa todavía para decidir cofares_directo/dto en el cálculo de margen.
async function fetchListaCofaresDirectoCns() {
  const listas = await fetchListasWizard().catch(() => []);
  const normaliza = s => String(s || '').toLowerCase().replace(/[^a-zñ]/g, '');
  const candidata = listas.find(l => {
    const n = normaliza(l.nombre);
    return n.includes('cofares') && n.includes('directo');
  });
  if (!candidata) return null;

  const p = await getPool();
  const r = await p.request().query(`
    SELECT XItem_IdArticu AS cn FROM ItemListaArticu WHERE XItem_IdLista = ${parseInt(candidata.id, 10)}
  `).catch(() => ({ recordset: [] }));
  const cns = r.recordset.map(row => String(row.cn).trim()).filter(cn => /^\d{5,}$/.test(cn));
  return { id: candidata.id, nombre: candidata.nombre, cns };
}

// Queries diagnóstico predefinidas (solo lectura). Clave → { sql | () => sql, desc, fallback? }
const DIAGNOSTIC_QUERIES = {
  vendedores: {
    sql: `SELECT IdVendedor AS id, LTRIM(RTRIM(Nombre)) AS nombre FROM Vendedor ORDER BY IdVendedor`,
    desc: 'Lista completa de vendedores en Farmatic',
  },
  laboratorios: {
    sql: `
      SELECT
        LTRIM(RTRIM(p.IdProveedor)) AS codigo,
        LTRIM(RTRIM(p.Nombre))      AS nombre,
        COUNT(a.IdArticu)           AS n_articulos
      FROM Proveedor p
      LEFT JOIN Articu a
        ON LTRIM(RTRIM(a.Laboratorio)) = LTRIM(RTRIM(p.IdProveedor)) AND a.Baja = 0
      GROUP BY p.IdProveedor, p.Nombre
      HAVING COUNT(a.IdArticu) > 0
      ORDER BY n_articulos DESC`,
    desc: 'Proveedores/laboratorios con artículos activos',
  },
  listas: {
    sql: `
      SELECT
        l.IdLista                   AS id,
        LTRIM(RTRIM(l.Nombre))      AS nombre,
        COUNT(i.XItem_IdArticu)     AS n_items
      FROM ListaArticu l
      LEFT JOIN ItemListaArticu i ON i.XItem_IdLista = l.IdLista
      GROUP BY l.IdLista, l.Nombre
      ORDER BY l.IdLista`,
    desc: 'Listas de artículos con nombre y número de ítems',
    fallback: `
      SELECT XItem_IdLista AS id, COUNT(*) AS n_items
      FROM ItemListaArticu
      GROUP BY XItem_IdLista
      ORDER BY XItem_IdLista`,
  },
  rgpd_opciones: {
    sql: `SELECT OpcRGPD AS opcion, COUNT(*) AS n_clientes FROM ClienteRGPD GROUP BY OpcRGPD ORDER BY n_clientes DESC`,
    desc: 'Códigos RGPD presentes y número de clientes por código',
  },
  grupos_homogeneos: {
    // sql como función para insertar el nombre de BD Consejo en tiempo de ejecución
    sql: () => `
      SELECT TOP 10
        bpj.CODCONJUNTO                    AS ch,
        LTRIM(RTRIM(bpj.NOMBRE))           AS nombre,
        COUNT(bpc.CODIGO)                  AS n_cns
      FROM ${CONSEJO_DB()}.dbo.BP_CONJUNTOS bpj
      LEFT JOIN ${CONSEJO_DB()}.dbo.BP_CONJARTI bpc
        ON bpc.CODConjunto = bpj.CODCONJUNTO AND bpc.CODCCAA = 0
      WHERE bpj.CODCCAA = 0
      GROUP BY bpj.CODCONJUNTO, bpj.NOMBRE
      ORDER BY n_cns DESC`,
    desc: 'Grupos homogéneos en la base de datos del Consejo General',
  },
  ventas_recientes: {
    sql: `
      SELECT TOP 10
        v.XVend_IdVendedor            AS vendedor_id,
        LTRIM(RTRIM(ve.Nombre))       AS vendedor,
        COUNT(DISTINCT v.IdVenta)     AS n_tickets,
        SUM(lv.Cantidad)              AS n_unidades
      FROM Venta v
      JOIN LineaVenta lv ON lv.IdVenta = v.IdVenta
      LEFT JOIN Vendedor ve ON ve.IdVendedor = v.XVend_IdVendedor
      WHERE v.FechaHora >= DATEADD(day, -30, GETDATE())
      GROUP BY v.XVend_IdVendedor, ve.Nombre
      ORDER BY n_tickets DESC`,
    desc: 'Ventas de los últimos 30 días por vendedor',
  },
  encargos_activos: {
    sql: `
      SELECT TOP 20
        e.IdEncargo                             AS id,
        LTRIM(RTRIM(e.Codigo))                  AS cn,
        LEFT(LTRIM(RTRIM(
          COALESCE((SELECT TOP 1 LTRIM(RTRIM(a.Descripcion))
                    FROM Articu a WHERE a.IdArticu = e.Codigo), e.Codigo)
        )), 40)                                 AS descripcion,
        e.Cantidad                              AS uds,
        CONVERT(varchar, e.FechaRecepcion, 103) AS fecha
      FROM Encargo e
      WHERE e.Cantidad > 0
      ORDER BY e.FechaRecepcion DESC`,
    desc: 'Encargos activos pendientes de recogida',
  },
  recepciones_recientes: {
    sql: `
      SELECT TOP 10
        r.IdRecep                              AS id,
        CONVERT(varchar, r.FechaRecep, 103)    AS fecha,
        LTRIM(RTRIM(COALESCE(p.Nombre, r.XProv_IdProveedor))) AS proveedor,
        COUNT(lr.Codigo)                       AS n_lineas,
        SUM(lr.Cantidad)                       AS n_uds
      FROM Recep r
      LEFT JOIN Proveedor p ON p.IdProveedor = r.XProv_IdProveedor
      JOIN LineaRecep lr ON lr.XRecep_IdRecep = r.IdRecep
      WHERE r.FechaRecep >= DATEADD(day, -90, GETDATE())
      GROUP BY r.IdRecep, r.FechaRecep, p.Nombre, r.XProv_IdProveedor
      ORDER BY r.FechaRecep DESC`,
    desc: 'Últimas recepciones de los 90 días anteriores',
    fallback: `
      SELECT TOP 10
        IdRecep AS id,
        CONVERT(varchar, FechaRecep, 103) AS fecha
      FROM Recep
      ORDER BY FechaRecep DESC`,
  },
  // Predictor de descuentos (Publicitarios) Fase 1, 02/09/2026 — verificación manual del join
  // Articu→Grupoiva→Tablaiva antes de confiar en fetchRecepcionesDescuentoReal() (sin
  // precedente en este fichero, ver comentario de esa función). Solo lectura, TOP 50.
  iva_grupoiva: {
    sql: `SELECT TOP 50 * FROM Grupoiva`,
    desc: 'Grupoiva completa — para confirmar columnas reales del predictor de descuentos',
  },
  iva_tablaiva: {
    sql: `SELECT TOP 50 * FROM Tablaiva`,
    desc: 'Tablaiva completa — para confirmar columnas reales del predictor de descuentos',
  },
};

async function runDiagnostic(key) {
  const q = DIAGNOSTIC_QUERIES[key];
  if (!q) throw new Error(`Diagnóstico desconocido: ${key}`);
  const p = await getPool();
  // sql puede ser string estático o función que devuelve string (para queries con vars de entorno)
  const sql = typeof q.sql === 'function' ? q.sql() : q.sql;
  try {
    const r = await p.request().query(sql);
    return { ok: true, rows: r.recordset, desc: q.desc };
  } catch (e) {
    if (q.fallback) {
      const r2 = await p.request().query(q.fallback).catch(() => ({ recordset: [] }));
      return { ok: true, rows: r2.recordset, desc: q.desc + ' (modo simplificado)' };
    }
    throw e;
  }
}

// ── Diagnóstico genérico de tabla (07/09/2026) ──────────────────────────────────
// DIAGNOSTIC_QUERIES de arriba exige escribir código nuevo (y subir versión) por cada tabla
// que haga falta inspeccionar — el mismo ciclo lento que hoy nos ha tenido varias horas
// esperando a que Auxi Marbella actualizara para ver _4DB_CAT_Models/ListaArticu reales. Esto
// permite pedir "N filas de la tabla X" desde el panel (farmatic_diagnostico_tabla en
// nextfarma-api) sin tocar este archivo — el límite de qué tablas NUNCA se pueden leer así
// vive AQUÍ, en el agente, no solo como política del lado del servidor: aunque el panel (o
// quien sea) pida una tabla de clientes/pacientes por error o mala intención, el agente se
// niega él mismo. Dos capas: nombre de tabla obviamente de cliente/paciente, y columnas que
// delatan datos de paciente O credenciales de un servicio externo, aunque el nombre de la
// tabla no lo sugiera (casos reales vistos hoy: "LineaRE" en Auxi Marbella no suena a nada
// especial, pero tiene NombrePaciente/CIP/Firmada; "_4DB_ACD_Config" es config del servicio
// Conecta4D, con Usuario/Pwd/Token reales).
const TABLAS_PROHIBIDAS_NOMBRE = /cliente|paciente/i;
const COLUMNAS_PROHIBIDAS = [
  'nombrepaciente', 'apellidospaciente', 'cip', 'dni', 'nif',
  'fechanacimiento', 'historiaclinica', 'numcolegiado',
  // 07/09/2026: al investigar _4DB_ACD_Config (config del servicio Conecta4D/Cofares) se vio
  // que tiene columnas Usuario/Pwd/Token — credenciales reales de un servicio externo, no
  // datos de paciente, pero igual de sensibles y que este mecanismo tampoco debe exponer nunca.
  'pwd', 'password', 'passwd', 'contrasena', 'contraseña', 'token', 'apikey', 'secret',
];

// Compara por PALABRA completa, no subcadena — 07/09/2026, falso positivo real (Rincon
// Abaurre): "bonif" (bonificación) contiene literalmente "nif" como subcadena y bloqueaba
// _4DB_CAT_CatalogoArt entera sin tener nada que ver con un DNI/NIF de cliente. Se separa el
// nombre de columna en palabras por camelCase/guión bajo y se compara cada palabra completa
// contra la lista — "ClienteNIF"/"NIF_Cliente"/"NIF" siguen detectándose (el token "nif"
// aparece limpio), pero "bonif" (sin límite de mayúscula/guión) ya no.
function palabrasDeColumna(nombre) {
  return nombre
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[_\s]+/)
    .map(s => s.toLowerCase())
    .filter(Boolean);
}

async function esTablaSegura(p, tabla) {
  if (TABLAS_PROHIBIDAS_NOMBRE.test(tabla)) {
    return { segura: false, motivo: `nombre de tabla sugiere datos de cliente/paciente ("${tabla}")` };
  }
  const colsR = await p.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${tabla}'`
  ).catch(() => ({ recordset: [] }));
  const columnas = colsR.recordset.map(r => String(r.COLUMN_NAME));
  const columnaProhibida = columnas.find(c => palabrasDeColumna(c).some(tok => COLUMNAS_PROHIBIDAS.includes(tok)));
  if (columnaProhibida) {
    return { segura: false, motivo: `columna "${columnaProhibida}" sugiere datos de paciente` };
  }
  return { segura: true };
}

// Identificador SQL Server válido — mismo alfabeto que ya exige el backend (ver
// validarQuerySpec en nextfarma-api/src/index.ts). Nunca se confía en que el backend ya
// validó esto — el agente vuelve a comprobarlo todo por su cuenta antes de construir SQL.
const IDENTIFICADOR_SQL_AGENTE = /^[A-Za-z0-9_]+$/;
const OPERADORES_WHERE = { '=': '=', '!=': '<>', '>': '>', '>=': '>=', '<': '<', '<=': '<=' };
const FUNCIONES_AGREGADO = new Set(['SUM', 'AVG', 'MAX', 'MIN', 'COUNT']);

// query genérica (07/09/2026) — extensión de spec sobre farmatic_diagnostico_tabla: en vez de
// "las primeras N filas sin filtrar" (lo único que se podía pedir hasta hoy), permite columnas
// concretas + WHERE + GROUP BY + agregados sobre UNA tabla — sin joins todavía (ver nota en
// nextfarma-api/src/index.ts, validarQuerySpec). Pensado para el caso real que lo motivó:
// _4DB_CAT_Models mezcla varios modelos (NEXO/PROMOCIONES/BONIFICACIONES/COFARES DIRECTO) en
// la misma tabla — "las primeras 50 filas sin filtrar" siempre devuelve el modelo más grande
// (NEXO, 13446 filas en Auxi), nunca deja ver los demás. Con spec: WHERE nombre='BONIFICACIONES'
// resuelve esto sin escribir una función dedicada ni subir versión cada vez que haga falta
// mirar un modelo distinto.
async function ejecutarQueryGenerica(p, tabla, spec, limiteSeguro) {
  if (!Array.isArray(spec.columnas) || !spec.columnas.length || !spec.columnas.every(c => IDENTIFICADOR_SQL_AGENTE.test(c))) {
    return { ok: false, rechazado_motivo: 'spec.columnas inválidas' };
  }
  if (spec.joins != null) {
    return { ok: false, rechazado_motivo: 'spec.joins todavía no soportado en esta versión del agente' };
  }
  const colsTabla = new Set((await p.request().query(
    `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = '${tabla}'`
  )).recordset.map(c => String(c.COLUMN_NAME)));

  // Todas las columnas referenciadas en CUALQUIER parte del spec (select/where/groupBy/
  // agregados/orderBy) — cada una debe (a) existir de verdad en la tabla y (b) pasar el mismo
  // filtro de columnas prohibidas que ya usa esTablaSegura, palabra completa no subcadena.
  const columnasReferenciadas = new Set([
    ...spec.columnas,
    ...(spec.where || []).map(w => w.campo),
    ...(spec.groupBy || []),
    ...(spec.agregados || []).map(a => a.campo),
    ...(spec.orderBy || []).map(o => o.campo),
  ]);
  for (const col of columnasReferenciadas) {
    if (!IDENTIFICADOR_SQL_AGENTE.test(col)) return { ok: false, rechazado_motivo: `columna inválida: ${col}` };
    if (!colsTabla.has(col)) return { ok: false, rechazado_motivo: `la columna "${col}" no existe en ${tabla}` };
    if (palabrasDeColumna(col).some(tok => COLUMNAS_PROHIBIDAS.includes(tok))) {
      return { ok: false, rechazado_motivo: `bloqueada: columna "${col}" sugiere datos de paciente` };
    }
  }

  const selectPartes = [...spec.columnas];
  if (spec.agregados) {
    for (const a of spec.agregados) {
      if (!FUNCIONES_AGREGADO.has(a.fn) || !IDENTIFICADOR_SQL_AGENTE.test(a.alias)) return { ok: false, rechazado_motivo: 'agregado inválido' };
      selectPartes.push(`${a.fn}(${a.campo}) AS ${a.alias}`);
    }
  }

  const request = p.request();
  const wherePartes = [];
  if (spec.where) {
    spec.where.forEach((w, i) => {
      if (w.operador === 'IN') {
        if (!Array.isArray(w.valor) || !w.valor.length) return;
        const nombres = w.valor.map((v, j) => {
          const param = `w${i}_${j}`;
          request.input(param, typeof v === 'number' ? sql.Float : sql.VarChar, v);
          return `@${param}`;
        });
        wherePartes.push(`${w.campo} IN (${nombres.join(', ')})`);
      } else if (w.valor === '$NOW') {
        wherePartes.push(`${w.campo} ${OPERADORES_WHERE[w.operador] || '='} GETDATE()`);
      } else {
        const param = `w${i}`;
        request.input(param, typeof w.valor === 'number' ? sql.Float : sql.VarChar, w.valor);
        wherePartes.push(`${w.campo} ${OPERADORES_WHERE[w.operador] || '='} @${param}`);
      }
    });
  }

  const sqlPartes = [
    `SELECT TOP ${limiteSeguro} ${selectPartes.join(', ')} FROM [${tabla}]`,
    wherePartes.length ? `WHERE ${wherePartes.join(' AND ')}` : '',
    spec.groupBy?.length ? `GROUP BY ${spec.groupBy.join(', ')}` : '',
    spec.orderBy?.length ? `ORDER BY ${spec.orderBy.map(o => `${o.campo} ${o.dir === 'DESC' ? 'DESC' : 'ASC'}`).join(', ')}` : '',
  ].filter(Boolean);

  const r = await request.query(sqlPartes.join('\n'));
  return { ok: true, rows: r.recordset };
}

async function ejecutarDiagnosticoTablaGenerico(tabla, limite, spec) {
  if (typeof tabla !== 'string' || !/^[A-Za-z0-9_]+$/.test(tabla)) {
    return { ok: false, rechazado_motivo: 'nombre de tabla inválido' };
  }
  const limiteSeguro = Math.min(Math.max(parseInt(limite, 10) || 20, 1), spec ? 500 : 50);
  const p = await getPool();

  const existe = await p.request().query(
    `SELECT name FROM sys.tables WHERE name = '${tabla}'`
  ).catch(() => ({ recordset: [] }));
  if (!existe.recordset.length) {
    return { ok: false, rechazado_motivo: `la tabla "${tabla}" no existe en esta instalación` };
  }

  const seguridad = await esTablaSegura(p, tabla);
  if (!seguridad.segura) {
    return { ok: false, rechazado_motivo: `bloqueada: ${seguridad.motivo}` };
  }

  if (spec) return await ejecutarQueryGenerica(p, tabla, spec, limiteSeguro).catch(e => ({ ok: false, rechazado_motivo: `error de query: ${e.message}` }));

  const r = await p.request().query(`SELECT TOP ${limiteSeguro} * FROM [${tabla}]`);
  return { ok: true, rows: r.recordset };
}

async function fetchRGPDCount(opcion) {
  const p = await getPool();
  const r = await p.request().query(
    `SELECT COUNT(*) AS n FROM ClienteRGPD WHERE OpcRGPD = ${parseInt(opcion, 10)}`
  );
  return Number(r.recordset[0]?.n ?? 0);
}

// Distribución de códigos OpcRGPD (solo código + nº de clientes, sin id/nombre/teléfono)
// para poder detectar en remoto si el código configurado en el asistente no coincide con
// ningún código real de esta instalación de Farmatic — sin depender de un clic manual local.
async function fetchRGPDDistribucion() {
  try {
    const p = await getPool();
    const r = await p.request().query(
      `SELECT OpcRGPD AS opcion, COUNT(*) AS n FROM ClienteRGPD GROUP BY OpcRGPD ORDER BY n DESC`
    );
    return r.recordset.map(row => ({ opcion: row.opcion, n: Number(row.n) }));
  } catch (e) {
    return null;
  }
}

// Stock mínimo/máximo de todos los artículos activos — versión ligera para el ciclo corto.
// No hace joins ni resolución de esquema compleja: StockMinimo/StockMaximo son nombres fijos
// en Farmatic (confirmado en fetchProductos). Si no existen, devuelve [].
async function fetchStockMinmax() {
  try {
    const p = await getPool();
    const colsR = await p.request().query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'Articu'`
    );
    const cols = new Set(colsR.recordset.map(r => String(r.COLUMN_NAME)));
    if (!cols.has('StockMinimo') && !cols.has('StockMaximo')) return [];
    const selMin = cols.has('StockMinimo') ? 'a.StockMinimo' : 'NULL';
    const selMax = cols.has('StockMaximo') ? 'a.StockMaximo' : 'NULL';
    const result = await p.request().query(`
      SELECT LTRIM(RTRIM(a.IdArticu)) AS cn,
             ${selMin} AS stock_minimo,
             ${selMax} AS stock_maximo
      FROM Articu a
      WHERE a.Baja = 0
        AND (${selMin} IS NOT NULL OR ${selMax} IS NOT NULL)
    `);
    return result.recordset
      .filter(r => r.cn && /^\d{5,}$/.test(String(r.cn).trim()))
      .map(r => ({
        cn:            String(r.cn).trim(),
        stock_minimo:  r.stock_minimo  != null ? Math.round(Number(r.stock_minimo))  : null,
        stock_maximo:  r.stock_maximo  != null ? Math.round(Number(r.stock_maximo))  : null,
      }));
  } catch (e) {
    log.warn('fetchStockMinmax falló:', e.message);
    return [];
  }
}

// ── Reconciliación de bandas de precio como GrupoGenerico en Farmatic ───────────────────────
// Escribe una banda = un GrupoGenerico en el rango 900001+ (nunca toca el rango del Consejo).
// IdGrupoGen = 900000 + id_subfamilia × 10 + (tramo_idx + 1).
// Regla de seguridad en TODOS los DELETE/UPDATE: IdGrupoGen >= 900000.
//
// @param bandas  Array de { subfamilia_id, subfamilia_nombre, tramo_idx, cns: number[] }
//                procedente de /api/sync/publicitarios/grupos-farmatic.
// @param log     Logger del ciclo de sync.
// @returns       { creados, actualizados, borrados, cnAniadidos, cnQuitados, advertencias }
async function sincronizarGruposFarmatic(bandas, logFn, warnFn) {
  const p = await getPool();
  const MAX_CN_BANDA = 10;

  let creados = 0, actualizados = 0, borrados = 0, cnAniadidos = 0, cnQuitados = 0;
  const advertencias = [];
  const idsVigentes = [];

  // Paso 1: Verificar que las tablas existan y tengan las columnas requeridas.
  try {
    await p.request().query(`SELECT TOP 1 IdGrupoGen, IsPropio FROM GrupoGenerico WHERE IdGrupoGen >= 900000`);
    await p.request().query(`SELECT TOP 1 IdGrupoGen, IdArticu FROM GeneArti WHERE IdGrupoGen >= 900000`);
  } catch (e) {
    throw new Error(`GrupoGenerico/GeneArti no existen o les falta la columna IsPropio — versión de Farmatic incompatible: ${e.message}`);
  }

  // Verificación de seguridad previa: contar grupos del Consejo para confirmar al final que no los tocamos.
  const consejoPrev = await p.request()
    .query(`SELECT COUNT(*) AS n FROM GrupoGenerico WHERE IdGrupoGen < 900000`);
  const nConsejoAntes = consejoPrev.recordset[0].n;

  for (const banda of bandas) {
    const { subfamilia_id, subfamilia_nombre, tramo_idx, cns: cnsSrc } = banda;
    const numBanda = tramo_idx + 1;  // 1-based según especificación §3
    const idGrupo = 900000 + subfamilia_id * 10 + numBanda;

    // Límite de seguridad §8
    if (cnsSrc.length > MAX_CN_BANDA) {
      advertencias.push(`Banda sf${subfamilia_id}/t${tramo_idx}: ${cnsSrc.length} CN superan el límite de ${MAX_CN_BANDA} — se toman los primeros ${MAX_CN_BANDA}`);
    }
    const cnsAEscribir = cnsSrc.slice(0, MAX_CN_BANDA);

    // Si la banda tiene tramo_idx > 0 incluimos el número de tramo en la descripción
    // para que el farmacéutico distinga los tramos de precio dentro de la misma subfamilia.
    const sfNombre = subfamilia_nombre || `Subfamilia ${subfamilia_id}`;
    const descripcion = tramo_idx === 0 ? `XF ${sfNombre}` : `XF ${sfNombre} (tramo ${numBanda})`;
    const codigoOficial = `XF${String(idGrupo).padStart(6, '0')}`;

    idsVigentes.push(idGrupo);

    const transaction = new sql.Transaction(p);
    try {
      await transaction.begin();
      const req = () => new sql.Request(transaction);

      // Paso 3: Crear o actualizar GrupoGenerico
      const existsR = await req().input('id', sql.Int, idGrupo)
        .query(`SELECT 1 FROM GrupoGenerico WHERE IdGrupoGen = @id`);
      if (existsR.recordset.length) {
        await req().input('id', sql.Int, idGrupo).input('desc', sql.VarChar(250), descripcion).input('cod', sql.Char(20), codigoOficial)
          .query(`UPDATE GrupoGenerico SET Descripcion = @desc, CodigoOficial = @cod, IsPropio = 1 WHERE IdGrupoGen = @id AND IdGrupoGen >= 900000`);
        actualizados++;
      } else {
        await req().input('id', sql.Int, idGrupo).input('desc', sql.VarChar(250), descripcion).input('cod', sql.Char(20), codigoOficial)
          .query(`INSERT INTO GrupoGenerico (IdGrupoGen, Descripcion, Unidades, FFarmaceutica, PrecioRef, Libre, CodigoOficial, PrecioMenor, Via, NumeroPA, IsPropio)
                  VALUES (@id, @desc, 0, -1, 0, 0, @cod, NULL, NULL, NULL, 1)`);
        creados++;
      }

      // Tabla temporal con los CN válidos (no dados de baja en Articu)
      await req().query(`IF OBJECT_ID('tempdb..#cnBanda') IS NOT NULL DROP TABLE #cnBanda`);
      await req().query(`CREATE TABLE #cnBanda (IdArticu CHAR(6))`);
      for (const cn of cnsAEscribir) {
        const cnStr = String(cn).padStart(6, '0');
        await req().input('cn', sql.Char(6), cnStr)
          .query(`INSERT INTO #cnBanda (IdArticu) VALUES (@cn)`);
      }

      // Paso 4a: Insertar los CN que faltan (solo si Articu existe y Baja=0)
      const insR = await req().input('id', sql.Int, idGrupo)
        .query(`INSERT INTO GeneArti (IdGrupoGen, IdArticu, EFG, Libre, PrecioRef)
                SELECT @id, c.IdArticu, 0, 0, NULL
                FROM #cnBanda c
                JOIN Articu a ON a.IdArticu = c.IdArticu AND a.Baja = 0
                WHERE NOT EXISTS (SELECT 1 FROM GeneArti g WHERE g.IdGrupoGen = @id AND g.IdArticu = c.IdArticu)`);
      cnAniadidos += insR.rowsAffected[0] ?? 0;

      // CN válidos que no existen en Articu o están de baja — advertir
      const faltanR = await req().input('id', sql.Int, idGrupo)
        .query(`SELECT c.IdArticu FROM #cnBanda c WHERE NOT EXISTS (SELECT 1 FROM Articu a WHERE a.IdArticu = c.IdArticu AND a.Baja = 0)`);
      for (const row of faltanR.recordset) {
        advertencias.push(`Banda sf${subfamilia_id}/t${tramo_idx}: CN ${row.IdArticu} no existe en Articu o está de baja — no incluido`);
      }

      // Paso 4b: Borrar los CN que sobran
      const delCnR = await req().input('id', sql.Int, idGrupo)
        .query(`DELETE g FROM GeneArti g WHERE g.IdGrupoGen = @id AND g.IdGrupoGen >= 900000
                AND NOT EXISTS (SELECT 1 FROM #cnBanda c WHERE c.IdArticu = g.IdArticu)`);
      cnQuitados += delCnR.rowsAffected[0] ?? 0;

      await req().query(`DROP TABLE #cnBanda`);
      await transaction.commit();
    } catch (e) {
      try { await transaction.rollback(); } catch {}
      warnFn?.(`Banda sf${subfamilia_id}/t${tramo_idx} (id ${idGrupo}) falló: ${e.message}`);
    }
  }

  // Paso 5: Borrar grupos nuestros que ya no corresponden a ninguna banda vigente
  if (idsVigentes.length) {
    const p2 = await getPool();
    const idsList = idsVigentes.join(',');
    const delGaR = await p2.request()
      .query(`DELETE g FROM GeneArti g WHERE g.IdGrupoGen >= 900000 AND g.IdGrupoGen NOT IN (${idsList})`);
    const delGgR = await p2.request()
      .query(`DELETE FROM GrupoGenerico WHERE IdGrupoGen >= 900000 AND IsPropio = 1 AND IdGrupoGen NOT IN (${idsList})`);
    borrados += delGgR.rowsAffected[0] ?? 0;
    if (delGaR.rowsAffected[0] > 0 || delGgR.rowsAffected[0] > 0) {
      logFn?.(`Grupos Farmatic: eliminados ${delGgR.rowsAffected[0]} grupos obsoletos (${delGaR.rowsAffected[0]} CN asociados)`);
    }
  }

  // Paso 7: Verificación — confirmar que no tocamos el Consejo
  const consejoPost = await p.request()
    .query(`SELECT COUNT(*) AS n FROM GrupoGenerico WHERE IdGrupoGen < 900000`);
  if (consejoPost.recordset[0].n !== nConsejoAntes) {
    throw new Error(`SEGURIDAD: el número de grupos del Consejo cambió durante la reconciliación (${nConsejoAntes} → ${consejoPost.recordset[0].n}) — revisar`);
  }

  return { creados, actualizados, borrados, cnAniadidos, cnQuitados, advertencias };
}

// Receta XXI Andalucia (22/12/2026) — solo en farmacias andaluzas; la vista
// vFilesRXXI_InfoDet no existe fuera. Devolvemos [] silenciosamente si no hay.
// NUSS = identificador del paciente andaluz; se hashea con SHA-256 y una sal fija
// por farmacia (la sal la gestiona xf_sync.js, llega aqui como parametro).
async function fetchRxxiLineas(salNuss, diasAtras = 45) {
  const p = await getPool();
  const crypto = require('crypto');
  const r = await p.request()
    .input('dias', sql.Int, diasAtras)
    .query(`
      SELECT d.NPresc           AS n_presc,
             LTRIM(RTRIM(d.Codigo))     AS cn_prescrito,
             LTRIM(RTRIM(d.CodigoDisp)) AS cn_dispensado,
             d.Fecha             AS fecha,
             d.Envases           AS envases,
             rxv.IdVenta         AS id_venta,
             rxx.NUSS            AS nuss
        FROM vFilesRXXI_InfoDet d
        LEFT JOIN FilesRXXIVenta rxv ON rxv.NPresc = d.NPresc
        LEFT JOIN FilesRXXI rxx       ON rxx.NPresc = d.NPresc
       WHERE d.Fecha >= DATEADD(day, -@dias, GETDATE())
    `).catch(err => {
      log.debug?.(`fetchRxxiLineas omitido (no es farmacia andaluza?): ${err.message}`);
      return { recordset: [] };
    });
  return r.recordset.map(row => {
    const nuss = row.nuss != null ? String(row.nuss).trim() : null;
    const nussHash = nuss
      ? crypto.createHash('sha256').update(salNuss + ':' + nuss).digest('hex')
      : null;
    return {
      n_presc: row.n_presc != null ? String(row.n_presc).trim() : null,
      cn_prescrito: row.cn_prescrito || null,
      cn_dispensado: row.cn_dispensado || null,
      fecha: row.fecha ? row.fecha.toISOString() : null,
      envases: row.envases != null ? Number(row.envases) : null,
      id_venta: row.id_venta != null ? String(row.id_venta) : null,
      nuss_hash: nussHash,   // SHA-256(salFarmacia + ':' + NUSS) — nunca el NUSS en claro
    };
  });
}

// Albaranes del mayorista principal (22/12/2026) — ultimos N dias (default 90).
// Para ventanas de reposicion y stock minimo del favorito.
// Nota: vRecep.Nombre es la persona que recepciona, no el proveedor.
async function fetchAlbaranesMayorista(diasAtras = 90) {
  const p = await getPool();
  const r = await p.request()
    .input('dias', sql.Int, diasAtras)
    .query(`
      SELECT f.numeroAlbaran                       AS numero_albaran,
             f.nombreProveedor                     AS nombre_proveedor,
             f.ruta                                AS ruta,
             f.fechaAlbaran                        AS fecha_albaran,
             f.horaAlbaran                         AS hora_albaran,
             r.Fecha                               AS fecha_recepcion,
             CONVERT(varchar(8), r.Hora, 108)      AS hora_recepcion
        FROM Fedicom_Albaran f
        JOIN AlbaranRecep ar ON ar.IdAlbaran = f.numeroAlbaran
        JOIN Recep r         ON r.IdRecepcion = ar.IdRecepcion
       WHERE f.fechaAlbaran >= DATEADD(day, -@dias, GETDATE())
    `).catch(err => {
      log.warn('fetchAlbaranesMayorista falló (tablas Fedicom_Albaran/AlbaranRecep/Recep no disponibles?):', err.message);
      return { recordset: [] };
    });
  return r.recordset.map(row => ({
    numero_albaran: row.numero_albaran ? String(row.numero_albaran).trim() : null,
    nombre_proveedor: row.nombre_proveedor,
    ruta: row.ruta,
    fecha_albaran: row.fecha_albaran ? row.fecha_albaran.toISOString() : null,
    hora_albaran: row.hora_albaran,                            // ya viene como string HH:mm o similar
    fecha_recepcion: row.fecha_recepcion ? row.fecha_recepcion.toISOString() : null,
    hora_recepcion: row.hora_recepcion,                        // HH:MM:SS
  }));
}

module.exports = {
  getPool,
  fetchAlbaranesMayorista,
  fetchRxxiLineas,
  closePool,
  diagnosticarErrorConexion,
  fetchProductos,
  fetchVentasAnuales,
  fetchVentasMensuales,
  fetchVentasPaciente,
  ventanaMesesRecientes,
  fetchRecepcionesRecientes,
  fetchRecepcionesDetalle,
  fetchComprasMensuales,
  fetchFavoritosListas,
  fetchMiembrosListasCategoria,
  fetchMiembrosListasPublicitarios,
  fetchArticulosPreferidosTick,
  fetchRecepcionesDescuentoReal,
  fetchFavoritosActuales,
  fetchTicketMedio,
  fetchVendedoresFarmatic,
  procesarVendedoresPendientes,
  verificarTablas,
  fetch4DBDescuentos,
  fetchAcuerdosDescuento,
  fetchPublicitariosGP,
  procesarCambiosPendientes,
  marcarTickFavorito,
  procesarStockPendientes,
  procesarListaNegraPendiente,
  getCategoriaLista,
  detectarListasPorNombre,
  categoriasSinResolver,
  setMapeoEsquema,
  setPintarColoresListas,
  resolverAtributoColumna,
  resolverAtributoTabla,
  reconciliarFavoritosCategoria,
  reconciliarFavoritosColor,
  reconciliarCnsPorColor,
  completarFavoritosConMasVendido,
  reconciliarColoresPublicitarios,
  asegurarColoresDeListas,
  asegurarListaRoja,
  homologarNombresListasCategoria,
  homologarNombresListasColor,
  limpiarListasPublicitariosLegadas,
  limpiarListasXFDuplicadas,
  discoverSchema,
  discoverDataQuality,
  resetSchemaCache,
  fetchVendedoresWizard,
  fetchLabsWizard,
  fetchListasWizard,
  fetchListaCofaresDirectoCns,
  ejecutarDiagnosticoTablaGenerico,
  fetchRGPDCount,
  fetchRGPDDistribucion,
  runDiagnostic,
  sincronizarGruposFarmatic,
  fetchStockMinmax,
  IVA_MEDICAMENTOS,
  RE,
  PVL_FACTOR,
  UMBRAL_SC,
  SC_CINFA_NORMON,
  SC_KERN_TEVA,
};
