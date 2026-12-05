import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startMock, startApp, browser, makeOrder } from './helpers.js';

let mock; let app; let admin; let A; let B;
before(async () => {
  mock = await startMock();
  app = await startApp(mock);
  admin = browser(app.base);
  await admin.login('admin', 'secret123');
  A = app.repo.saveProduct({ name: 'Alpha Box', sku: 'AB1', price: 500, cost: 300, stock: 20, active: 1 });
  B = app.repo.saveProduct({ name: 'Beta Pack', sku: 'BP1', price: 200, cost: 100, stock: 20, active: 1 });
});
after(() => { app.server.close(); mock.server.close(); });

const stock = (id) => app.repo.getProduct(id).stock;

describe('returns', () => {
  test('cancelled parcel → pending return → receive all → returned, stock back, ledger complete', async () => {
    const id = await makeOrder(admin, [[A, 2], [B, 1]], { send: true });
    assert.equal(stock(A), 18);
    const o = app.repo.getOrder(id);
    await app.hook({ notification_type: 'delivery_status', consignment_id: o.consignment_id, status: 'cancelled', tracking_message: 'Customer refused' });
    let x = app.repo.getOrder(id);
    assert.equal(x.status, 'pending_return');
    assert.equal(stock(A), 18, 'stock not back until physically received');
    assert.match(await admin.text('/orders?status=pending_return'), new RegExp(x.invoice_no));
    assert.match(await admin.text(`/orders/${id}`), /Parcel is coming back/);
    assert.match(await admin.text('/'), /coming back from the courier/);

    const items = x.items;
    const form = { [`qty_${items[0].id}`]: '2', [`qty_${items[1].id}`]: '1' };
    assert.equal((await admin.post(`/orders/${id}/return`, form)).status, 303);
    x = app.repo.getOrder(id);
    assert.equal(x.status, 'returned');
    assert.equal(x.stock_held, 0);
    assert.equal(stock(A), 20);
    assert.equal(stock(B), 20);
    // a late courier update can't move it back
    await app.hook({ consignment_id: o.consignment_id, status: 'cancelled' });
    assert.equal(app.repo.getOrder(id).status, 'returned');
    // ledger shows the round trip
    const moves = app.repo.stockMoves({ productId: A }).rows.map((m) => [m.reason, m.delta, m.balance]);
    assert.deepEqual(moves.slice(0, 2), [['Return received', 2, 20], ['Order created', -2, 18]]); // stock is taken when the order is created
    // manual status change afterwards does not double count
    await admin.post(`/orders/${id}/status`, { status: 'cancelled' });
    assert.equal(stock(A), 20);
  });

  test('partial delivery → pending return → receive part → partial, paid partial recorded', async () => {
    const id = await makeOrder(admin, [[A, 3]], { send: true });
    const o = app.repo.getOrder(id);
    await app.hook({ notification_type: 'delivery_status', consignment_id: o.consignment_id, status: 'partial_delivered', cod_amount: 560, delivery_charge: 60 });
    let x = app.repo.getOrder(id);
    assert.equal(x.status, 'pending_return');
    assert.equal(x.cod_collected, 560);
    assert.match(await admin.text('/orders?status=all'), /Paid partial ৳560/);
    // can't receive more than was sent
    await admin.post(`/orders/${id}/return`, { [`qty_${x.items[0].id}`]: '5' });
    assert.equal(admin.flash().type, 'error');
    await admin.post(`/orders/${id}/return`, { [`qty_${x.items[0].id}`]: '2' });
    x = app.repo.getOrder(id);
    assert.equal(x.status, 'partial_delivered');
    assert.equal(x.items[0].returned_qty, 2);
    assert.equal(stock(A), 19, '1 sold, 2 back');
    // profit counts only the unit that stayed sold
    const r = app.repo.report({});
    assert.ok(r.productRevenue >= 500);
    // cancelling a partial order later releases only what is still out (1)
    await admin.post(`/orders/${id}/status`, { status: 'cancelled' });
    assert.equal(stock(A), 20);
  });

  test('delivered webhook records the full COD collected', async () => {
    const id = await makeOrder(admin, [[B, 1]], { send: true });
    const o = app.repo.getOrder(id);
    await app.hook({ consignment_id: o.consignment_id, status: 'delivered' });
    const x = app.repo.getOrder(id);
    assert.equal(x.status, 'delivered');
    assert.equal(x.cod_collected, x.total - x.paid);
  });

  test('stock ledger records manual adjustments, corrections, opening stock', async () => {
    const id = app.repo.saveProduct({ name: 'Gamma', sku: 'GM1', price: 100, cost: 50, stock: 5, active: 1 }, { name: 'Admin' });
    app.repo.adjustStock(id, -2, { reason: 'Damaged / lost', note: 'Broken in transit' }); // internal only now — no screen adjusts stock
    app.repo.saveProduct({ id, name: 'Gamma', sku: 'GM1', price: 100, cost: 50, stock: 10, active: 1 }, { name: 'Admin' });
    const moves = app.repo.stockMoves({ productId: id }).rows.map((m) => [m.reason, m.delta, m.balance, m.note]);
    assert.deepEqual(moves, [['Stock count corrected', 7, 10, null], ['Damaged / lost', -2, 3, 'Broken in transit'], ['Opening stock', 5, 5, null]]);
  });
});

