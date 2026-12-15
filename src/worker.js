// API de la app de mantenimiento con QR v0.8 (Cloudflare Workers + D1).
// Todas las escrituras son idempotentes (el id lo genera el celular) para poder reenviar sin duplicar.
const SESSION_DAYS = 60;
const MAX_FOTO_B64 = 900000; // ~650 KB de imagen; el celular la comprime antes
const ERR_DIAS = 30, ERR_MAX = 300; // registro de errores: se conservan 30 dias y 300 filas
const te = new TextEncoder();

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra } });
const bad = (msg, status = 400) => json({ error: msg }, status);

const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', te.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, te.encode(msg)));
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
// rol: 't' = tecnico (todo), 'v' = finca (solo ver). La firma incluye la clave del rol: cambiarla cierra esas sesiones.
const clave = (env, rol) => (rol === 't' ? env.ADMIN_PASSWORD : rol === 'v' && env.VIEW_PASSWORD !== env.ADMIN_PASSWORD ? env.VIEW_PASSWORD : null);
const firma = (env, exp, rol) => hmac(env.SESSION_SECRET, `sess:${exp}:${rol}:${clave(env, rol)}`);
async function makeToken(env, rol) {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  return `${exp}.${rol}.${await firma(env, exp, rol)}`;
}
// Devuelve el rol de la sesion, o null si no es valida.
async function sesionRol(env, token) {
  if (!token || !env.SESSION_SECRET) return null;
  const [exp, rol, sig] = token.split('.');
  if (!exp || !sig || Number(exp) < Date.now() || !clave(env, rol)) return null;
  return safeEqual(sig, await firma(env, exp, rol)) ? rol : null;
}
const getCookie = (req, name) => (req.headers.get('cookie') || '').split(/;\s*/).map((c) => c.split('=')).find((c) => c[0] === name)?.[1];

const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s));
const str = (v, max) => (v == null || v === '' ? null : String(v).trim().slice(0, max) || null);
const isId = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{6,64}$/.test(s);
const nowIso = () => new Date().toISOString();

async function equipoExiste(env, num) {
  return !!(await env.DB.prepare('SELECT 1 FROM equipos WHERE num=?').bind(num).first());
}

async function login(req, env) {
  const ip = req.headers.get('cf-connecting-ip') || 'x';
  const since = Date.now() - 15 * 60e3;
  await env.DB.prepare('DELETE FROM intentos WHERE ts < ?').bind(since).run();
  const n = await env.DB.prepare('SELECT COUNT(*) c FROM intentos WHERE ip=?').bind(ip).first();
  if (n.c >= 5) return bad('Demasiados intentos. Espera 15 minutos.', 429);
  let body; try { body = await req.json(); } catch { return bad('Solicitud invalida'); }
  if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET || env.SESSION_SECRET.length < 16) return bad('Falta configurar los secretos en Cloudflare (SESSION_SECRET de 16 caracteres o mas).', 500);
  const pw = String(body?.password || '');
  const viewOk = env.VIEW_PASSWORD && env.VIEW_PASSWORD !== env.ADMIN_PASSWORD; // si son iguales, la de ver se ignora
  const rol = safeEqual(pw, env.ADMIN_PASSWORD) ? 't' : viewOk && safeEqual(pw, env.VIEW_PASSWORD) ? 'v' : null;
  if (!rol) {
    await env.DB.prepare('INSERT INTO intentos(ip,ts) VALUES(?,?)').bind(ip, Date.now()).run();
    return bad('Clave incorrecta', 401);
  }
  const token = await makeToken(env, rol);
  return json({ ok: true }, 200, { 'set-cookie': `mq_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}` });
}

