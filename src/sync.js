/**
 * sync.js — Orquestador de sincronización.
 * Exporta runSync() para ser invocado por Electron (main.js) o por CLI.
 */

const farmatic = require('./farmatic-client');
const api      = require('./api-client');
const log      = require('./logger');
const { syncCronicos, syncCronicosClientes, syncClientesResumen } = require('./cronicos_sync');
const { syncXFBloque } = require('./xf_sync');
const { syncVentasCruzadas } = require('./ventas_cruzadas_sync');
const { syncFacturacionDiaria } = require('./facturacion_diaria_sync');
const { syncFidelidadMarca } = require('./fidelidad_marca_sync');

const { PVL_FACTOR } = farmatic;

// Lab map leído en tiempo de ejecución para que los cambios de wizard se apliquen sin reinicio
function getLabMap() {
  return {
    [process.env.LAB_KERN   || 'E0863']: 'KERN',
    [process.env.LAB_NORMON || 'E0426']: 'NORMON',
    [process.env.LAB_TEVA   || 'E1079']: 'TEVA',
    [process.env.LAB_CINFA  || 'E0111']: 'CINFA',
  };
}

function labNombre(cod) {
  return (getLabMap()[cod?.trim()] || cod || '').toUpperCase().trim();
}

// Módulo Receta (documento de diseño v4.0, Fase 1), condición 3 del filtro de relevancia: los 3
// laboratorios con más volumen de venta (uds) de esta farmacia en los últimos 12 meses.
// Se calcula aquí (contra todasVentas, ya leído de Farmatic para el resto del sync) en vez
// de mandar todas las ventas a Railway solo para esto — más barato y ya se tiene todo en
// memoria en este punto del sync.
function calcularTop3Laboratorios(ventas, productos) {
  const hoy = new Date();
  // Primer día del mes de hace 11 meses → junto con el mes en curso, ventana de 12 meses.
  const cutoff = new Date(hoy.getFullYear(), hoy.getMonth() - 11, 1);
  const catalogoPorCN = new Map(productos.map(p => [p.codigo_nacional, p]));
  const udsPorLab = new Map();
  for (const v of ventas) {
    if (new Date(v.anio, v.mes - 1, 1) < cutoff) continue;
    const prod = catalogoPorCN.get(v.codigo_nacional);
    const lab  = (prod?.laboratorio || '').trim();
    if (!lab) continue;
    udsPorLab.set(lab, (udsPorLab.get(lab) || 0) + (v.unidades || 0));
  }
  return [...udsPorLab.entries()]
    .map(([lab_codigo, uds_12m]) => ({ lab_codigo, uds_12m }))
    .sort((a, b) => b.uds_12m - a.uds_12m)
    .slice(0, 3);
}

function calcularSCporLabMes(ventas, productos) {
  const umbral = parseFloat(process.env.SC_UMBRAL)       || 2500;
  const scCN   = parseFloat(process.env.SC_CINFA_NORMON) || 0.05;
  const scKT   = parseFloat(process.env.SC_KERN_TEVA)    || 0.10;

  const catalogoPorCN = new Map(productos.map(p => [p.codigo_nacional, p]));
  const compra = new Map();
  for (const v of ventas) {
    const prod = catalogoPorCN.get(v.codigo_nacional);
    if (!prod || !prod.pvl || !prod.laboratorio) continue;
    const lab   = labNombre(prod.laboratorio);
    const clave = `${lab}_${v.anio}_${v.mes}`;
    const importePVL = (prod.pvl * (1 - (prod.dto || 0))) * v.unidades;
    compra.set(clave, (compra.get(clave) || 0) + importePVL);
  }
  const sc = new Map();
  for (const [clave, importe] of compra) {
    const lab = clave.split('_')[0];
    let scVal = 0;
    if (['CINFA', 'NORMON'].includes(lab) && importe >= umbral) scVal = scCN;
    if (['KERN',  'TEVA' ].includes(lab) && importe >= umbral) scVal = scKT;
    if (scVal > 0) sc.set(clave, scVal);
  }
  return sc;
}

// Backfill del histórico completo (23/09/2026, petición explícita: "ventas y compras de siempre" en la
// DB de cada farmacia para poder analizarlas después). Una sola vez por instalación (marca en disco):
// ventas de los años anteriores al rango normal (3 años) hasta 12 años atrás, y compras hasta 15 años.
// Los upserts del servidor son idempotentes, así que repetirlo no duplica nada.
const BACKFILL_FLAG = require('path').join(process.env.USERDATA_PATH || __dirname, 'backfill_historico_v1.done');
function backfillPendiente() {
  try { return !require('fs').existsSync(BACKFILL_FLAG); } catch { return false; }
}
function marcarBackfillHecho() {
  try { require('fs').writeFileSync(BACKFILL_FLAG, new Date().toISOString()); } catch (e) { log.warn('No se pudo guardar la marca de backfill:', e.message); }
}

// Flag separado para ventas_paciente (06/12/2026): los endpoints /api/sync/ventas-paciente y
// /api/sync/stock-minmax-hist se añadieron tarde — muchas farmacias ya tenían el BACKFILL_FLAG
// general creado (ventas_mes + compras OK) antes de que estos endpoints existieran, así que
// nunca entrarían al bloque `if (backfillPendiente()) → 24 meses`. Flag independiente garantiza
// que se hace el backfill una vez para ventas_paciente aunque el flag general ya exista.
const VP_BACKFILL_FLAG = require('path').join(process.env.USERDATA_PATH || __dirname, 'backfill_ventas_paciente_v1.done');
function ventasPacienteBackfillPendiente() {
  try { return !require('fs').existsSync(VP_BACKFILL_FLAG); } catch { return false; }
}
function marcarVentasPacienteBackfillHecho() {
  try { require('fs').writeFileSync(VP_BACKFILL_FLAG, new Date().toISOString()); } catch (e) { log.warn('No se pudo guardar la marca de backfill ventas_paciente:', e.message); }
}

// Flags separados para la nueva agenda de datos (22/12/2026). El flag general
// BACKFILL_FLAG ya existe en TODAS las farmacias en marcha, asi que cada nuevo
// backfill se gestiona con su propia marca para que corra una vez en el primer
// sync tras la actualizacion a v1.0.166 (sin borrar nada a mano).
function makeBackfillFlag(nombre) {
  const p = require('path').join(process.env.USERDATA_PATH || __dirname, nombre);
  return {
    pendiente() { try { return !require('fs').existsSync(p); } catch { return false; } },
    marcar()    { try { require('fs').writeFileSync(p, new Date().toISOString()); } catch (e) { log.warn(`No se pudo guardar ${nombre}:`, e.message); } },
    path: p,
  };
}
const flagRecep24m = makeBackfillFlag('backfill_recepciones_24m_v1.done');
const flagRxxi24m  = makeBackfillFlag('backfill_rxxi_24m_v1.done');
const flagFacturacionHist = makeBackfillFlag('backfill_facturacion_diaria_v1.done');
const flagVpCampos        = makeBackfillFlag('backfill_ventas_paciente_campos_v1.done');

// Reenvío único de las líneas de venta ya enviadas, para que XF rellene pvp, tipo_aportacion,
// receta_ficha y tipo_venta (28/12/2026). ventas_paciente empezó a enviarse el 05/12/2026 con
// 24 meses hacia atrás, así que desde el 01/12/2024 está todo lo que XF puede tener. Mes a mes,
// para no cargar dos años de líneas en memoria. Si algo falla no se marca y se repite entero en
// el siguiente ciclo (el upsert de XF no duplica).
const VP_CAMPOS_DESDE = { anio: 2024, mes: 11 }; // mes en base 0: diciembre
async function reenviarCamposVentasPaciente(step) {
  const ahora = new Date();
  let enviadas = 0;
  for (let i = 0; ; i++) {
    const ini = new Date(Date.UTC(VP_CAMPOS_DESDE.anio, VP_CAMPOS_DESDE.mes + i, 1));
    if (ini > ahora) break;
    const fin = new Date(Date.UTC(VP_CAMPOS_DESDE.anio, VP_CAMPOS_DESDE.mes + i + 1, 1));
    const mes = ini.toISOString().slice(0, 7);
    step('vp-campos', `Reenviando histórico de líneas de venta… (${mes})`, 'running');
    const lineas = await farmatic.fetchVentasPaciente(ini, { hasta: fin, lanzarError: true });
    if (!lineas.length) continue;
    const r = await api.enviarVentasPaciente(lineas);
    if (r.errors > 0) throw new Error(`${r.errors} líneas de ${mes} no se pudieron enviar`);
    enviadas += r.upserts;
  }
  flagVpCampos.marcar();
  log.info(`✓ Histórico de líneas de venta reenviado con los campos nuevos: ${enviadas} líneas`);
  step('vp-campos', `Histórico de líneas de venta reenviado: ${enviadas} líneas`, 'ok');
}

