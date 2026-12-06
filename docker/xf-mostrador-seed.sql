/* =====================================================================
   XF Mostrador · Datos fake adicionales para probar el panel (06/12/2026)
   Se ejecuta DESPUÉS de farmatic-test.sql (ver init-db.sh).

   Añade a la Farmatic de prueba lo que necesita XF Mostrador:
   - Columna Descripcion en ListaArticu (XF Mostrador busca por Descripcion, no Nombre)
   - Columna MarcaEx en Articu (bitmask 0x4000 = favorito local)
   - Columnas Per_* en Cliente (XF Mostrador busca Per_Nombre/Per_Apellido1/Per_Telefono/Fis_Nif)
   - 5 listas XF VERDE/AMARILLO/GRIS/NEGRO/ROJO con CNs asignados
   - Observaciones (vacía, para notas / TSI)
   - VentaCruzada + LineaVentaCruzada (ventas cruzadas con Proponer=1)
   - Varios (vacía, para pedidos abiertos)
   ===================================================================== */
USE Farmatic;
GO

-- ── ListaArticu: Descripcion ────────────────────────────────────────
IF COL_LENGTH('ListaArticu', 'Descripcion') IS NULL
    ALTER TABLE ListaArticu ADD Descripcion VARCHAR(100);
GO
-- Copia Nombre → Descripcion para la lista existente FAVORITOS
UPDATE ListaArticu SET Descripcion = Nombre WHERE Descripcion IS NULL;
GO

-- ── Articu: MarcaEx (bitmask) ──────────────────────────────────────
IF COL_LENGTH('Articu', 'MarcaEx') IS NULL
    ALTER TABLE Articu ADD MarcaEx INT NOT NULL CONSTRAINT DF_Articu_MarcaEx DEFAULT (0);
GO

-- ── Cliente: columnas Per_*/Fis_* que usa XF Mostrador ─────────────
IF COL_LENGTH('Cliente', 'Per_Nombre') IS NULL
    ALTER TABLE Cliente ADD Per_Nombre VARCHAR(100) NULL;
GO
IF COL_LENGTH('Cliente', 'Per_Apellido1') IS NULL
    ALTER TABLE Cliente ADD Per_Apellido1 VARCHAR(100) NULL;
GO
IF COL_LENGTH('Cliente', 'Per_Apellido2') IS NULL
    ALTER TABLE Cliente ADD Per_Apellido2 VARCHAR(100) NULL;
GO
IF COL_LENGTH('Cliente', 'Per_Telefono') IS NULL
    ALTER TABLE Cliente ADD Per_Telefono VARCHAR(20) NULL;
GO
IF COL_LENGTH('Cliente', 'Fis_Nif') IS NULL
    ALTER TABLE Cliente ADD Fis_Nif VARCHAR(20) NULL;
GO
-- Copia los datos existentes a las nuevas columnas (compatible con ambas APIs)
UPDATE Cliente SET
    Per_Nombre    = Nombre,
    Per_Apellido1 = Apellido1,
    Per_Apellido2 = Apellido2,
    Per_Telefono  = Telefono
WHERE Per_Nombre IS NULL;
GO

-- ── 5 listas XF con CNs del catálogo ──────────────────────────────
-- IDs 2-6: convención XF VERDE=2, AMARILLO=3, GRIS=4, NEGRO=5, ROJO=6
IF NOT EXISTS (SELECT 1 FROM ListaArticu WHERE Descripcion = N'XF VERDE')
    INSERT INTO ListaArticu (IdLista, Nombre, Descripcion, Fecha, NumElem, Tipo, EnviarGrupo, IdTipoLista) VALUES
      (2, N'XF VERDE',    N'XF VERDE',    GETDATE(), 0, 0, 0, 1),
      (3, N'XF AMARILLO', N'XF AMARILLO', GETDATE(), 0, 0, 0, 1),
      (4, N'XF GRIS',     N'XF GRIS',     GETDATE(), 0, 0, 0, 1),
      (5, N'XF NEGRO',    N'XF NEGRO',    GETDATE(), 0, 0, 0, 1),
      (6, N'XF ROJO',     N'XF ROJO',     GETDATE(), 0, 0, 0, 1);
GO

-- Asigna CNs del catálogo existente a cada lista (reparto ilustrativo).
-- XF VERDE: las de mejor margen
INSERT INTO ItemListaArticu (XItem_IdLista, XItem_IdArticu)
SELECT 2, IdArticu FROM Articu WHERE IdArticu IN ('1000001', '1000002', '1000003');
-- XF AMARILLO
INSERT INTO ItemListaArticu (XItem_IdLista, XItem_IdArticu)
SELECT 3, IdArticu FROM Articu WHERE IdArticu IN ('1000004', '1000005');
-- XF GRIS
INSERT INTO ItemListaArticu (XItem_IdLista, XItem_IdArticu)
SELECT 4, IdArticu FROM Articu WHERE IdArticu IN ('1000006');
-- XF NEGRO (favoritos manuales — típicamente pocos)
INSERT INTO ItemListaArticu (XItem_IdLista, XItem_IdArticu)
SELECT 5, IdArticu FROM Articu WHERE IdArticu IN ('1000007');
-- XF ROJO (lista negra — no vender)
INSERT INTO ItemListaArticu (XItem_IdLista, XItem_IdArticu)
SELECT 6, IdArticu FROM Articu WHERE IdArticu IN ('1000008');
GO

