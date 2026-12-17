'use strict';
/* ============================================================
   КВИЗ — собственный сервер.
   Запуск:            node server.js
   Сменить пароль:    node server.js --password НовыйПароль
   ============================================================ */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const PASS_FILE = path.join(DATA_DIR, 'password.json');
const BGM_FILE = path.join(DATA_DIR, 'bgm.json');

const TOKEN_TTL = 24 * 3600 * 1000;
const ROOM_GRACE = 120 * 1000;
const MAX_ROOMS = 50;
const MAX_QUEUE = 200;
const MAX_MSG = 16 * 1024 * 1024;

function srvErr(code){ const e = new Error(code); e.code = code; return e; }

/* ---------- Пароль ведущего (хранится только хеш) ---------- */
function hashPass(p, salt){ return crypto.scryptSync(String(p), salt, 64).toString('hex'); }
function savePass(p){
  const salt = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(PASS_FILE, JSON.stringify({ salt, hash: hashPass(p, salt) }, null, 2));
}
function initPassword(){
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const i = process.argv.indexOf('--password');
  if (i !== -1){
    const p = process.argv[i + 1] || '';
    if (p.length < 6){ console.error('Пароль должен быть не короче 6 символов.'); process.exit(1); }
    savePass(p);
    console.log('✔ Пароль ведущего изменён.');
  }
  if (!fs.existsSync(PASS_FILE)){
    const p = process.env.HOST_PASSWORD || crypto.randomBytes(6).toString('base64url');
    savePass(p);
    console.log('\n==============================================');
    console.log('  ПАРОЛЬ ВЕДУЩЕГО: ' + p);
    console.log('  Запишите его! Сменить: node server.js --password НовыйПароль');
    console.log('==============================================\n');
  }
  return JSON.parse(fs.readFileSync(PASS_FILE, 'utf8'));
}
const passRec = initPassword();
function checkPass(p){
  const h = Buffer.from(hashPass(p, passRec.salt), 'hex');
  const g = Buffer.from(passRec.hash, 'hex');
  return h.length === g.length && crypto.timingSafeEqual(h, g);
}

/* ---------- Дерево данных в памяти ---------- */
const tree = new Map();
function parsePath(p){
  if (typeof p !== 'string' || !p || p.length > 220) throw srvErr('BAD_PATH');
  const parts = p.split('/').filter(Boolean);
  if (!parts.length || parts.length > 6) throw srvErr('BAD_PATH');
  for (const s of parts) if (!/^[A-Za-z0-9_-]{1,64}$/.test(s)) throw srvErr('BAD_PATH');
  return parts;
}
function mapToObj(m){ const o = {}; for (const [k, v] of m) o[k] = v instanceof Map ? mapToObj(v) : v; return o; }
function getVal(parts){
  let node = tree;
  for (let i = 0; i < parts.length; i++){
    if (!(node instanceof Map)) return null;
    node = node.get(parts[i]);
    if (node === undefined) return null;
  }
  return node instanceof Map ? mapToObj(node) : node;
}
function setVal(parts, value){
  if (value === null || value === undefined) return removeVal(parts);
  let m = tree;
  for (let i = 0; i < parts.length - 1; i++){
    let n = m.get(parts[i]);
    if (!(n instanceof Map)){ n = new Map(); m.set(parts[i], n); }
    m = n;
  }
  m.set(parts[parts.length - 1], value);
}
function removeVal(parts){
  const chain = [];
  let m = tree;
  for (let i = 0; i < parts.length - 1; i++){
    const n = m.get(parts[i]);
    if (!(n instanceof Map)) return;
    chain.push([m, parts[i]]);
    m = n;
  }
  m.delete(parts[parts.length - 1]);
  for (let i = chain.length - 1; i >= 0; i--){
    const [pm, k] = chain[i];
    const child = pm.get(k);
    if (child instanceof Map && child.size === 0) pm.delete(k); else break;
  }
}
function childCount(parts){
  let node = tree;
  for (const k of parts){
    if (!(node instanceof Map)) return 0;
    node = node.get(k);
    if (node === undefined) return 0;
  }
  return node instanceof Map ? node.size : 0;
}