async function runSync(opts = {}) {
  const { onStep } = opts;
  // step() ya avisaba a la ventana local del asistente (onStep) — ahora también reporta al
  // backend (fire-and-forget, ver reportarPaso en api-client.js) para que el panel de admin
  // pueda mostrar en qué paso está un sync EN CURSO sin depender del log local del cliente.
  const step = (key, label, status) => {
    onStep?.({ key, label, status });
    api.reportarPaso(key, label, status);
  };

  const t0 = Date.now();
  log.info('═══════════════════════════════════════════');
  log.info('Iniciando sincronización');

  // Track partial results to inform the user at the end
  const resultados = { ok: [], warn: [], error: [] };
  let listasCreadas = null; // {categoria: nuevoId} si se crearon listas de categoría este ciclo
  let listasColorCreadas = null; // {verde|amarillo|gris: nuevoId} si se crearon listas de color este ciclo
  let listasPublicitariosCreadas = null; // {favoritos|verde|amarillo|gris: nuevoId} de Publicitarios este ciclo
  let listaRojaCreada = null; // {rojo: nuevoId} si se creó LIST_NEGRA (Lista Roja) este ciclo
  const ok   = (msg) => { resultados.ok.push(msg);    log.info('✓ ' + msg); };
  const warn = (msg) => { resultados.warn.push(msg);  log.warn('⚠ ' + msg); };
  const err  = (msg) => { resultados.error.push(msg); log.error('✗ ' + msg); };

  // ── PASO 1: Verificar API ────────────────────────────────────────────
  step('api', 'Verificando conexión con XestFarma…', 'running');
  try {
    const s = await api.status();
    ok(`API conectada · Farmacia: ${s.tenant?.nombre || '—'}`);
    step('api', `API OK · ${s.tenant?.nombre || '—'}`, 'ok');
  } catch (e) {
    err('API inalcanzable: ' + e.message);
    step('api', 'API inalcanzable — verifica la conexión a internet', 'error');
    err('Sync cancelado: sin conexión con XestFarma.');
    return { ...resultados, elapsed: '0s' };
  }

  api.resetAbort();
  const sendPing = async (status, elapsedS) => {
    try {
      await api.request('/api/sync/ping', {
        method: 'POST',
        body: {
          status,
          duration_s: Math.round(parseFloat(elapsedS)),
          warnings:   resultados.warn.length,
          errors:     resultados.error.length,
          warnings_detalle: resultados.warn,
          errors_detalle:   resultados.error,
          agent_version: require('../package.json').version,
        },
      });
    } catch (e) {
      log.warn('sync/ping omitido:', e.message);
    }
  };

  // ── PASO 1a: Comprobar conexión a Farmatic UNA sola vez ──────────────
  // Cada paso de abajo (ventas, catálogo, recepciones, favoritos, vendedores…) llama a
  // getPool() por su cuenta y solo atrapa el error para avisar y seguir con el siguiente
  // paso — si la conexión está mal (contraseña, cuenta bloqueada…), esto hacía que UN solo
  // ciclo de sync generara ~20 intentos de login fallidos seguidos en segundos (uno por
  // paso), y eso cada 15 minutos indefinidamente. Real: así es como se disparó un bloqueo
  // de la cuenta sa de un cliente, tumbando también su Farmatic. Con esta comprobación
  // única al principio, si falla, se corta el ciclo entero aquí — un solo intento de login
  // por sync, no veinte.
  step('db', 'Conectando con la base de datos de Farmatic…', 'running');
  try {
    await farmatic.getPool();
    step('db', 'Conexión con Farmatic OK', 'ok');
  } catch (e) {
    const diagnostico = farmatic.diagnosticarErrorConexion(e);
    err('No se pudo conectar con la base de datos de Farmatic: ' + e.message);
    if (diagnostico) {
      err(diagnostico.mensaje);
      diagnostico.sugerencias.forEach(s => err('  → ' + s));
    }
    step('db', 'Sin conexión con Farmatic — sync cancelado', 'error');
    const elapsedDb = ((Date.now() - t0) / 1000).toFixed(1);
    await sendPing('error', elapsedDb);
    return { ...resultados, elapsed: elapsedDb + 's' };
  }

  // Carga el mapeo de columnas/tablas ya resuelto para este tenant (ver
  // resolverAtributoColumna en farmatic-client.js) — una vez por sync, en memoria, así
  // lo ya resuelto (por heurística, IA o a mano desde el panel de admin) no se vuelve a
  // interpretar cada ciclo.
  farmatic.setMapeoEsquema(await api.obtenerMapeoEsquema());

  // ── PASO 1b: Barrido de esquema Farmatic ─────────────────────────────
  // Se cachea por ciclo (farmatic.resetSchemaCache() la limpia en cada runSync)
  // y se manda a NextFarma para poder ver de qué tablas/columnas dispone esta
  // instalación concreta sin depender de que la farmacia pegue logs.
  farmatic.resetSchemaCache();
  try {
    const schema = await farmatic.discoverSchema();
    // Calidad de datos (filas totales + nulos por columna) es una consulta
    // pesada — discoverDataQuality se autolimita a una vez al día y devuelve
    // null el resto de ciclos, así que esto no ralentiza cada sync.
    const calidad = await farmatic.discoverDataQuality(schema).catch(e => {
      log.warn('discoverDataQuality omitido:', e.message);
      return null;
    });
    // Distribución de códigos OpcRGPD + el código que este agente tiene configurado como
    // "consentimiento firmado" — permite ver desde Railway si están desalineados sin pedirle
    // a la farmacia que pulse el botón de verificación del asistente.
    const rgpdDistribucion = await farmatic.fetchRGPDDistribucion();
    const rgpd = rgpdDistribucion
      ? { opcion_configurada: parseInt(process.env.RGPD_OPCION, 10) || 31, distribucion: rgpdDistribucion }
      : null;
    // Listas de artículos reales (id + nombre + nº de ítems) — permite ver desde Railway
    // qué listas usa esta farmacia y con cuántos artículos, sin depender de que el wizard
    // de Listas se haya rellenado ni de preguntarle a la farmacia cómo organiza sus favoritos.
    let listasFarmaticError = null;
    const listasFarmatic = await farmatic.fetchListasWizard().catch(e => {
      log.warn('fetchListasWizard (diagnóstico) omitido:', e.message);
      listasFarmaticError = e.message;
      return null;
    });
    // Autodetección por nombre de las 7 categorías DESACTIVADA (decisión del titular,
    // 2026-07-11) — un patrón demasiado laxo confundió "PRODUCTOS ESTRELLA" con la
    // categoría STAR en una farmacia real, bloqueando en silencio la búsqueda de la
    // lista de favoritos. Ya no vale la pena el riesgo de falso positivo: ahora solo se
    // busca la lista única de favoritos (resolverListaFavoritosUnica) y las categorías
    // las calcula siempre el propio SaaS — nunca se intenta adivinar una clasificación
    // propia de la farmacia por nombre de lista.
    // Si la farmacia ya tiene ALGUNAS categorías resueltas (config manual o detección)
    // pero no todas, probablemente le interesa terminar de configurarlas — se avisa en
    // el SaaS (una vez, no en cada sync) para que abra el asistente. CONSOLIDADO es
    // opcional por diseño (ver wizard), así que no cuenta para decidir si merece avisar.
    // Si NINGUNA está resuelta, es más probable que la farmacia simplemente no use esta
    // función todavía, así que no se avisa.
    const pendientes = farmatic.categoriasSinResolver().filter(c => c !== 'CONSOLIDADO');
    if (pendientes.length > 0 && pendientes.length < 6) {
      await api.reportarCategoriasSinResolver(pendientes).catch(() => {});
    }
    // Diagnóstico (07/09/2026, Auxi Marbella): algunas instalaciones mantienen su propia lista
    // "Cofares directo" en ListaArticu, independiente del 4DB (ver fetchListaCofaresDirectoCns) —
    // se manda por si sirve para validar el % de descuento real visto por otras vías cuando el
    // match de 4DB falla. No se usa todavía en ningún cálculo, solo diagnóstico.
    const listaCofaresDirecto = await farmatic.fetchListaCofaresDirectoCns().catch(e => {
      log.warn('fetchListaCofaresDirectoCns omitido:', e.message);
      return null;
    });
    await api.enviarSchemaInfo({
      ...schema,
      ...(calidad ? { calidad } : {}),
      ...(rgpd ? { rgpd } : {}),
      ...(listasFarmatic ? { listas: listasFarmatic } : {}),
      listas_error: listasFarmaticError,
      ...(listaCofaresDirecto ? { lista_cofares_directo: listaCofaresDirecto } : {}),
    });
  } catch (e) {
    log.warn('Barrido de esquema omitido:', e.message);
  }

  // Diagnóstico genérico de tabla (07/09/2026) — peticiones "N filas de la tabla X" encoladas
  // desde el panel (farmatic_diagnostico_tabla), sin necesidad de código/versión nueva para
  // cada tabla que haga falta inspeccionar. La tabla puede estar bloqueada (nombre/columnas de
  // cliente/paciente, ver esTablaSegura en farmatic-client.js) — se reporta el motivo igual,
  // para que quede constancia de que se pidió y por qué se rechazó, no se ignora en silencio.
  try {
    const pendientesDiagnostico = await api.obtenerDiagnosticoTablaPendiente();
    for (const pet of pendientesDiagnostico) {
      try {
        const resultado = await farmatic.ejecutarDiagnosticoTablaGenerico(pet.tabla, pet.limite, pet.spec);
        await api.enviarResultadoDiagnosticoTabla(pet.id, resultado);
      } catch (e) {
        await api.enviarResultadoDiagnosticoTabla(pet.id, { error: e.message });
      }
    }
  } catch (e) {
    log.warn('Diagnóstico genérico de tabla omitido:', e.message);
  }

  // ── Fase A: favoritos reales + creación de listas ────────────────────
  // Lo primero que se intenta (antes de leer/subir nada de ventas): detectar el favorito
  // real de cada GH (7 listas si están configuradas, o la lista única de favoritos por
  // IA si no) y, si hay escritura activada, asegurar las 7 listas de categoría en
  // Farmatic y sembrar cada una con ese favorito real — nunca con "más vendido" aquí,
  // eso es la fase B, al final del sync, una vez subidas las ventas de este ciclo.
  let favActuales = new Map();
  try {
    favActuales = await farmatic.fetchFavoritosActuales();
    if (favActuales.size > 0) {
      const cambios = [];
      for (const [ch, cn] of favActuales) cambios.push({ ch, cn_favorito: cn });
      const r = await api.request('/api/sync/favoritos-historico', { method: 'POST', body: { cambios } });
      ok(`Favoritos histórico: ${r.upserts} registros actualizados`);
    }
  } catch (e) {
    warn('Favoritos histórico omitido: ' + e.message);
  }

  // Fase A reporta con ok()/warn() (no log.info/log.warn) para que el resultado — éxito,
  // motivo de omisión, o fallos parciales — llegue a last_sync_warnings_detalle y sea
  // visible desde el panel de admin sin depender del log local del agente (antes de esto,
  // un fallo aquí era invisible fuera de la máquina del cliente — ver caso Jose-2).
  // 09/10/2026: ya no se "detecta" el favorito leyendo Farmatic (circular si las listas se
  // crean vacías, ver reconciliarFavoritosCategoria) — se reconcilia directamente el
  // favorito_cn que manda el servidor (grupos_homogeneos), petición explícita del titular.
  try {
    const cfgTenant = await api.obtenerConfigSync();
    if (cfgTenant.farmatic_write_enabled && cfgTenant.farmatic_autocrear_listas) {
      const categorias = await api.obtenerCategoriasActuales();
      const resultado = await farmatic.reconciliarFavoritosCategoria(categorias);
      if (resultado?.omitida) {
        warn('Auto-creación de listas (fase A) omitida: ' + resultado.motivo);
      } else {
        if (resultado.creadas.length) {
          listasCreadas = Object.fromEntries(resultado.creadas.map(c => [c.categoria, c.lista_id]));
          // El backend espera { listas, favoritos_creados } — antes se mandaba el objeto
          // tal cual y el backend siempre respondía 400 "listas[] requerido": la alerta al
          // titular nunca se llegó a crear. Detectado en la primera prueba real contra Docker.
          await api.reportarListasCreadas({ listas: resultado.creadas, favoritos_creados: resultado.sembrados });
          ok(`Listas de favoritos creadas en Farmatic: ${resultado.creadas.length}`);
          // El barrido de esquema (PASO 1b, más arriba) ya mandó `listas` ANTES de que estas
          // se crearan — sin este reenvío, el panel de admin no las vería hasta el siguiente
          // ciclo completo. Se manda solo `listas` (el backend lo conserva con COALESCE, sin
          // tocar tablas/calidad/rgpd de este mismo ciclo — ver /api/sync/schema-info).
          await farmatic.fetchListasWizard()
            .then(listasActualizadas => api.enviarSchemaInfo({ listas: listasActualizadas }))
            .catch(e => warn('No se pudo actualizar la estructura tras crear listas: ' + e.message));
        }
        if (resultado.fallos_creacion?.length) {
          warn(`No se pudieron crear ${resultado.fallos_creacion.length} listas de categoría: ${resultado.fallos_creacion.join('; ')}`);
        }
        if (resultado.sembrados > 0) {
          ok(`Favoritos de categoría reconciliados en Farmatic: ${resultado.sembrados}${resultado.movidos ? ` (${resultado.movidos} movidos de lista)` : ''}`);
        } else {
          warn('0 favoritos con categoría para reconciliar en Farmatic (grupos_homogeneos.favorito_cn vacío para todos los ch con categoría)');
        }
        if (resultado.fallos_siembra?.length) {
          warn(`Fallos al reconciliar ${resultado.fallos_siembra.length} favoritos de categoría: ${resultado.fallos_siembra.slice(0, 5).join('; ')}${resultado.fallos_siembra.length > 5 ? '…' : ''}`);
        }
      }
    }
  } catch (e) {
    warn('Auto-creación de listas (fase A) omitida: ' + e.message);
  }

  // Colas pendientes (favoritos, lista negra, stock) ANTES de los colores — así cuando el
  // sync de colores corra, la BD ya refleja los cambios de lista_negra del mismo ciclo:
  // sin esto, quitar un CN de lista roja dejaba 1 ciclo de lag antes de recuperar su color.
  await procesarColasPendientes(api, log, warn);

  // Listas de color de margen (VERDE/AMARILLO/GRIS, ver asignarColoresPorMU en nextfarma-api)
  // — TODOS los CN de cada GH con su propio color, no solo el favorito (02/10/2026, petición
  // explícita: "mejor no, no solo favs, todo los de ese color"; ver reconciliarCnsPorColor,
  // compartida con Publicitarios más abajo).
  try {
    const cfgTenant = await api.obtenerConfigSync();
    farmatic.setPintarColoresListas(cfgTenant.farmatic_pintar_colores_listas);
    if (cfgTenant.farmatic_write_enabled && cfgTenant.farmatic_autocrear_listas) {
      const colores = await api.obtenerColoresActuales();
      const resultadoColor = await farmatic.reconciliarFavoritosColor(colores);
      if (resultadoColor?.omitida) {
        warn('Auto-creación de listas de color omitida: ' + resultadoColor.motivo);
      } else {
        if (resultadoColor.creadas.length) {
          listasColorCreadas = Object.fromEntries(resultadoColor.creadas.map(c => [c.categoria, c.lista_id]));
          await api.reportarListasCreadas({ listas: resultadoColor.creadas, favoritos_creados: resultadoColor.coloreados });
          ok(`Listas de color creadas en Farmatic: ${resultadoColor.creadas.length}`);
          await farmatic.fetchListasWizard()
            .then(listasActualizadas => api.enviarSchemaInfo({ listas: listasActualizadas }))
            .catch(e => warn('No se pudo actualizar la estructura tras crear listas de color: ' + e.message));
        }
        if (resultadoColor.fallos_creacion?.length) {
          warn(`No se pudieron crear ${resultadoColor.fallos_creacion.length} listas de color: ${resultadoColor.fallos_creacion.join('; ')}`);
        }
        if (resultadoColor.coloreados > 0) {
          ok(`CN coloreados en Farmatic: ${resultadoColor.coloreados}`);
        }
        if (resultadoColor.movidos > 0) {
          ok(`CN movidos de lista de color (cambió su color desde el último ciclo): ${resultadoColor.movidos}`);
        }
        if (resultadoColor.fallos_siembra?.length) {
          warn(`Fallos al colorear ${resultadoColor.fallos_siembra.length} CN: ${resultadoColor.fallos_siembra.slice(0, 5).join('; ')}${resultadoColor.fallos_siembra.length > 5 ? '…' : ''}`);
        }
      }
    }
  } catch (e) {
    warn('Auto-creación de listas de color omitida: ' + e.message);
  }

  // Publicitarios (30/08/2026; unificado con Receta el 02/10/2026, "se meten publicitarios y
  // receta juntos") — VERDE/AMARILLO/GRIS son ahora las MISMAS 3 listas que ya usa Receta,
  // con TODOS los CN de cada grupo (no solo el favorito — misma decisión que Receta, "mejor
  // no, no solo favs, todo los de ese color"; ver reconciliarCnsPorColor). Ya no hay lista
  // FAVORITOS aparte (estar en una de las 3 de color ya implica ser favorito). Candado propio
  // (farmatic_autocrear_listas_publicitarios) por si se quiere pilotar Publicitarios sin tocar
  // Receta en una farmacia dada. ROJO no se toca aquí — es la Lista Roja manual (LIST_NEGRA),
  // gestionada por su propio pipeline más abajo.
  try {
    const cfgTenant = await api.obtenerConfigSync();
    if (cfgTenant.farmatic_write_enabled && cfgTenant.farmatic_autocrear_listas_publicitarios) {
      const gruposColor = await api.obtenerColoresPublicitariosActuales();
      const resultadoColorPub = await farmatic.reconciliarColoresPublicitarios(gruposColor);
      if (resultadoColorPub?.omitida) {
        warn('Auto-creación de listas de color de Publicitarios omitida: ' + resultadoColorPub.motivo);
      } else {
        if (resultadoColorPub.creadas?.length) {
          listasPublicitariosCreadas = { ...(listasPublicitariosCreadas || {}), ...Object.fromEntries(resultadoColorPub.creadas.map(c => [c.categoria, c.lista_id])) };
          await api.reportarListasCreadas({ listas: resultadoColorPub.creadas, favoritos_creados: 0 });
          ok(`Listas de color de Publicitarios creadas en Farmatic: ${resultadoColorPub.creadas.length}`);
          await farmatic.fetchListasWizard()
            .then(listasActualizadas => api.enviarSchemaInfo({ listas: listasActualizadas }))
            .catch(e => warn('No se pudo actualizar la estructura tras crear listas de color de Publicitarios: ' + e.message));
        }
        if (resultadoColorPub.fallos_creacion?.length) {
          warn(`No se pudieron crear ${resultadoColorPub.fallos_creacion.length} listas de color de Publicitarios: ${resultadoColorPub.fallos_creacion.join('; ')}`);
        }
        if (resultadoColorPub.coloreados > 0) {
          ok(`CN de Publicitarios coloreados en Farmatic: ${resultadoColorPub.coloreados}`);
        }
        if (resultadoColorPub.movidos > 0) {
          ok(`CN de Publicitarios movidos de lista de color: ${resultadoColorPub.movidos}`);
        }
        if (resultadoColorPub.fallos_siembra?.length) {
          warn(`Fallos al colorear ${resultadoColorPub.fallos_siembra.length} CN de Publicitarios: ${resultadoColorPub.fallos_siembra.slice(0, 5).join('; ')}`);
        }
      }
    }
  } catch (e) {
    warn('Auto-creación de listas de Publicitarios omitida: ' + e.message);
  }
  // Grupos Genéricos de Publicitarios en Farmatic (12/11/2026) — escribe una banda de precio
  // como GrupoGenerico en el rango 900001+ para que la pantalla de alternativas del POS muestre
  // los productos comparables por precio con su verde entre ellos. Idempotente, una vez al día
  // (reconciliación completa y segura: nunca toca IdGrupoGen < 900000).
  try {
    const cfgTenant2 = await api.obtenerConfigSync();
    if (cfgTenant2.farmatic_write_enabled && cfgTenant2.farmatic_autocrear_listas_publicitarios) {
      const bandas = await api.obtenerBandasParaGruposFarmatic();
      if (bandas.length) {
        const resGrupos = await farmatic.sincronizarGruposFarmatic(bandas, ok, warn);
        const { creados, actualizados, borrados, cnAniadidos, cnQuitados, advertencias } = resGrupos;
        if (creados || actualizados || borrados || cnAniadidos || cnQuitados) {
          ok(`Grupos Farmatic Publicitarios: ${creados} creados, ${actualizados} actualizados, ${borrados} borrados, ${cnAniadidos} CN añadidos, ${cnQuitados} CN quitados`);
        }
        for (const adv of advertencias || []) warn(adv);
      }
    }
  } catch (e) {
    warn('Sincronización de grupos de Publicitarios en Farmatic omitida: ' + e.message);
  }

  // Homologación de nombres (31/08/2026) — candado PROPIO (farmatic_homologar_nombres_listas),
  // acción explícita por farmacia, nunca automática: renombra "NextFarma - X" → "NF - X" en
  // instalaciones que ya venían usando el auto-creador desde antes del acortado de prefijos
  // (caso real: jose-2). Solo toca listas YA configuradas — nunca crea ni borra nada, así que
  // es seguro dejarlo corriendo en cada ciclo (si ya está homologada, no hace ningún UPDATE).
  try {
    const cfgTenant = await api.obtenerConfigSync();
    if (cfgTenant.farmatic_write_enabled && cfgTenant.farmatic_homologar_nombres_listas) {
      const [resultadoCat, resultadoCol] = await Promise.all([
        farmatic.homologarNombresListasCategoria(),
        farmatic.homologarNombresListasColor(),
      ]);
      const totalRenombradas = (resultadoCat?.renombradas || 0) + (resultadoCol?.renombradas || 0);
      if (totalRenombradas > 0) {
        ok(`Listas renombradas al formato homologado: ${totalRenombradas}`);
        await farmatic.fetchListasWizard()
          .then(listasActualizadas => api.enviarSchemaInfo({ listas: listasActualizadas }))
          .catch(e => warn('No se pudo actualizar la estructura tras homologar nombres: ' + e.message));
      }
      const fallosHomologar = [...(resultadoCat?.fallos || []), ...(resultadoCol?.fallos || [])];
      if (fallosHomologar.length) {
        warn(`No se pudieron renombrar ${fallosHomologar.length} listas: ${fallosHomologar.slice(0, 5).join('; ')}`);
      }
    }
  } catch (e) {
    warn('Homologación de nombres de listas omitida: ' + e.message);
  }

  // Limpieza de listas muertas de Publicitarios (candado propio, ver limpiarListasPublicitariosLegadas).
  try {
    const cfgTenant = await api.obtenerConfigSync();
    if (cfgTenant.farmatic_write_enabled && cfgTenant.farmatic_borrar_listas_legado) {
      const resultadoLimpieza = await farmatic.limpiarListasPublicitariosLegadas();
      if (resultadoLimpieza?.omitida) {
        warn('Limpieza de listas legadas de Publicitarios omitida: ' + resultadoLimpieza.motivo);
      } else if (resultadoLimpieza.borradas?.length) {
        ok('Listas legadas de Publicitarios borradas: ' + resultadoLimpieza.borradas.map(b => b.nombre).join(', '));
      }
      if (resultadoLimpieza?.fallos?.length) {
        warn('No se pudieron borrar algunas listas legadas: ' + resultadoLimpieza.fallos.join('; '));
      }
      const resultadoDup = await farmatic.limpiarListasXFDuplicadas()
      if (resultadoDup?.omitida) {
        warn('Limpieza de listas XF duplicadas omitida: ' + resultadoDup.motivo)
      } else if (resultadoDup.borradas?.length) {
        ok('Listas XF duplicadas borradas (vacías): ' + resultadoDup.borradas.map(b => `${b.nombre} (${b.id})`).join(', '))
      }
      if (resultadoDup?.conservadas_con_contenido?.length) {
        warn('Listas XF duplicadas CON contenido, revisar a mano: ' + resultadoDup.conservadas_con_contenido.join('; '))
      }
    }
  } catch (e) {
    warn('Limpieza de listas legadas de Publicitarios omitida: ' + e.message);
  }

  const anioActual   = new Date().getFullYear();
  const anioAnterior = anioActual - 1;
  // Un tercer año hacia atrás — antes solo se leían año actual + anterior (13-24 meses según
  // el mes del año), insuficiente para análisis de tendencia histórica (p.ej. si un cambio de
  // favorito "funcionó" comparando volumen antes/después) que necesita al menos 24 meses
  // completos siempre, no solo en según qué mes se mire. Barato: mismo patrón por año, y con
  // farmatic_ventas_solo_reciente activo este año ya no vuelve a pedirse completo tras el
  // primer backfill (cae fuera de ventanaMesesRecientes igual que cualquier mes cerrado).
  const anioPrevio2  = anioActual - 2;
  let todasVentas    = [];
  let sinFiltroFacturada = false;
  const origWarn = log.warn.bind(log);
  const warnProxy = (msg, ...args) => {
    if (typeof msg === 'string' && msg.includes('no se detectó columna Facturada')) sinFiltroFacturada = true;
    origWarn(msg, ...args);
  };

  // ── PASO 2: Leer ventas de Farmatic ─────────────────────────────────
  // farmatic_ventas_solo_reciente (activado a mano por tenant, ver ensureTenantsWriteFlag en
  // nextfarma-api): por defecto se releen los 2 años completos cada ciclo, aunque la inmensa
  // mayoría de esos meses ya están cerrados y no cambian de un sync al siguiente — pensado
  // para activarse solo cuando ya exista un histórico completo en ventas_mes (un primer sync
  // sin este flag, o activarlo más tarde). Con el flag activo, solo se releen los últimos 2
  // meses (ventanaMesesRecientes) — cubre el mes en curso y dEja margen para ventas del mes
  // anterior que Farmatic registre con retraso.
  step('ventas', 'Leyendo ventas de Farmatic…', 'running');
  log.warn = warnProxy;
  try {
    const cfgVentas = await api.obtenerConfigSync();
    const ventana = cfgVentas.farmatic_ventas_solo_reciente ? farmatic.ventanaMesesRecientes(2) : null;
    const vActual   = await farmatic.fetchVentasMensuales(anioActual,   { mesesRecientes: ventana?.filter(m => m.ejercicio === anioActual) });
    const vAnterior = await farmatic.fetchVentasMensuales(anioAnterior, { mesesRecientes: ventana?.filter(m => m.ejercicio === anioAnterior) });
    const vPrevio2  = await farmatic.fetchVentasMensuales(anioPrevio2,  { mesesRecientes: ventana?.filter(m => m.ejercicio === anioPrevio2) });
    todasVentas = [...vActual, ...vAnterior, ...vPrevio2];
    const etiquetaVentana = ventana ? ' (solo meses recientes)' : '';
    ok(`Ventas: ${vActual.length} (${anioActual}) + ${vAnterior.length} (${anioAnterior}) + ${vPrevio2.length} (${anioPrevio2})${etiquetaVentana}`);
    if (sinFiltroFacturada) warn('Columna Facturada no detectada en Farmatic — ventas incluyen borradores/anulados');
    step('ventas', `Ventas: ${vActual.length} este año · ${vAnterior.length} año anterior · ${vPrevio2.length} hace 2 años${etiquetaVentana}`, 'ok');
  } catch (e) {
    warn('Ventas no disponibles: ' + e.message + ' — Los análisis de ventas no se actualizarán.');
    step('ventas', 'Ventas no disponibles — análisis de ventas omitido. Verifica la tabla Venta/LineaVenta en Farmatic.', 'warn');
  } finally {
    log.warn = origWarn;
  }

  // ── PASO 3: Leer catálogo de Farmatic ───────────────────────────────
  let productos = [];
  step('catalogo', 'Leyendo catálogo de productos…', 'running');
  try {
    productos = await farmatic.fetchProductos();
    ok(`${productos.length} productos leídos`);
    const sinPvl = productos.filter(p => !p.pvl).length;
    const sinDto = productos.filter(p => !p.dto).length;
    if (sinPvl > 0) warn(`${sinPvl} productos sin PVL — precio de compra se estimará por ratio`);
    if (sinDto > 0 && sinDto < productos.length * 0.5)
      warn(`${sinDto} productos sin descuento Cofares — SC no calculable para esos CNs`);
    step('catalogo', `Catálogo: ${productos.length} productos leídos`, 'ok');
  } catch (e) {
    warn('Catálogo de productos no disponible: ' + e.message + ' — El resto del sync continúa.');
    step('catalogo', 'Catálogo no disponible — verifica la tabla Articu en Farmatic', 'warn');
  }

  // ── PASO 4: Leer recepciones (precios reales de albarán) ────────────
  let recepciones = [];
  step('recepciones', 'Leyendo recepciones de albarán…', 'running');
  try {
    // Carga inicial de 24 meses si falta cualquiera de los dos flags (22/12/2026):
    // backfillPendiente() es el historico original; flagRecep24m es el nuevo para que la
    // ampliacion de 12m→24m corra una vez en el primer sync tras actualizar, sin borrar
    // nada a mano, aunque el flag general ya existiera.
    const necesitaBackfillRecep = backfillPendiente() || flagRecep24m.pendiente();
    const mesesRecep = necesitaBackfillRecep ? 24 : 12;
    recepciones = await farmatic.fetchRecepcionesRecientes(mesesRecep);
    log.info(`✓ ${recepciones.length} recepciones leídas (${mesesRecep} meses)`);
    // Marcamos solo el flag especifico; el general lo hace su propio bloque.
    if (recepciones.length > 0 && flagRecep24m.pendiente()) flagRecep24m.marcar();
    step('recepciones', `Recepciones: ${recepciones.length} albaranes leídos`, 'ok');
  } catch (e) {
    log.warn('Recepciones no disponibles:', e.message);
    step('recepciones', 'Recepciones no disponibles — precios de albarán omitidos', 'warn');
  }

  // Albaranes del mayorista principal (22/12/2026): ventanas de reposicion.
  try {
    const albaranes = await farmatic.fetchAlbaranesMayorista(90);
    if (albaranes.length > 0) {
      await api.request('/api/sync/albaranes-mayorista', {
        method: 'POST',
        body: { albaranes },
      });
      log.info(`✓ Albaranes mayorista: ${albaranes.length} subidos (ultimos 90 dias)`);
    }
  } catch (e) {
    log.warn('syncAlbaranesMayorista omitido:', e.message);
  }

  // Receta XXI (22/12/2026): solo farmacias andaluzas. Si no existe la vista
  // vFilesRXXI_InfoDet el fetch devuelve [] y aqui no se hace nada. NUSS siempre
  // va hasheado con la sal fija de la farmacia (xf_sync.getSalNuss).
  // Carga inicial de 24 meses con su propio flag — asi corre una vez tras actualizar.
  try {
    const { getSalNuss } = require('./xf_sync');
    const sal = getSalNuss();
    const necesitaBackfillRxxi = backfillPendiente() || flagRxxi24m.pendiente();
    const diasRxxi = necesitaBackfillRxxi ? 730 : 45;
    const rxxiLineas = await farmatic.fetchRxxiLineas(sal, diasRxxi);
    if (rxxiLineas.length > 0) {
      // Por lotes: XF guarda linea a linea y 24 meses en una sola peticion pasarian del
      // timeout. Si un lote falla se sale por el catch y el flag queda pendiente, asi que
      // la carga inicial se repite en el siguiente sync (es un upsert, no duplica).
      const LOTE_RXXI = 1000;
      for (let i = 0; i < rxxiLineas.length; i += LOTE_RXXI) {
        await api.request('/api/sync/rxxi-lineas', {
          method: 'POST',
          body: { lineas: rxxiLineas.slice(i, i + LOTE_RXXI) },
        });
      }
      log.info(`✓ Receta XXI: ${rxxiLineas.length} lineas subidas (${diasRxxi} dias)`);
      if (flagRxxi24m.pendiente()) flagRxxi24m.marcar();
    }
  } catch (e) {
    log.warn('syncRxxi omitido:', e.message);
  }

  // Detalle línea a línea (Módulo Compras, Fase 3) — para que el backend pueda cerrar solo
  // la fase "Recibido" de un pedido cuando detecta que ya llegó. Ventana corta (45 días):
  // solo hace falta para pedidos recientes, no doce meses como arriba.
  let recepcionesDetalle = [];
  try {
    // Backfill inicial: 24 meses (730 días) la primera vez; 45 días en syncs normales.
    const diasDetalle = backfillPendiente() ? 730 : 45;
    recepcionesDetalle = await farmatic.fetchRecepcionesDetalle(diasDetalle);
    log.info(`✓ ${recepcionesDetalle.length} líneas de recepción leídas (últimos ${diasDetalle} días)`);
  } catch (e) {
    log.warn('Recepciones (detalle) no disponibles:', e.message);
  }

  // Predictor de descuentos (Publicitarios, pedido directo a laboratorio) Fase 1, 02/09/2026 —
  // ventana más larga (90 días) e independiente del detalle de arriba: esto alimenta el
  // cálculo de dto_real por línea, no la reconciliación de pedidos.
  let recepcionesDescuentoReal = []
  let historico4dbReceta = []
  try {
    // 06/09/2026: fetchRecepcionesDescuentoReal devuelve { lineas, diagnostico } — antes solo
    // devolvía el array y cualquier guardarraíl interno que fallara (tablas/columnas no
    // resueltas, join de IVA no resoluble) quedaba invisible en el log local del cliente,
    // nunca llegaba a last_sync_warnings_detalle. Encontrado auditando por qué esta tabla no
    // tenía ni una fila en producción semanas después de desplegar el predictor.
    // historico4db (12/10/2026): condición de Cofares vigente en cada fecha pasada, para
    // contrastar las recepciones de Receta por canal COOPERATIVA — ver fetch4DBHistoricoPorCns.
    const r = await farmatic.fetchRecepcionesDescuentoReal(backfillPendiente() ? 730 : 365);
    recepcionesDescuentoReal = r.lineas;
    historico4dbReceta = r.historico4db || [];
    log.info(`✓ ${recepcionesDescuentoReal.length} líneas para predictor de descuentos (últimos 90 días), ${historico4dbReceta.length} filas de _4DB_CAT_Historico`);
    if (r.diagnostico) warn(r.diagnostico);
  } catch (e) {
    warn('Recepciones (descuento real) no disponibles: ' + e.message);
  }

  // Compras agregadas por mes (sección 5 del documento de instrucciones) — alimenta la
  // reconstrucción histórica de favorito en el backend ("la recepción confirma", punto 29b).
  // Ventana larga (24 meses) a propósito, a diferencia de los 12/45 días de arriba.
  let comprasMensuales = [];
  let comprasEnvioFallo = false;
  try {
    comprasMensuales = await farmatic.fetchComprasMensuales(backfillPendiente() ? 180 : 60);
    log.info(`✓ ${comprasMensuales.length} líneas de compras mensuales leídas (${backfillPendiente() ? '15 años, backfill' : '60 meses'})`);
    step('compras-mensuales', `Compras mensuales: ${comprasMensuales.length} líneas leídas`, 'ok');
  } catch (e) {
    log.warn('Compras mensuales no disponibles:', e.message);
    step('compras-mensuales', 'Compras mensuales no disponibles', 'warn');
    comprasEnvioFallo = true;
  }

  // ventas_paciente — una fila por línea de venta con CIP. Se lee con una ventana determinada
  // por backfill/último sync. Fire-and-forget en el envío.
  let ventasPaciente = [];
  try {
    // Determinar el "desde": si hay backfill pendiente → 24 meses; si no, leer la fecha
    // del último sync (last_sync_at de la config) menos 1 día, o 30 días por defecto.
    let desdeVP;
    if (backfillPendiente() || ventasPacienteBackfillPendiente()) {
      const d = new Date();
      d.setMonth(d.getMonth() - 24);
      desdeVP = d.toISOString();
    } else {
      try {
        const cfg = await api.obtenerConfigSync();
        if (cfg.last_sync_at) {
          const d = new Date(cfg.last_sync_at);
          d.setDate(d.getDate() - 1);
          desdeVP = d.toISOString();
        }
      } catch { /* usa el fallback de 30 días */ }
      if (!desdeVP) {
        const d = new Date();
        d.setDate(d.getDate() - 30);
        desdeVP = d.toISOString();
      }
    }
    ventasPaciente = await farmatic.fetchVentasPaciente(desdeVP);
    log.info(`✓ Ventas paciente: ${ventasPaciente.length} líneas desde ${desdeVP.slice(0, 10)}`);
  } catch (e) {
    log.warn('Ventas paciente no disponibles:', e.message);
  }

  // Priority 1: 4DB (Cofares Conecta 4D) — most accurate, normalized to decimal in farmatic-client
  let map4DB = new Map();
  try {
    // modeloReceta (07/09/2026, Rincon Abaurre): nombre del modelo de _4DB_CAT_Models que
    // representa el descuento real de receta, configurable por tenant (farmatic_4db_modelo_
    // receta en nextfarma-api) en vez de fijo en el código — ver comentario en
    // fetch4DBDescuentos. 'COFARES DIRECTO' si el tenant no tiene nada configurado todavía.
    const cfgModelo = await api.obtenerConfigSync();
    const modeloReceta = cfgModelo.farmatic_4db_modelo_receta || 'COFARES DIRECTO';
    const { registros: datos4DB, modelos } = await farmatic.fetch4DBDescuentos(modeloReceta);
    if (datos4DB.length > 0) {
      map4DB = new Map(datos4DB.map(d => [d.codigo_nacional, d]));
      let n4db = 0;
      for (const prod of productos) {
        const d = map4DB.get(prod.codigo_nacional);
        if (d) {
          if (d.dto_pct > 0) { prod.dto = d.dto_pct; prod.dto_origen = '4db'; }
          // 06/12/2026: _4DB_CAT_CatalogoArt.pvl a veces trae valores absurdos (precios
          // hospitalarios de caja grande, referencias dentales, etc.) muy superiores al PVP
          // retail — p.ej. CN 22793 Fisiologico Baxter 100ml con pvl=339.99 vs pvp=1.33
          // (ratio 255x). Un pvl > pvp es físicamente imposible y dispara mu=-350€ y pérdidas
          // enormes falsas en las tablas. Si 4DB da pvl > pvp, se descarta y se mantiene el
          // pvl calculado por fórmula (pvp×0.6406) que es correcto para producto retail.
          if (d.pvl_4db != null && prod.pvp != null && d.pvl_4db > prod.pvp) {
            log.warn(`pvl_4db descartado por absurdo CN=${prod.codigo_nacional} pvl=${d.pvl_4db} pvp=${prod.pvp}`);
          } else {
            prod.pvl           = d.pvl_4db || prod.pvl;
          }
          prod.cofares_directo = d.cofares_directo;
          // Puente de precios Publicitarios/Compras (plan Fase 3.3): dato NATIVO de Cofares,
          // aislado a propósito de dto/pc de arriba (esos mezclan fallbacks de Excel/albarán
          // — sirven para "el mejor dato que tenemos", no para "lo que dice Cofares
          // literalmente", que es lo que necesita comparar el puente contra el canal directo).
          if (d.dto_pct > 0) prod.dto_cofares = d.dto_pct;
          if (d.cofares_directo && prod.pvl != null) {
            prod.pc_cofares = +(prod.pvl * (1 - (d.dto_pct || 0))).toFixed(4);
          }
          // pvf del propio modelo Directo, campo NUEVO y aparte de pc_cofares de arriba (29/09/2026,
          // guía de extracción validada en El Carmen: "el campo pvf de Models ya es el neto previsto,
          // no hay que calcular nada") — evita el error real documentado (Memantina Kern 20mg 56:
          // previsto 27,82€ vía pvl×dto, cobrado 31,36€; en genéricos caros de Selección Genéricos la
          // base es PVF, no PVL). pc_cofares (arriba) sigue siendo el puente de Publicitarios, sin
          // tocar — este es el dato nuevo para que Receta decida si lo usa.
          if (d.pvf_directo != null) prod.pvf_directo_4db = d.pvf_directo;
          if (d.margen_especial_4db) prod.margen_especial_4db = true;
          // NEXO (07/09/2026, ver comentario en fetch4DBDescuentos) — canal de compra
          // independiente de COFARES DIRECTO, con su propia fórmula de precio (PVF real del
          // propio modelo, no PVL). Se manda el dto y el pvf crudos; el servidor decide el
          // candidato de coste con esos datos, igual que ya hace con pcDirecto/ccPct.
          if (d.dto_nexo != null && d.dto_nexo > 0) {
            prod.dto_nexo = d.dto_nexo;
            prod.pvf_nexo = d.pvf_nexo || null;
          }
          if (d.dto_pct > 0) n4db++;
        }
      }
      log.info(`✓ 4DB: ${datos4DB.length} CNs, ${n4db} con dto (modelo '${modeloReceta}')`);
      // Diagnóstico (07/09/2026, Auxi Marbella/Rincon Abaurre): compara contra el modelo YA
      // CONFIGURADO (modeloReceta, no un literal fijo) — así, en cuanto se confirme y se fije
      // el nombre correcto por tenant (farmatic_4db_modelo_receta), este aviso deja de saltar
      // solo. Solo se manda warn() (aparece en el panel, no solo en el log local) cuando pinta
      // mal: el modelo configurado no está entre los disponibles, o tiene muchas menos filas
      // que el más grande — instalaciones donde ya coincide (caso normal, ej. jose) no generan
      // ruido en cada sync.
      const modeloConfigurado = modelos.find(m => m.nombre === modeloReceta)
      const modeloMasGrande = modelos[0]
      const pareceDesajustado = modeloMasGrande && (
        !modeloConfigurado || modeloConfigurado.filas < modeloMasGrande.filas * 0.1
      )
      if (pareceDesajustado) {
        warn(`4DB: '${modeloReceta}' no parece ser el modelo de descuento real de esta instalación (modelos disponibles: ${modelos.map(m => `${m.nombre} (${m.filas})`).join(', ')}) — revisar antes de confiar en el dto de 4DB.`)
      }
    }
  } catch (e) {
    log.warn('4DB omitido:', e.message);
  }

  // _4DB_ACD_Acuerdo (07/09/2026): RELLENO, no reemplazo — solo entra en un CN que sigue sin
  // ningún dto tras el merge de arriba (jose/jose2 no se tocan: sus CN con dto ya puesto por
  // COFARES DIRECTO nunca pasan por aquí). Validado 3/3 contra dto ya confiado antes de escribir
  // esto (ver comentario en fetchAcuerdosDescuento). Mismo cofares_directo=true que el canal
  // COFARES_SG normal — no es un canal nuevo en calcMU, solo otra forma de rellenar el mismo dto.
  try {
    const { registros: acuerdos } = await farmatic.fetchAcuerdosDescuento();
    if (acuerdos.length > 0) {
      const mapAcuerdos = new Map(acuerdos.map(a => [a.codigo_nacional, a]));
      let nAcuerdos = 0;
      for (const prod of productos) {
        if (prod.dto > 0) continue; // ya cubierto (4DB, Farmatic, manual) — no se toca
        const a = mapAcuerdos.get(prod.codigo_nacional);
        if (a) {
          prod.dto = a.dto_pct;
          prod.dto_origen = '4db_acuerdo';
          prod.cofares_directo = true;
          nAcuerdos++;
        }
      }
      if (nAcuerdos > 0) log.info(`✓ 4DB acuerdos: ${nAcuerdos} CN rellenados (sin dto por otra vía)`);
    }
  } catch (e) {
    log.warn('4DB acuerdos omitido:', e.message);
  }

  // Publicitarios (OTC/parafarmacia) — plan Fase 3.2: universo disjunto de Genéricos, resuelto
  // aparte por fetchPublicitariosGP(). No bloquea el resto del sync si falla (misma política
  // que 4DB/recepciones arriba). El diagnóstico se manda SIEMPRE con warn()/ok() (no solo
  // log.info/log.warn) — caso real: farmacia jose llevaba en v1.0.73 sin ni un solo GP y
  // era invisible desde el panel sin pedirle el log local (mismo motivo que Fase A arriba).
  try {
    const { gps: gpsPublicitarios, diagnostico } = await farmatic.fetchPublicitariosGP();
    if (!diagnostico.disponible) {
      warn(`Publicitarios (OTC): ${diagnostico.motivo} — el módulo Consejo no está disponible en esta instalación de Farmatic, no se puede detectar competencia real entre productos.`);
    } else {
      // Antes esto era un crash silencioso (log.warn local, "Cannot read properties of
      // undefined (reading 'gp')") que tiraba TODA la clasificación de la farmacia sin dejar
      // rastro fuera de la máquina del cliente — ver v1.0.75. Ahora se salta solo el/los CN
      // problemáticos (farmatic-client.js ya lo hace) y esto manda un ejemplo real para poder
      // encontrar la causa exacta sin pedirle el log local al cliente.
      if (diagnostico.cnsSinElegido > 0) {
        warn(`Publicitarios (OTC): ${diagnostico.cnsSinElegido} CN no se pudieron clasificar (dato inconsistente) — ejemplo: ${JSON.stringify(diagnostico.ejemplosSinElegido[0])}`);
      }
      if (gpsPublicitarios.length === 0) {
        const dist = diagnostico.distribucion.map(d => `${d.dispensacion ?? '(null)'}/${d.tipo ?? '(null)'}=${d.n}`).join(', ') || '(ESPEPARA vacía)';
        warn(`Publicitarios (OTC): 0 productos clasificados — el filtro DISPENSACION='_'/TIPO='E' no encontró nada. Distribución real en ESPEPARA: ${dist}`);
      } else {
        const mapGP = new Map(gpsPublicitarios.map(g => [g.cn, g]));
        let nGP = 0;
        for (const prod of productos) {
          const g = mapGP.get(prod.codigo_nacional);
          if (g) {
            prod.codigo_gp = g.codigo_gp;
            prod.gp_nombre = g.gp_nombre;
            prod.es_unico  = g.es_unico;
            nGP++;
          }
        }
        ok(`Publicitarios (GP): ${gpsPublicitarios.length} CN clasificados, ${nGP} casados con el catálogo leído, ${diagnostico.gpsConCompetenciaReal} GP con competencia real (no único)`);
        if (diagnostico.gpsConCompetenciaReal === 0) {
          warn('Publicitarios (OTC): hay CN clasificados pero NINGUNO tiene competencia real confirmada (todos "único") — no hay favorito que optimizar todavía en ningún grupo.');
        }
      }
    }
  } catch (e) {
    warn('Publicitarios (GP) omitido: ' + e.message);
  }

  // Priority 2: LineaRecep.bonificacion — last real albaran discount, for products still without dto
  if (recepciones.length > 0) {
    const mapRecep = new Map(recepciones.map(r => [r.codigo_nacional, r]));
    let nRecep = 0;
    for (const prod of productos) {
      if (prod.dto > 0) continue;
      const r = mapRecep.get(prod.codigo_nacional);
      if (!r || r.bonificacion == null || r.bonificacion <= 0) continue;
      prod.dto = +(r.bonificacion / 100).toFixed(4);
      prod.dto_origen = 'linea_recep';
      nRecep++;
    }
    if (nRecep > 0) log.info(`✓ LineaRecep fallback: ${nRecep} productos con dto de albarán`);
  }

  // Diagnóstico de cobertura: cuántos productos se quedan sin dto o sin grupo homogéneo tras
  // las 3 fuentes, y por qué — antes había que pedirle al cliente una query a mano contra
  // _4DB_CAT_CatalogoArt/Consejo cada vez que un CN concreto "no salía". Se manda al backend
  // (visible en el panel de admin) y se deja constancia en el log local también.
  if (productos.length > 0) {
    try {
      const sinDto = productos.filter(p => !(p.dto > 0));
      const sinDtoNi4db = sinDto.filter(p => !map4DB.has(p.codigo_nacional));
      const sinDtoEn4dbCero = sinDto.length - sinDtoNi4db.length;
      const sinGH = productos.filter(p => !p.codigo_gh);
      const ejemplo = prod => ({ cn: prod.codigo_nacional, nombre: prod.nombre, laboratorio: prod.laboratorio });
      const resultadoCobertura = await api.reportarCoberturaCatalogo({
        sin_dto: {
          total: sinDto.length, sin_4db: sinDtoNi4db.length, en_4db_pero_cero: sinDtoEn4dbCero,
          ejemplos: sinDtoNi4db.slice(0, 50).map(ejemplo),
        },
        sin_grupo_homogeneo: {
          total: sinGH.length, ejemplos: sinGH.slice(0, 50).map(ejemplo),
        },
      });
      if (!resultadoCobertura?.ok) {
        warn('No se pudo enviar el diagnóstico de cobertura de catálogo al panel de admin');
      }
      log.info(`Cobertura: ${sinDto.length} sin dto (${sinDtoNi4db.length} ni en 4DB, ${sinDtoEn4dbCero} en 4DB con 0%) · ${sinGH.length} sin grupo homogéneo (Consejo)`);
    } catch (e) {
      warn('Diagnóstico de cobertura omitido: ' + e.message);
    }
  }

  if (todasVentas.length > 0 && productos.length > 0) {
    const scMap     = calcularSCporLabMes(todasVentas, productos);
    const mesActual = new Date().getMonth() + 1;
    for (const prod of productos) {
      if (!prod.laboratorio) continue;
      const lab   = labNombre(prod.laboratorio);
      const clave = `${lab}_${anioActual}_${mesActual}`;
      prod.sc     = scMap.get(clave) || 0;
      const dto   = prod.dto || 0;
      const sc    = prod.sc  || 0;
      if (prod.puc == null && prod.pvl != null) {
        if (prod.cofares_directo) {
          prod.pc = +(prod.pvl * (1 - dto)).toFixed(4);
        } else {
          prod.pc = prod.pvl; // pvf — sin descuento (no es canal Cofares Directo)
        }
      }
      prod.dto_sc = +(dto + sc).toFixed(4);
    }
    const conSC = productos.filter(p => p.sc > 0).length;
    log.info(`✓ SC calculado: ${conSC} productos con Selección Genéricos activa`);
  }

  if ((process.env.SYNC_SOLO_VENDIDOS || '').toLowerCase() === 'true' && todasVentas.length > 0) {
    const cnsConVenta = new Set(todasVentas.map(v => v.codigo_nacional));
    const antes = productos.length;
    productos = productos.filter(p => cnsConVenta.has(p.codigo_nacional));
    log.info(`✓ Filtro SOLO_VENDIDOS: ${productos.length}/${antes} productos con ventas`);
  }

  // ── PASO 5: Enviar catálogo a NextFarma ─────────────────────────────
  if (productos.length > 0) {
    step('env-cat', 'Enviando catálogo a XestFarma…', 'running');
    try {
      const r = await api.enviarProductos(productos, (lote, totalLotes) => {
        step('env-cat', `Enviando catálogo a XestFarma… (lote ${lote}/${totalLotes})`, 'running');
      });
      ok(`Productos: ${r.inserted} nuevos, ${r.updated} actualizados${r.errors > 0 ? `, ${r.errors} errores` : ''}`);
      if (r.errors > 0) warn(`${r.errors} productos rechazados por la API — puede haber CNs con datos incompletos`);
      step('env-cat', `Catálogo: ${r.inserted} nuevos · ${r.updated} actualizados`, r.errors > 0 ? 'warn' : 'ok');
    } catch (e) {
      err('Error enviando productos: ' + e.message);
      step('env-cat', 'Error enviando catálogo: ' + e.message, 'error');
    }
  } else {
    warn('Sin productos que enviar — el catálogo no se actualizará');
    step('env-cat', 'Sin catálogo que enviar', 'warn');
  }

  // stock_minmax_hist — diff local via enviarCambiosStockMinmax() (compartida con ciclo ligero).
  if (productos.length > 0) {
    step('env-stock-minmax', 'Enviando historial de stock mín/máx…', 'running');
    try {
      const nCambios = await enviarCambiosStockMinmax(productos);
      if (nCambios > 0) {
        step('env-stock-minmax', `Stock mín/máx: ${nCambios} cambios detectados y guardados`, 'ok');
      } else {
        log.info('Stock mín/máx hist: sin cambios respecto al último sync');
        step('env-stock-minmax', 'Stock mín/máx: sin cambios', 'ok');
      }
      // Reset throttle del ciclo ligero para que no reenvíe lo que runSync ya cubrió
      _stockMinmaxAt = Date.now();
    } catch (e) {
      log.warn('Stock mín/máx hist omitido:', e.message);
      step('env-stock-minmax', 'Stock mín/máx omitido: ' + e.message, 'warn');
    }
  }

  // ── PASO 6: Enviar ventas a NextFarma ───────────────────────────────
  if (todasVentas.length > 0) {
    step('env-ven', 'Enviando ventas a XestFarma…', 'running');
    try {
      const r = await api.enviarVentas(todasVentas, (lote, totalLotes) => {
        step('env-ven', `Enviando ventas a XestFarma… (lote ${lote}/${totalLotes})`, 'running');
      });
      ok(`Ventas: ${r.upserts} actualizadas${r.errors > 0 ? `, ${r.errors} errores` : ''}`);
      step('env-ven', `Ventas: ${r.upserts} registros enviados`, r.errors > 0 ? 'warn' : 'ok');
    } catch (e) {
      err('Error enviando ventas: ' + e.message);
      step('env-ven', 'Error enviando ventas: ' + e.message, 'error');
    }
  } else {
    warn('Sin ventas que enviar — tablas Venta/LineaVenta no accesibles o vacías');
    step('env-ven', 'Sin ventas que enviar', 'warn');
  }

  // ventas_paciente — envío fire-and-forget, después del envío de ventas mensuales.
  if (ventasPaciente.length > 0) {
    step('env-ventas-paciente', 'Enviando ventas por paciente a XestFarma…', 'running');
    try {
      const r = await api.enviarVentasPaciente(ventasPaciente, (lote, totalLotes) => {
        step('env-ventas-paciente', `Enviando ventas por paciente… (lote ${lote}/${totalLotes})`, 'running');
      });
      log.info(`✓ Ventas paciente: ${r.upserts} líneas procesadas`);
      step('env-ventas-paciente', `Ventas paciente: ${r.upserts} líneas enviadas`, r.errors > 0 ? 'warn' : 'ok');
      // Reset throttle + avanzar "desde" del ciclo ligero para no reenviar lo que runSync ya cubrió
      _ventasPacienteAt = Date.now();
      _ventasPacienteDesdeLigero = new Date().toISOString();
      // Marca el backfill de ventas_paciente como hecho si lo acabamos de ejecutar sin errores.
      // En ese caso los 24 meses ya han ido con los campos nuevos: no hace falta reenviarlos.
      if (ventasPacienteBackfillPendiente() && r.errors === 0) {
        marcarVentasPacienteBackfillHecho();
        flagVpCampos.marcar();
      }
    } catch (e) {
      log.warn('Error enviando ventas paciente:', e.message);
      step('env-ventas-paciente', 'Error enviando ventas paciente: ' + e.message, 'error');
    }
  }

  if (flagVpCampos.pendiente()) {
    try {
      await reenviarCamposVentasPaciente(step);
    } catch (e) {
      log.warn('Reenvío del histórico de líneas de venta incompleto (se reintentará):', e.message);
      step('vp-campos', 'Reenvío del histórico de líneas de venta incompleto', 'warn');
    }
  }

  // Backfill de ventas antiguas (ver BACKFILL_FLAG): se envían aparte de todasVentas para no alterar
  // los cálculos en memoria de arriba (SC por laboratorio, top 3), que asumen la ventana de 3 años.
  let backfillCompleto = false;
  if (backfillPendiente()) {
    step('backfill', 'Histórico completo: leyendo ventas de años anteriores…', 'running');
    try {
      let vaciosSeguidos = 0, totalBackfill = 0;
      backfillCompleto = true;
      for (let a = anioActual - 3; a >= anioActual - 12 && vaciosSeguidos < 2; a--) {
        const vv = await farmatic.fetchVentasMensuales(a, {});
        if (!vv.length) { vaciosSeguidos++; continue; }
        vaciosSeguidos = 0;
        const r = await api.enviarVentas(vv);
        totalBackfill += r.upserts || 0;
        if (r.errors > 0) backfillCompleto = false;
        log.info(`✓ Backfill ventas ${a}: ${r.upserts} actualizadas`);
      }
      ok(`Histórico de ventas antiguo: ${totalBackfill} registros`);
      step('backfill', `Histórico de ventas antiguo: ${totalBackfill} registros`, 'ok');
    } catch (e) {
      backfillCompleto = false;
      warn('Backfill de ventas antiguas incompleto (se reintentará): ' + e.message);
      step('backfill', 'Backfill de ventas antiguas incompleto', 'warn');
    }
  }

  // Módulo Receta (Fase 1) — top 3 laboratorios por volumen, mismo dato en memoria que ya se
  // usó arriba para SC, no hace falta releer nada de Farmatic.
  if (todasVentas.length > 0 && productos.length > 0) {
    try {
      const top3 = calcularTop3Laboratorios(todasVentas, productos);
      const r = await api.enviarTopLaboratorios(top3);
      if (r.ok) log.info(`✓ Top laboratorios: ${top3.map(l => `${l.lab_codigo} (${l.uds_12m}uds)`).join(', ') || '—'}`);
      else warn('Top laboratorios no se pudo guardar');
    } catch (e) {
      warn('Top laboratorios omitido: ' + e.message);
    }
  }

  try {
    const vAnuales = await farmatic.fetchVentasAnuales(anioAnterior);
    if (vAnuales.length > 0) {
      const r = await api.enviarVentas(vAnuales);
      log.info(`✓ Ventas anuales ${anioAnterior}: ${r.upserts} actualizadas`);
    }
  } catch (e) {
    log.warn('Ventas anuales omitidas:', e.message);
  }

  // 07/09/2026 (Auxi Marbella, Rincon Abaurre): estos 4 envíos nunca tenían su propio step(),
  // así que mientras corrían (pueden ser cientos de lotes con histórico grande) el panel
  // seguía mostrando el último paso ya reportado, sin ningún indicio de que hubiera algo en
  // curso — un envío realmente largo (o con lotes fallando y reintentando) era indistinguible
  // de un sync colgado. Mismo patrón ya aplicado a catálogo/ventas: step() propio + progreso
  // por lote.
  if (recepciones.length > 0) {
    step('env-recep', 'Enviando recepciones a XestFarma…', 'running');
    try {
      const r = await api.enviarRecepciones(recepciones, (lote, totalLotes) => {
        step('env-recep', `Enviando recepciones a XestFarma… (lote ${lote}/${totalLotes})`, 'running');
      });
      log.info(`✓ Recepciones: ${r.upserts} productos con precio real de albarán`);
      step('env-recep', `Recepciones: ${r.upserts} productos actualizados`, r.errors > 0 ? 'warn' : 'ok');
    } catch (e) {
      log.warn('Error enviando recepciones:', e.message);
      step('env-recep', 'Error enviando recepciones: ' + e.message, 'error');
    }
  } else {
    log.info('Recepciones: sin datos o tablas no disponibles.');
  }

  if (recepcionesDetalle.length > 0) {
    step('env-recep-detalle', 'Enviando detalle de recepciones a XestFarma…', 'running');
    try {
      const r = await api.enviarRecepcionesDetalle(recepcionesDetalle, (lote, totalLotes) => {
        step('env-recep-detalle', `Enviando detalle de recepciones a XestFarma… (lote ${lote}/${totalLotes})`, 'running');
      });
      log.info(`✓ Recepciones (detalle): ${r.upserts} líneas procesadas`);
      step('env-recep-detalle', `Recepciones (detalle): ${r.upserts} líneas procesadas`, r.errors > 0 ? 'warn' : 'ok');
    } catch (e) {
      log.warn('Error enviando recepciones (detalle):', e.message);
      step('env-recep-detalle', 'Error enviando detalle de recepciones: ' + e.message, 'error');
    }
  }

  if (recepcionesDescuentoReal.length > 0) {
    step('env-recep-dto', 'Enviando predictor de descuentos a XestFarma…', 'running');
    try {
      const r = await api.enviarRecepcionesDescuentoReal(recepcionesDescuentoReal, (lote, totalLotes) => {
        step('env-recep-dto', `Enviando predictor de descuentos a XestFarma… (lote ${lote}/${totalLotes})`, 'running');
      }, historico4dbReceta);
      log.info(`✓ Predictor de descuentos: ${r.guardados} líneas guardadas, ${r.descartados} descartadas por el servidor`);
      step('env-recep-dto', `Predictor de descuentos: ${r.guardados} líneas guardadas`, r.errors > 0 ? 'warn' : 'ok');
    } catch (e) {
      log.warn('Error enviando recepciones (descuento real):', e.message);
      step('env-recep-dto', 'Error enviando predictor de descuentos: ' + e.message, 'error');
    }
  }

  if (comprasMensuales.length > 0) {
    step('env-compras', 'Enviando compras mensuales a XestFarma…', 'running');
    try {
      const r = await api.enviarComprasMensuales(comprasMensuales, (lote, totalLotes) => {
        step('env-compras', `Enviando compras mensuales a XestFarma… (lote ${lote}/${totalLotes})`, 'running');
      });
      log.info(`✓ Compras mensuales: ${r.upserts} líneas procesadas`);
      step('env-compras', `Compras mensuales: ${r.upserts} líneas procesadas`, r.errors > 0 ? 'warn' : 'ok');
    } catch (e) {
      log.warn('Error enviando compras mensuales:', e.message);
      comprasEnvioFallo = true;
      step('env-compras', 'Error enviando compras mensuales: ' + e.message, 'error');
    }
  }

  if (api.isAbortRequested()) {
    warn('Sync cancelado por el usuario — se omite el resto del ciclo.');
    step('misc', 'Sync cancelado por el usuario', 'warn');
    const elapsedAbort = ((Date.now() - t0) / 1000).toFixed(1);
    log.info(`Sync cancelado tras ${elapsedAbort}s`);
    await sendPing('cancelled', elapsedAbort);
    return { ...resultados, elapsed: elapsedAbort, cancelled: true };
  }

  // ── PASO 7: Favoritos, cierre, ticket medio, vendedores ─────────────
  step('misc', 'Favoritos, cierre mensual, ticket medio…', 'running');
  try {
    const favoritos = await farmatic.fetchFavoritosListas();
    if (favoritos.length > 0) {
      const r = await api.enviarFavoritos(favoritos);
      log.info(`✓ Favoritos: ${r.updated} GHs actualizados desde listas de Farmatic`);
    } else {
      log.warn('Favoritos: no se encontraron ítems en las listas de Farmatic.');
    }
  } catch (e) {
    log.warn('Favoritos omitidos:', e.message);
  }

  // Lectura remota (02/09/2026) — pertenencia cruda de listas, sin el JOIN a GeneArti que usa
  // fetchFavoritosListas() arriba. Independiente a propósito: si esto falla no debe afectar al
  // flujo de favoritos que ya funciona, y viceversa.
  try {
    const miembros = await farmatic.fetchMiembrosListasCategoria();
    if (miembros.length > 0) {
      const r = await api.enviarMiembrosListasCategoria(miembros);
      log.info(`✓ Miembros de listas: ${r.total ?? miembros.length} enviados para auditoría`);
    } else {
      log.warn('Miembros de listas: no se encontraron ítems en las listas de Farmatic.');
    }
  } catch (e) {
    log.warn('Miembros de listas omitidos:', e.message);
  }

  try {
    const curMes  = new Date().getMonth() + 1;
    const curAnio = new Date().getFullYear();
    const r = await api.request('/api/sync/check-cierre', {
      method: 'POST',
      body: { ejercicio: curAnio, mes: curMes }
    });
    if (r.cerrados && r.cerrados.length > 0) {
      for (const c of r.cerrados) {
        if (!c.skipped) log.info(`✓ Cierre automático: ${c.mes}/${c.ejercicio} — ${c.ghs_count} GHs`);
      }
    } else {
      log.info('Cierre mensual: sin meses nuevos que cerrar');
    }
  } catch (e) {
    log.warn('Cierre mensual omitido:', e.message);
  }

  try {
    const ticketActual   = await farmatic.fetchTicketMedio(new Date().getFullYear());
    const ticketAnterior = await farmatic.fetchTicketMedio(new Date().getFullYear() - 1);
    const allTicket      = [...ticketActual, ...ticketAnterior];
    if (allTicket.length > 0) {
      const r = await api.request('/api/sync/ticket-medio', { method: 'POST', body: { datos: allTicket } });
      log.info(`✓ Ticket medio: ${r.upserts} registros`);
    }
  } catch (e) {
    log.warn('Ticket medio omitido:', e.message);
  }

  try {
    const vendedores = await farmatic.fetchVendedoresFarmatic();
    if (vendedores.length > 0) {
      const r = await api.request('/api/sync/vendedores', { method: 'POST', body: { vendedores } });
      log.info(`✓ Vendedores: ${r.upserts} registros`);
    } else {
      warn('Vendedores: 0 activos encontrados en la tabla Vendedor de Farmatic (excluyendo IdVendedor=99) — revisa que existan vendedores dados de alta y sin baja.');
    }
  } catch (e) {
    log.warn('Sync vendedores omitido:', e.message);
  }

  step('misc', 'Favoritos y datos auxiliares enviados', 'ok');

  // ── PASO 8: Crónicos, encargos, cambios pendientes ─────────────────
  step('cronicos', 'Sincronizando encargos y crónicos RGPD…', 'running');

  await syncEncargos();

  try {
    const pool = await farmatic.getPool();
    await syncCronicos(pool, api, log);
  } catch (e) {
    log.warn('syncCronicos omitido:', e.message);
  }

  try {
    const pool = await farmatic.getPool();
    await syncNuevosCronicos(pool, api, log);
  } catch (e) {
    log.warn('syncNuevosCronicos omitido:', e.message);
  }

  try {
    await syncCronicosAlertas(api, log);
  } catch (e) {
    log.warn('syncCronicosAlertas omitido:', e.message);
  }

  // Sustituido por syncXFBloque (22/12/2026): la lista de pacientes del protocolo sale de
  // PACIENTE + ClienteRGPD + FPACIENTE y va a /api/sync/xf/pacientes. cronicos_clientes
  // queda obsoleto, no se envia mas.
  try {
    const pool = await farmatic.getPool();
    await syncXFBloque(pool, api, log);
  } catch (e) {
    log.warn('syncXFBloque omitido:', e.message);
  }

  // Ventas cruzadas de Farmatic → XF (26/12/2026): lote completo en cada sync. Aparte de
  // syncXFBloque para que no dependa de XF_Mostrador ni de lo que pase con sus apartados.
  try {
    const pool = await farmatic.getPool();
    await syncVentasCruzadas(pool, api, log);
  } catch (e) {
    log.warn('syncVentasCruzadas omitido:', e.message);
  }

  // Facturación por día y tipo de venta, calculada en Farmatic → XF (28/12/2026).
  try {
    const pool = await farmatic.getPool();
    await syncFacturacionDiaria(pool, api, flagFacturacionHist, log);
  } catch (e) {
    log.warn('syncFacturacionDiaria omitido:', e.message);
  }

  try {
    await syncClientesResumen(api, log);
  } catch (e) {
    log.warn('syncClientesResumen omitido:', e.message);
  }

  try {
    const pool = await farmatic.getPool();
    await syncFidelidadMarca(pool, api, log);
  } catch (e) {
    log.warn('syncFidelidadMarca omitido:', e.message);
  }

  try {
    await syncEncargosVencidos(api, log);
  } catch (e) {
    log.warn('syncEncargosVencidos omitido:', e.message);
  }

  // Lista Roja (30/08/2026) — LIST_NEGRA nunca se autocreaba (a diferencia de categoría/color,
  // ver comentario junto a LISTA_ROJA_ENV en farmatic-client.js); ahora sí, con el mismo doble
  // candado que ya protege categoría o color de Publicitarios (cualquiera de los dos habilita
  // esto, porque LIST_NEGRA es compartida entre Receta y Publicitarios).
  try {
    const cfgTenant = await api.obtenerConfigSync();
    // Trigger remoto (13/11/2026): si el panel admin activó farmatic_reset_list_negra, borrar
    // LIST_NEGRA para que asegurarListaRoja() cree "XF ROJO" aunque ya apuntara a otra lista.
    if (cfgTenant.farmatic_reset_list_negra && process.env.LIST_NEGRA) {
      ok(`Reset Lista Roja remoto activado — borrando LIST_NEGRA (era ${process.env.LIST_NEGRA})`);
      delete process.env.LIST_NEGRA;
    }
    if (cfgTenant.farmatic_write_enabled && (cfgTenant.farmatic_autocrear_listas || cfgTenant.farmatic_autocrear_listas_publicitarios)) {
      const aseguradaRoja = await farmatic.asegurarListaRoja();
      if (aseguradaRoja?.omitida) {
        warn('Auto-creación de la Lista Roja omitida: ' + aseguradaRoja.motivo);
      } else if (aseguradaRoja.creadas?.length) {
        listaRojaCreada = Object.fromEntries(aseguradaRoja.creadas.map(c => [c.categoria, c.lista_id]));
        await api.reportarListasCreadas({ listas: aseguradaRoja.creadas, favoritos_creados: 0 });
        ok('Lista Roja creada en Farmatic');
        // Si fue un reset remoto, notificar al servidor para que apague el flag (one-shot).
        if (cfgTenant.farmatic_reset_list_negra && listaRojaCreada?.rojo) {
          await api.reportarListNegra(listaRojaCreada.rojo);
        }
        await farmatic.fetchListasWizard()
          .then(listasActualizadas => api.enviarSchemaInfo({ listas: listasActualizadas }))
          .catch(e => warn('No se pudo actualizar la estructura tras crear la Lista Roja: ' + e.message));
      }
      // 06/09/2026, auditoría posterior: aseguradaRoja.fallos (creadas/renombradas fallidas
      // por bucket) nunca se miraba aquí — a diferencia de las categorías/colores de más
      // arriba (fallos_creacion), un fallo real al crear la Lista Roja quedaba completamente
      // silencioso, sin ningún aviso durable. Encontrado auditando por qué farmacia Jose 2
      // no tiene ninguna lista "rojo"/"negra" pese a tener la autocreación activada.
      if (aseguradaRoja?.fallos?.length) {
        warn(`No se pudo crear/renombrar la Lista Roja: ${aseguradaRoja.fallos.join('; ')}`);
      }
      // Si no se creó ni falló, significa que LIST_NEGRA ya tenía valor — verificar que la lista existe en Farmatic
      if (!aseguradaRoja?.omitida && !aseguradaRoja?.creadas?.length && !aseguradaRoja?.fallos?.length) {
        const listNegra = process.env.LIST_NEGRA
        if (!listNegra || !parseInt(listNegra, 10)) {
          warn(`Lista Roja no configurada (LIST_NEGRA vacío o inválido: "${listNegra}") — XF ROJO no existe en Farmatic`);
        }
      }
    }
  } catch (e) {
    warn('Auto-creación de la Lista Roja omitida: ' + e.message);
  }

  // Fase B de la auto-creación de listas (ver fase A al principio del sync): con las
  // ventas de este ciclo ya subidas, se rellenan con "más vendido" los grupos que la fase
  // A dejó sin favorito real. Mismo doble candado (farmatic_write_enabled +
  // farmatic_autocrear_listas) — si en la fase A no se llegaron a crear/asegurar las
  // listas (escritura desactivada, o esquema no reconocible), getCategoriaLista() sigue
  // sin nada y esto no hace nada.
  try {
    if (farmatic.getCategoriaLista()) {
      const cfgTenant = await api.obtenerConfigSync();
      if (cfgTenant.farmatic_write_enabled && cfgTenant.farmatic_autocrear_listas) {
        const categorias = await api.obtenerCategoriasActuales();
        const resultado = await farmatic.completarFavoritosConMasVendido(categorias);
        if (resultado?.favoritos_completados > 0) {
          ok(`Favoritos completados con más vendido: ${resultado.favoritos_completados}`);
        } else if (resultado && resultado.candidatos_totales === 0) {
          warn('Completar favoritos con más vendido: 0 candidatos encontrados (sin ventas de genéricos de los últimos 12 meses con grupo homogéneo oficial)');
        } else if (resultado && resultado.candidatos_totales > 0) {
          warn(`Completar favoritos con más vendido: 0 completados de ${resultado.candidatos_totales} candidatos (${resultado.ya_cubiertos} ya cubiertos, ${resultado.sin_lista} sin lista de categoría, ${resultado.fallos.length} fallos: ${resultado.fallos.join('; ')})`)
        }
      }
    }
  } catch (e) {
    warn('Completar favoritos con más vendido omitido: ' + e.message);
  }

  step('cronicos', 'Crónicos y encargos sincronizados', 'ok');

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  log.info('═══════════════════════════════════════════');
  if (resultados.error.length > 0 || resultados.warn.length > 0) {
    log.info(`Sync completado en ${elapsed}s con avisos:`);
    resultados.warn.forEach(m  => log.warn('  ⚠ ' + m));
    resultados.error.forEach(m => log.error('  ✗ ' + m));
    if (resultados.error.length > 0)
      log.error('Revisa la configuración de conexión o contacta con soporte.');
  } else {
    log.info(`Sync completado correctamente en ${elapsed}s`);
  }

  // La marca de backfill solo se guarda si las compras también llegaron (sin error de envío).
  if (backfillCompleto && !comprasEnvioFallo) marcarBackfillHecho();
  await sendPing(resultados.error.length > 0 ? 'error' : resultados.warn.length > 0 ? 'warn' : 'ok', elapsed)

  return { ...resultados, elapsed, listasCreadas, listasColorCreadas, listasPublicitariosCreadas, listaRojaCreada };
}

