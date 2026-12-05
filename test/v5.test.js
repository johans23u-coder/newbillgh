import { test, before, after, describe } from 'node:test';
import http from 'node:http';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, createRepo, BEFORE_LEDGER, OPENING_BEFORE } from '../src/db.js';
import { startMock, startApp, browser, makeOrder, orderForm } from './helpers.js';

describe('stock ledger back-fill for stock taken before the ledger existed', () => {
  test('missing order and opening lines are added once; stock unchanged', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gh-ledger-'));
    const file = join(dir, 'shop.db');
    try {
      let db = openDb(file);
      const S = () => ({ lowStock: 5, invoicePrefix: 'GH', statusTags: [] });
      let repo = createRepo(db, { settings: S, tz: '+6 hours' });
      const xy = repo.saveProduct({ name: 'xy', sku: 'XY', price: 111, cost: 50, stock: 3, active: 1 });
      const medic = repo.saveProduct({ name: 'medic', sku: 'MD', price: 90, cost: 40, stock: 0, active: 1 });
      const id = repo.createOrder({ customer_name: 'A', customer_phone: '01711111111', customer_address: 'Dhaka road 1', items: [{ product_id: xy, qty: 2 }] });
      repo.setStatus(id, 'confirmed');
      // make it look like the old version: no ledger at all for xy, then later lines appear
      db.exec('DELETE FROM stock_moves');
      db.prepare("UPDATE orders SET created_at = datetime('now', '-3 days') WHERE id = ?").run(id);
      repo.adjustStock(medic, 5, { reason: 'Opening stock' });
      repo.adjustStock(xy, 1, { reason: 'Purchase received' }); // xy: 1 → 2
      db.exec("DELETE FROM settings WHERE key = 'ledger_backfill_v1'");
      db.close();

      db = openDb(file); // back-fill runs here
      repo = createRepo(db, { settings: S, tz: '+6 hours' });
      assert.equal(repo.getProduct(xy).stock, 2, 'stock not touched');
      const lines = db.prepare('SELECT reason, delta, balance, ref_id FROM stock_moves WHERE product_id = ? ORDER BY created_at, id').all(xy);
      assert.deepEqual(lines.map((l) => [l.reason, l.delta, l.balance]), [[OPENING_BEFORE, 3, 3], [BEFORE_LEDGER, -2, 1], ['Purchase received', 1, 2]]);
      assert.equal(lines[1].ref_id, id);
      assert.equal(lines.reduce((a, l) => a + l.delta, 0), repo.getProduct(xy).stock, 'ledger adds up to stock');
      // medic already had its opening line: nothing added
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_moves WHERE product_id = ?').get(medic).n, 1);
      // ledger list shows them newest-first by time
      assert.deepEqual(repo.stockMoves({ productId: xy }).rows.map((r) => r.reason), ['Purchase received', BEFORE_LEDGER, OPENING_BEFORE]);
      assert.ok(repo.stockReasons().includes(BEFORE_LEDGER));
      db.close();

      db = openDb(file); // runs only once
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_moves WHERE product_id = ?').get(xy).n, 3);
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('tracking page, courier page, order filters', () => {
  let mock; let app; let admin;
  before(async () => {
    mock = await startMock();
    app = await startApp(mock);
    admin = browser(app.base);
    await admin.login('admin', 'secret123');
  });
  after(() => { app.server.close(); mock.server.close(); });

  test('tracking link with only the invoice shows the form, invoice filled, no error', async () => {
    const id = await makeOrder(admin, [[app.repo.saveProduct({ name: 'Track Item', price: 100, stock: 5, active: 1 }), 1]]);
    const o = app.repo.getOrder(id);
    const r = await fetch(`${app.base}/track?invoice=${o.invoice_no}`);
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.ok(!html.includes('No order found'));
    assert.match(html, new RegExp(`name="invoice" value="${o.invoice_no}"`));
    assert.match(html, /name="phone" value="" [^>]*autofocus/);
    // wrong phone still gives the error; right phone shows the order
    assert.equal((await fetch(`${app.base}/track?invoice=${o.invoice_no}&phone=01900000000`)).status, 404);
    assert.match(await (await fetch(`${app.base}/track?invoice=${o.invoice_no}&phone=${o.customer_phone}`)).text(), /Amount to pay on delivery/);
    // order page link is clickable
    assert.match(await admin.text(`/orders/${id}`), new RegExp(`<a href="/track\\?invoice=${o.invoice_no}"`));
  });

  test('placeholder help number is hidden; a real one shows', async () => {
    app.repo.setSettings({ shop_phone: '01XXXXXXXXX' });
    assert.ok(!(await (await fetch(`${app.base}/track`)).text()).includes('01XXXXXXXXX</a>'));
    assert.ok(!(await (await fetch(`${app.base}/track`)).text()).includes('Need help?'));
    app.repo.setSettings({ shop_phone: '01700000000' });
    assert.match(await (await fetch(`${app.base}/track`)).text(), /Need help\? Call <a href="tel:01700000000">/);
  });

  test('courier page: API vs merchant login wording; webhook token masked with Show', async () => {
    app.repo.setSettings({ sf_webhook_token: 'secret-token-123' });
    const html = await admin.text('/courier');
    assert.match(html, /Steadfast API connected|API not connected/);
    assert.match(html, /● Uses API keys/);
    assert.match(html, /separate from the API keys/);
    assert.match(html, /<input type="password" readonly value="[^"]*" id="wh-token"/);
    assert.match(html, /data-reveal="wh-token"/);
  });

  test('unknown status filter warns and shows all orders', async () => {
    const r = await admin.get('/orders?status=bogus&q=abc');
    assert.equal(r.status, 303);
    assert.equal(r.headers.get('location'), '/orders?q=abc');
    assert.match(admin.flash().text, /Unknown status filter "bogus"/);
    assert.equal((await admin.get('/orders?status=with_courier')).status, 200);
    assert.equal((await admin.get('/orders?status=pending_return')).status, 200);
  });
});

describe('duplicate order alert', () => {
  let mock; let app; let admin;
  before(async () => {
    mock = await startMock();
    app = await startApp(mock);
    admin = browser(app.base);
    await admin.login('admin', 'secret123');
  });
  after(() => { app.server.close(); mock.server.close(); });

  test('same phone with more than one open order → red row, badge, filter, order-page warning', async () => {
    const P = app.repo.saveProduct({ name: 'Dup Item', price: 100, stock: 50, active: 1 });
    const mk = (phone) => app.repo.createOrder({ customer_name: 'Dup Test', customer_phone: phone, customer_address: 'Mirpur road 10, Dhaka', items: [{ product_id: P, qty: 1 }] });
    const a = mk('01755555555'); const b = mk('01755555555');
    const solo = mk('01766666666');
    const delivered = mk('01777777777'); mk('01777777777');
    app.repo.setStatus(delivered, 'confirmed'); app.repo.setStatus(delivered, 'delivered', { force: true });
    app.repo.setStatus(b, 'confirmed'); // pending + confirmed still counts

    const html = await admin.text('/orders?status=all');
    const row = (id) => html.match(new RegExp(`<tr class="[^"]*">\\s*<td class="w1"><input type="checkbox" name="order_id" value="${id}"`))[0];
    assert.match(row(a), /row-dup/); assert.match(row(b), /row-dup/);
    assert.ok(!/row-dup/.test(row(solo)), 'single order is not a duplicate');
    assert.ok(!/row-dup/.test(row(delivered)), 'delivered orders do not count');
    assert.match(html, /⚠ Duplicate ×2/);
    assert.match(html, /Duplicates <span class="dup-count">2<\/span>/);
    // filter
    const f = await admin.text('/orders?cod=duplicate');
    const ids = [...f.matchAll(/name="order_id" value="(\d+)"/g)].map((m) => Number(m[1]));
    assert.deepEqual(ids.sort(), [a, b].sort());
    // order page warning lists the other order
    const op = await admin.text(`/orders/${a}`);
    assert.match(op, /Possible duplicate order/);
    assert.match(op, new RegExp(`href="/orders/${b}"`));
    // cancel one → no longer a duplicate
    app.repo.setStatus(b, 'cancelled');
    assert.ok(!(await admin.text('/orders?status=all')).includes('⚠ Duplicate'));
    assert.ok(!(await admin.text(`/orders/${a}`)).includes('Possible duplicate order'));
  });
});

describe('average cost price', () => {
  let mock; let app; let admin;
  before(async () => {
    mock = await startMock();
    app = await startApp(mock);
    admin = browser(app.base);
    await admin.login('admin', 'secret123');
  });
  after(() => { app.server.close(); mock.server.close(); });

  const buy = (supplier, product, qty, cost, date) => {
    const f = new URLSearchParams({ supplier_id: supplier, date, paid: '0', discount: '0', shipping: '0' });
    f.append('product_id', product); f.append('qty', qty); f.append('cost', cost); f.append('lot_no', `F-${date}-${qty}`); f.append('expiry', '2030-12-31');
    return admin.post('/purchases', f);
  };

  test('cost price is the weighted average of stock on hand and each purchase; orders are costed at it', async () => {
    const sid = app.ctx.purchases.saveSupplier({ name: 'Avg Supplier' });
    const P = app.repo.saveProduct({ name: 'Avg Jar', sku: 'FJ', price: 500, cost: 100, stock: 2, active: 1 }); // 2 units @100
    // empty shelf: a brand-new product with no stock takes the purchase cost
    const Q = app.repo.saveProduct({ name: 'Fresh Jar', sku: 'FRJ', price: 500, cost: 0, stock: 0, active: 1 });
    await buy(sid, Q, 5, 180, '2026-11-02');
    assert.equal(app.repo.getProduct(Q).cost, 180);

    await buy(sid, P, 3, 150, '2026-11-01');
    assert.equal(app.repo.getProduct(P).cost, Math.round((2 * 100 + 3 * 150) / 5)); // 130
    await buy(sid, P, 4, 200, '2026-11-03');
    const avg = Math.round((5 * 130 + 4 * 200) / 9); // 161
    assert.equal(app.repo.getProduct(P).cost, avg);

    // selling doesn't change the average; the order line is costed at it
    const o1 = await makeOrder(admin, [[P, 3]], { status: 'confirmed' });
    assert.equal(app.repo.getOrder(o1).items[0].cost, avg);
    assert.equal(app.repo.getProduct(P).cost, avg);
    await admin.post(`/orders/${o1}/status`, { status: 'cancelled' });
    assert.equal(app.repo.getProduct(P).cost, avg);
    // buying more averages with what is left: 9 @161 + 3 @120
    await buy(sid, P, 3, 120, '2026-11-05');
    assert.equal(app.repo.getProduct(P).cost, Math.round((9 * avg + 3 * 120) / 12));
    // sell everything, then a new purchase sets the cost
    await makeOrder(admin, [[P, app.repo.getProduct(P).stock]], { status: 'confirmed' });
    assert.equal(app.repo.getProduct(P).stock, 0);
    await buy(sid, P, 10, 240, '2026-11-10');
    assert.equal(app.repo.getProduct(P).cost, 240);
    assert.match(await admin.text('/purchases/new'), /weighted average/);
  });
});

describe('products page: paging, delete with history, no manual stock', () => {
  let mock; let app; let admin;
  before(async () => {
    mock = await startMock();
    app = await startApp(mock);
    admin = browser(app.base);
    await admin.login('admin', 'secret123');
  });
  after(() => { app.server.close(); mock.server.close(); });

  test('10/20/50/100 per page with pager; filters with counts', async () => {
    for (let i = 1; i <= 25; i++) app.repo.saveProduct({ name: `Pager ${String(i).padStart(2, '0')}`, sku: `PG${i}`, price: 100 + i, cost: 50, stock: i <= 3 ? 0 : i, active: i === 25 ? 0 : 1 });
    const rows = (h) => (h.match(/<tr class="[^"]*" style="--i:/g) || []).length;
    let h = await admin.text('/products?per=10');
    assert.equal(rows(h), 10);
    assert.match(h, /Showing <b>1–10<\/b> of <b>25<\/b>/);
    assert.match(h, /<option selected>10<\/option>/);
    assert.match(h, /href="\/products\?per=10&amp;page=3"|href="\/products\?per=10&page=3"/);
    h = await admin.text('/products?per=10&page=3');
    assert.equal(rows(h), 5);
    assert.match(h, /Showing <b>21–25<\/b> of <b>25<\/b>/);
    assert.equal(rows(await admin.text('/products')), 20, 'default 20');
    assert.equal(rows(await admin.text('/products?per=50')), 25);
    assert.equal(rows(await admin.text('/products?per=7')), 20, 'only 10/20/50/100');
    h = await admin.text('/products?filter=out');
    assert.equal(rows(h), 3);
    assert.match(h, /Out of stock <span>3<\/span>/);
    assert.ok(!h.includes('>Hidden <') && !h.includes('Available for new orders'), 'no hidden filter / option');
    // no stock adjust anywhere on the page; add form has no stock input
    assert.ok(!h.includes('name="delta"') && !h.includes('name="stock"'));
    assert.match(await admin.text('/products?new=1'), /class="drawer open"/);
    assert.ok(!(await admin.text('/inventory/add')).includes('name="stock"'));
  });

  test('delete keeps history, hides the product, can be restored; blocked while in open orders', async () => {
    const P = app.repo.saveProduct({ name: 'Old Candle', sku: 'OC1', price: 300, cost: 100, stock: 6, active: 1 });
    const id = await makeOrder(admin, [[P, 2]], { status: 'confirmed' });
    // in an open order → blocked
    await admin.post(`/products/${P}/delete`);
    assert.match(admin.flash().text, /in open orders/);
    assert.equal(app.repo.getProduct(P).deleted_at, null);
    app.repo.setStatus(id, 'delivered', { force: true });
    await admin.post(`/products/${P}/delete`);
    assert.match(admin.flash().text, /Deleted “Old Candle”/);
    const p = app.repo.getProduct(P);
    assert.ok(p.deleted_at); assert.equal(p.deleted_by, 'Admin'); assert.equal(p.active, 0);
    // history kept
    assert.equal(app.repo.getOrder(id).items[0].name, 'Old Candle');
    const moves = app.repo.stockMoves({ productId: P }).rows.map((m) => m.reason);
    assert.equal(moves[0], 'Product deleted');
    assert.ok(moves.includes('Order confirmed') || moves.some((m) => m.startsWith('Order')));
    assert.match(await admin.text(`/inventory/ledger?product=${P}`), /Product deleted/);
    // hidden from products, order search and purchases; shown under Deleted
    assert.ok(!(await admin.text('/products?per=100')).includes('Old Candle'));
    assert.ok(!(await admin.text('/orders/new')).includes('Old Candle'));
    assert.ok(!(await admin.text('/purchases/new')).includes('Old Candle'));
    const del = await admin.text('/products?filter=deleted');
    assert.match(del, /Old Candle[^]*?Deleted \d{4}-\d\d-\d\d by Admin/);
    assert.match(del, new RegExp(`action="/products/${P}/restore"`));
    // can't be ordered; SKU reuse points to restore
    assert.equal((await admin.post('/orders', new URLSearchParams([['customer_name', 'X'], ['customer_phone', '01711112222'], ['customer_address', 'Dhaka road 5'], ['product_id', String(P)], ['qty', '1']]))).status, 400);
    const r = await admin.post('/products', { name: 'New Candle', sku: 'oc1', price: 1, active: '1' });
    assert.equal(r.status, 400); assert.match(await r.text(), /deleted product “Old Candle” — restore it/);
    // restore
    await admin.post(`/products/${P}/restore`);
    assert.equal(app.repo.getProduct(P).deleted_at, null);
    assert.equal(app.repo.getProduct(P).active, 1);
    assert.match(await admin.text('/products?per=100'), /Old Candle/);
    assert.equal(app.repo.stockMoves({ productId: P }).rows[0].reason, 'Product restored');
  });
});

describe('every product is for sale (no "available for new orders" option)', () => {
  let mock; let app; let admin;
  before(async () => {
    mock = await startMock();
    app = await startApp(mock);
    admin = browser(app.base);
    await admin.login('admin', 'secret123');
  });
  after(() => { app.server.close(); mock.server.close(); });

  test('no availability checkbox on the forms; new products start active; bulk activate leaves deleted ones alone', async () => {
    assert.ok(!(await admin.text('/products?new=1')).includes('Available for new orders'));
    assert.ok(!(await admin.text('/inventory/add')).includes('Available for new orders'));
    await admin.post('/products', { name: 'Always On', sku: 'AO1', price: 100 }); // no active field sent
    const p = app.repo.getProductBySku('AO1');
    assert.equal(p.active, 1);
    await admin.post('/products', { id: p.id, name: 'Always On', sku: 'AO1', price: 120 });
    assert.equal(app.repo.getProduct(p.id).active, 1);
    const cat = JSON.parse((await admin.text('/orders/new')).match(/id="catalog">([^]*?)<\/script>/)[1]);
    assert.ok(cat.some((x) => x.id === p.id));
    // bulk activate (repo helper) skips deleted products
    app.repo.showHiddenProducts();
    const H = app.repo.saveProduct({ name: 'Was Hidden', sku: 'WH1', price: 1, stock: 0, active: 0 });
    const D = app.repo.saveProduct({ name: 'Was Deleted', sku: 'WD1', price: 1, stock: 0, active: 1 });
    app.repo.deleteProduct(D);
    app.repo.showHiddenProducts();
    assert.equal(app.repo.getProduct(H).active, 1);
    assert.equal(app.repo.getProduct(D).active, 0);
    // versioned assets load
    const js = (await admin.text('/orders/new')).match(/\/public\/app\.js\?v=[a-z0-9]+/)[0];
    assert.equal((await admin.get(js)).status, 200);
  });
});

describe('agent price list (Inventory → Agent prices, gh.etechs.net/prices)', () => {
  let mock; let app; let admin;
  before(async () => {
    mock = await startMock();
    app = await startApp(mock);
    admin = browser(app.base);
    await admin.login('admin', 'secret123');
  });
  after(() => { app.server.close(); mock.server.close(); });

  const rawGet = (path, headers = {}) => new Promise((resolve, reject) => {
    const u = new URL(app.base);
    const r = http.request({ host: u.hostname, port: u.port, path, method: 'GET', headers }, (res) => { let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b })); });
    r.on('error', reject); r.end();
  });

  test('controls live on their own Inventory tab, not on Products', async () => {
    const A = app.repo.saveProduct({ name: 'Rose Serum', sku: 'RS9', price: 1500, cost: 700, stock: 9, active: 1 });
    const prod = await admin.text('/products');
    assert.ok(!prod.includes('so-btn') && !prod.includes('Agent link'), 'agent link settings stay on their own tab');
    // the agents' discount / highlight / note / stock out boxes are on Products too (save by themselves)
    assert.match(prod, /data-field="discount_price"[^]*data-field="agent_highlight"[^]*data-field="agent_note"[^]*class="ag-out"/);
    assert.match(prod, /href="\/inventory\/agent"[^>]*>Agent prices</);
    const page = await admin.text('/inventory/agent');
    assert.match(page, /value="https:\/\/gh\.etechs\.net\/prices"/);
    assert.match(page, new RegExp(`action="/inventory/agent/${A}/stockout"`));
    assert.match(page, new RegExp(`action="/inventory/agent/${A}/discount" class="disc-form"`));
    // stock out + discount
    await admin.post(`/inventory/agent/${A}/stockout`, { out: '1' });
    assert.equal(app.repo.getProduct(A).stock_out, 1);
    await admin.post(`/inventory/agent/${A}/discount`, { discount_price: '1600' });
    assert.match(admin.flash().text, /lower than/);
    await admin.post(`/inventory/agent/${A}/discount`, { discount_price: '1200' });
    assert.equal(app.repo.getProduct(A).discount_price, 1200);
    assert.match(page, /Discount for all products/);
    assert.ok(!page.includes(`action="/inventory/agent/${A}/discount" class="inline"`), 'no per-product discount switch');
    assert.doesNotMatch(await admin.text('/inventory/agent?filter=disc'), /class="pname">Rose Serum/, 'discount switch is off');
    await admin.post('/inventory/agent/discount-all', { on: '1' });
    assert.equal(app.repo.getSettings().agent_discount_on, '1');
    // note for agents
    await admin.post(`/inventory/agent/${A}/note`, { agent_note: '  New packaging   arriving soon ' });
    assert.equal(app.repo.getProduct(A).agent_note, 'New packaging arriving soon');
    assert.match(await admin.text('/inventory/agent'), /name="agent_note"[^>]*value="New packaging arriving soon"/);
    assert.match(await admin.text('/inventory/agent?filter=disc'), /Rose Serum/);
    const so = await admin.text('/inventory/agent?filter=out');
    assert.match(so, /Rose Serum[^]*● Stock out/);
    await admin.post(`/inventory/agent/${A}/stockout`, { out: '0' });
  });

  test('agents sign in once with username + password and stay signed in; see only price, discount and availability', async () => {
    const B = app.repo.saveProduct({ name: 'Mint Balm', sku: 'MB9', price: 400, cost: 150, stock: 0, active: 1 });
    // not signed in → login form
    let r = await fetch(`${app.base}/prices`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-robots-tag'), 'noindex, nofollow');
    let html = await r.text();
    assert.match(html, /action="\/prices\/login"/);
    assert.ok(!html.includes('Mint Balm'));
    // create agent login
    await admin.post('/inventory/agent/users', { name: 'Rina', username: 'Rina1', password: 'short' });
    assert.match(admin.flash().text, /at least 6/);
    await admin.post('/inventory/agent/users', { name: 'Rina', username: 'Rina1', password: 'agent-pass' });
    assert.match(await admin.text('/inventory/agent'), /<b>Rina<\/b><br><small class="muted">rina1/);
    // wrong password
    r = await fetch(`${app.base}/prices/login`, { method: 'POST', body: new URLSearchParams({ username: 'rina1', password: 'nope' }), redirect: 'manual' });
    assert.equal(r.headers.get('location'), '/prices?e=bad');
    // sign in
    r = await fetch(`${app.base}/prices/login`, { method: 'POST', body: new URLSearchParams({ username: 'RINA1', password: 'agent-pass' }), redirect: 'manual' });
    assert.equal(r.status, 303);
    const setc = r.headers.get('set-cookie');
    assert.match(setc, /agent_sid=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=34560000/, 'long-lived session (400 days)');
    const cookie = setc.split(';')[0];
    r = await fetch(`${app.base}/prices`, { headers: { cookie } });
    html = await r.text();
    assert.match(r.headers.get('set-cookie'), /Max-Age=34560000/, 'session renewed on every visit');
    assert.match(html, /Signed in as <b>Rina<\/b>/);
    const card = (name) => html.match(new RegExp(`<li class="[^"]*"[^>]*>(?:(?!</li>)[^])*?${name}(?:(?!</li>)[^])*?</li>`))[0];
    assert.match(card('Rose Serum'), /<s>৳1,500<\/s><b class="ag-disc">৳1,200<\/b>/);
    assert.match(card('Mint Balm'), /৳400[^]*Available/);
    assert.ok(!html.includes('৳700') && !html.includes('in stock') && !html.includes('href="/orders'), 'no costs, stock numbers or billing');
    // the agent session never opens billing
    assert.equal((await fetch(`${app.base}/orders`, { headers: { cookie }, redirect: 'manual' })).headers.get('location'), '/login');
    // discount off → hidden; stock out → shown
    const A = app.repo.getProductBySku('RS9').id;
    await admin.post('/inventory/agent/discount-all', { on: '0' });
    await admin.post(`/inventory/agent/${B}/stockout`, { out: '1' });
    html = await (await fetch(`${app.base}/prices`, { headers: { cookie } })).text();
    assert.ok(!card('Rose Serum').includes('1,200'));
    assert.match(card('Mint Balm'), /class="is-out"[^]*Stock out/);
    // admin: changing the password / disabling signs the agent out
    const ag = app.ctx.agents.list()[0];
    await admin.post(`/inventory/agent/users/${ag.id}`, { action: 'disable' });
    assert.match(await (await fetch(`${app.base}/prices`, { headers: { cookie } })).text(), /action="\/prices\/login"/);
    await admin.post(`/inventory/agent/users/${ag.id}`, { action: 'enable' });
    r = await fetch(`${app.base}/prices/login`, { method: 'POST', body: new URLSearchParams({ username: 'rina1', password: 'agent-pass' }), redirect: 'manual' });
    const c2 = r.headers.get('set-cookie').split(';')[0];
    assert.match(await (await fetch(`${app.base}/prices`, { headers: { cookie: c2 } })).text(), /Signed in as/);
    // sign out
    await fetch(`${app.base}/prices/logout`, { method: 'POST', headers: { cookie: c2 }, redirect: 'manual' });
    assert.match(await (await fetch(`${app.base}/prices`, { headers: { cookie: c2 } })).text(), /action="\/prices\/login"/);
    // billing staff can open it without an agent login
    assert.match(await admin.text('/prices'), /Signed in as <b>Admin<\/b>/);
    // turned off
    await admin.post('/inventory/agent/settings', { on: '0' });
    assert.equal((await fetch(`${app.base}/prices`)).status, 404);
    await admin.post('/inventory/agent/settings', new URLSearchParams([['on', '0'], ['on', '1']])); // checkbox ticked
    assert.equal((await fetch(`${app.base}/prices`)).status, 200);
  });

  test('billing keeps working on the same domain as the price list (e.g. gh.etechs.net)', async () => {
    let r = await rawGet('/login', { Host: 'gh.etechs.net' });
    assert.equal(r.status, 200, 'billing login reachable');
    assert.ok(!r.body.includes('action="/prices/login"'));
    r = await rawGet('/', { Host: 'gh.etechs.net' });
    assert.equal(r.headers.location, '/login', 'billing pages ask for the billing login, not the price list');
    r = await rawGet('/prices', { Host: 'gh.etechs.net' });
    assert.equal(r.status, 200); assert.match(r.body, /action="\/prices\/login"/);
  });
});

describe('force cancel (admin) and product deactivate', () => {
  let mock; let app; let admin;
  before(async () => {
    mock = await startMock();
    app = await startApp(mock);
    admin = browser(app.base);
    await admin.login('admin', 'secret123');
  });
  after(() => { app.server.close(); mock.server.close(); });

  test('admin can force cancel any order; courier updates can’t reopen it; stock choice respected; staff can’t', async () => {
    const P = app.repo.saveProduct({ name: 'FC Item', sku: 'FC1', price: 300, cost: 100, stock: 10, active: 1 });
    const a = await makeOrder(admin, [[P, 2]], { status: 'confirmed' });
    await admin.post(`/orders/${a}/send`);
    let o = app.repo.getOrder(a);
    assert.ok(o.consignment_id); assert.equal(app.repo.getProduct(P).stock, 8);
    // normal cancel isn't offered once with the courier; force cancel is (admin)
    const page = await admin.text(`/orders/${a}`);
    assert.match(page, /id="force-cancel"/);
    assert.match(await admin.text('/orders?status=all'), new RegExp(`href="/orders/${a}#force-cancel">⛔ Force cancel`));
    // reason required
    await admin.post(`/orders/${a}/force-cancel`, { reason: '', restock: '1' });
    assert.match(admin.flash().text, /Write why/);
    await admin.post(`/orders/${a}/force-cancel`, { reason: 'Customer refused on phone', restock: '1' });
    assert.match(admin.flash().text, /force-cancelled — also cancel the parcel in your Steadfast panel/);
    o = app.repo.getOrder(a);
    assert.equal(o.status, 'cancelled'); assert.ok(o.force_cancelled_at);
    assert.equal(app.repo.getProduct(P).stock, 10, 'products back in stock');
    assert.match(o.events[0].message, /FORCE CANCEL, products back in stock\) — Customer refused on phone/);
    // a later courier update doesn't reopen it
    await app.hook({ consignment_id: o.consignment_id, status: 'delivered' });
    assert.equal(app.repo.getOrder(a).status, 'cancelled');
    assert.equal(app.repo.getProduct(P).stock, 10);
    // without putting stock back (e.g. delivered and kept)
    const b = await makeOrder(admin, [[P, 3]], { status: 'confirmed' });
    app.repo.setStatus(b, 'delivered', { force: true });
    await admin.post(`/orders/${b}/force-cancel`, { reason: 'Paid outside, keep record' }); // checkbox unticked
    assert.equal(app.repo.getOrder(b).status, 'cancelled');
    assert.equal(app.repo.getProduct(P).stock, 7, 'stock stays out');
    assert.match(app.repo.getOrder(b).events[0].message, /products NOT returned to stock/);
    // staff / manager can't
    await admin.post('/users', { name: 'Mgr', username: 'mgrfc', password: 'manager-pass', role: 'manager' });
    const mgr = browser(app.base); await mgr.login('mgrfc', 'manager-pass');
    const c = await makeOrder(admin, [[P, 1]]);
    assert.equal((await mgr.post(`/orders/${c}/force-cancel`, { reason: 'x', restock: '1' })).status, 403);
    assert.ok(!(await mgr.text(`/orders/${c}`)).includes('id="force-cancel"'));
  });

  test('deactivate / activate button; inactive products stay inactive after edit and restart', async () => {
    const P = app.repo.saveProduct({ name: 'Seasonal Jam', sku: 'SJ9', price: 250, cost: 90, stock: 4, active: 1 });
    assert.match(await admin.text('/products'), new RegExp(`action="/products/${P}/active"[^]*?>Deactivate<`));
    await admin.post(`/products/${P}/active`, { active: '0' });
    assert.match(admin.flash().text, /deactivated/);
    assert.equal(app.repo.getProduct(P).active, 0);
    let h = await admin.text('/products?filter=inactive');
    assert.match(h, /Seasonal Jam[^]*Inactive/); assert.match(h, /Inactive <span>1<\/span>/);
    assert.match(h, new RegExp(`action="/products/${P}/active"[^]*?>Activate<`));
    // editing keeps it inactive
    await admin.post('/products', { id: P, name: 'Seasonal Jam', sku: 'SJ9', price: 260, cost: 90 });
    assert.equal(app.repo.getProduct(P).active, 0);
    // new order: shown but not addable; agent list: hidden
    const cat = JSON.parse((await admin.text('/orders/new')).match(/id="catalog">([^]*?)<\/script>/)[1]);
    assert.equal(cat.find((x) => x.id === P).off, 1);
    assert.ok(!(await admin.text('/prices')).includes('Seasonal Jam'));
    // logged in the stock history
    assert.equal(app.repo.stockMoves({ productId: P }).rows[0].reason, 'Product deactivated');
    // activate again
    await admin.post(`/products/${P}/active`, { active: '1' });
    assert.equal(app.repo.getProduct(P).active, 1);
    assert.match(await admin.text('/prices'), /Seasonal Jam/);
  });
});

