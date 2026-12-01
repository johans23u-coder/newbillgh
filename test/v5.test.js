import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, createRepo, BEFORE_LEDGER, OPENING_BEFORE } from '../src/db.js';
import { startMock, startApp, browser, makeOrder } from './helpers.js';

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

    const html = await admin.text('/orders');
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
    assert.ok(!(await admin.text('/orders')).includes('⚠ Duplicate'));
    assert.ok(!(await admin.text(`/orders/${a}`)).includes('Possible duplicate order'));
  });
});

describe('FIFO cost price', () => {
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
    f.append('product_id', product); f.append('qty', qty); f.append('cost', cost); f.append('lot_no', ''); f.append('expiry', '');
    return admin.post('/purchases', f);
  };

  test('cost follows the oldest stock; new purchase cost takes over when older stock is sold; orders are costed FIFO', async () => {
    const sid = app.ctx.purchases.saveSupplier({ name: 'FIFO Supplier' });
    const P = app.repo.saveProduct({ name: 'FIFO Jar', sku: 'FJ', price: 500, cost: 100, stock: 2, active: 1 }); // 2 older units @100
    // empty-shelf rule: a brand-new product with no stock takes the purchase cost straight away
    const Q = app.repo.saveProduct({ name: 'Fresh Jar', sku: 'FRJ', price: 500, cost: 0, stock: 0, active: 1 });
    await buy(sid, Q, 5, 180, '2026-11-02');
    assert.equal(app.repo.getProduct(Q).cost, 180);

    await buy(sid, P, 3, 150, '2026-11-01');
    await buy(sid, P, 4, 200, '2026-11-03');
    assert.equal(app.repo.getProduct(P).cost, 100, 'older stock still to sell first');

    // order 1: 3 units = 2 @100 + 1 @150 → line cost 117; next to sell is the 150 lot
    const o1 = await makeOrder(admin, [[P, 3]], { status: 'confirmed' });
    assert.equal(app.repo.getOrder(o1).items[0].cost, Math.round((2 * 100 + 150) / 3));
    assert.equal(app.repo.getProduct(P).cost, 150);
    // order 2: 3 units = 2 @150 + 1 @200 → 167; cost moves to 200
    const o2 = await makeOrder(admin, [[P, 3]], { status: 'confirmed' });
    assert.equal(app.repo.getOrder(o2).items[0].cost, Math.round((2 * 150 + 200) / 3));
    assert.equal(app.repo.getProduct(P).cost, 200);
    // cancel order 2 → its 150-lot units come back, so the cost goes back to 150
    await admin.post(`/orders/${o2}/status`, { status: 'cancelled' });
    assert.equal(app.repo.getProduct(P).cost, 150);
    // sell everything, then a new purchase sets the cost
    await makeOrder(admin, [[P, app.repo.getProduct(P).stock]], { status: 'confirmed' });
    assert.equal(app.repo.getProduct(P).stock, 0);
    await buy(sid, P, 10, 240, '2026-11-10');
    assert.equal(app.repo.getProduct(P).cost, 240);
    // profit report uses the FIFO line cost
    assert.match(await admin.text('/purchases/new'), /first in, first out/);
  });
});
