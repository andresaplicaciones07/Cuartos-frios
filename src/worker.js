// API de la app de mantenimiento con QR v0.2 (Cloudflare Workers + D1).
// Todas las escrituras son idempotentes (el id lo genera el celular) para poder reenviar sin duplicar.
const SESSION_DAYS = 60;
const MAX_FOTO_B64 = 900000; // ~650 KB de imagen; el celular la comprime antes
const te = new TextEncoder();

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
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
async function makeToken(env) {
  const exp = Date.now() + SESSION_DAYS * 864e5;
  return `${exp}.${await hmac(env.SESSION_SECRET, 'sess:' + exp)}`;
}
async function validToken(env, token) {
  if (!token || !env.SESSION_SECRET) return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return safeEqual(sig, await hmac(env.SESSION_SECRET, 'sess:' + exp));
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
  if (n.c >= 8) return bad('Demasiados intentos. Espera 15 minutos.', 429);
  let body; try { body = await req.json(); } catch { return bad('Solicitud invalida'); }
  if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET) return bad('Falta configurar los secretos en Cloudflare.', 500);
  const ok = safeEqual(String(body.password || ''), env.ADMIN_PASSWORD);
  if (!ok) {
    await env.DB.prepare('INSERT INTO intentos(ip,ts) VALUES(?,?)').bind(ip, Date.now()).run();
    return bad('Clave incorrecta', 401);
  }
  const token = await makeToken(env);
  return json({ ok: true }, 200, { 'set-cookie': `mq_session=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}` });
}

async function datos(env) {
  const q = (sql) => env.DB.prepare(sql).all().then((r) => r.results);
  const [cuartos, equipos, ec, evaporadores, registros, gas, fotos] = await Promise.all([
    q('SELECT id,nombre FROM cuartos ORDER BY id'),
    q('SELECT num,nombre,gas,estado,novedad,pendiente_r422d FROM equipos ORDER BY num'),
    q('SELECT equipo,cuarto_id FROM equipo_cuartos'),
    q('SELECT codigo,equipo,cuarto_id,motores FROM evaporadores'),
    q('SELECT id,equipo,fecha,tipo,descripcion,ejecutado_por,recibido_por,supervisado_por,creado FROM registros ORDER BY fecha DESC, creado DESC'),
    q('SELECT id,equipo,fecha,gas,libras,motivo,registro_id FROM gas ORDER BY fecha DESC'),
    q('SELECT id,equipo,registro_id,kind,creado FROM fotos ORDER BY creado'),
  ]);
  return json({ cuartos, equipos, equipo_cuartos: ec, evaporadores, registros, gas, fotos, servidor: nowIso() });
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
  return !!(await env.DB.prepare('SELECT 1 FROM registros WHERE id=?').bind(id).first());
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

// Borra un registro con su recarga de gas y sus fotos. Si ya no existe, tambien responde ok (se puede reenviar).
async function borrarRegistro(env, id) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM fotos WHERE registro_id=?').bind(id),
    env.DB.prepare('DELETE FROM gas WHERE registro_id=?').bind(id),
    env.DB.prepare('DELETE FROM registros WHERE id=?').bind(id),
  ]);
  return json({ ok: true });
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
  return json({ ok: true });
}

async function verFoto(env, id) {
  const f = await env.DB.prepare('SELECT mime,b64 FROM fotos WHERE id=?').bind(id).first();
  if (!f) return new Response('No existe', { status: 404 });
  const bin = Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0));
  return new Response(bin, { headers: { 'content-type': f.mime, 'cache-control': 'private, max-age=31536000, immutable' } });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    try {
      const p = url.pathname, m = req.method;
      if (p === '/api/login' && m === 'POST') return await login(req, env);
      if (p === '/api/logout' && m === 'POST') return json({ ok: true }, 200, { 'set-cookie': 'mq_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0' });
      if (!(await validToken(env, getCookie(req, 'mq_session')))) return bad('No autorizado', 401);
      if (p === '/api/datos' && m === 'GET') return await datos(env);
      if (p === '/api/registro' && m === 'POST') return await guardarRegistro(req, env);
      if (p === '/api/foto' && m === 'POST') return await guardarFoto(req, env);
      let mm;
      if ((mm = p.match(/^\/api\/registro\/([A-Za-z0-9_-]{6,64})\/editar$/)) && m === 'POST') return await editarRegistro(req, env, mm[1]);
      if ((mm = p.match(/^\/api\/registro\/([A-Za-z0-9_-]{6,64})\/borrar$/)) && m === 'POST') return await borrarRegistro(env, mm[1]);
      if ((mm = p.match(/^\/api\/foto\/([A-Za-z0-9_-]{6,64})$/)) && m === 'GET') return await verFoto(env, mm[1]);
      if ((mm = p.match(/^\/api\/equipo\/(\d{1,3})$/)) && m === 'POST') return await actualizarEquipo(req, env, Number(mm[1]));
      return bad('No encontrado', 404);
    } catch (e) {
      return bad('Error del servidor', 500);
    }
  },
};
