/**
 * facturacion_diaria_sync.js — Facturación por día y tipo de venta, calculada en Farmatic → XF
 * (28/12/2026). POST /api/sync/xf/facturacion-diaria.
 *
 *   - Solo lectura en Farmatic.
 *   - En cada ciclo completo (nocturno) se mandan los últimos 40 días, para recoger devoluciones
 *     y correcciones. La primera vez, además, todo el histórico de Venta.
 *   - XF hace upsert por (farmacia, fecha, tipo_venta): cada fila SUSTITUYE a la anterior, así que
 *     los rangos tienen que ser siempre de días completos. Por eso los límites se calculan en SQL
 *     Server y no con fechas de JS (que el driver convierte a UTC y partirían un día).
 *   - A propósito NO se filtra por Facturada ni por vendedor excluido: el total tiene que salir
 *     igual que en Farmatic.
 *
 * Reglas (decididas por Jose):
 *   - Línea financiada: TipoAportacion no vacío y ABS(ImporteNeto) < ABS(Cantidad × PVP) − 0,01.
 *   - Facturado: financiada → Cantidad × PVP; resto → ImporteNeto.
 *   - Receta: Articu.Receta = 1 o línea financiada. Venta libre: todo lo demás.
 *   - Cobrado: Venta.TotalVenta.
 */

const sql = require('mssql');
const log = require('./logger');

const DIAS_VENTANA = 40;
const MAX_DIAS_LOTE = 2000;

const SQL_ANIOS = `
  SELECT DISTINCT YEAR(FechaHora) AS anio
    FROM Venta
   WHERE FechaHora >= '20000101'
   ORDER BY anio`;

// "rango" es una condición fija de este fichero sobre v.FechaHora, nunca un dato de fuera.
const sqlFacturacion = (rango) => `
  WITH lin AS (
    SELECT CAST(v.FechaHora AS date) AS fecha, v.TipoVenta,
           lv.Cantidad * lv.PVP AS bruto, lv.ImporteNeto AS neto,
           ISNULL(lv.DescuentoLinea, 0) + ISNULL(lv.DescuentoOpera, 0) AS dto,
           CASE WHEN LTRIM(RTRIM(ISNULL(lv.TipoAportacion, ''))) <> ''
                 AND ABS(lv.ImporteNeto) < ABS(lv.Cantidad * lv.PVP) - 0.01 THEN 1 ELSE 0 END AS financiada,
           ISNULL(a.Receta, 0) AS receta_ficha
      FROM Venta v
      JOIN LineaVenta lv ON lv.IdVenta = v.IdVenta
      LEFT JOIN Articu a ON a.IdArticu = lv.Codigo
     WHERE ${rango}
  ),
  l2 AS (
    SELECT fecha, TipoVenta, dto,
           CASE WHEN financiada = 1 THEN bruto ELSE neto END AS facturado,
           CASE WHEN receta_ficha = 1 OR financiada = 1 THEN 1 ELSE 0 END AS es_receta
      FROM lin
  ),
  cab AS (
    SELECT CAST(v.FechaHora AS date) AS fecha, v.TipoVenta, COUNT(*) AS tickets, SUM(v.TotalVenta) AS cobrado
      FROM Venta v
     WHERE ${rango}
     GROUP BY CAST(v.FechaHora AS date), v.TipoVenta
  )
  SELECT CONVERT(char(10), c.fecha, 23) AS fecha, c.TipoVenta AS tipo_venta, c.tickets, c.cobrado,
         ISNULL(SUM(l.facturado), 0)                                           AS facturado,
         ISNULL(SUM(CASE WHEN l.es_receta = 1 THEN l.facturado ELSE 0 END), 0) AS facturado_receta,
         ISNULL(SUM(CASE WHEN l.es_receta = 0 THEN l.facturado ELSE 0 END), 0) AS facturado_libre,
         ISNULL(SUM(l.dto), 0)                                                 AS descuentos
    FROM cab c
    LEFT JOIN l2 l ON l.fecha = c.fecha AND l.TipoVenta = c.TipoVenta
   GROUP BY c.fecha, c.TipoVenta, c.tickets, c.cobrado
   ORDER BY c.fecha, c.TipoVenta`;

