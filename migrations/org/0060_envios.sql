-- 0060 · El estado de cuenta que se manda con liga (Mike, 11-dic-2026: «quiero
-- poder tener la opción de enviar estado de cuenta con link (…) de ese momento
-- en esa fecha. Y que ese link tenga todos los rastreos posibles»).
--
-- `envios`: una liga por renglón, con los números CONGELADOS en `snapshot`
-- (el mismo JSON que da /proyectos/:id/estado en ese segundo). No se vuelve a
-- calcular nunca: si el proyecto se mueve mañana, el envío de hoy dice lo de
-- hoy. `token` es lo único que viaja en la liga (22 caracteres al azar).
-- `pide_identidad` 0: quien tiene la liga la ve sin dar su nombre (Mike, con
-- botones, 11-dic); la bifurcación queda en el código para prenderla.
CREATE TABLE IF NOT EXISTS envios (
  id                   TEXT PRIMARY KEY,
  token                TEXT NOT NULL UNIQUE,
  tipo                 TEXT NOT NULL CHECK (tipo IN ('proyecto', 'cliente')),
  proyecto_id          TEXT,
  cliente_id           TEXT,
  snapshot             TEXT NOT NULL,
  contrato_api         TEXT NOT NULL,
  destinatario_nombre  TEXT,
  destinatario_correo  TEXT,
  asunto               TEXT,
  mensaje              TEXT,
  pide_identidad       INTEGER NOT NULL DEFAULT 0,
  caduca_en            TEXT,
  revocado_en          TEXT,
  creado_por           TEXT NOT NULL,
  creado_en            TEXT NOT NULL,
  n_vistas             INTEGER NOT NULL DEFAULT 0,
  primera_vista        TEXT,
  ultima_vista         TEXT
);
CREATE INDEX IF NOT EXISTS envios_proyecto ON envios(proyecto_id, creado_en);
CREATE INDEX IF NOT EXISTS envios_cliente ON envios(cliente_id, creado_en);

-- `envio_aperturas`: lo que pasa con cada liga. SÓLO SE AGREGA: ninguna ruta
-- la edita ni la borra; si se pudiera, no serviría de prueba. La IP no se
-- guarda (dato personal, LFPDPPP): `huella` es un HMAC de IP + navegador, que
-- cuenta dispositivos sin conservar direcciones. `tipo_evento`: `peticion`
-- (alguien pidió la página; un antivirus de correo también), `vista` (estuvo
-- en pantalla 2 s o más, lo avisa el navegador), `imprimio` (imprimió o
-- guardó el PDF), `tiempo` (cuántos segundos la tuvo a la vista al irse).
-- `origen`: `liga` o `pdf` (le picó a la liga que va al pie del PDF guardado).
CREATE TABLE IF NOT EXISTS envio_aperturas (
  id                TEXT PRIMARY KEY,
  envio_id          TEXT NOT NULL REFERENCES envios(id),
  en                TEXT NOT NULL,
  tipo_evento       TEXT NOT NULL CHECK (tipo_evento IN ('peticion', 'vista', 'imprimio', 'tiempo')),
  origen            TEXT NOT NULL DEFAULT 'liga',
  huella            TEXT NOT NULL,
  huella_nueva      INTEGER NOT NULL DEFAULT 0,
  ciudad            TEXT,
  region            TEXT,
  pais              TEXT,
  navegador         TEXT,
  sistema           TEXT,
  es_movil          INTEGER NOT NULL DEFAULT 0,
  segundos_visible  INTEGER,
  visto_nombre      TEXT,
  visto_correo      TEXT
);
CREATE INDEX IF NOT EXISTS envio_aperturas_envio ON envio_aperturas(envio_id, en);
