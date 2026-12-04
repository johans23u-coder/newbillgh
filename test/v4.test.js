import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startMock, startApp, browser, makeOrder, orderForm } from './helpers.js';
import { parseRisk, riskLevel } from '../src/risk.js';
import { itemDescription } from '../src/steadfast.js';

let mock; let app; let admin;
before(async () => {
  mock = await startMock();
  app = await startApp(mock);
  admin = browser(app.base);
  await admin.login('admin', 'secret123');
});
after(() => { app.server.close(); mock.server.close(); });

let lotN = 0; // lot / batch and expiry are required on every purchase line
const purchase = (fields, lines) => {
  const f = new URLSearchParams({ date: '2026-11-01', paid: '0', discount: '0', shipping: '0', ...fields });
  for (const l of lines) { f.append('product_id', l.product_id); f.append('qty', l.qty); f.append('cost', l.cost ?? 100); f.append('lot_no', l.lot_no ?? `T${++lotN}`); f.append('expiry', l.expiry ?? '2030-12-31'); }
  return f;
};

describe('suppliers', () => {
  test('activate / deactivate a supplier; inactive ones are hidden from new purchase and blocked', async () => {
    const sid = app.ctx.purchases.saveSupplier({ name: 'Fresh Farm' });
    assert.match(await admin.text('/purchases/suppliers'), /class="switch on"[^]*?Active/);
    let r = await admin.post(`/purchases/suppliers/${sid}/active`, { active: '0' });
    assert.equal(r.status, 303);
    assert.equal(app.ctx.purchases.supplier(sid).active, 0);
    assert.match(await admin.text('/purchases/suppliers'), /Inactive/);
    assert.ok(!(await admin.text('/purchases/new')).includes('>Fresh Farm'), 'hidden from the purchase form');
    const P = app.repo.saveProduct({ name: 'Supplier Test Item', sku: 'STI', price: 100, cost: 50, stock: 0, active: 1 });
    r = await admin.post('/purchases', purchase({ supplier_id: sid }, [{ product_id: P, qty: 1 }]));
    assert.equal(r.status, 400);
    assert.match(await r.text(), /inactive/);
    await admin.post(`/purchases/suppliers/${sid}/active`, { active: '1' });
    assert.equal(app.ctx.purchases.supplier(sid).active, 1);
    assert.equal((await admin.post('/purchases', purchase({ supplier_id: sid }, [{ product_id: P, qty: 1 }]))).status, 303);
  });
});

