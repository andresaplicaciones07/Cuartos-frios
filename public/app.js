'use strict';
// App de mantenimiento con QR v0.8 — funciona sin internet: datos en IndexedDB y cola de envios pendientes.
const CFG = { version: '0.16.1', baseUrl: 'https://cuartos-frios.andresapps.com', whatsapp: '573104721041', fugaAtencion: 2, fugaAlto: 3, diasFuga: 365, fotoMax: 1000, diasPrev: 30, diasAviso: 7 }; // whatsapp: numero que recibe los avisos de falla (con indicativo 57, sin +). Hoy es el de pruebas: cambiarlo aqui. // diasPrev/diasAviso: SUPUESTO por confirmar (cada cuantos dias toca preventivo y con cuantos de aviso)
const $ = (s, r = document) => r.querySelector(s);
const app = $('#app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hoy = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' });
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id' + Date.now() + Math.random().toString(36).slice(2, 10));
const fmtFecha = (f) => { const [y, m, d] = (f || '').split('-'); return d ? `${d}/${m}/${y}` : ''; };

// ---------- IndexedDB ----------
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('mq', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('cola', { keyPath: 'qid' }); };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
const tx = async (store, mode, fn) => { const db = await dbp; return new Promise((res, rej) => { const t = db.transaction(store, mode); const out = fn(t.objectStore(store)); t.oncomplete = () => res(out.result); t.onerror = () => rej(t.error); }); };
const kvGet = (k) => tx('kv', 'readonly', (s) => s.get(k));
const kvSet = (k, v) => tx('kv', 'readwrite', (s) => s.put(v, k));
const colaAll = async () => (await tx('cola', 'readonly', (s) => s.getAll())).sort((a, b) => a.orden - b.orden);
const colaPut = (it) => tx('cola', 'readwrite', (s) => s.put(it));
const colaDel = (qid) => tx('cola', 'readwrite', (s) => s.delete(qid));

// ---------- Estado ----------
let D = null;           // datos del servidor (ultima copia)
let Q = [];             // cola pendiente
let online = navigator.onLine;
let sesion = true;
let sincronizando = false;
let aviso = '';
let enviado = false;    // pinta verde despues de vaciar la cola
let sincronizado = false; // ya se bajaron los datos del servidor en esta apertura
let borradorRev = null; // revision de gas sin guardar: un refresco no la borra
let lote = { fecha: '', desc: 'Mantenimiento preventivo', ejec: '', rec: '', sup: '', cuarto: '', sel: new Set() };

async function cargarLocal() { D = await kvGet('datos'); Q = await colaAll(); }

// Tiempo máximo por petición: con señal mala (conectado pero sin datos) el celular puede esperar minutos sin responder.
async function api(path, opts = {}) {
  const { timeout = 20000, ...o } = opts;
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(path, { credentials: 'same-origin', ...o, signal: ctl.signal, headers: { 'content-type': 'application/json', ...(o.headers || {}) } });
    if (r.status === 401) { sesion = false; throw Object.assign(new Error('401'), { auth: true }); }
    return r;
  } finally { clearTimeout(t); }
}

// v0.16: avisa al servidor de los fallos que pasan en el celular (máx. 5 por apertura; sin señal no se envía).
let nErr = 0;
function reportarError(detalle) {
  try {
    if (nErr >= 5 || !navigator.onLine || !sesion) return;
    nErr++;
    fetch('/api/error', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, keepalive: true,
      body: JSON.stringify({ ruta: location.hash.slice(0, 200), detalle: String(detalle).slice(0, 500), version: CFG.version }) }).catch(() => {});
  } catch (e) { /* nunca debe romper la app */ }
}
window.addEventListener('error', (e) => reportarError((e.message || 'error') + (e.filename ? ' @' + e.filename.split('/').pop() + ':' + e.lineno : '')));
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason; const m = String(r?.message || r || '');
  if (r?.auth || r?.name === 'AbortError' || /Failed to fetch|NetworkError|Load failed/i.test(m)) return; // mala señal: no es un fallo de la app
  reportarError('promesa: ' + m);
});

async function descargar() {
  try {
    const r = await api('/api/datos');
    if (!r.ok) throw new Error('http ' + r.status);
    D = await r.json(); sesion = true; online = true; sincronizado = true;
    await kvSet('datos', D);
    precargarFotos();
    return true;
  } catch (e) { if (!e.auth) online = false; return false; }
}
let precargando = false;
async function precargarFotos() {
  // Descarga las fotos de equipos para verlas sin internet (el service worker las guarda).
  // Solo 3 a la vez y solo las que faltan, para no tapar las peticiones importantes con señal mala.
  if (precargando || !('caches' in window)) return;
  precargando = true;
  try {
    const urls = (D.fotos || []).slice(-150).map((f) => '/api/foto/' + f.id); let i = 0;
    const w = async () => { while (i < urls.length && navigator.onLine) { const u = urls[i++]; if (await caches.match(u)) continue; await fetch(u).catch(() => {}); } };
    await Promise.all([w(), w(), w()]);
  } finally { precargando = false; }
}

// ---------- Cola de envios ----------
async function encolar(kind, payload) {
  const it = { qid: uid(), kind, payload, orden: Date.now() + Q.length, error: null };
  await colaPut(it); Q.push(it); enviado = false; pintarEstado();
  sincronizar();
}
const ORDEN = { registro: 0, foto: 1, equipo: 2, regedit: 3, regdel: 4, regrec: 5, revision: 6 };
const urlDe = (it) => ({ registro: '/api/registro', foto: '/api/foto', equipo: '/api/equipo/' + it.payload.num, revision: '/api/equipo/' + it.payload.num + '/revision',
  regedit: '/api/registro/' + it.payload.id + '/editar', regdel: '/api/registro/' + it.payload.id + '/borrar', regrec: '/api/registro/' + it.payload.id + '/recuperar' }[it.kind]);