/* ---------- Подписки и уведомления ---------- */
const valueSubs = new Map();
const childSubs = new Map();
function addSub(map, p, conn){ let s = map.get(p); if (!s){ s = new Set(); map.set(p, s); } s.add(conn); }
function delSub(map, p, conn){ const s = map.get(p); if (s){ s.delete(conn); if (!s.size) map.delete(p); } }
function send(conn, m){ if (conn.ws.readyState === 1) conn.ws.send(JSON.stringify(m)); }
function notify(changedParts){
  const changed = changedParts.join('/');
  for (const [p, conns] of valueSubs){
    if (p === changed || changed.startsWith(p + '/') || p.startsWith(changed + '/')){
      const v = getVal(parsePath(p));
      for (const c of conns) send(c, { ev: 'value', path: p, value: v });
    }
  }
}

/* ---------- Комнаты, токены, лимиты входа ---------- */
const rooms = new Map();
const tokens = new Map();
const loginAttempts = new Map();
function loginAllowed(ip){
  const now = Date.now();
  const a = loginAttempts.get(ip);
  if (!a || now > a.until){ loginAttempts.set(ip, { n: 1, until: now + 10 * 60 * 1000 }); return true; }
  if (a.n >= 10) return false;
  a.n++;
  return true;
}

/* ---------- Медиа на диске ---------- */
const mediaTs = new Map();
function mediaFile(id){ return path.join(MEDIA_DIR, id + '.json'); }
function persistMedia(id, rec){
  fs.writeFile(mediaFile(id), JSON.stringify(rec), err => { if (err) console.error('media write:', err.message); });
  mediaTs.set(id, Date.now());
  if (mediaTs.size > 80){
    let oldest = null, ot = Infinity;
    for (const [k, t] of mediaTs) if (t < ot){ ot = t; oldest = k; }
    if (oldest){ mediaTs.delete(oldest); removeVal(['kviz', 'media', oldest]); }
  }
}
async function loadMedia(id){
  try {
    const rec = JSON.parse(await fs.promises.readFile(mediaFile(id), 'utf8'));
    setVal(['kviz', 'media', id], rec);
    mediaTs.set(id, rec.ts || Date.now());
    return rec;
  } catch(e){ return null; }
}

/* ---------- Библиотека фоновой музыки ---------- */
let bgmSaveT = null;
function persistBgm(){
  clearTimeout(bgmSaveT);
  bgmSaveT = setTimeout(() => {
    const v = getVal(['kviz', 'bgm']) || {};
    fs.writeFile(BGM_FILE, JSON.stringify(v), err => { if (err) console.error('bgm write:', err.message); });
  }, 400);
}
try {
  const v = JSON.parse(fs.readFileSync(BGM_FILE, 'utf8'));
  if (v && typeof v === 'object')
    for (const k of Object.keys(v))
      if (/^[A-Za-z0-9_-]{1,64}$/.test(k)) setVal(['kviz', 'bgm', k], v[k]);
} catch(e){}

/* ---------- Права: гость vs ведущий ---------- */
function allowed(conn, op, parts, value){
  const host = conn.tokenExp > Date.now();
  const section = parts[1];
  const size = value === undefined ? 0 : JSON.stringify(value).length;
  if (parts[0] !== 'kviz') return false;
  if (host){
    if (section === 'rooms' && op === 'set' && size > 2 * 1024 * 1024) return false;
    if (section === 'media' && op === 'set' && size > MAX_MSG - 1024) return false;
    return true;
  }
  if (op === 'get' || op === 'sub'){
    if (section === 'rooms') return parts.length === 4 && parts[3] === 'state';
    if (section === 'media') return parts.length === 3;
    if (section === 'bgm') return parts.length >= 2;
    if (section === 'diag') return parts.length === 3;
    return false;
  }
  if (op === 'push') return section === 'rooms' && parts.length === 4 && parts[3] === 'actions' && size <= 4096;
  if (op === 'set') return section === 'diag' && parts.length === 3 && size <= 2048;
  if (op === 'remove') return section === 'diag' && parts.length === 3;
  return false;
}