describe('pick list, needed stock, parcel barcode', () => {
  test('pick list: selected orders → picking list like EcomDrive (image, SKU, qty, name, orders, picked)', async () => {
    const C = app.repo.saveProduct({ name: 'Cherry Jar', sku: 'CJ1', price: 300, cost: 150, stock: 1, active: 1, image_url: 'https://cdn.example.com/cj.jpg' });
    const o1 = await makeOrder(admin, [[C, 2], [B, 1]]);
    const o2 = await makeOrder(admin, [[C, 1]]);
    const html = await admin.text(`/orders/picklist?ids=${o1},${o2}`);
    assert.match(html, /<title>Picking List<\/title>/);
    assert.match(html, /Total Orders: 2<br>Total Products: 2<br>Date: \d{1,2}\/\d{1,2}\/\d{4}, \d{1,2}:\d{2} (am|pm)/);
    assert.match(html, /<th class="pk-img">Image<\/th><th>SKU<\/th><th class="pk-qty">Qty<\/th><th>Name<\/th><th class="pk-orders">Order Numbers<\/th><th class="pk-picked">Picked<\/th>/);
    const row = html.match(/<tr><td class="pk-img"><img src="https:\/\/cdn.example.com\/cj.jpg"[^]*?<\/tr>/)?.[0];
    assert.ok(row, 'Cherry Jar row with image');
    assert.match(row, /<td>CJ1<\/td><td class="pk-qty">3<\/td><td>Cherry Jar<\/td>/);
    assert.ok(row.includes(`${app.repo.getOrder(o1).invoice_no} (2)`) && row.includes(app.repo.getOrder(o2).invoice_no));
    assert.ok(html.indexOf('Cherry Jar') < html.indexOf('Beta Pack'), 'most quantity first (3 before 1), stock not checked (only 1 in stock)');
    assert.match(html, /Picked By:/); assert.match(html, /Signature:/);
    assert.match(html, /data-autoprint="1"/);
    // orders page has the Pick list button for selected orders; bulk action still works
    assert.match(await admin.text('/orders'), /data-picklist/);
    const f = new URLSearchParams({ action: 'print_picklist' }); f.append('order_id', o2);
    const r = await admin.post('/orders/bulk', f);
    assert.equal(r.headers.get('location'), `/orders/picklist?ids=${o2}`);
    const sel = await admin.text(r.headers.get('location'));
    assert.match(sel, /Total Orders: 1/);
    assert.ok(!sel.includes('Beta Pack'), 'only selected order items');
    // products needed
    const need = await admin.text('/orders/needed');
    assert.match(need, /Products needed/);
    const crow = need.match(/<tr class="row-short">.*?Cherry Jar.*?<\/tr>/s)?.[0];
    assert.match(crow, /<td class="r big-num error-text">2<\/td>/, 'short by 2');
    assert.match(crow, /৳300/, 'estimated cost 2 × 150');
    await admin.post(`/orders/${o1}/status`, { status: 'cancelled' });
    await admin.post(`/orders/${o2}/status`, { status: 'cancelled' });
  });

  test('invoice shows a large parcel-ID barcode with the ID under it and a half-size invoice barcode', async () => {
    const id = await makeOrder(admin, [[B, 1]], { send: true });
    const o = app.repo.getOrder(id);
    const inv = await admin.text(`/orders/print?ids=${id}`);
    const parcel = inv.match(new RegExp(`<svg class="barcode bc-parcel"[^>]*height="(\\d+)"[^>]*aria-label="Barcode ${o.consignment_id}"`));
    const invoice = inv.match(new RegExp(`<svg class="barcode bc-inv"[^>]*width="(\\d+)" height="(\\d+)"[^>]*aria-label="Barcode ${o.invoice_no}"`));
    assert.ok(parcel && invoice, 'both barcodes present');
    assert.equal(Number(invoice[2]) * 2, Number(parcel[1]), 'invoice barcode is half the parcel barcode height');
    assert.match(inv, new RegExp(`Parcel ID: <b>${o.consignment_id}</b>`));
    // A5 portrait, 2 side by side on A4 landscape by default; 1 A5 portrait option
    assert.match(inv, /@page \{ size: 297mm 210mm; margin: 0; \}<\/style>/);
    assert.match(inv, /class="print print-invoices lay-a4"/);
    assert.match(inv, /<div class="pair"><div class="sheet">/);
    assert.match(inv, /data-inv-lay="a5">1 A5 portrait/);
    assert.match(await admin.text(`/orders/print?ids=${id}&layout=a5`), /@page \{ size: 148mm 210mm; margin: 0; \}<\/style>/);
    assert.ok(inv.indexOf('<h1>Garnish Hunt</h1>') < inv.indexOf('Parcel ID:'), 'parcel ID under the shop name');
    const label = await admin.text(`/orders/print?ids=${id}&type=label`);
    assert.match(label, new RegExp(`aria-label="Barcode ${o.consignment_id}"`));
    // packing station finds the order by scanning the parcel barcode
    const look = await admin.get(`/packing/lookup?code=${o.consignment_id}`);
    assert.equal(look.status, 200);
  });
});