const colaQuitar = async (fn) => { for (const it of Q.filter(fn)) await colaDel(it.qid); Q = Q.filter((x) => !fn(x)); };
async function sincronizar() {
  if (sincronizando || !Q.length || !navigator.onLine) return;
  sincronizando = true; pintarEstado();
  let enviados = 0, sinRed = false;
  try {
    // Se repite por si entraron registros nuevos mientras se enviaba.
    while (!sinRed) {
      const items = [...Q].filter((i) => !i.error).sort((a, b) => ORDEN[a.kind] - ORDEN[b.kind] || a.orden - b.orden);
      if (!items.length) break;
      for (const it of items) {
        const url = urlDe(it);
        let r;
        try { r = await api(url, { method: 'POST', body: JSON.stringify(it.payload), timeout: it.kind === 'foto' ? 60000 : 30000 }); }
        catch (e) { if (e.auth) { render(); } sinRed = true; break; }
        if (r.ok) { await colaDel(it.qid); Q = Q.filter((x) => x.qid !== it.qid); enviados++; pintarEstado(); }
        else if (r.status >= 400 && r.status < 500) { it.error = (await r.json().catch(() => ({}))).error || 'Rechazado'; await colaPut(it); reportarError('envío rechazado (' + it.kind + '): ' + it.error); }
        else { sinRed = true; break; }
      }
    }
    if (!Q.some((i) => !i.error)) await descargar();
  } finally { sincronizando = false; }
  if (enviados && !Q.length) enviado = true;
  pintarEstado(); refrescar();
}
// Redibuja la pantalla, menos en los formularios: asi no se borra lo que la persona esta escribiendo.
function refrescar() {
  if (sesion && D && /^#\/(lote|respaldo|admin|e\/\d+\/(nuevo|falla|r\/))/.test(location.hash) && $('#app').children.length) return;
  render();
}

// ---------- Datos combinados (servidor + pendientes) ----------
function vista() {
  const v = { cuartos: D.cuartos, equipos: D.equipos.map((e) => ({ ...e })), ec: D.equipo_cuartos, evap: D.evaporadores, registros: D.registros.map((r) => ({ ...r })), gas: D.gas.map((g) => ({ ...g })), fotos: [...D.fotos], revisiones: (D.revisiones || []).map((r) => ({ ...r })) };
  const pend = new Set();
  for (const it of Q) {
    const p = it.payload;
    if (it.kind === 'registro') {
      v.registros.unshift({ id: p.id, equipo: p.equipo, fecha: p.fecha, tipo: p.tipo, descripcion: p.descripcion, ejecutado_por: p.ejecutado_por, recibido_por: p.recibido_por, supervisado_por: p.supervisado_por, creado: '9', pendiente: true });
      if (p.gas) v.gas.unshift({ id: p.gas.id, equipo: p.equipo, fecha: p.fecha, gas: p.gas.gas, libras: Number(p.gas.libras), motivo: p.gas.motivo, registro_id: p.id, pendiente: true });
    } else if (it.kind === 'foto') {
      v.fotos.push({ id: p.id, equipo: p.equipo, registro_id: p.registro_id, kind: p.kind, creado: '9', local: 'data:' + p.mime + ';base64,' + p.b64 });
    } else if (it.kind === 'equipo') {
      const e = v.equipos.find((x) => x.num === p.num); if (e) { Object.assign(e, { gas: p.gas, estado: p.estado, novedad: p.novedad, pendiente_r422d: p.pendiente_r422d ? 1 : 0 }); if (p.gas_destino !== undefined) e.gas_destino = p.gas_destino; }
      pend.add(p.num);
    } else if (it.kind === 'revision') {
      v.revisiones = v.revisiones.filter((x) => x.equipo !== p.num);
      v.revisiones.push({ equipo: p.num, estado: p.estado, nota: p.nota, recargas: p.recargas, pendiente: true });
      pend.add(p.num);
    } else if (it.kind === 'regedit') {
      const r = v.registros.find((x) => x.id === p.id);
      if (r) Object.assign(r, { fecha: p.fecha, tipo: p.tipo, descripcion: p.descripcion, ejecutado_por: p.ejecutado_por, recibido_por: p.recibido_por, supervisado_por: p.supervisado_por, pendiente: true });
      v.gas = v.gas.filter((g) => g.registro_id !== p.id);
      if (p.gas) v.gas.unshift({ id: p.gas.id, equipo: p.equipo, fecha: p.fecha, gas: p.gas.gas, libras: Number(p.gas.libras), motivo: p.gas.motivo, registro_id: p.id, pendiente: true });
    } else if (it.kind === 'regdel') {
      v.registros = v.registros.filter((x) => x.id !== p.id);
      v.gas = v.gas.filter((g) => g.registro_id !== p.id);
      v.fotos = v.fotos.filter((f) => f.registro_id !== p.id);
    }
  }
  v.pendEquipos = pend;
  v.registros.sort((a, b) => (a.fecha < b.fecha ? 1 : a.fecha > b.fecha ? -1 : (a.creado < b.creado ? 1 : -1)));
  return v;
}
const cuartosDe = (v, n) => v.ec.filter((x) => x.equipo === n).map((x) => v.cuartos.find((c) => c.id === x.cuarto_id)?.nombre).filter(Boolean);
function infoGas(v, n) {
  const lim = new Date(Date.now() - CFG.diasFuga * 864e5).toISOString().slice(0, 10);
  const rec = v.gas.filter((g) => g.equipo === n && g.fecha >= lim);
  const lb = rec.reduce((s, g) => s + Number(g.libras), 0);
  // La app solo cuenta recargas: si hay fuga o no, lo dice el tecnico. Una recarga nueva vuelve a "por revisar".
  const rev = (v.revisiones || []).find((x) => x.equipo === n);
  const vale = !!rev && rec.every((g) => rev.recargas.includes(g.id));
  const estado = vale ? rev.estado : 'revisar';
  const aviso = rec.length >= CFG.fugaAtencion || estado === 'confirmada';
  const nivel = estado === 'confirmada' ? 'alto' : aviso && estado === 'revisar' ? 'atencion' : 'ok';
  return { n: rec.length, lb, nivel, aviso, estado, rev, vale, ids: rec.map((g) => g.id) };
}
// Cronograma: el proximo preventivo toca diasPrev dias despues del ultimo preventivo registrado.
function infoPrev(v, n) {
  const e = v.equipos.find((x) => x.num === n);
  if (!e || e.estado === 'fuera_servicio') return { nivel: 'na' };
  const fechas = v.registros.filter((r) => r.equipo === n && r.tipo === 'preventivo').map((r) => r.fecha).sort();
  if (!fechas.length) return { nivel: 'sin' };
  const ultimo = fechas[fechas.length - 1];
  const dias = Math.round((Date.parse(hoy()) - Date.parse(ultimo)) / 864e5);
  const proximo = new Date(Date.parse(ultimo) + CFG.diasPrev * 864e5).toISOString().slice(0, 10);
  const faltan = CFG.diasPrev - dias;
  const nivel = faltan < 0 ? 'vencido' : faltan <= CFG.diasAviso ? 'proximo' : 'ok';
  return { nivel, ultimo, proximo, dias, faltan };
}
const badgePrev = (p) => p.nivel === 'vencido' ? '<span class="badge b-bad">Preventivo vencido hace ' + (-p.faltan) + ' d</span>' : p.nivel === 'proximo' ? '<span class="badge b-warn">Preventivo en ' + p.faltan + ' d</span>' : p.nivel === 'sin' ? '<span class="badge">Sin preventivo registrado</span>' : '';
const REV = { revisar: 'Por revisar', confirmada: 'Fuga confirmada', reparada: 'Fuga reparada', no_es: 'No es fuga' };
const badgeFuga = (g) => !g.aviso ? '' : g.estado === 'confirmada' ? '<span class="badge b-bad">Fuga confirmada</span>' : g.estado === 'revisar' ? '<span class="badge b-warn">' + g.n + ' recargas en 12 meses · por revisar</span>' : '<span class="badge b-ok">' + REV[g.estado] + '</span>';
// v0.10: iconos propios (trazo, heredan el color del texto)
const ICO = {
  copo: '<path d="M12 2v20M4 7l16 10M20 7L4 17M9.5 3.8L12 6l2.5-2.2M9.5 20.2L12 18l2.5 2.2"/>',
  fan: '<g fill="currentColor" fill-opacity=".15"><ellipse cx="12" cy="6.3" rx="2.5" ry="4.2"/><ellipse cx="12" cy="6.3" rx="2.5" ry="4.2" transform="rotate(120 12 12)"/><ellipse cx="12" cy="6.3" rx="2.5" ry="4.2" transform="rotate(240 12 12)"/></g><circle cx="12" cy="12" r="1.4" fill="currentColor"/>',
  gas: '<rect x="7" y="7" width="10" height="14" rx="3"/><path d="M10 7V4h4v3M7 12h10"/>',
  llave: '<path d="M21 7.5a4.5 4.5 0 0 1-6 4.2L7 19.7a2 2 0 0 1-2.8-2.8l8-8A4.5 4.5 0 0 1 16.5 3l-3 3 2.5 2.5z"/>',
  alerta: '<path d="M12 3L2 20h20L12 3z"/><path d="M12 10v4M12 17v.5"/>',
  cuarto: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M4 9h16M15 12v3M8 6h.01"/>',
  cal: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  qr: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><path d="M14 14h3v3M21 14v.01M14 21h3M21 17v4"/>',
  check: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l3 3 5-6"/>',
  lista: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  lupa: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>',
  reloj: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  apagado: '<path d="M12 3v9M7 6a8 8 0 1 0 10 0"/>',
  nube: '<path d="M7 18a4 4 0 0 1-.5-8A6 6 0 0 1 18 9a4.5 4.5 0 0 1 0 9z"/><path d="M12 16v-5M9.5 13.5L12 11l2.5 2.5"/>',
  cambio: '<path d="M4 12a8 8 0 0 1 14-5l2 2M20 4v5h-5M20 12a8 8 0 0 1-14 5l-2-2M4 20v-5h5"/>'
};
const ic = (n, s = 20) => `<svg class="ic" viewBox="0 0 24 24" width="${s}" height="${s}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICO[n]}</svg>`;
$('#nav').innerHTML = [['#/', 'fan', 'Equipos'], ['#/cronograma', 'cal', 'Cronograma'], ['#/qr', 'qr', 'QR'], ['#/pendientes', 'nube', 'Pendientes']].map(([h, i, t]) => `<a href="${h}" ${i === 'nube' ? 'class="solo-tec" hidden' : ''}><span class="pil">${ic(i, 24)}${i === 'nube' ? '<b id="npend" hidden></b>' : ''}</span><span>${t}</span></a>`).join('');
const txtEstado = { bad: 'Atención', warn: 'Revisar', ice: 'Cambio de gas', ok: 'En servicio' };
// v0.9: color de estado del equipo (franja de la tarjeta) y barra de recargas de gas
const estadoEq = (e, g, p) => e.estado === 'fuera_servicio' || g.nivel === 'alto' || p.nivel === 'vencido' ? 'bad'
  : g.nivel === 'atencion' || p.nivel === 'proximo' ? 'warn' : e.pendiente_r422d ? 'ice' : 'ok';
const GASES = ['R407C', 'R422D', 'R507'];
const destino = (e) => e.gas_destino || 'Por definir';
const badgeCambio = (e) => !e.pendiente_r422d ? '' : '<span class="badge b-pend">' + (e.gas_destino ? 'Cambio: ' + esc(e.gas || '?') + ' → ' + esc(e.gas_destino) : 'Cambio de gas: por definir') + '</span>';
const gasBar = (g) => `<div class="gasbar ${g.nivel}" aria-label="${g.n} recargas en 12 meses">${[0, 1, 2].map((i) => `<i class="${i < g.n ? 'f' : ''}"></i>`).join('')}</div>`;
const fotoSrc = (f) => f.local || '/api/foto/' + f.id;
const soloVer = () => D?.rol === 'v';

// ---------- Pantallas ----------
let filtro = { q: '', cuarto: '', destino: '', chips: new Set() };

function pintarEstado() {
  const el = $('#estado'); const n = Q.length; const err = Q.filter((i) => i.error).length;
  const np = $('#npend'); if (np) { np.hidden = !n; np.textContent = n > 99 ? '99+' : n; np.classList.toggle('err', !!err); }
  el.className = 'estado' + (!online ? ' off' : n ? ' pend' : enviado ? ' ok' : '');
  if (online && sincronizando && n > err) el.textContent = `Enviando… ${n - err}`;
  else el.textContent = (!online ? 'Sin conexión' : 'En línea') + (n ? ` · ${n} por enviar${err ? ' (' + err + ' con error)' : ''}` : online && sincronizado ? ' · Sincronizado ✓' : '');
}

function vLogin() {
  app.innerHTML = `<div class="login-hero"><span class="gira-lento">${ic('copo', 64)}</span><h1>Mantenimiento QR</h1><p>Hoja de vida de equipos de refrigeración</p></div><div class="card"><label for="pw">Clave de la aplicación</label><input id="pw" type="password" autocomplete="current-password"><div id="lerr" class="msg err" hidden></div><p><button class="btn full" id="entrar">Entrar</button></p><p class="mut">Necesitas internet para ingresar la primera vez. Después la sesión dura 60 días aunque no haya señal.</p></div>`;
  const go = async () => {
    const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: $('#pw').value }) }).catch(() => null);
    const e = $('#lerr'); e.hidden = false;
    if (!r) { e.textContent = 'Sin conexión. Busca señal e intenta de nuevo.'; return; }
    if (!r.ok) { e.textContent = (await r.json().catch(() => ({}))).error || 'Error'; return; }
    sesion = true; await descargar(); sincronizar(); render();
  };
  $('#entrar').onclick = go; $('#pw').onkeydown = (e) => { if (e.key === 'Enter') go(); };
}

