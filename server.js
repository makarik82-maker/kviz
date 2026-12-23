'use strict';
/* ============================================================
   КВИЗОСКОП — сервер. Этапы A–E + G1 (разделы/наборы) + G2 (модерация).
   Запуск: node server.js
   CLI:    node server.js --add-admin ЛОГИН ПАРОЛЬ [--name ИМЯ] [--role owner|admin]
           node server.js --reset-pass ЛОГИН ПАРОЛЬ
           node server.js --del-admin ЛОГИН
           node server.js --list-admins
           node server.js --access open|closed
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
const ADMINS_FILE = path.join(DATA_DIR, 'admins.json');
const PASS_FILE = path.join(DATA_DIR, 'password.json');
const BGM_FILE = path.join(DATA_DIR, 'bgm.json');
const AUDIT_FILE = path.join(DATA_DIR, 'audit.log');
const INVITES_FILE = path.join(DATA_DIR, 'invites.json');
const REQUESTS_FILE = path.join(DATA_DIR, 'requests.json');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const GAMES_FILE = path.join(DATA_DIR, 'games.json');
const PACKS_FILE = path.join(DATA_DIR, 'packs.json');
const SECTIONS_FILE = path.join(DATA_DIR, 'sections.json');
const PACKS_SEED_FILE = path.join(DATA_DIR, 'packs-seed.json');
const SUBMISSIONS_FILE = path.join(DATA_DIR, 'submissions.json');
const PAY_CONFIG_FILE = path.join(DATA_DIR, 'pay-config.json');
const PAYMENTS_FILE = path.join(DATA_DIR, 'payments.json');

const TOKEN_TTL = 24 * 3600 * 1000;
const ROOM_GRACE = 120 * 1000;
const MAX_ROOMS = 50;
const MAX_QUEUE = 200;
const MAX_MSG = 16 * 1024 * 1024;
const LOGIN_RE = /^[a-z0-9_.-]{3,24}$/;
const DAY = 24 * 3600 * 1000;

function srvErr(code){ const e = new Error(code); e.code = code; return e; }
const nid = () => crypto.randomBytes(4).toString('hex');

function audit(action, ip, login, extra){
  const line = new Date().toISOString() + ' ' + (ip || '-') + ' ' + (login || '-') + ' ' + action + (extra ? ' ' + extra : '') + '\n';
  fs.appendFile(AUDIT_FILE, line, () => {});
}

/* ---------- Администраторы ---------- */
function hashPass(p, salt){ return crypto.scryptSync(String(p), salt, 64).toString('hex'); }
function checkPass(p, a){
  const h = Buffer.from(hashPass(p, a.salt), 'hex');
  const g = Buffer.from(a.hash, 'hex');
  return h.length === g.length && crypto.timingSafeEqual(h, g);
}
const normLogin = s => String(s || '').trim().toLowerCase().slice(0, 24);
let admins = [];
let adminsMtime = 0;
function loadAdmins(){
  try {
    const a = JSON.parse(fs.readFileSync(ADMINS_FILE, 'utf8'));
    admins = Array.isArray(a) ? a : [];
    adminsMtime = fs.statSync(ADMINS_FILE).mtimeMs;
  } catch(e){ admins = []; }
}
function saveAdminsSync(){
  fs.writeFileSync(ADMINS_FILE, JSON.stringify(admins, null, 2));
  adminsMtime = fs.statSync(ADMINS_FILE).mtimeMs;
}
function reloadAdminsIfChanged(){
  fs.stat(ADMINS_FILE, (err, st) => { if (!err && st.mtimeMs !== adminsMtime) loadAdmins(); });
}
const findAdmin = lg => admins.find(a => a.login === lg);
const adminById = id => admins.find(a => a.id === id);

function initAdmins(){
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  if (fs.existsSync(ADMINS_FILE)) { loadAdmins(); return; }
  let salt, hash, src;
  if (fs.existsSync(PASS_FILE)){
    const rec = JSON.parse(fs.readFileSync(PASS_FILE, 'utf8'));
    salt = rec.salt; hash = rec.hash; src = 'migration';
  } else {
    const p = process.env.HOST_PASSWORD || crypto.randomBytes(9).toString('base64url');
    salt = crypto.randomBytes(16).toString('hex');
    hash = hashPass(p, salt);
    console.log('\n==============================================');
    console.log('  СОЗДАН ВЛАДЕЛЕЦ: логин owner');
    console.log('  ПАРОЛЬ: ' + p);
    console.log('==============================================\n');
    src = 'generated';
  }
  admins = [{ id: 'owner', login: 'owner', name: 'Владелец', salt, hash, role: 'owner', status: 'active', createdAt: Date.now(), createdBy: src, lastLoginAt: 0 }];
  saveAdminsSync();
  if (src === 'migration') fs.renameSync(PASS_FILE, PASS_FILE + '.migrated');
  console.log('Аккаунт владельца создан: логин owner.');
}

function cliAdmins(){
  const cmd = process.argv[2];
  if (!cmd || !cmd.startsWith('--')) return;
  const i = process.argv.indexOf(cmd);
  const arg = n => process.argv[i + n];
  const opt = (key, d) => { const k = process.argv.indexOf(key); return k > 0 ? process.argv[k + 1] : d; };
  if (cmd === '--list-admins'){
    if (!admins.length) console.log('Нет администраторов.');
    admins.forEach(a => console.log(a.login + ' | ' + a.role + ' | ' + a.status + ' | ' + a.name));
    process.exit(0);
  }
  if (cmd === '--add-admin'){
    const login = normLogin(arg(1) || ''), pass = String(arg(2) || '');
    const role = opt('--role', 'admin') === 'owner' ? 'owner' : 'admin';
    const name = String(opt('--name', login)).slice(0, 24);
    if (!LOGIN_RE.test(login)) { console.error('Логин: 3–24 символа a-z, 0-9, . _ -'); process.exit(1); }
    if (pass.length < 8) { console.error('Пароль минимум 8 символов.'); process.exit(1); }
    if (findAdmin(login)) { console.error('Логин уже существует.'); process.exit(1); }
    const salt = crypto.randomBytes(16).toString('hex');
    admins.push({ id: 'a' + nid(), login, name, salt, hash: hashPass(pass, salt), role, status: 'active', createdAt: Date.now(), createdBy: 'cli', lastLoginAt: 0 });
    saveAdminsSync(); audit('admin_create', 'cli', login, 'role=' + role);
    console.log('Администратор создан: ' + login);
    process.exit(0);
  }
  if (cmd === '--reset-pass'){
    const a = findAdmin(normLogin(arg(1) || '')), pass = String(arg(2) || '');
    if (!a) { console.error('Администратор не найден.'); process.exit(1); }
    if (pass.length < 8) { console.error('Пароль минимум 8 символов.'); process.exit(1); }
    a.salt = crypto.randomBytes(16).toString('hex');
    a.hash = hashPass(pass, a.salt);
    saveAdminsSync(); audit('admin_reset', 'cli', a.login);
    console.log('Пароль обновлён: ' + a.login);
    process.exit(0);
  }
  if (cmd === '--del-admin'){
    const a = findAdmin(normLogin(arg(1) || ''));
    if (!a) { console.error('Администратор не найден.'); process.exit(1); }
    if (a.role === 'owner') { console.error('Аккаунт владельца удалить нельзя.'); process.exit(1); }
    admins = admins.filter(x => x.id !== a.id);
    saveAdminsSync(); audit('admin_delete', 'cli', a.login);
    console.log('Администратор удалён: ' + a.login);
    process.exit(0);
  }
  if (cmd === '--access'){
    const mode = arg(1) === 'open' ? 'open' : 'closed';
    siteConfig = { accessMode: mode, changedBy: 'cli', changedAt: Date.now() };
    saveConfig(); audit('mode_' + mode, 'cli', '-');
    console.log('Режим сайта: ' + mode);
    process.exit(0);
  }
}

/* ---------- Токены ---------- */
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
function activeAdmin(conn){
if (!conn || !(conn.tokenExp > Date.now())) return null;
const a = adminById(conn.adminId);
if (!a || a.status !== 'active') return null;
if (a.role !== 'owner' && a.accessUntil && a.accessUntil < Date.now()) return null;
return a;
}
function ownerAdmin(conn){ const a = activeAdmin(conn); return a && a.role === 'owner' ? a : null; }

