CREATE TABLE IF NOT EXISTS cuartos (id INTEGER PRIMARY KEY, nombre TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS equipos (
  num INTEGER PRIMARY KEY, nombre TEXT NOT NULL, gas TEXT,
  estado TEXT NOT NULL DEFAULT 'activo' CHECK (estado IN ('activo','fuera_servicio')),
  novedad TEXT, pendiente_r422d INTEGER NOT NULL DEFAULT 0, actualizado TEXT, retirado TEXT, gas_destino TEXT);
CREATE TABLE IF NOT EXISTS equipo_cuartos (
  equipo INTEGER NOT NULL REFERENCES equipos(num), cuarto_id INTEGER NOT NULL REFERENCES cuartos(id),
  PRIMARY KEY (equipo, cuarto_id));
CREATE TABLE IF NOT EXISTS evaporadores (
  codigo TEXT PRIMARY KEY, equipo INTEGER NOT NULL REFERENCES equipos(num),
  cuarto_id INTEGER NOT NULL REFERENCES cuartos(id), motores INTEGER);
CREATE TABLE IF NOT EXISTS registros (
  id TEXT PRIMARY KEY, equipo INTEGER NOT NULL REFERENCES equipos(num),
  fecha TEXT NOT NULL, tipo TEXT NOT NULL CHECK (tipo IN ('preventivo','correctivo')),
  descripcion TEXT NOT NULL, ejecutado_por TEXT, recibido_por TEXT, supervisado_por TEXT,
  creado TEXT NOT NULL, borrado TEXT);
CREATE TABLE IF NOT EXISTS gas (
  id TEXT PRIMARY KEY, equipo INTEGER NOT NULL REFERENCES equipos(num),
  fecha TEXT NOT NULL, gas TEXT NOT NULL, libras REAL NOT NULL, motivo TEXT, registro_id TEXT);
CREATE TABLE IF NOT EXISTS fotos (
  id TEXT PRIMARY KEY, equipo INTEGER NOT NULL REFERENCES equipos(num), registro_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('equipo','registro','soporte')),
  mime TEXT NOT NULL, b64 TEXT NOT NULL, creado TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS intentos (ip TEXT NOT NULL, ts INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS i_reg_equipo ON registros(equipo, fecha);
CREATE INDEX IF NOT EXISTS i_gas_equipo ON gas(equipo, fecha);
CREATE INDEX IF NOT EXISTS i_fotos_equipo ON fotos(equipo, kind);
CREATE TABLE IF NOT EXISTS errores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL, origen TEXT NOT NULL, ruta TEXT, detalle TEXT NOT NULL, rol TEXT, ua TEXT);
CREATE TABLE IF NOT EXISTS revision_gas (
  equipo INTEGER PRIMARY KEY REFERENCES equipos(num),
  estado TEXT NOT NULL CHECK (estado IN ('revisar','confirmada','reparada','no_es')),
  nota TEXT, recargas TEXT NOT NULL DEFAULT '[]', actualizado TEXT NOT NULL);
