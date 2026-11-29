import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDb, normalizePhone } from '../src/db.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { pollAll, mapCourierStatus } from '../src/steadfast.js';

let app, base, mock, mockBase, cookie;
const sent = [];
let nextStatus = 'in_review';
const quiet = { log() {}, warn() {}, error() {} };

before(async () => {
  // Mock Steadfast API
  mock = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      assert.equal(req.headers['api-key'], 'k');
      assert.equal(req.headers['secret-key'], 's');
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/create_order') {
        const b = JSON.parse(body);
        sent.push(b);
        return res.end(JSON.stringify({ status: 200, message: 'Consignment has been created successfully.', consignment: { consignment_id: 1424107, invoice: b.invoice, tracking_code: '15BAEB8A', status: 'in_review' } }));
      }
      if (req.url.startsWith('/status_by_cid/')) return res.end(JSON.stringify({ status: 200, delivery_status: nextStatus }));
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  mockBase = `http://127.0.0.1:${mock.address().port}`;

  const config = loadConfig({
    dbFile: ':memory:', adminUser: 'admin', adminPassword: 'secret', cookieSecure: false,
    shop: { name: 'Garnish Hunt', phone: '01700000000', address: 'Dhaka', email: '' },
    invoicePrefix: 'GH', defaultDeliveryCharge: 80,
    steadfast: { baseUrl: mockBase, apiKey: 'k', secretKey: 's', webhookToken: 'hooktoken', pollMinutes: 0 },
  });
  app = createApp({ config, db: openDb(':memory:'), log: quiet });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.server.address().port}`;
});

after(() => { app.server.close(); mock.close(); });

const post = (path, data, headers = {}) => fetch(base + path, {
  method: 'POST', redirect: 'manual',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie || '', ...headers },
  body: data instanceof URLSearchParams ? data : new URLSearchParams(data),
});
const get = (path) => fetch(base + path, { redirect: 'manual', headers: { Cookie: cookie || '' } });

test('phone normalisation', () => {
  assert.equal(normalizePhone('+880 1712-345678'), '01712345678');
  assert.equal(normalizePhone('8801712345678'), '01712345678');
  assert.equal(normalizePhone('01712345678'), '01712345678');
  assert.equal(normalizePhone('0171234567'), null);
  assert.equal(normalizePhone('01212345678'), null);
});

test('courier status mapping', () => {
  assert.equal(mapCourierStatus('delivered'), 'delivered');
  assert.equal(mapCourierStatus('cancelled'), 'returned');
  assert.equal(mapCourierStatus('hold'), 'on_hold');
  assert.equal(mapCourierStatus('in_review'), 'in_transit');
  assert.equal(mapCourierStatus('unknown'), null);
});

test('requires login', async () => {
  const r = await get('/');
  assert.equal(r.status, 303);
  assert.equal(r.headers.get('location'), '/login');
  assert.equal((await post('/products', { name: 'x' })).status, 401);
});

test('wrong password rejected, right one logs in', async () => {
  assert.equal((await post('/login', { username: 'admin', password: 'nope' })).status, 401);
  const r = await post('/login', { username: 'admin', password: 'secret' });
  assert.equal(r.status, 303);
  cookie = r.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^sid=/);
  assert.equal((await get('/')).status, 200);
});

test('cross-site POST is blocked', async () => {
  const r = await post('/products', { name: 'Evil', price: 1, stock: 1, active: 1 }, { Origin: 'https://evil.example' });
  assert.equal(r.status, 403);
});

test('full order flow: product → order → invoice → Steadfast → webhook', async () => {
  // products
  assert.equal((await post('/products', { name: 'Garnish Box', sku: 'GB1', price: 650, stock: 10, active: '1' })).status, 303);
  assert.equal((await post('/products', { name: 'Herb Pack', sku: 'HP1', price: 200, stock: 3, active: '1' })).status, 303);
  const dupe = await post('/products', { name: 'Dupe', sku: 'GB1', price: 1, stock: 1, active: '1' });
  assert.equal(dupe.status, 400);
  assert.match(await dupe.text(), /already used/);

  const products = app.repo.listProducts();
  const gb = products.find((p) => p.sku === 'GB1');
  const hp = products.find((p) => p.sku === 'HP1');

  // validation: too much stock
  const bad = new URLSearchParams({ customer_name: 'Rahim', customer_phone: '01712345678', customer_address: 'Mirpur 10, Dhaka', delivery_charge: 80, discount: 0, paid: 0 });
  bad.append('product_id', hp.id); bad.append('qty', 5);
  const br = await post('/orders', bad);
  assert.equal(br.status, 400);
  assert.match(await br.text(), /Not enough stock/);

  // create order: 2 x 650 + 1 x 200 + 80 delivery - 30 discount = 1550, 100 advance -> COD 1450
  const f = new URLSearchParams({ customer_name: 'Rahim <script>', customer_phone: '+8801712345678', customer_address: 'Mirpur 10, Dhaka', delivery_charge: 80, discount: 30, paid: 100, note: 'Call first' });
  f.append('product_id', gb.id); f.append('qty', 2);
  f.append('product_id', hp.id); f.append('qty', 1);
  const cr = await post('/orders', f);
  assert.equal(cr.status, 303);
  const id = Number(cr.headers.get('location').split('/').pop());
  let o = app.repo.getOrder(id);
  assert.equal(o.invoice_no, 'GH' + String(id).padStart(5, '0'));
  assert.equal(o.subtotal, 1500);
  assert.equal(o.total, 1550);
  assert.equal(o.cod, 1450);
  assert.equal(o.customer_phone, '01712345678');
  assert.equal(app.repo.getProduct(gb.id).stock, 8);
  assert.equal(app.repo.getProduct(hp.id).stock, 2);

  // order page escapes HTML
  const pageHtml = await (await get(`/orders/${id}`)).text();
  assert.ok(pageHtml.includes('Rahim &lt;script&gt;'));
  assert.ok(!pageHtml.includes('Rahim <script>'));

  // invoice
  const inv = await (await get(`/orders/${id}/invoice`)).text();
  assert.match(inv, /INVOICE/);
  assert.match(inv, /৳1,450/);

  // send to Steadfast
  const sr = await post(`/orders/${id}/send`, {});
  assert.equal(sr.status, 303);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], { invoice: o.invoice_no, recipient_name: 'Rahim <script>', recipient_phone: '01712345678', recipient_address: 'Mirpur 10, Dhaka', cod_amount: 1450, note: 'Call first' });
  o = app.repo.getOrder(id);
  assert.equal(o.status, 'shipped');
  assert.equal(o.consignment_id, '1424107');
  assert.equal(o.tracking_code, '15BAEB8A');

  // sending twice is refused
  await post(`/orders/${id}/send`, {});
  assert.equal(sent.length, 1);

  // polling moves it to in_transit
  nextStatus = 'pending';
  assert.equal(await pollAll(app.repo, app.courier, quiet), 1);
  assert.equal(app.repo.getOrder(id).status, 'in_transit');

  // webhook: bad token rejected
  const hook = (body, token = 'hooktoken') => fetch(base + '/webhooks/steadfast', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  });
  assert.equal((await hook({ consignment_id: 1424107, status: 'delivered' }, 'wrong')).status, 401);

  // webhook: tracking update only logs
  assert.equal((await hook({ notification_type: 'tracking_update', consignment_id: 1424107, invoice: o.invoice_no, tracking_message: 'Picked up by rider' })).status, 200);
  assert.equal(app.repo.getOrder(id).status, 'in_transit');
  assert.ok(app.repo.getOrder(id).events.some((e) => e.message.includes('Picked up by rider')));

  // webhook: delivered
  const wr = await hook({ notification_type: 'delivery_status', consignment_id: 1424107, invoice: o.invoice_no, cod_amount: 1450, status: 'delivered', delivery_charge: 60, tracking_message: 'Delivered to customer' });
  assert.equal(wr.status, 200);
  assert.equal((await wr.json()).status, 'success');
  o = app.repo.getOrder(id);
  assert.equal(o.status, 'delivered');
  assert.equal(o.courier_status, 'delivered');

  // CSV export
  const csv = await (await get('/orders/export.csv')).text();
  assert.match(csv, /invoice_no,created_at/);
  assert.match(csv, /Garnish Box x2/);
});

test('cancel restores stock, reopening takes it again', async () => {
  const p = app.repo.listProducts().find((x) => x.sku === 'GB1');
  const before = p.stock;
  const id = app.repo.createOrder({ customer_name: 'Karim', customer_phone: '01812345678', customer_address: 'Chattogram', items: [{ product_id: p.id, qty: 3 }], delivery_charge: 120 });
  assert.equal(app.repo.getProduct(p.id).stock, before - 3);
  assert.equal((await post(`/orders/${id}/status`, { status: 'cancelled' })).status, 303);
  assert.equal(app.repo.getProduct(p.id).stock, before);
  app.repo.setStatus(id, 'cancelled'); // no-op, no double restore
  assert.equal(app.repo.getProduct(p.id).stock, before);
  app.repo.setStatus(id, 'confirmed');
  assert.equal(app.repo.getProduct(p.id).stock, before - 3);
});

test('pages render', async () => {
  for (const path of ['/', '/orders', '/orders?status=delivered&q=Rahim', '/orders/new', '/products', '/products?edit=1', '/public/style.css', '/public/app.js']) {
    assert.equal((await get(path)).status, 200, path);
  }
  assert.equal((await get('/orders/99999')).status, 404);
  assert.equal((await get('/public/../src/db.js')).status, 404);
});

test('logout ends session', async () => {
  await post('/logout', {});
  assert.equal((await get('/')).status, 303);
});