/* ---------- Приглашения ---------- */
const INVITE_TTL = 7 * DAY;
let invites = [];
function loadInvites(){
  try { const a = JSON.parse(fs.readFileSync(INVITES_FILE, 'utf8')); invites = Array.isArray(a) ? a : []; }
  catch(e){ invites = []; }
}
function saveInvites(){ fs.writeFileSync(INVITES_FILE, JSON.stringify(invites, null, 2)); }
const newInviteCode = () => 'KVIZ-' + crypto.randomBytes(2).toString('hex').toUpperCase() + '-' + crypto.randomBytes(2).toString('hex').toUpperCase();
function inviteView(iv){
  return { code: iv.code, status: iv.usedBy ? 'used' : (iv.revoked ? 'revoked' : (iv.expiresAt < Date.now() ? 'expired' : 'active')),
    createdAt: iv.createdAt, expiresAt: iv.expiresAt, usedBy: iv.usedBy || null, createdBy: iv.createdBy };
}
const redeemAttempts = new Map();
function redeemAllowed(ip){
  const now = Date.now();
  const a = redeemAttempts.get(ip);
  if (!a || now > a.until){ redeemAttempts.set(ip, { n: 1, until: now + 10 * 60 * 1000 }); return true; }
  if (a.n >= 8) return false;
  a.n++;
  return true;
}

/* ---------- Заявки на доступ ---------- */
let requests = [];
function loadRequests(){
  try { const a = JSON.parse(fs.readFileSync(REQUESTS_FILE, 'utf8')); requests = Array.isArray(a) ? a : []; }
  catch(e){ requests = []; }
}
function saveRequests(){ fs.writeFileSync(REQUESTS_FILE, JSON.stringify(requests, null, 2)); }
const requestAttempts = new Map();
function requestAllowed(ip){
  const now = Date.now();
  const a = requestAttempts.get(ip);
  if (!a || now > a.until){ requestAttempts.set(ip, { n: 1, until: now + 3600000 }); return true; }
  if (a.n >= 5) return false;
  a.n++;
  return true;
}

/* ---------- История игр ---------- */
let games = [];
const roomMeta = new Map();
function loadGames(){
  try { const a = JSON.parse(fs.readFileSync(GAMES_FILE, 'utf8')); games = Array.isArray(a) ? a : []; }
  catch(e){ games = []; }
}
function saveGames(){ fs.writeFileSync(GAMES_FILE, JSON.stringify(games)); }
function recordGame(pin, closedAt){
  const st = getVal(['kviz', 'rooms', pin, 'state']);
  const meta = roomMeta.get(pin) || {};
  roomMeta.delete(pin);
  if (!st) return;
  const players = st.players || {};
  const ids = Object.keys(players);
  const bots = ids.filter(id => players[id] && players[id].bot).length;
  const sorted = ids.map(id => players[id]).sort((a, b) => (b.score || 0) - (a.score || 0));
  games.push({
    id: 'g' + nid(), pin: String(pin),
    pack: (st.pack && st.pack.name) || '—',
    owner: meta.owner || '—', mode: meta.guest ? 'guest' : 'admin',
    auto: !!st.auto,
    players: meta.maxPlayers || ids.length,
    humans: meta.maxHumans || Math.max(0, ids.length - bots),
    bots,
    questions: (Number(st.qIndex) || 0) + 1,
    round: st.round || 1,
    startedAt: st.createdAt || null, closedAt,
    durationSec: st.createdAt ? Math.max(0, Math.round((closedAt - st.createdAt) / 1000)) : null,
    podium: sorted.slice(0, 3).map(p => ({ name: p.name, score: p.score || 0, emoji: p.emoji || '' }))
  });
  if (games.length > 500) games.splice(0, games.length - 500);
  saveGames();
  audit('game_recorded', '-', meta.owner || '-', 'pin=' + pin);
}

