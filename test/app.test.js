import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb, normalizePhone, enDigits, ordinal } from '../src/db.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { pollAll, mapCourierStatus, applyCourierStatus } from '../src/steadfast.js';

const quiet = { log() {}, warn() {}, error() {} };
const sent = [];
const smsSent = [];
let smsFail = false;
let nextStatus = 'in_review';
let mock;
let mockBase;

before(async () => {
  mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url.startsWith('/sms')) { // fake SMS gateway
        const u = new URL(req.url, 'http://x');
        smsSent.push({ method: req.method, to: u.searchParams.get('number'), key: u.searchParams.get('api_key'), sender: u.searchParams.get('senderid'), message: u.searchParams.get('message'), body });
        return res.end(JSON.stringify(smsFail ? { response_code: 1007, error_message: 'Balance insufficient' } : { response_code: 202, success_message: 'SMS Submitted Successfully' }));
      }
      if (req.headers['api-key'] !== 'k' || req.headers['secret-key'] !== 's') { res.statusCode = 401; return res.end(JSON.stringify({ status: 401, message: 'Unauthorized' })); }
      if (req.url === '/create_order') {
        const b = JSON.parse(body);
        sent.push(b);
        return res.end(JSON.stringify({ status: 200, message: 'ok', consignment: { consignment_id: 1424100 + sent.length, invoice: b.invoice, tracking_code: `TRK${sent.length}`, status: 'in_review' } }));
      }
      if (req.url === '/get_balance') return res.end(JSON.stringify({ status: 200, current_balance: 5000 }));
      if (req.url.startsWith('/status_by_cid/')) return res.end(JSON.stringify({ status: 200, delivery_status: nextStatus }));
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  mockBase = `http://127.0.0.1:${mock.address().port}`;
});
after(() => mock.close());

async function startApp(overrides = {}, dbFile = ':memory:') {
  const config = loadConfig({
    dbFile, adminUser: 'admin', adminPassword: 'secret123', cookieSecure: false, tzOffsetHours: 6,
    shop: { name: 'Garnish Hunt', phone: '01700000000', address: 'Dhaka', email: '' },
    invoicePrefix: 'GH', defaultDeliveryCharge: 60, deliveryOutside: 120,
    steadfast: { baseUrl: mockBase, apiKey: 'k', secretKey: 's', webhookToken: 'hooktoken', pollMinutes: 0 },
    ...overrides,
  });
  const app = createApp({ config, db: openDb(dbFile), log: quiet });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  app.base = `http://127.0.0.1:${app.server.address().port}`;
  return app;
}

/** Tiny browser with its own cookie jar. */
function browser(base) {
  const jar = {};
  const cookieHeader = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
  const store = (r) => {
    for (const c of r.headers.getSetCookie?.() || []) {
      const [kv] = c.split(';');
      const i = kv.indexOf('=');
      const k = kv.slice(0, i); const v = kv.slice(i + 1);
      if (v) jar[k] = v; else delete jar[k];
    }
    return r;
  };
  const b = {
    jar,
    get: (path) => fetch(base + path, { redirect: 'manual', headers: { Cookie: cookieHeader() } }).then(store),
    post: (path, data = {}, headers = {}) => fetch(base + path, {
      method: 'POST', redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(), ...headers },
      body: data instanceof URLSearchParams ? data : new URLSearchParams(data),
    }).then(store),
    flash() { return jar.flash ? JSON.parse(Buffer.from(decodeURIComponent(jar.flash), 'base64url').toString()) : null; },
    async login(username, password) {
      const r = await b.post('/login', { username, password });
      assert.equal(r.status, 303, `login ${username}`);
      return r;
    },
    postJson: (path, data) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookieHeader() }, body: JSON.stringify(data) }).then(store),
    async text(path) { return (await b.get(path)).text(); },
  };
  return b;
}

const orderForm = (fields, items) => {
  const f = new URLSearchParams(fields);
  for (const [pid, qty] of items) { f.append('product_id', pid); f.append('qty', qty); }
  return f;
};
const idFrom = (r) => { const l = r.headers.get('location'); const m = l.match(/[?&]created=(\d+)/); return Number(m ? m[1] : l.split('/').pop()); };

// ===================================================================
test('phone normalisation', () => {
  assert.equal(normalizePhone('+880 1712-345678'), '01712345678');
  assert.equal(normalizePhone('8801712345678'), '01712345678');
  assert.equal(normalizePhone('01712345678'), '01712345678');
  assert.equal(normalizePhone('0171234567'), null);
  assert.equal(normalizePhone('01212345678'), null);
});

test('Code 128 barcode table and checksum follow the spec', async () => {
  const { PATTERNS, code128Values, barcodeSvg } = await import('../src/barcode.js');
  assert.equal(new Set(PATTERNS).size, 107);
  PATTERNS.slice(0, 106).forEach((p) => {
    const d = [...p].map(Number);
    assert.equal(d.reduce((a, b) => a + b), 11);
    assert.equal((d[0] + d[2] + d[4]) % 2, 0, `bars even in ${p}`);
  });
  const bin = (p) => [...p].map((w, i) => (i % 2 ? '0' : '1').repeat(+w)).join('');
  assert.equal(bin(PATTERNS[104]), '11010010000'); // Start B
  assert.equal(bin(PATTERNS[106]), '1100011101011'); // Stop
  assert.equal(bin(PATTERNS[33]), '10100011000'); // "A"
  assert.deepEqual(code128Values('AB'), [104, 33, 34, (104 + 33 + 68) % 103, 106]);
  assert.equal(barcodeSvg('bad\u0001'), '');
  assert.match(barcodeSvg('GH00001'), /^<svg/);
});

test('SMS helpers: template, parts, phone format, POST/JSON bodies', async () => {
  const { renderTemplate, smsParts, formatPhone, sendSms } = await import('../src/sms.js');
  assert.equal(renderTemplate('Hi {customer_name}, {invoice} {unknown}', { customer_name: 'Rahim', invoice: 'GH1' }), 'Hi Rahim, GH1 {unknown}');
  assert.deepEqual(smsParts('a'.repeat(160)), { length: 160, unicode: false, parts: 1 });
  assert.equal(smsParts('a'.repeat(161)).parts, 2);
  assert.equal(smsParts('অ'.repeat(70)).parts, 1);
  assert.equal(smsParts('অ'.repeat(71)).parts, 2);
  assert.equal(formatPhone('01712345678', '880'), '8801712345678');
  assert.equal(formatPhone('+8801712345678', '01'), '01712345678');
  const calls = [];
  const fake = async (url, init) => { calls.push({ url, init }); return new Response('{"error":0}', { status: 200 }); };
  let r = await sendSms({ method: 'POST', url: 'https://sms.example/send', body: '{"to":"{to}","msg":"{message}","key":"{api_key}"}', contentType: 'json', apiKey: 'k"1', phoneFormat: '880', success: '"error":0' }, '01712345678', 'Hello "world"\nনতুন', fake);
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(calls[0].init.body), { to: '8801712345678', msg: 'Hello "world"\nনতুন', key: 'k"1' });
  r = await sendSms({ method: 'POST', url: 'https://sms.example/send', body: 'to={to}&message={message}', contentType: 'form', phoneFormat: '01', success: 'nope' }, '01712345678', 'a&b=c', fake);
  assert.equal(r.ok, false, 'success text must match');
  assert.equal(calls[1].init.body, 'to=01712345678&message=a%26b%3Dc');
  assert.equal((await sendSms({ url: '' }, '017', 'x', fake)).ok, false);
});

test('courier status mapping', () => {
  assert.equal(mapCourierStatus('delivered'), 'delivered');
  assert.equal(mapCourierStatus('cancelled'), 'pending_return', 'cancelled parcels wait for the physical return');
  assert.equal(mapCourierStatus('partial_delivered'), 'pending_return', 'undelivered part is coming back');
  assert.equal(mapCourierStatus('hold'), 'on_hold');
  assert.equal(mapCourierStatus('in_review'), null, 'just booked: order stays where it is');
  assert.equal(mapCourierStatus('pending'), 'shipped', 'with Steadfast → Shipped');
  assert.equal(mapCourierStatus('delivered_approval_pending'), 'in_transit');
  assert.equal(mapCourierStatus('unknown'), null);
});

test('first-run setup creates the admin when .env has no password', async () => {
  const app = await startApp({ adminPassword: '' });
  try {
    const b = browser(app.base);
    let r = await b.get('/');
    assert.equal(r.headers.get('location'), '/setup');
    assert.equal((await b.post('/setup', { name: 'Johan', username: 'johan', password: 'short' })).status, 400);
    r = await b.post('/setup', { name: 'Johan', username: 'johan', password: 'longpassword' });
    assert.equal(r.status, 303);
    assert.equal((await b.get('/')).status, 200);
    assert.equal((await browser(app.base).get('/setup')).headers.get('location'), '/login');
  } finally { app.server.close(); }
});

