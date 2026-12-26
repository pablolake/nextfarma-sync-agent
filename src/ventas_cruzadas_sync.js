/**
 * ventas_cruzadas_sync.js — Ventas cruzadas de Farmatic → XF (26/12/2026).
 *
 * En cada sync lee TODAS las ventas cruzadas (activas o no) y las manda en un solo lote a
 * POST /api/sync/xf/ventas-cruzadas. XF borra las de la farmacia y guarda las que llegan.
 *
 *   - Solo lectura en Farmatic.
 *   - Como el lote sustituye lo que hay en XF, si falla CUALQUIER lectura no se envía nada:
 *     un lote a medias (o vacío por error) borraría datos buenos. La lista vacía solo se
 *     manda cuando VentaCruzada se ha leído bien y no tiene filas.
 */

const log = require('./logger');

// Un grupo terapéutico muy amplio puede abarcar miles de CN. Por encima de este tope se manda
// solo codigo_elemento, con disparadores vacío, y XF lo resuelve con cns.
const MAX_DISPARADORES_GRUPO = 2000;

// Nombre de la columna que indica si está activa: pendiente de confirmar en Farmatic v16.
// Si no aparece ninguna de estas, "activa" va a null (desconocido) y nunca se inventa; la
// fila completa viaja en "datos", así que XF puede recuperarla después.
const COLUMNAS_ACTIVA = ['activa', 'activo', 'activada', 'activado', 'habilitada', 'habilitado'];

const SQL_VENTAS = `SELECT v.* FROM VentaCruzada v`;

const SQL_LINEAS = `
  SELECT l.IdVentaCruzada, l.Elemento, l.Tipo, l.Proponer
    FROM LineaVentaCruzada l
   WHERE l.Tipo = 'A'`;

const SQL_CONSEJOS = `
  SELECT IdCodigo, IdLinea, Linea
    FROM Observaciones
   WHERE IdTipo = 'VCZ'
   ORDER BY IdCodigo, IdLinea`;

// A = artículo, L = lista (CodigoElemento = IdLista), G = grupo terapéutico ('E' + ATC).
const SQL_DISPARADORES = `
  SELECT v.IdVentaCruzada, v.CodigoElemento AS cn
    FROM VentaCruzada v
   WHERE v.TipoElemento = 'A'
  UNION
  SELECT v.IdVentaCruzada, i.XItem_IdArticu
    FROM VentaCruzada v
    JOIN ItemListaArticu i ON i.XItem_IdLista = TRY_CAST(v.CodigoElemento AS INT)
   WHERE v.TipoElemento = 'L'
  UNION
  SELECT v.IdVentaCruzada, a.IdArticu
    FROM VentaCruzada v
    JOIN Articu a ON a.GruTera LIKE SUBSTRING(v.CodigoElemento, 2, 20) + '%'
   WHERE v.TipoElemento = 'G' AND LEN(v.CodigoElemento) > 1`;

const texto = (v) => (v == null ? '' : String(v).trim());
const clave = (id) => texto(id);
const bit   = (v) => (v == null ? null : v === true || Number(v) === 1);

function valorPorNombre(fila, nombre) {
  const k = Object.keys(fila).find((c) => c.toLowerCase() === nombre.toLowerCase());
  return k === undefined ? undefined : fila[k];
}

function columnaActiva(fila) {
  return Object.keys(fila).find((c) => COLUMNAS_ACTIVA.includes(c.toLowerCase())) || null;
}

// Fila tal cual, sin binarios (rowversion y similares no sirven de nada en JSON).
function filaParaDatos(fila) {
  return Object.fromEntries(Object.entries(fila).filter(([, v]) => !Buffer.isBuffer(v)));
}

/** Une las cuatro lecturas en el formato que espera XF. Sin BD: se puede probar suelta. */
function montarVentasCruzadas({ ventas, lineas, consejos, disparadores }) {
  const agrupar = (filas, campo, valor) => {
    const m = new Map();
    for (const f of filas) {
      const v = valor(f);
      if (v == null) continue;
      const k = clave(f[campo]);
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(v);
    }
    return m;
  };

  const lineasDe = agrupar(lineas, 'IdVentaCruzada', (f) => {
    const cn = texto(f.Elemento);
    return cn ? { cn, tipo: texto(f.Tipo) || 'A', proponer: bit(f.Proponer) === true } : null;
  });
  const consejoDe = agrupar(consejos, 'IdCodigo', (f) => texto(f.Linea));
  const disparanA = agrupar(disparadores, 'IdVentaCruzada', (f) => texto(f.cn) || null);

  return ventas.map((v) => {
    const id   = v.IdVentaCruzada;
    const tipo = texto(v.TipoElemento).toUpperCase() || null;
    const colActiva = columnaActiva(v);
    let cns = [...new Set(disparanA.get(clave(id)) || [])];
    if (tipo === 'G' && cns.length > MAX_DISPARADORES_GRUPO) cns = [];
    return {
      id,
      descripcion: texto(v.Descripcion) || null,
      tipo_elemento: tipo,
      codigo_elemento: texto(v.CodigoElemento) || null,
      activa: colActiva ? bit(v[colActiva]) : null,
      no_mostrar_sin_stock: bit(valorPorNombre(v, 'NoMostrarSinStock')),
      consejo: (consejoDe.get(clave(id)) || []).join('\n').trim() || null,
      disparadores: cns,
      lineas: lineasDe.get(clave(id)) || [],
      datos: filaParaDatos(v),
    };
  });
}

async function fetchVentasCruzadas(pool) {
  const leer = async (q) => (await pool.request().query(q)).recordset;
  const ventas = await leer(SQL_VENTAS);
  if (ventas.length === 0) return [];
  const lineas       = await leer(SQL_LINEAS);
  const consejos     = await leer(SQL_CONSEJOS);
  const disparadores = await leer(SQL_DISPARADORES);
  return montarVentasCruzadas({ ventas, lineas, consejos, disparadores });
}

async function syncVentasCruzadas(pool, apiClient, logger = log) {
  const ventas_cruzadas = await fetchVentasCruzadas(pool);
  // body como objeto: api.request ya hace el JSON.stringify.
  const r = await apiClient.request('/api/sync/xf/ventas-cruzadas', {
    method: 'POST',
    body: { ventas_cruzadas },
  });
  logger.info(`✓ XF ventas cruzadas: ${r.total} subidas`);

  if (ventas_cruzadas.length > 0 && !columnaActiva(ventas_cruzadas[0].datos)) {
    logger.warn('XF ventas cruzadas: no se reconoce la columna que indica si está activa. ' +
      `Columnas de VentaCruzada: ${Object.keys(ventas_cruzadas[0].datos).join(', ')}`);
  }
  const amplias = ventas_cruzadas.filter((v) => v.tipo_elemento === 'G' && v.disparadores.length === 0);
  if (amplias.length > 0) {
    logger.info(`XF ventas cruzadas: ${amplias.length} por grupo terapéutico van solo con el código ` +
      `(sin CN o más de ${MAX_DISPARADORES_GRUPO})`);
  }
  return r;
}

module.exports = { syncVentasCruzadas, fetchVentasCruzadas, montarVentasCruzadas, MAX_DISPARADORES_GRUPO };