describe('orders open on Pending (no All tab)', () => {
  let mock; let app; let admin;
  before(async () => {
    mock = await startMock();
    app = await startApp(mock);
    admin = browser(app.base);
    await admin.login('admin', 'secret123');
  });
  after(() => { app.server.close(); mock.server.close(); });

  test('default is Pending; search still looks through every status', async () => {
    const P = app.repo.saveProduct({ name: 'Tab Item', price: 100, stock: 20, active: 1 });
    const pend = await makeOrder(admin, [[P, 1]]);
    const conf = await makeOrder(admin, [[P, 1]], { status: 'confirmed' });
    const ids = (h) => [...h.matchAll(/name="order_id" value="(\d+)"/g)].map((m) => Number(m[1]));
    const h = await admin.text('/orders');
    assert.ok(!/<a href="\/orders[^"]*"[^>]*>All<\/a>/.test(h), 'no All tab');
    assert.match(h, /<a href="\/orders\?status=pending" class="on">Pending<\/a>/);
    assert.deepEqual(ids(h), [pend]);
    assert.deepEqual(ids(await admin.text('/orders?status=confirmed')), [conf]);
    const inv = app.repo.getOrder(conf).invoice_no;
    assert.deepEqual(ids(await admin.text(`/orders?q=${inv}`)), [conf], 'search finds confirmed orders too');
    assert.deepEqual(ids(await admin.text('/orders?status=all')).sort(), [pend, conf].sort());
  });
});

