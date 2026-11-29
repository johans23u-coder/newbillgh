import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { createRepo, UserError } from './db.js';
import { steadfastClient, sendOrder, refreshOrder, applyCourierStatus, pollAll } from './steadfast.js';
import * as V from './views.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const SESSION_TTL = 7 * 24 * 3600 * 1000;
const MIME = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };

export function createApp({ config, db, fetchImpl, log = console }) {
  const repo = createRepo(db, config);
  // Courier settings: values saved on the Courier page override .env
  const sfConfig = () => {
    const st = repo.getSettings();
    return {
      baseUrl: (st.sf_base_url || config.steadfast.baseUrl).replace(/\/+$/, ''),
      apiKey: st.sf_api_key || config.steadfast.apiKey,
      secretKey: st.sf_secret_key || config.steadfast.secretKey,
      webhookToken: st.sf_webhook_token || config.steadfast.webhookToken,
      pollMinutes: st.sf_poll_minutes !== undefined ? Number(st.sf_poll_minutes) : config.steadfast.pollMinutes,
    };
  };
  let courier = steadfastClient(sfConfig(), fetchImpl);
  const reloadCourier = () => { courier = steadfastClient(sfConfig(), fetchImpl); restartPolling(); };
  const failedLogins = new Map(); // ip -> { n, until }

  if (!config.adminPassword) log.warn('WARNING: ADMIN_PASSWORD is empty — nobody can log in until you set it in .env');

  // ---------- helpers ----------
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', ...headers });
    res.end(body);
  };
  const redirect = (res, to, flash) => {
    const headers = { Location: to };
    if (flash) headers['Set-Cookie'] = cookie('flash', Buffer.from(JSON.stringify(flash)).toString('base64url'), 60);
    send(res, 303, '', headers);
  };
  const cookie = (name, value, maxAgeSec) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${config.cookieSecure ? '; Secure' : ''}`;
  const page = (req, res, title, body, status = 200) => {
    const headers = {};
    if (req.flash) headers['Set-Cookie'] = cookie('flash', '', 0);
    send(res, status, V.layout({ title, body, shop: config.shop, flash: req.flash }), headers);
  };
  const sha = (s) => createHash('sha256').update(String(s)).digest();
  const safeEq = (a, b) => timingSafeEqual(sha(a), sha(b));

  // ---------- routes ----------
  const routes = [];
  const on = (method, path, handler, { auth = true } = {}) => {
    const keys = [];
    const re = new RegExp(`^${path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '(\\d+)'))}$`);
    routes.push({ method, re, keys, handler, auth });
  };

  on('GET', '/healthz', (req, res) => send(res, 200, 'ok', { 'Content-Type': 'text/plain' }), { auth: false });

  on('GET', '/login', (req, res) => send(res, 200, V.layout({ title: 'Sign in', body: V.loginPage({}), shop: config.shop, authed: false })), { auth: false });

  on('POST', '/login', async (req, res) => {
    const peer = req.socket.remoteAddress || '';
    const behindProxy = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
    const ip = (behindProxy && req.headers['x-real-ip']) || peer;
    const f = failedLogins.get(ip);
    if (f && f.until > Date.now()) {
      return send(res, 429, V.layout({ title: 'Sign in', body: V.loginPage({ error: 'Too many attempts. Try again in a few minutes.' }), shop: config.shop, authed: false }));
    }
    const b = await formBody(req);
    const ok = config.adminPassword && safeEq(b.get('username') || '', config.adminUser) & safeEq(b.get('password') || '', config.adminPassword);
    if (!ok) {
      const n = (f?.n || 0) + 1;
      failedLogins.set(ip, { n, until: n >= 5 ? Date.now() + 10 * 60 * 1000 : 0 });
      return send(res, 401, V.layout({ title: 'Sign in', body: V.loginPage({ error: 'Wrong username or password' }), shop: config.shop, authed: false }));
    }
    failedLogins.delete(ip);
    const token = randomBytes(32).toString('base64url');
    repo.createSession(token, SESSION_TTL);
    send(res, 303, '', { Location: '/', 'Set-Cookie': cookie('sid', token, SESSION_TTL / 1000) });
  }, { auth: false });

  on('POST', '/logout', (req, res) => {
    repo.deleteSession(req.cookies.sid);
    send(res, 303, '', { Location: '/login', 'Set-Cookie': cookie('sid', '', 0) });
  });

  on('GET', '/', (req, res) => page(req, res, 'Dashboard', V.dashboardPage(repo.dashboard(), courier.configured)));

  // ----- orders -----
  on('GET', '/orders', (req, res) => {
    const u = req.url_;
    const pageSize = 50;
    const pg = Math.max(1, Number(u.searchParams.get('page')) || 1);
    const status = u.searchParams.get('status') || '';
    const search = (u.searchParams.get('q') || '').trim();
    const { rows, total } = repo.listOrders({ status, search, limit: pageSize, offset: (pg - 1) * pageSize });
    page(req, res, 'Orders', V.ordersPage({ rows, total, status, search, page: pg, pageSize }));
  });

  on('GET', '/orders/new', (req, res) =>
    page(req, res, 'New order', V.newOrderPage({ products: repo.listProducts(), defaultDelivery: config.defaultDeliveryCharge })));

  on('POST', '/orders', async (req, res) => {
    const b = await formBody(req);
    const pids = b.getAll('product_id');
    const qtys = b.getAll('qty');
    const values = Object.fromEntries(b);
    try {
      const id = repo.createOrder({ ...values, items: pids.map((p, i) => ({ product_id: p, qty: qtys[i] })) });
      redirect(res, `/orders/${id}`, { type: 'ok', text: 'Order created' });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      page(req, res, 'New order', V.newOrderPage({ products: repo.listProducts(), values, error: e.message, defaultDelivery: config.defaultDeliveryCharge }), 400);
    }
  });

  on('GET', '/orders/export.csv', (req, res) => {
    const cols = ['invoice_no', 'created_at', 'customer_name', 'customer_phone', 'customer_address', 'items_text', 'subtotal', 'delivery_charge', 'discount', 'total', 'paid', 'status', 'consignment_id', 'tracking_code', 'courier_status'];
    const csvCell = (v) => {
      let s = String(v ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // stop spreadsheet formula injection
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [cols.join(','), ...repo.exportOrders().map((o) => cols.map((c) => csvCell(o[c])).join(','))];
    send(res, 200, '﻿' + lines.join('\r\n'), { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="orders-${new Date().toISOString().slice(0, 10)}.csv"` });
  });

  on('GET', '/orders/:id', (req, res, { id }) => {
    const o = repo.getOrder(id);
    if (!o) return page(req, res, 'Not found', V.notFoundPage(), 404);
    page(req, res, o.invoice_no, V.orderPage(o, { steadfastOn: courier.configured }));
  });

  on('GET', '/orders/:id/invoice', (req, res, { id }) => {
    const o = repo.getOrder(id);
    if (!o) return page(req, res, 'Not found', V.notFoundPage(), 404);
    send(res, 200, V.invoicePage(o, config.shop));
  });

  on('POST', '/orders/:id/status', async (req, res, { id }) => {
    const b = await formBody(req);
    try {
      repo.setStatus(id, b.get('status'), { source: 'admin' });
      redirect(res, `/orders/${id}`, { type: 'ok', text: 'Status updated' });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      redirect(res, `/orders/${id}`, { type: 'error', text: e.message });
    }
  });

  on('POST', '/orders/:id/payment', async (req, res, { id }) => {
    const b = await formBody(req);
    try {
      repo.recordPayment(id, b.get('paid'));
      redirect(res, `/orders/${id}`, { type: 'ok', text: 'Payment updated' });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      redirect(res, `/orders/${id}`, { type: 'error', text: e.message });
    }
  });

  on('POST', '/orders/:id/send', async (req, res, { id }) => {
    try {
      const c = await sendOrder(repo, courier, id);
      redirect(res, `/orders/${id}`, { type: 'ok', text: `Sent to Steadfast — tracking ${c.tracking_code}` });
    } catch (e) {
      repo.addEvent(id, 'error', `Send to Steadfast failed: ${e.message}`);
      redirect(res, `/orders/${id}`, { type: 'error', text: e.message });
    }
  });

  on('POST', '/orders/:id/refresh', async (req, res, { id }) => {
    try {
      const s = await refreshOrder(repo, courier, id);
      redirect(res, `/orders/${id}`, { type: 'ok', text: `Steadfast status: ${s}` });
    } catch (e) {
      redirect(res, `/orders/${id}`, { type: 'error', text: e.message });
    }
  });

  // ----- products -----
  on('GET', '/products', (req, res) => {
    const editId = Number(req.url_.searchParams.get('edit'));
    page(req, res, 'Products', V.productsPage({ products: repo.listProducts(), edit: editId ? repo.getProduct(editId) : null }));
  });

  on('POST', '/products', async (req, res) => {
    const b = await formBody(req);
    const values = Object.fromEntries(b);
    try {
      repo.saveProduct({ ...values, id: values.id ? Number(values.id) : null, active: b.get('active') === '1' });
      redirect(res, '/products', { type: 'ok', text: 'Product saved' });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      page(req, res, 'Products', V.productsPage({ products: repo.listProducts(), edit: { ...values, active: b.get('active') === '1' }, error: e.message }), 400);
    }
  });

  // ----- courier management -----
  const webhookUrl = (req) => {
    const proto = (req.headers['x-forwarded-proto'] || (config.cookieSecure ? 'https' : 'http')).split(',')[0].trim();
    return `${proto}://${req.headers.host}/webhooks/steadfast`;
  };
  const courierView = (req, res, extra = {}, status = 200) => {
    const st = repo.getSettings();
    const cfg = sfConfig();
    page(req, res, 'Courier', V.courierPage({
      cfg,
      fromPage: { apiKey: !!st.sf_api_key, secretKey: !!st.sf_secret_key, webhookToken: !!st.sf_webhook_token },
      configured: courier.configured,
      webhookUrl: webhookUrl(req),
      readyToShip: repo.ordersReadyToShip(),
      inFlight: repo.ordersWithCourier(),
      ...extra,
    }), status);
  };

  on('GET', '/courier', (req, res) => courierView(req, res));

  on('POST', '/courier/settings', async (req, res) => {
    const b = await formBody(req);
    const poll = b.get('poll_minutes');
    if (poll !== null && poll !== '' && (!/^\d+$/.test(poll) || Number(poll) > 1440)) {
      return courierView(req, res, { error: 'Sync interval must be a whole number of minutes between 0 and 1440' }, 400);
    }
    const base = (b.get('base_url') || '').trim();
    if (base && !/^https?:\/\/\S+$/.test(base)) return courierView(req, res, { error: 'API base URL must start with https://' }, 400);
    repo.setSettings({
      // blank secret fields mean "keep the current value"
      sf_api_key: (b.get('api_key') || '').trim() || undefined,
      sf_secret_key: (b.get('secret_key') || '').trim() || undefined,
      sf_webhook_token: b.get('regenerate_token') === '1' ? randomBytes(24).toString('hex') : (b.get('webhook_token') || '').trim() || undefined,
      sf_poll_minutes: poll === null ? undefined : poll,
      sf_base_url: base,
    });
    reloadCourier();
    redirect(res, '/courier', { type: 'ok', text: 'Courier settings saved' });
  });

  on('POST', '/courier/clear', async (req, res) => {
    repo.setSettings({ sf_api_key: null, sf_secret_key: null });
    reloadCourier();
    redirect(res, '/courier', { type: 'ok', text: 'Saved API keys removed' });
  });

  on('POST', '/courier/test', async (req, res) => {
    try {
      if (!courier.configured) throw new Error('Enter the API key and secret key first');
      const bal = await courier.balance();
      redirect(res, '/courier', { type: 'ok', text: `Connected to Steadfast ✓ — current balance ৳${bal ?? '?'}` });
    } catch (e) {
      redirect(res, '/courier', { type: 'error', text: `Connection failed: ${e.message}` });
    }
  });

  on('POST', '/courier/sync', async (req, res) => {
    try {
      if (!courier.configured) throw new Error('Steadfast is not set up yet');
      const n = await pollAll(repo, courier, log);
      redirect(res, '/courier', { type: 'ok', text: `Checked ${n} parcel${n === 1 ? '' : 's'} with Steadfast` });
    } catch (e) {
      redirect(res, '/courier', { type: 'error', text: e.message });
    }
  });

  on('POST', '/courier/send', async (req, res) => {
    const ids = (await formBody(req)).getAll('order_id').map(Number).filter(Boolean);
    if (!ids.length) return redirect(res, '/courier', { type: 'error', text: 'Select at least one order' });
    let ok = 0;
    const failed = [];
    for (const id of ids.slice(0, 100)) {
      try {
        await sendOrder(repo, courier, id);
        ok++;
      } catch (e) {
        repo.addEvent(id, 'error', `Send to Steadfast failed: ${e.message}`);
        failed.push(`#${id}: ${e.message}`);
      }
    }
    const text = `Sent ${ok} order${ok === 1 ? '' : 's'} to Steadfast` + (failed.length ? `. Failed ${failed.length} — ${failed.slice(0, 3).join('; ')}` : '');
    redirect(res, '/courier', { type: failed.length ? 'error' : 'ok', text });
  });

  // ----- Steadfast webhook -----
  on('POST', '/webhooks/steadfast', async (req, res) => {
    const json = (status, obj) => send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json' });
    const auth = req.headers.authorization || '';
    const token = auth.replace(/^Bearer\s+/i, '');
    const expected = sfConfig().webhookToken;
    if (!expected || !safeEq(token, expected)) {
      return json(401, { status: 'error', message: 'Unauthorized' });
    }
    let body;
    try { body = JSON.parse(await rawBody(req)); } catch { return json(400, { status: 'error', message: 'Invalid JSON' }); }
    const orderId = repo.findOrderForCourier({ consignment_id: body.consignment_id, invoice: body.invoice });
    if (!orderId) return json(404, { status: 'error', message: 'Order not found' });
    const msg = body.tracking_message || body.tracked_message || body.message;
    if (body.notification_type === 'tracking_update') {
      if (msg) repo.addEvent(orderId, 'courier', `Steadfast: ${msg}`);
    } else if (body.status) {
      applyCourierStatus(repo, orderId, body.status, msg);
    }
    json(200, { status: 'success', message: 'Webhook received successfully.' });
  }, { auth: false });

  // ---------- request handler ----------
  async function handle(req, res) {
    req.url_ = new URL(req.url, 'http://local');
    const path = req.url_.pathname;
    req.cookies = parseCookies(req.headers.cookie);
    if (req.cookies.flash) {
      try { req.flash = JSON.parse(Buffer.from(req.cookies.flash, 'base64url').toString()); } catch { /* ignore */ }
    }

    if (req.method === 'GET' && path.startsWith('/public/')) return serveStatic(path, res);

    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = path.match(r.re);
      if (!m) continue;
      if (r.auth) {
        if (!repo.validSession(req.cookies.sid)) return req.method === 'GET' ? redirect(res, '/login') : send(res, 401, 'Not signed in');
        if (req.method === 'POST' && !sameOrigin(req)) return send(res, 403, 'Cross-site request blocked');
      }
      const params = Object.fromEntries(r.keys.map((k, i) => [k, Number(m[i + 1])]));
      return r.handler(req, res, params);
    }
    page(req, res, 'Not found', V.notFoundPage(), 404);
  }

  async function serveStatic(path, res) {
    const file = normalize(join(PUBLIC_DIR, path.slice('/public/'.length)));
    if (!file.startsWith(PUBLIC_DIR)) return send(res, 404, 'Not found');
    try {
      const data = await readFile(file);
      send(res, 200, data, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'public, max-age=3600' });
    } catch {
      send(res, 404, 'Not found');
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      log.error(e);
      if (!res.headersSent) send(res, e.statusCode || 500, e.statusCode === 413 ? 'Request too large' : 'Something went wrong. Check the server log.');
    });
  });

  let pollTimer;
  const restartPolling = () => { clearInterval(pollTimer); pollTimer = null; if (started) startPolling(); };
  let started = false;
  const startPolling = () => {
    started = true;
    const mins = sfConfig().pollMinutes;
    if (!mins || !courier.configured) return;
    pollTimer = setInterval(() => pollAll(repo, courier, log).catch((e) => log.error(e)), mins * 60 * 1000);
    pollTimer.unref();
  };

  return { server, repo, get courier() { return courier; }, startPolling, stop: () => clearInterval(pollTimer) };
}

// ---------- small utilities ----------
function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return true; // older browsers; SameSite=Lax still protects the session cookie
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

function rawBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { req.destroy(); reject(Object.assign(new Error('Body too large'), { statusCode: 413 })); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function formBody(req) {
  return new URLSearchParams(await rawBody(req));
}