describe('user access: detailed view / edit per option', () => {
  const addUser = async (username, role, perms) => {
    const f = new URLSearchParams({ name: username, username, password: `${username}-pass-1`, role, perms_set: '1' });
    for (const p of perms) f.append('perm', p);
    assert.equal((await admin.post('/users', f)).status, 303);
    const u = browser(app.base); await u.login(username, `${username}-pass-1`);
    return u;
  };

  test('view-only vs edit, per sub-option', async () => {
    const P = app.repo.saveProduct({ name: 'Perm Item', sku: 'PRM1', price: 100, cost: 50, stock: 5, active: 1 });
    const viewer = await addUser('viewer', 'staff', ['orders.list:view', 'inventory.products:view', 'purchases.suppliers:view']);
    assert.equal(app.repo.getUserByUsername('viewer').perms, 'orders.list:view,inventory.products:view,purchases.suppliers:view');
    assert.equal((await viewer.get('/orders')).status, 200);
    assert.equal((await viewer.get('/orders/new')).status, 403, 'no create');
    assert.equal((await viewer.get('/products')).status, 200);
    assert.equal((await viewer.post('/products', { id: P, name: 'Perm Item', sku: 'PRM1', price: 1, active: '1' })).status, 403, 'products view only');
    assert.equal((await viewer.get('/purchases/suppliers')).status, 200);
    assert.equal((await viewer.post('/purchases/suppliers', { name: 'Nope' })).status, 403, 'suppliers view only');
    assert.equal((await viewer.get('/purchases/list')).status, 403, 'purchases not ticked');
    assert.equal((await viewer.get('/purchases')).status, 403, 'purchase dashboard not ticked');
    assert.equal((await viewer.get('/customers')).status, 403);
    assert.equal((await viewer.get('/settings')).status, 403);
    // the order page hides what they can't do
    const id = await makeOrder(admin, [[P, 1]]);
    const op = await viewer.text(`/orders/${id}`);
    assert.ok(!op.includes(`action="/orders/${id}/status"`), 'no status buttons');
    assert.ok(!op.includes(`href="/orders/${id}/edit"`), 'no edit link');
    assert.ok(!op.includes(`action="/orders/${id}/note"`), 'no note form');
    const list = await viewer.text('/orders');
    assert.ok(!list.includes('<option value="confirm">'), 'no bulk confirm');
    assert.ok(!list.includes('href="/orders/new"'), 'no new order button');
    assert.ok(!list.includes('data-picklist'), 'no pick list (print not ticked)');
    // bulk action is refused server-side too
    const bf = new URLSearchParams({ action: 'confirm' }); bf.append('order_id', id);
    await viewer.post('/orders/bulk', bf);
    assert.match(viewer.flash().text, /don’t have access/);
    // menu: Inventory goes to Products (no inventory dashboard), Purchases goes to Suppliers
    const nav = list.match(/<nav id="nav">[^]*?<\/nav>/)[0];
    assert.match(nav, /<a href="\/products" class="">Inventory<\/a>/);
    assert.match(nav, /<a href="\/purchases\/suppliers" class="">Purchases<\/a>/);
    assert.ok(!nav.includes('>Customers<') && !nav.includes('>Reports<'));
    // tabs only show allowed pages
    const sup = await viewer.text('/purchases/suppliers');
    const tabs = sup.match(/<nav class="tabs">[^]*?<\/nav>/)[0];
    assert.ok(tabs.includes('/purchases/suppliers') && !tabs.includes('/purchases/list') && !tabs.includes('/purchases/expenses'));
    assert.ok(!sup.includes('href="/purchases/new"'));

    // edit level
    const u = app.repo.getUserByUsername('viewer');
    const e = new URLSearchParams({ name: 'viewer', role: 'staff', active: '1', perms_set: '1' });
    for (const p of ['orders.list:view', 'orders.status:edit', 'inventory.products:view', 'inventory.products:edit']) e.append('perm', p);
    await admin.post(`/users/${u.id}`, e);
    assert.equal(app.repo.getUserByUsername('viewer').perms, 'orders.list:view,orders.status:edit,inventory.products:edit');
    assert.equal((await viewer.post('/products', { id: P, name: 'Perm Item', sku: 'PRM1', price: 120, cost: 50, active: '1' })).status, 303);
    assert.match(await viewer.text(`/orders/${id}`), new RegExp(`action="/orders/${id}/status"`));
    assert.equal((await viewer.get('/purchases/suppliers')).status, 403, 'unticked now');
    // form shows the saved ticks
    const form = await admin.text(`/users?edit=${u.id}`);
    assert.match(form, /value="orders\.status:edit" data-lvl="edit" data-key="orders\.status" checked/);
    assert.match(form, /value="inventory\.products:view" data-lvl="view" data-key="inventory\.products" checked/);
    assert.match(form, /value="customers:view" data-lvl="view" data-key="customers" >/);
    assert.match(await admin.text('/users'), /Custom: 3 of \d+ options · 2 with edit · no dashboard/);
  });

  test('no dashboard access → welcome screen with work start time', async () => {
    const u = await addUser('packer2', 'staff', ['orders.packing:edit']);
    await u.get('/packing'); // activity
    const html = await u.text('/');
    assert.match(html, /class="welcome"/);
    assert.match(html, /Started work today<\/span><strong>\d\d:\d\d<\/strong>/);
    assert.match(html, /<a href="\/packing"[^>]*><span>📦<\/span>Packing<\/a>/);
    assert.ok(!html.includes('Sales — last 14 days'));
    assert.match(html, />Home<\/a>/);
    // with dashboard ticked they get the dashboard
    const d = await addUser('dashy', 'staff', ['dashboard:view']);
    assert.match(await d.text('/'), /Sales — last 14 days/);
  });

  test('nothing ticked = no access; old saved formats and role defaults keep working', async () => {
    const none = await addUser('nobody', 'staff', []);
    assert.equal(app.repo.getUserByUsername('nobody').perms, '-');
    assert.equal((await none.get('/orders')).status, 403);
    assert.match(await none.text('/'), /don’t have access to any pages yet/);
    // last version's one-tick format
    app.repo.updateUser(app.repo.getUserByUsername('nobody').id, { name: 'nobody', role: 'staff', active: 1 });
    app.ctx.db.prepare("UPDATE users SET perms = 'orders,products' WHERE username = 'nobody'").run();
    assert.equal((await none.get('/orders/new')).status, 200);
    assert.equal((await none.get('/inventory/lots')).status, 200);
    assert.equal((await none.get('/customers')).status, 403);
    // never edited → role default, same as before
    await admin.post('/users', { name: 'Old Style', username: 'oldstyle', password: 'old-style-pass', role: 'staff' });
    assert.equal(app.repo.getUserByUsername('oldstyle').perms, null);
    const old = browser(app.base); await old.login('oldstyle', 'old-style-pass');
    for (const [url, code] of [['/', 200], ['/orders', 200], ['/orders/new', 200], ['/customers', 200], ['/courier', 200], ['/packing', 200], ['/products', 403], ['/reports', 403], ['/purchases', 403], ['/hrm', 403]]) {
      assert.equal((await old.get(url)).status, code, url);
    }
    assert.match(await old.text('/'), /Sales — last 14 days/, 'staff keep the dashboard');
    await admin.post('/users', { name: 'Mgr', username: 'mgr', password: 'manager-pass', role: 'manager' });
    const mgr = browser(app.base); await mgr.login('mgr', 'manager-pass');
    for (const [url, code] of [['/products', 200], ['/reports/pl', 200], ['/purchases', 200], ['/inventory/lots', 200], ['/hrm', 403], ['/settings', 403]]) assert.equal((await mgr.get(url)).status, code, url);
    assert.ok(!(await mgr.text('/purchases/list')).includes('Delete purchase'));
  });
});