// Colas de escritura NextFarma → Farmatic (cambios de favoritos/categorías en listas, lista negra,
// mín/máx de stock, altas de empleados). Se extraen de runSync para poder ejecutarlas solas, sin
// leer ni enviar datos pesados: es lo único que el ciclo "ligero" (cada minuto) necesita hacer.
async function procesarColasPendientes(api, log, warn) {
  // Estas 3 colas se identifican por X-API-Key, no por un tenantId local (que el exe nunca ha
  // guardado — ver comentario en api-client.js) — se llaman siempre, sin condición previa.
  try {
    const { cambios } = await api.getCambiosPendientes();
    if (cambios && cambios.length > 0) {
      log.info('Cambios pendientes: ' + cambios.length + ' a procesar');
      // Favoritos por tick (29/09/2026, petición explícita del titular): "a partir de ahi un
      // cambio en xestfarma implica guardarse en lista y aplicar tick" — un cambio de favorito
      // hecho en la app también marca el tick del CN nuevo en Farmatic, no solo la lista.
      let tickActivo = false;
      try { tickActivo = (await api.obtenerConfigSync())?.farmatic_favoritos_por_tick === true; } catch {}
      const r = await farmatic.procesarCambiosPendientes(cambios, tickActivo);
      log.info(`Cambios procesados: ${r.procesados} OK, ${r.errores} errores`);
      if (r.ids_procesados && r.ids_procesados.length > 0) {
        await api.marcarCambiosProcesados(r.ids_procesados);
      }
      // El servidor ya marcó estos `cambios.length` como 'aplicando' al entregarlos — si aquí
      // no se confirma ninguno, se quedan colgados hasta el timeout de 30 min sin que nadie
      // sepa por qué. Que quede en el resumen del sync (warnings_detalle del ping), no solo en
      // el log local del PC de la farmacia.
      if (r.sinListas) {
        warn(`${cambios.length} cambio(s) de favorito/categoría pendientes sin aplicar: falta completar el Asistente (paso Listas) para activar la escritura en Farmatic`);
      } else if (r.procesados === 0 && (!r.ids_procesados || r.ids_procesados.length === 0)) {
        warn(`${cambios.length} cambio(s) de favorito/categoría pendientes no se aplicaron esta vez (${r.errores} error(es))`);
      }
    }
  } catch (e) {
    log.warn('Cambios pendientes omitidos:', e.message);
  }

  try {
    const { cambios } = await api.getListaNegraPendiente();
    if (cambios && cambios.length > 0) {
      log.info('Lista Negra: ' + cambios.length + ' cambios a procesar');
      const r = await farmatic.procesarListaNegraPendiente(cambios);
      log.info(`Lista Negra procesada: ${r.procesados} OK, ${r.errores} errores`);
      if (r.ids_procesados && r.ids_procesados.length > 0) {
        await api.marcarListaNegraProcesada(r.ids_procesados);
      }
    }
  } catch (e) {
    log.warn('Lista Negra omitida:', e.message);
  }

  // Módulo Receta (Fase 6) — mín/máx de stock pendientes de escribir en Farmatic.
  try {
    const { cambios } = await api.getStockPendiente();
    if (cambios && cambios.length > 0) {
      log.info('Stock: ' + cambios.length + ' cambios a procesar');
      const r = await farmatic.procesarStockPendientes(cambios);
      log.info(`Stock procesado: ${r.procesados} OK, ${r.errores} errores`);
      if (r.ids_procesados && r.ids_procesados.length > 0) {
        await api.marcarStockProcesado(r.ids_procesados);
      }
    }
  } catch (e) {
    log.warn('Stock pendiente omitido:', e.message);
  }

  try {
    const { pendientes } = await api.getVendedoresPendientes();
    if (pendientes && pendientes.length > 0) {
      log.info('Empleados nuevos: ' + pendientes.length + ' a dar de alta en Farmatic');
      const resultados = await farmatic.procesarVendedoresPendientes(pendientes);
      await api.marcarVendedoresPendientesProcesados(resultados);
      const ok = resultados.filter(r => r.ok).length;
      log.info(`Empleados nuevos: ${ok} OK, ${resultados.length - ok} errores`);
    }
  } catch (e) {
    log.warn('Alta de empleados nuevos omitida:', e.message);
  }

}