// v0.16: registro de errores. Nunca debe romper la peticion: si falla (o la tabla aun no existe) se ignora.
async function anotarError(env, origen, ruta, detalle, rol, ua) {
  try {
    await env.DB.prepare('INSERT INTO errores(ts,origen,ruta,detalle,rol,ua) VALUES(?,?,?,?,?,?)')
      .bind(nowIso(), origen, str(ruta, 200), str(detalle, 500) || '?', rol || null, str(ua, 160)).run();
    await env.DB.prepare('DELETE FROM errores WHERE ts < ? OR id NOT IN (SELECT id FROM errores ORDER BY id DESC LIMIT ?)')
      .bind(new Date(Date.now() - ERR_DIAS * 864e5).toISOString(), ERR_MAX).run();
  } catch (e) { /* sin tabla o sin base: se ignora */ }
}
async function errorCelular(req, env, rol) {
  const b = await req.json().catch(() => null); if (!b) return bad('Solicitud invalida');
  const v = str(b.version, 10);
  await anotarError(env, 'celular', b.ruta, (v ? 'v' + v + ' · ' : '') + (str(b.detalle, 460) || '?'), rol, req.headers.get('user-agent'));
  return json({ ok: true });
}
async function listarErrores(env) {
  const r = await env.DB.prepare('SELECT ts,origen,ruta,detalle,rol FROM errores ORDER BY id DESC LIMIT 100').all().catch(() => ({ results: [] }));
  return json({ errores: r.results });
}

async function datos(env, rol) {
  const q = (sql) => env.DB.prepare(sql).all().then((r) => r.results);
  const [cuartos, equipos, ec, evaporadores, registros, gas, fotos] = await Promise.all([
    q('SELECT id,nombre FROM cuartos ORDER BY id'),
    // .catch: si aun no se agrego la columna en D1, la lista sigue cargando.
    q('SELECT num,nombre,gas,estado,novedad,pendiente_r422d,gas_destino FROM equipos WHERE retirado IS NULL ORDER BY num')
      .catch(() => q('SELECT num,nombre,gas,estado,novedad,pendiente_r422d FROM equipos WHERE retirado IS NULL ORDER BY num')),
    q('SELECT equipo,cuarto_id FROM equipo_cuartos WHERE equipo IN (SELECT num FROM equipos WHERE retirado IS NULL)'),
    q('SELECT codigo,equipo,cuarto_id,motores FROM evaporadores WHERE equipo IN (SELECT num FROM equipos WHERE retirado IS NULL)'),
    q('SELECT id,equipo,fecha,tipo,descripcion,ejecutado_por,recibido_por,supervisado_por,creado FROM registros WHERE borrado IS NULL ORDER BY fecha DESC, creado DESC'),
    q('SELECT id,equipo,fecha,gas,libras,motivo,registro_id FROM gas WHERE registro_id IS NULL OR registro_id NOT IN (SELECT id FROM registros WHERE borrado IS NOT NULL) ORDER BY fecha DESC'),
    q('SELECT id,equipo,registro_id,kind,creado FROM fotos WHERE registro_id IS NULL OR registro_id NOT IN (SELECT id FROM registros WHERE borrado IS NOT NULL) ORDER BY creado'),
  ]);
  // .catch: si aun no se creo la tabla en D1, la app sigue funcionando.
  const revisiones = (await q('SELECT equipo,estado,nota,recargas FROM revision_gas').catch(() => [])).map((r) => ({ ...r, recargas: JSON.parse(r.recargas) }));
  const borrados = rol === 't' ? await q('SELECT id,equipo,fecha,tipo,descripcion,borrado FROM registros WHERE borrado IS NOT NULL ORDER BY borrado DESC') : [];
  const retirados = rol === 't' ? await q('SELECT num,retirado FROM equipos WHERE retirado IS NOT NULL ORDER BY num') : [];
  return json({ revisiones, retirados, rol, cuartos, equipos, equipo_cuartos: ec, evaporadores, registros, gas, fotos, borrados, servidor: nowIso() });
}

