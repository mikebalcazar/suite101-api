-- 0.118.0 · De qué empresa es cada liga de estado de cuenta (/publico/envios/:token).
-- La liga lleva sólo el token, sin la empresa: aquí se busca a qué base ir.
CREATE TABLE IF NOT EXISTS envio_tokens (
  token      TEXT PRIMARY KEY,
  org_id     TEXT NOT NULL,
  creado_at  TEXT NOT NULL
);