function vLista() {
  const v = vista();
  const lista = v.equipos.filter((e) => {
    const cs = cuartosDe(v, e.num); const g = infoGas(v, e.num);
    if (filtro.q && !(String(e.num) === filtro.q.trim() || (String(e.num).startsWith(filtro.q.trim()) && /^\d+$/.test(filtro.q.trim())) || cs.join(' ').toLowerCase().includes(filtro.q.toLowerCase()))) return false;
    if (filtro.cuarto && !v.ec.some((x) => x.equipo === e.num && String(x.cuarto_id) === filtro.cuarto)) return false;
    if (filtro.chips.has('fuera') && e.estado !== 'fuera_servicio') return false;
    if (filtro.chips.has('r422') && (!e.pendiente_r422d || (filtro.destino && destino(e) !== filtro.destino))) return false;
    if (filtro.chips.has('venc') && infoPrev(v, e.num).nivel !== 'vencido') return false;
    if (filtro.chips.has('sinprev') && infoPrev(v, e.num).nivel !== 'sin') return false;
    return true;
  });
  const cuenta = (f) => v.equipos.filter(f).length;
  const kpi = (cls, ico, n, t, k) => {
    const on = k ? filtro.chips.has(k) : !filtro.chips.size;
    return `<button class="kpi ${n ? cls : 'k-cero'} ${on ? 'on' : ''}" data-chip="${k}" aria-pressed="${on}"><span class="kico">${ic(ico, 20)}</span><b>${n}</b><span>${t}</span></button>`;
  };
  app.innerHTML = `<div class="kpis">${kpi('k-ok', 'copo', v.equipos.length, 'Todos los equipos', '')}${kpi('k-bad', 'apagado', cuenta((e) => e.estado === 'fuera_servicio'), 'Fuera de servicio', 'fuera')}${kpi('k-bad', 'alerta', cuenta((e) => infoPrev(v, e.num).nivel === 'vencido'), 'Preventivo vencido', 'venc')}${kpi('k-ice', 'reloj', cuenta((e) => infoPrev(v, e.num).nivel === 'sin'), 'Sin preventivo', 'sinprev')}${kpi('k-pend', 'cambio', cuenta((e) => e.pendiente_r422d), 'Cambio de gas', 'r422')}</div>
  ${filtro.chips.has('r422') ? subfiltro(v) : ''}
  <h1>${ic('fan', 24)} Equipos <span class="mut">(${lista.length} de ${v.equipos.length})</span></h1>
  <div class="busca"><div class="campo">${ic('lupa', 20)}<input type="search" id="q" placeholder="Buscar equipo o cuarto" value="${esc(filtro.q)}" inputmode="search" aria-label="Buscar equipo o cuarto"></div>
  <select id="fc" aria-label="Cuarto"><option value="">Todos los cuartos</option>${v.cuartos.map((c) => `<option value="${c.id}" ${String(c.id) === filtro.cuarto ? 'selected' : ''}>${esc(c.nombre)}</option>`).join('')}</select></div>
  ${soloVer() ? '' : '<div class="row acciones"><a class="btn sec" href="#/admin">+ Equipo nuevo</a><a class="btn" href="#/lote">Preventivos en lote</a></div>'}
  <div class="lista">${lista.map((e) => { const g = infoGas(v, e.num); const cs = cuartosDe(v, e.num); const p = infoPrev(v, e.num); const nev = v.evap.filter((x) => x.equipo === e.num).length;
    return `<a class="card eq est-${estadoEq(e, g, p)}" href="#/e/${e.num}"><span class="eqic">${ic('fan', 24)}</span><div class="eqb"><b>Equipo ${e.num}</b><div class="mut">${esc(cs.join(' · '))}</div><div class="mut">Gas: ${esc(e.gas || 'sin definir')} · ${nev} evaporador${nev === 1 ? '' : 'es'}</div>${e.estado === 'fuera_servicio' ? '<span class="badge b-bad">Fuera de servicio</span>' : '<span class="badge b-ok">En servicio</span>'}${badgeCambio(e)}${badgeFuga(g)}${p.nivel === 'ok' ? '<span class="badge b-ok">Preventivo al día (' + p.faltan + ' d)</span>' : badgePrev(p)}${v.pendEquipos.has(e.num) ? '<span class="badge b-pend">Cambio por enviar</span>' : ''}${g.n ? '<div class="recg"><span class="mut">Recargas de gas: ' + g.n + '</span>' + gasBar(g) + '</div>' : ''}</div></a>`; }).join('') || '<p class="mut">Sin resultados.</p>'}</div>`;
  $('#q').oninput = (e) => { filtro.q = e.target.value; const p = e.target.selectionStart; vLista(); const n = $('#q'); n.focus(); n.setSelectionRange(p, p); };
  $('#fc').onchange = (e) => { filtro.cuarto = e.target.value; vLista(); };
  app.querySelectorAll('[data-chip]').forEach((b) => b.onclick = () => { const k = b.dataset.chip; if (!k) filtro.chips.clear(); else filtro.chips.has(k) ? filtro.chips.delete(k) : filtro.chips.add(k); if (!filtro.chips.has('r422')) filtro.destino = ''; vLista(); });
  app.querySelectorAll('[data-destino]').forEach((b) => b.onclick = () => { filtro.destino = b.dataset.destino; vLista(); });
}

function tarjetaRev(n, g, ver) {
  if (!g.aviso && !(g.rev && g.vale && g.n)) return '';
  const b = borradorRev?.num === n ? borradorRev : { num: n, estado: g.estado, nota: g.vale ? g.rev.nota || '' : '' };
  const nueva = g.rev && !g.vale ? `<p class="mut">Hubo una recarga después de la última revisión (${REV[g.rev.estado]}${g.rev.nota ? ': ' + esc(g.rev.nota) : ''}).</p>` : '';
  const cab = `<div class="card" id="rev">${badgeFuga(g) || '<span class="badge b-ok">' + REV[g.estado] + '</span>'}${g.rev?.pendiente ? '<span class="badge b-pend">por enviar</span>' : ''}${nueva}`;
  if (ver) return cab + (g.vale && g.rev.nota ? `<p>${esc(g.rev.nota)}</p>` : '') + '</div>';
  return cab + `<label for="rest">Resultado de la revisión</label><select id="rest">${Object.entries(REV).map(([k, t]) => `<option value="${k}" ${k === b.estado ? 'selected' : ''}>${t}</option>`).join('')}</select>
    <label for="rnota">Nota</label><input id="rnota" type="text" maxlength="300" value="${esc(b.nota)}" placeholder="Ej: válvula cambiada"><p><button class="btn full" id="rsave">Guardar revisión</button></p></div>`;
}

function subfiltro(v) {
  const n = {}; v.equipos.filter((e) => e.pendiente_r422d).forEach((e) => { n[destino(e)] = (n[destino(e)] || 0) + 1; });
  const b = (val, t) => `<button class="chip ${filtro.destino === val ? 'on' : ''}" data-destino="${esc(val)}" aria-pressed="${filtro.destino === val}">${esc(t)}</button>`;
  return `<div class="chips">${b('', 'Todos los cambios')}${Object.keys(n).sort().map((k) => b(k, k + ' (' + n[k] + ')')).join('')}</div>`;
}