/* ---------- Модерация наборов ---------- */
let submissions = [];
const subMediaIdRe = /^sm[a-f0-9]{8}$/;
function subMediaIds(p){
  const ids = [];
  const qs = (p && Array.isArray(p.questions) ? p.questions : []).concat(p && p.final ? [p.final] : []);
  qs.forEach(q => ['image','answerImage','audio'].forEach(k => {
    const r = q && q[k];
    if (r && r.id && subMediaIdRe.test(r.id)) ids.push(r.id);
  }));
  return ids;
}
function loadSubmissions(){
  try { const a = JSON.parse(fs.readFileSync(SUBMISSIONS_FILE, 'utf8')); submissions = Array.isArray(a) ? a : []; }
  catch(e){ submissions = []; }
  submissions.forEach(s => subMediaIds(s.pack).forEach(id => {
    mediaOwner.set(id, s.status === 'approved' ? 'a' : s.status === 'rejected' ? 'sr' : 's');
  }));
}
function saveSubmissions(){ fs.writeFileSync(SUBMISSIONS_FILE, JSON.stringify(submissions)); }
const SUB_MIN_Q = 5, SUB_MAX_Q = 60, SUB_MAX_PENDING = 5, SUB_PER_HOUR = 3;
const SUB_MEDIA_FILES = 10, SUB_MEDIA_BYTES = 20 * 1024 * 1024, SUB_FILE_MAX = 6 * 1024 * 1024;
const subAttempts = new Map();
const subMediaQuota = new Map();
function subAllowed(ip){
  const now = Date.now();
  const a = subAttempts.get(ip);
  if (!a || now > a.until){ subAttempts.set(ip, { n: 1, until: now + 3600000 }); return true; }
  if (a.n >= SUB_PER_HOUR) return false;
  a.n++;
  return true;
}
function subMediaAllowed(ip, size){
  const now = Date.now();
  let a = subMediaQuota.get(ip);
  if (!a || now > a.until){ a = { files: 0, bytes: 0, until: now + 3600000 }; subMediaQuota.set(ip, a); }
  if (a.files >= SUB_MEDIA_FILES || a.bytes + size > SUB_MEDIA_BYTES) return false;
  a.files++; a.bytes += size;
  return true;
}
function subSection(id){
  const s = getVal(['kviz','sections']) || {};
  return s && s[id] ? id : 'mix';
}
function subCleanQuestion(q){
  const opts = (Array.isArray(q.options) ? q.options : []).map(o => String(o == null ? '' : o).trim().slice(0, 120)).filter(Boolean);
  let correct = Number(q.correct);
  if (!Number.isInteger(correct) || correct < 0 || correct >= opts.length) correct = -1;
  const media = k => {
    const r = q[k];
    if (!r) return null;
    if (r.id && subMediaIdRe.test(r.id)) return { id: r.id, name: String(r.name || 'файл').slice(0, 60), mime: String(r.mime || '').slice(0, 40), size: Number(r.size) || 0 };
    const src = String(r.src || '');
    if (/^https?:\/\//i.test(src)) return { src: src.slice(0, 500), name: String(r.name || 'по ссылке').slice(0, 60) };
    if (/^data:image\/svg\+xml/i.test(src) && src.length < 20000) return { src, name: String(r.name || 'svg').slice(0, 60) };
    return null;
  };
  return { q: String(q.q || '').trim().slice(0, 300), options: opts, correct,
    cat: String(q.cat || '').trim().slice(0, 28) || 'Викторина',
    fact: String(q.fact || '').trim().slice(0, 500),
    image: media('image'), answerImage: media('answerImage'), audio: media('audio'),
    time: Math.max(0, Math.min(180, Number(q.time) || 0)) };
}
function subCleanPack(p){
  const qs = (Array.isArray(p.questions) ? p.questions : []).slice(0, SUB_MAX_Q).map(subCleanQuestion);
  const fin = p.final && typeof p.final === 'object' ? subCleanQuestion(p.final) : null;
  if (fin && !fin.cat) fin.cat = 'Финал';
  return { name: String(p.name || '').trim().slice(0, 48), emoji: String(p.emoji || '📄').slice(0, 4), questions: qs, final: fin };
}
function subValidate(p){
  if (!p.name || p.name.length < 3) return 'name';
  if (p.questions.length < SUB_MIN_Q || p.questions.length > SUB_MAX_Q) return 'count';
  const all = p.final ? p.questions.concat([p.final]) : p.questions;
  for (let i = 0; i < all.length; i++){
    const q = all[i];
    if (!q.q || q.options.length < 2 || q.correct < 0) return 'question';
  }
  if (subMediaIds(p).length > SUB_MEDIA_FILES) return 'media';
  return '';
}
function subView(s, withPack){
  const v = { id: s.id, ticket: s.ticket, name: s.name, section: s.section, authorName: s.authorName, contact: s.contact,
    status: s.status, note: s.note || '', createdAt: s.createdAt, updatedAt: s.updatedAt,
    reviewedBy: s.reviewedBy || null, reviewedAt: s.reviewedAt || null, packId: s.packId || null, version: s.version || 0,
    questions: s.pack && s.pack.questions ? s.pack.questions.length : 0 };
  if (withPack) v.pack = s.pack;
  return v;
}
/* ---------- Платежи Robokassa ---------- */
let payCfg = null, payments = [], paySeq = 1000;
const payAttempts = new Map();
const payLookup = new Map();
function payLookupAllowed(ip){
const now = Date.now(), a = payLookup.get(ip);
if (!a || now > a.until){ payLookup.set(ip, { n:1, until: now + 600000 }); return true; }
if (a.n >= 10) return false;
a.n++; return true;
}
const TARIFFS = [
{ id:'start', title:'Старт · 7 дней', days:7, price:490, note:'Один ведущий, все наборы, до 24 игроков в комнате' },
{ id:'month', title:'Месяц · 30 дней', days:30, price:990, note:'Все наборы, авторежим, командный режим, статистика' },
{ id:'corp', title:'Корпоратив · 30 дней', days:30, price:2490, note:'Приоритетная поддержка и помощь с набором под вашу компанию' }
];
const tariffById = id => TARIFFS.find(t => t.id === String(id || ''));
function loadPayConfig(){ try { payCfg = JSON.parse(fs.readFileSync(PAY_CONFIG_FILE,'utf8')); } catch(e){ payCfg = null; } }
function loadPayments(){
try { const a = JSON.parse(fs.readFileSync(PAYMENTS_FILE,'utf8')); payments = Array.isArray(a) ? a : []; } catch(e){ payments = []; }
paySeq = payments.reduce((m,p) => Math.max(m, Number(p.invId) || 0), 1000) + 1;
}
function savePayments(){ fs.writeFileSync(PAYMENTS_FILE, JSON.stringify(payments, null, 1)); }
function payEnabled(){ return !!(payCfg && payCfg.login && payCfg.pass1 && payCfg.pass2); }
function payHash(s){ return crypto.createHash((payCfg && payCfg.hash) || 'md5').update(s, 'utf8').digest('hex'); }
function paySignInit(invId, sum){ return payHash(payCfg.login + ':' + sum + ':' + invId + ':' + payCfg.pass1); }
function paySignResult(sum, invId){ return payHash(sum + ':' + invId + ':' + payCfg.pass2); }
function payAllowed(ip){
const now = Date.now(), a = payAttempts.get(ip);
if (!a || now > a.until){ payAttempts.set(ip, { n:1, until: now + 3600000 }); return true; }
if (a.n >= 6) return false;
a.n++; return true;
}
function payUrl(o){
const sum = Number(o.sum).toFixed(2);
const p = new URLSearchParams({ MerchantLogin: payCfg.login, OutSum: sum, InvId: String(o.invId),
Description: o.desc, SignatureValue: paySignInit(o.invId, sum), Culture: 'ru', Encoding: 'utf-8' });
if (payCfg.test) p.set('IsTest','1');
return 'https://auth.robokassa.ru/Merchant/Index.aspx?' + p.toString();
}
function provisionOrder(o, source){
if (o.status === 'paid') return o;
o.status = 'paid'; o.paidAt = Date.now(); o.source = source || 'robokassa';
const days = Number(o.days) || 0;
const a = o.login ? findAdmin(normLogin(o.login)) : null;
if (a && a.role !== 'owner'){
const base = Math.max(Date.now(), Number(a.accessUntil) || 0);
a.accessUntil = days ? base + days * DAY : 0;
o.grantedLogin = a.login;
saveAdminsSync();
audit('pay_extend', '-', a.login, 'inv=' + o.invId + ' days=' + days);
} else {
const iv = { code: newInviteCode(), createdBy:'robokassa', createdAt: Date.now(), expiresAt: Date.now() + INVITE_TTL,
usedBy:null, usedAt:null, revoked:false, accessDays: days, forEmail: o.email, forOrder: o.invId };
invites.push(iv); saveInvites();
o.inviteCode = iv.code;
audit('pay_invite', '-', o.email, 'inv=' + o.invId + ' code=' + iv.code);
}
savePayments();
return o;
}
/* ---------- Режим сайта и гости ---------- */
let siteConfig = { accessMode: 'closed', changedBy: 'init', changedAt: Date.now() };
let configMtime = 0;
function loadConfig(){
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (c && (c.accessMode === 'open' || c.accessMode === 'closed')) siteConfig = c;
    configMtime = fs.statSync(CONFIG_FILE).mtimeMs;
  } catch(e){}
}
function reloadConfigIfChanged(){
  fs.stat(CONFIG_FILE, (err, st) => { if (!err && st.mtimeMs !== configMtime) loadConfig(); });
}
function saveConfig(){
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(siteConfig, null, 2));
  configMtime = fs.statSync(CONFIG_FILE).mtimeMs;
}
const GUEST_TTL = 6 * 3600 * 1000;
const GUEST_ROOMS_MAX = 20;
const GUEST_ROOMS_PER = 5;
const GUEST_MEDIA_FILES = 15;
const GUEST_MEDIA_BYTES = 30 * 1024 * 1024;
const guestRooms = new Map();
const mediaOwner = new Map();
const guestAttempts = new Map();
function guestAllowed(ip){
  const now = Date.now();
  const a = guestAttempts.get(ip);
  if (!a || now > a.until){ guestAttempts.set(ip, { n: 1, until: now + 10 * 60 * 1000 }); return true; }
  if (a.n >= 10) return false;
  a.n++;
  return true;
}
function activeGuest(conn){ return conn && conn.role === 'guest' && conn.tokenExp > Date.now() ? conn.guestId : null; }
function isHostConn(conn){ return !!activeAdmin(conn) || !!activeGuest(conn); }

/* ---------- Дерево данных ---------- */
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
  if (node === undefined) return null;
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

/* ---------- Подписки ---------- */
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
      const isPacks = p === 'kviz/packs' || p.startsWith('kviz/packs/');
      for (const c of conns) send(c, { ev: 'value', path: p, value: (isPacks && !isHostConn(c)) ? stripPacksValue(v) : v });
    }
  }
}

/* ---------- Комнаты, медиа, музыка ---------- */
const rooms = new Map();
const roomSecrets = new Map();
function stripPackSecrets(pack){
if (!pack || !Array.isArray(pack.questions)) return pack;
pack.questions = pack.questions.map(q => { const c = Object.assign({}, q); delete c.correct; delete c.fact; return c; });
if (pack.final) { const f = Object.assign({}, pack.final); delete f.correct; delete f.fact; pack.final = f; }
return pack;
}
function stripPacksValue(v){
if (!v || typeof v !== 'object') return v;
if (Array.isArray(v.questions)) return stripPackSecrets(Object.assign({}, v, { questions: v.questions.slice() }));
const o = {};
for (const k of Object.keys(v)) o[k] = stripPacksValue(v[k]);
return o;
}
const mediaTs = new Map();
const mediaBytes = new Map();
const MEDIA_CACHE_BYTES = 64 * 1024 * 1024, MEDIA_CACHE_ITEMS = 24;
function trimMediaCache(){
let total = 0;
for (const v of mediaBytes.values()) total += v;
while (mediaTs.size > MEDIA_CACHE_ITEMS || total > MEDIA_CACHE_BYTES){
let oldest = null, ot = Infinity;
for (const [k, t] of mediaTs) if (t < ot && mediaOwner.get(k) !== 'a'){ ot = t; oldest = k; }
if (!oldest){ for (const [k, t] of mediaTs) if (t < ot){ ot = t; oldest = k; } }
if (!oldest) break;
total -= mediaBytes.get(oldest) || 0;
mediaBytes.delete(oldest); mediaTs.delete(oldest);
removeVal(['kviz', 'media', oldest]);
}
}
function mediaFile(id){ return path.join(MEDIA_DIR, id + '.json'); }
function persistMedia(id, rec){
  fs.writeFile(mediaFile(id), JSON.stringify(rec), err => { if (err) console.error('media write:', err.message); });
  mediaTs.set(id, Date.now());
  mediaBytes.set(id, String((rec && rec.data) || '').length);
  trimMediaCache();
}
async function loadMedia(id){
  try {
    const rec = JSON.parse(await fs.promises.readFile(mediaFile(id), 'utf8'));
    setVal(['kviz', 'media', id], rec);
    mediaTs.set(id, rec.ts || Date.now());
    mediaBytes.set(id, String(rec.data || '').length);
trimMediaCache();
    return rec;
  } catch(e){ return null; }
}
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