describe('inventory', () => {
  test('dashboard, add product, CSV import, low stock → purchase prefill', async () => {
    assert.match(await admin.text('/inventory'), /Stock value \(cost\)/);
    let r = await admin.post('/inventory/add', { name: 'Delta Tea', sku: 'DT1', price: 400, cost: 250, stock: 3, reorder_level: 5, active: '1' });
    assert.equal(r.status, 303);
    const dt = app.repo.getProductBySku('DT1');
    assert.equal(dt.reorder_level, 5);
    assert.equal(dt.stock, 0, 'add product never sets stock — purchases do');
    app.repo.adjustStock(dt.id, 3, { reason: 'Opening stock' }); // fixture
    assert.equal((await admin.post('/inventory/add', { name: 'Dupe', sku: 'dt1', price: 1 })).status, 400);
    const html = await admin.text('/inventory/import'.replace('import', 'add'));
    assert.match(html, /Import many/);
    r = await admin.post('/inventory/import', { csv: 'name,sku,price,cost,stock,category\n"Echo, Large",EC1,900,500,10,Bottles\nDelta Tea,DT1,450,,99,\n,BAD,1,1,1,' });
    const out = await r.text();
    assert.match(out, /Imported: 1 added, 1 updated/);
    assert.match(out, /Line 3: Product name is required/);
    assert.equal(app.repo.getProductBySku('EC1').name, 'Echo, Large');
    assert.equal(app.repo.getProductBySku('DT1').price, 450);
    assert.equal(app.repo.getProductBySku('DT1').stock, 3, 'import never changes stock');
    assert.equal(app.repo.getProductBySku('EC1').stock, 0, 'new products from import start at 0');
    await admin.post('/inventory/import', { csv: 'Delta Tea,DT1,450,250,4', update_stock: '1' });
    assert.equal(app.repo.getProductBySku('DT1').stock, 3);
    const low = await admin.text('/inventory/low-stock');
    assert.match(low, /Delta Tea/);
    assert.match(await admin.text(`/purchases/new?pick=${dt.id}:7`), new RegExp(`&quot;product_id&quot;:${dt.id},&quot;qty&quot;:7`));
    const led = await admin.text(`/inventory/ledger?product=${dt.id}`);
    assert.match(led, /Opening stock/);
    assert.match(await (await admin.get('/inventory/ledger.csv')).text(), /time,product,sku,reason/);
  });
});

