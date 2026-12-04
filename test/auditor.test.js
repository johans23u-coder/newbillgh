import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startMock, startApp, browser, makeOrder } from './helpers.js';

describe('inventory auditor agent', () => {
  let mock; let app; let admin; let sid; let db;
  before(async () => {
    mock = await startMock(); app = await startApp(mock); db = app.ctx.db;
    admin = browser(app.base); await admin.login('admin', 'secret123');
    sid = app.ctx.purchases.saveSupplier({ name: 'Audit Sup' });
  });
  after(() => { app.server.close(); mock.server.close(); });
  let lotSeq = 0;
  const buy = (lines, date, extra = {}) => {
    const f = new URLSearchParams({ supplier_id: sid, date, paid: '0', discount: '0', shipping: '0', ...extra });
    for (const [pid, qty, cost] of lines) {
      for (const [k, v] of [['product_id', pid], ['qty', qty], ['cost', cost], ['lot_no', `L${++lotSeq}`], ['expiry', '2028-01-31']]) f.append(k, v);
    }
    return admin.post('/purchases', f);
  };
  const prod = (name, sku, price, cost = 0) => app.repo.saveProduct({ name, sku, price, cost, stock: 0, active: 1 });
  const alerts = () => db.prepare('SELECT * FROM inv_alerts ORDER BY id').all();
  const lastAlert = () => db.prepare('SELECT * FROM inv_alerts ORDER BY id DESC LIMIT 1').get();

  test('costs exchanged between two products in one purchase → critical alert; approving the fix corrects lots, keeps the purchase record', async () => {
    const A = prod('Aloe Gel', 'AG', 250); const B = prod('Bakuchiol Oil', 'BO', 1500);
    await buy([[A, 10, 120], [B, 5, 800]], '2026-10-01');
    await buy([[A, 12, 125], [B, 6, 810]], '2026-11-01');
    const n0 = alerts().length;
    const r = await buy([[A, 10, 800], [B, 6, 120]], '2026-11-20');
    assert.equal(r.status, 303);
    const fl = admin.flash();
    assert.equal(fl.type, 'warn');
    assert.match(fl.text, /🛡 Auditor raised 1 alert \(critical\): Possible number exchange between 2 products/);
    const list = alerts().slice(n0);
    assert.equal(list.length, 1, JSON.stringify(list.map((a) => a.reason)));
    const a = list[0];
    assert.equal(a.category, 'exchange');
    assert.ok(a.risk >= 80);
    assert.equal(a.user_name, 'Admin');
    const page = await admin.text('/inventory/auditor');
    assert.match(page, /Possible Number Exchange/);
    assert.match(page, /৳800 entered for Aloe Gel looks like Bakuchiol Oil&#39;s cost|৳800 entered for Aloe Gel looks like Bakuchiol Oil's cost/);
    assert.match(page, /Suggested correction: <b>Aloe Gel ৳120, Bakuchiol Oil ৳800<\/b>/);
    // approve
    const pid = Number(r.headers.get('location').split('/').pop());
    let x = await admin.post(`/inventory/auditor/${a.id}`, { action: 'fix' });
    assert.equal(x.status, 303);
    assert.match(admin.flash().text, /Fix applied/);
    const items = db.prepare('SELECT * FROM purchase_items WHERE purchase_id = ? ORDER BY id').all(pid);
    assert.deepEqual(items.map((i) => i.cost), [800, 120], 'purchase record is never overwritten');
    const lots = db.prepare('SELECT * FROM lots WHERE purchase_id = ? ORDER BY id').all(pid);
    assert.deepEqual(lots.map((l) => l.cost), [120, 800]);
    assert.equal(db.prepare('SELECT status FROM inv_alerts WHERE id = ?').get(a.id).status, 'fixed');
    const fixes = db.prepare("SELECT * FROM inv_audit_log WHERE entry_type = 'auditor_fix' AND ref_id = ?").all(a.id);
    assert.equal(fixes.length, 2);
    // already reviewed: can't apply twice
    x = await admin.post(`/inventory/auditor/${a.id}`, { action: 'fix' });
    assert.match(admin.flash().text, /already reviewed/);
    // corrected lines count as normal history again
    const h = app.ctx.auditor.history(A);
    assert.equal(h.last, 120);
  });

  test('extra zero in a purchase cost and qty; manual correction moves stock and cost; legit price rise is not flagged', async () => {
    const C = prod('Centella Toner', 'CT', 400);
    await buy([[C, 10, 125]], '2026-10-02');
    await buy([[C, 12, 125]], '2026-11-02');
    let n0 = alerts().length;
    await buy([[C, 10, 140]], '2026-11-10'); // 12% more: normal
    assert.equal(alerts().length, n0);
    assert.equal(admin.flash().type, 'ok');
    n0 = alerts().length;
    const r = await buy([[C, 100, 1250]], '2026-11-21');
    const made = alerts().slice(n0);
    assert.deepEqual(made.map((a) => a.category).sort(), ['extra_zero', 'extra_zero']);
    const cost = made.find((a) => a.field === 'cost'); const qty = made.find((a) => a.field === 'qty');
    assert.ok(cost.risk >= 80);
    assert.match(cost.reason, /Cost ৳1,250 is 10 times higher than the previous purchase/);
    assert.match(qty.reason, /Qty 100 is 10 times the usual/);
    const stock0 = app.repo.getProduct(C).stock;
    // manual correction of the qty (form lists related rows: m0_qty)
    await admin.post(`/inventory/auditor/${qty.id}`, { action: 'manual', m0_qty: '10', note: 'Bill says 10' });
    assert.match(admin.flash().text, /Corrected/);
    assert.equal(app.repo.getProduct(C).stock, stock0 - 90);
    const mv = db.prepare("SELECT * FROM stock_moves WHERE product_id = ? ORDER BY id DESC LIMIT 1").get(C);
    assert.equal(mv.reason, 'Auditor correction'); assert.equal(mv.delta, -90);
    const pid = Number(r.headers.get('location').split('/').pop());
    assert.equal(db.prepare('SELECT qty_in FROM lots WHERE purchase_id = ?').get(pid).qty_in, 10);
    assert.match(db.prepare('SELECT note FROM inv_alerts WHERE id = ?').get(qty.id).note, /Admin: Bill says 10/);
    await admin.post(`/inventory/auditor/${cost.id}`, { action: 'fix' });
    assert.equal(db.prepare('SELECT cost FROM lots WHERE purchase_id = ?').get(pid).cost, 125);
  });

  test('whole purchase with the cost column shifted by one row', async () => {
    const ps = [['Shift A', 'SA', 300, 100], ['Shift B', 'SB', 900, 300], ['Shift C', 'SC', 2000, 900], ['Shift D', 'SD', 5000, 2700]].map(([n, s, p]) => prod(n, s, p));
    const costs = [100, 300, 900, 2700];
    await buy(ps.map((p, i) => [p, 5, costs[i]]), '2026-10-03');
    await buy(ps.map((p, i) => [p, 5, costs[i]]), '2026-11-03');
    const n0 = alerts().length;
    await buy(ps.map((p, i) => [p, 5, costs[(i + 1) % 4]]), '2026-11-22'); // every cost moved up one row
    const made = alerts().slice(n0);
    const ex = made.find((a) => a.category === 'exchange');
    assert.ok(ex, JSON.stringify(made.map((a) => a.reason)));
    assert.match(ex.reason, /cost column looks shifted by one row/);
    assert.ok(ex.risk >= 90);
  });

  test('two products’ cost edited and swapped by the same person → exchange; restore puts both back', async () => {
    const E = prod('Eye Cream', '71001', 900, 300); const F = prod('Face Wash', '71002', 500, 180);
    const edit = (id, name, price, cost) => admin.post('/products', { id, name, sku: name === 'Eye Cream' ? '71001' : '71002', price, cost });
    await edit(E, 'Eye Cream', 900, 180);
    await edit(F, 'Face Wash', 500, 300);
    const a = lastAlert();
    assert.equal(a.category, 'exchange');
    assert.match(a.reason, /Possible number exchange: cost price of Face Wash changed ৳180 → ৳300, and Eye Cream changed ৳300 → ৳180/);
    assert.equal(admin.flash().type, 'warn');
    await admin.post(`/inventory/auditor/${a.id}`, { action: 'restore' });
    assert.equal(app.repo.getProduct(E).cost, 300);
    assert.equal(app.repo.getProduct(F).cost, 180);
    assert.equal(db.prepare('SELECT status FROM inv_alerts WHERE id = ?').get(a.id).status, 'restored');
  });

  test('extra zero in selling price; typing it back is noted; false alarm teaches the auditor', async () => {
    const G = prod('Glow Serum', '71003', 450, 200);
    const edit = (price) => admin.post('/products', { id: G, name: 'Glow Serum', sku: '71003', price, cost: 200 });
    await edit(4500);
    let a = lastAlert();
    assert.equal(a.category, 'extra_zero'); assert.equal(a.field, 'price');
    await edit(450); // fixed by the person themselves
    assert.equal(lastAlert().id, a.id, 'changing it back is not a new alert');
    assert.match(db.prepare('SELECT note FROM inv_alerts WHERE id = ?').get(a.id).note, /changed the price back from ৳4,500 to ৳450/);
    await admin.post(`/inventory/auditor/${a.id}`, { action: 'false_positive' });
    await new Promise((r) => setTimeout(r, 5));
    db.prepare("UPDATE inv_audit_log SET at = datetime('now', '-8 days') WHERE product_id = ?").run(G); // old history
    await edit(4500);
    assert.equal(lastAlert().id, a.id, 'same value marked as false alarm → no new alert');
    a = db.prepare('SELECT status FROM inv_alerts WHERE id = ?').get(a.id);
    assert.equal(a.status, 'false_positive');
  });

  test('stock 45 → 450 by hand → extra zero alert; restore sets it back with a ledger line', async () => {
    const H = prod('Hair Oil', 'HO', 300, 100);
    await buy([[H, 45, 100]], '2026-11-04');
    await admin.post(`/products/${H}/stock`, { delta: '405', reason: 'count', note: 'counted' });
    const a = lastAlert();
    assert.equal(a.category, 'extra_zero'); assert.equal(a.field, 'stock');
    assert.match(a.reason, /Stock changed from 45 to 450: 10 times more/);
    assert.equal(app.repo.getProduct(H).stock, 450, 'nothing changes until an admin decides');
    await admin.post(`/inventory/auditor/${a.id}`, { action: 'restore' });
    assert.equal(app.repo.getProduct(H).stock, 45);
    const mv = db.prepare('SELECT * FROM stock_moves WHERE product_id = ? ORDER BY id DESC LIMIT 1').get(H);
    assert.equal(mv.reason, 'Auditor correction'); assert.equal(mv.delta, -405);
  });

  test('SKU: wrong barcode check digit, SKU swapped between two products, swap fixed back', async () => {
    const S1 = prod('Sun Stick', '8809874650012', 900, 400); const S2 = prod('Sun Gel', '8809874650029', 950, 420);
    const edit = (id, name, sku) => admin.post('/products', { id, name, sku, price: name === 'Sun Stick' ? 900 : 950, cost: name === 'Sun Stick' ? 400 : 420 });
    await edit(S1, 'Sun Stick', '8809874650015'); // last digit mistyped
    let a = lastAlert();
    assert.equal(a.category, 'wrong_sku'); assert.match(a.reason, /wrong check digit/);
    await admin.post(`/inventory/auditor/${a.id}`, { action: 'restore' });
    assert.equal(app.repo.getProduct(S1).sku, '8809874650012');
    // swap: S1 → temp, S2 → S1's code, S1 → S2's code
    await edit(S1, 'Sun Stick', 'TEMP-1');
    await edit(S2, 'Sun Gel', '8809874650012');
    a = lastAlert();
    assert.equal(a.category, 'exchange'); assert.match(a.reason, /SKU 8809874650012 was moved from Sun Stick to Sun Gel/);
    await admin.post(`/inventory/auditor/${a.id}`, { action: 'fix' });
    assert.equal(app.repo.getProduct(S2).sku, '8809874650029');
    assert.equal(app.repo.getProduct(S1).sku, '8809874650012');
  });

  test('SKU must be numbers only: letters flagged on save, before saving, and by the scan', async () => {
    const T = prod('Tea Tree Gel', '88012345', 500, 200);
    await admin.post('/products', { id: T, name: 'Tea Tree Gel', sku: 'TT-88012346', price: 500, cost: 200 });
    let a = lastAlert();
    assert.equal(a.category, 'wrong_sku'); assert.match(a.reason, /SKU TT-88012346 has letters in it\. SKUs must be numbers only/);
    assert.match(a.suggestion, /SKU 88012346/);
    await admin.post(`/inventory/auditor/${a.id}`, { action: 'fix' });
    assert.equal(app.repo.getProduct(T).sku, '88012346');
    const pre = await (await admin.postJson('/inventory/auditor/precheck', { kind: 'product', id: T, name: 'Tea Tree Gel', cost: 200, price: 500, sku: 'AB 12' })).json();
    assert.match(pre.warnings.join(' '), /numbers only/);
    const ok = await (await admin.postJson('/inventory/auditor/precheck', { kind: 'product', id: T, name: 'Tea Tree Gel', cost: 200, price: 500, sku: '88012346' })).json();
    assert.ok(!ok.warnings.join(' ').includes('numbers only'));
    // older products with letters are found by the scan, once
    const old = prod('Old Lip Balm', 'LIPBALM', 150, 60);
    await admin.post('/inventory/auditor/scan', {});
    assert.match(admin.flash().text, /Checked \d+ purchases? \(last 90 days\) and \d+ products?/);
    const n = db.prepare("SELECT COUNT(*) AS n FROM inv_alerts WHERE category = 'wrong_sku' AND product_id = ?").get(old).n;
    assert.equal(n, 1);
    await admin.post('/inventory/auditor/scan', {});
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inv_alerts WHERE category = 'wrong_sku' AND product_id = ?").get(old).n, 1);
  });

  test('checks saved data for old mistakes (like the checker): exchanged cost/stock, history mismatch, cost above price, agent note', async () => {
    const K = prod('Kojic Soap', '91001', 400, 0);
    await buy([[K, 8, 150]], '2026-10-06'); await buy([[K, 6, 155]], '2026-11-06');
    db.prepare('UPDATE products SET cost = 14, stock = 152 WHERE id = ?').run(K); // exchanged, and changed without a record
    const U = prod('Upside Cream', '91002', 300, 500);
    const N2 = prod('Neem Wash', '91003', 600, 300);
    db.prepare("UPDATE products SET agent_note = 'Special price 450 tk' WHERE id = ?").run(N2);
    const r = app.ctx.auditor.checkData({ days: 0 });
    const mine = (pid) => r.alerts.filter((a) => a.product_id === pid).map((a) => a.category).sort();
    assert.deepEqual(mine(K), ['exchange', 'wrong_stock']);
    assert.ok(r.alerts.find((a) => a.product_id === K && a.category === 'exchange').reason.includes('Cost price and stock look exchanged'));
    assert.deepEqual(mine(U), ['wrong_cost']);
    assert.deepEqual(mine(N2), ['agent_note']);
    const page = await admin.text('/inventory/auditor?status=all&q=Kojic');
    assert.match(page, /Saved data check/);
    // history mismatch fix sets stock back to what the stock ledger says
    const led = db.prepare("SELECT id FROM inv_alerts WHERE product_id = ? AND category = 'wrong_stock'").get(K).id;
    await admin.post(`/inventory/auditor/${led}`, { action: 'fix' });
    assert.equal(app.repo.getProduct(K).stock, 14);
    // running again: cost price is a weighted average now (not re-read from the lots), so the wrong cost ৳14
    // is still there and is the only new alert
    assert.deepEqual(app.ctx.auditor.checkData({ days: 0 }).alerts.filter((a) => [K, U, N2].includes(a.product_id)).map((a) => a.category), ['extra_zero']);
    // the button with a period
    await admin.post('/inventory/auditor/scan', { days: 'all' });
    assert.match(admin.flash().text, /\(all time\)/);
  });

  test('SKU with letters is reported without anyone editing it: saving other fields, opening the auditor, products banner', async () => {
    const L1 = prod('Lemon Balm', 'LB-01', 300, 120);
    app.ctx.db.prepare('DELETE FROM inv_alerts WHERE product_id = ?').run(L1);
    await admin.post('/products', { id: L1, name: 'Lemon Balm', sku: 'LB-01', price: 320, cost: 120 }); // price edited, SKU untouched
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inv_alerts WHERE product_id = ? AND category = 'wrong_sku'").get(L1).n, 1);
    const L2 = prod('Lime Gel', 'LIME GEL', 300, 120); // added straight to the data, never saved through a form
    assert.match(await admin.text('/inventory/auditor?status=all&q=Lime'), /SKU LIME GEL has letters in it\. SKUs must be numbers only/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inv_alerts WHERE product_id = ? AND category = 'wrong_sku'").get(L2).n, 1);
    await admin.text('/inventory/auditor'); // opening again doesn't repeat it
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inv_alerts WHERE product_id = ? AND category = 'wrong_sku'").get(L2).n, 1);
  });

  test('business record checks: normal order flows raise nothing; real problems are found, scored and reported', async () => {
    const O = prod('Orange Oil', '81001', 400, 150);
    await buy([[O, 50, 150]], '2026-11-01');
    // normal flows: confirm, return, cancel, back to pending — none of these may be flagged
    const a1 = await makeOrder(admin, [[O, 2]], { status: 'confirmed' });
    const a2 = await makeOrder(admin, [[O, 3]], { status: 'confirmed' });
    app.repo.setStatus(a2, 'pending_return', { force: true });
    const items = db.prepare('SELECT id, qty FROM order_items WHERE order_id = ?').all(a2);
    app.repo.receiveReturn(a2, Object.fromEntries(items.map((i) => [i.id, i.qty])));
    const a3 = await makeOrder(admin, [[O, 1]], { status: 'confirmed' });
    app.repo.setStatus(a3, 'cancelled', { force: true });
    const a4 = await makeOrder(admin, [[O, 1]], { status: 'confirmed' });
    app.repo.setStatus(a4, 'pending', { force: true });
    let r = app.ctx.auditor.checkData({ days: 0 });
    const orderIds = new Set([a1, a2, a3, a4]);
    const onOrders = r.alerts.filter((a) => { const rec = JSON.parse(db.prepare('SELECT records FROM inv_alerts WHERE id = ?').get(a.id).records); return rec.some((x) => x.type === 'order' && orderIds.has(Number(x.id))); });
    assert.deepEqual(onOrders.map((a) => a.reason), [], 'normal flows are not mistakes');
    // plant real problems
    const inv = (id) => db.prepare('SELECT invoice_no FROM orders WHERE id = ?').get(id).invoice_no;
    db.prepare('UPDATE orders SET total = total + 100 WHERE id = ?').run(a1); // total doesn't add up
    db.prepare("UPDATE orders SET consignment_id = 'P-777', status = 'shipped' WHERE id IN (?, ?)").run(a1, a4); // same parcel on two orders
    db.prepare('UPDATE products SET discount_price = 120 WHERE id = ?').run(O); // agent price below cost 150
    app.ctx.purchases.saveSupplier({ name: 'Dup Sup' });
    db.prepare("INSERT INTO expenses (date, category, amount) VALUES ('2026-11-10', 'Rent', 9000), ('2026-11-10', 'Rent', 9000)").run();
    r = app.ctx.auditor.checkData({ days: 0 });
    const reasons = db.prepare("SELECT reason, risk, feature, money FROM inv_alerts WHERE category = 'record_check' AND status = 'pending'").all();
    const find = (re) => reasons.find((x) => re.test(x.reason));
    assert.ok(find(new RegExp(`${inv(a1)}: total is`)), 'total mismatch');
    assert.equal(find(new RegExp(`${inv(a1)}: total is`)).feature, 'orders');
    assert.ok(find(/Parcel ID P-777 is on 2 orders/).risk >= 80, 'duplicate parcel is critical');
    assert.ok(find(/agent discount price ৳120 is below the cost price ৳150/));
    assert.ok(find(/Two Rent expenses of ৳9,000 on 2026-11-10/));
    // report page
    const h = await admin.text('/inventory/auditor?view=health');
    assert.match(h, /Data check report/); assert.match(h, /Data health/); assert.match(h, /Stock reconciliation/); assert.match(h, /COD on delivered orders/); assert.match(h, /Riskiest orders/);
    assert.match(await admin.text('/inventory/auditor?feature=courier'), /Parcel ID P-777/);
    // fixed in the data → closed as "No longer found" on the next check
    db.prepare("UPDATE orders SET consignment_id = 'P-778' WHERE id = ?").run(a4);
    app.ctx.auditor.checkData({ days: 0 });
    assert.equal(db.prepare("SELECT status FROM inv_alerts WHERE reason LIKE 'Parcel ID P-777%'").get().status, 'gone');
    // a critical problem marked false alarm long ago comes back while it's still there
    db.prepare("UPDATE orders SET consignment_id = 'P-777' WHERE id = ?").run(a4);
    app.ctx.auditor.checkData({ days: 0 });
    const crit = db.prepare("SELECT id FROM inv_alerts WHERE reason LIKE 'Parcel ID P-777%' AND status = 'pending'").get();
    await admin.post(`/inventory/auditor/${crit.id}`, { action: 'false_positive', note: 'test' });
    db.prepare("UPDATE inv_alerts SET resolved_at = datetime('now', '-40 days') WHERE id = ?").run(crit.id);
    app.ctx.auditor.checkData({ days: 0 });
    const back = db.prepare('SELECT status, note FROM inv_alerts WHERE id = ?').get(crit.id);
    assert.equal(back.status, 'pending'); assert.match(back.note, /raised again/);
  });

  test('live: a saved order is checked straight away (duplicate order)', async () => {
    const D = prod('Daily Cream', '81002', 500, 200);
    await buy([[D, 20, 200]], '2026-11-02');
    const extra = { customer_name: 'Same Person', customer_phone: '01799887766', customer_address: 'Road 5, Dhaka' };
    const first = await makeOrder(admin, [[D, 1]], { extra });
    db.prepare("UPDATE orders SET status = 'shipped' WHERE id = ?").run(first); // already with the courier: a new pending order is allowed
    await makeOrder(admin, [[D, 1]], { extra });
    const a = db.prepare("SELECT * FROM inv_alerts WHERE reason LIKE '%look like the same order%' ORDER BY id DESC").get();
    assert.ok(a, 'duplicate order found on save'); assert.equal(a.entry_type, 'order_save');
  });

  test('picture: same photo as another product, and a removed photo', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const P1 = prod('Pink Clay Mask', 'PCM', 700, 300); const P2 = prod('Green Clay Mask', 'GCM', 700, 300);
    await admin.post('/products', { id: P1, name: 'Pink Clay Mask', sku: 'PCM', price: 700, cost: 300, image_data: png });
    await admin.post('/products', { id: P2, name: 'Green Clay Mask', sku: 'GCM', price: 700, cost: 300, image_data: png });
    let a = lastAlert();
    assert.equal(a.category, 'wrong_picture'); assert.match(a.reason, /Green Clay Mask now has the same photo as Pink Clay Mask/);
    const img = app.repo.getProduct(P1).image_url;
    await admin.post('/products', { id: P1, name: 'Pink Clay Mask', sku: 'PCM', price: 700, cost: 300, image_url: '' });
    a = lastAlert();
    assert.match(a.reason, /photo of Pink Clay Mask was removed/);
    await admin.post(`/inventory/auditor/${a.id}`, { action: 'restore' });
    assert.equal(app.repo.getProduct(P1).image_url, img);
    assert.match(await admin.text('/inventory/auditor'), /class="aud-img"/);
  });

  test('agent prices: a discount price typed in the note is flagged; fix moves it to the discount box', async () => {
    const N = prod('Night Cream', 'NC', 1200, 700);
    const r = await admin.post(`/inventory/agent/${N}/note`, { agent_note: 'Offer price 990 tk this week' });
    assert.equal(r.status, 303);
    const fl = admin.flash();
    assert.equal(fl.type, 'warn'); assert.match(fl.text, /looks like a discount price typed in the note/);
    let a = lastAlert();
    assert.equal(a.category, 'agent_note'); assert.ok(a.risk >= 60);
    await admin.post(`/inventory/auditor/${a.id}`, { action: 'fix' });
    const p = app.ctx.db.prepare('SELECT discount_price, agent_note FROM products WHERE id = ?').get(N);
    assert.equal(p.discount_price, 990); assert.equal(p.agent_note, 'this week');
    // below cost → higher risk; percent; normal notes are fine
    await admin.post(`/inventory/agent/${N}/note`, { agent_note: 'দাম ৬৫০ টাকা' });
    a = lastAlert(); assert.ok(a.risk >= 80); assert.match(a.reason, /below the cost price/);
    await admin.post(`/inventory/agent/${N}/note`, { agent_note: '15% off for agents' });
    assert.match(lastAlert().reason, /says 15%/);
    const before = alerts().length;
    await admin.post(`/inventory/agent/${N}/note`, { agent_note: '50ml jar, ships in 2 days' });
    assert.equal(alerts().length, before);
    assert.equal(admin.flash().type, 'ok');
  });

  test('before-save warning, filters, staff view, audit log, report, banner, access', async () => {
    const C = db.prepare("SELECT id FROM products WHERE sku = 'CT'").get().id;
    const pre = await (await admin.postJson('/inventory/auditor/precheck', { kind: 'purchase', supplier_id: sid, items: [{ product_id: C, qty: 10, cost: 1250 }] })).json();
    assert.match(pre.warnings[0], /10 times higher/);
    assert.match(await (await admin.get('/auditor/client.js')).text(), /Please check before saving/); // shared browser file
    assert.match(await (await admin.get('/auditor/style.css')).text(), /\.aud-alert/);
    const ok = await (await admin.postJson('/inventory/auditor/precheck', { kind: 'purchase', items: [{ product_id: C, qty: 10, cost: 130 }] })).json();
    assert.deepEqual(ok.warnings, []);
    const G = db.prepare("SELECT id FROM products WHERE sku = 'HO'").get().id;
    const pp = await (await admin.postJson('/inventory/auditor/precheck', { kind: 'product', id: G, cost: 1000, price: 300 })).json();
    assert.ok(pp.warnings.length);
    // warned save is recorded as evidence
    const n0 = alerts().length;
    await buy([[C, 10, 1250]], '2026-11-23', { audit_ack: '1' });
    assert.match(alerts()[n0].evidence, /Saved after the before-save warning/);

    let h = await admin.text('/inventory/auditor?status=all&cat=exchange');
    assert.match(h, /Possible Number Exchange/); assert.ok(!h.includes('Extra Zero Mistake</span>'));
    h = await admin.text('/inventory/auditor?risk=critical&status=all');
    assert.ok(!/risk-medium/.test(h));
    h = await admin.text('/inventory/auditor?view=staff');
    assert.match(h, /Possible mistakes are only flags/); assert.match(h, /<td><a [^>]+>Admin<\/a><\/td>/);
    h = await admin.text('/inventory/auditor?view=log&q=Hair');
    assert.match(h, /Stock adjustment/); assert.match(h, /Admin correction/);
    h = await admin.text('/inventory/auditor?view=report');
    assert.match(h, /Mistake report for/);
    assert.match(await admin.text('/products'), /class="aud-banner crit" href="\/inventory\/auditor">🛡 <b>Inventory auditor: \d+ alerts? waiting for review<\/b>/);
    assert.match(await admin.text('/'), /inventory alerts? waiting for review/);
    // staff can't see the auditor at all, and get no auditor text after saving
    await admin.post('/users', { name: 'Staff A', username: 'staffa', password: 'staff-pass', role: 'staff' });
    const staff = browser(app.base); await staff.login('staffa', 'staff-pass');
    assert.notEqual((await staff.get('/inventory/auditor')).status, 200);
    assert.notEqual((await staff.post(`/inventory/auditor/${alerts()[0].id}`, { action: 'fix' })).status, 303);
  });

  test('supplier price memory: lowest supplier per product, price increases, admin only', async () => {
    const s1 = app.ctx.purchases.saveSupplier({ name: 'Alpha Traders' }); const s2 = app.ctx.purchases.saveSupplier({ name: 'Beta Imports' });
    const W = prod('Water Mist', 'WM', 500, 0);
    const buyFrom = (sup, qty, cost, date) => { const keep = sid; sid = sup; const r = buy([[W, qty, cost]], date); sid = keep; return r; };
    await buyFrom(s1, 10, 200, '2026-10-01');
    await buyFrom(s2, 10, 180, '2026-10-15');
    await buyFrom(s1, 10, 220, '2026-11-20'); // Alpha raised its price
    const d = app.ctx.auditor.supplierPrices({ from: '2026-11-01', to: '2026-11-30' });
    const inc = d.increases.find((r) => r.product_id === W);
    assert.equal(inc.cost, 220); assert.equal(inc.prev.cost, 180); assert.equal(inc.prevSame.cost, 200);
    assert.equal(inc.cheaperElse.supplier, 'Beta Imports');
    const ch = d.cheapest.find((c) => c.product_id === W);
    assert.equal(ch.best.supplier, 'Beta Imports'); assert.equal(ch.best.cost, 180); assert.equal(ch.saving, 40);
    assert.deepEqual(ch.offers.map((o) => o.cost), [180, 220]);
    const beta = d.suppliers.find((x) => x.name === 'Beta Imports');
    assert.ok(beta.cheapest >= 1 && beta.vsAvg < 0);
    const h = await admin.text('/inventory/auditor?view=suppliers&from=2026-11-01&to=2026-11-30&q=Water');
    assert.match(h, /Purchase prices that went up/); assert.match(h, /Water Mist[^]*Alpha Traders[^]*\+22\.2%[^]*Beta Imports/);
    assert.match(h, /Lowest price by supplier[^]*<b><a href="\/purchases\/suppliers\/\d+">Beta Imports<\/a><\/b> ৳180/);
    assert.match(h, /class="sp-save">৳40</);
    await admin.post('/users', { name: 'Staff S', username: 'staffs', password: 'staff-pass', role: 'staff' });
    const staff = browser(app.base); await staff.login('staffs', 'staff-pass');
    assert.notEqual((await staff.get('/inventory/auditor?view=suppliers')).status, 200);
  });

  test('🔔 bell: alerts counted in the top bar, listed in /notifications, numbers on the tabs; staff see none', async () => {
    const n = await (await admin.get('/notifications')).json();
    const g = n.groups.find((x) => x.key === 'auditor');
    assert.ok(g && g.count > 0 && g.items.length > 0); assert.equal(n.count, n.groups.reduce((t, x) => t + x.count, 0));
    const h = await admin.text('/products');
    assert.match(h, /data-bell aria-label="Notifications: \d+"/);
    assert.match(h, /href="\/inventory\/auditor"[^>]*>🛡 Auditor<span class="tab-badge lv-\w+">\d+<\/span>/);
    const a = await admin.text('/inventory/auditor');
    assert.match(a, />Alerts<span class="tab-badge lv-\w+">\d+<\/span>/);
    await admin.post('/users', { name: 'Staff B', username: 'staffbell', password: 'staff-pass', role: 'staff' });
    const staff = browser(app.base); await staff.login('staffbell', 'staff-pass');
    const sn = await (await staff.get('/notifications')).json();
    assert.ok(!sn.groups.some((x) => x.key === 'auditor'));
  });

  test('✋ staff mistakes alert only that staff member; admin sees whether they checked it', async () => {
    await admin.post('/users', { name: 'Staff M', username: 'staffm', password: 'staff-pass', role: 'staff' });
    await admin.post('/users', { name: 'Staff N', username: 'staffn', password: 'staff-pass', role: 'staff' });
    const uid = db.prepare("SELECT id FROM users WHERE username = 'staffm'").get().id;
    const P = prod('Neem Soap', '55501', 300, 120);
    const before = app.repo.getProduct(P);
    app.repo.saveProduct({ ...before, sku: 'NS-1' }, P);
    const made = app.ctx.auditor.productSaved(before, P, { id: uid, name: 'Staff M' });
    assert.ok(made.length > 0);
    const a = db.prepare('SELECT * FROM inv_alerts WHERE product_id = ? ORDER BY id DESC LIMIT 1').get(P);
    assert.equal(a.user_id, uid); assert.equal(a.staff_seen_at, null);
    const m = browser(app.base); await m.login('staffm', 'staff-pass');
    const other = browser(app.base); await other.login('staffn', 'staff-pass');
    const mn = await (await m.get('/notifications')).json();
    const g = mn.groups.find((x) => x.key === 'my_checks');
    assert.ok(g && g.count >= 1 && g.items.some((i) => i.href === `/my-checks#m${a.id}`));
    assert.ok(!(await (await other.get('/notifications')).json()).groups.some((x) => x.key === 'my_checks'), 'other staff are not told');
    let h = await m.text('/my-checks');
    assert.match(h, /My entries to check/); assert.match(h, new RegExp(`id="m${a.id}"`)); assert.match(h, /Admin: <b>not reviewed yet<\/b>/);
    assert.doesNotMatch(await other.text('/my-checks'), new RegExp(`id="m${a.id}"`));
    assert.match(await m.text('/'), /possible mistakes? in your entries/);
    h = await admin.text('/inventory/auditor?status=all&staff=Staff%20M');
    assert.match(h, /✋ Sent to <b>Staff M<\/b> — not checked by them yet/);
    // another staff member can't mark it
    await other.post(`/my-checks/${a.id}`, { note: 'x' });
    assert.equal(db.prepare('SELECT staff_seen_at FROM inv_alerts WHERE id = ?').get(a.id).staff_seen_at, null);
    // the staff member checks it
    const r = await m.post(`/my-checks/${a.id}`, { note: 'Fixed the SKU' });
    assert.equal(r.status, 303); assert.match(m.flash().text, /Marked as checked/);
    const a2 = db.prepare('SELECT * FROM inv_alerts WHERE id = ?').get(a.id);
    assert.ok(a2.staff_seen_at); assert.equal(a2.staff_note, 'Fixed the SKU'); assert.equal(a2.status, 'pending', 'admin review is still needed');
    assert.ok(!((await (await m.get('/notifications')).json()).groups.find((x) => x.key === 'my_checks')?.items || []).some((i) => i.href === `/my-checks#m${a.id}`));
    h = await admin.text('/inventory/auditor?status=all&staff=Staff%20M');
    assert.match(h, /👁 <b>Staff M<\/b> checked it on [^—]+— “Fixed the SKU”/);
    h = await admin.text('/inventory/auditor?view=staff');
    assert.match(h, /Not checked by staff/); assert.match(h, /Waiting for admin review/);
    assert.match(await admin.text('/inventory/auditor?status=all&seen=yes'), new RegExp(`id="a${a.id}"`));
    assert.doesNotMatch(await admin.text('/inventory/auditor?status=all&seen=no'), new RegExp(`id="a${a.id}"`));
    // alerts found later go to the person who last changed that product
    const Q = prod('Tea Tree Wash', '55502', 400, 150);
    db.prepare("INSERT INTO inv_audit_log (user_id, user_name, product_id, field, old_text, new_text, entry_type) VALUES (?, 'Staff M', ?, 'sku', '55502', 'TT9', 'product_edit')").run(uid, Q);
    app.repo.saveProduct({ ...app.repo.getProduct(Q), sku: 'TT9' }, Q);
    app.ctx.auditor.skuSweep({ force: true });
    const b = db.prepare("SELECT * FROM inv_alerts WHERE product_id = ? AND category = 'wrong_sku' ORDER BY id DESC LIMIT 1").get(Q);
    assert.ok(b, 'SKU sweep raised an alert'); assert.equal(b.user_name, 'Staff M'); assert.match(b.evidence, /Last changed by Staff M/);
  });

  test('daily mistake report goes to owners once', async () => {
    await admin.post('/settings/sms', { sms_provider: 'custom', sms_method: 'GET', sms_url: `${mock.base}/sms?number={to}&message={message}`, sms_phone_format: '880', sms_success: '202', sms_template: 'Hi {customer_name}' });
    await admin.post('/settings/alerts', { owner_numbers: '01711111111', notify_daily: '0' });
    const day = db.prepare("SELECT date(created_at, '+6 hours') AS d FROM inv_alerts ORDER BY id DESC LIMIT 1").get().d;
    const A = app.ctx.auditor;
    assert.equal(await A.runDaily(`${day} 20:59`), null);
    const n = mock.sms.length;
    await A.runDaily(`${day} 21:00`);
    assert.equal(mock.sms.length, n + 1);
    assert.match(mock.sms.at(-1).message, /Inventory check \d{4}-\d\d-\d\d: \d+ possible mistakes/);
    await A.runDaily(`${day} 21:30`);
    assert.equal(mock.sms.length, n + 1);
  });
});
