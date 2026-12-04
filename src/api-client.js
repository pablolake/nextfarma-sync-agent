const log = require('./logger');

const API_BASE_URL = () => (process.env.API_BASE_URL || '').replace(/\/$/, '');

// ── Cancelación de sync en curso ─────────────────────────────────────────────
let abortRequested = false;
function requestAbort()  { abortRequested = true; }
function resetAbort()    { abortRequested = false; }
function isAbortRequested() { return abortRequested; }
class SyncAbortedError extends Error {
  constructor() { super('Sync cancelado por el usuario'); this.name = 'SyncAbortedError'; }
}

async function request(path, { method = 'GET', body } = {}, _retries = 2) {
  const base = API_BASE_URL();
  if (!base) throw new Error('API_BASE_URL no configurada');
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.API_KEY) headers['X-API-Key'] = process.env.API_KEY;
  // 30s (07/09/2026, bug real en el alta de Auxi Marbella): /api/sync/productos hace 4-8
  // queries secuenciales por producto (histórico de precio, upsert cns, GP, stock, GH,
  // laboratorio) — un lote de 500 puede tardar bastante más de 30s en Railway. Al abortar,
  // el servidor sigue escribiendo en segundo plano (no hay req.on('close') que lo cancele),
  // así que el lote entero se contaba como "rechazado" en el log/warning aunque casi todo se
  // hubiera guardado bien — de ahí el aviso falso "7.333 productos rechazados". 180s da margen
  // real sin cambiar el comportamiento para una API que sí responde rápido.
  const timeout = parseInt(process.env.API_TIMEOUT_MS, 10) || 180000;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(base + path, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText);
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
    }
    return res.json();
  } catch (err) {
    const isTransient = err.name === 'AbortError' || /HTTP 5\d\d/.test(err.message);
    if (_retries > 0 && isTransient) {
      await new Promise(r => setTimeout(r, 1500 * (3 - _retries)));
      return request(path, { method, body }, _retries - 1);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function status() { return request('/api/sync/status'); }

async function enviarProductos(productos, onLote) {
  // Lote propio, más pequeño que BATCH_SIZE (08/09/2026, Auxi Marbella: "15337 productos
  // rechazados" sin ninguna fila real en sync_productos_errores — el servidor no reportaba
  // ningún fallo real por producto, así que el "rechazo" era del lado del agente: /api/sync/
  // productos hace 4-8 queries SECUENCIALES por producto (histórico de precio, GH, GP, stock,
  // laboratorio...) — un lote de 500 puede necesitar 2000-4000 queries de servidor, fácilmente
  // por encima del timeout de 180s (ver request() en este mismo fichero) aunque el servidor
  // siga procesando bien de fondo. BATCH_SIZE (500, fijo en electron/main.js) es correcto para
  // ventas/recepciones (una sola query por fila) — productos necesita su propio tamaño, no el
  // compartido.
  const batchSize = Math.min(parseInt(process.env.BATCH_SIZE, 10) || 500, 150);
  const batches   = chunk(productos, batchSize);
  const totals    = { total: 0, inserted: 0, updated: 0, errors: 0 };
  for (let i = 0; i < batches.length; i++) {
    if (abortRequested) { log.warn(`Envío de productos cancelado (${i}/${batches.length} lotes enviados)`); throw new SyncAbortedError(); }
    log.info(`Enviando lote productos ${i + 1}/${batches.length} (${batches[i].length})...`);
    // Con catálogos grandes (varios miles de productos → decenas de lotes) este paso puede
    // tardar varios minutos de verdad — sin este aviso por lote, desde fuera (panel admin) un
    // catálogo simplemente grande es indistinguible de un sync realmente colgado: ambos se ven
    // igual, "running" fijo desde el principio hasta el final (visto en producción: farma-jose,
    // 30/08/2026 — más de 30 min en el mismo paso sin ningún dato de si avanzaba o no).
    if (onLote) onLote(i + 1, batches.length);
    try {
      const r = await request('/api/sync/productos', { method: 'POST', body: { productos: batches[i] } });
      totals.total += r.total; totals.inserted += r.inserted;
      totals.updated += r.updated; totals.errors += r.errors;
      if (r.errors > 0 && r.errorDetails?.length) {
        log.warn(`Lote ${i + 1} · primeros errores:`);
        for (const e of r.errorDetails) log.warn(`  CN ${e.cn}: ${e.error}`);
      }
    } catch (err) {
      log.error(`Lote ${i + 1} falló:`, err.message);
      totals.errors += batches[i].length;
    }
  }
  return totals;
}

async function enviarVentas(ventas, onLote) {
  const batchSize = parseInt(process.env.BATCH_SIZE, 10) || 500;
  const batches   = chunk(ventas, batchSize);
  const totals    = { total: 0, upserts: 0, errors: 0 };
  for (let i = 0; i < batches.length; i++) {
    if (abortRequested) { log.warn(`Envío de ventas cancelado (${i}/${batches.length} lotes enviados)`); throw new SyncAbortedError(); }
    log.info(`Enviando lote ventas ${i + 1}/${batches.length} (${batches[i].length})...`);
    // Mismo motivo que enviarProductos (ver comentario ahí, 30/08/2026 farma-jose): sin este
    // aviso por lote, un envío de ventas grande (decenas de miles de registros → cientos de
    // lotes) es indistinguible desde el panel de un sync realmente colgado — "running" fijo
    // desde el principio hasta el final. Confirmado real el 07/09/2026 (Auxi Marbella, Rincon
    // Abaurre): ambas parecían atascadas >15-20 min en "Enviando ventas" sin ningún dato de
    // avance, cuando en realidad seguían progresando lote a lote.
    if (onLote) onLote(i + 1, batches.length);
    try {
      const r = await request('/api/sync/ventas', { method: 'POST', body: { ventas: batches[i] } });
      totals.total += r.total; totals.upserts += r.upserts; totals.errors += r.errors;
    } catch (err) {
      log.error(`Lote ${i + 1} falló:`, err.message);
      totals.errors += batches[i].length;
    }
  }
  return totals;
}

// ventas_paciente — una fila por línea de venta con CIP, para cálculo de fidelidad_marca
// y análisis por paciente en Railway. Mismo patrón de batching que enviarVentas.
async function enviarVentasPaciente(lineas, onLote) {
  const batchSize = parseInt(process.env.BATCH_SIZE, 10) || 500;
  const batches   = chunk(lineas, batchSize);
  const totals    = { total: 0, upserts: 0, errors: 0 };
  for (let i = 0; i < batches.length; i++) {
    if (abortRequested) { log.warn(`Envío de ventas_paciente cancelado (${i}/${batches.length} lotes enviados)`); throw new SyncAbortedError(); }
    log.info(`Enviando lote ventas-paciente ${i + 1}/${batches.length} (${batches[i].length})...`);
    if (onLote) onLote(i + 1, batches.length);
    try {
      const r = await request('/api/sync/ventas-paciente', { method: 'POST', body: { lineas: batches[i] } });
      totals.total += r.total || 0; totals.upserts += r.upserts || 0; totals.errors += r.errors || 0;
    } catch (err) {
      log.error(`Lote ${i + 1} falló:`, err.message);
      totals.errors += batches[i].length;
    }
  }
  return totals;
}

// stock_minmax_hist — valores actuales de StockMinimo/StockMaximo de Farmatic para los CNs
// que cambiaron respecto al último envío. El agente hace el diff localmente; el backend
// solo recibe los CNs que realmente cambiaron (o son nuevos), y hace UPSERT.
async function enviarStockMinmaxHist(cambios, onLote) {
  const batchSize = parseInt(process.env.BATCH_SIZE, 10) || 500;
  const batches   = chunk(cambios, batchSize);
  const totals    = { total: 0, upserts: 0, errors: 0 };
  for (let i = 0; i < batches.length; i++) {
    if (abortRequested) { log.warn(`Envío de stock-minmax-hist cancelado (${i}/${batches.length} lotes enviados)`); throw new SyncAbortedError(); }
    log.info(`Enviando lote stock-minmax-hist ${i + 1}/${batches.length} (${batches[i].length})...`);
    if (onLote) onLote(i + 1, batches.length);
    try {
      const r = await request('/api/sync/stock-minmax-hist', { method: 'POST', body: { cambios: batches[i] } });
      totals.total += r.total || 0; totals.upserts += r.upserts || 0; totals.errors += r.errors || 0;
    } catch (err) {
      log.error(`Lote ${i + 1} falló:`, err.message);
      totals.errors += batches[i].length;
    }
  }
  return totals;
}

async function enviarRecepciones(recepciones, onLote) {
  const batchSize = parseInt(process.env.BATCH_SIZE, 10) || 500;
  const batches   = chunk(recepciones, batchSize);
  const totals    = { total: 0, upserts: 0, errors: 0 };
  for (let i = 0; i < batches.length; i++) {
    if (abortRequested) { log.warn(`Envío de recepciones cancelado (${i}/${batches.length} lotes enviados)`); throw new SyncAbortedError(); }
    log.info(`Enviando lote recepciones ${i + 1}/${batches.length} (${batches[i].length})...`);
    if (onLote) onLote(i + 1, batches.length);
    try {
      const r = await request('/api/sync/recepciones', { method: 'POST', body: { recepciones: batches[i] } });
      totals.total += r.total; totals.upserts += r.upserts; totals.errors += r.errors;
    } catch (err) {
      log.error(`Lote ${i + 1} falló:`, err.message);
      totals.errors += batches[i].length;
    }
  }
  return totals;
}

// Compras agregadas por mes (sección 5 del documento de instrucciones, reconstrucción
// histórica de favorito) — distinto de enviarRecepciones()/enviarRecepcionesDetalle()
// (precio más reciente / detalle de 45 días): esto manda cuánto se recibió de cada CN cada
// mes durante los últimos 24 meses, la señal de "recepción confirma" del algoritmo.
async function enviarComprasMensuales(compras, onLote) {
  const batchSize = parseInt(process.env.BATCH_SIZE, 10) || 500;
  const batches    = chunk(compras, batchSize);
  const totals     = { total: 0, upserts: 0, errors: 0 };
  for (let i = 0; i < batches.length; i++) {
    if (abortRequested) { log.warn(`Envío de compras mensuales cancelado (${i}/${batches.length} lotes enviados)`); throw new SyncAbortedError(); }
    log.info(`Enviando lote compras-mensuales ${i + 1}/${batches.length} (${batches[i].length})...`);
    if (onLote) onLote(i + 1, batches.length);
    try {
      const r = await request('/api/sync/compras-mensuales', { method: 'POST', body: { compras: batches[i] } });
      totals.total += r.total; totals.upserts += r.upserts; totals.errors += r.errors;
    } catch (err) {
      log.error(`Lote ${i + 1} falló:`, err.message);
      totals.errors += batches[i].length;
    }
  }
  return totals;
}

// Detalle línea a línea de recepciones (Módulo Compras, Fase 3) — distinto de
// enviarRecepciones() (que solo manda el precio real más reciente por CN para cns.pc): esto
// manda cada línea de albarán tal cual, para que el backend pueda cerrar automáticamente la
// fase "Recibido" de un pedido cuando detecta que ya llegó.
async function enviarRecepcionesDetalle(lineas, onLote) {
  const batchSize = parseInt(process.env.BATCH_SIZE, 10) || 500;
  const batches    = chunk(lineas, batchSize);
  const totals     = { total: 0, upserts: 0, errors: 0 };
  for (let i = 0; i < batches.length; i++) {
    if (abortRequested) { log.warn(`Envío de recepciones (detalle) cancelado (${i}/${batches.length} lotes enviados)`); throw new SyncAbortedError(); }
    log.info(`Enviando lote recepciones-detalle ${i + 1}/${batches.length} (${batches[i].length})...`);
    if (onLote) onLote(i + 1, batches.length);
    try {
      const r = await request('/api/sync/recepciones-detalle', { method: 'POST', body: { lineas: batches[i] } });
      totals.total += r.total; totals.upserts += r.upserts; totals.errors += r.errors;
    } catch (err) {
      log.error(`Lote ${i + 1} falló:`, err.message);
      totals.errors += batches[i].length;
    }
  }
  return totals;
}

async function enviarFavoritos(favoritos) {
  try {
    return await request('/api/sync/favoritos', { method: 'POST', body: { favoritos } });
  } catch (err) {
    log.error('enviarFavoritos falló:', err.message);
    return { updated: 0, errors: favoritos.length };
  }
}

async function enviarPreferidosTick(cns) {
  try {
    return await request('/api/sync/preferidos-tick', { method: 'POST', body: { cns } });
  } catch (err) {
    log.error('enviarPreferidosTick falló:', err.message);
    return null;
  }
}

async function enviarListasPublicitarios(payload) {
  try {
    return await request('/api/sync/listas-publicitarios', { method: 'POST', body: payload });
  } catch (err) {
    log.error('enviarListasPublicitarios falló:', err.message);
    return { ok: false };
  }
}

// Lectura remota (02/09/2026) — ver fetchMiembrosListasCategoria() en farmatic-client.js.
async function enviarMiembrosListasCategoria(miembros) {
  try {
    return await request('/api/sync/miembros-listas-categoria', { method: 'POST', body: { miembros } });
  } catch (err) {
    log.error('enviarMiembrosListasCategoria falló:', err.message);
    return { ok: false, total: 0 };
  }
}

// Predictor de descuentos (Publicitarios) Fase 1 — ver fetchRecepcionesDescuentoReal() en
// farmatic-client.js. El servidor decide scope/guardarraíl/cálculo de dto_real; el agente
// solo manda la señal cruda por línea. Ventana de 90 días sobre todo el catálogo — igual de
// grande o más que recepciones-detalle, mismo troceo en lotes.
// historico4db (12/10/2026, opcional): condición de Cofares vigente en cada fecha pasada, para
// contrastar recepciones de Receta por canal COOPERATIVA — normalmente pequeño (solo los CN de
// este lote), se manda entero en cada petición de lote (barato, el servidor hace UPSERT).
async function enviarRecepcionesDescuentoReal(lineas, onLote, historico4db) {
  const batchSize = parseInt(process.env.BATCH_SIZE, 10) || 500;
  const batches    = chunk(lineas, batchSize);
  const totals     = { total: 0, guardados: 0, descartados: 0, errors: 0 };
  for (let i = 0; i < batches.length; i++) {
    if (abortRequested) { log.warn(`Envío de recepciones (descuento real) cancelado (${i}/${batches.length} lotes enviados)`); throw new SyncAbortedError(); }
    log.info(`Enviando lote recepciones-descuento-real ${i + 1}/${batches.length} (${batches[i].length})...`);
    if (onLote) onLote(i + 1, batches.length);
    try {
      const r = await request('/api/sync/recepciones-descuento-real', { method: 'POST', body: { lineas: batches[i], historico4db: historico4db?.length ? historico4db : undefined } });
      totals.total += r.total || 0; totals.guardados += r.guardados || 0; totals.descartados += r.descartados || 0;
    } catch (err) {
      log.error(`Lote ${i + 1} falló:`, err.message);
      totals.errors += batches[i].length;
    }
  }
  return totals;
}

// Módulo Receta (documento de diseño v4.0, Fase 1) — top 3 laboratorios por volumen de venta
// (últimos 12 meses), nunca más de 3 filas, así que un solo POST sin batching.
async function enviarTopLaboratorios(laboratorios) {
  try {
    return await request('/api/sync/top-laboratorios', { method: 'POST', body: { laboratorios } });
  } catch (err) {
    log.error('enviarTopLaboratorios falló:', err.message);
    return { ok: false, guardados: 0 };
  }
}

async function enviarSchemaInfo(schema) {
  try {
    return await request('/api/sync/schema-info', { method: 'POST', body: schema });
  } catch (err) {
    log.warn('enviarSchemaInfo falló:', err.message);
    return { ok: false };
  }
}

async function obtenerDiagnosticoTablaPendiente() {
  try {
    const r = await request('/api/sync/diagnostico-tabla-pendiente');
    return r.pendientes || [];
  } catch (err) {
    log.warn('obtenerDiagnosticoTablaPendiente falló:', err.message);
    return [];
  }
}

async function enviarResultadoDiagnosticoTabla(id, resultado) {
  try {
    await request('/api/sync/diagnostico-tabla', { method: 'POST', body: { id, ...resultado } });
  } catch (err) {
    log.warn('enviarResultadoDiagnosticoTabla falló:', err.message);
  }
}

async function reportarCoberturaCatalogo(cobertura) {
  try {
    return await request('/api/sync/cobertura-catalogo', { method: 'POST', body: cobertura });
  } catch (err) {
    log.warn('reportarCoberturaCatalogo falló:', err.message);
    return { ok: false };
  }
}

// BUG real de producción corregido 30/08/2026: estas 6 llamadas usaban /api/${tenantId}/... con
// un tenantId que el exe NUNCA ha guardado localmente (solo el nombre de la farmacia, para
// mostrar en pantalla — ver electron/main.js, `cfg.tenantId` no existe en ningún flujo de
// guardado). Siempre viajaban como /api/undefined/... o /api//..., y authGate las rechazaba en
// silencio (esperaba un tenant que no coincidía con el de la API key) — así que los cambios de
// favorito/stock/lista roja pendientes en el SaaS NUNCA han llegado a aplicarse en Farmatic en
// ninguna instalación real. Fix: usar /api/sync/... (el tenant se resuelve de la propia
// X-API-Key en el backend, sin depender de nada guardado en el exe) — ya no hace falta pasar
// tenantId en absoluto.
async function getCambiosPendientes() {
  return request(`/api/sync/cambios-pendientes`);
}

async function marcarCambiosProcesados(ids) {
  return request(`/api/sync/cambios-pendientes/procesar`, {
    method: 'POST',
    body: { ids },
  });
}

async function getListaNegraPendiente() {
  return request(`/api/sync/lista-negra-pendiente`);
}

// Módulo Receta (documento de diseño v4.0, Fase 6) — mín/máx de stock que el titular ajustó
// (o que NextFarma propuso y el titular aceptó) y que aún no se han escrito en Farmatic.
async function getStockPendiente() {
  return request(`/api/sync/stock-pendiente`);
}

async function marcarStockProcesado(ids) {
  return request(`/api/sync/stock-pendiente/procesar`, {
    method: 'POST',
    body: { ids },
  });
}

async function marcarListaNegraProcesada(ids) {
  return request(`/api/sync/lista-negra-pendiente/procesar`, {
    method: 'POST',
    body: { ids },
  });
}

// Empleados nuevos creados desde NextFarma que aún no existen en Farmatic — a
// diferencia de cambios-pendientes/lista-negra-pendiente (rutas /api/:tenantId/...),
// estas van bajo /api/sync/... desde el principio, ya autenticadas por X-API-Key sin
// depender de ningún caso especial en authGate.
async function getVendedoresPendientes() {
  try {
    return await request('/api/sync/vendedores-pendientes');
  } catch (err) {
    log.warn('getVendedoresPendientes falló:', err.message);
    return { pendientes: [] };
  }
}

async function marcarVendedoresPendientesProcesados(resultados) {
  try {
    return await request('/api/sync/vendedores-pendientes/procesar', { method: 'POST', body: { resultados } });
  } catch (err) {
    log.warn('marcarVendedoresPendientesProcesados falló:', err.message);
    return { ok: false };
  }
}

// Flags remotas del tenant: si se puede escribir en Farmatic y si está activada la
// auto-creación de listas de categoría cuando no existe ninguna (ver farmatic-client.js).
async function obtenerConfigSync() {
  try {
    return await request('/api/sync/config');
  } catch (err) {
    log.warn('obtenerConfigSync falló:', err.message);
    return { farmatic_write_enabled: false, farmatic_autocrear_listas: false, farmatic_ventas_solo_reciente: false };
  }
}

async function obtenerCategoriasActuales() {
  try {
    const r = await request('/api/sync/categorias-actuales');
    return r.categorias || [];
  } catch (err) {
    log.warn('obtenerCategoriasActuales falló:', err.message);
    return [];
  }
}

async function obtenerColoresActuales() {
  try {
    const r = await request('/api/sync/colores-actuales');
    return r.colores || [];
  } catch (err) {
    log.warn('obtenerColoresActuales falló:', err.message);
    return [];
  }
}

// Publicitarios (30/08/2026) — devuelve grupos de equivalencia exacta con el color YA
// calculado por CN (mapeo de escritura, distinto del semáforo on-screen — ver el comentario
// del endpoint en nextfarma-api).
async function obtenerColoresPublicitariosActuales() {
  try {
    const r = await request('/api/sync/publicitarios/colores-actuales');
    return r.grupos || [];
  } catch (err) {
    log.warn('obtenerColoresPublicitariosActuales falló:', err.message);
    return [];
  }
}

async function obtenerCnsLimpiarPublicitarios() {
  try {
    const r = await request('/api/sync/publicitarios/cns-limpiar');
    return r.cns || [];
  } catch (err) {
    log.warn('obtenerCnsLimpiarPublicitarios falló:', err.message);
    return [];
  }
}

async function reportarLimpiezaColoresPubDone() {
  try {
    return await request('/api/sync/publicitarios/limpiar-colores-done', { method: 'POST', body: {} });
  } catch (err) {
    log.warn('reportarLimpiezaColoresPubDone falló:', err.message);
  }
}

async function obtenerBandasParaGruposFarmatic() {
  try {
    const r = await request('/api/sync/publicitarios/grupos-farmatic');
    return r.bandas || [];
  } catch (err) {
    log.warn('obtenerBandasParaGruposFarmatic falló:', err.message);
    return [];
  }
}

async function reportarListasCreadas(payload) {
  try {
    return await request('/api/sync/listas-creadas', { method: 'POST', body: payload });
  } catch (err) {
    log.warn('reportarListasCreadas falló:', err.message);
    return { ok: false };
  }
}

async function reportarListNegra(lista_id) {
  try {
    return await request('/api/sync/list-negra', { method: 'POST', body: { lista_id } });
  } catch (err) {
    log.warn('reportarListNegra falló:', err.message);
    return { ok: false };
  }
}

// Traza en vivo del paso actual del sync (ver step() en sync.js) — deliberadamente
// fire-and-forget: si esto falla (sin red, backend caído) nunca debe frenar ni cancelar
// el sync en sí, solo perderse la visibilidad en el panel de admin de ese paso concreto.
async function reportarPaso(key, label, status) {
  try {
    await request('/api/sync/paso', { method: 'POST', body: { key, label, status } });
  } catch (err) {
    log.warn('reportarPaso falló:', err.message);
  }
}

// Mapeo de esquema Farmatic ya resuelto para este tenant (columnas/tablas reales por
// entidad.atributo) — se carga una vez al arrancar cada sync y se usa como memoria: lo
// ya resuelto no se vuelve a interpretar (ver resolverAtributoColumna en farmatic-client.js).
async function obtenerMapeoEsquema() {
  try {
    const r = await request('/api/sync/mapeo-esquema');
    return r.mapeo || {};
  } catch (err) {
    log.warn('obtenerMapeoEsquema falló:', err.message);
    return {};
  }
}

// La heurística local encontró un candidato válido — se persiste tal cual (gratis,
// determinista, sin pasar por IA) para que el próximo sync ya lo tenga resuelto.
async function reportarMapeoResuelto(entidad, atributo, valor_resuelto, confianza) {
  try {
    return await request('/api/sync/mapeo-resuelto', { method: 'POST', body: { entidad, atributo, valor_resuelto, confianza } });
  } catch (err) {
    log.warn('reportarMapeoResuelto falló:', err.message);
    return { ok: false };
  }
}

// La heurística local no encontró nada — se le pide a la IA que decida entre las
// columnas/tablas reales de esta instalación. El backend decide si la confianza basta
// para aplicarla sola o si se marca como error para el panel de admin.
async function resolverConIA(entidad, atributo, descripcion, candidatos) {
  try {
    return await request('/api/sync/mapeo-ia', { method: 'POST', body: { entidad, atributo, descripcion, candidatos } });
  } catch (err) {
    log.warn('resolverConIA falló:', err.message);
    return { ok: false, aplicar: false };
  }
}

// Avisa al SaaS de que hay categorías de favoritos configuradas solo a medias, para que
// el titular vea un aviso y termine el asistente. El backend hace el dedup (no repite
// el aviso mientras el anterior siga sin leer), así que aquí solo se reporta sin más.
async function reportarCategoriasSinResolver(categorias) {
  try {
    return await request('/api/sync/categorias-sin-resolver', { method: 'POST', body: { categorias } });
  } catch (err) {
    log.warn('reportarCategoriasSinResolver falló:', err.message);
    return { ok: false };
  }
}

// Sugerencia por IA de a qué lista de Farmatic corresponde cada categoría sin resolver
// (ni config guardada ni detección por nombre) — solo lectura, nunca se aplica sola en
// el wizard, solo pre-rellena con una insignia que pide revisión.
async function sugerirListas(listas, categorias) {
  try {
    return await request('/api/sync/sugerir-listas', { method: 'POST', body: { listas, categorias } });
  } catch (err) {
    log.warn('sugerirListas falló:', err.message);
    return { ok: false };
  }
}

module.exports = {
  request,
  status,
  enviarProductos,
  enviarVentas,
  enviarVentasPaciente,
  enviarStockMinmaxHist,
  enviarRecepciones,
  enviarRecepcionesDetalle,
  enviarComprasMensuales,
  enviarFavoritos,
  enviarMiembrosListasCategoria,
  enviarRecepcionesDescuentoReal,
  enviarTopLaboratorios,
  getCambiosPendientes,
  enviarListasPublicitarios,
  enviarPreferidosTick,
  marcarCambiosProcesados,
  // getListaNegraPendiente/marcarListaNegraProcesada estaban definidas pero nunca
  // exportadas — sync.js las llamaba vía api.getListaNegraPendiente() y siempre
  // fallaba en silencio (atrapado por el try/catch de "Lista Negra omitida").
  getListaNegraPendiente,
  marcarListaNegraProcesada,
  getStockPendiente,
  marcarStockProcesado,
  getVendedoresPendientes,
  marcarVendedoresPendientesProcesados,
  enviarSchemaInfo,
  obtenerDiagnosticoTablaPendiente,
  enviarResultadoDiagnosticoTabla,
  reportarCoberturaCatalogo,
  obtenerConfigSync,
  obtenerCategoriasActuales,
  obtenerColoresActuales,
  obtenerColoresPublicitariosActuales,
  obtenerCnsLimpiarPublicitarios,
  reportarLimpiezaColoresPubDone,
  reportarListasCreadas,
  reportarListNegra,
  reportarPaso,
  reportarCategoriasSinResolver,
  obtenerBandasParaGruposFarmatic,
  sugerirListas,
  obtenerMapeoEsquema,
  reportarMapeoResuelto,
  resolverConIA,
  requestAbort,
  resetAbort,
  isAbortRequested,
  SyncAbortedError,
};