describe('purchases', () => {
  test('purchase adds stock, FIFO cost, tracks supplier due, payments, credit, ledger, delete', async () => {
    const before = app.repo.getProduct(A);  // stock 20, cost 300
    let r = await admin.post('/purchases', new URLSearchParams([['new_supplier', 'Dhaka Wholesale'], ['new_supplier_phone', '01811111111'], ['date', '2026-11-20'],
      ['product_id', String(A)], ['qty', '10'], ['cost', '330'], ['lot_no', 'DW-1'], ['expiry', '2030-12-31'], ['product_id', String(B)], ['qty', '5'], ['cost', '100'], ['lot_no', 'DW-2'], ['expiry', '2030-12-31'], ['shipping', '200'], ['discount', '0'], ['paid', '1000'], ['method', 'bKash']]));
    assert.equal(r.status, 303);
    const pid = Number(r.headers.get('location').split('/').pop());
    const a = app.repo.getProduct(A);
    assert.equal(a.stock, before.stock + 10);
    // the new lot's landed cost is 330 × 4000/3800 = 347; cost price = average of 20 @300 and 10 @347
    assert.equal(a.cost, Math.round((20 * 300 + 10 * 347) / 30));
    assert.equal(app.repo.lotsForProduct(A).at(-1).cost, 347);
    const P = app.ctx.purchases;
    const p = P.purchase(pid);
    assert.equal(p.total, 4000);
    assert.equal(p.paid, 1000);
    const sup = P.supplier(p.supplier_id);
    assert.equal(sup.balance, 3000, 'due');
    assert.match(await admin.text('/purchases'), /You owe suppliers/);
    // pay more than due -> credit
    await admin.post(`/purchases/suppliers/${sup.id}/pay`, { amount: '3200', method: 'Cash' });
    assert.equal(P.supplier(sup.id).balance, -200);
    const led = await admin.text(`/purchases/suppliers/${sup.id}`);
    assert.match(led, /৳200 credit/);
    assert.match(led, /Payment \(bKash\)/);
    // stock ledger links to the purchase
    assert.ok(app.repo.stockMoves({ productId: A }).rows.some((m) => m.reason === 'Purchase received' && m.ref_type === 'purchase' && m.ref_id === pid));
    // validation
    assert.equal((await admin.post('/purchases', new URLSearchParams([['supplier_id', String(sup.id)], ['product_id', ''], ['qty', ''], ['cost', '']]))).status, 400);
    // delete reverses stock
    await admin.post(`/purchases/${pid}/delete`);
    assert.equal(app.repo.getProduct(A).stock, before.stock);
    assert.ok(Math.abs(app.repo.getProduct(A).cost - 300) <= 1, 'deleting the purchase takes it back out of the average');
    assert.equal(P.purchase(pid), null);
  });

  test('expenses feed into profit & loss', async () => {
    const today = new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10);
    await admin.post('/purchases/expenses', { date: today, category: 'Ads & marketing', amount: '1500', method: 'Card', note: 'Facebook boost' });
    await admin.post('/purchases/expenses', { date: today, category: 'Packaging', amount: '500' });
    assert.equal((await admin.post('/purchases/expenses', { date: today, category: 'X', amount: '0' })).status, 303);
    assert.equal(admin.flash().type, 'error');
    const pl = app.ctx.reports.pl(today, today);
    assert.equal(pl.exp, 2000);
    assert.equal(pl.net, pl.gross - 2000);
    const html = await admin.text('/reports/pl?preset=0');
    assert.match(html, /Expense: Ads &amp; marketing/);
    assert.match(html, /Net profit/);
  });
});