async function syncEncargos() {
  try {
    const p = await farmatic.getPool();

    const result = await p.request().query(`
      SELECT TOP 50
        e.IdContador,
        e.XArt_IdArticu AS cn,
        a.Descripcion   AS nombre_articulo,
        e.XCli_IdCliente AS cliente_id,
        e.Vendedor       AS vendedor_id,
        e.Unidades,
        e.FechaRecepcion,
        e.Estado,
        e.Situacion,
        e.NumTicket
      FROM Encargo e
      LEFT JOIN Articu a ON a.IdArticu = e.XArt_IdArticu
      WHERE e.FechaRecepcion >= DATEADD(day, -7, GETDATE())
        AND e.Estado IS NOT NULL
      ORDER BY e.FechaRecepcion DESC
    `).catch(e => { log.warn('syncEncargos falló:', e.message); return { recordset: [] }; });

    if (!result.recordset.length) return;

    const encargos = result.recordset.map(r => ({
      id:           String(r.IdContador),
      cn:           String(r.cn || ''),
      nombre:       r.nombre_articulo || 'Encargo',
      cliente_id:   String(r.cliente_id ?? ''),
      vendedor_id:  r.vendedor_id || null,
      unidades:     r.Unidades || 1,
      fecha_recepcion: r.FechaRecepcion,
      estado:       r.Estado,
    }));

    const resp = await api.request('/api/sync/encargos', {
      method: 'POST',
      body: { encargos }
    });
    log.info(`✓ Encargos: ${resp.tareas_creadas} tareas creadas`);
  } catch (e) {
    log.warn('syncEncargos error:', e.message);
  }
}