describe('inventory sort', () => {
  test('products sort by price and stock, ascending and descending', async () => {
    app.repo.saveProduct({ name: 'Sort Cheap', sku: 'SC', price: 5, cost: 1, stock: 900, active: 1 });
    app.repo.saveProduct({ name: 'Sort Dear', sku: 'SD', price: 99999, cost: 1, stock: 0, active: 1 });
    const order = (html) => ['Sort Cheap', 'Sort Dear'].sort((a, b) => html.indexOf(`>${a}`) - html.indexOf(`>${b}`));
    assert.deepEqual(order(await admin.text('/products?sort=price_asc')), ['Sort Cheap', 'Sort Dear']);
    assert.deepEqual(order(await admin.text('/products?sort=price_desc')), ['Sort Dear', 'Sort Cheap']);
    assert.deepEqual(order(await admin.text('/products?sort=stock_asc')), ['Sort Dear', 'Sort Cheap']);
    const desc = await admin.text('/products?sort=stock_desc');
    assert.deepEqual(order(desc), ['Sort Cheap', 'Sort Dear']);
    assert.match(desc, /<option value="stock_desc" selected>/);
    assert.match(desc, /class="r sortable desc"><a href="\/products\?sort=stock_asc"/);
    assert.equal((await admin.get('/products?sort=evil;drop')).status, 200, 'unknown sort ignored');
  });
});