function vFicha(n) {
  const ver = soloVer();
  const v = vista(); const e = v.equipos.find((x) => x.num === n);
  if (!e) { app.innerHTML = `<h1>Equipo ${n}</h1><div class="msg err">${(D.retirados || []).some((x) => x.num === n) ? 'Este equipo fue retirado. Se puede recuperar en "Borrados".' : 'Este equipo no existe en la lista.'}</div><a class="btn sec" href="#/">Ver lista</a>`; return; }
  const cs = cuartosDe(v, n); const g = infoGas(v, n); const pv = infoPrev(v, n);
  const ev = v.evap.filter((x) => x.equipo === n);
  const compartido = cs.length > 1;
  const fotoEq = v.fotos.filter((f) => f.equipo === n && f.kind === 'equipo').pop();
  const regs = v.registros.filter((r) => r.equipo === n);
  const gases = v.gas.filter((x) => x.equipo === n);
  const fotosReg = (id) => v.fotos.filter((f) => f.registro_id === id);
  app.innerHTML = `<a href="#/" class="lnk">← Equipos</a>
  ${(() => { const est = estadoEq(e, g, pv); const led = e.estado === 'fuera_servicio' ? 'Fuera de servicio' : txtEstado[est]; return `<div class="panel est-${est}"><div class="panel-top"><span class="fanbig ${e.estado === 'fuera_servicio' ? '' : 'gira'}">${ic('fan', 44)}</span><div><div class="kick">EQUIPO</div><div class="num">${n}</div></div><span class="led l-${est}">${led}</span></div>
    <div class="stats"><div><span>Gas</span><b>${esc(e.gas || '—')}</b></div><div><span>Evaporadores</span><b>${ev.length}</b></div><div><span>Próximo preventivo</span><b>${pv.proximo ? fmtFecha(pv.proximo).slice(0, 5) : '—'}</b></div></div></div>`; })()}
  <div class="card">
    ${fotoEq ? `<img class="hero" src="${fotoSrc(fotoEq)}" alt="Foto del equipo ${n}">` : '<div class="hero mut" style="height:120px;display:flex;align-items:center;justify-content:center">Sin foto del equipo</div>'}
    <p style="margin:10px 0 4px"><b>${cs.map(esc).join(' · ')}</b>${compartido ? ' <span class="badge">Compartido entre cuartos</span>' : ''}</p>
    <div>${e.estado === 'fuera_servicio' ? '<span class="badge b-bad">Fuera de servicio</span>' : `<span class="badge b-ok">${esc(e.gas || 'Gas sin definir')}</span>`}${badgeCambio(e)}${badgeFuga(g)}${badgePrev(pv)}${v.pendEquipos.has(n) ? '<span class="badge b-pend">Cambio por enviar</span>' : ''}</div>
    ${pv.ultimo ? `<div class="fechas"><div><span>Último preventivo</span><b>${fmtFecha(pv.ultimo)}</b></div><div><span>Próximo</span><b>${pv.proximo ? fmtFecha(pv.proximo) : '—'}</b></div></div>` : ''}
    ${e.novedad ? `<p class="mut" style="margin:6px 0 0">Novedad: ${esc(e.novedad)}</p>` : ''}
    <div class="row" style="margin-top:10px">${ver ? '' : '<label class="btn sec" style="margin:0">Foto del equipo<input type="file" accept="image/*" hidden id="foto-eq"></label>'}<button class="btn sec" id="ver-qr">Ver QR</button></div>
    <div id="qrbox"></div>
  </div>
  ${ver ? '' : `<a class="btn full" href="#/e/${n}/nuevo">${ic('llave', 18)} Mantenimiento</a>`}
  <p><a class="btn sec full" style="color:var(--bad);border-color:var(--bad)" href="#/e/${n}/falla">${ic('alerta', 18)} Avisar falla por WhatsApp</a></p>
  <h2>${ic('fan', 18)} Evaporadores (${ev.length})</h2>
  <div class="card"><table><tr><th>Código</th><th>Cuarto</th><th>Motores</th></tr>${ev.map((x) => `<tr><td><b>${esc(x.codigo)}</b></td><td>${esc(v.cuartos.find((c) => c.id === x.cuarto_id)?.nombre)}</td><td>${x.motores ?? ''}</td></tr>`).join('') || '<tr><td colspan="3" class="mut">Sin evaporadores</td></tr>'}</table></div>
  <h2>${ic('gas', 18)} Control de gas</h2>
  ${tarjetaRev(n, g, ver)}
  <div class="card">${gasBar(g)}<p style="margin:0 0 6px"><b>${g.lb} lb</b> en los últimos 12 meses · ${g.n} recarga${g.n === 1 ? '' : 's'}</p>
  ${gases.map((x) => `<div class="row sp" style="border-top:1px solid var(--line);padding:6px 0"><span>${fmtFecha(x.fecha)} · ${esc(x.gas)}${x.motivo ? ' · ' + esc(x.motivo) : ''}${x.pendiente ? ' <span class="badge b-pend">por enviar</span>' : ''}</span><b>${x.libras} lb</b></div>`).join('') || '<span class="mut">Sin recargas registradas</span>'}</div>
  <h2>${ic('llave', 18)} Hoja de vida (${regs.length})</h2>
  ${regs.map((r) => `<div class="card reg ${r.tipo === 'preventivo' ? 'rp' : 'rc'}"><div class="row sp"><b>${ic(r.tipo === 'preventivo' ? 'check' : 'llave', 16)} ${fmtFecha(r.fecha)} · ${r.tipo === 'preventivo' ? 'Preventivo' : 'Correctivo'}</b>${r.pendiente ? '<span class="badge b-pend">por enviar</span>' : ''}</div><p style="margin:6px 0">${esc(r.descripcion)}</p><div class="mut">${r.ejecutado_por ? 'Ejecutó: ' + esc(r.ejecutado_por) : ''}${r.recibido_por ? ' · Recibió: ' + esc(r.recibido_por) : ''}${r.supervisado_por ? ' · Supervisó: ' + esc(r.supervisado_por) : ''}</div>
  <div class="thumbs">${fotosReg(r.id).map((f) => `<a href="${fotoSrc(f)}" target="_blank" rel="noopener"><img src="${fotoSrc(f)}" alt="${f.kind === 'soporte' ? 'Soporte del técnico' : 'Foto del trabajo'}"></a>`).join('')}</div>
  ${ver ? '' : `<div style="margin-top:8px"><a class="btn sec" style="min-height:38px" href="#/e/${n}/r/${esc(r.id)}">Corregir o borrar</a></div>`}</div>`).join('') || '<p class="mut">Aún no hay registros.</p>'}
  <details class="card" ${ver ? 'hidden' : ''}><summary><b>Editar estado, gas y novedad</b></summary>
    <label for="eg">Tipo de gas</label><input id="eg" type="text" value="${esc(e.gas)}" placeholder="R407, R422D…">
    <label for="ee">Estado</label><select id="ee"><option value="activo" ${e.estado === 'activo' ? 'selected' : ''}>En funcionamiento</option><option value="fuera_servicio" ${e.estado === 'fuera_servicio' ? 'selected' : ''}>Fuera de funcionamiento</option></select>
    ${(() => {
      const sel = !e.pendiente_r422d ? '' : !e.gas_destino ? '?' : GASES.includes(e.gas_destino) ? e.gas_destino : 'otro';
      const op = (val, t) => `<option value="${val}" ${sel === val ? 'selected' : ''}>${t}</option>`;
      return `<label for="ec">Cambio de refrigerante pendiente</label><select id="ec">${op('', 'Ninguno')}${op('?', 'Por definir')}${GASES.map((x) => op(x, x)).join('')}${op('otro', 'Otro')}</select>
    <input id="eco" type="text" maxlength="20" aria-label="Otro refrigerante" placeholder="Escribe el refrigerante" style="margin-top:8px" value="${sel === 'otro' ? esc(e.gas_destino) : ''}" ${sel === 'otro' ? '' : 'hidden'}>`;
    })()}
    <label for="en">Novedad</label><input id="en" type="text" value="${esc(e.novedad)}">
    <p><button class="btn full" id="gE">Guardar cambios</button></p></details>
  ${ver ? '' : `<p><a class="btn sec full" href="#/admin/${n}">Editar cuartos y evaporadores / retirar</a></p>`}`;
  if ($('#rsave')) {
    const anotar = () => { borradorRev = { num: n, estado: $('#rest').value, nota: $('#rnota').value }; };
    $('#rest').onchange = anotar; $('#rnota').oninput = anotar;
    $('#rsave').onclick = async () => { $('#rsave').disabled = true; const estado = $('#rest').value, nota = $('#rnota').value.trim(); borradorRev = null; await encolar('revision', { num: n, estado, nota, recargas: g.ids }); vFicha(n); };
  }
  $('#ver-qr').onclick = () => { const url = CFG.baseUrl + '/#/e/' + n; $('#qrbox').innerHTML = `<div class="big"><p></p>${QR.svg(url, 260)}<p class="mut" style="text-align:center">Equipo ${n} · ${esc(url)}</p></div>`; $('#qrbox').insertAdjacentHTML('beforeend', `<p><a class="btn full" href="#/qr/${n}">Imprimir este QR</a></p>`); $('#ver-qr').hidden = true; };
  if (!ver) $('#foto-eq').onchange = async (ev2) => { const f = ev2.target.files[0]; if (!f) return; const im = await comprimir(f); await encolar('foto', { id: uid(), equipo: n, registro_id: null, kind: 'equipo', ...im }); render(); };
  $('#ec').onchange = () => { $('#eco').hidden = $('#ec').value !== 'otro'; };
  $('#gE').onclick = async () => { const c = $('#ec').value; const gas_destino = c === 'otro' ? $('#eco').value.trim().toUpperCase() : c === '?' ? '' : c; await encolar('equipo', { num: n, gas: $('#eg').value, estado: $('#ee').value, novedad: $('#en').value, pendiente_r422d: c !== '', gas_destino }); location.hash = '#/e/' + n; render(); };
}

