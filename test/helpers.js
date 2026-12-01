// Shared test helpers for the newer module tests.
import http from 'node:http';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';

export const quiet = { log() {}, warn() {}, error() {} };

/** Fake Steadfast + SMS gateway. */
export async function startMock() {
  const m = { sent: [], sms: [], status: 'in_review', smsFail: false, fraud: null, fraudCalls: [] };
  m.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url.startsWith('/sms')) {
        const u = new URL(req.url, 'http://x');
        m.sms.push({ to: u.searchParams.get('number'), message: u.searchParams.get('message') });
        return res.end(JSON.stringify(m.smsFail ? { response_code: 1007 } : { response_code: 202 }));
      }
      if (req.url === '/create_order') {
        const b = JSON.parse(body);
        m.sent.push(b);
        return res.end(JSON.stringify({ status: 200, consignment: { consignment_id: 9000 + m.sent.length, invoice: b.invoice, tracking_code: `T${m.sent.length}`, status: 'in_review' } }));
      }
      if (req.url.startsWith('/fraud_check/')) {
        m.fraudCalls.push({ url: req.url, key: req.headers['api-key'] });
        if (!m.fraud) { res.statusCode = 404; return res.end('{"message":"not found"}'); }
        return res.end(JSON.stringify(typeof m.fraud === 'function' ? m.fraud(req.url) : m.fraud));
      }
      if (req.url === '/get_balance') return res.end(JSON.stringify({ status: 200, current_balance: 100 }));
      if (req.url.startsWith('/status_by_cid/')) return res.end(JSON.stringify({ status: 200, delivery_status: m.status }));
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise((r) => m.server.listen(0, '127.0.0.1', r));
  m.base = `http://127.0.0.1:${m.server.address().port}`;
  return m;
}

export async function startApp(mock, overrides = {}) {
  const config = loadConfig({
    dbFile: ':memory:', adminUser: 'admin', adminPassword: 'secret123', cookieSecure: false, tzOffsetHours: 6,
    shop: { name: 'Garnish Hunt', phone: '01700000000', address: 'Dhaka', email: '' },
    invoicePrefix: 'GH', defaultDeliveryCharge: 60, deliveryOutside: 120,
    steadfast: { baseUrl: mock.base, apiKey: 'k', secretKey: 's', webhookToken: 'hooktoken', pollMinutes: 0 },
    ...overrides,
  });
  const app = createApp({ config, db: openDb(':memory:'), log: quiet });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  app.base = `http://127.0.0.1:${app.server.address().port}`;
  app.hook = (body, token = 'hooktoken') => fetch(`${app.base}/webhooks/steadfast`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  return app;
}

/** Tiny browser with its own cookie jar. */
export function browser(base) {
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
    postJson: (path, data) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookieHeader() }, body: JSON.stringify(data) }).then(store),
    flash() { return jar.flash ? JSON.parse(Buffer.from(decodeURIComponent(jar.flash), 'base64url').toString()) : null; },
    async login(username, password) {
      const r = await b.post('/login', { username, password });
      assert.equal(r.status, 303, `login ${username}`);
      return r;
    },
    async text(path) { return (await b.get(path)).text(); },
  };
  return b;
}

export const orderForm = (fields, items) => {
  const f = new URLSearchParams(fields);
  for (const [pid, qty] of items) { f.append('product_id', pid); f.append('qty', qty); }
  return f;
};
export const idFrom = (r) => { const l = r.headers.get('location'); const m = l.match(/[?&]created=(\d+)/); return Number(m ? m[1] : l.split('/').pop()); };

let phoneSeq = 10000000;
/** Create + optionally confirm/send an order quickly through the UI. */
export async function makeOrder(admin, items, { status = 'pending', send = false, extra = {} } = {}) {
  phoneSeq++;
  const r = await admin.post('/orders', orderForm({ customer_name: `Customer ${phoneSeq}`, customer_phone: `017${phoneSeq}`, customer_address: 'House 1, Road 2, Mirpur, Dhaka', ...extra }, items));
  assert.equal(r.status, 303, 'order created');
  const id = idFrom(r);
  if (status !== 'pending' || send) await admin.post(`/orders/${id}/status`, { status: 'confirmed' });
  if (send) await admin.post(`/orders/${id}/send`);
  return id;
}