async function syncNuevosCronicos(farmaticPool, apiClient, log) {
  const Database = require('better-sqlite3');
  const path     = require('path');
  const dbPath   = process.env.USERDATA_PATH
    ? require('path').join(process.env.USERDATA_PATH, 'cronicos.db')
    : require('path').join(__dirname, 'cronicos.db');
  const db = new Database(dbPath);

  try {
    // El esquema de Cliente varía mucho entre instalaciones de Farmatic — se detectan
    // las columnas reales en vez de asumir nombres fijos (mismo patrón que
    // fetchProductos()/fetchVendedoresFarmatic()). Caso real (farmacia jose): no existen
    // Nombre/Apellido1/Apellido2/Telefono/IdCliente — en su lugar hay PER_NOMBRE/
    // FIS_NOMBRE (nombre personal vs. fiscal/facturación), PER_TELEFONO/FIS_TELEFONO
    // e IDCLIENTE. Se prioriza siempre la variante "personal" sobre la "fiscal": la
    // fiscal puede ser una empresa o un familiar distinto del paciente real.
    const colsR = await farmaticPool.request().query(
      `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'Cliente'`
    ).catch(() => ({ recordset: [] }));
    const colsCliente = new Set(colsR.recordset.map(r => String(r.COLUMN_NAME)));
    const pick = (...candidatos) => {
      const encontrada = candidatos.find(c => colsCliente.has(c));
      return encontrada ? `c.${encontrada}` : 'NULL';
    };
    // nombre/teléfono/id_cliente pasan por el resolvedor persistente (heurística → IA →
    // panel de admin si nada funciona); apellidos y teléfono2 no tienen variantes
    // conocidas todavía, así que se quedan con el chequeo directo de siempre.
    const colNombre = await farmatic.resolverAtributoColumna({
      entidad: 'CLIENTE', atributo: 'nombre',
      candidatos: ['Nombre', 'PER_NOMBRE', 'FIS_NOMBRE'],
      columnasReales: colsCliente,
      descripcion: 'Columna de la tabla Cliente con el nombre de pila del cliente/paciente (no el nombre fiscal/de una empresa, si hay ambos).',
    });
    const colTelefono = await farmatic.resolverAtributoColumna({
      entidad: 'CLIENTE', atributo: 'telefono',
      candidatos: ['Telefono', 'PER_TELEFONO', 'FIS_TELEFONO'],
      columnasReales: colsCliente,
      descripcion: 'Columna de la tabla Cliente con el teléfono personal de contacto del cliente/paciente.',
    });
    const colIdClienteResuelta = await farmatic.resolverAtributoColumna({
      entidad: 'CLIENTE', atributo: 'id_cliente',
      candidatos: ['IdCliente', 'IDCLIENTE'],
      columnasReales: colsCliente,
      descripcion: 'Columna clave primaria/identificador numérico del cliente en la tabla Cliente, usada para relacionarla con otras tablas.',
    });
    const selNombre    = colNombre ? `c.${colNombre}` : 'NULL';
    const selApellido1 = pick('Apellido1');
    const selApellido2 = pick('Apellido2');
    const selTelefono  = colTelefono ? `c.${colTelefono}` : 'NULL';
    const selTelefono2 = pick('Telefono2');
    const colIdCliente = colIdClienteResuelta || 'IdCliente';

    const result = await farmaticPool.request().query(`
      SELECT
        CAST(r.XClie_IdCliente AS INT) AS id_farmatic,
        ${selNombre}    AS nombre,
        ${selApellido1} AS apellido1,
        ${selApellido2} AS apellido2,
        ${selTelefono}  AS telefono,
        ${selTelefono2} AS telefono2
      FROM ClienteRGPD r
      LEFT JOIN Cliente c ON CAST(c.${colIdCliente} AS VARCHAR) = LTRIM(RTRIM(r.XClie_IdCliente))
      WHERE r.OpcRGPD = ${parseInt(process.env.RGPD_OPCION, 10) || 31}
    `).catch(e => { log.warn('RGPD query error:', e.message); return { recordset: [] }; });

    if (!result.recordset.length) return;

    const existentes = new Set(
      db.prepare('SELECT id_farmatic FROM cronicos').all().map(r => r.id_farmatic)
    );
    const nuevos = result.recordset.filter(r => !existentes.has(r.id_farmatic));

    if (!nuevos.length) {
      log.info('Crónicos RGPD: sin nuevas fidelizaciones');
      return;
    }

    log.info(`Crónicos RGPD: ${nuevos.length} nuevas fidelizaciones detectadas`);

    const insert = db.prepare(`
      INSERT OR IGNORE INTO cronicos (id_farmatic, nombre, apellido1, apellido2, telefono, consentimiento)
      VALUES (?, ?, ?, ?, ?, 1)
    `);
    const tx = db.transaction((rows) => {
      for (const r of rows) {
        insert.run(r.id_farmatic, r.nombre || '', r.apellido1 || '', r.apellido2 || '', r.telefono || r.telefono2 || '');
      }
    });
    tx(nuevos);

    for (const n of nuevos) {
      await apiClient.request('/api/sync/fidelizaciones', {
        method: 'POST',
        body: { id_farmatic: n.id_farmatic }
      }).catch(() => {});
    }

    log.info(`✓ ${nuevos.length} nuevos crónicos añadidos a la BD local`);
  } finally {
    db.close();
  }
}

