// End-to-end tests: real server + fake Steadfast + fake SMS gateway.  Run: npm test
'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), crypto = require('node:crypto');

const PORT = 3950 + Math.floor(Math.random() * 40), MOCK = 4550 + Math.floor(Math.random() * 40), BASE = `http://127.0.0.1:${PORT}`;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'oms-test-'));
let srv, mock, jar = {};
const up = (p, word) => new Promise((ok, bad) => { const t = setTimeout(() => bad(new Error('did not start')), 8000); p.stdout.on('data', d => { if (String(d).includes(word)) { clearTimeout(t); ok(); } }); p.stderr.on('data', d => process.stderr.write(d)); });
async function call(who, method, url, body, extra = {}) {
  const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'oms', ...(jar[who] ? { Cookie: jar[who] } : {}), ...extra }, body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)) });
  const c = r.headers.get('set-cookie'); if (c) jar[who] = c.split(';')[0];
  let j = null; try { j = await r.json(); } catch (e) {} return { s: r.status, j };
}
const doc = (who, col, id, data) => call(who, 'PUT', `/api/doc/${col}/${id}`, data);
const all = async who => { const r = await call(who, 'GET', '/api/sync?since=0'); const o = {}; for (const d of r.j.docs) (o[d.col] = o[d.col] || {})[d.id] = d.data; return o; };
const wait = ms => new Promise(r => setTimeout(r, ms));
const hook = async (body, { token = 'tok_test_1234567890', key, badSig } = {}) => { const raw = JSON.stringify(body), sig = badSig ? '0'.repeat(64) : crypto.createHmac('sha256', token).update(raw).digest('hex'); const r = await fetch(BASE + '/api/sf/webhook', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token, 'X-Signature': sig, ...(key ? { 'Idempotency-Key': key } : {}) }, body: raw }); return r.status; };

before(async () => {
  mock = spawn(process.execPath, [path.join(__dirname, 'mock-services.js'), String(MOCK)]); await up(mock, 'ready');
  srv = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ADMIN_USER: 'admin', ADMIN_PASS: 'adminpass123', SF_BASE_URL: `http://127.0.0.1:${MOCK}/api/v1`, SF_SYNC_MINUTES: '0', SF_API_KEY: '', SF_SECRET_KEY: '', SF_WEBHOOK_TOKEN: '' } });
  await up(srv, 'Garnish Hunt OMS on');
});
after(() => { srv && srv.kill(); mock && mock.kill(); fs.rmSync(DATA, { recursive: true, force: true }); });

test('sign in: wrong password refused, right one works', async () => {
  assert.equal((await call('admin', 'GET', '/api/me')).s, 401);
  assert.equal((await call('admin', 'POST', '/api/login', { username: 'admin', password: 'nope' })).s, 401);
  const r = await call('admin', 'POST', '/api/login', { username: 'admin', password: 'adminpass123' });
  assert.equal(r.s, 200); assert.equal(r.j.user.role, 'admin');
});