/* ---------- Разделы и наборы ---------- */
const SECTIONS_DEFAULT = [
  {id:'history', name:'История и события', emoji:'🏛️', order:1},
  {id:'cities', name:'Города и краеведение', emoji:'🏙️', order:2},
  {id:'cinema', name:'Кино и сериалы', emoji:'🎬', order:3},
  {id:'music', name:'Музыка и песни', emoji:'🎵', order:4},
  {id:'science', name:'Наука и космос', emoji:'🔬', order:5},
  {id:'literature', name:'Литература и язык', emoji:'📚', order:6},
  {id:'art', name:'Искусство и культура', emoji:'🎭', order:7},
  {id:'sport', name:'Спорт и игры', emoji:'⚽', order:8},
  {id:'nature', name:'Природа и животные', emoji:'🌿', order:9},
  {id:'tech', name:'Техника и IT', emoji:'💻', order:10},
  {id:'food', name:'Еда и напитки', emoji:'🍽️', order:11},
  {id:'fest', name:'Праздники и традиции', emoji:'🎄', order:12},
  {id:'kids', name:'Детям и школе', emoji:'🎒', order:13},
  {id:'corp', name:'Корпоратив и тимбилдинг', emoji:'🤝', order:14},
  {id:'mix', name:'Разное / микс', emoji:'🎲', order:15}
];
let packsSaveT = null, sectionsSaveT = null;
function persistPacks(){
  clearTimeout(packsSaveT);
  packsSaveT = setTimeout(() => {
    fs.writeFile(PACKS_FILE, JSON.stringify(getVal(['kviz','packs']) || {}), err => { if (err) console.error('packs write:', err.message); });
  }, 400);
}
function persistSections(){
  clearTimeout(sectionsSaveT);
  sectionsSaveT = setTimeout(() => {
    fs.writeFile(SECTIONS_FILE, JSON.stringify(getVal(['kviz','sections']) || {}), err => { if (err) console.error('sections write:', err.message); });
  }, 400);
}
function loadPacksSections(){
  try {
    const p = JSON.parse(fs.readFileSync(PACKS_FILE, 'utf8'));
    if (p && typeof p === 'object') for (const k of Object.keys(p)) if (/^[A-Za-z0-9_-]{1,64}$/.test(k)) setVal(['kviz','packs',k], p[k]);
  } catch(e){}
  try {
    const s = JSON.parse(fs.readFileSync(SECTIONS_FILE, 'utf8'));
    if (s && typeof s === 'object') for (const k of Object.keys(s)) if (/^[A-Za-z0-9_-]{1,64}$/.test(k)) setVal(['kviz','sections',k], s[k]);
  } catch(e){}
}
function seedPacksAndSections(){
  if (!getVal(['kviz','sections'])){
    const o = {};
    SECTIONS_DEFAULT.forEach(s => { o[s.id] = s; });
    setVal(['kviz','sections'], o);
    persistSections();
  }
  const existing = getVal(['kviz','packs']) || {};
  try {
    const seed = JSON.parse(fs.readFileSync(PACKS_SEED_FILE, 'utf8'));
    if (Array.isArray(seed)){
      let added = 0;
      seed.forEach(p => { if (p && p.id && !existing[p.id]){ setVal(['kviz','packs',p.id], p); added++; } });
      if (added){ persistPacks(); console.log('Добавлено наборов из сида: ' + added); }
    }
  } catch(e){}
}

