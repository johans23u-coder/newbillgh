#!/usr/bin/env node
/* Garnish Hunt OMS server — zero dependencies. Needs Node.js 22.13 or newer (built-in node:sqlite). */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
process.removeAllListeners('warning'); // hide the "SQLite is experimental" notice
const { DatabaseSync } = require('node:sqlite');

/* ---------- config ---------- */
const ROOT = __dirname;
loadEnv(path.join(ROOT, '.env'));
const CFG = {
  port: +(process.env.PORT || 3000),
  host: process.env.HOST || '127.0.0.1',
  dataDir: process.env.DATA_DIR || path.join(ROOT, 'data'),
  secureCookie: ['true', '1', 'yes'].includes(String(process.env.COOKIE_SECURE).toLowerCase()),
  publicUrl: (process.env.PUBLIC_URL || '').replace(/\/$/, ''),
  sf: {
    // SF_* names, with the first version's STEADFAST_* names still understood
    base: (process.env.SF_BASE_URL || process.env.STEADFAST_BASE_URL || 'https://portal.packzy.com/api/v1').replace(/\/$/, ''),
    key: process.env.SF_API_KEY || process.env.STEADFAST_API_KEY || '',
    secret: process.env.SF_SECRET_KEY || process.env.STEADFAST_SECRET_KEY || '',
    webhookToken: process.env.SF_WEBHOOK_TOKEN || process.env.STEADFAST_WEBHOOK_TOKEN || '',
    syncMinutes: +(process.env.SF_SYNC_MINUTES || process.env.STEADFAST_POLL_MINUTES || 30),
  },
};

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}

