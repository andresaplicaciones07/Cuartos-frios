-- Ejecutar UNA sola vez en la consola de D1, antes de subir v0.16.0 (se puede repetir sin danar nada)
CREATE TABLE IF NOT EXISTS errores (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL, origen TEXT NOT NULL, ruta TEXT, detalle TEXT NOT NULL, rol TEXT, ua TEXT);