/* ---------- Обработка команд ---------- */
async function handleOp(conn, m){
  const op = String(m.op || '');
  if (op === 'ping') return { serverTime: Date.now() };
  if (op === 'login'){
    if (!loginAllowed(conn.ip)) throw srvErr('RATE_LIMITED');
    if (!checkPass(String(m.password || ''))) throw srvErr('BAD_PASSWORD');
    const token = crypto.randomBytes(24).toString('hex');
    const exp = Date.now() + TOKEN_TTL;
    tokens.set(token, exp);
    conn.tokenExp = exp;
    return { token, expiresAt: exp };
  }
  if (op === 'auth'){
    const exp = tokens.get(String(m.token || ''));
    if (!exp || exp < Date.now()) throw srvErr('BAD_TOKEN');
    conn.tokenExp = exp;
    return { expiresAt: exp };
  }
  const parts = parsePath(m.path);
  const pStr = parts.join('/');
  const host = conn.tokenExp > Date.now();

  if (op === 'sub'){
    const event = m.event === 'child_added' ? 'child_added' : 'value';
    if (event === 'child_added' && !host) throw srvErr('PERMISSION_DENIED');
    if (!allowed(conn, 'sub', parts)) throw srvErr('PERMISSION_DENIED');
    if (event === 'value'){
      addSub(valueSubs, pStr, conn);
      conn.vSubs.add(pStr);
      send(conn, { ev: 'value', path: pStr, value: getVal(parts) });
    } else {
      addSub(childSubs, pStr, conn);
      conn.cSubs.add(pStr);
      let node = tree;
      for (const k of parts) node = node instanceof Map ? node.get(k) : undefined;
      if (node instanceof Map)
        for (const [key, val] of node) send(conn, { ev: 'child_added', path: pStr, key, value: val });
    }
    return {};
  }
  if (op === 'unsub'){
    delSub(valueSubs, pStr, conn); conn.vSubs.delete(pStr);
    delSub(childSubs, pStr, conn); conn.cSubs.delete(pStr);
    return {};
  }
  if (op === 'get'){
    if (!allowed(conn, 'get', parts)) throw srvErr('PERMISSION_DENIED');
    let v = getVal(parts);
    if (v === null && parts[1] === 'media' && parts.length === 3) v = await loadMedia(parts[2]);
    return { value: v, exists: v !== null };
  }
  if (op === 'set'){
    if (!allowed(conn, 'set', parts, m.value)) throw srvErr('PERMISSION_DENIED');
    if (parts[1] === 'rooms' && parts[3] === 'state'){
      const pin = parts[2];
      if (!rooms.has(pin) && rooms.size >= MAX_ROOMS) throw srvErr('SERVER_BUSY');
      rooms.set(pin, Date.now());
    }
    setVal(parts, m.value);
    if (parts[1] === 'media' && parts.length === 3) persistMedia(parts[2], m.value);
    if (parts[1] === 'bgm') persistBgm();
    notify(parts);
    return {};
  }
  if (op === 'push'){
    if (!allowed(conn, 'push', parts, m.value)) throw srvErr('PERMISSION_DENIED');
    if (childCount(parts) >= MAX_QUEUE){
      let node = tree;
      for (const k of parts) node = node.get(k);
      const first = node.keys().next().value;
      if (first !== undefined) node.delete(first);
    }
    const key = '-' + Date.now().toString(36) + '-' + crypto.randomBytes(3).toString('hex');
    setVal(parts.concat(key), m.value);
    const subs = childSubs.get(pStr);
    if (subs) for (const c of subs) send(c, { ev: 'child_added', path: pStr, key, value: m.value });
    return { key };
  }
  if (op === 'remove'){
    if (!allowed(conn, 'remove', parts)) throw srvErr('PERMISSION_DENIED');
    removeVal(parts);
    if (parts[1] === 'rooms' && parts.length === 3) rooms.delete(parts[2]);
    if (parts[1] === 'media' && parts.length === 3){ mediaTs.delete(parts[2]); fs.unlink(mediaFile(parts[2]), () => {}); }
    if (parts[1] === 'bgm') persistBgm();
    notify(parts);
    return {};
  }
  throw srvErr('BAD_OP');
}