describe('lots / batches, expiry and FIFO', () => {
  test('purchase lots → FIFO on confirm → invoice, courier description, product log, returns', async () => {
    const sid = app.ctx.purchases.saveSupplier({ name: 'Lot Supplier' });
    const sid2 = app.ctx.purchases.saveSupplier({ name: 'Second Supplier' });
    const P = app.repo.saveProduct({ name: 'Saffron Jar', sku: 'SJ1', price: 900, cost: 400, stock: 1, active: 1 }); // 1 unit without lot
    assert.equal((await admin.post('/purchases', purchase({ supplier_id: sid, date: '2026-10-01' }, [{ product_id: P, qty: 3, cost: 400, lot_no: 'LOT-A', expiry: '2027-01-31' }]))).status, 303);
    assert.equal((await admin.post('/purchases', purchase({ supplier_id: sid2, date: '2026-10-05' }, [{ product_id: P, qty: 5, cost: 420, lot_no: 'LOT-B', expiry: '2027-06-30' }]))).status, 303);
    assert.equal(app.repo.getProduct(P).stock, 9);
    // bad expiry is rejected
    assert.equal((await admin.post('/purchases', purchase({ supplier_id: sid }, [{ product_id: P, qty: 1, lot_no: 'X', expiry: '' }]))).status, 400); // expiry is required (any text, saved as typed)

    // order 1 takes 3: 1 untracked (oldest) + 2 from LOT-A
    const o1 = await makeOrder(admin, [[P, 3]], { status: 'confirmed' });
    let lots = app.repo.lotsForProduct(P);
    assert.deepEqual(lots.map((l) => [l.lot_no, l.qty_left]), [['LOT-A', 1], ['LOT-B', 5]]);
    assert.deepEqual(app.repo.getOrder(o1).items[0].lots.map((l) => [l.lot_no, l.qty]), [['LOT-A', 2]]);
    // order 2 takes 3: last of LOT-A then 2 of LOT-B
    const o2 = await makeOrder(admin, [[P, 3]], { status: 'confirmed' });
    const it2 = app.repo.getOrder(o2).items[0];
    assert.deepEqual(it2.lots.map((l) => [l.lot_no, l.expiry, l.qty]), [['LOT-A', '2027-01-31', 1], ['LOT-B', '2027-06-30', 2]]);

    // invoice shows lot + expiry
    const inv = await admin.text(`/orders/print?ids=${o2}&type=invoice`);
    assert.match(inv, /Lot LOT-A · Exp 2027-01-31 ×1/);
    assert.match(inv, /Lot LOT-B · Exp 2027-06-30 ×2/);
    // courier item description
    assert.equal(itemDescription(app.repo.getOrder(o2)), 'Saffron Jar ×3 (Lot LOT-A, Exp 2027-01-31; Lot LOT-B, Exp 2027-06-30)');
    // never more than 250 characters for Steadfast, cut at a word
    const long = itemDescription({ items: Array.from({ length: 20 }, (_, k) => ({ name: `Premium Korean Skin Care Product Number ${k + 1}`, qty: 1, lots: [] })) });
    assert.ok(long.length <= 250, `length ${long.length}`);
    assert.ok(long.endsWith('…') && !/ …$/.test(long));
    await admin.post(`/orders/${o2}/send`);
    assert.equal(mock.sent.at(-1).item_description, 'Saffron Jar ×3 (Lot LOT-A, Exp 2027-01-31; Lot LOT-B, Exp 2027-06-30)');

    // a new pending order takes its stock from the lot FIFO uses
    const o3 = await makeOrder(admin, [[P, 1]]);
    assert.deepEqual(app.repo.getOrder(o3).items[0].lots.map((l) => l.lot_no), ['LOT-B']);
    assert.equal(app.repo.lotsForProduct(P)[1].qty_left, 2, 'pending order takes its unit from LOT-B');
    await admin.post(`/orders/${o3}/status`, { status: 'cancelled' }); // (back to the lot for the checks below)

    // product log: which customer got which supplier's lot
    const log = await admin.text(`/inventory/lots?product=${P}`);
    const c2 = app.repo.getOrder(o2);
    assert.match(log, new RegExp(`${c2.customer_name}[^]*?${c2.invoice_no}[^]*?LOT-B[^]*?2027-06-30[^]*?Second Supplier`));
    assert.match(log, /Next to sell \(FIFO\)[^]*?LOT-B/);
    assert.match(await admin.text('/inventory/lots'), /LOT-A[^]*?Lot Supplier|Lot Supplier[^]*?LOT-A/);

    // cancel order 1 → its LOT-A units go back to LOT-A
    await admin.post(`/orders/${o1}/status`, { status: 'cancelled' });
    lots = app.repo.lotsForProduct(P);
    assert.deepEqual(lots.map((l) => [l.lot_no, l.qty_left]), [['LOT-A', 2], ['LOT-B', 3]]);
    // partial return of order 2: 1 unit back → goes to the newest lot it came from (LOT-B)
    await app.hook({ consignment_id: c2.consignment_id, status: 'partial_delivered' });
    await admin.post(`/orders/${o2}/return`, { [`qty_${it2.id}`]: '1' });
    lots = app.repo.lotsForProduct(P);
    assert.deepEqual(lots.map((l) => [l.lot_no, l.qty_left]), [['LOT-A', 2], ['LOT-B', 4]]);
    // damage write-off trims lots so they never exceed stock
    app.repo.adjustStock(P, -app.repo.getProduct(P).stock, { reason: 'Damaged / lost' });
    assert.equal(app.repo.lotsForProduct(P).reduce((a, l) => a + l.qty_left, 0), 0);
    // purchase page shows lot columns
    assert.match(await admin.text('/purchases/list'), /PO-/);
  });

  test('editing a confirmed order re-allocates lots; deleting a used purchase is blocked', async () => {
    const sid = app.ctx.purchases.saveSupplier({ name: 'Edit Supplier' });
    const P = app.repo.saveProduct({ name: 'Edit Lot Item', sku: 'ELI', price: 100, cost: 50, stock: 0, active: 1 });
    await admin.post('/purchases', purchase({ supplier_id: sid, date: '2026-09-01' }, [{ product_id: P, qty: 2, lot_no: 'E1' }]));
    await admin.post('/purchases', purchase({ supplier_id: sid, date: '2026-09-02' }, [{ product_id: P, qty: 4, lot_no: 'E2' }]));
    const id = await makeOrder(admin, [[P, 1]], { status: 'confirmed' });
    const o = app.repo.getOrder(id);
    const r = await admin.post(`/orders/${id}/edit`, orderForm({ customer_name: o.customer_name, customer_phone: o.customer_phone, customer_address: o.customer_address }, [[P, 4]]));
    assert.equal(r.status, 303);
    assert.deepEqual(app.repo.getOrder(id).items[0].lots.map((l) => [l.lot_no, l.qty]), [['E1', 2], ['E2', 2]]);
    assert.deepEqual(app.repo.lotsForProduct(P).map((l) => l.qty_left), [0, 2]);
    const po = app.repo.lotsForProduct(P)[0].purchase_id;
    const del = await admin.post(`/purchases/${po}/delete`);
    assert.equal(del.status, 303);
    assert.match(admin.flash().text, /already in customer orders/);
  });
});