/* ---------- Права ---------- */
function allowed(conn, op, parts, value){
  const host = isHostConn(conn);
  const guest = !!activeGuest(conn);
  const section = parts[1];
  const size = value === undefined ? 0 : JSON.stringify(value).length;
  if (parts[0] !== 'kviz') return false;
  if (host){
    if (guest){
      if (conn.demo && (section === 'packs' || section === 'sections')) return false;
      if (section === 'bgm') return false;
      if (section === 'packs' || section === 'sections') return op === 'get' || op === 'sub';
      if (section === 'media' && op === 'set'){
        if ((conn.mediaCount || 0) >= GUEST_MEDIA_FILES) return false;
        if ((conn.mediaBytes || 0) + size > GUEST_MEDIA_BYTES) return false;
      }
      if (section === 'rooms' && (op === 'set' || op === 'remove') && parts.length >= 3){
        const own = guestRooms.get(parts[2]);
        if (own && own !== conn.guestId) return false;
      }
    }
    if (section === 'rooms' && op === 'set' && size > 2 * 1024 * 1024) return false;
    if (section === 'media' && op === 'set' && size > MAX_MSG - 1024) return false;
    if (section === 'packs' && op === 'set' && size > 1024 * 1024) return false;
    return true;
  }
  if (op === 'get' || op === 'sub'){
    if (siteConfig.accessMode === 'open' && (section === 'packs' || section === 'sections')) return true;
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

/* ---------- Команды ---------- */
async function handleOp(conn, m){
  const op = String(m.op || '');
  if (op === 'ping') return { serverTime: Date.now() };

  if (op === 'login'){
    if (!loginAllowed(conn.ip)) throw srvErr('RATE_LIMITED');
    reloadAdminsIfChanged();
    const login = normLogin(m.login);
    const a = findAdmin(login);
    const ok = a && a.status === 'active' && checkPass(String(m.password || ''), a);
    audit(ok ? 'login_ok' : 'login_fail', conn.ip, login);
    if (a && a.status !== 'active') throw srvErr('ACCOUNT_DISABLED');
    if (!ok) throw srvErr('BAD_PASSWORD');
    if (a.role !== 'owner' && a.accessUntil && a.accessUntil < Date.now()) throw srvErr('ACCESS_EXPIRED');
    const token = crypto.randomBytes(24).toString('hex');
    const exp = Date.now() + TOKEN_TTL;
    tokens.set(token, { exp, adminId: a.id });
    conn.tokenExp = exp; conn.adminId = a.id; conn.role = 'admin';
    a.lastLoginAt = Date.now();
    saveAdminsSync();
    return { token, expiresAt: exp, mustChange: !!a.mustChange, admin: { login: a.login, name: a.name, role: a.role } };
  }

  if (op === 'auth'){
    const rec = tokens.get(String(m.token || ''));
    if (!rec || rec.exp < Date.now()) throw srvErr('BAD_TOKEN');
    if (rec.guestId){
      if (!rec.demo && siteConfig.accessMode !== 'open') throw srvErr('MODE_CLOSED');
      conn.tokenExp = rec.exp; conn.role = 'guest'; conn.guestId = rec.guestId; conn.demo = !!rec.demo;
      return { expiresAt: rec.exp, admin: { login: 'guest', name: 'Гостевой ведущий', role: 'guest' } };
    }
    reloadAdminsIfChanged();
    const a = adminById(rec.adminId);
    if (!a || a.status !== 'active') throw srvErr('BAD_TOKEN');
    if (a.role !== 'owner' && a.accessUntil && a.accessUntil < Date.now()) throw srvErr('ACCESS_EXPIRED');
    conn.tokenExp = rec.exp; conn.adminId = a.id; conn.role = 'admin';
    return { expiresAt: rec.exp, admin: { login: a.login, name: a.name, role: a.role } };
  }

  if (op === 'admin-list'){
    if (!ownerAdmin(conn)) throw srvErr('PERMISSION_DENIED');
    return { admins: admins.map(a => ({ login: a.login, name: a.name, role: a.role, status: a.status, createdAt: a.createdAt, createdBy: a.createdBy, lastLoginAt: a.lastLoginAt || 0, accessUntil: a.accessUntil || 0 })) };
  }
  if (op === 'admin-create'){
    const o = ownerAdmin(conn); if (!o) throw srvErr('PERMISSION_DENIED');
    const login = normLogin(m.login), pass = String(m.password || ''), name = String(m.name || login).slice(0, 24);
    if (!LOGIN_RE.test(login)) throw srvErr('BAD_LOGIN');
    if (pass.length < 8) throw srvErr('BAD_PASSWORD_SHORT');
    if (findAdmin(login)) throw srvErr('LOGIN_TAKEN');
    const salt = crypto.randomBytes(16).toString('hex');
    admins.push({ id: 'a' + nid(), login, name, salt, hash: hashPass(pass, salt), role: 'admin', status: 'active', createdAt: Date.now(), createdBy: o.login, lastLoginAt: 0 });
    saveAdminsSync(); audit('admin_create', conn.ip, o.login, 'target=' + login);
    return {};
  }
  if (op === 'admin-set-status'){
    const o = ownerAdmin(conn); if (!o) throw srvErr('PERMISSION_DENIED');
    const a = findAdmin(normLogin(m.login)); if (!a) throw srvErr('NOT_FOUND');
    if (a.role === 'owner') throw srvErr('PERMISSION_DENIED');
    a.status = m.status === 'active' ? 'active' : 'disabled';
    saveAdminsSync(); audit('admin_status', conn.ip, o.login, 'target=' + a.login + ' status=' + a.status);
    return {};
  }
  if (op === 'admin-delete'){
    const o = ownerAdmin(conn); if (!o) throw srvErr('PERMISSION_DENIED');
    const a = findAdmin(normLogin(m.login)); if (!a) throw srvErr('NOT_FOUND');
    if (a.role === 'owner') throw srvErr('PERMISSION_DENIED');
    admins = admins.filter(x => x.id !== a.id);
    for (const [tk, rec] of tokens) if (rec.adminId === a.id) tokens.delete(tk);
    saveAdminsSync(); audit('admin_delete', conn.ip, o.login, 'target=' + a.login);
    return {};
  }
  if (op === 'admin-reset-pass'){
    const o = ownerAdmin(conn); if (!o) throw srvErr('PERMISSION_DENIED');
    const a = findAdmin(normLogin(m.login)); if (!a) throw srvErr('NOT_FOUND');
    const temp = crypto.randomBytes(6).toString('base64url');
    a.salt = crypto.randomBytes(16).toString('hex');
    a.hash = hashPass(temp, a.salt);
    a.mustChange = true;
    for (const [tk, rec] of tokens) if (rec.adminId === a.id) tokens.delete(tk);
    saveAdminsSync(); audit('admin_reset', conn.ip, o.login, 'target=' + a.login);
    return { tempPassword: temp };
  }
  if (op === 'change-pass'){
    const a = activeAdmin(conn); if (!a) throw srvErr('PERMISSION_DENIED');
    const pass = String(m.password || '');
    if (pass.length < 8) throw srvErr('BAD_PASSWORD_SHORT');
    a.salt = crypto.randomBytes(16).toString('hex');
    a.hash = hashPass(pass, a.salt);
    a.mustChange = false;
    saveAdminsSync(); audit('pass_change', conn.ip, a.login);
    return {};
  }

  if (op === 'invite-create'){
    const o = ownerAdmin(conn); if (!o) throw srvErr('PERMISSION_DENIED');
    const iv = { code: newInviteCode(), createdBy: o.login, createdAt: Date.now(), expiresAt: Date.now() + INVITE_TTL, usedBy: null, usedAt: null, revoked: false };
    invites.push(iv); saveInvites(); audit('invite_create', conn.ip, o.login, iv.code);
    return { invite: inviteView(iv) };
  }
  if (op === 'invite-list'){
    if (!ownerAdmin(conn)) throw srvErr('PERMISSION_DENIED');
    return { invites: invites.map(inviteView).sort((x, y) => y.createdAt - x.createdAt) };
  }
  if (op === 'invite-revoke'){
    const o = ownerAdmin(conn); if (!o) throw srvErr('PERMISSION_DENIED');
    const iv = invites.find(x => x.code === String(m.code || '')); if (!iv) throw srvErr('NOT_FOUND');
    iv.revoked = true; saveInvites(); audit('invite_revoke', conn.ip, o.login, iv.code);
    return {};
  }
  if (op === 'invite-redeem'){
    if (!redeemAllowed(conn.ip)) throw srvErr('RATE_LIMITED');
    const code = String(m.code || '').trim().toUpperCase();
    const login = normLogin(m.login), pass = String(m.password || ''), name = String(m.name || login).slice(0, 24);
    const iv = invites.find(x => x.code === code);
    if (!iv || iv.usedBy || iv.revoked || iv.expiresAt < Date.now()) throw srvErr('BAD_INVITE');
    if (!LOGIN_RE.test(login)) throw srvErr('BAD_LOGIN');
    if (pass.length < 8) throw srvErr('BAD_PASSWORD_SHORT');
    if (findAdmin(login)) throw srvErr('LOGIN_TAKEN');
    const salt = crypto.randomBytes(16).toString('hex');
    const rec = { id: 'a' + nid(), login, name, salt, hash: hashPass(pass, salt), role: 'admin', status: 'active', createdAt: Date.now(), createdBy: 'invite:' + code, lastLoginAt: Date.now(), accessUntil: iv.accessDays ? Date.now() + Number(iv.accessDays) * DAY : 0 };
    admins.push(rec);
    iv.usedBy = login; iv.usedAt = Date.now();
    const rq = requests.find(x => x.inviteCode === iv.code);
    if (rq){ rq.inviteUsed = true; saveRequests(); }
    saveAdminsSync(); saveInvites();
    audit('invite_redeem', conn.ip, login, code);
    const token = crypto.randomBytes(24).toString('hex');
    const exp = Date.now() + TOKEN_TTL;
    tokens.set(token, { exp, adminId: rec.id });
    conn.tokenExp = exp; conn.adminId = rec.id; conn.role = 'admin';
    return { token, expiresAt: exp, admin: { login: rec.login, name: rec.name, role: rec.role } };
  }

  if (op === 'audit-read'){
    if (!ownerAdmin(conn)) throw srvErr('PERMISSION_DENIED');
    let txt = '';
    try { txt = fs.readFileSync(AUDIT_FILE, 'utf8'); } catch(e){}
    return { lines: txt.split('\n').filter(Boolean).slice(-200).reverse() };
  }

  if (op === 'request-create'){
    if (!requestAllowed(conn.ip)) throw srvErr('RATE_LIMITED');
    const name = String(m.name || '').trim().slice(0, 24);
    const contact = String(m.contact || '').trim().slice(0, 64);
    const comment = String(m.comment || '').trim().slice(0, 200);
    if (!name || !contact) throw srvErr('BAD_REQUEST');
    const rec = { id: 'r' + nid(), ticket: 'REQ-' + crypto.randomBytes(2).toString('hex').toUpperCase() + '-' + crypto.randomBytes(2).toString('hex').toUpperCase(),
      name, contact, comment, status: 'pending', createdAt: Date.now(), ip: conn.ip, decidedBy: null, decidedAt: null, inviteCode: null, inviteUsed: false };
    requests.push(rec); saveRequests();
    audit('request_create', conn.ip, '-', rec.ticket);
    return { ticket: rec.ticket };
  }
  if (op === 'request-status'){
    const rec = requests.find(x => x.ticket === String(m.ticket || '').trim().toUpperCase());
    if (!rec) throw srvErr('NOT_FOUND');
    return { status: rec.status, name: rec.name, inviteCode: rec.status === 'approved' ? rec.inviteCode : null, inviteUsed: rec.inviteUsed, decidedAt: rec.decidedAt };
  }
  if (op === 'request-list'){
    if (!ownerAdmin(conn)) throw srvErr('PERMISSION_DENIED');
    return { requests: requests.slice().sort((x, y) => y.createdAt - x.createdAt).map(r => {
      const iv = r.inviteCode ? invites.find(v => v.code === r.inviteCode) : null;
      return { id: r.id, ticket: r.ticket, name: r.name, contact: r.contact, comment: r.comment, status: r.status, createdAt: r.createdAt, inviteCode: r.inviteCode, inviteUsed: r.inviteUsed, decidedBy: r.decidedBy, inviteExpiresAt: iv ? iv.expiresAt : null, inviteRevoked: iv ? !!iv.revoked : false };
    }) };
  }
  if (op === 'request-decide'){
    const o = ownerAdmin(conn); if (!o) throw srvErr('PERMISSION_DENIED');
    const rec = requests.find(x => x.id === String(m.id || '')); if (!rec) throw srvErr('NOT_FOUND');
    if (rec.status !== 'pending') throw srvErr('BAD_STATE');
    if (m.decision === 'approve'){
      const iv = { code: newInviteCode(), createdBy: o.login, createdAt: Date.now(), expiresAt: Date.now() + INVITE_TTL, usedBy: null, usedAt: null, revoked: false, forRequest: rec.ticket };
      invites.push(iv); saveInvites();
      rec.status = 'approved'; rec.inviteCode = iv.code; rec.decidedBy = o.login; rec.decidedAt = Date.now();
      audit('request_approve', conn.ip, o.login, rec.ticket + ' invite=' + iv.code);
    } else {
      rec.status = 'rejected'; rec.decidedBy = o.login; rec.decidedAt = Date.now();
      audit('request_reject', conn.ip, o.login, rec.ticket);
    }
    saveRequests();
    return { inviteCode: rec.inviteCode };
  }

  if (op === 'games-list'){
    if (!ownerAdmin(conn)) throw srvErr('PERMISSION_DENIED');
    return { games: games.slice().sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0)) };
  }

  if (op === 'submit-media'){
    const data = String(m.data || '');
    if (!data.startsWith('data:')) throw srvErr('BAD_MEDIA');
    if (data.length > SUB_FILE_MAX) throw srvErr('MEDIA_TOO_BIG');
    if (!subMediaAllowed(conn.ip, data.length)) throw srvErr('MEDIA_QUOTA');
    const id = 'sm' + nid();
    const rec = { id, data, mime: String(m.mime || '').slice(0, 40), name: String(m.name || 'файл').slice(0, 60), size: Number(m.size) || data.length, ts: Date.now() };
    setVal(['kviz','media',id], rec);
    mediaOwner.set(id, 's');
    persistMedia(id, rec);
    return { mediaId: id };
  }
  if (op === 'pack-submit'){
    if (!subAllowed(conn.ip)) throw srvErr('RATE_LIMITED');
    const pack = subCleanPack(m.pack || {});
    if (subValidate(pack)) throw srvErr('BAD_PACK');
    const ticket = String(m.ticket || '').trim().toUpperCase();
    let rec = null;
    if (ticket){
      rec = submissions.find(x => x.ticket === ticket);
      if (!rec) throw srvErr('NOT_FOUND');
      if (rec.status === 'approved') throw srvErr('BAD_STATE');
    } else {
      const mine = submissions.filter(x => x.ip === conn.ip && x.status !== 'approved').length;
      if (mine >= SUB_MAX_PENDING) throw srvErr('TOO_MANY_PENDING');
      rec = { id: 's' + nid(), ticket: 'SET-' + crypto.randomBytes(2).toString('hex').toUpperCase() + '-' + crypto.randomBytes(2).toString('hex').toUpperCase(),
        ip: conn.ip, createdAt: Date.now(), packId: null, version: 0 };
      submissions.push(rec);
    }
    rec.pack = pack;
    rec.name = pack.name;
    rec.section = subSection(m.section);
    rec.authorName = String(m.authorName || '').trim().slice(0, 40);
    rec.contact = String(m.contact || '').trim().slice(0, 64);
    rec.status = 'pending'; rec.note = ''; rec.reviewedBy = null; rec.reviewedAt = null; rec.updatedAt = Date.now();
    subMediaIds(pack).forEach(id => { if (mediaOwner.has(id)) mediaOwner.set(id, 's'); });
    if (submissions.length > 500) submissions.splice(0, submissions.length - 500);
    saveSubmissions();
    audit('pack_submit', conn.ip, rec.authorName || '-', rec.ticket);
    return { ticket: rec.ticket, submissionId: rec.id };
  }
  if (op === 'pack-submission-status'){
    const rec = submissions.find(x => x.ticket === String(m.ticket || '').trim().toUpperCase());
    if (!rec) throw srvErr('NOT_FOUND');
    return subView(rec, true);
  }
  if (op === 'pack-submission-mine'){
    return { submissions: submissions.filter(x => x.ip === conn.ip).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map(s => subView(s, false)) };
  }
  if (op === 'pack-submission-list'){
    if (!activeAdmin(conn)) throw srvErr('PERMISSION_DENIED');
    return { submissions: submissions.slice().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map(s => subView(s, true)) };
  }
  if (op === 'pack-submission-decide'){
    const a = activeAdmin(conn); if (!a) throw srvErr('PERMISSION_DENIED');
    const rec = submissions.find(x => x.id === String(m.id || '')); if (!rec) throw srvErr('NOT_FOUND');
    if (rec.status === 'approved') throw srvErr('BAD_STATE');
    if (m.decision === 'approve'){
      const section = subSection(m.section || rec.section);
      const packId = rec.packId || ('sub-' + rec.id);
      const prev = getVal(['kviz','packs',packId]);
      const version = ((prev && Number(prev.version)) || 0) + 1;
      const pub = Object.assign({}, rec.pack, { id: packId, custom: true, server: true, source: 'community',
        section, owner: rec.authorName || 'сообщество', version, status: 'published', updatedAt: Date.now() });
      setVal(['kviz','packs',packId], pub);
      persistPacks();
      subMediaIds(pub).forEach(id => mediaOwner.set(id, 'a'));
      rec.status = 'approved'; rec.packId = packId; rec.section = section; rec.version = version;
      rec.note = String(m.note || '').trim().slice(0, 300);
      rec.reviewedBy = a.login; rec.reviewedAt = Date.now(); rec.updatedAt = Date.now();
      audit('pack_approve', conn.ip, a.login, rec.ticket + ' -> ' + packId);
      notify(['kviz','packs']);
    } else {
      const note = String(m.note || '').trim().slice(0, 300);
      if (!note) throw srvErr('NOTE_REQUIRED');
      rec.status = 'rejected'; rec.note = note; rec.reviewedBy = a.login; rec.reviewedAt = Date.now(); rec.updatedAt = Date.now();
      subMediaIds(rec.pack).forEach(id => { if (mediaOwner.get(id) === 's') mediaOwner.set(id, 'sr'); });
      audit('pack_reject', conn.ip, a.login, rec.ticket);
    }
    saveSubmissions();
    return { status: rec.status, packId: rec.packId || null };
  }
  if (op === 'invite-delete'){
    const o = ownerAdmin(conn); if (!o) throw srvErr('PERMISSION_DENIED');
    const i = invites.findIndex(x => x.code === String(m.code || ''));
    if (i < 0) throw srvErr('NOT_FOUND');
    const code = invites[i].code;
    invites.splice(i, 1);
    saveInvites(); audit('invite_delete', conn.ip, o.login, code);
    return {};
  }
  if (op === 'request-delete'){
    const o = ownerAdmin(conn); if (!o) throw srvErr('PERMISSION_DENIED');
    const i = requests.findIndex(x => x.id === String(m.id || ''));
    if (i < 0) throw srvErr('NOT_FOUND');
    const t = requests[i].ticket;
    requests.splice(i, 1);
    saveRequests(); audit('request_delete', conn.ip, o.login, t);
    return {};
  }
  if (op === 'pack-submission-delete'){
    const ad = activeAdmin(conn); if (!ad) throw srvErr('PERMISSION_DENIED');
    const i = submissions.findIndex(x => x.id === String(m.id || ''));
    if (i < 0) throw srvErr('NOT_FOUND');
    const rec = submissions[i];
    if (rec.status !== 'approved') subMediaIds(rec.pack).forEach(id => { if (mediaOwner.get(id) === 's') mediaOwner.set(id, 'sr'); });
    submissions.splice(i, 1);
    saveSubmissions(); audit('submission_delete', conn.ip, ad.login, rec.ticket);
    return {};
  }
  if (op === 'room-secret'){
    if (!isHostConn(conn)) throw srvErr('PERMISSION_DENIED');
    const pin = String(m.pin || '');
    if (!/^\d{5}$/.test(pin)) throw srvErr('BAD_PATH');
    const qs = Array.isArray(m.qs) ? m.qs.slice(0, 200).map(x => ({ correct: Number(x.correct) || 0, fact: String(x.fact || '').slice(0, 500) })) : [];
    roomSecrets.set(pin, { qs });
    return {};
  }
  if (op === 'reveal-info'){
    if (!isHostConn(conn)) throw srvErr('PERMISSION_DENIED');
    const s = roomSecrets.get(String(m.pin || ''));
    const i = Number(m.qIndex) || 0;
    if (!s || !s.qs || !s.qs[i]) throw srvErr('NOT_FOUND');
    return { correct: s.qs[i].correct, fact: s.qs[i].fact };
  }
  if (op === 'login-demo'){
    if (!guestAllowed(conn.ip)) throw srvErr('RATE_LIMITED');
    const gid = 'd' + nid();
    const token = crypto.randomBytes(24).toString('hex');
    const exp = Date.now() + GUEST_TTL;
    tokens.set(token, { exp, guestId: gid, demo: true });
    conn.tokenExp = exp; conn.role = 'guest'; conn.guestId = gid; conn.demo = true; conn.mediaCount = 0; conn.mediaBytes = 0;
    audit('demo_login', conn.ip, gid);
    return { token, expiresAt: exp, admin: { login: 'demo', name: 'Демо-ведущий', role: 'guest' } };
  }
  if (op === 'pay-tariffs') return { enabled: payEnabled(), test: !!(payCfg && payCfg.test), tariffs: TARIFFS };
  if (op === 'pay-create'){
    if (!payEnabled()) throw srvErr('PAY_DISABLED');
    if (!payAllowed(conn.ip)) throw srvErr('RATE_LIMITED');
    const t = tariffById(m.tariff); if (!t) throw srvErr('BAD_TARIFF');
    if (!m.consent) throw srvErr('CONSENT_REQUIRED');
    const email = String(m.email || '').trim().slice(0,64);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw srvErr('BAD_EMAIL');
    const lg = normLogin(m.login || '');
    if (lg && !findAdmin(lg)) throw srvErr('LOGIN_NOT_FOUND');
    const o = { invId: paySeq++, tariff: t.id, days: t.days, sum: t.price,
      desc: 'Доступ к сервису Квизоскоп: ' + t.title, email, login: lg, status:'new',
      createdAt: Date.now(), paidAt:null, inviteCode:null, grantedLogin:null, note:'' };
    payments.push(o); savePayments();
    audit('pay_create', conn.ip, email, 'inv=' + o.invId + ' ' + t.id);
    return { invId: o.invId, sum: o.sum, url: payUrl(o) };
  }
    if (op === 'pay-status'){
    if (!payLookupAllowed(conn.ip)) throw srvErr('RATE_LIMITED');
    const em = String(m.email || '').trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) throw srvErr('BAD_EMAIL');
    const id = String(m.invId || '').trim();
    let o = null;
    if (id){
      o = payments.find(x => String(x.invId) === id);
      if (!o) throw srvErr('NOT_FOUND');
      if (String(o.email).toLowerCase() !== em) throw srvErr('EMAIL_MISMATCH');
    } else {
      const mine = payments.filter(x => String(x.email).toLowerCase() === em);
      if (!mine.length) throw srvErr('NOT_FOUND');
      o = mine.filter(x => x.status === 'paid').sort((a,b) => (b.paidAt||0) - (a.paidAt||0))[0]
          || mine.sort((a,b) => (b.createdAt||0) - (a.createdAt||0))[0];
    }
    return { invId:o.invId, status:o.status, sum:o.sum, tariff:o.tariff, days:o.days, paidAt:o.paidAt, inviteCode:o.inviteCode, grantedLogin:o.grantedLogin };
  }
  if (op === 'pay-list'){
    if (!ownerAdmin(conn)) throw srvErr('PERMISSION_DENIED');
    return { enabled: payEnabled(), test: !!(payCfg && payCfg.test),
      payments: payments.slice().sort((a,b) => (b.createdAt||0) - (a.createdAt||0)).slice(0,300) };
  }
  if (op === 'pay-mark-paid'){
    const o2 = ownerAdmin(conn); if (!o2) throw srvErr('PERMISSION_DENIED');
    const o = payments.find(x => String(x.invId) === String(m.invId || '')); if (!o) throw srvErr('NOT_FOUND');
    provisionOrder(o, 'manual:' + o2.login);
    return { status:o.status, inviteCode:o.inviteCode, grantedLogin:o.grantedLogin };
  }
  if (op === 'pay-refund'){
    const o2 = ownerAdmin(conn); if (!o2) throw srvErr('PERMISSION_DENIED');
    const o = payments.find(x => String(x.invId) === String(m.invId || '')); if (!o) throw srvErr('NOT_FOUND');
    o.status = 'refunded'; o.note = String(m.note || '').slice(0,200); o.refundedAt = Date.now();
    if (o.inviteCode){
    const iv = invites.find(v => v.code === o.inviteCode);
    if (iv){
    if (!iv.usedBy) iv.revoked = true;
    else { const ua = findAdmin(iv.usedBy); if (ua && ua.role !== 'owner'){ ua.accessUntil = Date.now(); saveAdminsSync(); } }
    saveInvites();
  }
  }
    if (o.grantedLogin){ const a = findAdmin(o.grantedLogin); if (a && a.role !== 'owner'){ a.accessUntil = Date.now(); saveAdminsSync(); } }
    savePayments(); audit('pay_refund', conn.ip, o2.login, 'inv=' + o.invId);
    return {};
  }
  if (op === 'demo-pool'){
    if (!conn.demo) throw srvErr('PERMISSION_DENIED');
    if (!guestAllowed(conn.ip)) throw srvErr('RATE_LIMITED');
    const all = getVal(['kviz','packs']) || {};
    const ids = Object.keys(all).filter(k => all[k] && Array.isArray(all[k].questions) && all[k].questions.length);
    for (let i = ids.length - 1; i > 0; i--){ const j = Math.floor(Math.random()*(i+1)); const t = ids[i]; ids[i] = ids[j]; ids[j] = t; }
    return { packs: ids.slice(0,5).map(k => all[k]) };
  }
  if (op === 'pubinfo') return { accessMode: siteConfig.accessMode };
  if (op === 'login-guest'){
    if (siteConfig.accessMode !== 'open') throw srvErr('MODE_CLOSED');
    if (!guestAllowed(conn.ip)) throw srvErr('RATE_LIMITED');
    const gid = 'g' + nid();
    const token = crypto.randomBytes(24).toString('hex');
    const exp = Date.now() + GUEST_TTL;
    tokens.set(token, { exp, guestId: gid });
    conn.tokenExp = exp; conn.role = 'guest'; conn.guestId = gid; conn.mediaCount = 0; conn.mediaBytes = 0;
    audit('guest_login', conn.ip, gid);
    return { token, expiresAt: exp, admin: { login: 'guest', name: 'Гостевой ведущий', role: 'guest' } };
  }
  if (op === 'set-access-mode'){
    const o = ownerAdmin(conn); if (!o) throw srvErr('PERMISSION_DENIED');
    const mode = m.mode === 'open' ? 'open' : 'closed';
    siteConfig = { accessMode: mode, changedBy: o.login, changedAt: Date.now() };
    saveConfig(); audit('mode_' + mode, conn.ip, o.login);
    return { accessMode: mode };
  }

  const parts = parsePath(m.path);
  const pStr = parts.join('/');

  if (op === 'sub'){
    const event = m.event === 'child_added' ? 'child_added' : 'value';
    if (event === 'child_added'){
      const g = activeGuest(conn);
      if (g){
        if (!(parts[1] === 'rooms' && parts.length >= 3 && guestRooms.get(parts[2]) === g)) throw srvErr('PERMISSION_DENIED');
      } else if (!activeAdmin(conn)) throw srvErr('PERMISSION_DENIED');
    }
    if (!allowed(conn, 'sub', parts)) throw srvErr('PERMISSION_DENIED');
    if (event === 'value'){
      addSub(valueSubs, pStr, conn); conn.vSubs.add(pStr);
      let v0 = getVal(parts);
      if (parts[1] === 'packs' && !isHostConn(conn)) v0 = stripPacksValue(v0);
      send(conn, { ev: 'value', path: pStr, value: v0 });
    } else {
      addSub(childSubs, pStr, conn); conn.cSubs.add(pStr);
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
    if (parts[1] === 'packs' && !isHostConn(conn)) v = stripPacksValue(v);
    return { value: v, exists: v !== null };
  }
  if (op === 'set'){
    if (!allowed(conn, 'set', parts, m.value)) throw srvErr('PERMISSION_DENIED');
    if (parts[1] === 'rooms' && parts[3] === 'state'){
      const pin = parts[2];
      if (conn.demo && m.value && m.value.players && Object.keys(m.value.players).length > 5) throw srvErr('SERVER_BUSY');
      const g = activeGuest(conn);
      if (g){
        const owner = guestRooms.get(pin);
        if (owner && owner !== g) throw srvErr('PERMISSION_DENIED');
        if (!owner){
          let mine = 0;
          for (const v of guestRooms.values()) if (v === g) mine++;
          if (mine >= GUEST_ROOMS_PER || guestRooms.size >= GUEST_ROOMS_MAX) throw srvErr('SERVER_BUSY');
          guestRooms.set(pin, g);
        }
      }
      if (!rooms.has(pin) && rooms.size >= MAX_ROOMS) throw srvErr('SERVER_BUSY');
      rooms.set(pin, Date.now());
      const meta = roomMeta.get(pin) || { maxPlayers: 0, maxHumans: 0 };
      const ppl = (m.value && m.value.players) ? Object.keys(m.value.players) : [];
      const hum = ppl.filter(id => !(m.value.players[id] && m.value.players[id].bot)).length;
      meta.maxPlayers = Math.max(meta.maxPlayers, ppl.length);
      meta.maxHumans = Math.max(meta.maxHumans, hum);
      if (!meta.owner){
        const ad = activeAdmin(conn);
        meta.owner = ad ? ad.login : 'guest:' + (conn.guestId || '?');
        meta.guest = !ad;
      }
      roomMeta.set(pin, meta);
    }
    let storeVal = m.value;
    if (parts[1] === 'rooms' && parts[3] === 'state' && storeVal && storeVal.pack){
      storeVal = Object.assign({}, storeVal, { pack: stripPackSecrets(storeVal.pack) });
      const pin2 = parts[2];
      if (storeVal.phase === 'reveal' && roomSecrets.has(pin2)){
        const s2 = roomSecrets.get(pin2);
        const i2 = Number(storeVal.qIndex) || 0;
        storeVal = Object.assign({}, storeVal, { revealInfo: s2.qs && s2.qs[i2] ? { correct: s2.qs[i2].correct, fact: s2.qs[i2].fact } : null });
      } else if (storeVal.revealInfo){
        storeVal = Object.assign({}, storeVal, { revealInfo: null });
      }
    }
    setVal(parts, storeVal);
    if (parts[1] === 'media' && parts.length === 3){
      if (activeGuest(conn)){
        conn.mediaCount = (conn.mediaCount || 0) + 1;
        conn.mediaBytes = (conn.mediaBytes || 0) + JSON.stringify(m.value).length;
        mediaOwner.set(parts[2], 'g');
      }
      persistMedia(parts[2], m.value);
    }
    if (parts[1] === 'bgm') persistBgm();
    if (parts[1] === 'packs') persistPacks();
    if (parts[1] === 'sections') persistSections();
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
    const key = '-' + Date.now().toString(36) + '-' + nid();
    setVal(parts.concat(key), m.value);
    const subs = childSubs.get(pStr);
    if (subs) for (const c of subs) send(c, { ev: 'child_added', path: pStr, key, value: m.value });
    return { key };
  }
  if (op === 'remove'){
    if (!allowed(conn, 'remove', parts)) throw srvErr('PERMISSION_DENIED');
    if (parts[1] === 'rooms' && parts.length === 3){
      recordGame(parts[2], Date.now());
      rooms.delete(parts[2]);
      guestRooms.delete(parts[2]);
      roomSecrets.delete(parts[2]);
    }
    removeVal(parts);
    if (parts[1] === 'media' && parts.length === 3){
      mediaTs.delete(parts[2]); mediaBytes.delete(parts[2]); mediaOwner.delete(parts[2]);
      fs.unlink(mediaFile(parts[2]), () => {});
    }
    if (parts[1] === 'bgm') persistBgm();
    if (parts[1] === 'packs') persistPacks();
    if (parts[1] === 'sections') persistSections();
    notify(parts);
    return {};
  }
  throw srvErr('BAD_OP');
}