async function syncCronicosAlertas(apiClient, log) {
  const Database = require('better-sqlite3');
  const dbPath = process.env.USERDATA_PATH
    ? require('path').join(process.env.USERDATA_PATH, 'cronicos.db')
    : require('path').join(__dirname, 'cronicos.db');

  let db;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch {
    log.warn('syncCronicosAlertas: cronicos.db no encontrada, omitido');
    return;
  }

  try {
    const alertas = db.prepare(`
      SELECT
        c.id_farmatic,
        TRIM(c.nombre)    AS nombre,
        TRIM(COALESCE(c.apellido1, '')) AS apellido,
        COALESCE(NULLIF(TRIM(c.tel_representante),''), TRIM(c.telefono), '') AS telefono,
        CASE WHEN COUNT(m.cn) = 1
          THEN MAX(m.cn)
          ELSE COUNT(m.cn) || ' medicamentos'
        END AS medicamento,
        CAST(MIN(julianday(m.fecha_estimada_salida)) - julianday('now') AS INTEGER) AS dias
      FROM cronicos c
      JOIN cronicos_medicacion m ON m.id_farmatic = c.id_farmatic
      WHERE c.consentimiento = 1
        AND COALESCE(c.activo, 1) = 1
        AND m.aviso_enviado = 0
        AND julianday(m.fecha_estimada_salida) - julianday('now') <= 7
        AND julianday(m.fecha_estimada_salida) - julianday('now') >= -3
      GROUP BY c.id_farmatic
      ORDER BY dias ASC
    `).all();

    if (!alertas.length) {
      log.info('Crónicos alertas: sin pacientes próximos a quedarse sin stock');
      return;
    }

    const r = await apiClient.request('/api/sync/cronicos-alertas', {
      method: 'POST',
      body: { alertas }
    });
    log.info(`✓ Crónicos: ${r.avisos_actualizados} avisos · ${r.tareas_creadas} tareas nuevas`);
  } catch (e) {
    log.warn('syncCronicosAlertas omitido:', e.message);
  } finally {
    db.close();
  }
}

