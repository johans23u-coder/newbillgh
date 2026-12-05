import http from 'node:http';
import { readFile, unlink, writeFile, mkdir } from 'node:fs/promises';
import { join, normalize, extname, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRepo, UserError, normalizePhone, daysAgo, STATUSES, ordinal, shortageText } from './db.js';
import { parseAgentMessage, learnFromOrder, learnedIndex } from './agentmsg.js';
import { can, verifyPassword, safeEqual, newToken } from './auth.js';
import { steadfastClient, sendOrder, refreshOrder, applyCourierStatus, pollAll } from './steadfast.js';
import * as V from './views.js';
import { SMS_PRESETS, DEFAULT_TEMPLATE, renderTemplate, orderVars, sendSms } from './sms.js';
import * as inventory from './inventory.js';
import * as purchases from './purchases.js';
import * as hrm from './hrm.js';
import * as reports from './reports.js';
import * as notify from './notify.js';
import * as risk from './risk.js';
import * as agentlink from './agentlink.js';
import * as tasks from './tasks.js';
import * as checker from './checker.js';
import * as auditor from './auditor/index.js';
import * as assistant from './assistant.js';
import * as notifications from './notifications.js';
import { sizeColors } from './sizes.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const SESSION_TTL = 14 * 24 * 3600 * 1000;
const MIME = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const DEFAULT_SOURCES = 'Facebook,Instagram,Website,WhatsApp,Phone,Other';
const DEFAULT_STATUS_TAGS = 'Employee Discount Order,Gift,Urgent,Exchange,Pre-order';
const DEFAULT_PANEL_URL = 'https://steadfast.com.bd/user/consignment/{consignment_id}';

// a placeholder like 01XXXXXXXXX (copied from .env.example) is not a phone number
const realPhone = (p) => (/x{3,}/i.test(String(p || '')) ? '' : String(p || '').trim());