describe('reports', () => {
  test('every report renders with data; product report lists sold products; areas detect districts', async () => {
    // one delivered order, one partly returned
    const d1 = await makeOrder(admin, [[A, 1]], { send: true });
    await app.hook({ consignment_id: app.repo.getOrder(d1).consignment_id, status: 'delivered' });
    const d2 = await makeOrder(admin, [[A, 3]], { send: true });
    await app.hook({ consignment_id: app.repo.getOrder(d2).consignment_id, status: 'partial_delivered', cod_amount: 500 });
    await admin.post(`/orders/${d2}/return`, { [`qty_${app.repo.getOrder(d2).items[0].id}`]: '2' });
    for (const p of ['/reports', '/reports/pl', '/reports/orders?preset=29', '/reports/courier?preset=month', '/reports/products?preset=364', '/reports/products?basis=delivered', '/reports/customers', '/reports/business', '/reports/areas?preset=lastmonth']) {
      assert.equal((await admin.get(p)).status, 200, p);
    }
    const prod = await admin.text('/reports/products?preset=364');
    assert.match(prod, /Alpha Box/);
    const rows = app.ctx.reports.soldProducts('2000-01-01', '2100-01-01', 'all');
    const alpha = rows.find((r) => r.name === 'Alpha Box');
    assert.equal(alpha.sold, 2, '1 delivered + 1 kept from the partial');
    assert.equal(alpha.returned, 2, 'returned units counted');
    assert.equal(alpha.revenue, 1000);
    assert.match(await (await admin.get('/reports/products.csv?preset=364')).text(), /product,sku,sold,returned/);
    assert.match(await admin.text('/reports/areas?preset=364'), /Mirpur|Dhaka/);
  });
});

describe('HRM', () => {
  test('clicks and page actions build work sessions; staff can not open HRM', async () => {
    const H = app.ctx.hrm;
    const me = app.repo.getUserByUsername('admin');
    const now = H.nowMin();
    // simulate: worked 10 minutes, 30 min break, worked 5 minutes — all inside today, whatever time the test runs
    let dayStart = now; while (H.localDay(dayStart - 1) === H.today()) dayStart--;
    const t = now - 50 >= dayStart ? now : dayStart + 120; // just after midnight: put it later today
    for (let m = t - 50; m < t - 40; m++) H.upsert.run(me.id, m, 3, 0);
    for (let m = t - 10; m < t - 5; m++) H.upsert.run(me.id, m, 1, 1);
    const r = await admin.postJson('/hrm/ping', { clicks: 4 });
    assert.equal(r.status, 200);
    const d = H.day(me.id, H.today());
    assert.ok(d.sessions.length >= 2, 'break splits sessions');
    assert.ok(d.active >= 16);
    const html = await admin.text('/hrm');
    assert.match(html, /Working now/);
    assert.match(html, /class="timeline"/);
    assert.match(await admin.text('/hrm/timesheet'), /Admin/);
    assert.match(await (await admin.get('/hrm/timesheet.csv')).text(), /date,staff,start,end,worked_minutes/);
    await admin.post('/hrm/settings', { idle: '45' });
    assert.equal(H.day(me.id, H.today()).sessions.length <= d.sessions.length - 1 || H.day(me.id, H.today()).sessions.length === 1, true);
    // permissions
    await admin.post('/users', { name: 'Mina', username: 'mina', password: 'managerpw1', role: 'manager' });
    await admin.post('/users', { name: 'Sami', username: 'sami', password: 'staffpw123', role: 'staff' });
    const mgr = browser(app.base); await mgr.login('mina', 'managerpw1');
    const stf = browser(app.base); await stf.login('sami', 'staffpw123');
    assert.equal((await mgr.get('/purchases')).status, 200);
    assert.equal((await mgr.get('/hrm')).status, 403);
    assert.equal((await stf.get('/purchases')).status, 403);
    assert.equal((await stf.get('/inventory')).status, 403);
    assert.equal((await stf.post('/hrm/ping', {})).status, 200, 'everyone reports activity');
    const sami = app.repo.getUserByUsername('sami');
    assert.ok(H.day(sami.id, H.today()), 'staff activity recorded');
  });
});