const RANGO_VENTANA = 'v.FechaHora >= DATEADD(DAY, -@dias, CAST(GETDATE() AS date))';
const RANGO_ANIO    = 'v.FechaHora >= DATEFROMPARTS(@anio, 1, 1) AND v.FechaHora < DATEFROMPARTS(@anio + 1, 1, 1)';

const euros = (x) => Math.round((Number(x) || 0) * 100) / 100;

function filaADia(f) {
  return {
    fecha:            f.fecha,
    tipo_venta:       f.tipo_venta == null ? '' : String(f.tipo_venta).trim(),
    tickets:          Number(f.tickets) || 0,
    cobrado:          euros(f.cobrado),
    facturado:        euros(f.facturado),
    facturado_receta: euros(f.facturado_receta),
    facturado_libre:  euros(f.facturado_libre),
    descuentos:       euros(f.descuentos),
  };
}

// XF no admite filas sin tipo de venta: se apartan aquí con aviso para que no pasen inadvertidas.
function aDias(filas, logger) {
  const dias = filas.map(filaADia);
  const validos = dias.filter((d) => d.tipo_venta);
  if (validos.length < dias.length) {
    logger.warn(`XF facturación diaria: ${dias.length - validos.length} días con ventas sin TipoVenta, no se envían`);
  }
  return validos;
}

async function fetchVentana(pool, logger = log) {
  const r = await pool.request().input('dias', sql.Int, DIAS_VENTANA).query(sqlFacturacion(RANGO_VENTANA));
  return aDias(r.recordset, logger);
}

// Año a año: una sola consulta sobre todo el histórico podría pasar del requestTimeout del pool.
async function fetchHistorico(pool, logger = log) {
  const anios = (await pool.request().query(SQL_ANIOS)).recordset.map((r) => r.anio);
  const dias = [];
  for (const anio of anios) {
    const r = await pool.request().input('anio', sql.Int, anio).query(sqlFacturacion(RANGO_ANIO));
    dias.push(...aDias(r.recordset, logger));
  }
  return dias;
}

async function enviar(apiClient, dias) {
  const tot = { total: 0, upserts: 0, errors: 0 };
  for (let i = 0; i < dias.length; i += MAX_DIAS_LOTE) {
    const r = await apiClient.request('/api/sync/xf/facturacion-diaria', {
      method: 'POST',
      body: { dias: dias.slice(i, i + MAX_DIAS_LOTE) },
    });
    tot.total += r.total || 0; tot.upserts += r.upserts || 0; tot.errors += r.errors || 0;
  }
  return tot;
}

/**
 * flagHistorico: { pendiente(), marcar() }. Solo se marca si el histórico entero ha llegado sin
 * errores; si no, se repite en el siguiente ciclo. Los últimos 40 días van antes y aparte, para
 * que un fallo en el histórico no deje la portada sin los días recientes.
 */
async function syncFacturacionDiaria(pool, apiClient, flagHistorico, logger = log) {
  const r = await enviar(apiClient, await fetchVentana(pool, logger));
  logger.info(`✓ XF facturación diaria: ${r.upserts} filas de los últimos ${DIAS_VENTANA} días`);
  if (r.errors > 0) logger.warn(`XF facturación diaria: ${r.errors} filas rechazadas`);

  if (!flagHistorico.pendiente()) return;
  const h = await enviar(apiClient, await fetchHistorico(pool, logger));
  if (h.errors > 0) {
    logger.warn(`XF facturación diaria (histórico): ${h.errors} filas rechazadas, se reintentará`);
    return;
  }
  flagHistorico.marcar();
  logger.info(`✓ XF facturación diaria: histórico completo enviado (${h.upserts} filas)`);
}

module.exports = { syncFacturacionDiaria, fetchVentana, fetchHistorico };