describe('new order page', () => {
  test('search box replaces add item; catalogue has lot and expiry', async () => {
    const sid = app.ctx.purchases.saveSupplier({ name: 'Search Supplier' });
    const P = app.repo.saveProduct({ name: 'Rose Petal Mix', sku: 'RPM9', price: 350, cost: 200, stock: 0, active: 1 });
    await admin.post('/purchases', purchase({ supplier_id: sid }, [{ product_id: P, qty: 4, lot_no: 'RP-77', expiry: '2027-02-14' }]));
    const html = await admin.text('/orders/new');
    assert.ok(!html.includes('id="add-item"'), 'no + Add item button');
    assert.match(html, /id="psearch-input"/);
    const cat = JSON.parse(html.match(/<script type="application\/json" id="catalog">([^]*?)<\/script>/)[1]);
    const p = cat.find((x) => x.id === P);
    assert.deepEqual({ name: p.name, sku: p.sku, price: p.price, stock: p.stock, lot: p.lot }, { name: 'Rose Petal Mix', sku: 'RPM9', price: 350, stock: 4, lot: 'Lot RP-77 · Exp 2027-02-14' });
    assert.ok(!html.match(/id="catalog">[^]*?<\/script>/)[0].slice(20, -9).includes('<'), 'catalogue JSON is script-safe');
    assert.match(html, /id="risk-box"/);
  });
});

