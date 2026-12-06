# Pruebas XF Mostrador contra DB Docker

Entorno de prueba para validar que el **sync-agent** prepara correctamente el servidor SQL para XF Mostrador (ejecuta los 3 scripts SQL + genera password + deja la BD lista).

## Qué se prueba

1. `xfMostrador.setup()` ejecuta los 3 scripts SQL (01, 02, 03) sin errores
2. SQL Server queda con:
   - Sesión Extended Events `xf_mostrador`
   - Login SQL `xf_mostrador` (solo lectura sobre Farmatic)
   - Base de datos `XF_Mostrador` con tabla `NotaCliente`
3. `generarConfigPuesto()` devuelve un JSON válido con la password generada
4. Los **datos fake de XF Mostrador** (listas `XF VERDE/AMARILLO/...`, ventas cruzadas, columnas `Per_*` en Cliente) permiten probar el panel real contra esta DB

## Prerequisitos

- **Docker Desktop** (`winget install Docker.DockerDesktop`) — arrancado
- **Node.js 20+** (ya viene con el agent)
- **PAT en Railway** con acceso a `rx-saas` + `nextfarma-sync-agent` (ya configurado)

## Primera vez

```powershell
cd docker
.\test-xf-mostrador.ps1
```

Esto:
- Verifica Docker
- Levanta `docker compose up -d` (SQL Server 2022 + db-init)
- Espera a que la BD esté lista
- Verifica que los datos fake se cargaron
- Ejecuta `test-xf-mostrador.mjs`:
  - Carga `test.env` → DB config + API Key del tenant `PruebaDocker`
  - Llama `xfMostrador.setup(store)` → ejecuta los 3 SQL
  - Consulta SQL para verificar las 3 entidades creadas
  - Genera y muestra el `config.json` para los puestos

## Repetir desde cero

```powershell
.\test-xf-mostrador.ps1 -Reset
```

`-Reset` → `docker compose down -v` (borra volumen SQL) + borra `test-store.json`.

## Datos fake para el panel

Ver `xf-mostrador-seed.sql`. Añade a la Farmatic de prueba:

| Tabla | Añadido |
|---|---|
| `ListaArticu` | Columna `Descripcion`. Listas: `XF VERDE`, `XF AMARILLO`, `XF GRIS`, `XF NEGRO`, `XF ROJO` |
| `ItemListaArticu` | 8 CNs del catálogo repartidos entre las 5 listas |
| `Articu` | Columna `MarcaEx` (bit 0x4000 para "favorito local") |
| `Cliente` | Columnas `Per_Nombre`, `Per_Apellido1/2`, `Per_Telefono`, `Fis_Nif` |
| `Observaciones` | TSI de ejemplo para 1 cliente |
| `VentaCruzada` + `LineaVentaCruzada` | 2 ventas cruzadas con `Proponer=1` |
| `Varios`, `Temporales` | Vacías (schema solo, para que XF Mostrador no falle) |

## Probar el panel completo

Después del setup, si quieres ejecutar XF Mostrador contra esta DB:

1. Descarga `XF-Mostrador-setup.exe` desde el sync-agent (menú Avanzado → XF Mostrador)
2. Instálalo en este mismo PC
3. Copia el `config.json` generado por el sync-agent a `%APPDATA%\XF Mostrador\config.json`
4. Arranca XF Mostrador → debería conectar a `localhost:1433` y mostrar el panel

Limitación conocida: la sesión Extended Events `xf_mostrador` genera eventos en `/var/opt/mssql/log/xf_mostrador*.xel` dentro del contenedor Linux. XF Mostrador (Windows) no puede leer ese path directamente, así que el flujo de eventos en vivo (venta, cliente identificado, etc.) **no funciona** con SQL Server dockerizado — solo con Farmatic real en SQL Server Windows.

Para probar las queries de solo-lectura (listas, cliente, ventas cruzadas), sí funciona.

## Config del tenant PruebaDocker

`test.env` apunta al tenant `PruebaDocker` ya configurado en Railway:
- `TENANT_ID = 5fef7a1d-1f95-4b96-add2-e851c9a099e5`
- `API_KEY = nf_97df0c81ca119a57f6c98a3f5056b079f8a6d21e275f3b314dd9a7a46ac2da0a`
- Tenant slug: `testdock`
