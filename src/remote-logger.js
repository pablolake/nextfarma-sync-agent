'use strict';

// Enviar logs del agente a Railway por lotes (05/12/2026). Reemplaza el panel "Registro"
// de la UI local, ahora eliminado. El admin ve los logs centralizados en el panel web
// de XestFarma en vez de pedir a la farmacia que abra la app o copie ficheros.
//
// Buffer en memoria con cap máximo (evitar OOM si la API está caída horas). Flush cada
// 30s o cuando el buffer llega a MAX_BATCH. Nivel mínimo configurable por env; por
// defecto info+ (debug queda fuera para no inundar). Fire-and-forget: un fallo del envío
// no detiene el sync ni se loguea (sería un bucle infinito).

const log = require('./logger');

const FLUSH_MS       = 30 * 1000;
const MAX_BUFFER     = 5000;   // hard cap si la API está caída horas
const MAX_BATCH      = 500;    // máximo que acepta el endpoint
const LEVELS         = { debug: 0, info: 1, warn: 2, error: 3 };

const buffer = [];
let currentStepKey = null;
let started = false;
let timer = null;
let flushing = false;

function minLevel() {
  const env = (process.env.REMOTE_LOG_LEVEL || 'info').toLowerCase();
  return LEVELS[env] ?? 1;
}

function agentVersion() {
  try { return require('../package.json').version; } catch { return null; }
}

function setCurrentStep(stepKey) {
  currentStepKey = stepKey || null;
}

function enqueue(entry) {
  if (!entry || LEVELS[entry.level] == null) return;
  if (LEVELS[entry.level] < minLevel()) return;
  if (buffer.length >= MAX_BUFFER) buffer.shift();
  buffer.push({
    ts: entry.ts || new Date().toISOString(),
    level: entry.level,
    message: entry.msg || entry.line || '',
    step_key: currentStepKey,
  });
}

async function flush() {
  if (flushing) return;
  if (buffer.length === 0) return;
  if (!process.env.API_KEY || !process.env.API_BASE_URL) return;
  flushing = true;
  const batch = buffer.splice(0, MAX_BATCH);
  try {
    const api = require('./api-client');
    await api.request('/api/sync/agent-logs', {
      method: 'POST',
      body: { logs: batch, agent_version: agentVersion() },
    });
  } catch {
    // No reencolar — si falla, se pierden esos logs. Reencolarlos puede saturar
    // la memoria y el próximo flush fallaría igual. Es "best effort".
  } finally {
    flushing = false;
  }
}

function start() {
  if (started) return;
  started = true;
  log.emitter.on('log', enqueue);
  timer = setInterval(() => { flush().catch(() => {}); }, FLUSH_MS);
  if (timer.unref) timer.unref();
}

function stop() {
  if (!started) return;
  started = false;
  log.emitter.off('log', enqueue);
  if (timer) { clearInterval(timer); timer = null; }
  flush().catch(() => {});
}

module.exports = { start, stop, flush, setCurrentStep };