describe('courier delivery risk check', () => {
  let panel; let panelBase; const seen = [];
  before(async () => {
    panel = http.createServer((req, res) => {
      const cookies = Object.fromEntries(String(req.headers.cookie || '').split(/;\s*/).filter(Boolean).map((c) => c.split('=')));
      seen.push(`${req.method} ${req.url}`);
      if (!/Mozilla/.test(req.headers['user-agent'] || '')) { res.writeHead(403); return res.end('blocked'); }
      if (req.method === 'GET' && req.url === '/login') {
        res.writeHead(200, { 'Set-Cookie': ['XSRF-TOKEN=abc%3D%3D; path=/', 'steadfast_courier_session=guest; path=/'], 'Content-Type': 'text/html' });
        return res.end('<form><input type="hidden" name="_token" value="csrf123"></form>');
      }
      if (req.method === 'POST' && req.url === '/login') {
        let body = ''; req.on('data', (c) => { body += c; });
        return req.on('end', () => {
          const f = new URLSearchParams(body);
          const ok = req.headers.referer?.endsWith('/login') && f.get('_token') === 'csrf123' && f.get('email') === 'shop@example.com' && f.get('password') === 'right-pass' && cookies.steadfast_courier_session === 'guest';
          res.writeHead(302, ok ? { Location: '/dashboard', 'Set-Cookie': 'steadfast_courier_session=authed; path=/' } : { Location: '/login' });
          res.end();
        });
      }
      const m = /^\/user\/frauds\/check\/(\d+)$/.exec(req.url);
      if (m) {
        if (cookies.steadfast_courier_session !== 'authed' || req.headers['x-xsrf-token'] !== 'abc==') { res.writeHead(302, { Location: '/login' }); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(m[1] === '01811111111' ? { total_delivered: 18, total_cancelled: 2, frauds: [] } : { total_delivered: 1, total_cancelled: 4, frauds: [{ id: 1 }] }));
      }
      res.writeHead(404); res.end();
    });
    await new Promise((r) => panel.listen(0, '127.0.0.1', r));
    panelBase = `http://127.0.0.1:${panel.address().port}`;
  });
  after(() => panel.close());

  test('parse + level helpers', () => {
    assert.deepEqual(parseRisk({ total_delivered: 8, total_cancelled: 2, frauds: [] }), { delivered: 8, cancelled: 2, frauds: 0 });
    assert.deepEqual(parseRisk({ delivered: 3, cancelled: 0 }), { delivered: 3, cancelled: 0, frauds: 0 });
    assert.equal(parseRisk({ hello: 1 }), null);
    assert.deepEqual(parseRisk({ data: { Total_Delivered: 5, Total_Cancelled: 5 } }), { delivered: 5, cancelled: 5, frauds: 0 });
    assert.deepEqual(parseRisk({ delivered_count: 2, cancelled_count: 1, total_reports: 3 }), { delivered: 2, cancelled: 1, frauds: 3 });
    assert.deepEqual(riskLevel({ delivered: 9, cancelled: 1 }), { level: 'low', ratio: 90 });
    assert.deepEqual(riskLevel({ delivered: 1, cancelled: 4 }), { level: 'high', ratio: 20 });
    assert.deepEqual(riskLevel({}), { level: 'new', ratio: null });
  });

  test('official API (parcel API keys) is used first', async () => {
    mock.fraud = (url) => (url.includes('/score/') ? { status: 200, delivered_count: 12, cancelled_count: 3, total_reports: 1 } : null);
    let d = await (await admin.get('/orders/risk?phone=01733333333')).json();
    assert.equal(d.via, 'api');
    assert.deepEqual({ ...d.courier }, { delivered: 12, cancelled: 3, frauds: 1, level: 'low', ratio: 80, total: 15 });
    assert.equal(mock.fraudCalls.at(-1).url, '/fraud_check/score/01733333333');
    assert.ok(mock.fraudCalls.at(-1).key, 'sends Api-Key');
    // score-only answer
    mock.fraud = { delivery_ratio: '45%', volume_range: '10-20' };
    d = await (await admin.get('/orders/risk?phone=01744444443&fresh=1')).json();
    assert.equal(d.courier.level, 'high'); assert.equal(d.courier.ratio, 45); assert.equal(d.courier.volume, '10-20');
    await admin.post('/courier/risk/test', { phone: '01733333334' });
    assert.match(admin.flash().text, /via Steadfast API keys/);
    mock.fraud = null;
  });

  test('API gives nothing → merchant panel; clear errors when neither works', async () => {
    let d = await (await admin.get('/orders/risk?phone=01811111111')).json();
    assert.equal(d.valid, true); assert.equal(d.configured, true); assert.equal(d.courier, null);
    assert.match(d.error, /API 404/); assert.match(d.error, /merchant login not set/);
    assert.match(await admin.text('/courier'), /Delivery risk check/);
    await admin.post('/courier/risk', { risk_on: '1', merchant_email: 'shop@example.com', merchant_password: 'wrong', merchant_host: panelBase });
    await admin.post('/courier/risk/test', { phone: '01811111111' });
    assert.match(admin.flash().text, /login failed/);
    await admin.post('/courier/risk', { risk_on: '1', merchant_email: 'shop@example.com', merchant_password: 'right-pass', merchant_host: panelBase });
    await admin.post('/courier/risk/test', { phone: '01811111111' });
    assert.match(admin.flash().text, /via merchant panel login\) — 01811111111: 18 delivered, 2 cancelled \(90% success\)/);
    d = await (await admin.get('/orders/risk?phone=+8801811111111')).json();
    assert.equal(d.via, 'panel');
    assert.deepEqual({ ...d.courier }, { delivered: 18, cancelled: 2, frauds: 0, level: 'low', ratio: 90, total: 20 });
    d = await (await admin.get('/orders/risk?phone=01922222222')).json();
    assert.equal(d.courier.level, 'high'); assert.equal(d.courier.frauds, 1);
    // cached: no new panel request
    const n = seen.length;
    await admin.get('/orders/risk?phone=01922222222');
    assert.equal(seen.length, n);
    // password field is never echoed back
    assert.ok(!(await admin.text('/courier')).includes('right-pass'));
    assert.equal((await admin.get('/orders/risk?phone=123')).status, 200);
  });
});
