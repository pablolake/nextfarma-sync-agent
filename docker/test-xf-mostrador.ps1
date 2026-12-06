# Prueba completa del flujo XF Mostrador contra la DB Docker.
#
# Uso: desde la carpeta docker/
#   .\test-xf-mostrador.ps1          -> arranca Docker si hace falta y prueba
#   .\test-xf-mostrador.ps1 -Reset   -> borra volumen SQL + store local primero
#
# Qué hace:
#   1. Verifica que Docker está disponible
#   2. (Opcional) docker compose down -v + borra store
#   3. docker compose up -d
#   4. Espera a que db-init complete
#   5. Invoca node test-xf-mostrador.mjs (ejecuta setup() + verifica SQL)

param([switch]$Reset)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

Write-Host "=== Prueba XF Mostrador contra DB Docker ===" -ForegroundColor Cyan

# 1. Docker disponible
try { $null = docker version --format '{{.Server.Version}}' 2>$null } catch {
  Write-Host "✗ Docker no está instalado o no está corriendo." -ForegroundColor Red
  Write-Host "  Instala Docker Desktop: winget install Docker.DockerDesktop" -ForegroundColor Yellow
  exit 1
}
Write-Host "✓ Docker OK" -ForegroundColor Green

# 2. Reset si se pide
if ($Reset) {
  Write-Host "`n=== Reset: borrando volumen SQL y store local ===" -ForegroundColor Yellow
  docker compose down -v 2>&1 | Out-Null
  Remove-Item test-store.json -ErrorAction SilentlyContinue
}

# 3. Up
Write-Host "`n=== docker compose up -d ===" -ForegroundColor Cyan
docker compose up -d 2>&1 | Out-Host

# 4. Esperar a db-init
Write-Host "`n=== Esperando a DB inicializada... ===" -ForegroundColor Cyan
$maxWait = 120
$waited = 0
while ($waited -lt $maxWait) {
  $logs = docker compose logs db-init 2>&1
  if ($logs -match "DB inicializada") { break }
  Start-Sleep -Seconds 3
  $waited += 3
  Write-Host "  esperando ($waited s)..." -NoNewline
  Write-Host "`r" -NoNewline
}
if ($waited -ge $maxWait) {
  Write-Host "✗ Timeout esperando db-init" -ForegroundColor Red
  Write-Host "`nLogs:"
  docker compose logs db-init | Out-Host
  exit 1
}
Write-Host "✓ DB inicializada" -ForegroundColor Green

# 5. Smoke test: contar entidades esperadas
Write-Host "`n=== Verificando datos fake de XF Mostrador ===" -ForegroundColor Cyan
docker compose exec -T sqlserver /opt/mssql-tools18/bin/sqlcmd -S localhost -U SA -P 'NextFarma2026!' -C -b -d Farmatic -Q @"
SET NOCOUNT ON;
SELECT 'listas XF' AS entidad, COUNT(*) AS n FROM ListaArticu WHERE Descripcion LIKE 'XF %';
SELECT 'CNs en listas XF' AS entidad, COUNT(*) AS n FROM ItemListaArticu WHERE XItem_IdLista BETWEEN 2 AND 6;
SELECT 'cross-sell Proponer=1' AS entidad, COUNT(*) AS n FROM LineaVentaCruzada WHERE Proponer = 1;
SELECT 'clientes con Per_Nombre' AS entidad, COUNT(*) AS n FROM Cliente WHERE Per_Nombre IS NOT NULL;
"@ | Out-Host

# 6. Ejecutar node test
Write-Host "`n=== Ejecutando test-xf-mostrador.mjs ===" -ForegroundColor Cyan
node test-xf-mostrador.mjs
if ($LASTEXITCODE -ne 0) { Write-Host "✗ Test falló" -ForegroundColor Red; exit 1 }

Write-Host "`n=== TODO OK ===" -ForegroundColor Green
Write-Host "Para parar: docker compose down"
Write-Host "Para reset completo: .\test-xf-mostrador.ps1 -Reset"