describe('owner alerts', () => {
  test('discount alert, scheduled daily/weekly/monthly reports, no duplicates', async () => {
    await admin.post('/settings/sms', { sms_provider: 'custom', sms_method: 'GET', sms_url: `${mock.base}/sms?number={to}&message={message}`, sms_phone_format: '880', sms_success: '202', sms_template: 'Hi {customer_name}' });
    let r = await admin.post('/settings/alerts', { owner_numbers: 'bad-number' });
    assert.equal(r.status, 400);
    await admin.post('/settings/alerts', { owner_numbers: '01711111111, +8801922222222\n01711111111', notify_discount: '1', notify_discount_pct: '10',
      notify_daily: '1', notify_weekly: '1', notify_monthly: '1', notify_time: '22:00', notify_week_start: '6' });
    const N = app.ctx.notify;
    assert.deepEqual(N.cfg().owners, ['01711111111', '01922222222']);

    // 5% discount: no alert; 20%: alert to both owners
    let n = mock.sms.length;
    await makeOrder(admin, [[A, 2]], { extra: { discount: '50' } });
    await Promise.all([...N.discountPending]);
    assert.equal(mock.sms.length, n);
    const id = await makeOrder(admin, [[A, 2]], { extra: { discount: '200' } });
    await Promise.all([...N.discountPending]);
    assert.equal(mock.sms.length, n + 2);
    const inv = app.repo.getOrder(id).invoice_no;
    assert.match(mock.sms.at(-1).message, new RegExp(`higher discount\\n${inv}\\n017\\d{8}\\nTk1,000 to Tk800\\nby Admin`));
    assert.deepEqual(mock.sms.slice(-2).map((m) => m.to).sort(), ['8801711111111', '8801922222222']);
    // editing without changing the discount does not alert again
    const o = app.repo.getOrder(id);
    await admin.post(`/orders/${id}/edit`, new URLSearchParams([['customer_name', o.customer_name], ['customer_phone', o.customer_phone], ['customer_address', o.customer_address], ['discount', '200'], ['delivery_charge', String(o.delivery_charge)], ['product_id', String(A)], ['qty', '2']]));
    await Promise.all([...N.discountPending]);
    assert.equal(mock.sms.length, n + 2);

    // scheduler: Friday 30 Jan 2026 22:05 Dhaka = last day of a Sat-start week AND last day of the month
    n = mock.sms.length;
    const t = Date.parse('2026-01-30T16:05:00Z') + 86400e3; // 31 Jan 2026 22:05 local is a Saturday → not week end
    let sent = await N.runSchedule(Date.parse('2026-01-30T16:05:00Z')); // 30 Jan 22:05 local (Friday)
    assert.deepEqual(sent.map((s) => s.kind), ['daily', 'weekly']);
    assert.equal(mock.sms.length, n + 4);
    assert.match(mock.sms.at(-3).message, /^Garnish Hunt Daily 30 Jan: Orders \d+ Tk/);
    assert.match(mock.sms.at(-1).message, /^Garnish Hunt Weekly 24 Jan-30 Jan:/);
    assert.equal((await N.runSchedule(Date.parse('2026-01-30T16:30:00Z'))).length, 0, 'not twice');
    assert.equal((await N.runSchedule(Date.parse('2026-01-31T10:00:00Z'))).length, 0, 'before 22:00');
    sent = await N.runSchedule(t);
    assert.deepEqual(sent.map((s) => s.kind), ['daily', 'monthly']);
    assert.match(mock.sms.at(-1).message, /^Garnish Hunt Jan 1-31:/);
    // send now + page
    const page2 = await admin.text('/settings/alerts');
    assert.match(page2, /Preview &amp; send now/);
    r = await admin.post('/settings/alerts/send', { kind: 'daily' });
    assert.match(await r.text(), /Sent to 2 owner numbers/);
  });
});