/* ---------- Статика ---------- */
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
    res.end(JSON.stringify({ ok: true, rooms: rooms.size, admins: admins.length, packs: Object.keys(getVal(['kviz','packs']) || {}).length, subs: submissions.length, time: Date.now() }));
    return;
  }
  if (u.pathname === '/api/pay/result'){
    if (req.method !== 'POST'){ res.writeHead(405); res.end('method'); return; }
    let body = '';
    req.on('data', c => { body += c; if (body.length > 65536) req.destroy(); });
    req.on('end', () => {
      const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
      try {
        const f = new URLSearchParams(body);
        const outSum = f.get('OutSum') || '', invId = f.get('InvId') || '', sig = (f.get('SignatureValue') || '').toLowerCase();
        if (!payEnabled() || !outSum || !invId || !sig){ res.writeHead(400); res.end('bad request'); return; }
        if (paySignResult(outSum, invId).toLowerCase() !== sig){ audit('pay_badsign', ip, '-', 'inv=' + invId); res.writeHead(400); res.end('bad signature'); return; }
        const o = payments.find(x => String(x.invId) === String(invId));
        if (!o){ res.writeHead(404); res.end('no order'); return; }
        if (Math.abs(Number(outSum) - Number(o.sum)) > 0.01){ audit('pay_badsum', ip, '-', 'inv=' + invId); res.writeHead(400); res.end('bad sum'); return; }
        provisionOrder(o, 'robokassa');
        res.writeHead(200, { 'Content-Type':'text/plain; charset=utf-8' });
        res.end('OK' + invId);
      } catch(e){ res.writeHead(500); res.end('error'); }
    });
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
    tokenExp: 0, adminId: null, role: null, guestId: null, alive: true,
    vSubs: new Set(), cSubs: new Set(),
    mediaCount: 0, mediaBytes: 0,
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
      send(conn, Object.assign({}, r, { id: m.id, ok: true }));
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
let lagMark = Date.now(), perfTick = 0;
setInterval(() => {
const now = Date.now(), lag = now - lagMark - 1000;
lagMark = now;
const m = process.memoryUsage();
perfTick++;
if (lag > 400 || m.rss > 350 * 1024 * 1024 || perfTick % 60 === 0){
fs.appendFile(path.join(DATA_DIR, 'perf.log'),
new Date().toISOString() + ' lag=' + lag + 'ms rss=' + Math.round(m.rss / 1048576) +
'MB heap=' + Math.round(m.heapUsed / 1048576) + 'MB rooms=' + rooms.size +
' ws=' + wss.clients.size + ' media=' + mediaTs.size + '\n', () => {});
}
}, 1000);
/* ---------- Уборка ---------- */
setInterval(() => {
  const now = Date.now();
  for (const [pin, t] of rooms){
    if (now - t > ROOM_GRACE){
      rooms.delete(pin);
      recordGame(pin, now);
      const parts = ['kviz', 'rooms', pin];
      removeVal(parts);
      guestRooms.delete(pin);
      roomSecrets.delete(pin);
      notify(parts);
    }
  }
  for (const [pin] of guestRooms) if (!rooms.has(pin)) guestRooms.delete(pin);

  const week = 7 * DAY, month = 30 * DAY;
  for (const [id, own] of mediaOwner){
    if (own === 'a') continue;
    const lim = own === 's' ? month : week;
    const v = getVal(['kviz', 'media', id]);
    if (!v || !v.ts || now - v.ts > lim){
      mediaOwner.delete(id); mediaTs.delete(id); mediaBytes.delete(id);
      removeVal(['kviz', 'media', id]);
      fs.unlink(mediaFile(id), () => {});
    }
  }
  const kept = submissions.filter(s => s.status === 'approved' || now - (s.updatedAt || s.createdAt || 0) < month);
  if (kept.length !== submissions.length){ submissions = kept; saveSubmissions(); }
  for (const [ip, a] of subAttempts) if (now > a.until + 60000) subAttempts.delete(ip);
  for (const [ip, a] of subMediaQuota) if (now > a.until + 60000) subMediaQuota.delete(ip);
  for (const [ip, a] of guestAttempts) if (now > a.until + 60000) guestAttempts.delete(ip);
  for (const [ip, a] of redeemAttempts) if (now > a.until + 60000) redeemAttempts.delete(ip);
  for (const [ip, a] of requestAttempts) if (now > a.until + 60000) requestAttempts.delete(ip);
  for (const [ip, a] of loginAttempts) if (now > a.until + 60000) loginAttempts.delete(ip);
  for (const [ip, a] of payAttempts) if (now > a.until + 60000) payAttempts.delete(ip);
  for (const [ip, a] of payLookup) if (now > a.until + 60000) payLookup.delete(ip);
  let payChanged = false;
  payments.forEach(o => { if (o.status === 'new' && now - o.createdAt > DAY){ o.status = 'expired'; payChanged = true; } });
  if (payChanged) savePayments();
  for (const [tk, rec] of tokens) if (rec.exp < now) tokens.delete(tk);

  let diag = tree.get('kviz');
  diag = diag instanceof Map ? diag.get('diag') : undefined;
  if (diag instanceof Map)
    for (const [k, v] of diag) if (!v || !v.t || now - v.t > 300000) diag.delete(k);

  reloadConfigIfChanged();
  reloadAdminsIfChanged();
  wss.clients.forEach(ws => {
    const c = ws._conn;
    if (!c) return;
    if (!c.alive){ ws.terminate(); return; }
    c.alive = false;
    ws.ping();
  });
}, 30000);

/* ---------- Старт ---------- */
initAdmins();
loadInvites();
loadRequests();
loadConfig();
loadGames();
loadPacksSections();
seedPacksAndSections();
loadSubmissions();
loadPayConfig();
loadPayments();
cliAdmins();
function recordAllActive(){
for (const pin of Array.from(rooms.keys())) recordGame(pin, Date.now());
}
process.on('SIGTERM', () => { try { recordAllActive(); } catch(e){} process.exit(0); });
process.on('SIGINT', () => { try { recordAllActive(); } catch(e){} process.exit(0); });
httpServer.listen(PORT, () => {
  console.log('Квиз-сервер запущен: http://localhost:' + PORT);
  console.log('Администраторов: ' + admins.length + ' · наборов: ' + Object.keys(getVal(['kviz','packs']) || {}).length + ' · заявок на наборы: ' + submissions.length);
});