-- Marca favorito local vía MarcaEx (0x4000 = 16384)
UPDATE Articu SET MarcaEx = MarcaEx | 16384 WHERE IdArticu = '1000007';
GO

-- ── Observaciones (TSI, notas de cliente) ─────────────────────────
IF OBJECT_ID('Observaciones') IS NULL
CREATE TABLE Observaciones (
    IdCodigo  VARCHAR(20)   NOT NULL,
    IdTipo    VARCHAR(10)   NOT NULL,
    Linea     VARCHAR(500)  NULL,
    Orden     INT           NOT NULL DEFAULT 0
);
GO
-- TSI de ejemplo para el cliente 1001
INSERT INTO Observaciones (IdCodigo, IdTipo, Linea, Orden) VALUES
  ('1001', 'TSI', 'BDBA1234567890', 1);
GO

-- ── VentaCruzada + LineaVentaCruzada ───────────────────────────────
IF OBJECT_ID('VentaCruzada') IS NULL
CREATE TABLE VentaCruzada (
    IdVentaCruzada INT IDENTITY(1,1) PRIMARY KEY,
    Descripcion    VARCHAR(200) NULL,
    Observaciones  VARCHAR(500) NULL
);
GO
IF OBJECT_ID('LineaVentaCruzada') IS NULL
CREATE TABLE LineaVentaCruzada (
    IdLinea        INT IDENTITY(1,1) PRIMARY KEY,
    XVC_IdVentaCruzada INT NOT NULL,
    Elemento       VARCHAR(20) NOT NULL,
    Tipo           CHAR(1)    NOT NULL,   -- 'A' = artículo
    Proponer       BIT        NOT NULL DEFAULT 0
);
GO
-- Venta cruzada 1: antibiótico → protector estómago (clásica)
INSERT INTO VentaCruzada (Descripcion, Observaciones) VALUES
  (N'Antibiótico + protector', N'VCZ: recomienda protector gástrico con antibiótico');
DECLARE @vc1 INT = SCOPE_IDENTITY();
INSERT INTO LineaVentaCruzada (XVC_IdVentaCruzada, Elemento, Tipo, Proponer) VALUES
  (@vc1, '1000001', 'A', 0),  -- "disparador" (0 = origen)
  (@vc1, '1000005', 'A', 1);  -- "propuesta" (1 = a ofrecer)
GO
-- Venta cruzada 2: dolor + complemento
INSERT INTO VentaCruzada (Descripcion, Observaciones) VALUES
  (N'Analgésico + magnesio', N'VCZ: ofrecer magnesio a clientes con contracturas');
DECLARE @vc2 INT = SCOPE_IDENTITY();
INSERT INTO LineaVentaCruzada (XVC_IdVentaCruzada, Elemento, Tipo, Proponer) VALUES
  (@vc2, '1000002', 'A', 0),
  (@vc2, '1000006', 'A', 1);
GO

-- ── Varios: pedidos abiertos por puesto ────────────────────────────
IF OBJECT_ID('Varios') IS NULL
CREATE TABLE Varios (
    Clave   VARCHAR(50) NOT NULL PRIMARY KEY,
    Valor   VARCHAR(500) NULL
);
GO

-- ── Temporales: líneas temporales de venta en curso ────────────────
IF OBJECT_ID('Temporales') IS NULL
CREATE TABLE Temporales (
    Id              INT IDENTITY(1,1) PRIMARY KEY,
    IdVenta         INT        NULL,
    Codigo          VARCHAR(20) NULL,
    Cantidad        DECIMAL(10,2) NULL,
    Puesto          VARCHAR(50) NULL
);
GO

-- ── Confirmación ───────────────────────────────────────────────────
SELECT
    (SELECT COUNT(*) FROM ListaArticu WHERE Descripcion LIKE 'XF %') AS listas_xf,
    (SELECT COUNT(*) FROM ItemListaArticu WHERE XItem_IdLista BETWEEN 2 AND 6) AS cns_en_listas_xf,
    (SELECT COUNT(*) FROM Articu WHERE (MarcaEx & 16384) = 16384) AS favoritos_locales,
    (SELECT COUNT(*) FROM Cliente WHERE Per_Nombre IS NOT NULL) AS clientes_con_per_nombre,
    (SELECT COUNT(*) FROM Observaciones WHERE IdTipo = 'TSI') AS observaciones_tsi,
    (SELECT COUNT(*) FROM LineaVentaCruzada WHERE Proponer = 1) AS cross_sells_propuestas;
GO