describe('best-seller suggestions, purchase search box, risk check on the price list', () => {
  let mock; let app; let admin;
  before(async () => {
    mock = await startMock();
    app = await startApp(mock);
    admin = browser(app.base);
    await admin.login('admin', 'secret123');
  });
  after(() => { app.server.close(); mock.server.close(); });

  test('catalogues carry units sold (cancelled orders and returns not counted)', async () => {
    const A = app.repo.saveProduct({ name: 'Top Seller', sku: 'TS1', price: 100, cost: 40, stock: 50, active: 1 });
    const B = app.repo.saveProduct({ name: 'Slow Seller', sku: 'SS1', price: 100, cost: 40, stock: 50, active: 1 });
    await makeOrder(admin, [[A, 5]], { status: 'confirmed' });
    await makeOrder(admin, [[B, 1]]);
    const c = await makeOrder(admin, [[B, 9]]);
    await admin.post(`/orders/${c}/status`, { status: 'cancelled' });
    const cat = JSON.parse((await admin.text('/orders/new')).match(/id="catalog">([^]*?)<\/script>/)[1]);
    assert.equal(cat.find((p) => p.id === A).sold, 5);
    assert.equal(cat.find((p) => p.id === B).sold, 1, 'cancelled order not counted');
    // purchase page: search box instead of the product dropdown / Add product button
    const ph = await admin.text('/purchases/new');
    assert.match(ph, /id="pp-search-input"/);
    assert.ok(!ph.includes('id="p-add"') && !ph.includes('<select name="product_id"'));
    const pcat = JSON.parse(ph.match(/id="p-catalog">([^]*?)<\/script>/)[1]);
    assert.deepEqual({ ...pcat.find((p) => p.id === A), img: undefined, cat: undefined }, { id: A, name: 'Top Seller', sku: 'TS1', cost: 40, stock: 45, img: undefined, cat: undefined, sold: 5, s30: 5, fav: 0, low: 0 });
    assert.match(ph, /data-qpick="purchase"/, 'quick pick box');
    assert.match(await admin.text('/orders/new'), /data-qpick="order"/);
    assert.equal(cat.find((p) => p.id === A).s30, 5, 'sold in the last 30 days');
    // ★ favourites (shared) — toggled from the "Click to add products" list
    const fr = await fetch(`${app.base}/products/${A}/favorite`, { method: 'POST', headers: { Cookie: Object.entries(admin.jar).map(([k, v]) => `${k}=${v}`).join('; ') } });
    assert.deepEqual(await fr.json(), { fav: 1 });
    const cat2 = JSON.parse((await admin.text('/orders/new')).match(/id="catalog">([^]*?)<\/script>/)[1]);
    assert.equal(cat2.find((p) => p.id === A).fav, 1);
    assert.match(await admin.text('/orders/new'), /Click to add products/);
    // the form still saves the same fields
    const sid = app.ctx.purchases.saveSupplier({ name: 'Search Sup' });
    const f = new URLSearchParams({ supplier_id: sid, date: '2026-11-20', paid: '0', discount: '0', shipping: '0' });
    for (const [k, v] of [['product_id', A], ['qty', 3], ['cost', 45], ['lot_no', 'L1'], ['expiry', '2030-12-31'], ['product_id', A], ['qty', 2], ['cost', 46], ['lot_no', 'L2'], ['expiry', '2030-12-31']]) f.append(k, v);
    assert.equal((await admin.post('/purchases', f)).status, 303);
    assert.equal(app.repo.getProduct(A).stock, 50);
    assert.deepEqual(app.repo.lotsForProduct(A).map((l) => l.lot_no), ['L1', 'L2'], 'same product twice = two lots');
    // the last batch + expiry come with the product, for the list (bold) and the "Old batch" tick on each line
    const ph2 = await admin.text('/purchases/new');
    const pc2 = JSON.parse(ph2.match(/id="p-catalog">([^]*?)<\/script>/)[1]).find((p) => p.id === A);
    assert.deepEqual([pc2.lot, pc2.exp], ['L2', '2030-12-31']);
    assert.match(ph2, /<label class="same-lot" hidden><input type="checkbox" class="use-last"> <span>Old batch/);
    assert.match(await (await admin.get('/public/app.js')).text(), /Last batch <b>/);
    assert.match(await (await admin.get('/public/app.js')).text(), /qp-added/, 'added products are red');
  });

  test('agents check delivery risk on the price list; admin sees who checked what and how many', async () => {
    mock.fraud = (url) => (url.includes('01811111111') ? { delivered_count: 9, cancelled_count: 1 } : { delivered_count: 1, cancelled_count: 4 });
    await admin.post('/inventory/agent/users', { name: 'Rina', username: 'rina', password: 'agent-pass' });
    let r = await fetch(`${app.base}/prices/login`, { method: 'POST', body: new URLSearchParams({ username: 'rina', password: 'agent-pass' }), redirect: 'manual' });
    const cookie = r.headers.get('set-cookie').split(';')[0];
    assert.match(await (await fetch(`${app.base}/prices`, { headers: { cookie } })).text(), /id="ag-risk"/);
    // not signed in → refused
    assert.equal((await fetch(`${app.base}/prices/risk`, { method: 'POST', body: new URLSearchParams({ phone: '01811111111' }) })).status, 401);
    const check = async (phone, c = cookie) => (await fetch(`${app.base}/prices/risk`, { method: 'POST', body: new URLSearchParams({ phone }), headers: { cookie: c } })).json();
    let d = await check('01811111111');
    assert.equal(d.courier.level, 'low'); assert.equal(d.courier.delivered, 9);
    d = await check('+8801922222222');
    assert.equal(d.courier.level, 'high');
    await check('01811111111'); // same number again
    assert.equal((await check('123')).valid, false);
    // admin log
    const page = await admin.text('/inventory/agent');
    assert.match(page, /Delivery risk check log/);
    assert.match(page, /<b>Rina<\/b><\/a><\/td><td class="r">3<\/td><td class="r"><b>2<\/b><\/td>/, '3 checks, 2 different numbers');
    assert.match(page, /<code>01922222222<\/code><\/td>\s*<td><span class="rk rk-high">⛔ High<\/span> 1 delivered · 4 cancelled \(20%\)/);
    const only = await admin.text('/inventory/agent?log=Rina');
    assert.match(only, /Checks by Rina/);
    // billing staff can check too and are logged under their name
    await check('01811111111', '');
    await admin.post('/prices/risk', { phone: '01811111111' });
    assert.match(await admin.text('/inventory/agent'), /<b>Admin<\/b><\/a><\/td><td class="r">1<\/td>/);
    // managers don't see the log
    await admin.post('/users', { name: 'Mgr', username: 'mgrlog', password: 'manager-pass', role: 'manager' });
    const mgr = browser(app.base); await mgr.login('mgrlog', 'manager-pass');
    assert.ok(!(await mgr.text('/inventory/agent')).includes('Delivery risk check log'));
    mock.fraud = null;
  });
});