async function guardarRegistro(req, env) {
  const b = await req.json().catch(() => null); if (!b) return bad('Solicitud invalida');
  const num = Number(b.equipo);
  if (!isId(b.id) || !Number.isInteger(num) || !(await equipoExiste(env, num))) return bad('Equipo o id invalido');
  if (!isDate(b.fecha)) return bad('Fecha invalida');
  if (!['preventivo', 'correctivo'].includes(b.tipo)) return bad('Tipo invalido');
  const desc = str(b.descripcion, 2000); if (!desc) return bad('Falta la descripcion');
  const stmts = [env.DB.prepare('INSERT OR IGNORE INTO registros(id,equipo,fecha,tipo,descripcion,ejecutado_por,recibido_por,supervisado_por,creado) VALUES(?,?,?,?,?,?,?,?,?)')
    .bind(b.id, num, b.fecha, b.tipo, desc, str(b.ejecutado_por, 120), str(b.recibido_por, 120), str(b.supervisado_por, 120), nowIso())];
  if (b.gas) {
    const lb = Number(b.gas.libras);
    if (!isId(b.gas.id) || !(lb > 0 && lb <= 500)) return bad('Datos de gas invalidos');
    stmts.push(env.DB.prepare('INSERT OR IGNORE INTO gas(id,equipo,fecha,gas,libras,motivo,registro_id) VALUES(?,?,?,?,?,?,?)')
      .bind(b.gas.id, num, b.fecha, str(b.gas.gas, 20) || 'R407', lb, str(b.gas.motivo, 200), b.id));
  }
  await env.DB.batch(stmts);
  return json({ ok: true });
}

async function registroExiste(env, id) {
  return !!(await env.DB.prepare('SELECT 1 FROM registros WHERE id=? AND borrado IS NULL').bind(id).first());
}

// Corrige un registro ya guardado. b.gas: objeto = poner/cambiar la recarga; null = quitarla; ausente = no tocar.
async function editarRegistro(req, env, id) {
  const b = await req.json().catch(() => null); if (!b) return bad('Solicitud invalida');
  if (!(await registroExiste(env, id))) return bad('El registro ya no existe', 404);
  if (!isDate(b.fecha)) return bad('Fecha invalida');
  if (!['preventivo', 'correctivo'].includes(b.tipo)) return bad('Tipo invalido');
  const desc = str(b.descripcion, 2000); if (!desc) return bad('Falta la descripcion');
  const stmts = [env.DB.prepare('UPDATE registros SET fecha=?, tipo=?, descripcion=?, ejecutado_por=?, recibido_por=?, supervisado_por=? WHERE id=?')
    .bind(b.fecha, b.tipo, desc, str(b.ejecutado_por, 120), str(b.recibido_por, 120), str(b.supervisado_por, 120), id)];
  if (b.gas === null) {
    stmts.push(env.DB.prepare('DELETE FROM gas WHERE registro_id=?').bind(id));
  } else if (b.gas) {
    const lb = Number(b.gas.libras);
    if (!isId(b.gas.id) || !(lb > 0 && lb <= 500)) return bad('Datos de gas invalidos');
    stmts.push(env.DB.prepare('DELETE FROM gas WHERE registro_id=?').bind(id));
    stmts.push(env.DB.prepare('INSERT OR IGNORE INTO gas(id,equipo,fecha,gas,libras,motivo,registro_id) SELECT ?, equipo, ?, ?, ?, ?, id FROM registros WHERE id=?')
      .bind(b.gas.id, b.fecha, str(b.gas.gas, 20) || 'R407', lb, str(b.gas.motivo, 200), id));
  }
  await env.DB.batch(stmts);
  return json({ ok: true });
}