function vNuevo(n, conGas) {
  const v = vista(); const e = v.equipos.find((x) => x.num === n); if (!e) return vFicha(n);
  app.innerHTML = `<a href="#/e/${n}" class="lnk">← Equipo ${n}</a><h1>Nuevo registro · Equipo ${n}</h1>
  <form id="f" class="card" novalidate>
    <label for="fe">Fecha</label><input id="fe" type="date" value="${hoy()}" required>
    <label for="ft">Tipo</label><select id="ft"><option value="preventivo">Preventivo</option><option value="correctivo" ${conGas ? 'selected' : ''}>Correctivo</option></select>
    <label for="fd">Descripción del mantenimiento</label><textarea id="fd" required placeholder="Qué se hizo"></textarea>
    <label for="fx">Ejecutado por</label><input id="fx" type="text" autocomplete="off">
    <label for="fr">Recibido por</label><input id="fr" type="text" autocomplete="off">
    <label for="fs">Supervisado por</label><input id="fs" type="text" autocomplete="off">
    <label><input type="checkbox" id="fg" ${conGas ? 'checked' : ''}> Se recargó gas</label>
    <div id="gbox" ${conGas ? '' : 'hidden'}>
      <label for="gl">Libras recargadas</label><input id="gl" type="number" inputmode="decimal" min="0" step="0.5">
      <label for="gt">Tipo de gas</label><input id="gt" type="text" value="${esc(e.gas && e.estado !== 'fuera_servicio' ? e.gas : 'R407')}">
      <label for="gm">Motivo</label><input id="gm" type="text" placeholder="Ej. presiones bajas">
    </div>
    <label for="fp">Fotos del trabajo</label><input id="fp" type="file" accept="image/*" multiple>
    <label for="fh">Soporte del técnico (foto del informe o de la hoja firmada)</label><input id="fh" type="file" accept="image/*" multiple>
    <div id="ferr" class="msg err" hidden></div>
    <p><button class="btn full" type="submit" id="fok">Guardar</button></p>
    <p class="mut">Se guarda en este celular y se envía solo cuando haya señal.</p>
  </form>`;
  $('#fg').onchange = (ev) => { $('#gbox').hidden = !ev.target.checked; };
  $('#f').onsubmit = async (ev) => {
    ev.preventDefault(); const err = $('#ferr'); err.hidden = true;
    const d = $('#fd').value.trim(); if (!d) { err.textContent = 'Escribe la descripción.'; err.hidden = false; return; }
    const conG = $('#fg').checked; const lb = Number($('#gl').value);
    if (conG && !(lb > 0 && lb <= 500)) { err.textContent = 'Escribe las libras de gas (mayor que 0).'; err.hidden = false; return; }
    $('#fok').disabled = true;
    const id = uid();
    const reg = { id, equipo: n, fecha: $('#fe').value, tipo: $('#ft').value, descripcion: d, ejecutado_por: $('#fx').value, recibido_por: $('#fr').value, supervisado_por: $('#fs').value };
    if (conG) reg.gas = { id: uid(), libras: lb, gas: $('#gt').value || 'R407', motivo: $('#gm').value };
    const fotos = [];
    try {
      for (const f of $('#fp').files) fotos.push({ id: uid(), equipo: n, registro_id: id, kind: 'registro', ...(await comprimir(f)) });
      for (const f of $('#fh').files) fotos.push({ id: uid(), equipo: n, registro_id: id, kind: 'soporte', ...(await comprimir(f)) });
    } catch { err.textContent = 'No se pudo leer una foto. Intenta de nuevo.'; err.hidden = false; $('#fok').disabled = false; return; }
    await encolar('registro', reg);
    for (const p of fotos) await encolar('foto', p);
    location.hash = '#/e/' + n;
  };
}

function vEditar(n, id) {
  const v = vista(); const r = v.registros.find((x) => x.id === id && x.equipo === n);
  if (!r) { app.innerHTML = `<a href="#/e/${n}" class="lnk">← Equipo ${n}</a><h1>Registro no encontrado</h1><div class="msg">Este registro ya no existe (quizá ya se borró).</div>`; return; }
  const g = v.gas.find((x) => x.registro_id === id);
  const fotos = v.fotos.filter((f) => f.registro_id === id);
  app.innerHTML = `<a href="#/e/${n}" class="lnk">← Equipo ${n}</a><h1>Corregir registro · Equipo ${n}</h1>
  <form id="f" class="card" novalidate>
    <label for="fe">Fecha</label><input id="fe" type="date" value="${esc(r.fecha)}" required>
    <label for="ft">Tipo</label><select id="ft"><option value="preventivo" ${r.tipo === 'preventivo' ? 'selected' : ''}>Preventivo</option><option value="correctivo" ${r.tipo === 'correctivo' ? 'selected' : ''}>Correctivo</option></select>
    <label for="fd">Descripción del mantenimiento</label><textarea id="fd" required>${esc(r.descripcion)}</textarea>
    <label for="fx">Ejecutado por</label><input id="fx" type="text" autocomplete="off" value="${esc(r.ejecutado_por)}">
    <label for="fr">Recibido por</label><input id="fr" type="text" autocomplete="off" value="${esc(r.recibido_por)}">
    <label for="fs">Supervisado por</label><input id="fs" type="text" autocomplete="off" value="${esc(r.supervisado_por)}">
    <label><input type="checkbox" id="fg" ${g ? 'checked' : ''}> Se recargó gas</label>
    <div id="gbox" ${g ? '' : 'hidden'}>
      <label for="gl">Libras recargadas</label><input id="gl" type="number" inputmode="decimal" min="0" step="0.5" value="${g ? esc(g.libras) : ''}">
      <label for="gt">Tipo de gas</label><input id="gt" type="text" value="${esc(g ? g.gas : 'R407')}">
      <label for="gm">Motivo</label><input id="gm" type="text" value="${esc(g ? g.motivo : '')}" placeholder="Ej. presiones bajas">
    </div>
    ${fotos.length ? `<label>Fotos ya guardadas (${fotos.length})</label><div class="thumbs">${fotos.map((f) => `<a href="${fotoSrc(f)}" target="_blank" rel="noopener"><img src="${fotoSrc(f)}" alt="${f.kind === 'soporte' ? 'Soporte del técnico' : 'Foto del trabajo'}"></a>`).join('')}</div>` : ''}
    <label for="fp">Agregar fotos del trabajo</label><input id="fp" type="file" accept="image/*" multiple>
    <label for="fh">Agregar soporte del técnico</label><input id="fh" type="file" accept="image/*" multiple>
    <div id="ferr" class="msg err" hidden></div>
    <p><button class="btn full" type="submit" id="fok">Guardar cambios</button></p>
    <p class="mut">Se guarda en este celular y se envía solo cuando haya señal.</p>
  </form>
  <button class="btn sec full" id="borrar" style="color:var(--bad);border-color:var(--bad)">Borrar este registro</button>`;
  const pend = () => Q.find((x) => x.kind === 'registro' && x.payload.id === id); // aun no enviado al servidor
  $('#fg').onchange = (ev) => { $('#gbox').hidden = !ev.target.checked; };
  $('#f').onsubmit = async (ev) => {
    ev.preventDefault(); const err = $('#ferr'); err.hidden = true;
    const d = $('#fd').value.trim(); if (!d) { err.textContent = 'Escribe la descripción.'; err.hidden = false; return; }
    if (!$('#fe').value) { err.textContent = 'Escribe la fecha.'; err.hidden = false; return; }
    const conG = $('#fg').checked; const lb = Number($('#gl').value);
    if (conG && !(lb > 0 && lb <= 500)) { err.textContent = 'Escribe las libras de gas (mayor que 0).'; err.hidden = false; return; }
    $('#fok').disabled = true;
    const nuevas = [];
    try {
      for (const f of $('#fp').files) nuevas.push({ id: uid(), equipo: n, registro_id: id, kind: 'registro', ...(await comprimir(f)) });
      for (const f of $('#fh').files) nuevas.push({ id: uid(), equipo: n, registro_id: id, kind: 'soporte', ...(await comprimir(f)) });
    } catch { err.textContent = 'No se pudo leer una foto. Intenta de nuevo.'; err.hidden = false; $('#fok').disabled = false; return; }
    const campos = { fecha: $('#fe').value, tipo: $('#ft').value, descripcion: d, ejecutado_por: $('#fx').value, recibido_por: $('#fr').value, supervisado_por: $('#fs').value };
    const gas = conG ? { id: g ? g.id : uid(), libras: lb, gas: $('#gt').value || 'R407', motivo: $('#gm').value } : null;
    const q = pend();
    if (q) { // el registro todavia esta en este celular: se corrige lo que se va a enviar
      Object.assign(q.payload, campos); if (gas) q.payload.gas = gas; else delete q.payload.gas;
      await colaPut(q);
    } else {
      await colaQuitar((x) => x.kind === 'regedit' && x.payload.id === id);
      await encolar('regedit', { id, equipo: n, ...campos, gas });
    }
    for (const p of nuevas) await encolar('foto', p);
    pintarEstado(); location.hash = '#/e/' + n; render();
  };
  $('#borrar').onclick = async () => {
    const msg = '¿Borrar este registro' + (g ? ' y su recarga de ' + g.libras + ' lb' : '') + (fotos.length ? ' y sus ' + fotos.length + ' foto(s)' : '') + '?' + (pend() ? ' Aún no se ha enviado: no se puede recuperar.' : ' Se puede recuperar en "Borrados".');
    if (!confirm(msg)) return;
    if (pend()) { // nunca llego al servidor: basta quitarlo de la cola
      await colaQuitar((x) => (x.kind === 'registro' && x.payload.id === id) || (x.kind === 'foto' && x.payload.registro_id === id));
    } else {
      await colaQuitar((x) => (x.kind === 'regedit' && x.payload.id === id) || (x.kind === 'foto' && x.payload.registro_id === id));
      await encolar('regdel', { id, equipo: n });
    }
    pintarEstado(); location.hash = '#/e/' + n; render();
  };
}