describe('stock adjust: admin only', () => {
  let mock; let app; let admin;
  before(async () => {
    mock = await startMock();
    app = await startApp(mock);
    admin = browser(app.base);
    await admin.login('admin', 'secret123');
  });
  after(() => { app.server.close(); mock.server.close(); });

  test('admin adjusts from the product panel (logged); managers and staff can’t', async () => {
    const P = app.repo.saveProduct({ name: 'Adjust Me', sku: 'AM1', price: 100, cost: 50, stock: 5, active: 1 });
    const form = await admin.text(`/products?edit=${P}`);
    assert.match(form, new RegExp(`action="/products/${P}/stock" class="adjust-form" id="adjust"`));
    assert.match(await admin.text('/products'), new RegExp(`#adjust">± Adjust stock \\(admin\\)`));
    await admin.post(`/products/${P}/stock`, { delta: '-2', reason: 'damaged', note: 'Broken jar' });
    assert.match(admin.flash().text, /Adjust Me: stock -2 → 3 \(Damaged \/ lost\)/);
    const m = app.repo.stockMoves({ productId: P }).rows[0];
    assert.deepEqual([m.reason, m.delta, m.note, m.user_name], ['Damaged / lost', -2, 'Broken jar', 'Admin']);
    await admin.post(`/products/${P}/stock`, { delta: '-10', reason: 'count' });
    assert.match(admin.flash().text, /only 3 in stock/);
    await admin.post('/users', { name: 'Mgr', username: 'mgradj', password: 'manager-pass', role: 'manager' });
    const mgr = browser(app.base); await mgr.login('mgradj', 'manager-pass');
    assert.equal((await mgr.post(`/products/${P}/stock`, { delta: '5' })).status, 403);
    assert.ok(!(await mgr.text(`/products?edit=${P}`)).includes('class="adjust-form"'));
    assert.equal(app.repo.getProduct(P).stock, 3);
  });
});

