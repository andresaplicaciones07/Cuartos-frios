CREATE TABLE IF NOT EXISTS revision_gas (
  equipo INTEGER PRIMARY KEY REFERENCES equipos(num),
  estado TEXT NOT NULL CHECK (estado IN ('revisar','confirmada','reparada','no_es')),
  nota TEXT, recargas TEXT NOT NULL DEFAULT '[]', actualizado TEXT NOT NULL);