function vCronograma() {
  const v = vista();
  const filas = v.equipos.map((e) => ({ e, p: infoPrev(v, e.num) })).filter((x) => x.p.nivel !== 'na');
  const grupo = (nivel) => filas.filter((x) => x.p.nivel === nivel);
  const venc = grupo('vencido').sort((a, b) => a.p.faltan - b.p.faltan);
  const prox = grupo('proximo').sort((a, b) => a.p.faltan - b.p.faltan);
  const sin = grupo('sin');
  const dia = (x) => x.p.ultimo ? `Último: ${fmtFecha(x.p.ultimo)} · Tocaba: ${fmtFecha(x.p.proximo)}` : 'Nunca se ha registrado un preventivo';
  const fila = (x) => `<a class="card est-${x.p.nivel === 'vencido' ? 'bad' : x.p.nivel === 'proximo' ? 'warn' : 'ice'}" href="#/e/${x.e.num}"><div class="row sp"><b>Equipo ${x.e.num}</b>${badgePrev(x.p)}</div><div class="mut">${esc(cuartosDe(v, x.e.num).join(' · '))}</div><div class="mut">${dia(x)}</div></a>`;
  app.innerHTML = `<h1>${ic('cal', 24)} Cronograma de preventivos</h1>
  ${soloVer() ? '' : '<p><a class="btn full" href="#/lote">Preventivos en lote</a></p>'}
  <p class="mut">Se espera un preventivo cada ${CFG.diasPrev} días por equipo (los que están fuera de servicio no cuentan). Se calcula con el último mantenimiento tipo Preventivo de cada hoja de vida.</p>
  <h2>Vencidos (${venc.length})</h2>${venc.map(fila).join('') || '<p class="mut">Ninguno. ✔</p>'}
  <h2>Próximos ${CFG.diasAviso} días (${prox.length})</h2>${prox.map(fila).join('') || '<p class="mut">Ninguno.</p>'}
  <h2>Sin preventivo registrado (${sin.length})</h2>${sin.map(fila).join('') || '<p class="mut">Ninguno. ✔</p>'}`;
}

// ---------- Equipos y evaporadores (solo tecnico, con senal) ----------
async function enviarAdmin(url, cuerpo) {
  if (!navigator.onLine) throw new Error('Necesitas señal para cambiar equipos.');
  let r;
  try { r = await api(url, { method: 'POST', body: JSON.stringify(cuerpo || {}) }); }
  catch (e) { if (e.auth) { render(); } throw new Error(e.auth ? 'La sesión venció.' : 'Sin conexión. Intenta de nuevo.'); }
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'No se pudo guardar.');
  await descargar();
}

function vAdmin(n) {
  const v = vista(); const e = n ? v.equipos.find((x) => x.num === n) : null;
  if (n && !e) return vFicha(n);
  const mios = new Set(v.ec.filter((x) => x.equipo === n).map((x) => x.cuarto_id));
  const usados = [...v.equipos.map((x) => x.num), ...(D.retirados || []).map((x) => x.num)];
  const opciones = (sel) => v.cuartos.map((c) => `<option value="${c.id}" ${c.id === sel ? 'selected' : ''}>${esc(c.nombre)}</option>`).join('') + '<option value="0">(El cuarto nuevo)</option>';
  const fila = (x) => `<div class="card ev"><label>Código</label><input type="text" class="ec" autocapitalize="characters" autocomplete="off" value="${esc(x.codigo)}">
    <label>Cuarto</label><select class="er">${opciones(x.cuarto_id)}</select>
    <label>Motores</label><input type="number" class="em" inputmode="numeric" min="0" max="20" value="${esc(x.motores)}">
    <p><button type="button" class="btn sec quitar">Quitar este evaporador</button></p></div>`;
  app.innerHTML = `<a href="${n ? '#/e/' + n : '#/'}" class="lnk">← Volver</a><h1>${n ? 'Editar equipo ' + n : 'Equipo nuevo'}</h1>
  <div class="card">
    <label for="an">Número de equipo</label><input id="an" type="number" inputmode="numeric" min="1" max="999" value="${n || Math.max(0, ...usados) + 1}" ${n ? 'disabled' : ''}>
    <label for="ag">Tipo de gas</label><input id="ag" type="text" value="${esc(e ? e.gas : 'R407')}">
    <details style="margin-top:12px" ${n ? '' : 'open'}><summary><b>Cuartos</b></summary>${v.cuartos.map((c) => `<label class="row" style="font-weight:400"><input type="checkbox" class="cu" value="${c.id}" ${mios.has(c.id) ? 'checked' : ''}> ${esc(c.nombre)}</label>`).join('')}</details>
    <label for="ac">Cuarto nuevo (solo si no está en la lista)</label><input id="ac" type="text" maxlength="60">
  </div>
  <h2>Evaporadores</h2><div id="evs">${v.evap.filter((x) => x.equipo === n).map(fila).join('')}</div>
  <p><button type="button" class="btn sec full" id="mas">+ Agregar evaporador</button></p>
  <div id="aerr" class="msg err" hidden></div>
  <p><button type="button" class="btn full" id="ag-ok">Guardar equipo</button></p>
  ${n ? '<p><button type="button" class="btn sec full" id="ret" style="color:var(--bad);border-color:var(--bad)">Retirar este equipo</button></p>' : ''}`;
  const activarQuitar = () => app.querySelectorAll('.quitar').forEach((b) => b.onclick = () => b.closest('.ev').remove());
  activarQuitar();
  $('#mas').onclick = () => { const marcado = app.querySelector('.cu:checked'); $('#evs').insertAdjacentHTML('beforeend', fila({ codigo: '', cuarto_id: marcado ? Number(marcado.value) : 0, motores: '' })); activarQuitar(); };
  const fallo = (t) => { const m = $('#aerr'); if (m) { m.hidden = false; m.textContent = t; } };
  $('#ag-ok').onclick = async () => {
    $('#aerr').hidden = true;
    const num = n || Number($('#an').value);
    const cuartoNuevo = $('#ac').value.trim();
    const evaporadores = [...app.querySelectorAll('.ev')].map((d) => ({ codigo: d.querySelector('.ec').value.trim(), cuarto_id: Number(d.querySelector('.er').value), motores: d.querySelector('.em').value }));
    if (evaporadores.some((x) => x.cuarto_id === 0) && !cuartoNuevo) return fallo('Escribe el nombre del cuarto nuevo o elige otro cuarto en el evaporador.');
    $('#ag-ok').disabled = true;
    try {
      await enviarAdmin('/api/admin/equipo', { num, nuevo: !n, gas: $('#ag').value, cuartos: [...app.querySelectorAll('.cu:checked')].map((x) => Number(x.value)), cuartoNuevo, evaporadores });
      location.hash = '#/e/' + num;
    } catch (err) { fallo(err.message); if ($('#ag-ok')) $('#ag-ok').disabled = false; }
  };
  if (n) $('#ret').onclick = async () => {
    if (!confirm(`¿Retirar el equipo ${n}? Deja de salir en las listas. Su historial se guarda y se puede recuperar en "Borrados".`)) return;
    try { await enviarAdmin(`/api/admin/equipo/${n}/retirar`); location.hash = '#/'; } catch (err) { fallo(err.message); }
  };
}

// ---------- Preventivos en lote ----------
function vLote() {
  const v = vista();
  if (!lote.fecha) lote.fecha = hoy();
  const activos = v.equipos.filter((e) => e.estado !== 'fuera_servicio');
  const enCuarto = (e) => !lote.cuarto || v.ec.some((x) => x.equipo === e.num && String(x.cuarto_id) === lote.cuarto);
  const yaTiene = (n) => v.registros.some((r) => r.equipo === n && r.tipo === 'preventivo' && r.fecha === lote.fecha);
  const lista = activos.filter(enCuarto);
  const elegidos = () => activos.filter((e) => lote.sel.has(e.num) && !yaTiene(e.num));
  const campo = (id, t, k) => `<label for="${id}">${t}</label><input id="${id}" data-k="${k}" type="text" autocomplete="off" value="${esc(lote[k])}">`;
  app.innerHTML = `<a href="#/" class="lnk">← Equipos</a><h1>Preventivos en lote</h1>
  <div class="card">
    <label for="lf">Fecha</label><input id="lf" type="date" value="${esc(lote.fecha)}">
    <label for="ld">Descripción (la misma para todos)</label><textarea id="ld" data-k="desc">${esc(lote.desc)}</textarea>
    ${campo('lx', 'Ejecutado por', 'ejec')}${campo('lr', 'Recibido por', 'rec')}${campo('ls', 'Supervisado por', 'sup')}
  </div>
  <label for="lc">Cuarto</label><select id="lc"><option value="">Todos los cuartos</option>${v.cuartos.map((c) => `<option value="${c.id}" ${String(c.id) === lote.cuarto ? 'selected' : ''}>${esc(c.nombre)}</option>`).join('')}</select>
  <div class="row" style="margin:8px 0"><button class="btn sec" id="lt" type="button">Marcar los de la lista</button><button class="btn sec" id="ln" type="button">Quitar marcas</button></div>
  ${lista.map((e) => `<label class="card row" style="font-weight:400"><input type="checkbox" data-eq="${e.num}" style="width:22px;height:22px" ${yaTiene(e.num) ? 'disabled' : lote.sel.has(e.num) ? 'checked' : ''}><span><b>Equipo ${e.num}</b><br><span class="mut">${esc(cuartosDe(v, e.num).join(' · '))}${yaTiene(e.num) ? ' · Ya tiene preventivo en esa fecha' : ''}</span></span></label>`).join('') || '<p class="mut">No hay equipos en ese cuarto.</p>'}
  <div id="lerr" class="msg err" hidden></div>
  <p><button class="btn full" id="lg" type="button"></button></p>
  <p class="mut">Las fotos se agregan después en cada equipo, con "Corregir o borrar".</p>`;
  const contar = () => { const k = elegidos().length; $('#lg').textContent = `Guardar ${k} preventivo${k === 1 ? '' : 's'}`; $('#lg').disabled = !k; };
  contar();
  app.querySelectorAll('[data-k]').forEach((x) => x.oninput = () => { lote[x.dataset.k] = x.value; });
  $('#lf').onchange = (ev) => { lote.fecha = ev.target.value || hoy(); vLote(); };
  $('#lc').onchange = (ev) => { lote.cuarto = ev.target.value; vLote(); };
  $('#lt').onclick = () => { lista.forEach((e) => lote.sel.add(e.num)); vLote(); };
  $('#ln').onclick = () => { lote.sel.clear(); vLote(); };
  app.querySelectorAll('[data-eq]').forEach((x) => x.onchange = () => { const n = Number(x.dataset.eq); x.checked ? lote.sel.add(n) : lote.sel.delete(n); contar(); });
  $('#lg').onclick = async () => {
    const err = $('#lerr'); err.hidden = true;
    const desc = lote.desc.trim(); if (!desc) { err.textContent = 'Escribe la descripción.'; err.hidden = false; return; }
    const eqs = elegidos();
    if (!confirm(`¿Crear ${eqs.length} preventivo(s) con fecha ${fmtFecha(lote.fecha)}?\nEquipos: ${eqs.map((e) => e.num).join(', ')}`)) return;
    $('#lg').disabled = true;
    // Primero se guardan todos en el celular y despues se envian juntos.
    for (const [i, e] of eqs.entries()) {
      const it = { qid: uid(), kind: 'registro', orden: Date.now() + i, error: null, payload: { id: uid(), equipo: e.num, fecha: lote.fecha, tipo: 'preventivo', descripcion: desc, ejecutado_por: lote.ejec, recibido_por: lote.rec, supervisado_por: lote.sup } };
      await colaPut(it); Q.push(it);
    }
    enviado = false; lote.sel.clear(); location.hash = '#/cronograma'; pintarEstado(); sincronizar();
  };
}