describe('order product log (supplier & batch per order)', () => {
  let mock; let app; let admin;
  before(async () => {
    mock = await startMock();
    app = await startApp(mock);
    admin = browser(app.base);
    await admin.login('admin', 'secret123');
  });
  after(() => { app.server.close(); mock.server.close(); });

  test('order page and lookup by invoice or phone show supplier, lot, expiry, purchase', async () => {
    const s1 = app.ctx.purchases.saveSupplier({ name: 'Dhaka Wholesale' });
    const s2 = app.ctx.purchases.saveSupplier({ name: 'Ctg Traders' });
    const P = app.repo.saveProduct({ name: 'Trace Cream', sku: 'TC1', price: 500, cost: 200, stock: 1, active: 1 }); // 1 older unit
    const buy = (sid, qty, lot, exp, date) => {
      const f = new URLSearchParams({ supplier_id: sid, date, paid: '0', discount: '0', shipping: '0' });
      for (const [k, v] of [['product_id', P], ['qty', qty], ['cost', 210], ['lot_no', lot], ['expiry', exp]]) f.append(k, v);
      return admin.post('/purchases', f);
    };
    await buy(s1, 2, 'DW-01', '2027-03-31', '2026-10-01');
    await buy(s2, 5, 'CT-77', '2027-09-30', '2026-10-10');
    const id = await makeOrder(admin, [[P, 4]], { status: 'confirmed' }); // 1 older + 2 DW-01 + 1 CT-77
    const o = app.repo.getOrder(id);
    const card = (await admin.text(`/orders/${id}`)).match(/📦 Product source[^]*?<\/section>/)[0];
    assert.match(card, /<td class="r">2<\/td>\s*<td><a href="\/purchases\/suppliers\/\d+">Dhaka Wholesale<\/a><\/td>\s*<td><b>DW-01<\/b><\/td><td>2027-03-31<\/td>/);
    assert.match(card, /<td class="r">1<\/td>\s*<td><a href="\/purchases\/suppliers\/\d+">Ctg Traders<\/a><\/td>\s*<td><b>CT-77<\/b><\/td><td>2027-09-30<\/td>/);
    assert.match(card, /<td class="r">1<\/td><td colspan="4">older stock/);
    assert.match(card, /PO-\d{4}/);
    // lookup by invoice and by phone
    let h = await admin.text(`/inventory/lots?order=${o.invoice_no.toLowerCase()}`);
    assert.match(h, new RegExp(`<a href="/orders/${id}">${o.invoice_no}</a>`));
    assert.match(h, /Dhaka Wholesale[^]*DW-01[^]*Ctg Traders[^]*CT-77/);
    h = await admin.text(`/inventory/lots?order=${encodeURIComponent('+88' + o.customer_phone)}`);
    assert.match(h, new RegExp(`${o.invoice_no}`));
    assert.match(await admin.text('/inventory/lots?order=NOPE999'), /No order found/);
    // a pending order waiting for stock (more than is left) shows it isn't taken yet
    const pend = await makeOrder(admin, [[P, 50]]);
    assert.match((await admin.text(`/orders/${pend}`)).match(/📦 Product source[^]*?<\/section>/)[0], /not taken from stock yet/);
    // staff without lots access don't get the card
    await admin.post('/users', { name: 'Staff', username: 'stafftrace', password: 'staff-pass-1', role: 'staff' });
    const st = browser(app.base); await st.login('stafftrace', 'staff-pass-1');
    assert.ok(!(await st.text(`/orders/${id}`)).includes('📦 Product source'));
  });
});

describe('stay on New order after create; inventory totals for admin', () => {
  let mock; let app; let admin;
  before(async () => {
    mock = await startMock();
    app = await startApp(mock);
    admin = browser(app.base);
    await admin.login('admin', 'secret123');
  });
  after(() => { app.server.close(); mock.server.close(); });

  test('create order returns to a blank New order form with a link to the order', async () => {
    const P = app.repo.saveProduct({ name: 'Stay Item', sku: 'ST1', price: 200, cost: 120, stock: 10, active: 1 });
    const r = await admin.post('/orders', orderForm({ customer_name: 'Stay Test', customer_phone: '01711223344', customer_address: 'Road 9, Dhanmondi, Dhaka' }, [[P, 1]]));
    assert.equal(r.status, 303);
    const loc = r.headers.get('location');
    assert.match(loc, /^\/orders\/new\?created=\d+$/);
    const id = Number(loc.split('=').pop());
    const html = await admin.text(loc);
    assert.match(html, /created — collect/);
    assert.match(html, new RegExp(`<a href="/orders/${id}">View order →</a>`));
    assert.ok(!html.includes('value="01711223344"'), 'form is empty for the next order');
  });

  test('previous address is offered by a button, not filled in automatically', async () => {
    const js = await (await admin.get('/public/app.js')).text();
    assert.match(js, /Use previous address/);
    assert.ok(!js.includes("if (!form.elements.customer_address.value) form.elements.customer_address.value = d.address"));
  });

  test('admin sees total inventory cost and price; others don’t', async () => {
    const before = await admin.text('/products');
    const cost = Number(before.match(/Total inventory cost<\/span><b>৳\s?([\d,]+)/)[1].replace(/,/g, ''));
    app.repo.saveProduct({ name: 'Totals A', sku: 'TA1', price: 100, cost: 60, stock: 3, active: 1 });
    const html = await admin.text('/products');
    assert.match(html, /id="inv-totals"/);
    assert.equal(Number(html.match(/Total inventory cost<\/span><b>৳\s?([\d,]+)/)[1].replace(/,/g, '')), cost + 180);
    assert.match(html, /Total inventory price<\/span><b>/);
    await admin.post('/users', { name: 'MgrInv', username: 'mgrinv', password: 'manager-pass', role: 'manager' });
    const mgr = browser(app.base); await mgr.login('mgrinv', 'manager-pass');
    const m = await mgr.text('/products');
    assert.ok(!m.includes('Total inventory cost') && !m.includes('Total inventory price'), 'no totals for others (the agents’ discount ✓ may show)');
  });
});