test('upgrades an existing v1 database in place', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gh-'));
  const file = join(dir, 'old.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, sku TEXT UNIQUE, price INTEGER NOT NULL DEFAULT 0, stock INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE orders (id INTEGER PRIMARY KEY, invoice_no TEXT UNIQUE, customer_name TEXT NOT NULL, customer_phone TEXT NOT NULL, customer_address TEXT NOT NULL, note TEXT,
      subtotal INTEGER NOT NULL DEFAULT 0, delivery_charge INTEGER NOT NULL DEFAULT 0, discount INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0, paid INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending', stock_restored INTEGER NOT NULL DEFAULT 0, consignment_id TEXT, tracking_code TEXT, courier_status TEXT, courier_message TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE order_items (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, product_id INTEGER, name TEXT NOT NULL, price INTEGER NOT NULL, qty INTEGER NOT NULL);
    CREATE TABLE order_events (id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL, kind TEXT NOT NULL, message TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE sessions (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
    INSERT INTO sessions VALUES ('old', 99999999999999);
    INSERT INTO orders (invoice_no, customer_name, customer_phone, customer_address, total) VALUES ('GH00001', 'Old Customer', '01711111111', 'Banani, Dhaka', 500);
    INSERT INTO products (name, sku, price, stock) VALUES ('Box', 'B1', 250, 3);
    INSERT INTO order_items (order_id, product_id, name, price, qty) VALUES (1, 1, 'Box', 250, 2);
    INSERT INTO orders (invoice_no, customer_name, customer_phone, customer_address, total, status) VALUES ('GH00002', 'Old Customer', '01711111111', 'Banani, Dhaka', 250, 'confirmed');
    INSERT INTO order_items (order_id, product_id, name, price, qty) VALUES (2, 1, 'Box', 250, 1);
    INSERT INTO orders (invoice_no, customer_name, customer_phone, customer_address, total, status, stock_restored) VALUES ('GH00003', 'Old Customer', '01711111111', 'Banani, Dhaka', 250, 'cancelled', 1);
    INSERT INTO order_items (order_id, product_id, name, price, qty) VALUES (3, 1, 'Box', 250, 1);`);
  old.close();
  const app = await startApp({}, file);
  try {
    const o = app.repo.getOrderByInvoice('GH00001');
    assert.equal(o.cod_received, 0);
    assert.equal(app.repo.getCustomerByPhone('01711111111').name, 'Old Customer');
    // v1 took stock at creation: pending orders hold their stock again (taken when the order is made), confirmed keeps its 1, cancelled already returned
    assert.equal(app.repo.getProduct(1).stock, 3);
    assert.equal(app.repo.getOrderByInvoice('GH00001').stock_held, 1);
    assert.equal(app.repo.getOrderByInvoice('GH00002').stock_held, 1);
    assert.equal(app.repo.getOrderByInvoice('GH00003').stock_held, 0);
    const b = browser(app.base);
    await b.login('admin', 'secret123');
    assert.equal((await b.get('/orders/1')).status, 200);
  } finally { app.server.close(); rmSync(dir, { recursive: true, force: true }); }
});

// ===================================================================
describe('main app', () => {
  let app; let admin; let gb; let hp;
  before(async () => {
    app = await startApp();
    admin = browser(app.base);
  });
  after(() => app.server.close());

  test('auth: login required, wrong password, cross-site blocked', async () => {
    assert.equal((await admin.get('/')).headers.get('location'), '/login');
    assert.equal((await admin.post('/products', { name: 'x' })).status, 401);
    assert.equal((await admin.post('/login', { username: 'admin', password: 'nope' })).status, 401);
    await admin.login('admin', 'secret123');
    assert.equal((await admin.get('/')).status, 200);
    assert.equal((await admin.post('/products', { name: 'Evil' }, { Origin: 'https://evil.example' })).status, 403);
  });

  test('products: create, duplicate SKU, stock adjust', async () => {
    assert.equal((await admin.post('/products', { name: 'Garnish Box', sku: 'GB1', price: 650, cost: 400, stock: 10, category: 'Boxes', active: '1' })).status, 303);
    assert.equal((await admin.post('/products', { name: 'Herb Pack', sku: 'HP1', price: 200, cost: 120, stock: 3, active: '1' })).status, 303);
    assert.equal((await admin.post('/products', { name: 'Dupe', sku: 'gb1', price: 1, stock: 1, active: '1' })).status, 400);
    gb = app.repo.getProductBySku('GB1');
    hp = app.repo.getProductBySku('HP1');
    // stock typed on the product form is ignored — stock comes in through purchases only
    assert.equal(gb.stock, 0); assert.equal(hp.stock, 0);
    assert.equal((await admin.post(`/products/${hp.id}/stock`, { delta: '7', reason: 'count' })).status, 303, 'admin can adjust');
    assert.equal(app.repo.getProduct(hp.id).stock, 7);
    await admin.post(`/products/${hp.id}/stock`, { delta: '-7', reason: 'manual' });
    assert.equal(app.repo.getProduct(hp.id).stock, 0);
    app.repo.adjustStock(gb.id, 10); // test fixture: stock as if purchased
    app.repo.adjustStock(hp.id, 10);
    app.repo.adjustStock(hp.id, -5);
    assert.equal(app.repo.getProduct(hp.id).stock, 5);
    await admin.post('/products', { id: hp.id, name: 'Herb Pack', sku: 'HP1', price: 200, cost: 120, stock: 999, active: '1' });
    assert.equal(app.repo.getProduct(hp.id).stock, 5, 'editing a product never changes stock');
  });

  test('orders: full lifecycle with Steadfast, webhook, COD and profit', async () => {

    // 2×650 + 1×200 + 60 − 30 = 1530, 100 advance → COD 1430
    const r = await admin.post('/orders', orderForm({ customer_name: 'Rahim <script>', customer_phone: '+8801712345678', customer_address: 'Mirpur 10, Dhaka',
      delivery_zone: 'inside', delivery_charge: 60, discount: 30, paid: 100, note: 'Call first', source: 'Facebook', internal_note: 'VIP' }, [[gb.id, 1], [hp.id, 1], [gb.id, 1]]));
    assert.equal(r.status, 303);
    const id = idFrom(r);
    let o = app.repo.getOrder(id);
    assert.equal(o.invoice_no, `GH${String(id).padStart(5, '0')}`);
    assert.equal(o.items.length, 2, 'same product lines are merged');
    assert.equal(o.total, 1530);
    assert.equal(o.cod, 1430);
    assert.equal(o.created_by, 'Admin');
    assert.equal(o.source, 'Facebook');
    assert.equal(app.repo.getProduct(gb.id).stock, 8, 'a new order takes its stock right away');

    const html = await (await admin.get(`/orders/${id}`)).text();
    assert.ok(html.includes('Rahim &lt;script&gt;') && !html.includes('Rahim <script>'), 'escaped');
    assert.match(html, /VIP/);

    const inv = await (await admin.get(`/orders/print?ids=${id}&type=invoice`)).text();
    assert.match(inv, /INVOICE/);
    assert.match(inv, /৳1,430/);
    const lab = await (await admin.get(`/orders/print?ids=${id}&type=label`)).text();
    assert.match(lab, /COD <b>৳1,430/);

    await admin.post(`/orders/${id}/status`, { status: 'confirmed' });
    assert.equal(app.repo.getProduct(gb.id).stock, 8, 'confirming keeps the stock it already holds');
    assert.equal((await admin.post(`/orders/${id}/send`)).status, 303);
    assert.deepEqual(sent.at(-1), { invoice: o.invoice_no, recipient_name: 'Rahim <script>', recipient_phone: '01712345678', recipient_address: 'Mirpur 10, Dhaka', cod_amount: 1430, note: 'Call first', item_description: 'Garnish Box ×2; Herb Pack ×1' });
    o = app.repo.getOrder(id);
    assert.equal(o.status, 'shipped');
    assert.ok(o.consignment_id);
    const before = sent.length;
    await admin.post(`/orders/${id}/send`);
    assert.equal(sent.length, before, 'no double send');
    assert.equal((await admin.get(`/orders/${id}/edit`)).status, 303, 'cannot edit shipped order');
    await admin.post(`/orders/${id}/payment`, { paid: 0 });
    assert.equal(admin.flash().type, 'error', 'cannot change payment once shipped');

    nextStatus = 'pending';
    await pollAll(app.repo, app.courier, quiet);
    assert.equal(app.repo.getOrder(id).status, 'shipped');
    nextStatus = 'delivered_approval_pending';
    await pollAll(app.repo, app.courier, quiet);
    assert.equal(app.repo.getOrder(id).status, 'shipped', 'rider steps keep it in Shipped');

    const hook = (body, token = 'hooktoken') => fetch(`${app.base}/webhooks/steadfast`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
    assert.equal((await hook({ consignment_id: o.consignment_id, status: 'delivered' }, 'wrong')).status, 401);
    assert.equal((await hook({ notification_type: 'tracking_update', consignment_id: o.consignment_id, tracking_message: 'Picked up by rider' })).status, 200);
    const wr = await hook({ notification_type: 'delivery_status', consignment_id: o.consignment_id, invoice: o.invoice_no, cod_amount: 1430, status: 'delivered', delivery_charge: 70, tracking_message: 'Delivered' });
    assert.equal((await wr.json()).status, 'success');
    o = app.repo.getOrder(id);
    assert.equal(o.status, 'delivered');
    assert.equal(o.courier_charge, 70);
    assert.equal(o.cod_received, 0);

    assert.match(await (await admin.get('/orders?cod=due')).text(), new RegExp(o.invoice_no));
    await admin.post(`/orders/${id}/cod`, { received: '1' });
    assert.equal(app.repo.getOrder(id).cod_received, 1);

    // Profit: products 1500 − cost (2×400 + 120 = 920) − discount 30 + delivery 60 − courier 70 = 540
    const rep = app.repo.report({});
    assert.equal(rep.grossProfit, 540);
    assert.equal(rep.codReceived, 1430);
    assert.equal(rep.successRate, 100);
    assert.match(await (await admin.get('/reports?preset=29')).text(), /৳540/);

    const csv = await (await admin.get('/orders/export.csv')).text();
    assert.match(csv, /Garnish Box x2/);
    assert.match(csv, /Facebook/);
  });

  test('order editing adjusts stock and totals', async () => {
    const id = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Karim', customer_phone: '01812345678', customer_address: 'Agrabad, Chattogram', delivery_zone: 'outside' }, [[gb.id, 2]])));
    let o = app.repo.getOrder(id);
    assert.equal(o.delivery_charge, 120, 'outside-Dhaka default');
    await admin.post(`/orders/${id}/status`, { status: 'confirmed' });
    const stockBefore = app.repo.getProduct(gb.id).stock;
    const e = await admin.post(`/orders/${id}/edit`, orderForm({ customer_name: 'Karim Uddin', customer_phone: '01812345678', customer_address: 'Agrabad, Chattogram', delivery_zone: 'outside', delivery_charge: 120 }, [[gb.id, 1], [hp.id, 2]]));
    assert.equal(e.status, 303);
    o = app.repo.getOrder(id);
    assert.equal(o.customer_name, 'Karim Uddin');
    assert.equal(o.total, 650 + 400 + 120);
    assert.equal(app.repo.getProduct(gb.id).stock, stockBefore + 1);
    const bad = await admin.post(`/orders/${id}/edit`, orderForm({ customer_name: 'K', customer_phone: '01812345678', customer_address: 'Agrabad, Chattogram' }, [[hp.id, 999]]));
    assert.equal(bad.status, 400, 'confirmed order cannot be edited beyond stock');
    assert.match(await bad.text(), /not enough stock for Herb Pack/);
    assert.equal(app.repo.getOrder(id).total, 1170, 'failed edit changes nothing');
    const s = app.repo.getProduct(hp.id).stock;
    await admin.post(`/orders/${id}/status`, { status: 'cancelled' });
    assert.equal(app.repo.getProduct(hp.id).stock, s + 2);
    app.repo.setStatus(id, 'confirmed');
    assert.equal(app.repo.getProduct(hp.id).stock, s, 'reopening takes stock again');
  });

  test('customer import (Name, number, order count, total amount) and order history on New order', async () => {
    const csv = 'Name,number,order count,total amount\nOld Rahim,01755550001,5,"6,500"\n"Nila, Jr",০১৭৫৫৫৫০০০২,2,৳1800\nBad Row,12345,1,100\n';
    await admin.post('/customers/import', { csv });
    assert.match(admin.flash().text, /Imported: 2 new, 0 updated · 1 row skipped .*line 4/);
    const c = app.repo.getCustomerByPhone('01755550001');
    assert.equal(c.name, 'Old Rahim'); assert.equal(c.old_orders, 5); assert.equal(c.old_amount, 6500);
    assert.equal(app.repo.getCustomerByPhone('01755550002').name, 'Nila, Jr');
    // re-import (tab separated, no header) replaces the old history, not added twice
    await admin.post('/customers/import', { csv: 'Old Rahim\t01755550001\t6\t7000' });
    assert.match(admin.flash().text, /0 new, 1 updated/);
    assert.equal(app.repo.getCustomerByPhone('01755550001').old_orders, 6);
    assert.match(await (await admin.get('/customers?q=01755550001')).text(), /\+6 old/);
    assert.match(await (await admin.get('/customers/import')).text(), /Name, number, order count, total amount/);
    // lookup shows old history + previous orders with their status
    const p = app.repo.getProduct(app.repo.saveProduct({ name: 'Hist Spice', sku: '7706', price: 300, cost: 200, stock: 10, active: 1 }));
    // straight in the repo: the New order page would ask for a gift (7th order) and allow only one pending order
    const mk = async () => app.repo.createOrder({ customer_name: 'Old Rahim', customer_phone: '01755550001', customer_address: 'Uttara, Dhaka 1230', items: [{ product_id: p.id, qty: 1 }] }, { name: 'Admin' });
    const a = await mk(); const b = await mk();
    app.repo.setStatus(b, 'cancelled');
    const d = await (await admin.get('/customers/lookup?phone=01755550001')).json();
    assert.deepEqual(d.old, { orders: 6, amount: 7000 });
    assert.deepEqual(d.history.map((h) => [h.id, h.status]), [[b, 'cancelled'], [a, 'pending']]);
    // order number: 6 old + a (b is cancelled) → next is the 8th; a itself is the 7th
    assert.equal(d.seqText, '8th');
    assert.equal(app.repo.getOrder(a).cust_seq, 7);
    assert.equal(app.repo.getOrder(b).cust_seq, null);
    assert.equal((await (await admin.get(`/customers/lookup?phone=01755550001&order=${a}`)).json()).seqText, '7th', 'edit page shows this order’s number');
    assert.match(await (await admin.get('/orders?q=01755550001')).text(), /class="cust-seq"[^>]*>7th<small>order/);
    assert.match(await (await admin.get(`/orders/print?ids=${a}`)).text(), /<div class="inv-seq">7th <small>order<\/small><\/div>/);
    assert.equal((await (await admin.get('/customers/lookup?phone=01755559999')).json()).seqText, '1st');
    app.repo.setStatus(a, 'cancelled');
  });

  test('quick pack: scan invoice or parcel ID → Packed; admin sees how it was packed', async () => {
    const p = app.repo.getProduct(app.repo.saveProduct({ name: 'Quick Pack Gel', sku: '7708', price: 300, cost: 200, stock: 10, active: 1 }));
    const mk = async (ph) => idFrom(await admin.post('/orders', orderForm({ customer_name: 'Quick Pack', customer_phone: ph, customer_address: 'Uttara, Dhaka 1230' }, [[p.id, 1]])));
    const a = await mk('01766666651'); const b = await mk('01766666652');
    app.repo.setConsignment(b, { consignment_id: '987654321', tracking_code: 'QP1', courier_status: 'in_review' });
    const quick = (code) => admin.postJson('/packing/quick', { code });
    assert.match(await admin.text('/packing'), /Quick pack — invoice \/ parcel ID only/);
    let r = await quick(app.repo.getOrder(a).invoice_no);
    assert.equal(r.status, 200);
    assert.equal((await quick('987654321')).status, 200, 'parcel ID works too');
    for (const id of [a, b]) { const o = app.repo.getOrder(id); assert.ok(o.packed_at); assert.equal(o.packed_method, 'quick'); assert.equal(o.status, 'pending'); assert.equal(o.stock_held, 1); }
    assert.equal(app.repo.getProduct(p.id).stock, 8, 'quick pack takes stock');
    assert.ok(app.repo.listOrders({ status: 'packed', limit: 500 }).rows.some((o) => o.id === a), 'in Packed tab');
    r = await quick(app.repo.getOrder(a).invoice_no);
    assert.equal(r.status, 422); assert.match((await r.json()).error, /already packed/);
    assert.equal((await quick('NOPE-999')).status, 422);
    // admin sees ⚡ quick packed; full scan shows ✓ scanned
    assert.match(await admin.text('/orders?status=packed'), /⚡ quick packed/);
    assert.match(await admin.text(`/orders/${a}`), /Quick pack — only the invoice \/ parcel ID was scanned/);
    const c = await mk('01766666653');
    await admin.postJson(`/packing/${c}`, { scans: ['7708'] });
    assert.equal(app.repo.getOrder(c).packed_method, 'scan');
    assert.match(await admin.text(`/orders/${c}`), /Every product was scanned at Packing/);
    // staff can quick pack but don't see the method
    await admin.post('/users', { name: 'Packer', username: 'packer1', password: 'packerpass1', role: 'staff' });
    const st = browser(app.base); await st.login('packer1', 'packerpass1');
    const d = await mk('01766666654');
    assert.equal((await st.postJson('/packing/quick', { code: app.repo.getOrder(d).invoice_no })).status, 200);
    assert.equal(app.repo.getOrder(d).packed_by, 'Packer');
    const sl = await st.text('/orders?status=packed');
    assert.doesNotMatch(sl, /quick packed/);
    for (const id of [a, b, c, d]) app.repo.forceCancel(id, { reason: 'test cleanup' });
  });

  test('scan NOT packed, then send every other pending order to Packed', async () => {
    const p = app.repo.getProduct(app.repo.saveProduct({ name: 'Keep Pack Gel', sku: '7709', price: 300, cost: 200, stock: 20, active: 1 }));
    const mk = async (ph) => idFrom(await admin.post('/orders', orderForm({ customer_name: 'Keep Pack', customer_phone: ph, customer_address: 'Uttara, Dhaka 1230' }, [[p.id, 1]])));
    for (const o of app.repo.packablePending()) app.repo.setStatus(o.id, 'cancelled'); // start clean
    const a = await mk('01766666641'); const b = await mk('01766666642'); const c = await mk('01766666643');
    app.repo.setConsignment(b, { consignment_id: '55443322', tracking_code: 'K1', courier_status: 'in_review' });
    assert.match(await admin.text('/packing'), /Scan NOT packed → pack all others/);
    assert.equal((await (await admin.get('/packing/pending')).json()).orders.length, 3);
    // scan b by parcel ID → kept
    let r = await admin.postJson('/packing/keep', { code: '55443322' });
    assert.equal((await r.json()).order.id, b);
    assert.equal((await admin.postJson('/packing/keep', { code: 'NOPE' })).status, 404);
    r = await (await admin.postJson('/packing/pack-others', { except: [b] })).json();
    assert.deepEqual({ packed: r.packed, kept: r.kept }, { packed: 2, kept: 1 });
    assert.equal(app.repo.getOrder(a).packed_method, 'bulk'); assert.ok(app.repo.getOrder(c).packed_at);
    assert.equal(app.repo.getProduct(p.id).stock, 17, 'each order took its stock when it was created (packing doesn’t take it twice)');
    assert.equal(app.repo.getOrder(b).packed_at, null, 'scanned order stays pending');
    assert.match(await admin.text('/orders?status=packed'), /⚡ bulk packed/);
    assert.match(await admin.text(`/orders/${a}`), /Bulk packed with “Send others to Packed”/);
    assert.equal((await admin.postJson('/packing/keep', { code: app.repo.getOrder(a).invoice_no })).status, 422, 'already packed');
    for (const id of [a, b, c]) app.repo.forceCancel(id, { reason: 'test cleanup' });
  });

  test('estimated profit: unfinished orders at 97% this month (Dec 2026), real delivery success after', async () => {
    const R = app.ctx.reports;
    assert.equal(R.successRate('2026-12').rate, 97);
    assert.equal(R.successRate('2026-11').rate, 97);
    const later = R.successRate('2099-01');
    assert.equal(later.rate, 97, 'no finished orders in that window → falls back to 97%');
    assert.match(later.why, /not enough finished orders/);
    const day = new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10);
    const before = R.estimate(day, day);
    const p = app.repo.getProduct(app.repo.saveProduct({ name: 'Est Serum', sku: '7710', price: 1000, cost: 600, stock: 10, active: 1 }));
    const id = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Est Profit', customer_phone: '01766666631', customer_address: 'Uttara, Dhaka 1230', delivery_charge: '60' }, [[p.id, 1]])));
    const avg = app.ctx.db.prepare("SELECT AVG(courier_charge) AS f FROM orders WHERE courier_charge IS NOT NULL AND created_at >= datetime('now','-90 days')").get().f ?? 80;
    app.ctx.db.prepare('UPDATE orders SET courier_charge = ? WHERE id = ?').run(avg, id); // known fee (= the average, so other estimates don't move) → already counted in courier fees
    const after = R.estimate(day, day);
    assert.equal(after.open, before.open + 1);
    const exp = (after.rate / 100) * (1000 + app.repo.getOrder(id).delivery_charge - 600);
    assert.ok(Math.abs(after.est - before.est - exp) <= 1, `${after.est - before.est} ≈ ${exp}`);
    const pl = R.pl(day, day);
    assert.equal(pl.estNet, pl.net + pl.est);
    const html = await admin.text(`/reports/pl?from=${day}&to=${day}`);
    assert.match(html, /Estimated net profit/);
    assert.match(html, /at 97% delivery success|at \d+(\.\d)?% delivery success/);
    assert.match(await admin.text('/reports/business'), /Est\. net/);
    // orders cancelled before reaching the courier aren't shown or counted in reports
    const r0 = app.repo.report({ from: day, to: day });
    const e1 = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Early Cancel', customer_phone: '01766666632', customer_address: 'Uttara, Dhaka 1230' }, [[p.id, 1]])));
    app.repo.setStatus(e1, 'cancelled');
    const e2 = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Late Cancel', customer_phone: '01766666633', customer_address: 'Uttara, Dhaka 1230' }, [[p.id, 1]])));
    app.repo.setConsignment(e2, { consignment_id: 'LC-1', tracking_code: 'LC', courier_status: 'cancelled' });
    app.repo.forceCancel(e2, { reason: 'lost by courier' });
    const r1 = app.repo.report({ from: day, to: day });
    assert.equal(r1.orders, r0.orders + 1, 'only the late cancel is counted');
    assert.equal(r1.cancelled, r0.cancelled + 1);
    const c1 = await admin.text(`/reports/calc?from=${day}&to=${day}`);
    assert.match(c1, /📓 Estimated profit — notebook/);
    assert.match(c1, /expected = \d+(\.\d)?% × \(sales − discount \+ delivery − cost\) − courier fee/);
    // 🧮 Calculation tab + one filter for every report
    const calc = await admin.text(`/reports/calc?from=${day}&to=${day}`);
    assert.match(calc, /Profit &amp; loss — step by step/);
    assert.match(calc, /Estimated net profit/);
    for (const pr of ['today', 'yesterday', 'week', '7d', 'month', 'lastmonth', '30d', '90d', '1y']) {
      const h = await admin.text(`/reports/calc?preset=${pr}`);
      assert.match(h, new RegExp(`class="btn ghost sm on" name="preset" value="${pr}"`), pr);
    }
    const y = await admin.text('/reports?preset=yesterday');
    assert.match(y, /value="yesterday">Yesterday/);
    assert.match(y, /href="\/reports\/pl\?from=\d{4}-\d{2}-\d{2}&to=/, 'tabs keep the chosen dates');
    assert.match(await admin.text(`/reports?from=${day}&to=${day}`), /Estimated gross profit/);
    app.repo.setStatus(id, 'cancelled');
  });

  test('Steadfast: uploaded pending orders are polled; webhook accepts signature, ignores unknown parcels with 200, handles retries once', async () => {
    const p = app.repo.getProduct(app.repo.saveProduct({ name: 'Courier Sync Gel', sku: '7711', price: 300, cost: 200, stock: 10, active: 1 }));
    const id = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Courier Sync', customer_phone: '01766666621', customer_address: 'Uttara, Dhaka 1230' }, [[p.id, 1]])));
    app.repo.setConsignment(id, { consignment_id: '77001', tracking_code: 'CS1', courier_status: 'in_review' });
    assert.equal(app.repo.getOrder(id).status, 'pending');
    assert.ok(app.repo.ordersToPoll(5000).some((o) => o.id === id), 'uploaded pending order is polled');
    assert.ok(app.repo.ordersWithCourier().some((o) => o.id === id), 'shown under With courier on the Courier page');
    const send = (body, headers) => fetch(`${app.base}/webhooks/steadfast`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body });
    const { createHmac } = await import('node:crypto');
    // unknown parcel → 200 (a 404 made Steadfast pause the webhook)
    let r = await send(JSON.stringify({ notification_type: 'delivery_status', consignment_id: 999999, invoice: 'INV-67890', status: 'delivered' }), { Authorization: 'Bearer hooktoken' });
    assert.equal(r.status, 200);
    // X-Signature only (no Bearer) works; wrong signature → 401
    const raw = JSON.stringify({ notification_type: 'delivery_status', consignment_id: 77001, invoice: app.repo.getOrder(id).invoice_no, cod_amount: 300.0, status: 'delivered', delivery_charge: 100.0, tracking_message: 'Delivered' });
    assert.equal((await send(raw, { 'X-Signature': 'abc' })).status, 401);
    r = await send(raw, { 'X-Signature': createHmac('sha256', 'hooktoken').update(raw).digest('hex'), 'Idempotency-Key': 'evt-1' });
    assert.equal(r.status, 200);
    const o = app.repo.getOrder(id);
    assert.equal(o.status, 'delivered', 'pending uploaded order moves to delivered');
    assert.equal(o.courier_charge, 100);
    // the same event again (retry) is handled once
    const n = app.repo.getOrder(id).events.length;
    assert.equal((await send(raw, { Authorization: 'Bearer hooktoken', 'Idempotency-Key': 'evt-1' })).status, 200);
    assert.equal(app.repo.getOrder(id).events.length, n);
    // other event types are recorded, not errors
    r = await send(JSON.stringify({ notification_type: 'cancel_request', consignment_id: 77001, status: 'requested' }), { Authorization: 'Bearer hooktoken' });
    assert.equal(r.status, 200);
    r = await send(JSON.stringify({ notification_type: 'payment_request', amount: 5000 }), { Authorization: 'Bearer hooktoken' });
    assert.equal(r.status, 200);
    assert.equal(mapCourierStatus('exceptional'), 'on_hold');
    // pending orders packed before "packing takes stock": stock is taken at start
    const old = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Old Packed', customer_phone: '01766666623', customer_address: 'Uttara, Dhaka 1230' }, [[p.id, 1]])));
    // (orders now take stock when created — make it an old one that holds none)
    app.ctx.db.prepare("UPDATE orders SET stock_held = 0 WHERE id = ?").run(old); app.ctx.db.prepare('DELETE FROM lot_allocations WHERE order_id = ?').run(old); app.ctx.db.prepare('UPDATE products SET stock = stock + 1 WHERE id = ?').run(p.id);
    app.ctx.db.prepare("UPDATE orders SET packed_at = datetime('now'), packed_method = 'bulk' WHERE id = ?").run(old);
    const s1 = app.repo.getProduct(p.id).stock;
    assert.equal(app.repo.takeStockForPacked(), 1);
    assert.equal(app.repo.getProduct(p.id).stock, s1 - 1);
    assert.equal(app.repo.getOrder(old).stock_held, 1);
    assert.equal(app.repo.takeStockForPacked(), 0, 'only once');
    app.repo.setStatus(old, 'cancelled');
    // cancelled at Steadfast → Pending return, with a count on the tab; receive all → Returned
    const id2 = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Courier Ret', customer_phone: '01766666622', customer_address: 'Uttara, Dhaka 1230' }, [[p.id, 2]])));
    app.repo.setConsignment(id2, { consignment_id: '77002', tracking_code: 'CS2', courier_status: 'pending' });
    applyCourierStatus(app.repo, id2, 'pending');
    assert.equal(app.repo.getOrder(id2).status, 'shipped');
    assert.equal(app.repo.getOrder(id2).ship_unscanned, 1, 'went out without the packing scan');
    applyCourierStatus(app.repo, id2, 'cancelled');
    assert.equal(app.repo.getOrder(id2).status, 'pending_return');
    assert.match(await admin.text('/orders'), new RegExp(`Pending return <span class="tab-count rt"[^>]*>${app.repo.pendingReturnCount()}</span>`));
    const it = app.repo.getOrder(id2).items[0];
    assert.equal(app.repo.receiveReturn(id2, { [it.id]: 1 }), 'partial_delivered', 'part back → Partial');
    assert.equal(app.repo.receiveReturn(id2, { [it.id]: 1 }), 'returned', 'all back → Returned');
  });

  test('out of stock can’t be packed; admin edits price / cost / stock inline', async () => {
    const p = app.repo.getProduct(app.repo.saveProduct({ name: 'Short Gel', sku: '7712', price: 500, cost: 300, stock: 1, active: 1 }));
    const id = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Short Pack', customer_phone: '01766666611', customer_address: 'Uttara, Dhaka 1230' }, [[p.id, 2]])));
    const inv = app.repo.getOrder(id).invoice_no;
    let r = await admin.postJson('/packing/quick', { code: inv });
    assert.equal(r.status, 422); assert.match((await r.json()).error, /can’t be packed — out of stock/);
    r = await admin.postJson(`/packing/${id}`, { scans: ['7712', '7712'] });
    assert.equal(r.status, 422);
    assert.equal((await (await admin.get(`/packing/lookup?code=${inv}`)).json()).error?.includes('out of stock') ?? true, true);
    assert.equal(app.repo.getOrder(id).packed_at, null);
    // inline: staff refused, admin saves
    await admin.post('/users', { name: 'Inv Staff', username: 'invstaff', password: 'invstaffpass1', role: 'staff' });
    const st = browser(app.base); await st.login('invstaff', 'invstaffpass1');
    assert.equal((await st.postJson(`/products/${p.id}/inline`, { field: 'price', value: 450 })).status, 403);
    let d = await (await admin.postJson(`/products/${p.id}/inline`, { field: 'price', value: 450 })).json();
    assert.equal(d.price, 450);
    d = await (await admin.postJson(`/products/${p.id}/inline`, { field: 'cost', value: 350 })).json();
    assert.equal(d.cost, 350); assert.equal(d.margin, 22);
    d = await (await admin.postJson(`/products/${p.id}/inline`, { field: 'stock', value: 5 })).json();
    assert.equal(d.stock, 5);
    assert.ok(app.ctx.db.prepare("SELECT 1 FROM stock_moves WHERE product_id = ? AND delta = 4 AND reason = 'Stock count corrected'").get(p.id), 'stock change goes through the ledger');
    assert.equal((await admin.postJson(`/products/${p.id}/inline`, { field: 'stock', value: -1 })).status, 422);
    assert.match(await admin.text('/products?q=Short+Gel'), /class="ie" data-ie="price"/);
    // now in stock → can be packed
    r = await admin.postJson('/packing/quick', { code: inv });
    assert.equal(r.status, 200);
    app.repo.forceCancel(id, { reason: 'test cleanup' });
  });

  test('orders search finds orders by product; Pending is one page', async () => {
    const p = app.repo.getProduct(app.repo.saveProduct({ name: 'Zebra Snail Mucin', sku: 'ZSM-77', price: 300, cost: 200, stock: 10, active: 1 }));
    const id = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Prod Search', customer_phone: '01766666661', customer_address: 'Uttara, Dhaka 1230' }, [[p.id, 1]])));
    for (const term of ['Zebra Snail', 'zsm-77', 'mucin']) assert.ok(app.repo.listOrders({ search: term, limit: 50 }).rows.some((r) => r.id === id), term);
    assert.match(await (await admin.get('/orders?q=Zebra+Snail')).text(), new RegExp(app.repo.getOrder(id).invoice_no));
    const pend = await (await admin.get('/orders?status=pending')).text();
    assert.match(pend, /All pending orders on one page/);
    assert.doesNotMatch(pend, /Next →/);
    app.repo.setStatus(id, 'cancelled');
  });

  test('Bangla digits in the mobile number become English digits', async () => {
    assert.equal(enDigits('০১৭১২৩৪৫৬৭৮'), '01712345678');
    assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111].map(ordinal), ['1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '101st', '111th']);
    assert.equal(normalizePhone('০১৭১২-৩৪৫৬৭৮'), '01712345678');
    assert.equal(normalizePhone('+৮৮০১৭১২৩৪৫৬৭৮'), '01712345678');
    const p = app.repo.getProduct(app.repo.saveProduct({ name: 'BN Spice', sku: '7705', price: 300, cost: 200, stock: 10, active: 1 }));
    const id = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Bangla Num', customer_phone: '০১৭৬৬৬৬৬৬৯৯', customer_address: 'Uttara, Dhaka 1230' }, [[p.id, 1]])));
    assert.equal(app.repo.getOrder(id).customer_phone, '01766666699');
    app.repo.setStatus(id, 'cancelled');
  });

  test('pre book orders wait in the Pre book tab, then come to the top of Pending', async () => {
    const day = (n) => new Date(Date.now() + 6 * 3600e3 + n * 86400e3).toISOString().slice(0, 10);
    const p = app.repo.getProduct(app.repo.saveProduct({ name: 'Pre Spice', sku: '7702', price: 300, cost: 200, stock: 20, active: 1 }));
    const mk = async (name, phone, date, kind) => idFrom(await admin.post('/orders', orderForm({ customer_name: name, customer_phone: phone, customer_address: 'Uttara, Dhaka 1230', prebook: '1', prebook_date: date, prebook_kind: kind }, [[p.id, 1]])));
    // form shows the option
    assert.match(await (await admin.get('/orders/new')).text(), /name="prebook" value="1"/);
    // past date / no date refused
    const bad = await admin.post('/orders', orderForm({ customer_name: 'X', customer_phone: '01766666690', customer_address: 'Uttara, Dhaka 1230', prebook: '1', prebook_date: day(-2), prebook_kind: 'dispatch' }, [[p.id, 1]]));
    assert.equal(bad.status, 400);
    const later = await mk('Dispatch Later', '01766666691', day(5), 'dispatch'); // waits
    const tomorrow = await mk('Dispatch Tomorrow', '01766666692', day(1), 'dispatch'); // due today
    const recv = await mk('Receive Soon', '01766666693', day(3), 'receive'); // due today (3 days before)
    const recvLater = await mk('Receive Later', '01766666694', day(4), 'receive'); // waits
    const pend = app.repo.listOrders({ status: 'pending', limit: 500 }).rows;
    const ids = pend.map((r) => r.id);
    assert.ok(!ids.includes(later) && !ids.includes(recvLater), 'not due yet: hidden from Pending');
    assert.deepEqual(ids.slice(0, 2).sort(), [tomorrow, recv].sort(), 'due ones are the first rows');
    const pre = app.repo.listOrders({ status: 'prebook', limit: 500 }).rows.map((r) => r.id);
    for (const id of [later, tomorrow, recv, recvLater]) assert.ok(pre.includes(id));
    assert.equal(app.repo.prebookCount(), 4);
    const html = await (await admin.get('/orders?status=pending')).text();
    assert.match(html, /row-prebook/);
    assert.match(html, /Ask customer: dispatch tomorrow, sure\?/);
    assert.match(html, /Ask customer: you want to receive on/);
    assert.doesNotMatch(html, />Confirmed<\/a>/, 'Confirmed tab removed');
    assert.doesNotMatch(html, />To pack</);
    assert.match(await (await admin.get('/orders?status=prebook')).text(), /comes to Pending on/);
    // 50 / 100 / 200 per page
    const pp = await (await admin.get('/orders?status=all&per=100')).text();
    assert.match(pp, /<a href="\/orders\?per=100" class="on">100<\/a>|class="on">100<\/a>/);
    assert.match(pp, /name="per" value="100"/, 'kept when filtering');
    assert.equal(app.repo.listOrders({ limit: 200 }).rows.length <= 200, true);
    // customer confirmed → normal pending row, out of Pre book
    await admin.post(`/orders/${tomorrow}/prebook-confirm`);
    assert.ok(app.repo.getOrder(tomorrow).prebook_confirmed_at);
    assert.equal(app.repo.getOrder(tomorrow).status, 'pending');
    assert.ok(!app.repo.listOrders({ status: 'prebook', limit: 500 }).rows.some((r) => r.id === tomorrow));
    assert.ok(!app.repo.listOrders({ status: 'pending', limit: 500 }).rows.find((r) => r.id === tomorrow).prebook_ready);
    // editing keeps the pre book; unticking removes it
    const o = app.repo.getOrder(later);
    await admin.post(`/orders/${later}/edit`, orderForm({ customer_name: o.customer_name, customer_phone: o.customer_phone, customer_address: o.customer_address, prebook: '1', prebook_date: day(5), prebook_kind: 'dispatch' }, [[p.id, 1]]));
    assert.equal(app.repo.getOrder(later).prebook_date, day(5));
    await admin.post(`/orders/${later}/edit`, orderForm({ customer_name: o.customer_name, customer_phone: o.customer_phone, customer_address: o.customer_address }, [[p.id, 1]]));
    assert.equal(app.repo.getOrder(later).prebook_date, null);
    for (const id of [later, tomorrow, recv, recvLater]) app.repo.setStatus(id, 'cancelled');
  });

  test('a pending order can be sent to the courier without stock', async () => {
    const p = app.repo.getProduct(app.repo.saveProduct({ name: 'Out Spice', sku: '7701', price: 300, cost: 200, stock: 0, active: 1 }));
    const id = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Nila', customer_phone: '01766666601', customer_address: 'Uttara, Dhaka 1230' }, [[p.id, 2]])));
    assert.equal(app.repo.getOrder(id).status, 'pending');
    const html = await (await admin.get(`/orders/${id}`)).text();
    assert.match(html, /<button class="btn" >Send to Steadfast/, 'send button is enabled');
    const n = sent.length;
    await admin.post(`/orders/${id}/send`);
    assert.equal(sent.length, n + 1, 'parcel created');
    assert.equal(app.repo.getOrder(id).status, 'pending', 'stays pending after upload');
    assert.ok(app.repo.getOrder(id).consignment_id);
    assert.equal(app.repo.getProduct(p.id).stock, 0, 'pending holds no stock');
    applyCourierStatus(app.repo, id, 'in_review');
    assert.equal(app.repo.getOrder(id).status, 'pending', 'in review keeps it pending');
    applyCourierStatus(app.repo, id, 'delivered');
    assert.equal(app.repo.getOrder(id).status, 'delivered');
    assert.equal(app.repo.getProduct(p.id).stock, -2, 'stock taken on delivery');
  });

  test('stock rule: an order can only be confirmed when every product is in stock', async () => {
    const p = app.repo.getProduct(app.repo.saveProduct({ name: 'Rare Saffron', sku: 'RS1', price: 900, cost: 600, stock: 2, active: 1 }));
    // the reported case: stock 2, order 3
    const r = await admin.post('/orders', orderForm({ customer_name: 'Mitu', customer_phone: '01744444444', customer_address: 'Mohammadpur, Dhaka' }, [[p.id, 3]]));
    assert.equal(r.status, 303, 'order can still be taken as pending');
    const id = idFrom(r);
    assert.equal(app.repo.getOrder(id).status, 'pending');
    assert.equal(app.repo.getProduct(p.id).stock, 2, 'short → it waits and holds no stock yet');
    assert.deepEqual(app.repo.stockShortages(id), [{ name: 'Rare Saffron', have: 2, need: 3 }]);

    // 1. single status change is refused, nothing moves
    await admin.post(`/orders/${id}/status`, { status: 'confirmed' });
    assert.equal(admin.flash().type, 'error');
    assert.match(admin.flash().text, /not enough stock for Rare Saffron \(have 2, need 3\)/);
    assert.equal(app.repo.getOrder(id).status, 'pending');
    assert.equal(app.repo.getProduct(p.id).stock, 2);
    // every later status is refused too (shipped, delivered…)
    for (const st of ['shipped', 'in_transit', 'on_hold', 'delivered', 'partial_delivered']) {
      await admin.post(`/orders/${id}/status`, { status: st });
      assert.equal(app.repo.getOrder(id).status, 'pending', st);
    }
    // 2. bulk confirm skips it
    const bulk = new URLSearchParams({ action: 'confirm' }); bulk.append('order_id', id);
    await admin.post('/orders/bulk', bulk);
    assert.equal(admin.flash().type, 'error');
    assert.equal(app.repo.getOrder(id).status, 'pending');
    // 4. the order page explains and disables Confirm
    const html = await (await admin.get(`/orders/${id}`)).text();
    assert.match(html, /Can’t confirm yet/);
    assert.match(html, /need <b>3<\/b>, only <b>2<\/b>/);
    assert.match(html, /<button class="btn" disabled title="Not enough stock[^"]*">✓ Mark confirmed/);
    // 5. it shows in the list, the "Need stock" tab, products and dashboard
    assert.match(await (await admin.get('/orders?cod=short')).text(), new RegExp(app.repo.getOrder(id).invoice_no));
    assert.match(await (await admin.get('/orders')).text(), /⚠ stock/);
    assert.match(await (await admin.get('/products')).text(), /3 ⚠/);
    assert.match(await (await admin.get('/')).text(), /can’t be confirmed — not enough stock/);
    // 6. stock can't go negative
    assert.throws(() => app.repo.adjustStock(p.id, -5), /only 2 in stock/);
    assert.equal(app.repo.getProduct(p.id).stock, 2);

    // two pending orders competing for the same stock: only the first confirmed wins
    app.repo.adjustStock(p.id, 2); // now 4
    await admin.post(`/orders/${id}/status`, { status: 'confirmed' });
    assert.equal(app.repo.getOrder(id).status, 'confirmed');
    assert.equal(app.repo.getProduct(p.id).stock, 1);
    const other = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Rafi', customer_phone: '01755555555', customer_address: 'Badda, Dhaka 1212' }, [[p.id, 2]])));
    assert.equal(app.repo.getOrder(other).stock_held, 0, 'only 1 left: the new order waits for stock');
    await admin.post(`/orders/${other}/status`, { status: 'confirmed' });
    assert.equal(app.repo.getOrder(other).status, 'pending', 'second order blocked: only 1 left');
    assert.match(admin.flash().text, /have 1, need 2/);

    // back to pending keeps the stock (pending orders hold stock); cancelling gives it back
    await admin.post(`/orders/${id}/status`, { status: 'pending' });
    assert.equal(app.repo.getProduct(p.id).stock, 1);
    await admin.post(`/orders/${id}/status`, { status: 'cancelled' });
    assert.equal(app.repo.getProduct(p.id).stock, 4);
    await admin.post(`/orders/${other}/status`, { status: 'confirmed' });
    assert.equal(app.repo.getProduct(p.id).stock, 2);
    await admin.post(`/orders/${other}/status`, { status: 'cancelled' });
    assert.equal(app.repo.getProduct(p.id).stock, 4);
    // reopening a cancelled order straight to confirmed is checked as well
    app.repo.adjustStock(p.id, -3); // 1 left
    await admin.post(`/orders/${other}/status`, { status: 'confirmed' });
    assert.equal(app.repo.getOrder(other).status, 'cancelled');
    assert.equal(app.repo.getProduct(p.id).stock, 1);
  });

  test('customers: lookup, history, blocking', async () => {
    const look = await (await admin.get('/customers/lookup?phone=01712345678')).json();
    assert.equal(look.found, true);
    assert.equal(look.stats.delivered, 1);
    assert.equal((await (await admin.get('/customers/lookup?phone=123')).json()).valid, false);
    const c = app.repo.getCustomerByPhone('01812345678');
    await admin.post(`/customers/${c.id}`, { name: c.name, address: c.address, note: 'Refused twice', blocked: '1' });
    app.ctx.db.prepare("UPDATE orders SET status = 'cancelled' WHERE customer_phone = '01812345678' AND status IN ('pending','confirmed')").run(); // one pending order per number
    const f = orderForm({ customer_name: 'Karim', customer_phone: '01812345678', customer_address: 'Agrabad, Chattogram' }, [[gb.id, 1]]);
    const r = await admin.post('/orders', f);
    assert.equal(r.status, 400);
    assert.match(await r.text(), /blocked/);
    f.set('allow_blocked', '1');
    assert.equal((await admin.post('/orders', f)).status, 303);
    assert.match(await (await admin.get('/customers?filter=blocked')).text(), /Karim/);
    assert.equal((await admin.get(`/customers/${c.id}`)).status, 200);
  });

  test('bulk actions: confirm, print, send, cancel', async () => {
    const ids = [];
    for (const [n, p] of [['Sumi', '01911111111'], ['Rina', '01922222222']]) {
      ids.push(idFrom(await admin.post('/orders', orderForm({ customer_name: n, customer_phone: p, customer_address: 'Uttara Sector 7, Dhaka' }, [[gb.id, 1]]))));
    }
    const form = (action) => { const f = new URLSearchParams({ action }); ids.forEach((i) => f.append('order_id', i)); return f; };
    await admin.post('/orders/bulk', form('confirm'));
    assert.ok(ids.every((i) => app.repo.getOrder(i).status === 'confirmed'));
    const pr = await admin.post('/orders/bulk', form('print_labels'));
    assert.equal(pr.headers.get('location'), `/orders/print?ids=${ids.join(',')}&type=label`);
    const n = sent.length;
    await admin.post('/orders/bulk', form('send'));
    assert.equal(sent.length, n + 2);
    await admin.post('/orders/bulk', form('cancel'));
    assert.equal(admin.flash().type, 'error', 'shipped orders are not cancelled');
    assert.equal(app.repo.getOrder(ids[0]).status, 'shipped');
  });

  test('roles: staff can sell but not see settings or reports', async () => {
    assert.equal((await admin.post('/users', { name: 'Sadia', username: 'sadia', password: 'staffpass1', role: 'staff' })).status, 303);
    assert.equal((await admin.post('/users', { name: 'X', username: 'sadia', password: 'staffpass1', role: 'staff' })).status, 400);
    const staff = browser(app.base);
    await staff.login('sadia', 'staffpass1');
    for (const p of ['/settings', '/reports', '/users', '/products', '/orders/export.csv']) assert.equal((await staff.get(p)).status, 403, p);
    assert.equal((await staff.post('/courier/settings', { poll_minutes: '5' })).status, 403);
    assert.equal((await staff.get('/orders')).status, 200);
    assert.ok(!(await (await staff.get('/')).text()).includes('href="/settings"'));
    const r = await staff.post('/orders', orderForm({ customer_name: 'Walk-in', customer_phone: '01555555555', customer_address: 'Dhanmondi 27, Dhaka' }, [[gb.id, 1]]));
    assert.equal(app.repo.getOrder(idFrom(r)).created_by, 'Sadia');
    const u = app.repo.getUserByUsername('sadia');
    await admin.post(`/users/${u.id}`, { name: 'Sadia', role: 'staff' }); // unticked "active" → disabled
    assert.equal((await staff.get('/')).headers.get('location'), '/login');
    const me = app.repo.getUserByUsername('admin');
    assert.equal((await admin.post(`/users/${me.id}`, { name: 'Admin', role: 'staff', active: '1' })).status, 400, 'last admin protected');
  });

  test('website API: keys, products, create & fetch orders', async () => {
    const r = await admin.post('/settings/api-keys', { name: 'Website' });
    const key = (await r.text()).match(/value="(ghk_[^"]+)"/)[1];
    const api = (path, opts = {}) => fetch(app.base + path, { ...opts, headers: { 'X-API-Key': key, 'Content-Type': 'application/json' } });
    assert.equal((await fetch(`${app.base}/api/v1/products`, { headers: { 'X-API-Key': 'nope' } })).status, 401);
    assert.ok((await (await api('/api/v1/products')).json()).products.some((p) => p.sku === 'GB1'));
    const bad = await api('/api/v1/orders', { method: 'POST', body: JSON.stringify({ customer_name: 'Web', customer_phone: '01611111111', customer_address: 'Gulshan 2, Dhaka', items: [{ sku: 'NOPE', qty: 1 }] }) });
    assert.equal(bad.status, 422);
    const ok = await api('/api/v1/orders', { method: 'POST', body: JSON.stringify({ customer_name: 'Web Buyer', customer_phone: '01611111111', customer_address: 'Gulshan 2, Dhaka', delivery_zone: 'outside', items: [{ sku: 'hp1', qty: 1 }] }) });
    assert.equal(ok.status, 201);
    const { order } = await ok.json();
    assert.equal(order.total, 200 + 120);
    assert.equal(order.status, 'pending');
    assert.equal((await (await api(`/api/v1/orders/${order.invoice_no}`)).json()).order.invoice_no, order.invoice_no);
    const o = app.repo.getOrderByInvoice(order.invoice_no);
    assert.equal(o.created_by, 'API: Website');
    assert.equal(o.source, 'Website');
  });

  test('public tracking page needs invoice + matching phone', async () => {
    const o = app.repo.getOrderByInvoice('GH00001');
    const anon = browser(app.base);
    const good = await anon.get(`/track?invoice=${o.invoice_no}&phone=${o.customer_phone}`);
    assert.equal(good.status, 200);
    const html = await good.text();
    assert.match(html, /Delivered/);
    assert.ok(!html.includes('VIP'), 'internal notes are not exposed');
    assert.equal((await anon.get(`/track?invoice=${o.invoice_no}&phone=01999999999`)).status, 404);
    assert.equal((await anon.get('/track')).status, 200);
  });

  test('settings: shop details, invoice prefix, delivery charges, backup', async () => {
    const r = await admin.post('/settings', { shop_name: 'Garnish Hunt BD', shop_phone: '01800000000', shop_email: '', shop_address: 'Banani', shop_logo_url: '', invoice_footer: 'ধন্যবাদ!',
      invoice_prefix: 'gx', delivery_inside: '70', delivery_outside: '130', low_stock: '3', order_sources: 'Facebook, Daraz' });
    assert.equal(r.status, 303);
    assert.equal((await admin.post('/settings', { shop_name: 'X', invoice_prefix: 'bad prefix!', delivery_inside: '1', delivery_outside: '1', low_stock: '1' })).status, 400);
    const id = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Nadia', customer_phone: '01733333333', customer_address: 'Bashundhara R/A, Dhaka', delivery_zone: 'inside' }, [[gb.id, 1]])));
    const o = app.repo.getOrder(id);
    assert.match(o.invoice_no, /^GX\d{5}$/);
    assert.equal(o.delivery_charge, 70);
    const inv = await (await admin.get(`/orders/print?ids=${id}`)).text();
    assert.match(inv, /Garnish Hunt BD/);
    assert.match(inv, /ধন্যবাদ!/);
    assert.match(await (await admin.get('/orders/new')).text(), /Daraz/);
    const bk = await admin.get('/settings/backup');
    assert.equal(bk.status, 200);
    assert.equal(Buffer.from(await bk.arrayBuffer()).subarray(0, 15).toString(), 'SQLite format 3');
  });

  test('courier page: keys override .env, test, sync, token rotation', async () => {
    const html = await (await admin.get('/courier')).text();
    assert.match(html, /Steadfast API connected/);
    assert.ok(!html.includes('value="k"'), 'keys not echoed');
    await admin.post('/courier/test');
    assert.match(admin.flash().text, /Connected/);
    assert.equal((await admin.post('/courier/settings', { poll_minutes: 'abc' })).status, 400);
    await admin.post('/courier/settings', { api_key: 'wrong', secret_key: '', poll_minutes: '15' });
    await admin.post('/courier/test');
    assert.equal(admin.flash().type, 'error');
    await admin.post('/courier/clear');
    assert.equal(app.courier.configured, true);
    nextStatus = 'hold';
    await admin.post('/courier/sync');
    assert.ok(app.repo.ordersWithCourier().every((o) => o.status === 'on_hold'));
    await admin.post('/courier/settings', { regenerate_token: '1' });
    const tok = app.repo.getSettings().sf_webhook_token;
    const hook = (t) => fetch(`${app.base}/webhooks/steadfast`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: '{"invoice":"GH00001","status":"delivered"}' });
    assert.equal((await hook('hooktoken')).status, 401);
    assert.equal((await hook(tok)).status, 200);
    assert.match(await (await admin.get('/')).text(), /on hold at the courier/);
  });

  test('duplicates: cancelled orders and courier-cancelled parcels are not counted', async () => {
    const p = app.repo.getProduct(app.repo.saveProduct({ name: 'Dup Spice', sku: '7704', price: 300, cost: 200, stock: 10, active: 1 }));
    // straight in the repo (e.g. website / API orders): the New order page allows only one pending order per number
    const mk = async () => app.repo.createOrder({ customer_name: 'Dup Check', customer_phone: '01766666671', customer_address: 'Uttara, Dhaka 1230', items: [{ product_id: p.id, qty: 1 }] }, { name: 'Admin' });
    const a = await mk(); const b = await mk();
    const dup = (id) => app.repo.listOrders({ q: '01766666671', search: '01766666671', limit: 50 }).rows.find((r) => r.id === id)?.dup_count;
    assert.equal(dup(a), 2);
    app.repo.setStatus(b, 'cancelled');
    assert.equal(dup(a), 0, 'cancelled order not counted');
    assert.equal(app.repo.getOrder(a).duplicates.length, 0);
    const c = await mk();
    assert.equal(dup(a), 2);
    app.repo.setCourierStatus(c, 'cancelled_approval_pending');
    assert.equal(dup(a), 0, 'courier-cancelled parcel not counted');
    assert.ok(!app.repo.listOrders({ cod: 'duplicate', limit: 500 }).rows.some((r) => r.id === a));
    for (const id of [a, c]) app.repo.setStatus(id, 'cancelled');
  });

  test('packed tab: a pending order scanned at packing goes to Packed, then Shipped (by staff or courier)', async () => {
    const p = app.repo.getProduct(app.repo.saveProduct({ name: 'Pack Spice', sku: '7703', price: 300, cost: 200, stock: 10, active: 1 }));
    const mk = async (ph) => idFrom(await admin.post('/orders', orderForm({ customer_name: 'Pack Flow', customer_phone: ph, customer_address: 'Uttara, Dhaka 1230' }, [[p.id, 2]])));
    const a = await mk('01766666681');
    const b = await mk('01766666682');
    const packIt = (id) => fetch(`${app.base}/packing/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: Object.entries(admin.jar).map(([k, v]) => `${k}=${v}`).join('; ') }, body: JSON.stringify({ scans: ['7703', '7703'] }) });
    assert.equal((await packIt(a)).status, 200);
    assert.equal((await packIt(b)).status, 200);
    assert.equal(app.repo.getProduct(p.id).stock, 6, 'stock taken when the orders were created (2 + 2), not again at packing');
    assert.equal(app.repo.getOrder(a).stock_held, 1);
    const ids = (st) => app.repo.listOrders({ status: st, limit: 500 }).rows.map((r) => r.id);
    assert.equal(app.repo.getOrder(a).status, 'pending');
    assert.ok(ids('packed').includes(a) && ids('packed').includes(b), 'in Packed');
    assert.ok(!ids('pending').includes(a), 'not in Pending any more');
    const html = await (await admin.get('/orders?status=packed')).text();
    assert.match(html, />Packed<\/a>/);
    assert.match(html, />Shipped<\/a>/);
    assert.match(html, /COD due<\/a>\s*<a [^>]*>Pre book/, 'Pre book is the last tab');
    assert.match(html, /<option value="ship" selected>/);
    // staff marks a shipped
    const f = new URLSearchParams({ action: 'ship' }); f.append('order_id', a);
    await admin.post('/orders/bulk', f);
    assert.equal(app.repo.getOrder(a).status, 'shipped');
    assert.equal(app.repo.getProduct(p.id).stock, 6, 'already taken at packing — not taken twice');
    assert.ok(ids('with_courier').includes(a), 'in Shipped');
    // b: the courier moves it
    app.repo.setConsignment(b, { consignment_id: 'PK-1', tracking_code: 'T1', courier_status: 'in_review' });
    applyCourierStatus(app.repo, b, 'in_review');
    assert.equal(app.repo.getOrder(b).status, 'pending', 'in review: stays Packed');
    applyCourierStatus(app.repo, b, 'pending');
    assert.equal(app.repo.getOrder(b).status, 'shipped', 'pending at Steadfast → Shipped');
    assert.equal(app.repo.getOrder(b).ship_unscanned, null, 'it was packed');
    assert.ok(ids('with_courier').includes(b));
    // an order not scanned at packing can be shipped by hand → ⚠ not scanned
    const c = await mk('01766666683');
    const g = new URLSearchParams({ action: 'ship' }); g.append('order_id', c);
    await admin.post('/orders/bulk', g);
    assert.equal(app.repo.getOrder(c).status, 'shipped');
    assert.equal(app.repo.getOrder(c).ship_unscanned, 1);
    assert.match(await (await admin.get('/orders?status=with_courier')).text(), /⚠ not scanned/);
    // reverse: shipped → pending (stock back), packed → pending
    const s0 = app.repo.getProduct(p.id).stock;
    const h = new URLSearchParams({ action: 'to_pending' }); h.append('order_id', c); h.append('order_id', a);
    await admin.post('/orders/bulk', h);
    assert.equal(app.repo.getOrder(c).status, 'pending'); assert.equal(app.repo.getOrder(a).status, 'pending');
    assert.equal(app.repo.getOrder(c).ship_unscanned, null);
    assert.equal(app.repo.getProduct(p.id).stock, s0, 'back to pending: both keep their stock');
    const sd = app.repo.getProduct(p.id).stock;
    const d = await mk('01766666684');
    assert.equal(app.repo.getProduct(p.id).stock, sd - 2, 'the new order takes stock');
    assert.equal((await packIt(d)).status, 200);
    assert.equal(app.repo.getProduct(p.id).stock, sd - 2, 'packing doesn’t take it again');
    const u = new URLSearchParams({ action: 'unpack' }); u.append('order_id', d);
    await admin.post('/orders/bulk', u);
    assert.equal(app.repo.getOrder(d).packed_at, null);
    assert.equal(app.repo.getProduct(p.id).stock, sd - 2, 'unpack: the pending order keeps its stock');
    assert.equal(app.repo.getOrder(d).stock_held, 1);
    assert.ok(app.repo.listOrders({ status: 'pending', limit: 500 }).rows.some((r) => r.id === d), 'back in Pending');
    // pending orders can be edited even after upload; the row menu has the moves; no WhatsApp button
    app.repo.setConsignment(d, { consignment_id: 'ED-1', tracking_code: 'T', courier_status: 'in_review' });
    const list = await (await admin.get('/orders?status=pending')).text();
    assert.match(list, new RegExp(`href="/orders/${d}/edit"`));
    assert.match(list, /Mark shipped <small>\(not scanned\)<\/small>/);
    assert.doesNotMatch(list, /class="wa"/);
    assert.match(list, /<form class="filters" method="get" data-auto>/);
    const od = app.repo.getOrder(d);
    await admin.post(`/orders/${d}/edit`, new URLSearchParams([['customer_name', 'Edited Name'], ['customer_phone', od.customer_phone], ['customer_address', od.customer_address], ['delivery_charge', String(od.delivery_charge)], ['product_id', String(p.id)], ['qty', '2']]));
    assert.equal(app.repo.getOrder(d).customer_name, 'Edited Name');
    assert.match(admin.flash().text, /already uploaded to Steadfast/);
    // uploaded + packed pending order: edit page opens; same products keep it packed, other products → scan again
    await fetch(`${app.base}/packing/${d}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: Object.entries(admin.jar).map(([k, v]) => `${k}=${v}`).join('; ') }, body: JSON.stringify({ scans: ['7703', '7703'] }) });
    assert.ok(app.repo.getOrder(d).packed_at, 'packed');
    assert.match(await (await admin.get(`/orders/${d}/edit`)).text(), /Edited Name/);
    const editTo = (qty, name) => admin.post(`/orders/${d}/edit`, new URLSearchParams([['customer_name', name], ['customer_phone', od.customer_phone], ['customer_address', od.customer_address], ['delivery_charge', String(od.delivery_charge)], ['product_id', String(p.id)], ['qty', String(qty)]]));
    const se = app.repo.getProduct(p.id).stock;
    await editTo(2, 'Edited Again');
    assert.ok(app.repo.getOrder(d).packed_at, 'same products: still packed');
    assert.equal(app.repo.getProduct(p.id).stock, se, 'still holding the same stock');
    assert.equal(app.repo.getOrder(d).stock_held, 1);
    await editTo(3, 'Edited Again');
    assert.equal(app.repo.getProduct(p.id).stock, se - 1, 'products changed → unpacked; the pending order now holds 3');
    assert.equal(app.repo.getOrder(d).stock_held, 1);
    assert.equal(app.repo.getOrder(d).packed_at, null, 'products changed: back to Pending to scan again');
    assert.equal(app.repo.getOrder(d).items[0].qty, 3);
    // shipped: no edit
    app.repo.moveOrder(d, 'ship');
    const r = await admin.get(`/orders/${d}/edit`);
    assert.equal(r.status, 303);
    app.repo.forceCancel(d, { reason: 'test cleanup' });
    for (const id of [a, b, c]) app.repo.forceCancel(id, { reason: 'test cleanup' });
  });

  test('packing station: scan invoice, verify SKUs, wrong items block the pack', async () => {
    app.repo.adjustStock(gb.id, 10);
    app.repo.adjustStock(hp.id, 10);
    const id = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Packer Test', customer_phone: '01766666666', customer_address: 'Lalmatia Block D, Dhaka' }, [[gb.id, 2], [hp.id, 1]])));
    const inv = app.repo.getOrder(id).invoice_no;
    const look = (code) => admin.get(`/packing/lookup?code=${encodeURIComponent(code)}`);
    const pack = (scans) => fetch(`${app.base}/packing/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: Object.entries(admin.jar).map(([k, v]) => `${k}=${v}`).join('; ') }, body: JSON.stringify({ scans }) });

    // pending orders can be packed too
    let r = await look(inv);
    assert.equal(r.status, 200);
    assert.equal((await look('NOPE123')).status, 404);

    await admin.post(`/orders/${id}/status`, { status: 'confirmed' });
    r = await look(inv.toLowerCase());
    assert.equal(r.status, 200, 'invoice scan is case-insensitive');
    const { order } = await r.json();
    assert.deepEqual(order.lines.map((l) => [l.sku, l.qty]).sort(), [['GB1', 2], ['HP1', 1]]);

    // the server re-checks: wrong product, missing item, extra item are all refused
    r = await pack(['GB1', 'GB1', 'RS1']);
    assert.equal(r.status, 422);
    assert.match((await r.json()).error, /Herb Pack: scanned 0 of 1.*RS1 ×1 is not in this order/);
    r = await pack(['GB1', 'HP1']);
    assert.match((await r.json()).error, /Garnish Box: scanned 1 of 2/);
    r = await pack(['GB1', 'GB1', 'HP1', 'HP1']);
    assert.match((await r.json()).error, /Herb Pack: scanned 2 of 1/);
    assert.equal(app.repo.getOrder(id).packed_at, null, 'nothing recorded on a failed pack');

    // exact match (any order, any case) packs it
    r = await pack(['hp1', 'GB1', ' gb1 ']);
    assert.equal(r.status, 200);
    let o = app.repo.getOrder(id);
    assert.ok(o.packed_at);
    assert.equal(o.packed_by, 'Admin');
    assert.ok(o.events.some((e) => /Packed — 3 items scanned and verified/.test(e.message)));
    assert.match(await (await admin.get(`/orders/${id}`)).text(), /📦 Packed by Admin/);
    assert.match(await (await admin.get('/orders?status=all')).text(), /📦 packed/);
    assert.ok(!(await (await admin.get('/orders?cod=to_pack')).text()).includes(inv), 'leaves the To-pack list');

    // re-scan is allowed and flagged as re-pack; looking it up by tracking code also works after sending
    r = await look(inv);
    assert.ok((await r.json()).order.packed_at);

    // going back to pending clears the pack
    await admin.post(`/orders/${id}/status`, { status: 'pending' });
    assert.equal(app.repo.getOrder(id).packed_at, null);

    // products without a SKU can't be scan-packed
    const noSku = app.repo.saveProduct({ name: 'Loose Basil', price: 50, stock: 10, active: 1 });
    const id2 = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Packer Two', customer_phone: '01777777777', customer_address: 'Mohakhali DOHS, Dhaka' }, [[noSku, 1]])));
    await admin.post(`/orders/${id2}/status`, { status: 'confirmed' });
    r = await look(app.repo.getOrder(id2).invoice_no);
    assert.equal(r.status, 409);
    assert.match((await r.json()).error, /Loose Basil has no SKU/);
    await admin.post(`/orders/${id2}/status`, { status: 'cancelled' });

    // optional rule: must be packed before sending to Steadfast
    await admin.post(`/orders/${id}/status`, { status: 'confirmed' });
    const st = app.settings();
    await admin.post('/settings', { shop_name: st.shop.name, shop_phone: st.shop.phone, shop_email: '', shop_address: st.shop.address, shop_logo_url: '', invoice_footer: st.shop.footer,
      invoice_prefix: st.invoicePrefix, delivery_inside: String(st.deliveryInside), delivery_outside: String(st.deliveryOutside), low_stock: String(st.lowStock), order_sources: st.sources.join(','), require_packing: '1' });
    assert.equal(app.settings().requirePacking, true);
    const n = sent.length;
    await admin.post(`/orders/${id}/send`);
    assert.equal(sent.length, n, 'unpacked order not sent');
    assert.match(admin.flash().text, /isn't packed yet/);
    await pack(['GB1', 'GB1', 'HP1']);
    await admin.post(`/orders/${id}/send`);
    assert.equal(sent.length, n + 1, 'packed order is sent');
    // after sending it is still packable by tracking code (status shipped)
    o = app.repo.getOrder(id);
    assert.equal((await look(o.tracking_code)).status, 200);
    await admin.post('/settings', { shop_name: st.shop.name, shop_phone: st.shop.phone, shop_email: '', shop_address: st.shop.address, shop_logo_url: '', invoice_footer: st.shop.footer,
      invoice_prefix: st.invoicePrefix, delivery_inside: String(st.deliveryInside), delivery_outside: String(st.deliveryOutside), low_stock: String(st.lowStock), order_sources: st.sources.join(',') });
    assert.equal(app.settings().requirePacking, false);

    // barcodes: invoice, label and SKU sticker sheet
    assert.match(await (await admin.get(`/orders/print?ids=${id}`)).text(), new RegExp(`<svg class="barcode[^"]*"[^>]*aria-label="Barcode ${o.invoice_no}"`));
    assert.match(await (await admin.get(`/orders/print?ids=${id}&type=label`)).text(), new RegExp(`aria-label="Barcode ${o.invoice_no}"`));
    const sheet = await (await admin.get(`/products/barcodes?ids=${gb.id},${noSku}&copies=3`)).text();
    assert.equal((sheet.match(/aria-label="Barcode GB1"/g) || []).length, 3);
    assert.match(sheet, /Skipped \(no SKU\): Loose Basil/);
    assert.equal((await admin.get('/packing')).status, 200);
  });

  test('orders list: EcomDrive-style columns, tags, status tags, print tracking', async () => {
    const html = await (await admin.get('/orders?status=all')).text();
    for (const col of ['Date', 'Invoice', 'Customer', 'Note', 'Products', 'Tags', 'Status tags', 'Print', 'COD', 'Upload', 'User', 'Source']) assert.match(html, new RegExp(`<th[^>]*>(<a [^>]*>)?${col}(<i class="sort-ic">.</i></a>)?</th>`), col);
    for (const k of ['date', 'inv', 'print', 'up']) assert.match(html, new RegExp(`sort=${k}_desc`), k);
    assert.doesNotMatch(html, />With courier</, 'With courier tab removed');
    assert.match(html, /\d+ not uploaded<\/a>/);
    const shipped = app.repo.ordersWithCourier()[0] || app.repo.listOrders({ status: 'delivered' }).rows[0];
    assert.ok(html.includes(`✓ ${shipped.consignment_id}`), 'parcel id shown');
    assert.match(html, /Public Tracking<\/a>/);
    assert.match(html, new RegExp(`href="https://steadfast.com.bd/user/consignment/${shipped.consignment_id}"[^>]*>Panel Link`));
    assert.match(html, /Repeat Customer/);
    assert.match(html, /class="rate (good|mid|bad|new)"/);
    assert.match(html, /<td class="c-user">Admin<\/td>/);
    assert.match(html, /details class="rowmenu"/);

    const id = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Tag Test', customer_phone: '01788888888', customer_address: 'Shyamoli, Dhaka 1207', internal_note: 'Gift wrap please' }, [[gb.id, 1]])));
    await admin.post(`/orders/${id}/tags`, { tag: 'VIP' });
    await admin.post(`/orders/${id}/tags`, { tag: 'vip' }); // duplicate ignored (case-insensitive)
    await admin.post(`/orders/${id}/tags`, { tag: 'Eid offer' });
    assert.equal(app.repo.getOrder(id).tags, 'VIP,Eid offer');
    await admin.post(`/orders/${id}/tags`, { tag: 'VIP', action: 'remove' });
    assert.equal(app.repo.getOrder(id).tags, 'Eid offer');
    // status tags must come from the Settings list
    await admin.post(`/orders/${id}/tags`, { kind: 'status_tags', tag: 'Made up' });
    assert.equal(admin.flash().type, 'error');
    await admin.post(`/orders/${id}/tags`, { kind: 'status_tags', tag: 'Employee Discount Order' });
    assert.equal(app.repo.getOrder(id).status_tags, 'Employee Discount Order');
    // filter by tag
    const filtered = await (await admin.get('/orders?tag=Employee%20Discount%20Order')).text();
    assert.ok(filtered.includes(app.repo.getOrder(id).invoice_no));
    assert.ok(!filtered.includes('GH00001<'), 'other orders filtered out');
    assert.match(filtered, /Gift wrap please/);
    // printing marks the Print column
    assert.equal(app.repo.getOrder(id).printed_at, null);
    await admin.get(`/orders/print?ids=${id}&type=label`);
    assert.ok(app.repo.getOrder(id).printed_at);
    assert.ok(app.repo.getOrder(id).events.some((e) => e.message === 'Shipping label printed'));
    // print status, filters and sorting
    const pr = app.repo.listOrders({ up: 'printed', limit: 500 }).rows;
    assert.ok(pr.find((r) => r.id === id)?.printed_label && !pr.find((r) => r.id === id).printed_invoice);
    assert.ok(!app.repo.listOrders({ up: 'not_printed', limit: 500 }).rows.some((r) => r.id === id));
    assert.ok(app.repo.listOrders({ up: 'not_uploaded', limit: 500 }).rows.some((r) => r.id === id));
    assert.ok(!app.repo.listOrders({ up: 'uploaded', limit: 500 }).rows.some((r) => r.id === id));
    assert.equal(app.repo.listOrders({ up: 'not_uploaded', limit: 500 }).total, app.repo.notUploadedCount());
    const asc = app.repo.listOrders({ sort: 'inv_asc', limit: 500 }).rows.map((r) => r.invoice_no);
    assert.deepEqual(asc, [...asc].sort());
    assert.deepEqual(app.repo.listOrders({ sort: 'inv_desc', limit: 500 }).rows.map((r) => r.invoice_no), [...asc].reverse());
    assert.ok(app.repo.listOrders({ sort: 'up_desc', limit: 500 }).rows[0].consignment_id, 'uploaded first');
    const ph = await (await admin.get(`/orders?up=printed&sort=print_desc`)).text();
    assert.match(ph, /🏷 Label/);
    assert.match(ph, /<option value="printed" selected>/);
    // product image must be https
    assert.equal((await admin.post('/products', { id: gb.id, name: gb.name, sku: 'GB1', price: 650, cost: 400, stock: app.repo.getProduct(gb.id).stock, active: '1', image_url: 'javascript:alert(1)' })).status, 400);
    await admin.post('/products', { id: gb.id, name: 'Garnish Box', sku: 'GB1', price: 650, cost: 400, stock: app.repo.getProduct(gb.id).stock, active: '1', image_url: 'https://cdn.example.com/gb.jpg' });
    assert.match(await (await admin.get('/orders')).text(), /<img src="https:\/\/cdn.example.com\/gb.jpg"/);
  });

  test('SMS: settings, test send, auto-send on order create (on/off), manual send, failures logged', async () => {
    const smsSettings = (extra = {}) => ({ sms_provider: 'bulksmsbd', sms_method: 'GET', sms_url: `${mockBase}/sms?api_key={api_key}&type=text&number={to}&senderid={sender_id}&message={message}`,
      sms_body: '', sms_content_type: 'form', sms_api_key: 'smskey', sms_sender_id: '8809617', sms_phone_format: '880', sms_success: '202',
      sms_template: 'প্রিয় {customer_name}, অর্ডার {invoice} পেয়েছি। মোট {cod} টাকা। {shop_name}', ...extra });
    // page renders with presets
    assert.match(await (await admin.get('/settings/sms')).text(), /Alpha SMS \(sms.net.bd\)/);
    // not set up yet: no SMS on create, manual send explains
    let id = idFrom(await admin.post('/orders', orderForm({ customer_name: 'No SMS', customer_phone: '01799999999', customer_address: 'Rampura, Dhaka 1219' }, [[gb.id, 1]])));
    await admin.post(`/orders/${id}/sms`);
    assert.match(admin.flash().text, /not set up/);
    assert.equal(smsSent.length, 0);

    assert.equal((await admin.post('/settings/sms', smsSettings({ sms_url: 'ftp://bad' }))).status, 400);
    assert.equal((await admin.post('/settings/sms', smsSettings())).status, 303);
    assert.equal(app.settings().sms.autoOnCreate, false, 'auto-send is off unless ticked');

    // test send uses sample data
    let r = await admin.post('/settings/sms/test', { phone: '01711112222' });
    let html = await r.text();
    assert.match(html, /Test SMS sent/);
    assert.equal(smsSent.at(-1).to, '8801711112222');
    assert.equal(smsSent.at(-1).key, 'smskey');
    assert.equal(smsSent.at(-1).sender, '8809617');
    assert.equal(smsSent.at(-1).message, 'প্রিয় Test Customer, অর্ডার GX00000 পেয়েছি। মোট 1250 টাকা। Garnish Hunt BD');

    // auto OFF: creating an order sends nothing
    const before = smsSent.length;
    idFrom(await admin.post('/orders', orderForm({ customer_name: 'Auto Off', customer_phone: '01700000001', customer_address: 'Mirpur 2, Dhaka 1216' }, [[gb.id, 1]])));
    await Promise.all([...app.smsQueue]);
    assert.equal(smsSent.length, before);

    // auto ON: blank key keeps the saved one
    await admin.post('/settings/sms', smsSettings({ sms_api_key: '', sms_auto_create: '1' }));
    assert.equal(app.settings().sms.apiKey, 'smskey');
    id = idFrom(await admin.post('/orders', orderForm({ customer_name: 'রহিম', customer_phone: '01700000002', customer_address: 'Mirpur 2, Dhaka 1216', paid: 100 }, [[gb.id, 1]])));
    await Promise.all([...app.smsQueue]);
    const o = app.repo.getOrder(id);
    assert.equal(smsSent.at(-1).to, '8801700000002');
    assert.equal(smsSent.at(-1).message, `প্রিয় রহিম, অর্ডার ${o.invoice_no} পেয়েছি। মোট ${o.cod} টাকা। Garnish Hunt BD`);
    assert.ok(o.events.some((e) => /SMS sent to 01700000002 \(order confirmation\)/.test(e.message)));
    assert.match(await (await admin.get(`/orders/${id}`)).text(), /✓ sent/);

    // website API orders get the SMS too
    const key = (await (await admin.post('/settings/api-keys', { name: 'Shop site' })).text()).match(/value="(ghk_[^"]+)"/)[1];
    const n = smsSent.length;
    await fetch(`${app.base}/api/v1/orders`, { method: 'POST', headers: { 'X-API-Key': key, 'Content-Type': 'application/json' }, body: JSON.stringify({ customer_name: 'Web SMS', customer_phone: '01700000003', customer_address: 'Gulshan 1, Dhaka 1212', items: [{ sku: 'GB1', qty: 1 }] }) });
    await Promise.all([...app.smsQueue]);
    assert.equal(smsSent.length, n + 1);

    // manual custom message
    await admin.post(`/orders/${id}/sms`, { message: 'Your parcel is on the way!' });
    assert.equal(smsSent.at(-1).message, 'Your parcel is on the way!');
    assert.equal(admin.flash().text, 'SMS sent');

    // provider error: logged as failed, order still created
    smsFail = true;
    const id2 = idFrom(await admin.post('/orders', orderForm({ customer_name: 'Fail SMS', customer_phone: '01700000004', customer_address: 'Banasree, Dhaka 1219' }, [[gb.id, 1]])));
    await Promise.all([...app.smsQueue]);
    smsFail = false;
    assert.ok(app.repo.getOrder(id2), 'order created even though SMS failed');
    assert.ok(app.repo.getOrder(id2).events.some((e) => /SMS failed/.test(e.message)));
    html = await (await admin.get('/settings/sms')).text();
    assert.match(html, /Balance insufficient/);
    assert.match(html, /✕ failed/);
    // staff can send from an order but not open SMS settings
    const staff = browser(app.base);
    await admin.post('/users', { name: 'Rumi', username: 'rumi', password: 'staffpass2', role: 'staff' });
    await staff.login('rumi', 'staffpass2');
    assert.equal((await staff.get('/settings/sms')).status, 403);
    await staff.post(`/orders/${id}/sms`, { message: 'Hi from staff' });
    assert.equal(smsSent.at(-1).message, 'Hi from staff');
  });

  test('every page renders', async () => {
    for (const p of ['/', '/orders', '/orders?status=with_courier&q=a&from=2020-01-01&to=2030-01-01&source=Facebook', '/orders/new', '/orders/new?copy=1', '/orders/new?phone=01712345678',
      '/orders/1', '/customers', '/customers?filter=returners', '/customers?filter=repeat', '/products', '/products?edit=1', '/products?q=box', '/reports', '/reports?from=2020-01-01&to=2030-12-31',
      '/settings', '/users', '/users?edit=1', '/account', '/courier', '/public/style.css', '/public/app.js']) {
      assert.equal((await admin.get(p)).status, 200, p);
    }
    assert.equal((await admin.get('/orders/99999')).status, 404);
    assert.equal((await admin.get('/public/../src/db.js')).status, 404);
  });

  test('account: change password signs out other sessions', async () => {
    const other = browser(app.base);
    await other.login('admin', 'secret123');
    assert.equal((await admin.post('/account/password', { current: 'wrong', password: 'newpassword1' })).status, 400);
    await admin.post('/account/password', { current: 'secret123', password: 'newpassword1' });
    assert.equal((await admin.get('/')).status, 200, 'current session kept');
    assert.equal((await other.get('/')).headers.get('location'), '/login', 'other session ended');
    await admin.post('/logout');
    assert.equal((await admin.get('/')).headers.get('location'), '/login');
    await admin.login('admin', 'newpassword1');
  });
});