const PROBLEMAS = ['No enfría', 'Temperatura alta', 'Posible fuga de gas', 'Hielo en el evaporador', 'Ruido o vibración', 'Motor o ventilador dañado', 'No enciende / falla en el tablero', 'Otro'];
function mensajeFalla(v, n, tipo, nota, quien) {
  const cs = cuartosDe(v, n); const evs = v.evap.filter((x) => x.equipo === n).map((x) => x.codigo);
  const e = v.equipos.find((x) => x.num === n);
  const hora = new Date().toLocaleTimeString('es-CO', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit' });
  return [`⚠️ FALLA - Equipo ${n}${cs.length ? ' (' + cs.join(' · ') + ')' : ''}`,
    `Fecha: ${fmtFecha(hoy())} ${hora}`,
    `Problema: ${tipo}`,
    nota && nota.trim() ? `Nota: ${nota.trim()}` : '',
    quien && quien.trim() ? `Avisa: ${quien.trim()}` : '',
    e && e.gas ? `Gas: ${e.gas}` : '',
    evs.length ? `Evaporadores: ${evs.join(', ')}` : '',
    `${CFG.baseUrl}/#/e/${n}`].filter(Boolean).join('\n');
}
const linkWA = (msg) => `https://wa.me/${CFG.whatsapp}?text=${encodeURIComponent(msg)}`; // wa.me abre la app si esta instalada y, si no, WhatsApp Web (v0.16.1: antes usaba whatsapp:// y fallaba en computador)
const linkWeb = (msg) => `https://web.whatsapp.com/send?phone=${CFG.whatsapp}&text=${encodeURIComponent(msg)}`;

function vFalla(n) {
  const v = vista(); const e = v.equipos.find((x) => x.num === n); if (!e) return vFicha(n);
  const m0 = mensajeFalla(v, n, PROBLEMAS[0], '', '');
  app.innerHTML = `<a href="#/e/${n}" class="lnk">← Equipo ${n}</a><h1>Avisar falla · Equipo ${n}</h1>
  <div class="card">
    <label for="fk">¿Qué pasa?</label><select id="fk">${PROBLEMAS.map((p) => `<option>${esc(p)}</option>`).join('')}</select>
    <label for="fn">Nota (opcional)</label><textarea id="fn" placeholder="Ej. el cuarto está en 8 °C"></textarea>
    <label for="fq">Quién avisa (opcional)</label><input id="fq" type="text" autocomplete="off">
    <h2>Mensaje</h2><pre id="prev" style="white-space:pre-wrap;margin:0;font:inherit">${esc(m0)}</pre>
    <p><a class="btn full" id="wa" href="${esc(linkWA(m0))}" target="_blank" rel="noopener">Abrir WhatsApp</a></p>
    <p><a class="btn sec full" id="wa2" href="${esc(linkWeb(m0))}" target="_blank" rel="noopener">Si no abre, usar este enlace</a></p>
    <p><button class="btn sec full" id="cp" type="button">Copiar mensaje</button></p>
    <div id="cpmsg" class="msg" hidden></div>
    <p class="mut">Se abre WhatsApp con el mensaje escrito; tú eliges enviar. Las fotos se adjuntan a mano dentro de WhatsApp. El aviso no queda guardado en la hoja de vida.</p>
  </div>`;
  const act = () => {
    const m = mensajeFalla(vista(), n, $('#fk').value || PROBLEMAS[0], $('#fn').value, $('#fq').value);
    $('#prev').textContent = m; $('#wa').href = linkWA(m); $('#wa2').href = linkWeb(m);
    return m;
  };
  $('#fk').onchange = act; $('#fn').oninput = act; $('#fq').oninput = act;
  $('#cp').onclick = async () => {
    const m = act(); const box = $('#cpmsg'); box.hidden = false;
    try { await navigator.clipboard.writeText(m); box.textContent = 'Mensaje copiado.'; } catch { box.textContent = 'No se pudo copiar. Selecciona el texto del mensaje y cópialo.'; }
  };
}

function vPendientes() {
  app.innerHTML = `<h1>Envíos pendientes</h1>
  <p class="mut">${online ? 'Hay conexión.' : 'Sin conexión: se enviarán solos al volver la señal.'}</p>
  <div class="row"><button class="btn" id="sync" ${Q.length ? '' : 'disabled'}>Enviar ahora</button><button class="btn sec" id="bajar">Actualizar datos</button></div>
  <div id="pmsg" class="msg" ${aviso ? '' : 'hidden'}>${esc(aviso)}</div>
  ${Q.map((i) => `<div class="card"><b>${{ registro: 'Mantenimiento', foto: 'Foto', equipo: 'Cambio de equipo', revision: 'Revisión de gas', regedit: 'Corrección de registro', regdel: 'Borrado de registro', regrec: 'Recuperar registro' }[i.kind]}</b> · Equipo ${i.payload.equipo ?? i.payload.num}${i.error ? `<div class="msg err">${esc(i.error)}</div><button class="btn sec" data-del="${i.qid}">Descartar</button>` : ''}</div>`).join('') || '<p>No hay nada pendiente. ✔</p>'}`;
  $('#sync').onclick = async () => { await sincronizar(); };
  $('#bajar').onclick = async () => { const ok = await descargar(); aviso = ok ? 'Datos actualizados.' : 'No se pudo conectar.'; render(); };
  app.querySelectorAll('[data-del]').forEach((b) => b.onclick = async () => { await colaDel(b.dataset.del); Q = Q.filter((x) => x.qid !== b.dataset.del); pintarEstado(); render(); });
}

function vQR(solo) {
  const v = vista();
  const eqs = solo ? v.equipos.filter((e) => e.num === solo) : v.equipos;
  app.innerHTML = `<div class="noprint"><h1>${solo ? 'QR del equipo ' + solo : 'QR de los equipos'}</h1><p class="mut">Cada QR abre la ficha del equipo en ${esc(CFG.baseUrl)}. El nombre debe coincidir con la etiqueta de acetato.</p><button class="btn" id="imp">Imprimir</button></div>
  <div class="qrgrid">${eqs.map((e) => `<div class="qrcell">${QR.svg(CFG.baseUrl + '/#/e/' + e.num, 160)}<b>Equipo ${e.num}</b><span>${esc(cuartosDe(v, e.num).join(' · '))}</span></div>`).join('')}</div>`;
  $('#imp').onclick = () => print();
}

// ---------- Borrados y respaldo (solo tecnico) ----------
function vBorrados() {
  const enCola = new Set(Q.filter((i) => i.kind === 'regrec').map((i) => i.payload.id));
  const lista = D.borrados || [];
  app.innerHTML = `<h1>Borrados y retirados</h1><h2>Equipos retirados</h2>${(D.retirados || []).map((x) => `<div class="card row sp"><b>Equipo ${x.num}</b><button class="btn sec" data-eqr="${x.num}">Recuperar</button></div>`).join('') || '<p class="mut">No hay equipos retirados.</p>'}<div id="berr" class="msg err" hidden></div><h2>Registros borrados</h2>${lista.map((r) => `<div class="card"><b>Equipo ${r.equipo} · ${fmtFecha(r.fecha)} · ${r.tipo === 'preventivo' ? 'Preventivo' : 'Correctivo'}</b><p style="margin:6px 0">${esc(r.descripcion)}</p><button class="btn sec" data-rec="${esc(r.id)}" data-eq="${r.equipo}" ${enCola.has(r.id) ? 'disabled' : ''}>${enCola.has(r.id) ? 'Por recuperar' : 'Recuperar'}</button></div>`).join('') || '<p class="mut">No hay registros borrados.</p>'}`;
  app.querySelectorAll('[data-eqr]').forEach((b) => b.onclick = async () => {
    b.disabled = true;
    try { await enviarAdmin(`/api/admin/equipo/${b.dataset.eqr}/recuperar`); render(); }
    catch (err) { const m = $('#berr'); if (m) { m.hidden = false; m.textContent = err.message; } b.disabled = false; }
  });
  app.querySelectorAll('[data-rec]').forEach((b) => b.onclick = async () => { b.disabled = true; await encolar('regrec', { id: b.dataset.rec, equipo: Number(b.dataset.eq) }); render(); });
}

async function vErrores() {
  app.innerHTML = '<h1>Errores</h1><p class="mut">Últimos fallos del servidor y de los celulares. Se guardan 30 días.</p><div id="elist" class="mut">Cargando…</div>';
  let lista;
  try { const r = await api('/api/errores'); if (!r.ok) throw new Error('x'); lista = (await r.json()).errores; }
  catch (e) { if (!e.auth) { const b = $('#elist'); if (b) b.textContent = 'Necesitas señal para ver los errores.'; } return; }
  const b = $('#elist'); if (!b) return;
  const fh = (t) => new Date(t).toLocaleString('es-CO', { timeZone: 'America/Bogota', dateStyle: 'short', timeStyle: 'short' });
  b.outerHTML = lista.length
    ? lista.map((x) => `<div class="card"><b>${esc(x.origen === 'servidor' ? 'Servidor' : 'Celular')}</b> <span class="mut">${esc(fh(x.ts))}${x.ruta ? ' · ' + esc(x.ruta) : ''}</span><div>${esc(x.detalle)}</div></div>`).join('')
    : '<div class="msg">No hay errores registrados.</div>';
}

function bajarArchivo(nombre, texto, tipo) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([texto], { type: tipo })); a.download = nombre;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
function aCSV(r) {
  // El apostrofo evita que Excel ejecute como formula un texto que empiece por = + - @
  const c = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; return '"' + s.replace(/"/g, '""') + '"'; };
  const cuartos = (n) => r.equipo_cuartos.filter((x) => x.equipo === n).map((x) => r.cuartos.find((k) => k.id === x.cuarto_id)?.nombre).join(' / ');
  const vivos = r.registros.filter((x) => !x.borrado);
  const filas = vivos.map((x) => { const g = r.gas.find((y) => y.registro_id === x.id); return [x.equipo, cuartos(x.equipo), x.fecha, x.tipo, x.descripcion, x.ejecutado_por, x.recibido_por, x.supervisado_por, g?.gas, g?.libras, g?.motivo]; });
  r.gas.filter((g) => !g.registro_id).forEach((g) => filas.push([g.equipo, cuartos(g.equipo), g.fecha, 'recarga', '', '', '', '', g.gas, g.libras, g.motivo]));
  const titulos = ['Equipo', 'Cuarto', 'Fecha', 'Tipo', 'Descripción', 'Ejecutó', 'Recibió', 'Supervisó', 'Gas', 'Libras', 'Motivo'];
  return '\ufeff' + [titulos, ...filas].map((f) => f.map(c).join(';')).join('\r\n');
}
const aB64 = (blob) => new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(fr.result.split(',')[1]); fr.onerror = () => rej(fr.error); fr.readAsDataURL(blob); });
async function traerRespaldo(avance) {
  const r = await api('/api/respaldo'); if (!r.ok) throw new Error('respaldo');
  const data = await r.json();
  let i = 0;
  for (const f of data.fotos) {
    avance(`Bajando fotos: ${++i} de ${data.fotos.length}`);
    const x = await fetch('/api/foto/' + f.id); if (!x.ok) throw new Error('foto');
    f.b64 = await aB64(await x.blob());
  }
  return data;
}
function vRespaldo() {
  app.innerHTML = `<h1>Respaldo</h1><div class="card"><p class="mut">Necesitas señal. Guarda los archivos fuera del celular (Drive, correo o computador) una vez al mes.</p>
  ${Q.length ? '<div class="msg err">Hay envíos pendientes en este celular: no saldrán en el respaldo.</div>' : ''}
  <p><button class="btn full" id="rj">Respaldo completo con fotos (.json)</button></p><p><button class="btn sec full" id="rc">Mantenimientos para Excel (.csv)</button></p><div id="rmsg" class="msg" hidden></div></div>`;
  const msg = (t) => { const m = $('#rmsg'); if (m) { m.hidden = false; m.textContent = t; } };
  const correr = async (fn) => { $('#rj').disabled = $('#rc').disabled = true; try { await fn(); msg('Listo. Revisa la carpeta de Descargas y abre el archivo.'); } catch { msg('No se pudo completar. Revisa la señal e intenta de nuevo.'); } if ($('#rj')) $('#rj').disabled = $('#rc').disabled = false; };
  $('#rj').onclick = () => correr(async () => { msg('Preparando…'); bajarArchivo(`respaldo-mantenimiento-${hoy()}.json`, JSON.stringify(await traerRespaldo(msg)), 'application/json'); });
  $('#rc').onclick = () => correr(async () => { const r = await api('/api/respaldo'); if (!r.ok) throw new Error('respaldo'); bajarArchivo(`mantenimientos-${hoy()}.csv`, aCSV(await r.json()), 'text/csv;charset=utf-8'); });
}