export function createApp({ config, db, fetchImpl, log = console }) {
  V.setTz(config.tzOffsetHours);
  const tz = `${config.tzOffsetHours >= 0 ? '+' : ''}${config.tzOffsetHours} hours`;
  const num = (v, d) => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

  // Effective settings: values saved in the app override .env defaults
  const S = () => {
    const st = repo.getSettings();
    return {
      shop: {
        name: st.shop_name || config.shop.name,
        phone: realPhone(st.shop_phone ?? config.shop.phone),
        address: st.shop_address ?? config.shop.address,
        email: st.shop_email ?? config.shop.email,
        logoUrl: st.shop_logo_url || '',
        footer: st.invoice_footer || '',
      },
      invoicePrefix: st.invoice_prefix || config.invoicePrefix,
      deliveryInside: num(st.delivery_inside, config.defaultDeliveryCharge),
      deliveryOutside: num(st.delivery_outside, config.deliveryOutside),
      deliverySuburban: num(st.delivery_suburban, config.deliverySuburban ?? 100),
      lowStock: num(st.low_stock, 5),
      sources: (st.order_sources || DEFAULT_SOURCES).split(',').map((x) => x.trim()).filter(Boolean),
      requirePacking: st.require_packing === '1',
      statusTags: (st.status_tags ?? DEFAULT_STATUS_TAGS).split(',').map((x) => x.trim()).filter(Boolean),
      publicUrl: (st.public_url || '').replace(/\/+$/, ''),
      panelUrl: st.sf_panel_url || DEFAULT_PANEL_URL,
      sms: {
        provider: st.sms_provider || 'bulksmsbd',
        method: st.sms_method || SMS_PRESETS.bulksmsbd.method,
        url: st.sms_url ?? SMS_PRESETS.bulksmsbd.url,
        body: st.sms_body || '',
        contentType: st.sms_content_type || 'form',
        apiKey: st.sms_api_key || '',
        senderId: st.sms_sender_id || '',
        phoneFormat: st.sms_phone_format || '880',
        success: st.sms_success ?? SMS_PRESETS.bulksmsbd.success,
        autoOnCreate: st.sms_auto_create === '1',
        template: st.sms_template || DEFAULT_TEMPLATE,
      },
    };
  };
  const repo = createRepo(db, { settings: S, tz });
  for (const p of repo.listProducts()) repo.refreshCost(p.id); // fills untracked_cost on older databases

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

  // ---------------------------------------------------------------- product photos
  const UPLOAD_DIR = resolve(config.dbFile === ':memory:' ? join(tmpdir(), 'garnish-uploads') : join(dirname(config.dbFile), 'uploads'));
  const IMG_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
  /** Save a photo sent as a data URL (resized in the browser). Returns its /uploads/ address. */
  async function savePhoto(dataUrl) {
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl || ''));
    if (!m) throw new UserError('Photo must be a JPG, PNG or WebP image');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 2 * 1024 * 1024) throw new UserError('Photo is too large (max 2 MB)');
    const magic = { jpg: [0xff, 0xd8], png: [0x89, 0x50], webp: [0x52, 0x49] }[IMG_TYPES[m[1]]];
    if (buf[0] !== magic[0] || buf[1] !== magic[1]) throw new UserError('That file is not a valid image');
    await mkdir(UPLOAD_DIR, { recursive: true });
    const name = `p-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}.${IMG_TYPES[m[1]]}`;
    await writeFile(join(UPLOAD_DIR, name), buf);
    return `/uploads/${name}`;
  }
  async function serveUpload(path, res) {
    const file = normalize(join(UPLOAD_DIR, decodeURIComponent(path.slice('/uploads/'.length))));
    if (!file.startsWith(UPLOAD_DIR + '/') || !/\.(jpg|png|webp)$/.test(file)) return send(res, 404, 'Not found');
    try {
      const data = await readFile(file);
      send(res, 200, data, { 'Content-Type': { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }[extname(file)], 'Cache-Control': 'public, max-age=31536000, immutable' });
    } catch { send(res, 404, 'Not found'); }
  }

  // ---------------------------------------------------------------- SMS
  const smsQueue = new Set(); // in-flight sends (tests wait on these)
  const smsReady = () => { const m = S().sms; return Boolean(m.url) && (Boolean(m.apiKey) || !/\{api_key\}/.test(`${m.url}${m.body}`)); };
  /** Send an SMS for an order and record it in the order history and SMS log. Never throws. */
  async function sendOrderSms(orderId, { kind, message, user = null, trackingBase = '' }) {
    const o = repo.getOrder(orderId);
    if (!o) return { ok: false, response: 'Order not found' };
    const st = S();
    const text = message ?? renderTemplate(st.sms.template, orderVars(o, { shop: st.shop, trackingBase: st.publicUrl || trackingBase }));
    const r = await sendSms(st.sms, o.customer_phone, text, fetchImpl);
    repo.logSms({ order_id: o.id, phone: o.customer_phone, message: text, kind, ok: r.ok, response: r.response, user_name: user?.name });
    repo.addEvent(o.id, 'sms', r.ok ? `SMS sent to ${o.customer_phone}${kind === 'order_created' ? ' (order confirmation)' : ''}` : `SMS failed: ${String(r.response).slice(0, 120)}`, user?.name);
    return r;
  }
  /** Fire-and-forget auto SMS after an order is created (the order is never held up by the SMS). */
  function autoSmsOnCreate(orderId, user, req) {
    const st = S();
    if (!st.sms.autoOnCreate || !smsReady()) return;
    const p = sendOrderSms(orderId, { kind: 'order_created', user, trackingBase: baseUrl(req) }).catch((e) => log.error(e)).finally(() => smsQueue.delete(p));
    smsQueue.add(p);
  }

  // First admin from .env (if no users yet)
  if (repo.countUsers() === 0 && config.adminPassword) {
    try {
      repo.createUser({ name: 'Admin', username: config.adminUser, password: config.adminPassword, role: 'admin' });
      log.log(`Created admin user "${config.adminUser}" from .env`);
    } catch (e) {
      log.warn(`Could not create admin from .env: ${e.message}`);
    }
  }
  if (repo.countUsers() === 0) log.warn('No users yet — open the app in a browser and create the first admin on the setup screen.');

  const failedLogins = new Map();
  const trackLimiter = limiter(30, 10 * 60 * 1000);
  const apiLimiter = limiter(120, 60 * 1000);

  // ---------------------------------------------------------------- response helpers
  const secHeaders = { 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin' };
  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...secHeaders, ...headers });
    res.end(body);
  };
  const json = (res, status, obj) => send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  const cookie = (name, value, maxAgeSec) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${config.cookieSecure ? '; Secure' : ''}`;
  const redirect = (res, to, flash) => {
    const headers = { Location: to };
    if (flash) headers['Set-Cookie'] = cookie('flash', Buffer.from(JSON.stringify(flash)).toString('base64url'), 60);
    send(res, 303, '', headers);
  };
  // Can this user open this page? (same permission as the GET route behind the link)
  const canOpen = (user, href) => {
    const path = String(href).split(/[?#]/)[0];
    if (path === '/') return true;
    const r = routes.find((x) => x.method === 'GET' && x.re.test(path));
    return !r || !r.perm || can(user, r.perm);
  };
  // Hide tabs and buttons that lead to pages the user can't open
  const hideForbidden = (user, body) => {
    if (!user || user.role === 'admin') return body;
    const keep = (a) => { const h = /href="(\/[^"]*)"/.exec(a); return !h || canOpen(user, h[1].replace(/&amp;/g, '&')) ? a : ''; };
    const keepForm = (f) => { const h = /action="(\/[^"]*)"/.exec(f); if (!h || /class="[^"]*\b(tag|stag|bulkbar)\b/.test(f.slice(0, 200))) return f; const path = h[1]; const r = routes.find((x) => x.method === 'POST' && x.re.test(path)); return !r || !r.perm || can(user, r.perm) ? f : ''; };
    if (!can(user, 'orders.list:edit')) { // tags: show them, but no add / remove
      body = body.replace(/<details class="tagadd">[\s\S]*?<\/details>/g, '')
        .replace(/<button aria-label="Remove[^"]*"[^>]*>×<\/button>/g, '');
    }
    return body
      .replace(/<form\b[^>]*method="post"[^>]*>[\s\S]*?<\/form>/g, keepForm)
      .replace(/<a\b[^>]*class="mi"[^>]*>[\s\S]*?<\/a>/g, keep)
      .replace(/<nav class="tabs">([\s\S]*?)<\/nav>/g, (m, inner) => `<nav class="tabs">${inner.replace(/<a\b[^>]*>[\s\S]*?<\/a>/g, keep)}</nav>`)
      .replace(/<a\b[^>]*class="btn[^"]*"[^>]*>[\s\S]*?<\/a>/g, keep);
  };
  const page = (req, res, title, body, { status = 200, active = '', wide = false } = {}) => {
    const headers = { 'Cache-Control': 'no-store' };
    if (req.flash) headers['Set-Cookie'] = cookie('flash', '', 0);
    const shown = hideForbidden(req.user, body);
    send(res, status, V.layout({ title, body: req.user && ctx.tabBadges ? ctx.tabBadges(req.user, shown) : shown, shop: S().shop, user: req.user, flash: req.flash, active, wide, allow: (href) => canOpen(req.user, href), tasks: req.user && ctx.myTasks ? ctx.myTasks(req.user) : [], bell: req.user && ctx.bell ? ctx.bell(req.user) : null }), headers);
  };
  const barePage = (res, title, body, status = 200) => send(res, status, V.layout({ title, body, shop: S().shop, bare: true }), { 'Cache-Control': 'no-store' });
  const back = (req, fallback) => {
    const ref = req.headers.referer;
    try { const u = new URL(ref); if (u.host === req.headers.host) return u.pathname + u.search; } catch { /* ignore */ }
    return fallback;
  };
  const baseUrl = (req) => {
    const proto = (req.headers['x-forwarded-proto'] || (config.cookieSecure ? 'https' : 'http')).split(',')[0].trim();
    return `${proto}://${req.headers.host}`;
  };
  /** Run fn; on UserError redirect back with an error flash. */
  const attempt = async (res, to, fn) => {
    try { return await fn(); } catch (e) {
      if (!(e instanceof UserError)) throw e;
      redirect(res, to, { type: 'error', text: e.message });
    }
  };

  // ---------------------------------------------------------------- router
  const routes = [];
  const on = (method, path, handler, { auth = true, perm = null } = {}) => {
    const keys = [];
    const re = new RegExp(`^${path.replace(/\./g, '\\.').replace(/:(\w+)/g, (_, k) => (keys.push(k), k === 'id' ? '(\\d+)' : '([^/]+)'))}$`);
    routes.push({ method, re, keys, handler, auth, perm });
  };

  // ================================================================ public
  on('GET', '/favicon.ico', (req, res) => send(res, 301, '', { Location: '/public/favicon.svg' }), { auth: false });
  on('GET', '/healthz', (req, res) => send(res, 200, 'ok', { 'Content-Type': 'text/plain' }), { auth: false });

  on('GET', '/setup', (req, res) => (repo.countUsers() ? redirect(res, '/login') : barePage(res, 'Setup', V.setupPage({}))), { auth: false });
  on('POST', '/setup', async (req, res) => {
    if (repo.countUsers()) return redirect(res, '/login');
    const b = await formBody(req);
    try {
      const id = repo.createUser({ name: b.get('name'), username: b.get('username'), password: b.get('password'), role: 'admin' });
      startSession(res, id, '/');
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      barePage(res, 'Setup', V.setupPage({ error: e.message }), 400);
    }
  }, { auth: false });

  on('GET', '/login', (req, res) => {
    if (!repo.countUsers()) return redirect(res, '/setup');
    if (req.user) return redirect(res, '/');
    barePage(res, 'Sign in', V.loginPage({ shop: S().shop }));
  }, { auth: false });

  on('POST', '/login', async (req, res) => {
    const ip = clientIp(req);
    const f = failedLogins.get(ip);
    if (f && f.until > Date.now()) return barePage(res, 'Sign in', V.loginPage({ shop: S().shop, error: 'Too many attempts. Try again in a few minutes.' }), 429);
    const b = await formBody(req);
    const u = repo.getUserByUsername(b.get('username'));
    const ok = verifyPassword(b.get('password') || '', u?.password_hash || 'scrypt$AAAA$AAAA') && u?.active;
    if (!ok) {
      const n = (f?.n || 0) + 1;
      failedLogins.set(ip, { n, until: n >= 5 ? Date.now() + 10 * 60 * 1000 : 0 });
      return barePage(res, 'Sign in', V.loginPage({ shop: S().shop, error: u && !u.active ? 'This account is disabled.' : 'Wrong username or password' }), 401);
    }
    failedLogins.delete(ip);
    repo.touchLogin(u.id);
    const next = b.get('next');
    startSession(res, u.id, next && next.startsWith('/') && !next.startsWith('//') ? next : '/');
  }, { auth: false });

  function startSession(res, userId, to) {
    const token = newToken();
    repo.createSession(token, userId, SESSION_TTL);
    send(res, 303, '', { Location: to, 'Set-Cookie': cookie('sid', token, SESSION_TTL / 1000) });
  }

  on('GET', '/track', (req, res) => {
    const invoice = (req.url_.searchParams.get('invoice') || '').trim();
    const phone = (req.url_.searchParams.get('phone') || '').trim();
    const shop = { ...S().shop, invoicePrefix: S().invoicePrefix };
    let order = null;
    let error = '';
    if (invoice && phone) { // the order-page link only fills the invoice: just show the form then
      if (!trackLimiter(clientIp(req))) error = 'Too many lookups. Please wait a few minutes.';
      else {
        const o = repo.getOrderByInvoice(invoice);
        if (o && normalizePhone(phone) === o.customer_phone) order = o;
        else error = 'No order found with that invoice number and phone. Please check both.';
      }
    }
    send(res, error ? 404 : 200, V.layout({ title: 'Track order', body: V.trackPage({ order, error, invoice, phone, shop }), shop, bare: true }), { 'Cache-Control': 'no-store' });
  }, { auth: false });

  // ================================================================ dashboard
  on('POST', '/logout', (req, res) => {
    repo.deleteSession(req.cookies.sid);
    send(res, 303, '', { Location: '/login', 'Set-Cookie': cookie('sid', '', 0) });
  });

  on('GET', '/', (req, res) => {
    if (!can(req.user, 'dashboard:view')) { // no dashboard access → welcome screen with today's work start
      const shortcuts = [['/orders/new', '＋', 'New order'], ['/orders', '🧾', 'Orders'], ['/packing', '📦', 'Packing'], ['/customers', '👥', 'Customers'], ['/products', '🏷', 'Products'],
        ['/purchases/list', '🛒', 'Purchases'], ['/courier', '🚚', 'Courier'], ['/reports', '📊', 'Reports'], ['/hrm', '⏱', 'HRM']].filter(([h]) => canOpen(req.user, h));
      return page(req, res, 'Welcome', V.welcomePage({ user: req.user, work: ctx.hrm?.myDay(req.user.id) || {}, shortcuts, shop: S().shop, tzHours: Number(tz.match(/-?\d+/)[0]) }), { active: 'dash' });
    }
    page(req, res, 'Dashboard', V.dashboardPage(repo.dashboard(), { steadfastOn: courier.configured, user: req.user, extra: [ctx.auditorAlertLine?.(req.user)].filter(Boolean) }), { active: 'dash' });
  });

  // ================================================================ orders
  on('GET', '/orders', (req, res) => {
    const sp = req.url_.searchParams;
    const f = { status: sp.get('status') || '', q: (sp.get('q') || '').trim(), source: sp.get('source') || '', from: sp.get('from') || '', to: sp.get('to') || '', cod: sp.get('cod') || '', tag: sp.get('tag') || '', up: ['uploaded', 'not_uploaded', 'printed', 'not_printed', 'reprinted'].includes(sp.get('up')) ? sp.get('up') : '', sort: /^(date|inv|up|print)_(asc|desc)$/.test(sp.get('sort') || '') ? sp.get('sort') : '', per: ['100', '200'].includes(sp.get('per')) ? sp.get('per') : '', all: sp.get('all') === '1' ? '1' : '' };
    if (f.all && f.q) f.status = ''; // 🔎 "All statuses": the search looks through every status, not only this tab
    if (f.status === 'all') f.status = ''; // every status (no tab for it; used by links and searches)
    else if (f.status && f.status !== 'with_courier' && f.status !== 'prebook' && f.status !== 'packed' && !STATUSES.includes(f.status)) {
      return redirect(res, `/orders${V.qs({ ...f, status: '' })}`, { type: 'error', text: `Unknown status filter "${f.status.slice(0, 40)}" — showing pending orders` });
    }
    // No "All" tab: the list opens on Pending. A search, tag, source, date or special filter still looks through every status.
    else if (!f.status && !f.q && !f.cod && !f.tag && !f.source && !f.from && !f.to && !f.up) f.status = 'pending'; // (per page doesn't count as a filter)
    syncSoon(); // courier statuses refresh in the background when the Orders page is opened (at most every 5 minutes)
    // Pending: one long page (every order, just scroll). Other tabs: 50 / 100 / 200 per page.
    const pageSize = f.status === 'pending' ? 5000 : Number(f.per) || 50;
    const pg = Math.max(1, Number(sp.get('page')) || 1);
    const r = repo.listOrders({ ...f, search: f.q, limit: pageSize, offset: (pg - 1) * pageSize });
    page(req, res, 'Orders', V.ordersPage({ ...r, f, page: pg, pageSize, sources: repo.orderSources(), user: req.user, steadfastOn: courier.configured, dupCount: repo.duplicateCount(), notUploaded: repo.notUploadedCount(), prebookCount: repo.prebookCount(), returnCount: repo.pendingReturnCount(),
      statusTags: S().statusTags, allTags: repo.allTags(), panelUrl: S().panelUrl, smsReady: smsReady() }), { active: 'orders', wide: true });
  }, { perm: 'orders.list:view' });

  const formPage = (req, res, { mode = 'new', order, values, error, status = 200 }) =>
    page(req, res, mode === 'edit' ? `Edit ${order.invoice_no}` : 'New order',
      V.orderFormPage({ mode, order, values, error, products: (() => { const sold = repo.soldQtyByProduct(); const s30 = repo.soldRecent(30); const all = repo.listProducts(); const sc = sizeColors(all); return all.map((p) => ({ ...p, size_color: sc.get(p.id), list_price: repo.listPrice(p), next_lot: repo.nextLot(p.id), sold: sold.get(p.id) || 0, s30: s30.get(p.id) || 0, batches: repo.batches(p.id, mode === 'edit' ? order.id : null) })); })(), settings: S(), sources: repo.orderSources() }), { status, active: 'orders' });

  // New order: paste the message an agent copied (🧾 Create order) → order details to fill in
  on('POST', '/orders/agent-message', async (req, res) => {
    const b = await formBody(req);
    json(res, 200, parseAgentMessage(String(b.get('text') || '').slice(0, 20000), repo.listProducts(), S(), learned()));
  }, { perm: 'orders.create:edit' });
  const learned = () => learnedIndex(ctx.db.prepare('SELECT kind, key, value FROM paste_learn').all());
  /** After an order made from a pasted message is saved: keep the message on the order and learn from what staff did. */
  const keepPasted = (id, values, user) => {
    const text = String(values.agent_msg || '').slice(0, 20000).trim();
    if (!text) return;
    ctx.db.prepare('UPDATE orders SET agent_msg = ? WHERE id = ?').run(text, id);
    try {
      const o = repo.getOrder(id);
      const rows = learnFromOrder(text, { items: o.items, customer_name: o.customer_name, customer_address: o.customer_address, customer_phone: o.customer_phone }, repo.listProducts(), S(), learned());
      const up = ctx.db.prepare("INSERT INTO paste_learn (kind, key, value) VALUES (?,?,?) ON CONFLICT(kind, key) DO UPDATE SET value = excluded.value, n = n + 1, updated_at = datetime('now')");
      for (const r of rows) if (r.key && r.key.length <= 200) up.run(r.kind, r.key, r.value);
      if (rows.length) repo.addEvent(id, 'note', `📋 Pasted message: learned ${rows.length} thing${rows.length === 1 ? '' : 's'} for next time`, user?.name);
    } catch { /* learning is best-effort */ }
  };

  on('GET', '/orders/new', (req, res) => {
    const sp = req.url_.searchParams;
    let values = {};
    const copy = repo.getOrder(Number(sp.get('copy')));
    if (copy) {
      values = { customer_name: copy.customer_name, customer_phone: copy.customer_phone, customer_address: copy.customer_address, delivery_zone: copy.delivery_zone,
        delivery_charge: copy.delivery_charge, source: copy.source, items: copy.items.map((i) => ({ product_id: i.product_id, qty: i.qty })) };
    } else if (sp.get('phone')) {
      const c = repo.getCustomerByPhone(sp.get('phone'));
      values = c ? { customer_phone: c.phone, customer_name: c.name, customer_address: c.address } : { customer_phone: sp.get('phone') };
    }
    formPage(req, res, { values });
  }, { perm: 'orders.create:edit' });

  const orderInput = (b) => {
    const pids = b.getAll('product_id');
    const qtys = b.getAll('qty');
    const keys = b.getAll('lot_key');
    const prices = b.getAll('price'); // selling price per line — staff can change it
    const gk = b.getAll('gift_kind'); // ৳0 lines: 'contest' = contest gift (no 10% limit), else a normal (purchase) gift
    const values = Object.fromEntries(b);
    values.items = pids.map((p, i) => ({ product_id: p, qty: qtys[i], lot_key: keys[i] || '', price: prices.length === pids.length ? prices[i] : undefined, gift_kind: gk.length === pids.length && gk[i] === 'contest' ? 'contest' : '' }));
    values.prices_from_form = prices.length === pids.length;
    values.allow_blocked = b.get('allow_blocked') === '1';
    return values;
  };

  const SEQ_BIG = [3, 5, 7, 10, 13, 15, 18, 20]; // New order: "this is the Xth order" is shown big only on these, and they need a gift
  /** New order rules: one pending order per number; on the 3rd, 5th, 7th… order a gift (a product at ৳0) is required. */
  const newOrderRules = (values) => {
    const phone = normalizePhone(values.customer_phone);
    if (!phone) return;
    const open = repo.pendingOrderFor(phone);
    if (open) throw new UserError(`${phone} already has a pending order (${open.invoice_no}). Add the products to that order instead of creating another one.`);
    const seq = repo.customerSeq(phone);
    const gift = values.items.some(isGift);
    if (SEQ_BIG.includes(seq) && !gift) throw new UserError(`🎁 This is ${phone}'s ${ordinal(seq)} order — add a gift: a product with price ৳0.`);
  };
  // 🎁 a gift (price ৳0) may be worth at most 10% of the other products in the order (gift at its regular price)
  const isGift = (i) => Number(i.product_id) > 0 && i.price !== undefined && i.price !== null && String(i.price).trim() !== '' && Number(i.price) === 0;
  const giftRule = (items) => {
    const gifts = items.filter((i) => isGift(i) && i.gift_kind !== 'contest'); // contest gifts have no limit
    if (!gifts.length) return;
    const qty = (i) => Math.max(1, Math.round(Number(i.qty) || 1));
    const giftValue = gifts.reduce((t, i) => t + (repo.getProduct(Number(i.product_id))?.price || 0) * qty(i), 0);
    const others = items.filter((i) => Number(i.product_id) > 0 && !isGift(i)).reduce((t, i) => {
      const p = repo.getProduct(Number(i.product_id));
      const price = i.price !== undefined && i.price !== null && String(i.price).trim() !== '' ? Number(i.price) || 0 : (p ? repo.listPrice(p) : 0);
      return t + price * qty(i);
    }, 0);
    const max = Math.floor(others * 0.1);
    if (giftValue > max) throw new UserError(`🎁 Gift value ${V.tk(giftValue)} is more than 10% of the other products (${V.tk(others)}). Choose a gift worth up to ${V.tk(max)} — or mark it as a contest gift.`);
  };

  on('POST', '/orders', async (req, res) => {
    const values = orderInput(await formBody(req));
    try {
      newOrderRules(values);
      giftRule(values.items);
      const id = repo.createOrder(values, req.user);
      keepPasted(id, values, req.user);
      const o = repo.getOrder(id);
      autoSmsOnCreate(id, req.user, req);
      runHooks('orderCreated', id, req.user);
      const smsNote = S().sms.autoOnCreate && smsReady() ? ' · SMS sending to customer' : '';
      redirect(res, `/orders/new?created=${id}`, { type: 'ok', text: `Order ${o.invoice_no} created — collect ${V.tk(o.cod)}${smsNote}`, link: { href: `/orders/${id}`, label: 'View order →' } });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      formPage(req, res, { values, error: e.message, status: 400 });
    }
  }, { perm: 'orders.create:edit' });

  on('GET', '/orders/export.csv', (req, res) => {
    const sp = req.url_.searchParams;
    const cols = ['invoice_no', 'created_at', 'customer_name', 'customer_phone', 'customer_address', 'items_text', 'source', 'delivery_zone', 'subtotal', 'delivery_charge', 'discount', 'total', 'paid',
      'status', 'consignment_id', 'tracking_code', 'courier_status', 'courier_charge', 'cod_received', 'created_by'];
    const csvCell = (v) => {
      let s = String(v ?? '');
      if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // block spreadsheet formula injection
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = repo.exportOrders({ from: sp.get('from'), to: sp.get('to'), status: sp.get('status') });
    const lines = [cols.join(','), ...rows.map((o) => cols.map((c) => csvCell(c === 'created_at' ? V.fmtDate(o[c]) : o[c])).join(','))];
    send(res, 200, `\uFEFF${lines.join('\r\n')}`, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="orders-${daysAgo(0, tz)}.csv"` });
  }, { perm: 'orders.list:view&export:view' });

  on('GET', '/orders/print', (req, res) => {
    const ids = (req.url_.searchParams.get('ids') || '').split(',').map(Number).filter(Boolean).slice(0, 200);
    const type = req.url_.searchParams.get('type') === 'label' ? 'label' : 'invoice';
    const orders = repo.getOrders(ids);
    if (!orders.length) return page(req, res, 'Not found', V.notFoundPage(), { status: 404 });
    repo.markPrinted(orders.map((o) => o.id), type, req.user);
    send(res, 200, V.printPage(orders, type, S().shop, req.url_.searchParams.get('layout')));
  }, { perm: 'orders.print:view' });

  on('GET', '/orders/picklist', (req, res) => {
    const sp = req.url_.searchParams;
    const ids = (sp.get('ids') || '').split(',').map(Number).filter(Boolean).slice(0, 500);
    const status = ['pending', 'confirmed'].includes(sp.get('status')) ? sp.get('status') : 'pending';
    send(res, 200, V.pickListPage({ ...repo.pickList({ ids, status }), status, ids, shop: S().shop }), { 'Cache-Control': 'no-store' });
  }, { perm: 'orders.print:view' });

  on('GET', '/orders/needed', (req, res) => send(res, 200, V.neededPage({ rows: repo.neededStock(), shop: S().shop })), { perm: 'orders.print:view' });

  on('POST', '/orders/bulk', async (req, res) => {
    const b = await formBody(req);
    const action = b.get('action');
    const ids = b.getAll('order_id').map(Number).filter(Boolean).slice(0, 200);
    const to = back(req, '/orders');
    if (!ids.length) return redirect(res, to, { type: 'error', text: 'Select at least one order' });
    if (action.startsWith('print_') && !can(req.user, 'orders.print:view')) return redirect(res, to, { type: 'error', text: 'You don’t have access to printing' });
    if (action === 'print_picklist') return redirect(res, `/orders/picklist?ids=${ids.join(',')}`);
    if (action === 'print_invoices' || action === 'print_labels') {
      return redirect(res, `/orders/print?ids=${ids.join(',')}&type=${action === 'print_labels' ? 'label' : 'invoice'}`);
    }
    const perms = { send: 'courier.page:edit', cod_received: 'courier.cod:edit', confirm: 'orders.status:edit', ship: 'orders.status:edit', unpack: 'orders.status:edit', to_pending: 'orders.status:edit', cancel: 'orders.status:edit' };
    if (!perms[action]) return redirect(res, to, { type: 'error', text: 'Choose an action' });
    if (!can(req.user, perms[action])) return redirect(res, to, { type: 'error', text: 'You don’t have access to do that' });
    let ok = 0;
    const failed = []; const uploadedCancelled = [];
    for (const id of ids) {
      try {
        const o = repo.getOrder(id);
        if (!o) continue;
        if (action === 'confirm') {
          if (o.status !== 'pending') throw new UserError(`${o.invoice_no} is ${o.status}`);
          repo.setStatus(id, 'confirmed', { user: req.user });
        } else if (action === 'ship') {
          repo.moveOrder(id, 'ship', req.user); // not scanned at packing → shipped with a ⚠ sign
        } else if (action === 'unpack') {
          repo.moveOrder(id, 'unpack', req.user);
        } else if (action === 'to_pending') {
          repo.moveOrder(id, 'pending', req.user);
        } else if (action === 'cancel') {
          if (!['pending', 'confirmed'].includes(o.status)) throw new UserError(`${o.invoice_no} can’t be cancelled (${o.status})`);
          repo.setStatus(id, 'cancelled', { user: req.user });
          if (o.consignment_id) { // already uploaded: courier updates must not reopen it; the parcel is cancelled in Steadfast by hand
            repo.lockCancelled(id);
            uploadedCancelled.push(o.invoice_no);
          }
        } else if (action === 'send') {
          await sendOrder(repo, courier, id, req.user);
        } else if (action === 'cod_received') {
          repo.markCodReceived(id, true, req.user);
        }
        ok++;
      } catch (e) {
        if (action === 'send') repo.addEvent(id, 'error', `Send to Steadfast failed: ${e.message}`, req.user.name);
        failed.push(e.message);
      }
    }
    const steadfastNote = uploadedCancelled.length ? ` — also cancel ${uploadedCancelled.join(', ')} in your Steadfast panel` : '';
    const verb = { confirm: 'Confirmed', ship: 'Shipped', unpack: 'Moved back to pending:', to_pending: 'Moved back to pending:', cancel: 'Cancelled', send: 'Sent to Steadfast:', cod_received: 'Marked COD received:' }[action];
    redirect(res, to, { type: failed.length ? 'error' : 'ok', text: `${verb} ${ok} order${ok === 1 ? '' : 's'}${failed.length ? `. ${failed.length} skipped — ${failed.slice(0, 3).join('; ')}` : ''}${steadfastNote}` });
  }, { perm: 'orders.list:view' });

  on('GET', '/orders/:id', (req, res, { id }) => {
    const o = repo.getOrder(id);
    if (!o) return page(req, res, 'Not found', V.notFoundPage(), { status: 404 });
    const customer = repo.getCustomerByPhone(o.customer_phone);
    if (can(req.user, 'inventory.lots:view')) o.trace = repo.orderTrace(id); // product source card
    page(req, res, o.invoice_no, V.orderPage(o, { tasks: ctx.orderTasks ? ctx.orderTasks(o.id) : [], steadfastOn: courier.configured, customer, stats: repo.customerStats(o.customer_phone), user: req.user, shop: S().shop, shortages: ['pending', 'cancelled', 'returned'].includes(o.status) ? repo.stockShortages(id) : [],
      smsReady: smsReady(), smsLog: repo.orderSms(id), panelUrl: S().panelUrl, statusTags: S().statusTags,
      smsDraft: renderTemplate(S().sms.template, orderVars(o, { shop: S().shop, trackingBase: S().publicUrl || baseUrl(req) })) }), { active: 'orders' });
  }, { perm: 'orders.list:view' });

  on('GET', '/orders/:id/edit', (req, res, { id }) => {
    const o = repo.getOrder(id);
    if (!o) return page(req, res, 'Not found', V.notFoundPage(), { status: 404 });
    // pending orders can be edited even after upload / packing; confirmed only before upload; never once shipped
    if (o.status !== 'pending' && (o.consignment_id || o.status !== 'confirmed')) return redirect(res, `/orders/${id}`, { type: 'error', text: 'This order can no longer be edited (only pending orders, or confirmed orders not uploaded)' });
    formPage(req, res, { mode: 'edit', order: o });
  }, { perm: 'orders.edit:edit' });

  on('POST', '/orders/:id/edit', async (req, res, { id }) => {
    const values = orderInput(await formBody(req));
    try {
      giftRule(values.items);
      repo.updateOrder(id, values, req.user);
      runHooks('orderEdited', id, req.user);
      const after = repo.getOrder(id); const up = after.consignment_id;
      const short = after.status === 'pending' && !after.stock_held ? repo.stockShortages(id) : [];
      const waits = short.length ? ` — ${shortageText(short)}, so it’s Pending and waits for stock (takes it when the purchase arrives)` : '';
      redirect(res, `/orders/${id}`, { type: waits ? 'warn' : 'ok', text: `${up ? 'Order updated — it’s already uploaded to Steadfast, so change the parcel there too if needed' : 'Order updated'}${waits}` });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      const o = repo.getOrder(id);
      if (!o) return page(req, res, 'Not found', V.notFoundPage(), { status: 404 });
      formPage(req, res, { mode: 'edit', order: o, values, error: e.message, status: 400 });
    }
  }, { perm: 'orders.edit:edit' });

  on('POST', '/orders/:id/status', async (req, res, { id }) => {
    const b = await formBody(req);
    await attempt(res, `/orders/${id}`, () => {
      const changed = repo.setStatus(id, b.get('status'), { user: req.user });
      redirect(res, `/orders/${id}`, { type: 'ok', text: changed ? `Marked ${String(b.get('status')).replace(/_/g, ' ')}` : 'No change' });
    });
  }, { perm: 'orders.status:edit' });

  on('POST', '/orders/:id/force-cancel', async (req, res, { id }) => {
    const b = await formBody(req);
    await attempt(res, `/orders/${id}`, () => {
      const o = repo.forceCancel(id, { reason: b.get('reason'), restock: b.get('restock') === '1', user: req.user });
      redirect(res, back(req, `/orders/${id}`), { type: 'ok', text: `${o.invoice_no} force-cancelled${o.consignment_id ? ' — also cancel the parcel in your Steadfast panel' : ''}` });
    });
  }, { perm: 'admin' });

  on('POST', '/orders/:id/payment', async (req, res, { id }) => {
    const b = await formBody(req);
    await attempt(res, `/orders/${id}`, () => {
      repo.recordPayment(id, b.get('paid'), req.user);
      redirect(res, `/orders/${id}`, { type: 'ok', text: 'Advance payment updated' });
    });
  }, { perm: 'orders.edit:edit' });

  on('POST', '/orders/:id/cod', async (req, res, { id }) => {
    const b = await formBody(req);
    await attempt(res, `/orders/${id}`, () => {
      repo.markCodReceived(id, b.get('received') === '1', req.user);
      redirect(res, `/orders/${id}`, { type: 'ok', text: 'COD status updated' });
    });
  }, { perm: 'courier.cod:edit' });

  on('POST', '/orders/:id/note', async (req, res, { id }) => {
    const msg = String((await formBody(req)).get('message') || '').trim().slice(0, 300);
    if (msg && repo.getOrder(id)) repo.addEvent(id, 'note', msg, req.user.name);
    redirect(res, `/orders/${id}`);
  }, { perm: 'orders.list:edit' });

  on('GET', '/orders/:id/return', (req, res, { id }) => {
    const o = repo.getOrder(id);
    if (!o) return page(req, res, 'Not found', V.notFoundPage(), { status: 404 });
    if (!o.stock_held || !['pending_return', 'shipped', 'in_transit', 'on_hold', 'partial_delivered'].includes(o.status)) return redirect(res, `/orders/${id}`, { type: 'error', text: 'This order has nothing waiting to be received' });
    page(req, res, `Receive return ${o.invoice_no}`, V.returnPage(o), { active: 'orders' });
  }, { perm: 'orders.returns:edit' });

  on('POST', '/orders/:id/return', async (req, res, { id }) => {
    const b = await formBody(req);
    const received = {};
    for (const [k, v] of b) if (k.startsWith('qty_')) received[Number(k.slice(4))] = v;
    await attempt(res, `/orders/${id}/return`, () => {
      const st = repo.receiveReturn(id, received, req.user);
      redirect(res, `/orders/${id}`, { type: 'ok', text: `Return received — items back in stock. Order is now ${st === 'returned' ? 'Returned' : 'Partial'}` });
    });
  }, { perm: 'orders.returns:edit' });

  on('POST', '/orders/:id/prebook-confirm', async (req, res, { id }) => {
    await formBody(req);
    const to = back(req, `/orders/${id}`);
    await attempt(res, to, () => {
      repo.confirmPrebook(id, req.user);
      redirect(res, to, { type: 'ok', text: `${repo.getOrder(id).invoice_no}: customer confirmed` });
    });
  }, { perm: 'orders.list:edit' });

  on('POST', '/orders/:id/tags', async (req, res, { id }) => {
    const b = await formBody(req);
    const to = back(req, `/orders/${id}`);
    await attempt(res, to, () => {
      repo.changeTag(id, b.get('kind') === 'status_tags' ? 'status_tags' : 'tags', b.get('tag'), b.get('action') !== 'remove', req.user);
      redirect(res, to);
    });
  }, { perm: 'orders.list:edit' });

  on('POST', '/orders/:id/sms', async (req, res, { id }) => {
    const b = await formBody(req);
    const to = back(req, `/orders/${id}`);
    if (!repo.getOrder(id)) return redirect(res, to, { type: 'error', text: 'Order not found' });
    if (!smsReady()) return redirect(res, to, { type: 'error', text: 'SMS is not set up yet (Settings → SMS)' });
    const msg = (b.get('message') || '').trim();
    const r = await sendOrderSms(id, { kind: msg ? 'manual' : 'order_created', message: msg || undefined, user: req.user, trackingBase: baseUrl(req) });
    redirect(res, to, { type: r.ok ? 'ok' : 'error', text: r.ok ? 'SMS sent' : `SMS failed: ${String(r.response).slice(0, 150)}` });
  }, { perm: 'orders.sms:edit' });

  on('POST', '/orders/:id/send', async (req, res, { id }) => {
    try {
      const c = await sendOrder(repo, courier, id, req.user);
      redirect(res, `/orders/${id}`, { type: 'ok', text: `Sent to Steadfast — tracking ${c.tracking_code}` });
    } catch (e) {
      repo.addEvent(id, 'error', `Send to Steadfast failed: ${e.message}`, req.user.name);
      redirect(res, `/orders/${id}`, { type: 'error', text: e.message });
    }
  }, { perm: 'courier.page:edit' });

  on('POST', '/orders/:id/refresh', async (req, res, { id }) => {
    try {
      const s = await refreshOrder(repo, courier, id);
      redirect(res, `/orders/${id}`, { type: 'ok', text: `Steadfast status: ${String(s).replace(/_/g, ' ')}` });
    } catch (e) {
      redirect(res, `/orders/${id}`, { type: 'error', text: e.message });
    }
  }, { perm: 'courier.page:edit' });

  // ================================================================ packing station
  const packingJson = (o) => ({
    id: o.id, invoice_no: o.invoice_no, status: o.status, customer_name: o.customer_name, customer_phone: o.customer_phone,
    customer_address: o.customer_address, note: o.note, cod: o.cod, tracking_code: o.tracking_code,
    packed_at: o.packed_at ? V.fmtDate(o.packed_at) : null, packed_by: o.packed_by,
    lines: repo.packingList(o),
  });

  on('GET', '/packing', (req, res) => page(req, res, 'Packing', V.packingPage({ requirePacking: S().requirePacking }), { active: 'packing' }), { perm: 'orders.packing:view' });

  on('GET', '/packing/lookup', (req, res) => {
    const code = (req.url_.searchParams.get('code') || '').trim();
    const o = repo.findOrderByScan(code);
    if (!o) return json(res, 404, { error: `No order found for “${code}”` });
    const problem = repo.packingProblem(o);
    if (problem) return json(res, 409, { error: problem, order: { id: o.id, invoice_no: o.invoice_no, status: o.status } });
    json(res, 200, { order: { ...packingJson(o), tasks: ctx.orderTasks ? ctx.orderTasks(o.id) : [] } });
  }, { perm: 'orders.packing:view' });

  // quick pack: scan the invoice or parcel ID only → Pending goes to Packed
  on('POST', '/packing/quick', async (req, res) => {
    let body;
    try { body = JSON.parse(await rawBody(req)); } catch { return json(res, 400, { error: 'Bad request' }); }
    try {
      const found = repo.findOrderByScan(body.code);
      const open = found && ctx.orderTasks ? ctx.orderTasks(found.id) : [];
      if (open.length) throw new UserError(`${found.invoice_no}: finish the task first — ${open.map((t) => `${t.label} — ${t.text}`).join('; ')}`);
      const o = repo.quickPack(body.code, req.user);
      json(res, 200, { ok: true, order: { id: o.id, invoice_no: o.invoice_no, customer_name: o.customer_name, items: o.items.reduce((t, i) => t + i.qty, 0), cod: o.total - o.paid } });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      json(res, 422, { error: e.message });
    }
  }, { perm: 'orders.packing:edit' });
  // ★ favourite product (shared by everyone; shown first in "Click to add products")
  on('POST', '/products/:id/favorite', async (req, res, { id }) => {
    const p = repo.getProduct(id);
    if (!p) return json(res, 404, { error: 'Product not found' });
    const fav = p.favorite ? 0 : 1;
    db.prepare('UPDATE products SET favorite = ? WHERE id = ?').run(fav || null, id);
    json(res, 200, { fav });
  });

  // "Scan NOT packed": the pending orders to keep, then everything else goes to Packed
  on('GET', '/packing/pending', (req, res) => json(res, 200, { orders: repo.packablePending() }), { perm: 'orders.packing:view' });
  on('POST', '/packing/keep', async (req, res) => {
    let body; try { body = JSON.parse(await rawBody(req)); } catch { return json(res, 400, { error: 'Bad request' }); }
    const o = repo.findOrderByScan(body.code);
    if (!o) return json(res, 404, { error: `No order found for “${String(body.code || '').trim().slice(0, 40)}”` });
    if (o.status !== 'pending') return json(res, 422, { error: `${o.invoice_no} is ${o.status.replace(/_/g, ' ')} — not a pending order` });
    if (o.packed_at) return json(res, 422, { error: `${o.invoice_no} is already packed` });
    json(res, 200, { order: { id: o.id, invoice_no: o.invoice_no, customer_name: o.customer_name } });
  }, { perm: 'orders.packing:view' });
  on('POST', '/packing/pack-others', async (req, res) => {
    let body; try { body = JSON.parse(await rawBody(req)); } catch { return json(res, 400, { error: 'Bad request' }); }
    const except = new Set((Array.isArray(body.except) ? body.except : []).map(Number));
    const short = repo.packablePending().filter((o) => !except.has(o.id) && o.short.length);
    if (short.length) return json(res, 422, { error: `${short.length} order${short.length === 1 ? '' : 's'} need products that are out of stock (${short.slice(0, 3).map((o) => o.invoice_no).join(', ')}${short.length > 3 ? '…' : ''}) — add the stock or scan them as not packed first` });
    const r = repo.packOthers(Array.isArray(body.except) ? body.except : [], req.user, (id) => {
      const open = ctx.orderTasks ? ctx.orderTasks(id) : [];
      return open.length ? `open task — ${open[0].text}` : null;
    });
    json(res, 200, r);
  }, { perm: 'orders.packing:edit' });

  on('POST', '/packing/:id', async (req, res, { id }) => {
    let body;
    try { body = JSON.parse(await rawBody(req)); } catch { return json(res, 400, { error: 'Bad request' }); }
    try {
      const open = ctx.orderTasks ? ctx.orderTasks(id) : [];
      if (open.length) throw new UserError(`Finish the task on this order first: ${open.map((t) => `${t.label} — ${t.text}`).join('; ')}`);
      const o = repo.markPacked(id, body.scans, req.user);
      json(res, 200, { ok: true, order: packingJson(o) });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      json(res, 422, { error: e.message });
    }
  }, { perm: 'orders.packing:edit' });

  // ================================================================ customers
  on('GET', '/customers', (req, res) => {
    const sp = req.url_.searchParams;
    const search = (sp.get('q') || '').trim();
    const filter = sp.get('filter') || '';
    const pageSize = 50;
    const pg = Math.max(1, Number(sp.get('page')) || 1);
    const r = repo.listCustomers({ search, filter, limit: pageSize, offset: (pg - 1) * pageSize });
    page(req, res, 'Customers', V.customersPage({ ...r, search, filter, page: pg, pageSize }), { active: 'customers' });
  }, { perm: 'customers:view' });

  on('GET', '/customers/import', (req, res) => page(req, res, 'Import customers', V.customerImportPage({}), { active: 'customers' }), { perm: 'customers:edit' });

  on('POST', '/customers/import', async (req, res) => {
    const b = await formBody(req, 8_000_000);
    try {
      const r = repo.importCustomers(b.get('csv'));
      redirect(res, '/customers', { type: r.skipped.length ? 'error' : 'ok', text: `Imported: ${r.added} new, ${r.updated} updated${r.skipped.length ? ` · ${r.skipped.length} row${r.skipped.length > 1 ? 's' : ''} skipped (no valid mobile number): line ${r.skipped.slice(0, 15).join(', ')}${r.skipped.length > 15 ? '…' : ''}` : ''}` });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      page(req, res, 'Import customers', V.customerImportPage({ error: e.message, csv: b.get('csv') }), { status: 400, active: 'customers' });
    }
  }, { perm: 'customers:edit' });

  on('GET', '/customers/lookup', (req, res) => {
    const phone = normalizePhone(req.url_.searchParams.get('phone'));
    if (!phone) return json(res, 200, { found: false, valid: false });
    const c = repo.getCustomerByPhone(phone);
    const editing = repo.getOrder(Number(req.url_.searchParams.get('order')) || 0);
    const seq = editing && editing.customer_phone === phone ? editing.cust_seq : repo.customerSeq(phone);
    const seqBig = SEQ_BIG.includes(seq); // big badge only on these order numbers (and a gift is needed)
    const open = repo.pendingOrderFor(phone, editing && editing.customer_phone === phone ? editing.id : null);
    const pending = open ? { id: open.id, invoice: open.invoice_no } : null;
    if (!c) return json(res, 200, { found: false, valid: true, seq, seqText: seq ? ordinal(seq) : '', seqBig, pending, pending });
    const st = repo.customerStats(phone);
    json(res, 200, { found: true, valid: true, id: c.id, name: c.name, address: c.address, blocked: !!c.blocked, note: c.note,
      stats: { orders: st.orders, delivered: st.delivered, returned: st.returned, returnRate: st.returnRate, risk: st.risk, cancelled: st.cancelled },
      old: c.old_orders || c.old_amount ? { orders: c.old_orders || 0, amount: c.old_amount || 0 } : null, seq, seqText: seq ? ordinal(seq) : '', seqBig, pending,
      history: repo.customerHistory(phone).map((o) => ({ id: o.id, invoice: o.invoice_no, status: o.status === 'pending' && o.packed_at ? 'packed' : o.status, total: o.total, date: String(o.created_at).slice(0, 10) })) });
  }, { perm: 'orders.list:view' });

  on('GET', '/customers/:id', (req, res, { id }) => {
    const c = repo.getCustomer(id);
    if (!c) return page(req, res, 'Not found', V.notFoundPage(), { status: 404 });
    page(req, res, c.name, V.customerPage({ c, stats: repo.customerStats(c.phone), orders: repo.customerOrders(c.phone) }), { active: 'customers' });
  }, { perm: 'customers:view' });

  on('POST', '/customers/:id', async (req, res, { id }) => {
    const b = await formBody(req);
    await attempt(res, `/customers/${id}`, () => {
      repo.updateCustomer(id, { name: b.get('name'), address: b.get('address'), note: b.get('note'), blocked: b.get('blocked') === '1' });
      redirect(res, `/customers/${id}`, { type: 'ok', text: 'Customer saved' });
    });
  }, { perm: 'customers:edit' });

  // ================================================================ products
  // products page: filter chips, 10/20/50/100 per page
  const productsView = (req, { edit = null, error = null, openForm = false } = {}) => {
    const sp = req.url_.searchParams;
    const search = (sp.get('q') || '').trim();
    const sort = String(sp.get('sort') || '').startsWith('cost') && !can(req.user, 'products') ? '' : sp.get('sort') || ''; // cost order only for people who see costs
    const filter = ['new', 'active', 'inactive', 'low', 'out', 'deleted'].includes(sp.get('filter')) ? sp.get('filter') : '';
    const per = [10, 20, 50, 100].includes(Number(sp.get('per'))) ? Number(sp.get('per')) : 20;
    const low = S().lowStock;
    const live = repo.listProducts({ search, sort });
    const everything = search ? repo.listProducts({}) : live;
    const isLow = (p) => p.stock > 0 && p.stock <= (p.reorder_level ?? low);
    const tests = { '': () => true, new: (p) => !p.checked_at, active: (p) => p.active, inactive: (p) => !p.active, low: isLow, out: (p) => p.stock <= 0 };
    const deleted = repo.listProducts({ search, sort, deleted: true });
    const list = filter === 'deleted' ? deleted : live.filter(tests[filter]);
    const counts = Object.fromEntries(Object.entries(tests).map(([k, t]) => [k || 'all', live.filter(t).length]));
    counts.deleted = deleted.length;
    const pages = Math.max(1, Math.ceil(list.length / per));
    const pg = Math.min(pages, Math.max(1, Number(sp.get('page')) || 1));
    return V.productsPage({ discountOn: repo.getSettings().agent_discount_on === '1', sizeColor: sizeColors(everything), products: list.slice((pg - 1) * per, pg * per), total: list.length, page: pg, per, filter, counts, lots: edit?.id && can(req.user, 'admin') ? repo.lotsForProduct(Number(edit.id)) : [],
      stockValue: live.reduce((s, p) => s + Math.max(0, p.stock) * (p.cost || p.price), 0),
      // whole inventory (not just the search): stock × cost price and stock × selling price
      // minus stock (orders taken while short) is left out: only products with stock above 0 count
      stockCost: everything.filter((p) => p.stock > 0).reduce((s, p) => s + p.stock * (p.cost || 0), 0),
      stockPrice: everything.filter((p) => p.stock > 0).reduce((s, p) => s + p.stock * (p.price || 0), 0),
      notesCard: (ctx.adminNotesCard ? ctx.adminNotesCard(req.user) : '') + (ctx.checkerBanner ? ctx.checkerBanner(req.user) : '') + (ctx.auditorBanner ? ctx.auditorBanner(req.user) : ''),
      edit, error, openForm, categories: repo.productCategories(), search, sort, user: req.user, lowStock: low });
  };
  // tiny fingerprint of the product list: product search boxes refresh by themselves when it changes
  on('GET', '/products/stamp', (req, res) => {
    const r = db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(id),0) AS m, COALESCE(SUM(stock),0) AS s, COALESCE(SUM(price),0) AS p, COALESCE(SUM(cost),0) AS c, COALESCE(SUM(active),0) AS a, COALESCE(SUM(favorite),0) AS f, COALESCE(SUM(LENGTH(name) + LENGTH(COALESCE(sku,'')) + LENGTH(COALESCE(image_url,''))),0) AS t, COALESCE(SUM(COALESCE(discount_price,0)),0) AS d FROM products WHERE deleted_at IS NULL").get();
    json(res, 200, { v: Object.values(r).join(':') });
  }); // any signed-in user (it's only a fingerprint)

  on('GET', '/products', (req, res) => {
    const sp = req.url_.searchParams;
    const editId = Number(sp.get('edit'));
    const edit = editId ? repo.getProduct(editId) : null;
    page(req, res, 'Products', productsView(req, { edit: edit && !edit.deleted_at ? edit : null, openForm: sp.get('new') === '1' }), { active: 'products', wide: true });
  }, { perm: 'inventory.products:view' });

  // Admin: correct a batch's lot no. / expiry (stock unchanged; logged in the stock ledger)
  on('POST', '/products/:id/lots/:lotId', async (req, res, { id, lotId }) => {
    const b = await formBody(req);
    const to = `/products?edit=${id}#batches`;
    const lot = db.prepare('SELECT * FROM lots WHERE id = ? AND product_id = ?').get(lotId, id);
    if (!lot) return redirect(res, to, { type: 'error', text: 'Batch not found' });
    const lotNo = String(b.get('lot_no') || '').trim().slice(0, 60);
    const expiry = String(b.get('expiry') || '').trim();
    if (!lotNo) return redirect(res, to, { type: 'error', text: 'Enter the lot / batch no.' });
    if (!/^\d{4}-(0[1-9]|1[0-2])-(0\d|[12]\d|3[01])$/.test(expiry)) return redirect(res, to, { type: 'error', text: 'Choose the expiry year, month and day' });
    if (lotNo === (lot.lot_no || '') && expiry === (lot.expiry || '')) return redirect(res, to, { type: 'ok', text: 'No change' });
    const oldKey = `${lot.lot_no || ''}|${lot.expiry || ''}`; const newKey = `${lotNo}|${expiry}`;
    db.exec('BEGIN');
    try {
      db.prepare('UPDATE lots SET lot_no = ?, expiry = ? WHERE id = ?').run(lotNo, expiry, lot.id);
      if (lot.purchase_item_id) db.prepare('UPDATE purchase_items SET lot_no = ?, expiry = ? WHERE id = ?').run(lotNo, expiry, lot.purchase_item_id);
      // orders that chose this batch keep pointing at it
      db.prepare(`UPDATE order_items SET lot_key = ? WHERE product_id = ? AND lot_key = ? AND order_id IN (SELECT id FROM orders WHERE status IN ('pending','confirmed','on_hold'))`).run(newKey, id, oldKey);
      const stock = db.prepare('SELECT stock FROM products WHERE id = ?').get(id)?.stock ?? 0;
      db.prepare('INSERT INTO stock_moves (product_id, delta, balance, reason, ref_type, ref_id, note, user_name) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, 0, stock, 'Batch edited', 'lot', lot.id, `Lot ${lot.lot_no || '—'} → ${lotNo} · Exp ${lot.expiry || '—'} → ${expiry}`, req.user.name);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    redirect(res, to, { type: 'ok', text: `Batch saved: Lot ${lotNo} · Exp ${expiry}` });
  }, { perm: 'admin' });

  // New added: mark a product (or all new ones) as checked, so it leaves the "New added" list
  on('POST', '/products/:id/checked', (req, res, { id }) => {
    const p = repo.getProduct(id);
    if (!p) return redirect(res, back(req, '/products'), { type: 'error', text: 'Product not found' });
    db.prepare("UPDATE products SET checked_at = datetime('now') WHERE id = ?").run(id);
    redirect(res, back(req, '/products?filter=new'), { type: 'ok', text: `${p.name}: checked` });
  }, { perm: 'inventory.products:edit' });
  on('POST', '/products/checked-all', (req, res) => {
    const n = db.prepare("UPDATE products SET checked_at = datetime('now') WHERE checked_at IS NULL AND deleted_at IS NULL").run().changes;
    redirect(res, '/products?filter=new', { type: 'ok', text: `${n} new product${n === 1 ? '' : 's'} marked as checked` });
  }, { perm: 'inventory.products:edit' });

  // admin: change price / cost / stock straight from the products list (saved as you type)
  on('POST', '/products/:id/inline', async (req, res, { id }) => {
    if (req.user?.role !== 'admin') return json(res, 403, { error: 'Admins only' });
    let b; try { b = JSON.parse(await rawBody(req)); } catch { return json(res, 400, { error: 'Bad request' }); }
    const p = repo.getProduct(id);
    if (!p || p.deleted_at) return json(res, 404, { error: 'Product not found' });
    const field = ['price', 'cost', 'stock'].includes(b.field) ? b.field : null;
    const v = Number(b.value);
    if (!field || !Number.isFinite(v) || Math.round(v) !== v || v < 0) return json(res, 422, { error: 'Type a whole number, 0 or more' });
    try {
      repo.saveProduct({ id: p.id, name: p.name, sku: p.sku, price: p.price, cost: p.cost, stock: p.stock, category: p.category, active: p.active, image_url: p.image_url, reorder_level: p.reorder_level, [field]: v }, req.user);
    } catch (e) {
      if (e instanceof UserError) return json(res, 422, { error: e.message });
      throw e;
    }
    const n = repo.getProduct(id);
    json(res, 200, { price: n.price, cost: n.cost, stock: n.stock, margin: n.cost && n.price ? Math.round(((n.price - n.cost) / n.price) * 100) : null });
  }, { perm: 'admin' });

  on('POST', '/products', async (req, res) => {
    const b = await formBody(req, 4e6);
    const values = Object.fromEntries(b);
    try {
      if (values.image_data) values.image_url = await savePhoto(values.image_data);
      delete values.image_data;
      // stock is never changed here — only purchases (and orders/returns) move stock
      const existing = values.id ? repo.getProduct(Number(values.id)) : null;
      if (values.id && (!existing || existing.deleted_at)) throw new UserError('Product not found');
      values.stock = existing ? existing.stock : 0;
      const savedId = repo.saveProduct({ ...values, id: values.id ? Number(values.id) : null, active: existing ? Boolean(existing.active) : true }, req.user); // active/inactive is changed with the Deactivate button
      const flagged = ctx.auditor ? ctx.auditor.productSaved(existing, existing ? existing.id : savedId, req.user, { warned: values.audit_ack === '1' }) : [];
      redirect(res, back(req, '/products').replace(/([?&])(edit|new)=[^&]*&?/g, '$1').replace(/[?&]$/, ''), flagged.length && can(req.user, 'admin')
        ? { type: 'warn', text: `Saved “${values.name}”. 🛡 Auditor: ${flagged[0].reason}`, link: { href: ctx.auditorLink ? ctx.auditorLink(req.user) : '/inventory/auditor', label: 'Review alert' } }
        : { type: 'ok', text: `Saved “${values.name}”` });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      const ex = values.id ? repo.getProduct(Number(values.id)) : null;
      page(req, res, 'Products', productsView(req, { edit: { ...values, stock: ex?.stock ?? 0, active: 1 }, error: e.message, openForm: true }), { status: 400, active: 'products' });
    }
  }, { perm: 'inventory.products:edit' });

  on('GET', '/products/barcodes', (req, res) => {
    const sp = req.url_.searchParams;
    const ids = (sp.get('ids') || '').split(',').map(Number).filter(Boolean);
    const copies = Math.min(200, Math.max(1, Number(sp.get('copies')) || 1));
    const products = ids.length ? ids.map((i) => repo.getProduct(i)).filter(Boolean) : repo.listProducts({ includeInactive: false });
    send(res, 200, V.barcodeSheet(products, copies, S().shop));
  }, { perm: 'inventory.barcodes:view' });

  // Stock comes in through purchases; only an admin can adjust it by hand (logged in the ledger).
  on('POST', '/products/:id/stock', async (req, res, { id }) => {
    const fb = await formBody(req);
    const delta = Math.round(Number(fb.get('delta')));
    const to = back(req, '/products');
    await attempt(res, to, () => {
      const p0 = repo.getProduct(id);
      if (!p0 || p0.deleted_at) throw new UserError('Product not found');
      if (!delta) throw new UserError('Enter a number like 5 or -2');
      const reason = { count: 'Stock count corrected', damaged: 'Damaged / lost', manual: 'Manual adjustment' }[fb.get('reason')] || 'Manual adjustment';
      repo.adjustStock(id, delta, { user: req.user, note: fb.get('note'), reason });
      ctx.auditor?.stockAdjusted(p0, delta, req.user, fb.get('note'));
      const p = repo.getProduct(id);
      redirect(res, to.replace(/([?&])(edit|new)=[^&]*&?/g, '$1').replace(/[?&]$/, ''), { type: 'ok', text: `${p.name}: stock ${delta > 0 ? '+' : ''}${delta} → ${p.stock} (${reason})` });
    });
  }, { perm: 'admin' });
  on('POST', '/products/:id/delete', async (req, res, { id }) => {
    await attempt(res, back(req, '/products'), () => {
      const p = repo.deleteProduct(id, req.user);
      redirect(res, back(req, '/products'), { type: 'ok', text: `Deleted “${p.name}”. Its orders and history are kept — find it under Deleted to restore.` });
    });
  }, { perm: 'inventory.products:edit' });
  on('POST', '/products/:id/active', async (req, res, { id }) => {
    const b = await formBody(req);
    const p = repo.getProduct(id);
    if (!p || p.deleted_at) return redirect(res, back(req, '/products'), { type: 'error', text: 'Product not found' });
    const active = b.get('active') === '1';
    repo.setProductActive(id, active, req.user);
    redirect(res, back(req, '/products'), { type: 'ok', text: `${p.name} ${active ? 'activated — available for new orders' : 'deactivated — not shown for new orders'}` });
  }, { perm: 'inventory.products:edit' });
  on('POST', '/products/:id/restore', async (req, res, { id }) => {
    await attempt(res, back(req, '/products?filter=deleted'), () => {
      const p = repo.restoreProduct(id, req.user);
      redirect(res, back(req, '/products?filter=deleted'), { type: 'ok', text: `Restored “${p.name}”` });
    });
  }, { perm: 'inventory.products:edit' });

  // ================================================================ reports
  // Reports as a home-screen app (iPhone: Safari → Share → Add to Home Screen). Opens straight on /reports, full screen.
  on('GET', '/reports/manifest.webmanifest', (req, res) => {
    const name = S().shop?.name || 'Reports';
    send(res, 200, JSON.stringify({
      id: '/reports', name: `${name} — Reports`, short_name: 'Reports',
      start_url: '/reports', scope: '/', display: 'standalone',
      background_color: '#f4f3ee', theme_color: '#16241c',
      icons: [
        { src: '/public/app/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/public/app/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/public/app/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    }), { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
  }, { auth: false });
  // iPhone download: an Apple Web Clip profile (.mobileconfig). Open in Safari → Allow → Settings → Profile Downloaded → Install.
  // Puts the "Reports" icon on the home screen; it opens /reports full screen. Same IDs per host, so installing again replaces it.
  on('GET', '/reports/app.mobileconfig', (req, res) => {
    const x = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const host = String(req.headers.host || 'localhost').replace(/[^\w.:-]/g, '');
    const uuid = (k) => createHash('sha256').update(`${host}:${k}`).digest('hex').replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-4$3-8$4-$5').toUpperCase();
    const shop = S().shop?.name || 'Shop';
    const icon = readFileSync(join(PUBLIC_DIR, 'app/apple-touch-icon.png')).toString('base64');
    const id = `net.etechs.reports.${host.replace(/[^\w]/g, '-')}`;
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>PayloadContent</key><array><dict>
<key>FullScreen</key><true/><key>IsRemovable</key><true/><key>Precomposed</key><true/>
<key>Icon</key><data>${icon}</data>
<key>Label</key><string>Reports</string>
<key>URL</key><string>${x(`${baseUrl(req)}/reports`)}</string>
<key>PayloadType</key><string>com.apple.webClip.managed</string><key>PayloadVersion</key><integer>1</integer>
<key>PayloadIdentifier</key><string>${id}.webclip</string><key>PayloadUUID</key><string>${uuid('webclip')}</string>
<key>PayloadDisplayName</key><string>Reports</string>
</dict></array>
<key>PayloadDisplayName</key><string>${x(shop)} Reports</string>
<key>PayloadDescription</key><string>Adds the ${x(shop)} Reports app to your Home Screen.</string>
<key>PayloadOrganization</key><string>${x(shop)}</string>
<key>PayloadIdentifier</key><string>${id}</string><key>PayloadUUID</key><string>${uuid('profile')}</string>
<key>PayloadType</key><string>Configuration</string><key>PayloadVersion</key><integer>1</integer>
<key>PayloadRemovalDisallowed</key><false/>
</dict></plist>`;
    send(res, 200, xml, { 'Content-Type': 'application/x-apple-aspen-config', 'Content-Disposition': 'attachment; filename="Reports.mobileconfig"', 'Cache-Control': 'no-cache' });
  }, { auth: false });
  on('GET', '/reports', (req, res) => {
    const rr = ctx.reports.range(req); // same date filter as every report
    const { from, to } = rr;
    page(req, res, 'Reports', V.reportsPage({ r: repo.report({ from, to }), series: repo.dailySeries(from, to), from, to, est: ctx.reports.estimate(from, to), picker: ctx.reports.picker('/reports', rr) }), { active: 'reports' });
  }, { perm: 'reports.sales:view' });

  // ================================================================ settings, users, account
  const settingsView = (req, res, extra = {}, status = 200) =>
    page(req, res, 'Settings', V.settingsPage({ s: S(), apiKeys: repo.listApiKeys(), baseUrl: baseUrl(req), ...extra }), { status, active: 'settings' });

  on('GET', '/settings', (req, res) => settingsView(req, res), { perm: 'admin' });

  on('POST', '/settings', async (req, res) => {
    const b = await formBody(req);
    const g = (k) => String(b.get(k) ?? '').trim();
    const err = (m) => settingsView(req, res, { error: m }, 400);
    if (!g('shop_name')) return err('Shop name is required');
    if (!/^[A-Za-z0-9-]{1,6}$/.test(g('invoice_prefix'))) return err('Invoice prefix: 1–6 letters, numbers or dashes');
    if (g('shop_logo_url') && !/^https:\/\/\S+$/.test(g('shop_logo_url'))) return err('Logo URL must start with https://');
    if (g('public_url') && !/^https?:\/\/[^\s/]+$/.test(g('public_url').replace(/\/+$/, ''))) return err('Public address must look like https://billing.etechs.net');
    const suburban = g('delivery_suburban') === '' ? String(S().deliverySuburban) : g('delivery_suburban'); // left out → keep
    for (const k of ['delivery_inside', 'delivery_outside', 'low_stock']) if (!/^\d+$/.test(g(k))) return err('Delivery charges and low-stock level must be whole numbers');
    if (!/^\d+$/.test(suburban)) return err('Delivery charges and low-stock level must be whole numbers');
    repo.setSettings({
      shop_name: g('shop_name'), shop_phone: g('shop_phone'), shop_email: g('shop_email'), shop_address: g('shop_address'),
      shop_logo_url: g('shop_logo_url'), invoice_footer: g('invoice_footer'), invoice_prefix: g('invoice_prefix').toUpperCase(),
      delivery_inside: g('delivery_inside'), delivery_outside: g('delivery_outside'), delivery_suburban: suburban, low_stock: g('low_stock'),
      order_sources: g('order_sources').split(',').map((x) => x.trim()).filter(Boolean).join(','),
      require_packing: b.get('require_packing') === '1' ? '1' : '0',
      status_tags: b.has('status_tags') ? g('status_tags').split(',').map((x) => x.trim()).filter(Boolean).join(',') : undefined,
      public_url: b.has('public_url') ? g('public_url').replace(/\/+$/, '') : undefined,
    });
    redirect(res, '/settings', { type: 'ok', text: 'Settings saved' });
  }, { perm: 'admin' });

  on('POST', '/settings/api-keys', async (req, res) => {
    try {
      const key = repo.createApiKey((await formBody(req)).get('name'));
      settingsView(req, res, { newKey: key });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      settingsView(req, res, { error: e.message }, 400);
    }
  }, { perm: 'admin' });

  on('POST', '/settings/api-keys/:id/delete', (req, res, { id }) => {
    repo.deleteApiKey(id);
    redirect(res, '/settings', { type: 'ok', text: 'API key revoked' });
  }, { perm: 'admin' });

  on('GET', '/settings/backup', async (req, res) => {
    const file = join(tmpdir(), `gh-backup-${randomBytes(8).toString('hex')}.db`);
    db.exec(`VACUUM INTO '${file}'`);
    try {
      const data = await readFile(file);
      send(res, 200, data, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': `attachment; filename="garnish-billing-${daysAgo(0, tz)}.db"` });
    } finally {
      unlink(file).catch(() => {});
    }
  }, { perm: 'admin' });

  // ----- SMS settings -----
  const smsView = (req, res, extra = {}, status = 200) =>
    page(req, res, 'SMS', V.smsSettingsPage({ s: S(), presets: SMS_PRESETS, log: repo.smsLog(50), baseUrl: baseUrl(req), ...extra }), { status, active: 'settings' });

  on('GET', '/settings/sms', (req, res) => smsView(req, res), { perm: 'admin' });

  on('POST', '/settings/sms', async (req, res) => {
    const b = await formBody(req);
    const g = (k) => String(b.get(k) ?? '').trim();
    const url = g('sms_url');
    if (url && !/^https?:\/\/\S+$/.test(url)) return smsView(req, res, { error: 'API URL must start with http:// or https://' }, 400);
    if (!g('sms_template')) return smsView(req, res, { error: 'Write the message template' }, 400);
    repo.setSettings({
      sms_provider: SMS_PRESETS[g('sms_provider')] ? g('sms_provider') : 'custom',
      sms_method: g('sms_method') === 'POST' ? 'POST' : 'GET',
      sms_url: url,
      sms_body: g('sms_body'),
      sms_content_type: g('sms_content_type') === 'json' ? 'json' : 'form',
      sms_api_key: g('sms_api_key') || undefined, // blank keeps the saved key
      sms_sender_id: g('sms_sender_id'),
      sms_phone_format: g('sms_phone_format') === '01' ? '01' : '880',
      sms_success: g('sms_success'),
      sms_auto_create: b.get('sms_auto_create') === '1' ? '1' : '0',
      sms_template: g('sms_template').slice(0, 1000),
    });
    redirect(res, '/settings/sms', { type: 'ok', text: 'SMS settings saved' });
  }, { perm: 'admin' });

  on('POST', '/settings/sms/test', async (req, res) => {
    const b = await formBody(req);
    const phone = normalizePhone(b.get('phone'));
    if (!phone) return smsView(req, res, { error: 'Enter a valid mobile number to test with' }, 400);
    const st = S();
    const sample = { customer_name: 'Test Customer', invoice_no: `${st.invoicePrefix}00000`, total: 1250, paid: 0, delivery_charge: st.deliveryInside, items: [{ name: 'Sample product', qty: 2 }] };
    const text = renderTemplate(st.sms.template, orderVars(sample, { shop: st.shop, trackingBase: st.publicUrl || baseUrl(req) }));
    const r = await sendSms(st.sms, phone, text, fetchImpl);
    repo.logSms({ phone, message: text, kind: 'test', ok: r.ok, response: r.response, user_name: req.user.name });
    smsView(req, res, { test: { ok: r.ok, status: r.status, response: r.response, phone, text } });
  }, { perm: 'admin' });

  const usersView = (req, res, extra = {}, status = 200) =>
    page(req, res, 'Users', V.usersPage({ users: repo.listUsers(), me: req.user, ...extra }), { status, active: 'settings' });

  on('GET', '/users', (req, res) => {
    const id = Number(req.url_.searchParams.get('edit'));
    usersView(req, res, { edit: id ? repo.getUser(id) : null });
  }, { perm: 'admin' });

  on('POST', '/users', async (req, res) => {
    const b = await formBody(req);
    try {
      repo.createUser({ name: b.get('name'), username: b.get('username'), password: b.get('password'), role: b.get('role'), perms: b.has('perms_set') ? b.getAll('perm') : undefined });
      if (b.has('phone')) db.prepare('UPDATE users SET phone = ? WHERE username = ? COLLATE NOCASE').run(normalizePhone(b.get('phone')) || null, String(b.get('username') || '').trim().toLowerCase());
      redirect(res, '/users', { type: 'ok', text: `Added ${b.get('name')}` });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      usersView(req, res, { error: e.message }, 400);
    }
  }, { perm: 'admin' });

  on('POST', '/users/:id', async (req, res, { id }) => {
    const b = await formBody(req);
    try {
      const active = b.get('active') === '1';
      if (id === req.user.id && !active) throw new UserError('You can’t disable your own account');
      if (b.get('phone') && !normalizePhone(b.get('phone'))) throw new UserError('Mobile number must look like 01XXXXXXXXX');
      repo.updateUser(id, { name: b.get('name'), role: b.get('role'), active, perms: b.has('perms_set') ? b.getAll('perm') : undefined });
      if (b.has('phone')) db.prepare('UPDATE users SET phone = ? WHERE id = ?').run(normalizePhone(b.get('phone')) || null, id);
      if (b.get('password')) {
        repo.setPassword(id, b.get('password'));
        repo.deleteUserSessions(id, id === req.user.id ? req.cookies.sid : undefined);
      }
      redirect(res, '/users', { type: 'ok', text: 'User saved' });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      usersView(req, res, { error: e.message, edit: repo.getUser(id) }, 400);
    }
  }, { perm: 'admin' });

  on('GET', '/account', (req, res) => page(req, res, 'My account', V.accountPage({ user: req.user })));

  on('POST', '/account/password', async (req, res) => {
    const b = await formBody(req);
    const u = repo.getUser(req.user.id);
    try {
      if (!verifyPassword(b.get('current') || '', u.password_hash)) throw new UserError('Current password is wrong');
      repo.setPassword(u.id, b.get('password'));
      repo.deleteUserSessions(u.id, req.cookies.sid);
      redirect(res, '/account', { type: 'ok', text: 'Password changed' });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      page(req, res, 'My account', V.accountPage({ user: req.user, error: e.message }), { status: 400 });
    }
  });

  // ================================================================ courier
  const courierView = (req, res, extra = {}, status = 200) => {
    const st = repo.getSettings();
    page(req, res, 'Courier', V.courierPage({
      cfg: sfConfig(),
      fromPage: { apiKey: !!st.sf_api_key, secretKey: !!st.sf_secret_key, webhookToken: !!st.sf_webhook_token },
      configured: courier.configured,
      webhookUrl: `${baseUrl(req)}/webhooks/steadfast`,
      panelUrl: S().panelUrl,
      readyToShip: repo.ordersReadyToShip(),
      inFlight: repo.ordersWithCourier(),
      riskCard: can(req.user, 'admin') ? ctx.riskCard?.() : '',
      user: req.user,
      ...extra,
    }), { status, active: 'courier' });
  };

  on('GET', '/courier', (req, res) => courierView(req, res), { perm: 'courier.page:view' });

  on('POST', '/courier/settings', async (req, res) => {
    const b = await formBody(req);
    const poll = b.get('poll_minutes');
    if (poll !== null && poll !== '' && (!/^\d+$/.test(poll) || Number(poll) > 1440)) {
      return courierView(req, res, { error: 'Sync interval must be a whole number of minutes between 0 and 1440' }, 400);
    }
    const base = (b.get('base_url') || '').trim();
    if (base && !/^https?:\/\/\S+$/.test(base)) return courierView(req, res, { error: 'API base URL must start with https://' }, 400);
    repo.setSettings({
      sf_api_key: (b.get('api_key') || '').trim() || undefined,
      sf_secret_key: (b.get('secret_key') || '').trim() || undefined,
      sf_webhook_token: b.get('regenerate_token') === '1' ? randomBytes(24).toString('hex') : (b.get('webhook_token') || '').trim() || undefined,
      sf_poll_minutes: poll === null ? undefined : poll,
      sf_base_url: b.has('base_url') ? base : undefined,
      sf_panel_url: b.has('panel_url') ? (b.get('panel_url') || '').trim() : undefined,
    });
    reloadCourier();
    redirect(res, '/courier', { type: 'ok', text: b.get('regenerate_token') === '1' ? 'New webhook token generated — paste it into Steadfast' : 'Courier settings saved' });
  }, { perm: 'admin' });

  on('POST', '/courier/clear', (req, res) => {
    repo.setSettings({ sf_api_key: null, sf_secret_key: null });
    reloadCourier();
    redirect(res, '/courier', { type: 'ok', text: 'Saved API keys removed' });
  }, { perm: 'admin' });

  on('POST', '/courier/test', async (req, res) => {
    try {
      if (!courier.configured) throw new Error('Enter the API key and secret key first');
      const bal = await courier.balance();
      redirect(res, '/courier', { type: 'ok', text: `Connected to Steadfast ✓ — current balance ৳${bal ?? '?'}` });
    } catch (e) {
      redirect(res, '/courier', { type: 'error', text: `Connection failed: ${e.message}` });
    }
  }, { perm: 'admin' });

  let lastSync = 0; let syncing = false;
  function syncSoon() {
    if (syncing || !courier.configured || !sfConfig().pollMinutes || Date.now() - lastSync < 5 * 60e3) return; // auto-sync off → no background sync either
    syncing = true; lastSync = Date.now();
    pollAll(repo, courier, log).catch((e) => log.error(e)).finally(() => { syncing = false; });
  }

  on('POST', '/courier/sync', async (req, res) => {
    try {
      if (!courier.configured) throw new Error('Steadfast is not connected yet');
      const n = await pollAll(repo, courier, log);
      redirect(res, back(req, '/courier'), { type: 'ok', text: `Checked ${n} parcel${n === 1 ? '' : 's'} with Steadfast` });
    } catch (e) {
      redirect(res, '/courier', { type: 'error', text: e.message });
    }
  }, { perm: 'courier.page:edit' });

  on('POST', '/courier/send', async (req, res) => {
    const ids = (await formBody(req)).getAll('order_id').map(Number).filter(Boolean);
    if (!ids.length) return redirect(res, '/courier', { type: 'error', text: 'Select at least one order' });
    let ok = 0;
    const failed = [];
    for (const id of ids.slice(0, 200)) {
      try {
        await sendOrder(repo, courier, id, req.user);
        ok++;
      } catch (e) {
        repo.addEvent(id, 'error', `Send to Steadfast failed: ${e.message}`, req.user.name);
        failed.push(`#${id}: ${e.message}`);
      }
    }
    const text = `Sent ${ok} order${ok === 1 ? '' : 's'} to Steadfast${failed.length ? `. Failed ${failed.length} — ${failed.slice(0, 3).join('; ')}` : ''}`;
    redirect(res, '/courier', { type: failed.length ? 'error' : 'ok', text });
  }, { perm: 'courier.page:edit' });

  // ================================================================ Steadfast webhook
  // Steadfast webhook. Auth: "Authorization: Bearer <token>" or "X-Signature" = HMAC-SHA256(raw body, token).
  // Always answer 2xx for events we can't use — Steadfast doesn't retry 4xx, counts them as failures and pauses the webhook.
  const seenHooks = new Map(); // Idempotency-Key → time (a retried event is handled once)
  on('POST', '/webhooks/steadfast', async (req, res) => {
    const expected = sfConfig().webhookToken;
    const raw = await rawBody(req);
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const sig = String(req.headers['x-signature'] || '').trim().toLowerCase();
    const okToken = expected && token && safeEqual(token, expected);
    const okSig = expected && sig && safeEqual(sig, createHmac('sha256', expected).update(raw).digest('hex'));
    if (!okToken && !okSig) return json(res, 401, { status: 'error', message: 'Unauthorized' });
    let body;
    try { body = JSON.parse(raw); } catch { return json(res, 400, { status: 'error', message: 'Invalid JSON' }); }
    const idem = String(req.headers['idempotency-key'] || '');
    if (idem) {
      const now = Date.now();
      for (const [k, t] of seenHooks) if (now - t > 6 * 3600e3) seenHooks.delete(k);
      if (seenHooks.has(idem)) return json(res, 200, { status: 'success', message: 'Already handled.' });
      seenHooks.set(idem, now);
    }
    const type = String(body.notification_type || (body.status ? 'delivery_status' : '')).toLowerCase();
    const orderId = body.consignment_id || body.invoice ? repo.findOrderForCourier({ consignment_id: body.consignment_id, invoice: body.invoice }) : null;
    if (!orderId) {
      if (body.consignment_id || body.invoice) log.warn?.(`[steadfast webhook] ${type || 'event'} for a parcel not in this app: ${body.consignment_id || ''} ${body.invoice || ''}`);
      return json(res, 200, { status: 'success', message: 'Received (not a parcel of this app — ignored).' });
    }
    const msg = body.tracking_message || body.tracked_message || body.message;
    if (msg) repo.noteRider(orderId, msg); // "rider assigned … 01XXXXXXXXX" → agents see the rider's number
    if (type === 'delivery_status' && body.status) {
      applyCourierStatus(repo, orderId, body.status, msg, body.delivery_charge, body.cod_amount);
    } else if (type === 'tracking_update') {
      if (msg) repo.addEvent(orderId, 'courier', `Steadfast update — ${msg}`);
    } else if (['consignment_update', 'cancel_request', 'return_request'].includes(type)) {
      repo.addEvent(orderId, 'courier', `Steadfast ${type.replace(/_/g, ' ')}${msg ? ` — ${msg}` : body.status ? ` — ${body.status}` : ''}`);
    }
    json(res, 200, { status: 'success', message: 'Webhook received successfully.' });
  }, { auth: false });

  // ================================================================ public JSON API (website / app)
  const apiAuth = (req, res) => {
    const raw = req.headers['x-api-key'] || (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const key = repo.apiKeyByRaw(raw);
    if (!key) { json(res, 401, { error: 'Invalid or missing API key' }); return null; }
    if (!apiLimiter(key.id)) { json(res, 429, { error: 'Too many requests' }); return null; }
    return key;
  };
  const publicOrder = (o) => ({
    invoice_no: o.invoice_no, status: o.status, created_at: o.created_at, customer_name: o.customer_name, customer_phone: o.customer_phone,
    items: o.items.map((i) => ({ name: i.name, price: i.price, qty: i.qty })), subtotal: o.subtotal, delivery_charge: o.delivery_charge,
    discount: o.discount, total: o.total, paid: o.paid, cod_amount: o.cod, tracking_code: o.tracking_code, courier_status: o.courier_status,
  });

  on('GET', '/api/v1/products', (req, res) => {
    if (!apiAuth(req, res)) return;
    json(res, 200, { products: repo.listProducts({ includeInactive: false }).map((p) => ({ sku: p.sku, name: p.name, price: p.price, stock: p.stock, category: p.category })) });
  }, { auth: false });

  on('POST', '/api/v1/orders', async (req, res) => {
    const key = apiAuth(req, res);
    if (!key) return;
    let body;
    try { body = JSON.parse(await rawBody(req)); } catch { return json(res, 400, { error: 'Body must be JSON' }); }
    if (!body || typeof body !== 'object' || !Array.isArray(body.items)) return json(res, 422, { error: 'items must be an array of {sku, qty}' });
    try {
      const id = repo.createOrder({
        customer_name: body.customer_name, customer_phone: body.customer_phone, customer_address: body.customer_address,
        items: body.items.map((i) => ({ sku: i.sku, product_id: i.product_id, qty: i.qty })),
        delivery_zone: body.delivery_zone, delivery_charge: body.delivery_charge, discount: body.discount, paid: body.paid,
        note: body.note, internal_note: body.internal_note, source: body.source || key.name, created_by: `API: ${key.name}`,
      });
      autoSmsOnCreate(id, null, req);
      runHooks('orderCreated', id, null);
      json(res, 201, { order: publicOrder(repo.getOrder(id)) });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      json(res, 422, { error: e.message });
    }
  }, { auth: false });

  on('GET', '/api/v1/orders/:invoice', (req, res, { invoice }) => {
    if (!apiAuth(req, res)) return;
    const o = repo.getOrderByInvoice(decodeURIComponent(invoice));
    if (!o) return json(res, 404, { error: 'Order not found' });
    json(res, 200, { order: publicOrder(o) });
  }, { auth: false });

  // ================================================================ modules
  // Each module adds its own tables, pages and routes. Hooks let them react to app events.
  const hooks = { request: [], orderCreated: [], orderEdited: [], stop: [], start: [] };
  const runHooks = (name, ...args) => { for (const fn of hooks[name]) { try { fn(...args); } catch (e) { log.error(e); } } };
  const ctx = { on, repo, db, page, send, json, redirect, formBody, rawBody, attempt, back, S, V, tz, log, can, UserError, baseUrl, config, hooks, smsReady, savePhoto, fetchImpl, sfConfig, safeEqual,
    sendSms: (to, text) => sendSms(S().sms, to, text, fetchImpl) };
  // Fingerprint of a product photo (same picture saved twice = same fingerprint). Uploaded files never change, so cache them.
  const photoHashes = new Map();
  ctx.photoHash = (url) => {
    if (!url) return null;
    if (!url.startsWith('/uploads/')) return `url:${url}`;
    if (!photoHashes.has(url)) {
      try { photoHashes.set(url, createHash('sha1').update(readFileSync(join(UPLOAD_DIR, url.slice('/uploads/'.length)))).digest('hex')); } catch { return null; }
    }
    return photoHashes.get(url);
  };
  ctx.notifications = []; // 🔔 bell providers (auditor, checker, …)
  ctx.auditorGifts = (f) => repo.giftLog(f); // 🎁 Gifts tab in the auditor
  for (const m of [notifications, inventory, purchases, hrm, reports, notify, risk, agentlink, tasks, checker, auditor, assistant]) m.install(ctx);
  // 🔔 your open tasks are in the bell too
  ctx.notifications.push((user) => {
    const t = ctx.myTasks ? ctx.myTasks(user) : [];
    if (!t.length) return null;
    return { key: 'tasks', title: 'Your tasks', icon: '📋', count: t.length, level: t.some((x) => x.late) ? 'high' : 'info', href: '/tasks',
      items: t.slice(0, 6).map((x) => ({ text: `${x.text}${x.due ? ` · ⏰ ${x.due}` : ''}`, href: `/tasks#task-${x.id}`, level: x.late ? 'high' : 'info' })) };
  });

  // ================================================================ request handling
  async function handle(req, res) {
    req.url_ = new URL(req.url, 'http://local');
    const path = req.url_.pathname;
    req.cookies = parseCookies(req.headers.cookie);
    if (req.cookies.flash) {
      try { req.flash = JSON.parse(Buffer.from(req.cookies.flash, 'base64url').toString()); } catch { /* ignore */ }
    }
    if (req.method === 'GET' && path.startsWith('/public/')) return serveStatic(path, res);
    if (req.method === 'GET' && path.startsWith('/uploads/')) return serveUpload(path, res);
    req.user = repo.sessionUser(req.cookies.sid);
    if (req.user) runHooks('request', req);

    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = path.match(r.re);
      if (!m) continue;
      const browserPost = req.method === 'POST' && !path.startsWith('/api/') && !path.startsWith('/webhooks/');
      if (browserPost && !sameOrigin(req)) return send(res, 403, 'Cross-site request blocked');
      if (r.auth) {
        if (!req.user) {
          if (!repo.countUsers()) return redirect(res, '/setup');
          return req.method === 'GET' ? redirect(res, '/login') : send(res, 401, 'Not signed in');
        }
        if (r.perm && !can(req.user, r.perm)) return page(req, res, 'No access', V.forbiddenPage(), { status: 403 });
      }
      const params = Object.fromEntries(r.keys.map((k, i) => [k, k === 'id' ? Number(m[i + 1]) : m[i + 1]]));
      return r.handler(req, res, params);
    }
    if (path.startsWith('/api/')) return json(res, 404, { error: 'Not found' });
    req.user ? page(req, res, 'Not found', V.notFoundPage(), { status: 404 }) : redirect(res, '/login');
  }

  async function serveStatic(path, res) {
    const file = normalize(join(PUBLIC_DIR, path.slice('/public/'.length)));
    if (!file.startsWith(PUBLIC_DIR)) return send(res, 404, 'Not found');
    try {
      const data = await readFile(file);
      send(res, 200, data, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream', 'Cache-Control': 'public, max-age=300' });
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
  let started = false;
  const startPolling = () => {
    if (!started) runHooks('start');
    started = true;
    const mins = sfConfig().pollMinutes;
    if (!mins || !courier.configured) return;
    pollTimer = setInterval(() => pollAll(repo, courier, log).catch((e) => log.error(e)), mins * 60 * 1000);
    pollTimer.unref();
  };
  function restartPolling() { clearInterval(pollTimer); pollTimer = null; if (started) startPolling(); }

  return { server, repo, ctx, get courier() { return courier; }, settings: S, smsQueue, startPolling, stop: () => { clearInterval(pollTimer); runHooks('stop'); } };
}

// ---------------------------------------------------------------- utilities
function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* bad cookie */ }
    }
  }
  return out;
}

function clientIp(req) {
  const peer = req.socket.remoteAddress || '';
  const behindProxy = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
  return (behindProxy && req.headers['x-real-ip']) || peer;
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return true; // SameSite=Lax still protects the session cookie
  try { return new URL(origin).host === req.headers.host; } catch { return false; }
}

function limiter(max, windowMs) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    let e = hits.get(key);
    if (!e || e.reset < now) { e = { n: 0, reset: now + windowMs }; hits.set(key, e); }
    e.n++;
    if (hits.size > 10000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    return e.n <= max;
  };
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

async function formBody(req, limit) {
  return new URLSearchParams(await rawBody(req, limit));
}

export { STATUSES };