/* ---------- Раздача страницы ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.mp3': 'audio/mpeg'
};
const httpServer = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://local');
  if (u.pathname === '/api/health'){
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, time: Date.now() }));
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD'){ res.writeHead(405); res.end(); return; }
  let p;
  try { p = decodeURIComponent(u.pathname); } catch(e){ res.writeHead(400); res.end(); return; }
  if (p === '/') p = '/index.html';
  if (p.includes('\0')){ res.writeHead(400); res.end(); return; }
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR + path.sep)){ res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, buf) => {
    if (err){ res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Не найдено'); return; }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
});

/* ---------- WebSocket ---------- */
const wss = new WebSocketServer({ server: httpServer, maxPayload: MAX_MSG, path: '/ws' });
wss.on('connection', (ws, req) => {
  const conn = {
    ws,
    ip: String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim(),
    tokenExp: 0, alive: true,
    vSubs: new Set(), cSubs: new Set(),
    bucket: 40, last: Date.now()
  };
  ws._conn = conn;
  ws.on('pong', () => { conn.alive = true; });
  ws.on('message', async data => {
    let m;
    try { m = JSON.parse(data); } catch(e){ return; }
    if (!m || typeof m !== 'object' || m.id == null) return;
    const now = Date.now();
    conn.bucket = Math.min(40, conn.bucket + (now - conn.last) / 1000 * 20);
    conn.last = now;
    if (conn.bucket < 1){ send(conn, { id: m.id, ok: false, error: 'RATE_LIMITED' }); return; }
    conn.bucket -= 1;
    try {
      const r = await handleOp(conn, m);
      send(conn, Object.assign({ id: m.id, ok: true }, r));
    } catch(e){
      send(conn, { id: m.id, ok: false, error: e.code || 'SERVER_ERROR' });
    }
  });
  ws.on('close', () => {
    for (const p of conn.vSubs) delSub(valueSubs, p, conn);
    for (const p of conn.cSubs) delSub(childSubs, p, conn);
  });
  ws.on('error', () => {});
});

/* ---------- Уборка ---------- */
setInterval(() => {
  const now = Date.now();
  for (const [pin, t] of rooms){
    if (now - t > ROOM_GRACE){
      rooms.delete(pin);
      const parts = ['kviz', 'rooms', pin];
      removeVal(parts);
      notify(parts);
    }
  }
  for (const [tk, exp] of tokens) if (exp < now) tokens.delete(tk);
  for (const [ip, a] of loginAttempts) if (now > a.until + 60000) loginAttempts.delete(ip);
  let diag = tree.get('kviz');
  diag = diag instanceof Map ? diag.get('diag') : undefined;
  if (diag instanceof Map)
    for (const [k, v] of diag) if (!v || !v.t || now - v.t > 300000) diag.delete(k);
  wss.clients.forEach(ws => {
    const c = ws._conn;
    if (!c) return;
    if (!c.alive){ ws.terminate(); return; }
    c.alive = false;
    ws.ping();
  });
}, 30000);

httpServer.listen(PORT, () => {
  console.log('Квиз-сервер запущен: http://localhost:' + PORT);
  console.log('Проверка здоровья:   http://localhost:' + PORT + '/api/health');
});