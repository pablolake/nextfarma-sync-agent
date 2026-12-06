#!/usr/bin/env node
// Prueba end-to-end del flujo XF Mostrador contra la DB Docker:
// 1. Carga docker/test.env en process.env
// 2. Invoca setup() del módulo src/xf-mostrador.js (ejecuta los 3 SQL scripts)
// 3. Verifica en SQL que las entidades se crearon
// 4. Muestra el config.json generado
//
// Requisitos previos:
//   - `docker compose up -d` desde la carpeta docker
//   - DB inicializada (ver docker compose logs db-init)
//   - Endpoints backend desplegados en Railway (v1.0.161+)

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mssql from 'mssql';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Cargar test.env en process.env
const envFile = path.join(__dirname, 'test.env');
for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
  const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2];
}
process.env.USERDATA_PATH = __dirname; // para que el logger no escriba en %APPDATA%

console.log('── 1. Config cargada ──');
console.log(`  DB_SERVER=${process.env.DB_SERVER}  DB_PASSWORD=${process.env.DB_PASSWORD?.slice(0,4)}...`);
console.log(`  API_BASE_URL=${process.env.API_BASE_URL}`);
console.log(`  API_KEY=${process.env.API_KEY?.slice(0,10)}...`);

// Store mock en memoria (equivalente a electron-store)
class StoreMock {
  constructor() { this.data = {}; this.ruta = path.join(__dirname, 'test-store.json'); try { this.data = JSON.parse(fs.readFileSync(this.ruta, 'utf8')); } catch {} }
  get(key, def) { return this.data[key] ?? def; }
  set(key, val) { this.data[key] = val; fs.writeFileSync(this.ruta, JSON.stringify(this.data, null, 2)); }
}

// Desactivar cache; borra el store para forzar setup siempre
try { fs.unlinkSync(path.join(__dirname, 'test-store.json')); } catch {}
const store = new StoreMock();

// Importar módulo (CommonJS)
const { createRequire } = await import('module');
const requireCjs = createRequire(import.meta.url);
const xf = requireCjs(path.join(__dirname, '..', 'src', 'xf-mostrador.js'));

console.log('\n── 2. Ejecutando xfMostrador.setup() ──');
let setupOk = false;
try {
  const r = await xf.setup(store);
  console.log('  ✓ setup OK:', JSON.stringify({ ok: r.ok, saltado: r.saltado, setupAt: r.setupAt, passwordLen: (r.password||'').length }));
  setupOk = true;
} catch (e) {
  console.error('  ✗ setup falló:', e.message);
}

if (setupOk) {
  console.log('\n── 3. Verificando SQL: sesión XE + user + BD ──');
  const pool = await new mssql.ConnectionPool({
    server: process.env.DB_SERVER,
    port: parseInt(process.env.DB_PORT, 10),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: 'master',
    options: { encrypt: false, trustServerCertificate: true },
  }).connect();
  try {
    const sesion = await pool.request().query(`SELECT name, create_time FROM sys.server_event_sessions WHERE name = 'xf_mostrador'`);
    console.log(`  Sesion XE xf_mostrador: ${sesion.recordset.length ? '✓ existe' : '✗ NO existe'}`);
    const user = await pool.request().query(`SELECT name, create_date FROM sys.server_principals WHERE name = 'xf_mostrador'`);
    console.log(`  Login SQL xf_mostrador: ${user.recordset.length ? '✓ existe' : '✗ NO existe'}`);
    const db = await pool.request().query(`SELECT name, create_date FROM sys.databases WHERE name = 'XF_Mostrador'`);
    console.log(`  BD XF_Mostrador: ${db.recordset.length ? '✓ existe' : '✗ NO existe'}`);
    // Permisos del user sobre Farmatic
    const perm = await pool.request().query(`
      SELECT dp.name AS principal, r.name AS rol
      FROM Farmatic.sys.database_principals dp
      LEFT JOIN Farmatic.sys.database_role_members rm ON rm.member_principal_id = dp.principal_id
      LEFT JOIN Farmatic.sys.database_principals r ON r.principal_id = rm.role_principal_id
      WHERE dp.name = 'xf_mostrador'`);
    console.log(`  Rol en Farmatic: ${perm.recordset.map(p => p.rol || '(sin rol)').join(', ') || 'N/A'}`);
  } finally {
    await pool.close();
  }

  console.log('\n── 4. generarConfigPuesto() ──');
  const configPuesto = xf.generarConfigPuesto(store);
  console.log('  Config generado:');
  console.log(JSON.stringify(configPuesto, null, 2).split('\n').map(l => '    ' + l).join('\n'));
}

console.log('\n── 5. Reset ──');
console.log('  Si quieres repetir la prueba desde cero:');
console.log('    1. docker compose down -v  (borra volumen SQL)');
console.log('    2. rm test-store.json       (borra store local)');
console.log('    3. docker compose up -d     (re-arranca)');
console.log('    4. node test-xf-mostrador.mjs');