/* ---------- database ---------- */
fs.mkdirSync(CFG.dataDir, { recursive: true });
const db = new DatabaseSync(path.join(CFG.dataDir, 'oms.db'));
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, data TEXT, seq INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (col, id));
CREATE INDEX IF NOT EXISTS docs_seq ON docs(seq);
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT, pass TEXT NOT NULL, role TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created INTEGER);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, uid TEXT NOT NULL, exp INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS webhook_seen (k TEXT PRIMARY KEY, t INTEGER);
`);
CREATE_EXTRA();
const COLS = new Set(['customers','departments','sms','orders','products','expenses','txns','suppliers','purchases','moves','branches','transfers','warranty','blocklist','tasks','staff','attendance','payroll','accounts','assets','config']);
const ROLES = ['admin','manager','moderator','warehouse','accountant'];
const q = {
  seq: db.prepare("SELECT v FROM meta WHERE k='seq'"),
  setSeq: db.prepare("INSERT INTO meta(k,v) VALUES('seq',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v"),
  getDoc: db.prepare('SELECT data, deleted FROM docs WHERE col=? AND id=?'),
  putDoc: db.prepare('INSERT INTO docs(col,id,data,seq,deleted) VALUES(?,?,?,?,0) ON CONFLICT(col,id) DO UPDATE SET data=excluded.data, seq=excluded.seq, deleted=0'),
  delDoc: db.prepare('UPDATE docs SET deleted=1, data=NULL, seq=? WHERE col=? AND id=?'),
  since: db.prepare('SELECT col,id,data,deleted,seq FROM docs WHERE seq>? ORDER BY seq LIMIT 5000'),
  all: db.prepare('SELECT col,id,data FROM docs WHERE deleted=0'),
  colAll: db.prepare('SELECT id,data FROM docs WHERE col=? AND deleted=0'),
  user: db.prepare('SELECT * FROM users WHERE id=?'),
  userByName: db.prepare('SELECT * FROM users WHERE lower(username)=lower(?)'),
  users: db.prepare('SELECT id,username,name,role,active,created FROM users ORDER BY name'),
  addUser: db.prepare('INSERT INTO users(id,username,name,pass,role,active,created) VALUES(?,?,?,?,?,?,?)'),
  updUser: db.prepare('UPDATE users SET username=?, name=?, role=?, active=? WHERE id=?'),
  setPass: db.prepare('UPDATE users SET pass=? WHERE id=?'),
  delUser: db.prepare('DELETE FROM users WHERE id=?'),
  admins: db.prepare("SELECT count(*) AS c FROM users WHERE role='admin' AND active=1"),
  addSess: db.prepare('INSERT INTO sessions(token,uid,exp) VALUES(?,?,?)'),
  sess: db.prepare('SELECT * FROM sessions WHERE token=?'),
  delSess: db.prepare('DELETE FROM sessions WHERE token=?'),
  delUserSess: db.prepare('DELETE FROM sessions WHERE uid=?'),
  cleanSess: db.prepare('DELETE FROM sessions WHERE exp<?'),
};
let SEQ = +((q.seq.get() || {}).v || 0);
/* ---------- settings saved in the database (editable from the app, override .env) ---------- */
const metaGet = db.prepare('SELECT v FROM meta WHERE k=?'), metaSet = db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v');
function getSettings() { try { return JSON.parse((metaGet.get('settings') || {}).v || '{}'); } catch (e) { return {}; } }
function saveSettings(x) { metaSet.run('settings', JSON.stringify(x)); }
function sfCfg() { const s2 = (getSettings().sf) || {}; return { base: (s2.base || CFG.sf.base).replace(/\/$/, ''), key: s2.key || CFG.sf.key, secret: s2.secret || CFG.sf.secret, webhookToken: s2.webhookToken || CFG.sf.webhookToken, syncMinutes: s2.syncMinutes != null ? +s2.syncMinutes : CFG.sf.syncMinutes, fromApp: !!(s2.key && s2.secret) }; }
const sfEnabled = () => { const c = sfCfg(); return !!(c.key && c.secret); };
/* ---------- activity log ---------- */
const auditQ = { add: db.prepare('INSERT INTO audit(t,uid,col,doc,action,summary) VALUES(?,?,?,?,?,?)'), list: db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?'), clean: db.prepare('DELETE FROM audit WHERE t<?') };
function audit(by, col, id, action, summary) { try { auditQ.add.run(Date.now(), by || '', col, id, action, String(summary || '').slice(0, 300)); if (Math.random() < 0.01) auditQ.clean.run(Date.now() - 365 * 864e5); } catch (e) {} }
const listeners = new Set();
let notifyTimer = null;
function bump() { SEQ++; q.setSeq.run(String(SEQ)); clearTimeout(notifyTimer); notifyTimer = setTimeout(() => { for (const res of listeners) res.write(`data: ${SEQ}\n\n`); }, 30); return SEQ; }
function CREATE_EXTRA() { db.exec(`CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY, t INTEGER, uid TEXT, col TEXT, doc TEXT, action TEXT, summary TEXT); CREATE INDEX IF NOT EXISTS audit_t ON audit(t);`); }
function getDoc(col, id) { const r = q.getDoc.get(col, id); return r && !r.deleted ? { ...JSON.parse(r.data), id } : null; }
function putDoc(col, id, data) { const d = { ...data }; delete d.id; q.putDoc.run(col, id, JSON.stringify(d), bump()); return { ...d, id }; }
function delDoc(col, id) { q.delDoc.run(bump(), col, id); }
const colAll = col => q.colAll.all(col).map(r => ({ ...JSON.parse(r.data), id: r.id }));
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const uid = () => Date.now().toString(36) + crypto.randomBytes(4).toString('hex');

/* ---------- passwords & sessions ---------- */
function hashPass(p) { const salt = crypto.randomBytes(16).toString('hex'); return salt + ':' + crypto.scryptSync(p, salt, 64).toString('hex'); }
function checkPass(p, stored) { const [salt, hash] = String(stored).split(':'); if (!salt || !hash) return false; const a = crypto.scryptSync(p, salt, 64), b = Buffer.from(hash, 'hex'); return a.length === b.length && crypto.timingSafeEqual(a, b); }
const SESSION_DAYS = 30;
function newSession(userId) { const t = crypto.randomBytes(32).toString('hex'); q.addSess.run(t, userId, Date.now() + SESSION_DAYS * 864e5); return t; }
function cookies(req) { const o = {}; (req.headers.cookie || '').split(';').forEach(c => { const i = c.indexOf('='); if (i > 0) o[c.slice(0, i).trim()] = decodeURIComponent(c.slice(i + 1).trim()); }); return o; }
function sessionUser(req) { const t = cookies(req).sid; if (!t) return null; const s = q.sess.get(t); if (!s || s.exp < Date.now()) return null; const u = q.user.get(s.uid); return u && u.active ? u : null; }
const cookieStr = (v, maxAge) => `sid=${v}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${CFG.secureCookie ? '; Secure' : ''}`;
const pubUser = u => ({ id: u.id, username: u.username, name: u.name || u.username, role: u.role, active: !!u.active });

/* first run: create the admin */
if (!q.users.all().length) {
  const user = process.env.ADMIN_USER || 'admin';
  let pass = process.env.ADMIN_PASS || process.env.ADMIN_PASSWORD;
  if (!pass) { pass = crypto.randomBytes(6).toString('base64url'); console.log(`\n  First admin login created\n  username: ${user}\n  password: ${pass}\n  Change it after you sign in.\n`); }
  q.addUser.run(uid(), user, 'Admin', hashPass(pass), 'admin', 1, Date.now());
}

/* first run: shop details from .env (first version's SHOP_* settings) */
if (!getDoc('config', 'shop') && (process.env.SHOP_NAME || process.env.INVOICE_PREFIX)) {
  const d = process.env.DEFAULT_DELIVERY_CHARGE;
  putDoc('config', 'shop', { name: process.env.SHOP_NAME || 'Garnish Hunt', phone: process.env.SHOP_PHONE || '', address: process.env.SHOP_ADDRESS || '', prefix: process.env.INVOICE_PREFIX ?? 'GH', ...(d ? { dIn: +d, dOut: Math.max(+d, 130) } : {}) });
}

/* ---------- http helpers ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json' };
const SEC_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'SAMEORIGIN', 'Referrer-Policy': 'same-origin' };
function send(res, code, body, headers = {}) { const isObj = typeof body === 'object' && !Buffer.isBuffer(body); res.writeHead(code, { ...SEC_HEADERS, 'Content-Type': isObj ? 'application/json' : 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers }); res.end(isObj ? JSON.stringify(body) : body); }
function readBody(req, limit = 5e6) { return new Promise((ok, bad) => { let s = 0; const ch = []; req.on('data', c => { s += c.length; if (s > limit) { bad(Object.assign(new Error('Body too large'), { code: 413 })); req.destroy(); } else ch.push(c); }); req.on('end', () => { const t = Buffer.concat(ch).toString('utf8'); if (!t) return ok({}); try { ok(JSON.parse(t)); } catch (e) { bad(Object.assign(new Error('Bad JSON'), { code: 400 })); } }); req.on('error', bad); }); }
function readRaw(req, limit = 1e6) { return new Promise((ok, bad) => { let s = 0; const ch = []; req.on('data', c => { s += c.length; if (s > limit) { bad(Object.assign(new Error('Body too large'), { code: 413 })); req.destroy(); } else ch.push(c); }); req.on('end', () => ok(Buffer.concat(ch))); req.on('error', bad); }); }
const loginTries = new Map();
function rateLimited(ip) { const now = Date.now(), r = loginTries.get(ip) || { n: 0, t: now }; if (now - r.t > 15 * 6e4) { r.n = 0; r.t = now; } r.n++; loginTries.set(ip, r); return r.n > 10; }
function serveStatic(req, res, p) {
  if (p === '/') p = '/index.html';
  const file = path.normalize(path.join(ROOT, 'public', p));
  if (!file.startsWith(path.join(ROOT, 'public') + path.sep)) return send(res, 404, 'Not found');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': p.endsWith('.html') ? 'no-cache' : 'public, max-age=300' });
    fs.createReadStream(file).pipe(res);
  });
}

/* ---------- business rules shared with the browser (stock & status) ---------- */
const n = v => { const x = parseFloat(v); return isFinite(x) ? x : 0; };
const held = s => s !== 'Cancelled' && s !== 'Returned' && s !== 'Preorder';
function adjStock(pid, br, delta, reason, ref, by) {
  const p = getDoc('products', pid); if (!p || !delta) return; br = br || 'main';
  p.stockBy = p.stockBy || { main: n(p.stock) }; p.stockBy[br] = n(p.stockBy[br]) + delta;
  p.stock = Object.values(p.stockBy).reduce((a, x) => a + n(x), 0); putDoc('products', pid, p);
  putDoc('moves', uid(), { t: Date.now(), pid, name: p.name, br, delta, bal: p.stockBy[br], reason, ref: ref || '', by });
}
function orderStock(o, sign, why, by) { for (const i of o.items || []) if (i.pid) adjStock(i.pid, o.branch, sign * n(i.qty), why, o.inv, by); }
function setStatus(o, s, extra, by) {
  const prev = o.status; const q2 = { ...o, ...(extra || {}) }; if (prev !== s) setImmediate(() => { orderChanged(o, { ...q2, status: s }); audit(by, 'orders', o.id, 'status', `${o.inv}: ${prev} → ${s}`); });
  if (prev !== s) {
    q2.status = s; q2.hist = [...(o.hist || []), { s, t: Date.now(), by }];
    if (held(prev) && !held(s)) orderStock(o, 1, 'Order ' + s.toLowerCase(), by);
    if (!held(prev) && held(s)) orderStock(o, -1, 'Order reopened', by);
  }
  return putDoc('orders', o.id, q2);
}

/* ---------- Steadfast ---------- */
async function sf(method, p, body) {
  const C = sfCfg(); if (!(C.key && C.secret)) throw Object.assign(new Error('Steadfast keys are not set. Add them in Courier → Steadfast.'), { code: 400 });
  const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 20000);
  try {
    const r = await fetch(C.base + p, { method, signal: ctl.signal, headers: { 'Api-Key': C.key, 'Secret-Key': C.secret, 'Content-Type': 'application/json', Accept: 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text(); let j; try { j = JSON.parse(text); } catch (e) { j = { raw: text.slice(0, 300) }; }
    if (!r.ok) throw Object.assign(new Error(j.message || j.error || `Steadfast replied ${r.status}`), { code: r.status === 401 ? 400 : 502, detail: j });
    return j;
  } catch (e) { if (e.name === 'AbortError') throw Object.assign(new Error('Steadfast did not answer in time'), { code: 504 }); throw e; }
  finally { clearTimeout(tm); }
}
/* Steadfast delivery_status → OMS status */
const SF_MAP = { in_review: 'RTS', pending: 'Shipped', hold: 'Hold', delivered_approval_pending: 'Delivered', delivered: 'Delivered', partial_delivered_approval_pending: 'Partial', partial_delivered: 'Partial', cancelled_approval_pending: 'Pending Return', cancelled: 'Pending Return' };
const SF_FINAL = new Set(['delivered', 'partial_delivered', 'cancelled']);
const SF_LABEL = s => String(s || '').replace(/_/g, ' ');
function applySf(o, info, by = 'steadfast') {
  // info: {status, cod_amount?, updated_at?, tracking_code?, return_status?}
  const st = String(info.status || info.delivery_status || '').toLowerCase();
  const sfOld = o.sf || {};
  if (info.updated_at && sfOld.updatedAt && String(info.updated_at) <= String(sfOld.updatedAt) && st === sfOld.status) return o; // duplicate
  const sfNew = { ...sfOld, status: st || sfOld.status, label: SF_LABEL(st || sfOld.status), updatedAt: info.updated_at || new Date().toISOString(), checkedAt: Date.now() };
  if (info.cod_amount != null) sfNew.cod = n(info.cod_amount);
  if (info.return_status) sfNew.returnStatus = info.return_status;
  if (info.delivery_charge != null && info.delivery_charge !== '') sfNew.charge = n(info.delivery_charge);
  if (info.tracking_message) sfNew.lastMessage = String(info.tracking_message).slice(0, 300);
  let target = SF_MAP[st];
  if (/return_received$/.test(String(info.return_status || '')) && /^cancelled/.test(st)) target = 'Returned';
  const extra = { sf: sfNew };
  if (sfNew.charge != null) extra.courierCharge = sfNew.charge;
  if (info.tracking_code && !o.track) extra.track = info.tracking_code;
  if (target === 'Partial') extra.partialAmt = n(info.cod_amount) + n(o.adv);
  // never step back from a manually finished state to an in-between one
  const rank = { Preorder: 0, Pending: 1, Confirmed: 1, Hold: 2, RTS: 2, Shipped: 3, 'Pending Return': 4, Delivered: 5, Partial: 5, Returned: 6, Cancelled: 6 };
  if (!target || (rank[o.status] > rank[target] && !(o.status === 'Hold' || target === 'Hold'))) return putDoc('orders', o.id, { ...o, ...extra });
  return setStatus(o, target, extra, by);
}
function findOrder({ consignment_id, invoice, tracking_code }) {
  const os = colAll('orders');
  return os.find(o => o.sf && consignment_id && String(o.sf.cid) === String(consignment_id)) || os.find(o => invoice && String(o.inv) === String(invoice)) || os.find(o => tracking_code && String(o.track) === String(tracking_code));
}
function orderPayload(o, shop) {
  const items = o.items || [], sub = items.reduce((a, i) => a + n(i.qty) * n(i.price), 0), total = Math.max(0, sub - Math.min(n(o.disc), sub) + n(o.dlv));
  return {
    invoice: String(o.inv), recipient_name: String(o.name || '').slice(0, 100), recipient_phone: String(o.phone || '').replace(/\D/g, '').slice(-11),
    recipient_address: String(o.address || '').slice(0, 490), cod_amount: Math.max(0, Math.round(total - n(o.adv))),
    item_description: items.map(i => `${i.name} x${i.qty}`).join(', ').slice(0, 250), note: String(o.note || '').slice(0, 480),
    ...(o.altPhone ? { alternative_phone: o.altPhone } : {}), delivery_type: o.area === 'pickup' ? 1 : 0,
  };
}
async function sendOrders(ids, user) {
  const shop = getDoc('config', 'shop') || {}; const out = [];
  for (const id of ids.slice(0, 200)) {
    const o = getDoc('orders', id);
    if (!o) { out.push({ id, ok: false, msg: 'Order not found' }); continue; }
    if (o.sf && o.sf.cid) { out.push({ id, inv: o.inv, ok: false, msg: 'Already sent (' + o.sf.cid + ')' }); continue; }
    if (['Cancelled', 'Returned', 'Delivered', 'Preorder'].includes(o.status)) { out.push({ id, inv: o.inv, ok: false, msg: 'Status is ' + o.status }); continue; }
    const pl = orderPayload(o, shop);
    if (pl.recipient_phone.length !== 11 || !pl.recipient_address) { out.push({ id, inv: o.inv, ok: false, msg: 'Needs an 11-digit phone and an address' }); continue; }
    try {
      const r = await sf('POST', '/create_order', pl);
      const c = r.consignment || r.data || {};
      if (!c.consignment_id) throw Object.assign(new Error(r.message || 'Steadfast did not return a consignment'), { detail: r });
      const fresh = getDoc('orders', id);
      const sfInfo = { cid: c.consignment_id, code: c.tracking_code, status: c.status || 'in_review', label: SF_LABEL(c.status || 'in_review'), sentAt: Date.now(), sentBy: user.id, updatedAt: c.updated_at || new Date().toISOString(), cod: pl.cod_amount };
      setStatus(fresh, held(fresh.status) && ['Pending', 'Confirmed', 'Hold'].includes(fresh.status) ? 'RTS' : fresh.status, { courier: 'Steadfast', track: c.tracking_code || fresh.track, sf: sfInfo }, user.id);
      out.push({ id, inv: o.inv, ok: true, cid: c.consignment_id, code: c.tracking_code });
    } catch (e) {
      const d = e.detail && e.detail.errors ? Object.values(e.detail.errors).flat().join(' ') : '';
      out.push({ id, inv: o.inv, ok: false, msg: (e.message + (d ? ': ' + d : '')).slice(0, 300) });
      if (e.code === 400 && /keys/.test(e.message)) break;
    }
  }
  return out;
}
let syncing = false;
async function syncStatuses(ids) {
  if (!sfEnabled() || syncing) return { checked: 0, changed: 0, busy: syncing };
  syncing = true; let checked = 0, changed = 0, failed = 0;
  try {
    const os = colAll('orders').filter(o => o.sf && o.sf.cid && (ids ? ids.includes(o.id) : !SF_FINAL.has(o.sf.status) || (o.sf.status === 'cancelled' && o.status !== 'Returned')));
    for (const o of os.slice(0, 300)) {
      try {
        const cancelled = /^cancelled/.test(o.sf.status || '');
        const r = await sf('GET', (cancelled ? '/status_with_return_status_by_cid/' : '/status_by_cid/') + encodeURIComponent(o.sf.cid));
        checked++;
        const st = r.delivery_status || (r.data && r.data.delivery_status);
        if (!st) continue;
        const before = o.status + '|' + (o.sf.status || '');
        const after = applySf(getDoc('orders', o.id), { status: st, return_status: r.return_status || (r.data && r.data.return_status) });
        if (after.status + '|' + (after.sf || {}).status !== before) changed++;
      } catch (e) { failed++; if (e.code === 400) break; }
      await new Promise(r => setTimeout(r, 250));
    }
  } finally { syncing = false; q.setSeq.run(String(SEQ)); db.prepare("INSERT INTO meta(k,v) VALUES('sfLastSync',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(String(Date.now())); }
  return { checked, changed, failed };
}
setInterval(() => { const m = sfCfg().syncMinutes, last = +((metaGet.get('sfLastSync') || {}).v || 0); if (m > 0 && sfEnabled() && Date.now() - last >= m * 6e4) syncStatuses().catch(e => console.error('Steadfast sync', e.message)); }, 60e3).unref();


/* ---------- phones, invoice numbers ---------- */
function normPhone(raw) { let p = String(raw || '').replace(/\D/g, ''); if (p.startsWith('880')) p = p.slice(2); else if (p.startsWith('88') && p.length === 13) p = p.slice(2); return /^01[3-9]\d{8}$/.test(p) ? p : null; }
function nextInv() { const shop = getDoc('config', 'shop') || {}; const pre = shop.prefix == null ? 'GH' : String(shop.prefix); let m = 1000; for (const o of colAll('orders')) { const k = parseInt(String(o.inv || '').replace(/\D/g, '')); if (k > m) m = k; } return pre + (m + 1); }

/* ---------- SMS (any Bangladeshi gateway with an HTTP link) ---------- */
const SMS_DEFAULT_TEMPLATES = {
  Pending: 'Dear {name}, your order {invoice} ({total} Tk) has been received. Thank you for shopping with {shop}.',
  Shipped: 'Dear {name}, your order {invoice} is on the way with {courier}. Tracking: {tracking}. Please keep {cod} Tk ready.',
  Delivered: 'Dear {name}, your order {invoice} has been delivered. Thank you for shopping with {shop}!',
};
function smsCfg() { return getSettings().sms || {}; }
function fillTpl(t, o) { const items = o.items || [], sub = items.reduce((a, i) => a + n(i.qty) * n(i.price), 0), total = Math.max(0, sub - Math.min(n(o.disc), sub) + n(o.dlv)); const shop = getDoc('config', 'shop') || {};
  return String(t).replace(/\{(\w+)\}/g, (m, k) => ({ name: o.name, invoice: o.inv, total: Math.round(total), cod: Math.round(Math.max(0, total - n(o.adv))), courier: o.courier || 'our courier', tracking: (o.sf && o.sf.code) || o.track || '', status: o.status, shop: shop.name || 'Garnish Hunt', phone: shop.phone || '' }[k] ?? m)); }
async function sendSms(phone, msg, meta = {}) {
  const c = smsCfg(), to = normPhone(phone);
  const log = (ok, info) => putDoc('sms', uid(), { t: Date.now(), to: to || String(phone), msg, ok, info: String(info || '').slice(0, 200), ...meta });
  if (!c.url) { log(false, 'SMS gateway not set'); return false; }
  if (!to) { log(false, 'Invalid number'); return false; }
  const url = c.url.replace(/\{number\}/g, encodeURIComponent('88' + to)).replace(/\{number11\}/g, encodeURIComponent(to)).replace(/\{message\}/g, encodeURIComponent(msg));
  try { const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 15000); const r = await fetch(url, { method: 'GET', signal: ctl.signal }); clearTimeout(tm); const t = (await r.text()).slice(0, 200); const ok = r.ok && !/error|fail|invalid/i.test(t) || (c.okText && t.includes(c.okText)); log(!!ok, t); return !!ok; }
  catch (e) { log(false, e.message); return false; }
}
function orderChanged(before, after) {
  const c = smsCfg(); if (!c.url || !c.auto) return;
  const st = after.status; if (!st || (before && before.status === st)) return;
  const tpl = (c.templates || {})[st]; if (!tpl) return;
  sendSms(after.phone, fillTpl(tpl, after), { orderId: after.id, inv: after.inv, kind: 'auto ' + st }).catch(() => {});
}

/* ---------- orders arriving from the website / app / WooCommerce ---------- */
function webKeys() { return (getSettings().web || {}).keys || []; }
const keyHash = k => crypto.createHash('sha256').update(String(k)).digest('hex');
function checkWebKey(k) { if (!k) return null; const h = keyHash(k); return webKeys().find(x => safeEq(x.hash, h)) || null; }
function touchKey(id) { const st = getSettings(); const k = ((st.web || {}).keys || []).find(x => x.id === id); if (k) { k.last = Date.now(); saveSettings(st); } }
function createWebOrder(b, src) {
  const phone = normPhone(b.phone || b.customer_phone);
  const name = String(b.name || b.customer_name || '').trim().slice(0, 100), address = String(b.address || b.customer_address || '').trim().slice(0, 490);
  if (!name || !phone || !address) throw Object.assign(new Error('name, phone (Bangladeshi mobile) and address are required'), { code: 400 });
  if (!Array.isArray(b.items) || !b.items.length) throw Object.assign(new Error('items must be a non-empty list'), { code: 400 });
  const products = colAll('products'), shop = getDoc('config', 'shop') || {};
  const items = b.items.slice(0, 100).map(i => { const p = products.find(x => (i.sku && x.sku && String(x.sku).toLowerCase() === String(i.sku).toLowerCase()) || (i.product_id && x.id === String(i.product_id))); const qty = Math.max(1, Math.round(n(i.qty || i.quantity || 1)));
    return { pid: p ? p.id : undefined, name: String(i.name || (p && p.name) || 'Item').slice(0, 150), qty, price: i.price != null ? n(i.price) : n(p && p.price), cost: n(p && p.cost) }; });
  const area = ['inside', 'outside', 'pickup'].includes(b.area) ? b.area : /dhaka/i.test(address) ? 'inside' : 'outside';
  const dlv = b.delivery_charge != null ? n(b.delivery_charge) : area === 'outside' ? n(shop.dOut ?? 130) : area === 'pickup' ? 0 : n(shop.dIn ?? 70);
  const ext = b.external_id ? String(b.external_id).slice(0, 80) : null;
  if (ext) { const dup = colAll('orders').find(o => o.web && o.web.ext === ext && o.web.src === src); if (dup) return { order: dup, duplicate: true }; }
  const blocked = colAll('blocklist').some(x => normPhone(x.phone) === phone);
  const id = uid(), inv = nextInv(), t = Date.now();
  const o = { inv, t, by: 'web', name, phone, address, area, items, disc: n(b.discount), dlv, adv: n(b.advance || b.paid), note: String(b.note || '').slice(0, 480) + (blocked ? ' [BLOCKED NUMBER]' : ''),
    source: b.source || (src === 'woocommerce' ? 'Website' : 'Website'), campaign: b.campaign ? String(b.campaign).slice(0, 80) : '', courier: '', status: 'Pending', branch: 'main',
    hist: [{ s: 'Pending', t, by: 'web' }], web: { src, ext, at: t, payment: b.payment_method || '' } };
  putDoc('orders', id, o); orderStock({ ...o, id }, -1, 'Web order', 'web'); audit('web', 'orders', id, 'create', inv + ' from ' + src); orderChanged(null, { ...o, id });
  return { order: { ...o, id }, duplicate: false };
}
function wooToOrder(w) {
  const bl = w.billing || {}, sh = w.shipping || {};
  const addr = [sh.address_1 || bl.address_1, sh.address_2 || bl.address_2, sh.city || bl.city, sh.state || bl.state].filter(Boolean).join(', ');
  const paid = /cod/i.test(w.payment_method || '') ? 0 : (w.date_paid || w.set_paid ? n(w.total) : 0);
  return { external_id: String(w.id || w.number || ''), name: [sh.first_name || bl.first_name, sh.last_name || bl.last_name].filter(Boolean).join(' ') || bl.company, phone: bl.phone || sh.phone, address: addr,
    items: (w.line_items || []).map(i => ({ sku: i.sku, name: i.name, qty: i.quantity, price: n(i.price) || (n(i.total) / Math.max(1, n(i.quantity))) })),
    delivery_charge: n(w.shipping_total), discount: n(w.discount_total), advance: paid, note: w.customer_note || '', payment_method: w.payment_method_title || w.payment_method, source: 'Website' };
}

/* ---------- routes ---------- */
const canWrite = (u, col) => { if (col === 'config') return u.role === 'admin'; if (col === 'payroll') return ['admin', 'accountant'].includes(u.role); return true; };
async function api(req, res, url, user) {
  const p = url.pathname, m = req.method;
  if (m !== 'GET' && req.headers['x-requested-with'] !== 'oms') return send(res, 403, { error: 'Missing request header' });
  if (p === '/api/me' && m === 'GET') return send(res, 200, { user: pubUser(user), sf: { enabled: sfEnabled(), webhook: !!sfCfg().webhookToken, syncMinutes: sfCfg().syncMinutes, lastSync: +((db.prepare("SELECT v FROM meta WHERE k='sfLastSync'").get() || {}).v || 0), webhookUrl: (CFG.publicUrl || `https://${req.headers.host}`) + '/api/sf/webhook' } });
  if (p === '/api/logout' && m === 'POST') { const t = cookies(req).sid; if (t) q.delSess.run(t); return send(res, 200, { ok: true }, { 'Set-Cookie': cookieStr('', 0) }); }
  if (p === '/api/password' && m === 'POST') { const b = await readBody(req); if (!checkPass(String(b.current || ''), q.user.get(user.id).pass)) return send(res, 400, { error: 'Current password is wrong' }); if (String(b.next || '').length < 8) return send(res, 400, { error: 'Use at least 8 characters' }); q.setPass.run(hashPass(String(b.next)), user.id); return send(res, 200, { ok: true }); }
  if (p === '/api/sync' && m === 'GET') {
    const since = +(url.searchParams.get('since') || 0);
    if (!since) return send(res, 200, { seq: SEQ, full: true, docs: q.all.all().map(r => ({ col: r.col, id: r.id, data: JSON.parse(r.data) })) });
    const rows = q.since.all(since); return send(res, 200, { seq: rows.length ? rows[rows.length - 1].seq : SEQ, more: rows.length === 5000, docs: rows.map(r => ({ col: r.col, id: r.id, data: r.deleted ? null : JSON.parse(r.data), deleted: !!r.deleted })) });
  }
  if (p === '/api/events' && m === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write(`retry: 3000\ndata: ${SEQ}\n\n`); listeners.add(res);
    const hb = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(hb); listeners.delete(res); }); return;
  }
  let mm = p.match(/^\/api\/doc\/([a-z]+)\/([A-Za-z0-9_.:@+~-]{1,200})$/);
  if (mm) {
    const [, col, id] = mm; if (!COLS.has(col)) return send(res, 400, { error: 'Unknown collection' });
    if (!canWrite(user, col)) return send(res, 403, { error: 'Your role cannot change this' });
    if (m === 'PUT') { const b = await readBody(req); if (typeof b !== 'object' || Array.isArray(b)) return send(res, 400, { error: 'Body must be an object' });
      const before = getDoc(col, id); putDoc(col, id, b);
      if (col === 'orders') { if (!before) audit(user.id, col, id, 'create', b.inv); else if (before.status !== b.status) audit(user.id, col, id, 'status', `${b.inv}: ${before.status} → ${b.status}`); orderChanged(before, { ...b, id }); }
      else if (!['moves', 'attendance', 'sms'].includes(col)) audit(user.id, col, id, before ? 'update' : 'create', b.name || b.no || b.title || b.inv || b.note || '');
      return send(res, 200, { ok: true, seq: SEQ }); }
    if (m === 'DELETE') { const before = getDoc(col, id); delDoc(col, id); audit(user.id, col, id, 'delete', before ? (before.inv || before.name || before.no || before.title || before.note || '') : ''); return send(res, 200, { ok: true, seq: SEQ }); }
  }
  /* users */
  if (p === '/api/users' && m === 'GET') return send(res, 200, { users: q.users.all().map(u => ({ ...u, active: !!u.active })) });
  if (p === '/api/users' && m === 'POST') {
    if (user.role !== 'admin') return send(res, 403, { error: 'Only admins can add logins' });
    const b = await readBody(req), un = String(b.username || '').trim().toLowerCase();
    if (!/^[a-z0-9._-]{3,32}$/.test(un)) return send(res, 400, { error: 'Username: 3–32 letters, numbers, dot, dash or underscore' });
    if (q.userByName.get(un)) return send(res, 400, { error: 'That username is taken' });
    if (String(b.password || '').length < 8) return send(res, 400, { error: 'Password needs at least 8 characters' });
    if (!ROLES.includes(b.role)) return send(res, 400, { error: 'Unknown role' });
    const id = uid(); q.addUser.run(id, un, String(b.name || un).slice(0, 80), hashPass(String(b.password)), b.role, 1, Date.now()); bump(); return send(res, 200, { ok: true, id });
  }
  mm = p.match(/^\/api\/users\/([a-z0-9]+)$/);
  if (mm) {
    if (user.role !== 'admin') return send(res, 403, { error: 'Only admins can change logins' });
    const u = q.user.get(mm[1]); if (!u) return send(res, 404, { error: 'No such login' });
    const lastAdmin = u.role === 'admin' && u.active && q.admins.get().c <= 1;
    if (m === 'PUT') {
      const b = await readBody(req), un = String(b.username ?? u.username).trim().toLowerCase(), role = b.role ?? u.role, active = b.active == null ? u.active : (b.active ? 1 : 0);
      if (!/^[a-z0-9._-]{3,32}$/.test(un)) return send(res, 400, { error: 'Invalid username' });
      const other = q.userByName.get(un); if (other && other.id !== u.id) return send(res, 400, { error: 'That username is taken' });
      if (!ROLES.includes(role)) return send(res, 400, { error: 'Unknown role' });
      if (lastAdmin && (role !== 'admin' || !active)) return send(res, 400, { error: 'Keep at least one active admin' });
      q.updUser.run(un, String(b.name ?? u.name).slice(0, 80), role, active, u.id);
      if (b.password) { if (String(b.password).length < 8) return send(res, 400, { error: 'Password needs at least 8 characters' }); q.setPass.run(hashPass(String(b.password)), u.id); q.delUserSess.run(u.id); }
      if (!active) q.delUserSess.run(u.id);
      bump(); return send(res, 200, { ok: true });
    }
    if (m === 'DELETE') { if (lastAdmin) return send(res, 400, { error: 'Keep at least one active admin' }); if (u.id === user.id) return send(res, 400, { error: 'You cannot delete your own login' }); q.delUserSess.run(u.id); q.delUser.run(u.id); bump(); return send(res, 200, { ok: true }); }
  }
  /* integrations settings (admin) */
  if (p === '/api/settings' && m === 'GET') {
    if (user.role !== 'admin') return send(res, 403, { error: 'Only admins can see integration settings' });
    const st = getSettings(), c = sfCfg(), mask = v => v ? v.slice(0, 4) + '••••' + v.slice(-3) : '';
    return send(res, 200, { sf: { key: mask(c.key), secret: mask(c.secret), webhookToken: c.webhookToken || '', syncMinutes: c.syncMinutes, base: c.base, fromApp: c.fromApp, fromEnv: !c.fromApp && !!(CFG.sf.key && CFG.sf.secret) },
      sms: { ...(st.sms || {}), templates: { ...SMS_DEFAULT_TEMPLATES, ...((st.sms || {}).templates || {}) } }, web: { keys: webKeys().map(k => ({ id: k.id, name: k.name, prefix: k.prefix, created: k.created, last: k.last })) }, publicUrl: CFG.publicUrl || `https://${req.headers.host}` });
  }
  if (p === '/api/settings' && m === 'PUT') {
    if (user.role !== 'admin') return send(res, 403, { error: 'Only admins can change integration settings' });
    const b = await readBody(req), st = getSettings();
    if (b.sf) { st.sf = st.sf || {}; for (const k of ['key', 'secret']) if (typeof b.sf[k] === 'string' && b.sf[k] && !b.sf[k].includes('••')) st.sf[k] = b.sf[k].trim(); if (b.sf.clearKeys) { delete st.sf.key; delete st.sf.secret; }
      if (b.sf.newToken) st.sf.webhookToken = crypto.randomBytes(24).toString('hex'); if (typeof b.sf.webhookToken === 'string' && /^[A-Za-z0-9._=-]{16,200}$/.test(b.sf.webhookToken)) st.sf.webhookToken = b.sf.webhookToken;
      if (b.sf.syncMinutes != null) st.sf.syncMinutes = Math.max(0, Math.min(1440, Math.round(n(b.sf.syncMinutes)))); }
    if (b.sms) { st.sms = { ...(st.sms || {}), url: String(b.sms.url ?? (st.sms || {}).url ?? '').trim(), auto: !!b.sms.auto, okText: String(b.sms.okText || '').slice(0, 60), templates: b.sms.templates && typeof b.sms.templates === 'object' ? Object.fromEntries(Object.entries(b.sms.templates).map(([k, v]) => [k, String(v || '').slice(0, 480)])) : (st.sms || {}).templates }; }
    saveSettings(st); audit(user.id, 'settings', b.sf ? 'steadfast' : 'sms', 'update', ''); return send(res, 200, { ok: true });
  }
  if (p === '/api/settings/webkey' && m === 'POST') {
    if (user.role !== 'admin') return send(res, 403, { error: 'Only admins can create API keys' });
    const b = await readBody(req), key = 'gh_' + crypto.randomBytes(24).toString('hex'), st = getSettings(); st.web = st.web || { keys: [] }; st.web.keys = st.web.keys || [];
    const k = { id: uid(), name: String(b.name || 'Website').slice(0, 60), hash: keyHash(key), prefix: key.slice(0, 7), created: Date.now() }; st.web.keys.push(k); saveSettings(st); audit(user.id, 'settings', k.id, 'create', 'API key ' + k.name);
    return send(res, 200, { key, id: k.id });
  }
  mm = p.match(/^\/api\/settings\/webkey\/([a-z0-9]+)$/);
  if (mm && m === 'DELETE') { if (user.role !== 'admin') return send(res, 403, { error: 'Only admins' }); const st = getSettings(); st.web = st.web || {}; st.web.keys = (st.web.keys || []).filter(k => k.id !== mm[1]); saveSettings(st); audit(user.id, 'settings', mm[1], 'delete', 'API key'); return send(res, 200, { ok: true }); }
  if (p === '/api/sf/test' && m === 'POST') { const r = await sf('GET', '/get_balance'); return send(res, 200, { ok: true, balance: r.current_balance ?? r.balance ?? null }); }
  /* sms */
  if (p === '/api/sms/send' && m === 'POST') {
    if (!['admin', 'manager', 'moderator'].includes(user.role)) return send(res, 403, { error: 'Your role cannot send SMS' });
    const b = await readBody(req), msg = String(b.message || '').trim(); if (!msg) return send(res, 400, { error: 'Write a message' });
    const phones = [...new Set((b.phones || []).map(normPhone).filter(Boolean))].slice(0, 2000); if (!phones.length) return send(res, 400, { error: 'No valid numbers' });
    if (!smsCfg().url) return send(res, 400, { error: 'Set up the SMS gateway first' });
    audit(user.id, 'sms', '', 'send', `${phones.length} SMS: ${msg.slice(0, 60)}`);
    (async () => { for (const ph of phones) { await sendSms(ph, msg, { kind: b.kind || 'campaign', by: user.id }); await new Promise(r => setTimeout(r, 150)); } })();
    return send(res, 200, { queued: phones.length });
  }
  if (p === '/api/sms/test' && m === 'POST') { if (user.role !== 'admin') return send(res, 403, { error: 'Only admins' }); const b = await readBody(req); const ok = await sendSms(b.phone, String(b.message || 'Test SMS from Garnish Hunt OMS'), { kind: 'test', by: user.id }); return send(res, 200, { ok }); }
  /* activity log */
  if (p === '/api/audit' && m === 'GET') { if (!['admin', 'manager'].includes(user.role)) return send(res, 403, { error: 'Only admins and managers' }); return send(res, 200, { rows: auditQ.list.all(Math.min(2000, +(url.searchParams.get('limit') || 500))) }); }
  /* steadfast */
  if (p === '/api/sf/send' && m === 'POST') { const b = await readBody(req); if (!Array.isArray(b.ids) || !b.ids.length) return send(res, 400, { error: 'No orders chosen' }); return send(res, 200, { results: await sendOrders(b.ids.map(String), user) }); }
  if (p === '/api/sf/refresh' && m === 'POST') { const b = await readBody(req); return send(res, 200, await syncStatuses(Array.isArray(b.ids) && b.ids.length ? b.ids.map(String) : null)); }
  if (p === '/api/sf/balance' && m === 'GET') return send(res, 200, await sf('GET', '/get_balance'));
  mm = p.match(/^\/api\/sf\/fraud\/(\d{11})$/); if (mm && m === 'GET') return send(res, 200, await sf('GET', '/fraud_check/score/' + mm[1]));
  mm = p.match(/^\/api\/sf\/track\/([A-Za-z0-9-]{1,40})$/); if (mm && m === 'GET') return send(res, 200, await sf('GET', '/trackings_by_invoice/' + encodeURIComponent(mm[1])));
  return send(res, 404, { error: 'Not found' });
}
const seenQ = { has: db.prepare('SELECT 1 FROM webhook_seen WHERE k=?'), add: db.prepare('INSERT OR IGNORE INTO webhook_seen(k,t) VALUES(?,?)'), clean: db.prepare('DELETE FROM webhook_seen WHERE t<?') };
async function webhook(req, res) {
  const token = sfCfg().webhookToken;
  if (!token) return send(res, 503, { status: 'error', message: 'Webhook token not set on server' }); // 5xx: Steadfast retries
  const raw = await readRaw(req);
  const sig = String(req.headers['x-signature'] || '').toLowerCase();
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const expected = crypto.createHmac('sha256', token).update(raw).digest('hex');
  const ok = sig ? safeEq(sig, expected) && (!bearer || safeEq(bearer, token)) : safeEq(bearer, token);
  if (!ok) return send(res, 401, { status: 'error', message: 'Unauthorized' });
  let body; try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { return send(res, 400, { status: 'error', message: 'Bad JSON' }); }
  const key = String(req.headers['idempotency-key'] || '');
  if (key) { if (seenQ.has.get(key)) return send(res, 200, { status: 'success', message: 'Already handled' }); seenQ.add.run(key, Date.now()); if (Math.random() < 0.02) seenQ.clean.run(Date.now() - 14 * 864e5); }
  const type = String(body.notification_type || 'delivery_status');
  const o = findOrder(body);
  if (!o) return send(res, 200, { status: 'success', message: 'Order not found, ignored' });
  const note = m => putDoc('orders', o.id, { ...o, sf: { ...(o.sf || {}), lastMessage: String(m || '').slice(0, 300), checkedAt: Date.now() } });
  if (type === 'delivery_status') applySf(o, body);
  else if (type === 'tracking_update') note(body.tracking_message || body.message);
  else if (type === 'consignment_update') { const x = { ...o, sf: { ...(o.sf || {}), lastMessage: 'Parcel changed at Steadfast' + (body.cod_amount != null ? ' · COD ' + body.cod_amount : ''), cod: body.cod_amount != null ? n(body.cod_amount) : (o.sf || {}).cod, checkedAt: Date.now() } }; putDoc('orders', o.id, x); }
  else if (type === 'cancel_request' || type === 'return_request') note((type === 'cancel_request' ? 'Cancellation request' : 'Return request') + (body.status ? ': ' + body.status : ''));
  return send(res, 200, { status: 'success', message: 'Webhook received' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/api/sf/webhook' && req.method === 'POST') return await webhook(req, res);
    if (url.pathname.startsWith('/api/public/')) {
      res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Api-Key'); res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') return send(res, 204, '');
      if (url.pathname === '/api/public/woocommerce' && req.method === 'POST') {
        const raw = await readRaw(req, 2e6), key = url.searchParams.get('key') || '', k = checkWebKey(key);
        if (!k) return send(res, 401, { error: 'Bad key' });
        const sig = req.headers['x-wc-webhook-signature']; if (sig && !safeEq(sig, crypto.createHmac('sha256', key).update(raw).digest('base64'))) return send(res, 401, { error: 'Bad signature' });
        let w; try { w = JSON.parse(raw.toString('utf8') || '{}'); } catch (e) { return send(res, 200, { ok: true, note: 'ping' }); }
        if (!w.id || !Array.isArray(w.line_items)) return send(res, 200, { ok: true, note: 'not an order' });
        touchKey(k.id); const r = createWebOrder(wooToOrder(w), 'woocommerce'); return send(res, 200, { ok: true, invoice: r.order.inv, duplicate: r.duplicate });
      }
      const k = checkWebKey(req.headers['x-api-key'] || url.searchParams.get('key'));
      if (!k) return send(res, 401, { error: 'Missing or wrong API key (X-Api-Key header)' });
      if (url.pathname === '/api/public/orders' && req.method === 'POST') { touchKey(k.id); const r = createWebOrder(await readBody(req, 1e6), 'api:' + k.name); return send(res, r.duplicate ? 200 : 201, { ok: true, invoice: r.order.inv, status: r.order.status, duplicate: r.duplicate }); }
      let pm = url.pathname.match(/^\/api\/public\/orders\/([A-Za-z0-9_-]{1,40})$/);
      if (pm && req.method === 'GET') { const o = colAll('orders').find(x => String(x.inv) === pm[1]); if (!o) return send(res, 404, { error: 'Order not found' }); return send(res, 200, { invoice: o.inv, status: o.status, courier: o.courier || null, tracking: (o.sf && o.sf.code) || o.track || null, tracking_url: o.sf && o.sf.code ? 'https://steadfast.com.bd/t/' + o.sf.code : null, updated: (o.hist || []).slice(-1)[0]?.t || o.t }); }
      if (url.pathname === '/api/public/products' && req.method === 'GET') return send(res, 200, { products: colAll('products').map(p2 => ({ id: p2.id, sku: p2.sku, name: p2.name, price: n(p2.price), in_stock: n(p2.stock) })) });
      return send(res, 404, { error: 'Not found' });
    }
    if (url.pathname === '/api/login' && req.method === 'POST') {
      const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
      if (rateLimited(ip)) return send(res, 429, { error: 'Too many tries. Wait 15 minutes.' });
      const b = await readBody(req, 1e4), u = q.userByName.get(String(b.username || '').trim());
      if (!u || !u.active || !checkPass(String(b.password || ''), u.pass)) return send(res, 401, { error: 'Wrong username or password' });
      loginTries.delete(ip); q.cleanSess.run(Date.now());
      return send(res, 200, { user: pubUser(u) }, { 'Set-Cookie': cookieStr(newSession(u.id), SESSION_DAYS * 86400) });
    }
    if (url.pathname.startsWith('/api/')) {
      const user = sessionUser(req); if (!user) return send(res, 401, { error: 'Please sign in' });
      return await api(req, res, url, user);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return serveStatic(req, res, decodeURIComponent(url.pathname));
  } catch (e) {
    if (!res.headersSent) send(res, typeof e.code === 'number' && e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message || 'Server error', detail: e.detail });
    if (!(typeof e.code === 'number' && e.code < 500)) console.error(new Date().toISOString(), req.method, url.pathname, e.message);
  }
});
if (require.main === module) server.listen(CFG.port, CFG.host, () => console.log(`Garnish Hunt OMS on http://${CFG.host}:${CFG.port}  ·  Steadfast ${sfEnabled() ? 'connected' : 'not configured'}`));
module.exports = { server, applySf, SF_MAP, normPhone };