// ---------- Fotos ----------
function comprimir(file) {
  return new Promise((res, rej) => {
    const img = new Image(); const url = URL.createObjectURL(file);
    img.onload = () => {
      let { width: w, height: h } = img; const s = Math.min(1, CFG.fotoMax / Math.max(w, h)); w = Math.round(w * s); h = Math.round(h * s);
      const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').drawImage(img, 0, 0, w, h);
      let q = 0.72, b64 = c.toDataURL('image/jpeg', q).split(',')[1];
      while (b64.length > 850000 && q > 0.3) { q -= 0.1; b64 = c.toDataURL('image/jpeg', q).split(',')[1]; }
      URL.revokeObjectURL(url); res({ mime: 'image/jpeg', b64 });
    };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('img')); };
    img.src = url;
  });
}

// ---------- Rutas ----------
function render() {
  pintarEstado();
  const nav = $('#nav'); nav.hidden = !(sesion && D); const hh = location.hash || '#/';
  nav.querySelectorAll('a').forEach((a, i) => a.classList.toggle('on', i === 0 ? !/^#\/(cronograma|lote|qr|pendientes)/.test(hh) : hh.startsWith(a.getAttribute('href'))));
  app.classList.add('anim'); setTimeout(() => app.classList.remove('anim'), 500);
  document.querySelectorAll('.solo-tec').forEach((x) => { x.hidden = !sesion || !D || soloVer(); });
  if (!sesion) { vLogin(); return; }
  if (!D) { app.innerHTML = '<h1>Sin datos todavía</h1><div class="msg">Abre la app una vez con buena señal para descargar la lista de equipos.</div><button class="btn" id="reint">Reintentar</button>'; $('#reint').onclick = async () => { await descargar(); render(); }; return; }
  const h = location.hash.replace(/^#/, '') || '/'; const [path, qs] = h.split('?'); let m;
  if (soloVer() && ((m = path.match(/^\/e\/(\d+)\/(?:r\/|nuevo)/)))) return vFicha(Number(m[1]));
  if (!soloVer() && path === '/borrados') return vBorrados();
  if (!soloVer() && path === '/respaldo') return vRespaldo();
  if (!soloVer() && path === '/errores') return vErrores();
  if ((m = path.match(/^\/e\/(\d+)\/r\/([A-Za-z0-9_-]+)$/))) return vEditar(Number(m[1]), m[2]);
  if ((m = path.match(/^\/e\/(\d+)\/falla$/))) return vFalla(Number(m[1]));
  if ((m = path.match(/^\/e\/(\d+)\/nuevo$/))) return vNuevo(Number(m[1]), /gas=1/.test(qs || ''));
  if ((m = path.match(/^\/e\/(\d+)$/))) return vFicha(Number(m[1]));
  if (path === '/pendientes') return vPendientes();
  if (path === '/cronograma') return vCronograma();
  if ((m = path.match(/^\/qr\/(\d+)$/))) return vQR(Number(m[1]));
  if (path === '/qr') return vQR();
  if ((m = path.match(/^\/admin(?:\/(\d+))?$/))) return soloVer() ? vLista() : vAdmin(m[1] ? Number(m[1]) : 0);
  if (path === '/lote') return soloVer() ? vLista() : vLote();
  return vLista();
}
window.addEventListener('hashchange', () => { render(); scrollTo(0, 0); });
window.addEventListener('online', () => { online = true; pintarEstado(); sincronizar(); descargar().then(refrescar); });
window.addEventListener('offline', () => { online = false; pintarEstado(); });
$('#salir').onclick = async (e) => { e.preventDefault(); if (Q.length && !confirm('Hay envíos pendientes en este celular. Si sales sin enviarlos se perderán. ¿Salir?')) return; const r = await api('/api/logout', { method: 'POST', timeout: 8000 }).catch(() => null); if (!r || !r.ok) { alert('Necesitas señal para cerrar la sesión.'); return; } if ('caches' in window) { for (const k of await caches.keys()) { const c = await caches.open(k); for (const q of await c.keys()) if (q.url.includes('/api/foto/')) await c.delete(q); } } await kvSet('datos', null); for (const i of Q) await colaDel(i.qid); Q = []; D = null; sesion = false; enviado = false; lote.sel.clear(); lote.ejec = lote.rec = lote.sup = ''; render(); };
setInterval(() => { if (Q.some((i) => !i.error)) sincronizar(); }, 30000);

(async function init() {
  if ('serviceWorker' in navigator) { const tenia = !!navigator.serviceWorker.controller; let rec = false; navigator.serviceWorker.addEventListener('controllerchange', () => { if (tenia && !rec) { rec = true; location.reload(); } }); navigator.serviceWorker.register('/sw.js').then((reg) => reg.update()).catch(() => {}); }
  await cargarLocal();
  pintarEstado();
  if (D) render();
  const ok = await descargar();
  if (!ok && !sesion) { render(); return; }
  refrescar(); sincronizar();
})();