// Borrado recuperable: el registro se oculta (con su gas y sus fotos) pero no se elimina. Se puede reenviar.
async function borrarRegistro(env, id) {
  await env.DB.prepare('UPDATE registros SET borrado=? WHERE id=? AND borrado IS NULL').bind(nowIso(), id).run();
  return json({ ok: true });
}
async function recuperarRegistro(env, id) {
  await env.DB.prepare('UPDATE registros SET borrado=NULL WHERE id=?').bind(id).run();
  return json({ ok: true });
}
// Todo lo guardado (incluye borrados). Las fotos se bajan una por una desde el celular.
async function respaldo(env) {
  const out = { generado: nowIso() };
  for (const t of ['cuartos', 'equipos', 'equipo_cuartos', 'evaporadores', 'registros', 'gas']) out[t] = (await env.DB.prepare('SELECT * FROM ' + t).all()).results;
  out.revision_gas = (await env.DB.prepare('SELECT * FROM revision_gas').all().catch(() => ({ results: [] }))).results;
  out.fotos = (await env.DB.prepare('SELECT id,equipo,registro_id,kind,mime,creado FROM fotos').all()).results;
  return json(out);
}

async function guardarFoto(req, env) {
  const b = await req.json().catch(() => null); if (!b) return bad('Solicitud invalida');
  const num = Number(b.equipo);
  if (!isId(b.id) || !Number.isInteger(num) || !(await equipoExiste(env, num))) return bad('Equipo o id invalido');
  if (!['equipo', 'registro', 'soporte'].includes(b.kind)) return bad('Tipo de foto invalido');
  if (!/^image\/(jpeg|png|webp)$/.test(b.mime || '')) return bad('Formato de imagen no permitido');
  if (typeof b.b64 !== 'string' || b.b64.length > MAX_FOTO_B64 || !/^[A-Za-z0-9+/=]+$/.test(b.b64)) return bad('Imagen demasiado grande o invalida', 413);
  if (b.registro_id && !isId(b.registro_id)) return bad('Registro invalido');
  await env.DB.prepare('INSERT OR IGNORE INTO fotos(id,equipo,registro_id,kind,mime,b64,creado) VALUES(?,?,?,?,?,?,?)')
    .bind(b.id, num, b.registro_id || null, b.kind, b.mime, b.b64, nowIso()).run();
  return json({ ok: true });
}

async function actualizarEquipo(req, env, num) {
  const b = await req.json().catch(() => null); if (!b) return bad('Solicitud invalida');
  if (!(await equipoExiste(env, num))) return bad('Equipo no existe', 404);
  const estado = ['activo', 'fuera_servicio'].includes(b.estado) ? b.estado : null;
  if (!estado) return bad('Estado invalido');
  await env.DB.prepare('UPDATE equipos SET gas=?, estado=?, novedad=?, pendiente_r422d=?, actualizado=? WHERE num=?')
    .bind(str(b.gas, 20), estado, str(b.novedad, 300), b.pendiente_r422d ? 1 : 0, nowIso(), num).run();
  // Un envio guardado con la version anterior no trae destino: no se toca.
  if (b.gas_destino !== undefined) await env.DB.prepare('UPDATE equipos SET gas_destino=? WHERE num=?').bind(b.pendiente_r422d ? str(b.gas_destino, 20) : null, num).run();
  return json({ ok: true });
}

// Resultado de la revision de un equipo con recargas repetidas. Se guarda la ultima.
async function guardarRevision(req, env, num) {
  const b = await req.json().catch(() => null); if (!b) return bad('Solicitud invalida');
  if (!(await equipoExiste(env, num))) return bad('Equipo no existe', 404);
  if (!['revisar', 'confirmada', 'reparada', 'no_es'].includes(b.estado)) return bad('Estado invalido');
  if (!Array.isArray(b.recargas) || b.recargas.length > 100 || !b.recargas.every(isId)) return bad('Datos invalidos');
  await env.DB.prepare('INSERT OR REPLACE INTO revision_gas(equipo,estado,nota,recargas,actualizado) VALUES(?,?,?,?,?)')
    .bind(num, b.estado, str(b.nota, 300), JSON.stringify(b.recargas), nowIso()).run();
  return json({ ok: true });
}