test('writes need the app header (blocks cross-site forms)', async () => {
  const r = await fetch(BASE + '/api/doc/products/x', { method: 'PUT', headers: { Cookie: jar.admin, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 403);
});

test('roles: a moderator cannot change settings or logins', async () => {
  assert.equal((await call('admin', 'POST', '/api/users', { username: 'mod1', name: 'Mod', password: 'modpass123', role: 'moderator' })).s, 200);
  assert.equal((await call('mod', 'POST', '/api/login', { username: 'mod1', password: 'modpass123' })).s, 200);
  assert.equal((await doc('mod', 'config', 'shop', { name: 'X' })).s, 403);
  assert.equal((await call('mod', 'GET', '/api/settings')).s, 403);
  assert.equal((await call('mod', 'POST', '/api/users', { username: 'x2', password: 'abcdefgh1', role: 'admin' })).s, 403);
});

test('Steadfast keys saved from the app, connection test works', async () => {
  assert.equal((await call('admin', 'POST', '/api/sf/test')).s, 400);
  assert.equal((await call('admin', 'PUT', '/api/settings', { sf: { key: 'K', secret: 'S', webhookToken: 'tok_test_1234567890' } })).s, 200);
  const t = await call('admin', 'POST', '/api/sf/test'); assert.equal(t.s, 200); assert.equal(t.j.balance, 1234);
  const st = await call('admin', 'GET', '/api/settings'); assert.ok(!st.j.sf.secret.includes('S') || st.j.sf.secret.includes('••'));
  assert.equal((await call('admin', 'GET', '/api/me')).j.sf.enabled, true);
});

test('send to Steadfast → RTS; webhook → Delivered with real charge; bad signature and repeats ignored', async () => {
  await doc('admin', 'config', 'shop', { name: 'Garnish Hunt', prefix: 'GH', dIn: 70, dOut: 130 });
  await doc('admin', 'products', 'p1', { name: 'Gift Box', sku: 'GB', price: 750, cost: 380, stock: 10, stockBy: { main: 10 } });
  await doc('admin', 'orders', 'o1', { inv: 'GH1001', t: Date.now(), name: 'Rahim', phone: '01711111111', address: 'Dhanmondi, Dhaka', area: 'inside', items: [{ pid: 'p1', name: 'Gift Box', qty: 1, price: 750, cost: 380 }], disc: 0, dlv: 70, adv: 100, status: 'Confirmed', branch: 'main', hist: [] });
  const r = await call('admin', 'POST', '/api/sf/send', { ids: ['o1'] });
  assert.equal(r.j.results[0].ok, true, JSON.stringify(r.j));
  let o = (await all('admin')).orders.o1; assert.equal(o.status, 'RTS'); assert.equal(o.courier, 'Steadfast'); assert.equal(o.sf.cod, 720);
  assert.equal((await call('admin', 'POST', '/api/sf/send', { ids: ['o1'] })).j.results[0].ok, false, 'no double booking');
  const cid = o.sf.cid;
  assert.equal(await hook({ notification_type: 'delivery_status', consignment_id: cid, status: 'delivered' }, { badSig: true }), 401);
  assert.equal(await hook({ notification_type: 'delivery_status', consignment_id: cid, invoice: 'GH1001', status: 'pending', updated_at: '2026-11-30 11:00:00' }, { key: 'e1' }), 200);
  assert.equal((await all('admin')).orders.o1.status, 'Shipped');
  assert.equal(await hook({ notification_type: 'delivery_status', consignment_id: cid, status: 'delivered', cod_amount: 720, delivery_charge: 65, updated_at: '2026-11-30 12:00:00' }, { key: 'e2' }), 200);
  assert.equal(await hook({ notification_type: 'delivery_status', consignment_id: cid, status: 'cancelled', updated_at: '2026-11-30 13:00:00' }, { key: 'e2' }), 200, 'repeat key answered 200');
  o = (await all('admin')).orders.o1; assert.equal(o.status, 'Delivered'); assert.equal(o.courierCharge, 65);
  assert.equal(await hook({ notification_type: 'delivery_status', consignment_id: 999999, status: 'delivered' }), 200, 'unknown parcel ignored with 200');
});

test('cancelled parcel: Pending Return, then Returned with stock back (status check)', async () => {
  await doc('admin', 'orders', 'o2', { inv: 'GH1002', t: Date.now(), name: 'Karim', phone: '+8801822222222', address: 'Agrabad, Chattogram', area: 'outside', items: [{ pid: 'p1', name: 'Gift Box', qty: 2, price: 750, cost: 380 }], disc: 0, dlv: 130, adv: 0, status: 'Pending', branch: 'main', hist: [] });
  const r = await call('admin', 'POST', '/api/sf/send', { ids: ['o2'] }); assert.equal(r.j.results[0].ok, true, '+880 phone accepted: ' + JSON.stringify(r.j));
  const cid = (await all('admin')).orders.o2.sf.cid;
  await fetch(`http://127.0.0.1:${MOCK}/_set`, { method: 'POST', body: JSON.stringify({ cid, status: 'cancelled' }) });
  await call('admin', 'POST', '/api/sf/refresh', { ids: ['o2'] }); assert.equal((await all('admin')).orders.o2.status, 'Pending Return');
  await fetch(`http://127.0.0.1:${MOCK}/_set`, { method: 'POST', body: JSON.stringify({ cid, ret: 'cancelled_return_received' }) });
  await call('admin', 'POST', '/api/sf/refresh', { ids: ['o2'] });
  const d = await all('admin'); assert.equal(d.orders.o2.status, 'Returned');
  const back = Object.values(d.moves || {}).find(m => m.ref === 'GH1002' && m.delta === 2); assert.ok(back, 'stock put back');
});

test('website order API: key required, stock taken, no duplicates, status lookup', async () => {
  assert.equal((await call('admin', 'POST', '/api/public/orders', { name: 'x' })).s, 401);
  const k = (await call('admin', 'POST', '/api/settings/webkey', { name: 'GH app' })).j.key; assert.match(k, /^gh_/);
  const body = { name: 'Salma', phone: '8801933333333', address: 'Uttara, Dhaka', items: [{ sku: 'gb', qty: 3 }], external_id: 'APP-77' };
  const r = await call('x', 'POST', '/api/public/orders', body, { 'X-Api-Key': k }); assert.equal(r.s, 201); assert.ok(r.j.invoice);
  const again = await call('x', 'POST', '/api/public/orders', body, { 'X-Api-Key': k }); assert.equal(again.j.duplicate, true); assert.equal(again.j.invoice, r.j.invoice);
  const d = await all('admin'); const o = Object.values(d.orders).find(x => x.inv === r.j.invoice);
  assert.equal(o.phone, '01933333333'); assert.equal(o.items[0].pid, 'p1'); assert.equal(o.items[0].price, 750); assert.equal(o.dlv, 70); assert.equal(o.status, 'Pending');
  assert.ok(Object.values(d.moves).some(m => m.ref === r.j.invoice && m.delta === -3));
  const st = await call('x', 'GET', '/api/public/orders/' + r.j.invoice, undefined, { 'X-Api-Key': k }); assert.equal(st.j.status, 'Pending');
  assert.equal((await call('x', 'POST', '/api/public/orders', { ...body, phone: '123', external_id: 'B' }, { 'X-Api-Key': k })).s, 400);
});

test('WooCommerce webhook with signature', async () => {
  const k = (await call('admin', 'POST', '/api/settings/webkey', { name: 'Woo' })).j.key;
  const w = { id: 501, billing: { first_name: 'Nadia', last_name: 'Islam', phone: '01644444444', address_1: 'Road 5', city: 'Dhaka' }, line_items: [{ sku: 'GB', name: 'Gift Box', quantity: 1, price: 750 }], shipping_total: '70', discount_total: '0', total: '820', payment_method: 'cod' };
  const raw = JSON.stringify(w), sig = crypto.createHmac('sha256', k).update(raw).digest('base64');
  const bad = await fetch(`${BASE}/api/public/woocommerce?key=${k}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WC-Webhook-Signature': 'xx' }, body: raw }); assert.equal(bad.status, 401);
  const ok = await fetch(`${BASE}/api/public/woocommerce?key=${k}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WC-Webhook-Signature': sig }, body: raw });
  const j = await ok.json(); assert.equal(ok.status, 200); assert.ok(j.invoice);
  const o = Object.values((await all('admin')).orders).find(x => x.inv === j.invoice); assert.equal(o.name, 'Nadia Islam'); assert.equal(o.web.src, 'woocommerce');
});

test('automatic SMS when an order changes status', async () => {
  await call('admin', 'PUT', '/api/settings', { sms: { url: `http://127.0.0.1:${MOCK}/sms?to={number}&msg={message}`, auto: true, templates: { Confirmed: 'Hi {name}, order {invoice} confirmed. COD {cod} Tk' } } });
  const d = await all('admin'); const o = d.orders.o1; // reuse: move a copy to Confirmed
  await doc('admin', 'orders', 'o3', { ...o, inv: 'GH1003', sf: null, status: 'Pending', hist: [] });
  await doc('admin', 'orders', 'o3', { ...o, inv: 'GH1003', sf: null, status: 'Confirmed', hist: [] });
  await wait(400);
  const sent = await (await fetch(`http://127.0.0.1:${MOCK}/_sms`)).json();
  assert.ok(sent.some(s => s.to === '8801711111111' && s.msg === 'Hi Rahim, order GH1003 confirmed. COD 720 Tk'), JSON.stringify(sent));
  assert.ok(Object.values((await all('admin')).sms || {}).some(s => s.ok && s.inv === 'GH1003'));
});

test('activity log records who did what', async () => {
  const r = await call('admin', 'GET', '/api/audit'); assert.equal(r.s, 200);
  assert.ok(r.j.rows.some(x => x.col === 'orders' && x.action === 'status' && /GH1001/.test(x.summary)));
  assert.equal((await call('mod', 'GET', '/api/audit')).s, 403);
});

test('live sync returns only changes since last time', async () => {
  const a = await call('admin', 'GET', '/api/sync?since=0');
  await doc('admin', 'tasks', 't1', { title: 'Pack Eid orders', status: 'To do' });
  const b = await call('admin', 'GET', '/api/sync?since=' + a.j.seq);
  assert.deepEqual(b.j.docs.map(d => d.id), ['t1']);
});
