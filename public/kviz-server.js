/* kviz-server.js — адаптер вместо Firebase SDK. Говорит с вашим сервером по WebSocket. */
(function(){
'use strict';
const PENDING_TIMEOUT = 30000;
let cfg = null, wsUrl = null, ws = null, open = false;
let reqId = 0, retry = 1000, retryT = null, pingT = null;
let timeOffset = 0;
const pending = new Map();
const subs = new Map();
const info = { '.info/connected': new Set(), '.info/serverTimeOffset': new Set() };
let token = '', tokenExp = 0, demoHost = false;
try {
  token = sessionStorage.getItem('kviz:srvToken') || '';
  tokenExp = Number(sessionStorage.getItem('kviz:srvTokenExp') || '0');
  demoHost = sessionStorage.getItem('kviz:demoHost') === '1';
} catch(e){}

function srvErr(code){ const e = new Error(code); e.code = code; return e; }
function saveToken(){
  try {
    sessionStorage.setItem('kviz:srvToken', token);
    sessionStorage.setItem('kviz:srvTokenExp', String(tokenExp));
  } catch(e){}
}
function resolveBase(c){
  const trim = s => String(s).replace(/\/+$/, '');
  const q = new URLSearchParams(location.search).get('server');
  if (q){ try { localStorage.setItem('kviz:serverUrl', q); } catch(e){} return trim(q); }
  if (c && c.databaseURL && c.databaseURL !== 'auto') return trim(c.databaseURL);
  try { const s = localStorage.getItem('kviz:serverUrl'); if (s) return trim(s); } catch(e){}
  if (/^https?:$/.test(location.protocol)) return location.origin;
  return 'http://localhost:3000';
}
function snap(value, path, key){
  const v = value === undefined ? null : value;
  return { val: () => v, exists: () => v !== null, key: key || null, ref: makeRef(path) };
}
function emitInfo(path, v){ info[path].forEach(cb => { try { cb(snap(v, path)); } catch(e){} }); }
function waitOpen(ms){
  return new Promise((res, rej) => {
    if (open) return res();
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (open){ clearInterval(iv); res(); }
      else if (Date.now() - t0 >= ms){ clearInterval(iv); rej(srvErr('NETWORK')); }
    }, 100);
  });
}
function request(op, payload, timeout){
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) return reject(srvErr('NETWORK'));
    const id = ++reqId;
    const timer = setTimeout(() => { pending.delete(id); reject(srvErr('TIMEOUT')); }, timeout || PENDING_TIMEOUT);
    pending.set(id, { resolve, reject, timer });
    try { ws.send(JSON.stringify(Object.assign({ id, op }, payload))); }
    catch(e){ clearTimeout(timer); pending.delete(id); reject(srvErr('NETWORK')); }
  });
}
async function req(op, payload, timeout){
  if (ws && ws.readyState === 0) await waitOpen(4000);
  return request(op, payload, timeout);
}
function ensureSub(s){
  if (!open || s.subbed) return;
  s.subbed = true;
  request('sub', { path: s.path, event: s.event }).catch(err => {
    s.subbed = false;
    s.errs.forEach(cb => { try { cb(err); } catch(e){} });
  });
}
function ping(){
  if (!open) return;
  const t0 = Date.now();
  request('ping', {}).then(m => {
    timeOffset = m.serverTime + (Date.now() - t0) / 2 - Date.now();
    emitInfo('.info/serverTimeOffset', timeOffset);
  }).catch(() => {});
}
function schedule(){
  if (retryT || !wsUrl) return;
  retryT = setTimeout(() => { retryT = null; connect(); }, retry);
  retry = Math.min(retry * 2, 15000);
}
function connect(){
  if (!wsUrl) return;
  let sock;
  try { sock = new WebSocket(wsUrl); } catch(e){ schedule(); return; }
  ws = sock;
  sock.onopen = async () => {
    if (ws !== sock) return;
    retry = 1000;
    if (token && tokenExp > Date.now()){
      try {
        const r = await request('auth', { token });
        if (r && r.admin) { try { sessionStorage.setItem('kviz:srvAdmin', JSON.stringify(r.admin)); } catch(e){} }
      }
      catch(e){ token = ''; tokenExp = 0; saveToken(); }
    }
    open = true;
    emitInfo('.info/connected', true);
    for (const s of subs.values()){ s.subbed = false; ensureSub(s); }
    ping();
    if (!pingT) pingT = setInterval(ping, 30000);
  };
  sock.onmessage = e => {
    let m;
    try { m = JSON.parse(e.data); } catch(err){ return; }
    if (m && m.id != null && pending.has(m.id)){
      const p = pending.get(m.id);
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.ok) p.resolve(m); else p.reject(srvErr(m.error || 'SERVER_ERROR'));
      return;
    }
    if (!m || !m.ev) return;
    const s = subs.get(m.path + '|' + m.ev);
    if (!s) return;
    if (m.ev === 'value') s.cbs.forEach(cb => { try { cb(snap(m.value, m.path)); } catch(e){} });
    else if (m.ev === 'child_added') s.cbs.forEach(cb => { try { cb(snap(m.value, m.path + '/' + m.key, m.key)); } catch(e){} });
  };
  sock.onclose = () => {
    if (ws !== sock) return;
    open = false;
    emitInfo('.info/connected', false);
    for (const [, p] of pending){ clearTimeout(p.timer); p.reject(srvErr('NETWORK')); }
    pending.clear();
    for (const s of subs.values()) s.subbed = false;
    schedule();
  };
  sock.onerror = () => { try { sock.close(); } catch(e){} };
}
function makeRef(path){
  path = String(path).replace(/^\/+|\/+$/g, '');
  return {
    key: path.split('/').pop(),
    set: value => req('set', { path, value }).then(() => {}),
    remove: () => req('remove', { path }).then(() => {}),
    push: value => req('push', { path, value }).then(m => makeRef(path + '/' + m.key)),
    get: () => req('get', { path }).then(m => snap(m.value, path)),
    on(event, cb, errCb){
      if (info[path]){
        info[path].add(cb);
        cb(snap(path === '.info/connected' ? open : timeOffset, path));
        return cb;
      }
      const k = path + '|' + event;
      let s = subs.get(k);
      if (!s){ s = { path, event, cbs: new Set(), errs: new Set(), subbed: false }; subs.set(k, s); }
      s.cbs.add(cb);
      if (errCb) s.errs.add(errCb);
      ensureSub(s);
      return cb;
    },
    off(event, cb){
      if (info[path]){ if (cb) info[path].delete(cb); else info[path].clear(); return; }
      const events = event ? [event] : ['value', 'child_added'];
      for (const ev of events){
        const k = path + '|' + ev;
        const s = subs.get(k);
        if (!s) continue;
        if (cb) s.cbs.delete(cb); else s.cbs.clear();
        if (!s.cbs.size){
          subs.delete(k);
          if (open) request('unsub', { path, event: ev }).catch(() => {});
        }
      }
    }
  };
}
const db = { ref: p => makeRef(p) };
window.firebase = {
  initializeApp(c){
    cfg = c || {};
    if (!cfg.apiKey){ wsUrl = null; return; }
    wsUrl = resolveBase(cfg).replace(/^http/, 'ws') + '/ws';
    connect();
  },
  database(){ return db; }
};
window.KvizAuth = {
  isHost(){ return demoHost || (!!token && tokenExp > Date.now()); },
  me(){
    if (demoHost) return { login: 'demo', name: 'Демо', role: 'owner' };
    if (!(token && tokenExp > Date.now())) return null;
    try { return JSON.parse(sessionStorage.getItem('kviz:srvAdmin') || 'null'); } catch(e){ return null; }
  },
    call(opName, payload){
    if (!(token && tokenExp > Date.now())) return Promise.reject(srvErr('PERMISSION_DENIED'));
    return waitOpen(6000).then(() => request(opName, payload || {}));
  },
    pub(opName, payload){
    return waitOpen(6000).then(() => request(opName, payload || {}));
  },
  async redeemInvite(code, login, name, password){
    const lg = String(login || '').trim().toLowerCase(), p = String(password || '');
    if (!lg || !p.trim()) throw srvErr('EMPTY');
    if (!wsUrl) throw srvErr('NETWORK');
    await waitOpen(6000);
    const m = await request('invite-redeem', { code: String(code || '').trim(), login: lg, name: String(name || '').trim(), password: p });
    token = m.token; tokenExp = m.expiresAt; saveToken();
    try { sessionStorage.setItem('kviz:srvAdmin', JSON.stringify(m.admin || null)); } catch(e){}
    await request('auth', { token });
    return m;
  },
  async guestLogin(){
    if (!wsUrl) throw srvErr('NETWORK');
    await waitOpen(6000);
    const m = await request('login-guest', {});
    token = m.token; tokenExp = m.expiresAt; saveToken();
    try { sessionStorage.setItem('kviz:srvAdmin', JSON.stringify(m.admin || null)); } catch(e){}
    await request('auth', { token });
    return m;
  },
  async demoLogin(){
    if (!wsUrl) throw srvErr('NETWORK');
    await waitOpen(6000);
    const m = await request('login-demo', {});
    token = m.token; tokenExp = m.expiresAt; saveToken();
    try { sessionStorage.setItem('kviz:srvAdmin', JSON.stringify(m.admin || null)); } catch(e){}
    await request('auth', { token });
    return m;
  },
  async login(login, password){
    const p = String(password || ''), lg = String(login || '').trim().toLowerCase();
    if (!lg || !p.trim()) throw srvErr('EMPTY');
    if (!wsUrl){
      demoHost = true;
      try { sessionStorage.setItem('kviz:demoHost', '1'); } catch(e){}
      console.warn('Демо-режим без сервера: пароль не проверяется.');
      return { demo: true };
    }
    await waitOpen(6000);
    const m = await request('login', { login: lg, password: p });
    token = m.token; tokenExp = m.expiresAt; saveToken();
    try { sessionStorage.setItem('kviz:srvAdmin', JSON.stringify(m.admin || null)); } catch(e){}
    await request('auth', { token });
    return { demo: false, admin: m.admin, mustChange: !!m.mustChange };
  },
  logout(){
    token = ''; tokenExp = 0; demoHost = false; saveToken();
    try { sessionStorage.removeItem('kviz:demoHost'); sessionStorage.removeItem('kviz:srvAdmin'); } catch(e){}
  }
};
})();