// Crea o cambia un equipo con sus cuartos y evaporadores (todo o nada). cuarto_id 0 = el cuarto nuevo.
async function guardarEquipo(req, env) {
  const b = await req.json().catch(() => null); if (!b) return bad('Solicitud invalida');
  const num = Number(b.num);
  if (!Number.isInteger(num) || num < 1 || num > 999) return bad('El numero de equipo debe estar entre 1 y 999');
  const actual = await env.DB.prepare('SELECT retirado FROM equipos WHERE num=?').bind(num).first();
  if (b.nuevo && actual) return bad(actual.retirado ? `El equipo ${num} esta retirado: recuperalo en "Borrados"` : `El equipo ${num} ya existe`, 409);
  if (!b.nuevo && (!actual || actual.retirado)) return bad('Equipo no existe', 404);
  if (!Array.isArray(b.cuartos) || !Array.isArray(b.evaporadores) || b.evaporadores.length > 40) return bad('Datos invalidos');

  const existentes = (await env.DB.prepare('SELECT id,nombre FROM cuartos').all()).results;
  const ids = new Set(existentes.map((c) => c.id));
  const stmts = [];
  let idNuevo = null;
  const nombre = str(b.cuartoNuevo, 60);
  if (nombre) {
    const igual = existentes.find((c) => c.nombre.toLowerCase() === nombre.toLowerCase());
    idNuevo = igual ? igual.id : Math.max(0, ...ids) + 1;
    if (!igual) stmts.push(env.DB.prepare('INSERT INTO cuartos(id,nombre) VALUES(?,?)').bind(idNuevo, nombre));
    ids.add(idNuevo);
  }
  const cuartoDe = (v) => (Number(v) === 0 ? idNuevo : Number(v));
  const cuartos = new Set(b.cuartos.map(cuartoDe));
  if (idNuevo) cuartos.add(idNuevo);
  const evs = [], codigos = new Set();
  for (const e of b.evaporadores) {
    const codigo = String(e?.codigo ?? '').trim().toUpperCase();
    const cuarto = cuartoDe(e?.cuarto_id);
    const motores = e?.motores === '' || e?.motores == null ? null : Number(e.motores);
    if (!/^[A-Z0-9-]{1,12}$/.test(codigo)) return bad('Codigo de evaporador invalido (letras, numeros y guion)');
    if (codigos.has(codigo)) return bad(`El evaporador ${codigo} esta repetido`);
    if (motores !== null && !(Number.isInteger(motores) && motores >= 0 && motores <= 20)) return bad(`Motores invalidos en ${codigo}`);
    const otro = await env.DB.prepare('SELECT equipo FROM evaporadores WHERE codigo=? AND equipo<>?').bind(codigo, num).first();
    if (otro) return bad(`El evaporador ${codigo} ya lo tiene el equipo ${otro.equipo}`, 409);
    codigos.add(codigo); cuartos.add(cuarto); evs.push([codigo, cuarto, motores]);
  }
  if (!cuartos.size) return bad('Marca al menos un cuarto');
  if ([...cuartos].some((c) => !ids.has(c))) return bad('Cuarto invalido');

  const gas = str(b.gas, 20);
  stmts.push(actual
    ? env.DB.prepare('UPDATE equipos SET gas=?, actualizado=? WHERE num=?').bind(gas, nowIso(), num)
    : env.DB.prepare('INSERT INTO equipos(num,nombre,gas,actualizado) VALUES(?,?,?,?)').bind(num, 'Equipo ' + num, gas, nowIso()));
  stmts.push(env.DB.prepare('DELETE FROM equipo_cuartos WHERE equipo=?').bind(num));
  for (const c of cuartos) stmts.push(env.DB.prepare('INSERT INTO equipo_cuartos(equipo,cuarto_id) VALUES(?,?)').bind(num, c));
  stmts.push(env.DB.prepare('DELETE FROM evaporadores WHERE equipo=?').bind(num));
  for (const [codigo, c, m] of evs) stmts.push(env.DB.prepare('INSERT INTO evaporadores(codigo,equipo,cuarto_id,motores) VALUES(?,?,?,?)').bind(codigo, num, c, m));
  await env.DB.batch(stmts);
  return json({ ok: true });
}
// Retirar oculta el equipo sin borrar su historial; se puede recuperar.
async function retirarEquipo(env, num, retirar) {
  if (!(await equipoExiste(env, num))) return bad('Equipo no existe', 404);
  await env.DB.prepare('UPDATE equipos SET retirado=? WHERE num=?').bind(retirar ? nowIso() : null, num).run();
  return json({ ok: true });
}