async function syncEncargosVencidos(apiClient, log) {
  try {
    const r = await apiClient.request('/api/sync/encargos-vencidos', { method: 'POST', body: {} });
    if (r.actualizados > 0) log.info(`✓ Encargos vencidos: ${r.actualizados} con fase devolver generada`);
  } catch (e) {
    log.warn('syncEncargosVencidos error:', e.message);
  }
}

// Ciclo ligero (cada minuto, siempre activo): SOLO aplica en Farmatic lo que se haya pedido desde
// XestFarma (cambios de listas, lista negra, mín/máx de stock, altas de empleados). No lee
// ventas/catálogo/recepciones ni sube nada pesado — eso es del ciclo nocturno (runSync).
// Lanza si Farmatic no conecta, para que main.js pause los reintentos (un login fallido por
// minuto podría bloquear la cuenta sa, ver comentario de PASO 1a en runSync).
// Detección de cambios hechos directamente en Farmatic (24/09/2026, "deberia" mandarse cada vez que cambia):
// en cada tick ligero se leen las listas (barato) y solo se ENVÍA a XestFarma si el contenido cambió desde el
// último envío — favoritos y categorías de Receta, listas de Publicitarios y Lista Roja. El primer tick tras
// arrancar envía siempre una vez.
let _hashListasReceta = null, _hashListasPub = null, _hashTick = null, _tickActivo = false, _tickCfgAt = 0;
const _hash = (obj) => require('crypto').createHash('sha1').update(JSON.stringify(obj)).digest('hex');
// Colores de Receta y Publicitarios en el ciclo ligero (06/10/2026, petición del titular: que se
// actualicen constantemente con lo que cambia en XestFarma). Cada 5 min pide los colores actuales
// y solo reescribe las listas de color de Farmatic si el contenido cambió desde el último envío.
// Las mismas 4 listas de color sirven para Receta y Publicitarios.
let _hashColoresLigero = null, _coloresLigeroAt = 0
async function sincronizarListasLigero() {
  if (Date.now() - _coloresLigeroAt < 5 * 60 * 1000) return
  _coloresLigeroAt = Date.now()
  let cfg
  try {
    cfg = await api.obtenerConfigSync()
    if (!cfg?.farmatic_write_enabled) return
    farmatic.setPintarColoresListas(cfg.farmatic_pintar_colores_listas)
  } catch (e) { log.warn('Sincronización de listas en ciclo ligero omitida:', e.message); return }

  // Colores primero (08/10/2026, petición explícita: "reordenar para hacer esto primero" tras el
  // bug real de CN huérfanos acumulados en verde/gris/amarillo en farmacia jose) — es lo que
  // corrige datos incorrectos que se ven en Farmatic; homologar nombres y borrar listas muertas
  // son solo cosméticos, así que pasan a correr después, nunca antes.
  try {
    const rec = cfg.farmatic_autocrear_listas ? await api.obtenerColoresActuales() : null
    const pub = cfg.farmatic_autocrear_listas_publicitarios ? await api.obtenerColoresPublicitariosActuales() : null
    await farmatic.asegurarColoresDeListas()
    const h = _hash([rec, pub])
    if (h !== _hashColoresLigero) {
      if (rec) await farmatic.reconciliarFavoritosColor(rec)
      if (pub) await farmatic.reconciliarColoresPublicitarios(pub)
      _hashColoresLigero = h
      log.info('Colores de listas actualizados en Farmatic (ciclo ligero)')
    }
  } catch (e) { log.warn('Sincronización de colores en ciclo ligero omitida:', e.message) }

  // Limpieza one-shot: si farmatic_autocrear_listas_publicitarios se desactivó después de haber
  // escrito CN de Publicitarios en XF VERDE/AMARILLO/GRIS, este flag arranca una pasada que los
  // saca de TODAS las listas de color (color=null → remove path en reconciliarCnsPorColor).
  if (cfg.farmatic_limpiar_colores_pub) {
    try {
      const cnsPub = await api.obtenerCnsLimpiarPublicitarios()
      if (cnsPub.length) {
        await farmatic.reconciliarCnsPorColor(cnsPub, 'LimpiezaPublicitarios')
        log.info(`Colores de Publicitarios limpiados de listas Farmatic: ${cnsPub.length} CN procesados`)
      }
      await api.reportarLimpiezaColoresPubDone()
      _hashColoresLigero = null // fuerza re-sync de colores en el siguiente ciclo
    } catch (e) { log.warn('Limpieza de colores de Publicitarios omitida:', e.message) }
  }

  // Renombrado y borrado de listas legadas: operaciones baratas (un SELECT y, como mucho, un
  // puñado de UPDATE/DELETE), idempotentes y con el mismo candado por farmacia que en el ciclo
  // completo — pero cosméticas, así que van después de los colores, no antes.
  if (cfg.farmatic_homologar_nombres_listas) {
    try {
      const [resultadoCat, resultadoCol] = await Promise.all([
        farmatic.homologarNombresListasCategoria(),
        farmatic.homologarNombresListasColor(),
      ])
      const totalRenombradas = (resultadoCat?.renombradas || 0) + (resultadoCol?.renombradas || 0)
      if (totalRenombradas > 0) log.info(`Listas renombradas al formato homologado (ciclo ligero): ${totalRenombradas}`)
    } catch (e) { log.warn('Homologación de nombres en ciclo ligero omitida:', e.message) }
  }
  if (cfg.farmatic_borrar_listas_legado) {
    try {
      const resultadoLimpieza = await farmatic.limpiarListasPublicitariosLegadas()
      if (resultadoLimpieza?.borradas?.length) log.info('Listas legadas de Publicitarios borradas (ciclo ligero): ' + resultadoLimpieza.borradas.map(b => b.nombre).join(', '))
    } catch (e) { log.warn('Limpieza de listas legadas en ciclo ligero omitida:', e.message) }
    try {
      const resultadoDup = await farmatic.limpiarListasXFDuplicadas()
      if (resultadoDup?.borradas?.length) log.info('Listas XF duplicadas borradas (ciclo ligero): ' + resultadoDup.borradas.map(b => `${b.nombre} (${b.id})`).join(', '))
    } catch (e) { log.warn('Limpieza de listas XF duplicadas en ciclo ligero omitida:', e.message) }
  }
}