describe('batch choice: order form, packing, returns', () => {
  let mock; let app; let admin;
  before(async () => {
    mock = await startMock();
    app = await startApp(mock);
    admin = browser(app.base);
    await admin.login('admin', 'secret123');
  });
  after(() => { app.server.close(); mock.server.close(); });

  test('choose batch at order, re-pick at packing, return goes back to the packed batch and is logged', async () => {
    const s1 = app.ctx.purchases.saveSupplier({ name: 'Batch Sup' });
    const P = app.repo.saveProduct({ name: 'Two Batch Oil', sku: 'TBO1', price: 400, cost: 0, stock: 0, active: 1 });
    const One = app.repo.saveProduct({ name: 'One Batch Oil', sku: 'OBO1', price: 300, cost: 0, stock: 0, active: 1 });
    const buy = (pid, qty, lot, exp, date) => {
      const f = new URLSearchParams({ supplier_id: s1, date, paid: '0', discount: '0', shipping: '0' });
      for (const [k, v] of [['product_id', pid], ['qty', qty], ['cost', 200], ['lot_no', lot], ['expiry', exp]]) f.append(k, v);
      return admin.post('/purchases', f);
    };
    await buy(P, 3, 'A1', '2027-01-31', '2026-09-01');
    await buy(P, 4, 'B2', '2027-12-31', '2026-11-01');
    await buy(One, 5, 'C3', '2027-06-30', '2026-11-01');
    // order form: only the product with two batches carries a batch list
    const form = await admin.text('/orders/new');
    const cat = JSON.parse(form.match(/<script type="application\/json" id="catalog">([^]*?)<\/script>/)[1]);
    assert.deepEqual(cat.find((p) => p.id === P).batches.map((b) => [b.k, b.label, b.qty]), [['A1|2027-01-31', 'Lot A1 · Exp 2027-01-31', 3], ['B2|2027-12-31', 'Lot B2 · Exp 2027-12-31', 4]]);
    assert.deepEqual(cat.find((p) => p.id === One).batches, [], 'one batch → no popup');
    assert.match(form, /name="lot_key"/);
    // create with batch B2 (FIFO would take A1)
    const f = orderForm({ customer_name: 'Batch Buyer', customer_phone: '01712121212', customer_address: 'Road 3, Banani, Dhaka' }, [[P, 2], [One, 1]]);
    f.append('lot_key', 'B2|2027-12-31'); f.append('lot_key', '');
    const id = Number((await admin.post('/orders', f)).headers.get('location').match(/created=(\d+)/)[1]);
    await admin.post(`/orders/${id}/status`, { status: 'confirmed' });
    let o = app.repo.getOrder(id);
    assert.deepEqual(o.items.find((i) => i.product_id === P).lots.map((l) => [l.lot_no, l.qty]), [['B2', 2]]);
    // packing: the two-batch product asks for the batch; the one-batch product doesn't
    const look = await (await admin.get(`/packing/lookup?code=${o.invoice_no}`)).json();
    const line = look.order.lines.find((l) => l.sku === 'TBO1');
    assert.equal(line.batches.length, 2);
    assert.deepEqual(line.batches.map((b) => b.qty), [3, 4], 'own held units count as available');
    assert.deepEqual(line.booked, [{ key: 'B2|2027-12-31', n: 2 }]);
    assert.ok(!look.order.lines.find((l) => l.sku === 'OBO1').batches);
    const pack = (scans) => fetch(`${app.base}/packing/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: Object.entries(admin.jar).map(([k, v]) => `${k}=${v}`).join('; ') }, body: JSON.stringify({ scans }) });
    let r = await pack(['TBO1', 'TBO1', 'OBO1']);
    assert.equal(r.status, 422);
    assert.match((await r.json()).error, /choose the batch/);
    r = await pack([{ sku: 'TBO1', batch: 'A1|2027-01-31' }, { sku: 'TBO1', batch: 'A1|2027-01-31' }, 'OBO1']);
    assert.equal(r.status, 200);
    o = app.repo.getOrder(id);
    assert.deepEqual(o.items.find((i) => i.product_id === P).lots.map((l) => [l.lot_no, l.qty]), [['A1', 2]], 're-booked on the packed batch');
    assert.equal(app.repo.getProduct(P).stock, 5, 'stock unchanged by re-booking');
    assert.deepEqual(app.repo.lotsForProduct(P).map((l) => l.qty_left), [1, 4]);
    assert.match(o.events.map((e) => e.message).join('\n'), /Batch picked at packing — Two Batch Oil: Lot A1 · Exp 2027-01-31 ×2/);
    // parcel comes back
    await admin.post(`/orders/${id}/send`);
    o = app.repo.getOrder(id);
    await app.hook({ notification_type: 'delivery_status', consignment_id: o.consignment_id, status: 'cancelled', cod_amount: 0, delivery_charge: 60 });
    const it = o.items.find((i) => i.product_id === P);
    await admin.post(`/orders/${id}/return`, { [`qty_${it.id}`]: '2' });
    o = app.repo.getOrder(id);
    assert.match(o.events.map((e) => e.message).join('\n'), /Two Batch Oil ×2 \(back to Lot A1 · Exp 2027-01-31\)/);
    assert.deepEqual(app.repo.lotsForProduct(P).map((l) => l.qty_left), [3, 4], 'back into lot A1, not mixed into B2');
    const card = (await admin.text(`/orders/${id}`)).match(/📦 Product source[^]*?<\/section>/)[0];
    assert.match(card, /↩ Two Batch Oil[^]*?<td class="r">2<\/td>[^]*?<b>A1<\/b>[^]*?back in stock/);
  });
});

describe('agent price list search', () => {
  let mock; let app; let admin;
  before(async () => { mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123'); });
  after(() => { app.server.close(); mock.server.close(); });
  test('hidden rows really hide (grid style no longer overrides [hidden]) and search is normalized', async () => {
    app.repo.saveProduct({ name: 'COSRX Snail Mucin', sku: 'CSM1', price: 900, cost: 500, stock: 3, active: 1 });
    const html = await admin.text('/prices');
    assert.match(html, /\.ag-list li\[hidden\]\{display:none!important\}/);
    assert.match(html, /const norm=/);
    assert.match(html, /li\._c\.includes\(compact\)/, 'matches without spaces too');
  });
});

describe('purchase lot / expiry required; risk check number clean-up', () => {
  let mock; let app; let admin;
  before(async () => { mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123'); });
  after(() => { app.server.close(); mock.server.close(); });
  test('a purchase line without lot / batch or expiry is refused', async () => {
    const sid = app.ctx.purchases.saveSupplier({ name: 'Req Sup' });
    const P = app.repo.saveProduct({ name: 'Req Item', sku: 'RQ1', price: 300, cost: 0, stock: 0, active: 1 });
    const post = (lot, exp) => {
      const f = new URLSearchParams({ supplier_id: sid, date: '2026-11-20', paid: '0', discount: '0', shipping: '0' });
      for (const [k, v] of [['product_id', P], ['qty', 2], ['cost', 100], ['lot_no', lot], ['expiry', exp]]) f.append(k, v);
      return admin.post('/purchases', f);
    };
    let r = await post('', '2027-05-01');
    assert.equal(r.status, 400); assert.match(await r.text(), /enter the lot \/ batch no\./);
    r = await post('B1', '');
    assert.equal(r.status, 400); assert.match(await r.text(), /enter the expiry date/);
    assert.equal(app.repo.getProduct(P).stock, 0);
    assert.equal((await post('B1', '2027-05-01')).status, 303);
    assert.equal(app.repo.getProduct(P).stock, 2);
    const form = await admin.text('/purchases/new');
    assert.match(form, /name="lot_no"[^>]*required/);
    assert.match(form, /<input name="expiry" class="exp-in" inputmode="numeric"[^>]*required/);
  });
  test('risk check accepts +880 / 880 / spaces / dashes and checks 01XXXXXXXXX', async () => {
    const html = await admin.text('/prices');
    assert.match(html, /const clean=/);
    mock.fraud = { total_parcels: 0, total_delivered: 0, total_cancelled: 0 };
    const cookie = Object.entries(admin.jar).map(([k, v]) => `${k}=${v}`).join('; ');
    for (const raw of ['+880 1712-345678', '8801712345678', '01712 345 678', '০১৭১২৩৪৫৬৭৮', '+৮৮০ ১৭১২-৩৪৫৬৭৮']) {
      const d = await (await fetch(`${app.base}/prices/risk`, { method: 'POST', headers: { cookie, Accept: 'application/json' }, body: new URLSearchParams({ phone: raw }) })).json();
      assert.equal(d.phone, '01712345678');
    }
    assert.ok(mock.fraudCalls.length >= 1, 'checked with the courier');
    assert.ok(mock.fraudCalls.every((c) => c.url.endsWith('/01712345678')), 'sends the number starting with 0, never 880 / 88');
  });
});

describe('new order phone box clean-up', () => {
  let mock; let app; let admin;
  before(async () => { mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123'); });
  after(() => { app.server.close(); mock.server.close(); });
  test('the box cleans +880 / spaces / dashes in the browser, and the server saves 01XXXXXXXXX', async () => {
    const js = await (await admin.get('/public/app.js')).text();
    assert.match(js, /const cleanPhone = /);
    assert.match(await admin.text('/orders/new'), /name="customer_phone"[^>]*inputmode="numeric"/);
    const P = app.repo.saveProduct({ name: 'Phone Item', sku: 'PH1', price: 100, cost: 50, stock: 5, active: 1 });
    const id = await makeOrder(admin, [[P, 1]], { extra: { customer_phone: '+880 1712-345678' } });
    assert.equal(app.repo.getOrder(id).customer_phone, '01712345678');
  });
});

describe('sub-urban delivery area', () => {
  let mock; let app; let admin;
  before(async () => { mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123'); });
  after(() => { app.server.close(); mock.server.close(); });
  test('own charge in Settings, picked on the order form, used when the charge is left empty', async () => {
    const st = await admin.text('/settings');
    assert.match(st, /name="delivery_suburban"[^>]*value="100"/);
    const s = app.repo.getSettings();
    await admin.post('/settings', { shop_name: 'Shop', shop_phone: '', shop_email: '', shop_address: '', shop_logo_url: '', invoice_footer: '', invoice_prefix: s.invoice_prefix || app.settings().invoicePrefix,
      delivery_inside: '60', delivery_suburban: '90', delivery_outside: '120', low_stock: '5', public_url: '', panel_url: '', order_sources: 'Facebook', status_tags: '' });
    assert.equal(app.settings().deliverySuburban, 90);
    const form = await admin.text('/orders/new');
    assert.match(form, /<option value="suburban" >Sub-urban — ৳90<\/option>|<option value="suburban"\s*>Sub-urban — ৳90<\/option>/);
    assert.match(form, /data-suburban="90"/);
    const P = app.repo.saveProduct({ name: 'Sub Item', sku: 'SUB1', price: 500, cost: 200, stock: 5, active: 1 });
    const id = await makeOrder(admin, [[P, 1]], { extra: { delivery_zone: 'suburban', delivery_charge: '' } });
    const o = app.repo.getOrder(id);
    assert.equal(o.delivery_zone, 'suburban');
    assert.equal(o.delivery_charge, 90);
    assert.equal(o.total, 590);
    assert.match(await admin.text(`/orders/${id}`), /Delivery \(sub-urban\)/);
    const js = await (await admin.get('/public/app.js')).text();
    assert.match(js, /zone\.value === 'suburban' \? form\.dataset\.suburban/);
  });
});

describe('agent page lots, purchase last price, long search lists', () => {
  let mock; let app; let admin;
  before(async () => { mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123'); });
  after(() => { app.server.close(); mock.server.close(); });
  const buy = (sid, pid, qty, cost, lot, exp) => {
    const f = new URLSearchParams({ supplier_id: sid, date: '2026-11-20', paid: '0', discount: '0', shipping: '0' });
    for (const [k, v] of [['product_id', pid], ['qty', qty], ['cost', cost], ['lot_no', lot], ['expiry', exp]]) f.append(k, v);
    return admin.post('/purchases', f);
  };
  test('agents see every batch’s lot and expiry; expired ones are marked', async () => {
    const sid = app.ctx.purchases.saveSupplier({ name: 'Lot Sup' });
    const P = app.repo.saveProduct({ name: 'Snail Essence', sku: 'SE1', price: 1500, cost: 0, stock: 0, active: 1 });
    await buy(sid, P, 3, 800, 'A11', '2025-01-31');
    await buy(sid, P, 5, 820, 'B22', '2028-06-30');
    const html = await admin.text('/prices');
    const li = html.match(/<li[^>]*data-s="snail essence[^]*?<\/li>/)[0];
    assert.match(li, /<span class="ag-lot exp">Lot A11 · Exp 2025-01-31 ⚠<\/span>/);
    assert.match(li, /<span class="ag-lot ">Lot B22 · Exp 2028-06-30<\/span>/);
    assert.match(li, /data-s="snail essence se1[^"]*a11 b22"/, 'agents can search by lot no.');
  });
  test('new purchase: cost box starts with the previous purchase price', async () => {
    const P = app.repo.getProductBySku('SE1').id;
    const form = await admin.text('/purchases/new');
    const cat = JSON.parse(form.match(/<script type="application\/json" id="p-catalog">([^]*?)<\/script>/)[1]);
    assert.equal(cat.find((p) => p.id === P).cost, 820, 'latest purchase price, not the average / FIFO cost');
    const pre = await admin.text(`/purchases/new?pick=${P}:2`);
    assert.match(pre, /data-items='[^']*&quot;cost&quot;:820/);
  });
  test('product searches load more rows on scroll instead of stopping at 12', async () => {
    const js = await (await admin.get('/public/app.js')).text();
    assert.match(js, /function lazyFill\(/);
    assert.ok(!/\.slice\(0, 12\)/.test(js), 'no 12-row cap');
    assert.match(js, /All products \(\$\{rest\.length\}\)/);
  });
});

describe('purchase history: all products from all purchases in one list', () => {
  let mock; let app; let admin;
  before(async () => { mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123'); });
  after(() => { app.server.close(); mock.server.close(); });
  test('lists every purchased line with filters, totals, paging and CSV', async () => {
    const s1 = app.ctx.purchases.saveSupplier({ name: 'Hist Sup A' }); const s2 = app.ctx.purchases.saveSupplier({ name: 'Hist Sup B' });
    const A = app.repo.saveProduct({ name: 'Aloe Gel', sku: 'AG1', price: 500, cost: 0, stock: 0, active: 1 });
    const B = app.repo.saveProduct({ name: 'Rice Toner', sku: 'RT1', price: 900, cost: 0, stock: 0, active: 1 });
    const buy = (sid, date, lines) => {
      const f = new URLSearchParams({ supplier_id: sid, date, paid: '0', discount: '0', shipping: '0' });
      for (const [pid, qty, cost, lot] of lines) for (const [k, v] of [['product_id', pid], ['qty', qty], ['cost', cost], ['lot_no', lot], ['expiry', '2028-01-31']]) f.append(k, v);
      return admin.post('/purchases', f);
    };
    await buy(s1, '2026-10-01', [[A, 10, 200, 'AG-OCT']]);
    await buy(s2, '2026-11-05', [[B, 4, 450, 'RT-NOV']]);
    await buy(s1, '2026-11-20', [[A, 6, 210, 'AG-NOV'], [B, 2, 460, 'RT-NOV2']]);
    let page = await admin.text('/purchases/history');
    assert.match(page, /href="\/purchases\/history" class="on">Purchase history/);
    assert.match(page, /<b>4<\/b> product lines[^]*<b>22<\/b> units[^]*৳5,980<\/b> total cost[^]*<b>3<\/b> purchases/);
    const order = [...page.matchAll(/<td>(AG-OCT|RT-NOV|AG-NOV|RT-NOV2)<\/td>/g)].map((m) => m[1]);
    assert.deepEqual(order, ['AG-NOV', 'RT-NOV2', 'RT-NOV', 'AG-OCT'], 'newest first, all purchases mixed');
    // one product across purchases
    page = await admin.text('/purchases/history?q=aloe');
    assert.match(page, /<b>2<\/b> product lines[^]*<b>16<\/b> units/);
    assert.ok(!page.includes('Rice Toner</a>'));
    assert.match(await admin.text('/purchases/history?q=rt-nov2'), /<b>1<\/b> product lines/, 'search by lot no.');
    assert.match(await admin.text(`/purchases/history?supplier=${s2}`), /<b>1<\/b> product lines/);
    assert.match(await admin.text('/purchases/history?from=2026-11-01&to=2026-11-30'), /<b>3<\/b> product lines/);
    assert.match(await admin.text('/purchases/history?q=zzz'), /No purchased product matches/);
    const csv = await (await admin.get('/purchases/history?q=aloe&format=csv')).text();
    assert.match(csv, /Date,Purchase,Supplier,Product,SKU,Lot \/ batch,Expiry,Qty,Unit cost,Amount/);
    assert.match(csv, /2026-11-20,PO-\d{4},Hist Sup A,Aloe Gel,AG1,AG-NOV,2028-01-31,6,210,1260/);
    assert.equal(csv.trim().split('\n').length, 3);
  });
});

describe('expiry with month only (day 0)', () => {
  let mock; let app; let admin;
  before(async () => { mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123'); });
  after(() => { app.server.close(); mock.server.close(); });
  test('yyyy-mm-00 saves, shows as written and counts as good until the month ends', async () => {
    const sid = app.ctx.purchases.saveSupplier({ name: 'Month Sup' });
    const P = app.repo.saveProduct({ name: 'Month Cream', sku: 'MC1', price: 700, cost: 0, stock: 0, active: 1 });
    const now = new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 7); // this month (shop time)
    const buy = (lot, exp) => {
      const f = new URLSearchParams({ supplier_id: sid, date: '2026-11-20', paid: '0', discount: '0', shipping: '0' });
      for (const [k, v] of [['product_id', P], ['qty', 2], ['cost', 300], ['lot_no', lot], ['expiry', exp]]) f.append(k, v);
      return admin.post('/purchases', f);
    };
    assert.equal((await buy('THIS', `${now}-00`)).status, 303);
    assert.equal((await buy('OLD', '2024-03-00')).status, 303);
    const b = app.repo.batches(P);
    assert.equal(b.find((x) => x.lot_no === 'THIS').expired, false, 'still good this month');
    assert.equal(b.find((x) => x.lot_no === 'OLD').expired, true);
    const agent = await admin.text('/prices');
    assert.match(agent, new RegExp(`<span class="ag-lot ">Lot THIS · Exp ${now}-00</span>`));
    assert.match(agent, /<span class="ag-lot exp">Lot OLD · Exp 2024-03-00 ⚠<\/span>/);
    const lots = await admin.text(`/inventory/lots?product=${P}`);
    assert.match(lots, new RegExp(`${now}-00 · \\d+d left`));
    assert.match(lots, /Expired 2024-03-00/);
    // typed as on the box: saved exactly as written, never counted as expired
    assert.equal((await buy('TYPED', '123456')).status, 303);
    const tb = app.repo.batches(P).find((x) => x.lot_no === 'TYPED');
    assert.equal(tb.expiry, '123456'); assert.equal(tb.expired, false);
  });
});

describe('new added lists, admin batch editing, purchase boxes, log boxes', () => {
  let mock; let app; let admin;
  before(async () => { mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123'); });
  after(() => { app.server.close(); mock.server.close(); });
  test('a new product shows under New added on Products and Agent prices until checked there', async () => {
    const P = app.repo.saveProduct({ name: 'Fresh Arrival Serum', sku: 'FAS1', price: 990, cost: 400, stock: 0, active: 1 });
    let pp = await admin.text('/products?filter=new');
    assert.match(pp, /class="fchip on ">🆕 New added/);
    assert.match(pp, /Fresh Arrival Serum[^]*<span class="pill new">New<\/span>[^]*action="\/products\/\d+\/checked"/);
    let ap = await admin.text('/inventory/agent?filter=new');
    assert.match(ap, /Fresh Arrival Serum[^]*action="\/inventory\/agent\/\d+\/checked"/);
    await admin.post(`/products/${P}/checked`);
    pp = await admin.text('/products?filter=new');
    assert.ok(!/class="pname">(<a[^>]*>)?Fresh Arrival Serum/.test(pp), 'gone from New added on Products');
    assert.match(await admin.text('/inventory/agent?filter=new'), /class="pname">Fresh Arrival Serum/, 'agent list is checked separately');
    await admin.post(`/inventory/agent/${P}/checked`);
    ap = await admin.text('/inventory/agent?filter=new');
    assert.ok(!ap.includes('class="pname">Fresh Arrival Serum'));
    app.repo.saveProduct({ name: 'Another New', sku: 'AN1', price: 100, cost: 50, stock: 0, active: 1 });
    await admin.post('/products/checked-all');
    assert.ok(!/class="pname">(<a[^>]*>)?Another New/.test(await admin.text('/products?filter=new')));
    // staff can't check
    await admin.post('/users', { name: 'StaffN', username: 'staffn', password: 'staff-pass', role: 'staff' });
    const staff = browser(app.base); await staff.login('staffn', 'staff-pass');
    const X = app.repo.saveProduct({ name: 'Staff Cant', sku: 'SC1', price: 100, cost: 50, stock: 0, active: 1 });
    await staff.post(`/products/${X}/checked`);
    assert.equal(app.repo.getProduct(X).checked_at, null);
  });
  test('admin edits a batch lot no. / expiry; purchase line, chosen orders and ledger follow; others can’t', async () => {
    const sid = app.ctx.purchases.saveSupplier({ name: 'Edit Sup' });
    const P = app.repo.saveProduct({ name: 'Batch Fix Cream', sku: 'BFC1', price: 800, cost: 0, stock: 0, active: 1 });
    const f = new URLSearchParams({ supplier_id: sid, date: '2026-11-20', paid: '0', discount: '0', shipping: '0' });
    for (const [k, v] of [['product_id', P], ['qty', 5], ['cost', 300], ['lot_no', 'TYPO1'], ['expiry', '2027-01-31']]) f.append(k, v);
    await admin.post('/purchases', f);
    const lot = app.repo.lotsForProduct(P)[0];
    const drawer = await admin.text(`/products?edit=${P}`);
    assert.match(drawer, new RegExp(`id="batches"[^]*action="/products/${P}/lots/${lot.id}"[^]*value="TYPO1"[^]*<option selected>2027</option>[^]*value="01" selected>Jan \\(1\\)[^]*value="31" selected>31`));
    const r = await admin.post(`/products/${P}/lots/${lot.id}`, { lot_no: 'TP-01', expiry: '2027-06-00' });
    assert.equal(r.status, 303);
    assert.match(admin.flash().text, /Batch saved: Lot TP-01 · Exp 2027-06-00/);
    const l2 = app.repo.lotsForProduct(P)[0];
    assert.equal(l2.lot_no, 'TP-01'); assert.equal(l2.expiry, '2027-06-00'); assert.equal(l2.qty_left, 5);
    assert.match(await admin.text('/purchases/history?q=batch fix'), /TP-01[^]*2027-06-00/);
    assert.match(await admin.text(`/inventory/ledger?product=${P}`), /Batch edited/);
    assert.equal(app.repo.getProduct(P).stock, 5);
    assert.match((await admin.post(`/products/${P}/lots/${lot.id}`, { lot_no: '', expiry: '2027-06-00' })).headers.get('location'), /batches/);
    assert.match(admin.flash().text, /Enter the lot/);
    // non-admin
    await admin.post('/users', { name: 'Mgr', username: 'mgrlot', password: 'manager-pass', role: 'manager' });
    const mgr = browser(app.base); await mgr.login('mgrlot', 'manager-pass');
    await mgr.post(`/products/${P}/lots/${lot.id}`, { lot_no: 'HACK', expiry: '2030-01-01' });
    assert.equal(app.repo.lotsForProduct(P)[0].lot_no, 'TP-01');
    assert.ok(!(await mgr.text(`/products?edit=${P}`)).includes('id="batches"'), 'batch editor is admin only');
  });
  test('purchase qty / cost boxes, scrolling log boxes and the background catalogue refresh are in place', async () => {
    const form = await admin.text('/purchases/new');
    assert.match(form, /name="qty"[^>]*class="in-qty"/);
    assert.match(form, /name="cost"[^>]*class="in-cost"/);
    const css = await (await admin.get('/public/style.css')).text();
    assert.match(css, /\.in-qty \{[^}]*background: #eaf3ff/);
    assert.match(css, /\.in-cost \{[^}]*background: #f6ede2/);
    const agent = await admin.text('/inventory/agent');
    assert.match(agent, /<div class="scroll10"><table class="agents-table">|No agent logins yet/);
    const js = await (await admin.get('/public/app.js')).text();
    assert.match(js, /function freshCatalog\(/);
    assert.match(js, /freshCatalog\('catalog'/); assert.match(js, /freshCatalog\('p-catalog'/);
    assert.match(js, /\.scroll10/);
  });
});

describe('new purchase: taka mark, totals, capital lot, keyboard entry', () => {
  let mock; let app; let admin;
  before(async () => { mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123'); });
  after(() => { app.server.close(); mock.server.close(); });
  test('form pieces are there and lot / batch is saved in capitals', async () => {
    const form = await admin.text('/purchases/new');
    assert.match(form, /<span class="money"><input type="number" name="cost"/);
    assert.match(form, /<dt>Total products<\/dt><dd id="p-lines">0<\/dd><dt>Total quantity<\/dt><dd id="p-units">0<\/dd>/);
    assert.match(form, /name="lot_no" class="in-lot"[^>]*autocapitalize="characters"/);
    const js = await (await admin.get('/public/app.js')).text();
    assert.match(js, /const order = \['lot_no', 'expiry', 'qty', 'cost'\]/);
    const sid = app.ctx.purchases.saveSupplier({ name: 'Caps Sup' });
    const P = app.repo.saveProduct({ name: 'Caps Item', sku: 'CI1', price: 300, cost: 0, stock: 0, active: 1 });
    const f = new URLSearchParams({ supplier_id: sid, date: '2026-11-20', paid: '0', discount: '0', shipping: '0' });
    for (const [k, v] of [['product_id', P], ['qty', 3], ['cost', 100], ['lot_no', 'ab-12c'], ['expiry', '2027-05-00']]) f.append(k, v);
    assert.equal((await admin.post('/purchases', f)).status, 303);
    assert.equal(app.repo.lotsForProduct(P)[0].lot_no, 'AB-12C');
  });
});

describe('tasks for staff, admin notes, inventory totals', () => {
  let mock; let app; let admin; let staff; let staffId;
  before(async () => {
    mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123');
    await admin.post('/settings/sms', { sms_provider: 'custom', sms_method: 'GET', sms_url: `${mock.base}/sms?number={to}&message={message}`, sms_phone_format: '880', sms_success: '202', sms_template: 'Hi {customer_name}' });
    await admin.post('/users', { name: 'Sumi', username: 'sumi', password: 'staff-pass', role: 'staff', phone: '+880 1712-000111' });
    staffId = app.repo.getUserByUsername('sumi').id;
    staff = browser(app.base); await staff.login('sumi', 'staff-pass');
  });
  after(() => { app.server.close(); mock.server.close(); });
  const localPlus = (h) => new Date(Date.now() + (6 + h) * 3600e3).toISOString().slice(0, 16);

  test('staff mobile is saved from the users form', () => {
    assert.equal(app.repo.getUser(staffId).phone, '01712000111');
  });

  test('admin assigns tasks; staff sees them rolling on top and marks done with a note', async () => {
    let r = await admin.post('/tasks', { text: 'Restock the shelf', assigned_to: String(staffId), due_quick: '' });
    assert.equal(r.status, 303);
    assert.match(admin.flash().text, /Task assigned to Sumi/);
    await admin.post('/tasks', { text: 'Call supplier', assigned_to: String(staffId), due_quick: 'pick', due_date: localPlus(5).slice(0, 10), due_time: localPlus(5).slice(11) });
    const page = await staff.text('/orders');
    assert.match(page, /class="task-bar"[^]*📋 2 tasks[^]*data-roll[^]*Call supplier[^]*Restock the shelf/);
    assert.match(page, /href="\/tasks" class="">Tasks <span class="nav-badge">2<\/span>/);
    // staff can't assign
    r = await staff.post('/tasks', { text: 'x', assigned_to: String(staffId) });
    assert.notEqual(app.ctx.myTasks({ id: staffId }).length, 3);
    // done needs a note
    const t = app.ctx.myTasks({ id: staffId }).find((x) => x.text === 'Restock the shelf');
    await staff.post(`/tasks/${t.id}/done`, { note: '' });
    assert.match(staff.flash().text, /Write a short note/);
    await staff.post(`/tasks/${t.id}/done`, { note: 'Done, 20 boxes' });
    assert.equal(app.ctx.myTasks({ id: staffId }).length, 1);
    assert.match(await admin.text('/tasks?show=done'), /Restock the shelf[^]*✓ Sumi[^]*Done, 20 boxes/);
  });

  test('Bangla SMS: 1 hour before the deadline (once) and daily at 12:00 for tasks without one', async () => {
    const n0 = mock.sms.length;
    await admin.post('/tasks', { text: 'Pack the VIP order', assigned_to: String(staffId), due_quick: localPlus(0.5).replace('T', ' ') });
    await new Promise((ok) => setTimeout(ok, 150));
    await app.ctx.runTaskReminders();
    const sent = mock.sms.slice(n0);
    assert.equal(sent.filter((s) => /১ ঘণ্টার মধ্যে/.test(s.message)).length, 1, 'one deadline SMS');
    assert.match(sent.find((s) => /১ ঘণ্টার মধ্যে/.test(s.message)).message, /প্রিয় Sumi, আপনার একটি কাজ ১ ঘণ্টার মধ্যে শেষ করতে হবে: Pack the VIP order।/);
    assert.match(sent[0].to, /8801712000111|01712000111/);
    await app.ctx.runTaskReminders();
    assert.equal(mock.sms.slice(n0).filter((s) => /১ ঘণ্টার মধ্যে/.test(s.message)).length, 1, 'not sent twice');
    // daily reminder only runs at 12:xx shop time
    const hour = new Date(Date.now() + 6 * 3600e3).toISOString().slice(11, 13);
    const n1 = mock.sms.length;
    await app.ctx.runTaskReminders();
    if (hour === '12') assert.ok(mock.sms.length > n1); else assert.equal(mock.sms.slice(n1).filter((s) => /বাকি আছে/.test(s.message)).length, 0);
  });

  test('order task shows on the order and at packing, and blocks packing until done', async () => {
    const P = app.repo.saveProduct({ name: 'Task Item', sku: 'TI1', price: 400, cost: 100, stock: 10, active: 1 });
    const id = await makeOrder(admin, [[P, 1]], { status: 'confirmed' });
    const o = app.repo.getOrder(id);
    assert.match(await admin.text(`/orders/${id}`), /📝 Assign task/);
    await admin.post('/tasks', { text: 'Change the colour to red', assigned_to: String(staffId), due_quick: '', order: o.invoice_no, kind: 'order_edit' });
    assert.match(await admin.text(`/orders/${id}`), /Open task on this order[^]*Edit order<\/b> — Change the colour to red/);
    const look = await (await admin.get(`/packing/lookup?code=${o.invoice_no}`)).json();
    assert.equal(look.order.tasks.length, 1);
    const cookie = Object.entries(admin.jar).map(([k, v]) => `${k}=${v}`).join('; ');
    let r = await fetch(`${app.base}/packing/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify({ scans: ['TI1'] }) });
    assert.equal(r.status, 422);
    assert.match((await r.json()).error, /Finish the task on this order first/);
    r = await fetch(`${app.base}/tasks/${look.order.tasks[0].id}/done`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', cookie }, body: JSON.stringify({ note: 'Changed to red' }) });
    assert.equal(r.status, 200);
    r = await fetch(`${app.base}/packing/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', cookie }, body: JSON.stringify({ scans: ['TI1'] }) });
    assert.equal(r.status, 200);
    assert.match(app.repo.getOrder(id).events.map((e) => e.message).join('\n'), /Task done \(Edit order\): Change the colour to red — Changed to red/);
    // unknown order
    await admin.post('/tasks', { text: 'x', assigned_to: String(staffId), order: 'NOPE999' });
    assert.match(admin.flash().text, /No order found/);
  });

  test('admin notes with done tick; totals use the whole inventory', async () => {
    await admin.post('/notes', { text: 'Order new boxes' });
    let p = await admin.text('/products');
    assert.match(p, /id="notes"[^]*Order new boxes/);
    const nid = Number((await admin.text('/products')).match(/action="\/notes\/(\d+)\/done"/)[1]);
    await admin.post(`/notes/${nid}/done`);
    p = await admin.text('/products');
    assert.match(p, /<summary>Done \(1\)<\/summary>[^]*class="done"[^]*Order new boxes/);
    assert.ok(!(await staff.text('/products')).includes('id="notes"'), 'notes are admin only');
    const all = app.repo.listProducts({});
    const cost = all.reduce((s, x) => s + Math.max(0, x.stock) * (x.cost || 0), 0);
    const price = all.reduce((s, x) => s + Math.max(0, x.stock) * (x.price || 0), 0);
    const fmt = (n) => n.toLocaleString('en-IN');
    const searched = await admin.text('/products?q=task');
    assert.match(searched, new RegExp(`Total inventory cost</span><b>৳${fmt(cost)}</b>`));
    assert.match(searched, new RegExp(`Total inventory price</span><b>৳${fmt(price)}</b>`));
  });
});

describe('cost sorting and the stock & cost checker', () => {
  let mock; let app; let admin;
  before(async () => { mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123'); });
  after(() => { app.server.close(); mock.server.close(); });
  let sid;
  const buy = (pid, qty, cost, date, lot) => {
    const f = new URLSearchParams({ supplier_id: sid, date, paid: '0', discount: '0', shipping: '0' });
    for (const [k, v] of [['product_id', pid], ['qty', qty], ['cost', cost], ['lot_no', lot], ['expiry', '2028-01-31']]) f.append(k, v);
    return admin.post('/purchases', f);
  };
  test('products sort by cost both ways (only for people who see costs)', async () => {
    app.repo.saveProduct({ name: 'Cheap One', sku: 'C1', price: 100, cost: 20, stock: 0, active: 1 });
    app.repo.saveProduct({ name: 'Dear One', sku: 'D1', price: 900, cost: 700, stock: 0, active: 1 });
    const pos = (h, a, b) => h.indexOf(a) < h.indexOf(b);
    let h = await admin.text('/products?sort=cost_asc');
    assert.ok(pos(h, 'Cheap One', 'Dear One'));
    h = await admin.text('/products?sort=cost_desc');
    assert.ok(pos(h, 'Dear One', 'Cheap One'));
    assert.match(h, /class="r sortable desc"><a href="\/products\?sort=cost_asc"[^>]*>Cost/);
    assert.match(h, /<option value="cost_asc"/);
  });
  test('finds qty/cost swapped in a purchase and warns right after saving', async () => {
    sid = app.ctx.purchases.saveSupplier({ name: 'Check Sup' });
    const P = app.repo.saveProduct({ name: 'Vitamin C Serum', sku: 'VCS', price: 1200, cost: 0, stock: 0, active: 1 });
    await buy(P, 12, 450, '2026-10-01', 'V1');
    await buy(P, 10, 460, '2026-11-01', 'V2');
    const r = await buy(P, 450, 12, '2026-11-25', 'V3'); // typed the wrong way round
    assert.equal(r.status, 303);
    const fl = admin.flash();
    assert.equal(fl.type, 'warn');
    assert.match(fl.text, /Please check: Vitamin C Serum: PO-\d{4} \(2026-11-25\) has qty 450 at ৳12 each[^]*probably qty 12 at ৳450/);
    const page = await admin.text('/inventory/checker');
    assert.match(page, /class="finding lv-high"[^]*Qty and cost look swapped in a purchase[^]*Vitamin C Serum/);
    // looks fine hides it until the numbers change
    const key = page.match(/name="key" value="(swap_line\|[^"]+)"/)[1].replace(/&#124;|&amp;/g, (m) => (m === '&amp;' ? '&' : '|'));
    await admin.post('/inventory/checker/ignore', { key });
    assert.ok(!(await admin.text('/inventory/checker')).includes('Qty and cost look swapped in a purchase'));
  });
  test('finds cost and stock exchanged, stock changed without a record, cost above price; banner on products', async () => {
    const P = app.repo.saveProduct({ name: 'Toner Pad', sku: 'TP', price: 900, cost: 0, stock: 0, active: 1 });
    await buy(P, 8, 380, '2026-10-05', 'T1');
    await buy(P, 6, 400, '2026-11-05', 'T2');
    app.ctx.db.prepare('UPDATE products SET cost = 14, stock = 390 WHERE id = ?').run(P); // exchanged + changed outside history
    const Q = app.repo.saveProduct({ name: 'Upside Down', sku: 'UD', price: 300, cost: 500, stock: 0, active: 1 });
    const page = await admin.text('/inventory/checker');
    assert.match(page, /Cost price and stock look exchanged[^]*Toner Pad[^]*Cost price is ৳14 and stock is 390/);
    assert.match(page, /Stock doesn’t match the stock history|Stock doesn&#39;t match the stock history/);
    assert.match(page, /Cost price is higher than the selling price[^]*Upside Down/);
    assert.match(await admin.text('/products'), /class="checker-banner hi" href="\/inventory\/checker">🤖 <b>Checker found \d+ things to look at<\/b> · \d+ important/);
    // staff without cost access can't open it
    await admin.post('/users', { name: 'StaffC', username: 'staffc', password: 'staff-pass', role: 'staff' });
    const staff = browser(app.base); await staff.login('staffc', 'staff-pass');
    const r = await staff.get('/inventory/checker');
    assert.notEqual(r.status, 200);
    assert.equal(Q > 0, true);
  });
});