async function verFoto(env, id) {
  const f = await env.DB.prepare('SELECT mime,b64 FROM fotos WHERE id=?').bind(id).first();
  if (!f) return new Response('No existe', { status: 404 });
  const bin = Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0));
  return new Response(bin, { headers: { 'content-type': f.mime, 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=31536000, immutable' } });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    let rol = null;
    try {
      const p = url.pathname, m = req.method;
      if (p === '/api/login' && m === 'POST') return await login(req, env);
      if (p === '/api/logout' && m === 'POST') return json({ ok: true }, 200, { 'set-cookie': 'mq_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' });
      rol = await sesionRol(env, getCookie(req, 'mq_session'));
      if (!rol) return bad('No autorizado', 401);
      if (p === '/api/error' && m === 'POST') return await errorCelular(req, env, rol); // tambien la clave de solo ver
      if (rol !== 't' && m !== 'GET') return bad('Esta clave es solo para ver', 403);
      if (p === '/api/datos' && m === 'GET') return await datos(env, rol);
      if (p === '/api/respaldo' && m === 'GET') return rol === 't' ? await respaldo(env) : bad('Esta clave es solo para ver', 403);
      if (p === '/api/errores' && m === 'GET') return rol === 't' ? await listarErrores(env) : bad('Esta clave es solo para ver', 403);
      if (p === '/api/registro' && m === 'POST') return await guardarRegistro(req, env);
      if (p === '/api/foto' && m === 'POST') return await guardarFoto(req, env);
      let mm;
      if ((mm = p.match(/^\/api\/registro\/([A-Za-z0-9_-]{6,64})\/editar$/)) && m === 'POST') return await editarRegistro(req, env, mm[1]);
      if ((mm = p.match(/^\/api\/registro\/([A-Za-z0-9_-]{6,64})\/borrar$/)) && m === 'POST') return await borrarRegistro(env, mm[1]);
      if ((mm = p.match(/^\/api\/registro\/([A-Za-z0-9_-]{6,64})\/recuperar$/)) && m === 'POST') return await recuperarRegistro(env, mm[1]);
      if (p === '/api/admin/equipo' && m === 'POST') return await guardarEquipo(req, env);
      if ((mm = p.match(/^\/api\/admin\/equipo\/(\d{1,3})\/(retirar|recuperar)$/)) && m === 'POST') return await retirarEquipo(env, Number(mm[1]), mm[2] === 'retirar');
      if ((mm = p.match(/^\/api\/foto\/([A-Za-z0-9_-]{6,64})$/)) && m === 'GET') return await verFoto(env, mm[1]);
      if ((mm = p.match(/^\/api\/equipo\/(\d{1,3})$/)) && m === 'POST') return await actualizarEquipo(req, env, Number(mm[1]));
      if ((mm = p.match(/^\/api\/equipo\/(\d{1,3})\/revision$/)) && m === 'POST') return await guardarRevision(req, env, Number(mm[1]));
      return bad('No encontrado', 404);
    } catch (e) {
      await anotarError(env, 'servidor', req.method + ' ' + url.pathname, e?.message || e, rol, req.headers.get('user-agent'));
      return bad('Error del servidor', 500);
    }
  },
};