async function detectarCambiosListas() {
  try {
    const favoritos = await farmatic.fetchFavoritosListas();
    const miembros = await farmatic.fetchMiembrosListasCategoria();
    const h = _hash([favoritos, miembros]);
    if (h !== _hashListasReceta) {
      if (favoritos.length) { const r = await api.enviarFavoritos(favoritos); log.info(`Listas de Receta cambiaron en Farmatic → enviados (${r.updated ?? 0} GH actualizados)`); }
      if (miembros.length) await api.enviarMiembrosListasCategoria(miembros);
      _hashListasReceta = h;
    }
  } catch (e) { log.warn('Detección de cambios en listas de Receta omitida:', e.message); }
  // Favoritos por TICK (Articu.MarcaEx & 0x4000): solo si el tenant lo tiene activado (config remota, se relee cada 10 min).
  try {
    if (Date.now() - _tickCfgAt > 10 * 60 * 1000) {
      const cfg = await api.obtenerConfigSync();
      _tickActivo = cfg?.farmatic_favoritos_por_tick === true;
      _tickCfgAt = Date.now();
    }
    if (_tickActivo) {
      const cns = await farmatic.fetchArticulosPreferidosTick();
      const h = _hash(cns);
      if (h !== _hashTick) {
        const r = await api.enviarPreferidosTick(cns);
        if (r && r.ok) {
          if (r.receta_cambiados || r.publicitarios_cambiados) log.info(`Tick "preferido" en Farmatic → favoritos: Receta ${r.receta_cambiados}, Publicitarios ${r.publicitarios_cambiados} (${r.recien_marcados} CN recién marcados)`);
          _hashTick = h;
        }
      }
    }
  } catch (e) { log.warn('Detección de favoritos por tick omitida:', e.message); }
  try {
    const pub = await farmatic.fetchMiembrosListasPublicitarios();
    if (pub.listas_configuradas.length) {
      const h = _hash(pub);
      if (h !== _hashListasPub) {
        const r = await api.enviarListasPublicitarios(pub);
        if (r && r.ok) {
          log.info(`Listas de Publicitarios/Lista Roja cambiaron en Farmatic → favoritos GP ${r.favoritos_cambiados}, lista roja +${r.lista_roja_marcados}/-${r.lista_roja_desmarcados}`);
          _hashListasPub = h;
        }
      }
    }
  } catch (e) { log.warn('Detección de cambios en listas de Publicitarios omitida:', e.message); }
}

// ── Helpers compartidos entre ciclo completo y ciclo ligero ──────────────────
const path = require('path');
const fs   = require('fs');

function minmaxPath() {
  return path.join(process.env.USERDATA_PATH || __dirname, 'stock_minmax_last.json');
}

// Calcula el diff de stock mín/máx respecto al estado guardado en disco,
// envía solo los cambios y actualiza el archivo. Reutilizado por runSync y runLight.
async function enviarCambiosStockMinmax(productos) {
  let estadoAnterior = {};
  try { estadoAnterior = JSON.parse(fs.readFileSync(minmaxPath(), 'utf8')); } catch { /* primer sync */ }
  const hoy = new Date().toISOString().slice(0, 10);
  const cambios = [];
  const estadoNuevo = {};
  for (const prod of productos) {
    const min = prod.stock_minimo != null ? prod.stock_minimo : prod.stock_minimo_farmatic;
    const max = prod.stock_maximo != null ? prod.stock_maximo : prod.stock_maximo_farmatic;
    if (min === null && max === null) continue;
    const cn = prod.cn ?? prod.codigo_nacional;
    estadoNuevo[cn] = { min, max };
    const prev = estadoAnterior[cn];
    if (!prev || prev.min !== min || prev.max !== max) {
      cambios.push({ cn, stock_minimo: min, stock_maximo: max, fecha: hoy });
    }
  }
  if (cambios.length > 0) {
    const r = await api.enviarStockMinmaxHist(cambios);
    log.info(`✓ Stock mín/máx hist: ${r.upserts} cambios enviados (${cambios.length} detectados)`);
    if (r.errors < cambios.length) {
      try { fs.writeFileSync(minmaxPath(), JSON.stringify(estadoNuevo)); } catch (e) { log.warn('No se pudo guardar stock_minmax_last.json:', e.message); }
    }
  } else {
    try { fs.writeFileSync(minmaxPath(), JSON.stringify(estadoNuevo)); } catch { /* no crítico */ }
  }
  return cambios.length;
}

// Throttle: cada función ligera solo corre cada N ms aunque runLight se llame cada minuto.
let _ventasPacienteAt = 0;
let _stockMinmaxAt    = 0;
// "desde" persistente para ventas_paciente en ciclo ligero: arranca en "hace 2 min" y
// avanza al mayor fecha_hora visto en el lote anterior. Así el ciclo ligero siempre pide
// el incremento desde el último evento procesado, sin ventanas fijas solapadas.
let _ventasPacienteDesdeLigero = null;

async function sincronizarVentasPacienteLigero() {
  // Cada 5 minutos máximo — es un SELECT incremental sobre LineaVenta+Venta, barato pero
  // no trivial (join + filtro facturada) y no tiene sentido correr cada minuto.
  if (Date.now() - _ventasPacienteAt < 5 * 60 * 1000) return;
  _ventasPacienteAt = Date.now();
  try {
    if (!_ventasPacienteDesdeLigero) {
      const d = new Date();
      d.setMinutes(d.getMinutes() - 10); // primera vez: últimos 10 min
      _ventasPacienteDesdeLigero = d.toISOString();
    }
    const lineas = await farmatic.fetchVentasPaciente(_ventasPacienteDesdeLigero);
    if (lineas.length > 0) {
      const r = await api.enviarVentasPaciente(lineas);
      log.info(`✓ Ventas paciente (ligero): ${r.upserts} líneas desde ${_ventasPacienteDesdeLigero.slice(0, 16)}`);
      // Avanzar "desde" al mayor fecha_hora visto para no reenviar en el próximo tick
      const maxFecha = lineas.reduce((m, l) => l.fecha_hora > m ? l.fecha_hora : m, _ventasPacienteDesdeLigero);
      _ventasPacienteDesdeLigero = maxFecha;
    }
  } catch (e) {
    log.warn('Ventas paciente (ligero) omitidas:', e.message);
  }
}

async function sincronizarStockMinmaxLigero() {
  // Cada 5 minutos — es un SELECT simple sobre Articu (solo IdArticu+StockMinimo+StockMaximo)
  // pero no tiene sentido hacerlo cada minuto cuando el stock rara vez cambia tan rápido.
  if (Date.now() - _stockMinmaxAt < 5 * 60 * 1000) return;
  _stockMinmaxAt = Date.now();
  try {
    const productos = await farmatic.fetchStockMinmax();
    if (productos.length > 0) {
      const nCambios = await enviarCambiosStockMinmax(productos);
      if (nCambios > 0) log.info(`Stock mín/máx (ligero): ${nCambios} cambios detectados y enviados`);
    }
  } catch (e) {
    log.warn('Stock mín/máx (ligero) omitido:', e.message);
  }
}

let _mapeoEsquemaAt = 0;
async function runLight() {
  await farmatic.getPool();
  if (Date.now() - _mapeoEsquemaAt > 10 * 60 * 1000) {
    farmatic.setMapeoEsquema(await api.obtenerMapeoEsquema());
    _mapeoEsquemaAt = Date.now();
  }
  const avisos = [];
  await procesarColasPendientes(api, log, (m) => { avisos.push(m); log.warn('⚠ ' + m); });
  await detectarCambiosListas();
  await sincronizarListasLigero();
  await sincronizarVentasPacienteLigero();
  await sincronizarStockMinmaxLigero();
  return { avisos };
}

module.exports = { runSync, runLight };