describe('product photo & daily owner report default', () => {
  test('add product with an uploaded photo; photo is served and shown', async () => {
    // 1×1 PNG
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    let r = await admin.post('/inventory/add', { name: 'Photo Product', sku: 'PH1', price: 100, cost: 50, stock: 1, active: '1', image_data: png });
    assert.equal(r.status, 303);
    const p = app.repo.getProductBySku('PH1');
    assert.match(p.image_url, /^\/uploads\/p-[a-z0-9]+-[0-9a-f]{8}\.png$/);
    const img = await fetch(app.base + p.image_url);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.match(await admin.text('/products'), new RegExp(`<img src="${p.image_url}"`));
    // edit form on the products page also accepts a photo
    r = await admin.post('/products', { id: p.id, name: 'Photo Product', sku: 'PH1', price: 100, cost: 50, stock: 1, active: '1', image_url: p.image_url, image_data: png });
    assert.equal(r.status, 303);
    assert.notEqual(app.repo.getProduct(p.id).image_url, p.image_url, 'new photo replaces old');
    // keeping the existing uploaded photo when saving without a new one
    const keep = app.repo.getProduct(p.id).image_url;
    await admin.post('/products', { id: p.id, name: 'Photo Product 2', sku: 'PH1', price: 100, cost: 50, stock: 1, active: '1', image_url: keep });
    assert.equal(app.repo.getProduct(p.id).image_url, keep);
    // rejects non-images and path tricks
    assert.equal((await admin.post('/inventory/add', { name: 'Bad', sku: 'BAD9', price: 1, image_data: 'data:text/html;base64,PGgxPg==' })).status, 400);
    assert.equal((await admin.post('/inventory/add', { name: 'Bad2', sku: 'BAD8', price: 1, image_data: 'data:image/png;base64,PGgxPg==' })).status, 400);
    assert.equal((await fetch(`${app.base}/uploads/..%2F..%2Fetc%2Fpasswd`)).status, 404);
    assert.match(await admin.text('/inventory/add'), /data-photo/);
  });

  test('daily owner report is automatic unless switched off', async () => {
    const m2 = await startMock();
    const a2 = await startApp(m2);
    try {
      const adm = browser(a2.base);
      await adm.login('admin', 'secret123');
      await adm.post('/settings/sms', { sms_provider: 'custom', sms_method: 'GET', sms_url: `${m2.base}/sms?number={to}&message={message}`, sms_phone_format: '880', sms_success: '202', sms_template: 'Hi' });
      a2.repo.setSettings({ owner_numbers: '01711111111' }); // owner numbers only, no switches touched
      assert.equal(a2.ctx.notify.cfg().daily, true);
      const sent = await a2.ctx.notify.runSchedule(Date.parse('2026-02-10T16:30:00Z')); // 22:30 Dhaka
      assert.deepEqual(sent.map((x) => x.kind), ['daily']);
      assert.match(m2.sms.at(-1).message, /Daily 10 Feb/);
      assert.match(await adm.text('/settings/alerts'), /name="notify_daily" value="1" checked/);
      await adm.post('/settings/alerts', { owner_numbers: '01711111111', notify_time: '22:00', notify_week_start: '6' }); // unticked = off
      assert.equal(a2.ctx.notify.cfg().daily, false);
    } finally { a2.server.close(); m2.server.close(); }
  });
});
