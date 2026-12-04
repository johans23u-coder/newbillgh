// Selling price can be changed on the order; agents' discount price is the default when discounts are on;
// a bill more than 12% below the usual prices → Higher discount bill for the admin + SMS to owners.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startMock, startApp, browser, idFrom } from './helpers.js';

describe('order prices and higher discount bills', () => {
  let mock; let app; let admin; let P; let Q;
  before(async () => {
    mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123');
    await admin.post('/settings/sms', { sms_provider: 'custom', sms_method: 'GET', sms_url: `${mock.base}/sms?number={to}&message={message}`, sms_phone_format: '880', sms_success: '202', sms_template: 'Hi {customer_name}' });
    await admin.post('/settings/alerts', { owner_numbers: '01711111111', notify_daily: '0', notify_discount: '1', notify_discount_pct: '12' });
    P = app.repo.saveProduct({ name: 'Snail Cream', sku: '7701', price: 1000, cost: 500, stock: 50, active: 1 });
    Q = app.repo.saveProduct({ name: 'Sun Gel', sku: '7702', price: 500, cost: 200, stock: 50, active: 1 });
  });
  after(() => { app.server.close(); mock.server.close(); });
  const order = (lines, extra = {}) => {
    // one pending order per number: close the earlier ones (cancelled, so the order count stays low — no gift needed)
    app.ctx.db.prepare("UPDATE orders SET status = 'cancelled' WHERE customer_phone = ? AND status IN ('pending','confirmed')").run(extra.customer_phone || '01799000111');
    const f = new URLSearchParams({ customer_name: 'Rina', customer_phone: '01799000111', customer_address: 'House 1, Road 2, Mirpur, Dhaka', delivery_zone: 'inside', ...extra });
    for (const [pid, qty, price] of lines) { f.append('product_id', pid); f.append('qty', qty); if (price !== undefined) f.append('price', price); }
    return admin.post('/orders', f);
  };
  const settle = () => Promise.all([...app.ctx.notify.discountPending]);

  test('the agents’ discount price is the default price when discounts are on', async () => {
    app.ctx.db.prepare('UPDATE products SET discount_price = 900 WHERE id = ?').run(P);
    app.repo.setSettings({ agent_discount_on: '1' });
    const h = await admin.text('/orders/new');
    const cat = JSON.parse(h.match(/<script type="application\/json" id="catalog">([^<]*)<\/script>/)[1]);
    assert.equal(cat.find((p) => p.id === P).price, 900); assert.equal(cat.find((p) => p.id === P).reg, 1000);
    assert.match(h, /<th class="w-price">Price<\/th>/);
    const id = idFrom(await order([[P, 1]]));
    assert.equal(app.repo.getOrder(id).items[0].price, 900);
    app.repo.setSettings({ agent_discount_on: '0' });
  });

  test('a small price change is just saved; more than 12% below → auditor + owners SMS (once)', async () => {
    let n = mock.sms.length;
    let id = idFrom(await order([[P, 1, 950], [Q, 2, 500]]));
    let o = app.repo.getOrder(id);
    assert.equal(o.items.find((i) => i.product_id === P).price, 950); assert.equal(o.subtotal, 1950);
    await settle(); assert.equal(mock.sms.length, n, '2.5% less: no alert');
    id = idFrom(await order([[P, 2, 800], [Q, 1, 500]], { discount: '100' })); // usual 2500, billed 2000 → 20%
    o = app.repo.getOrder(id);
    await settle();
    assert.equal(mock.sms.length, n + 1);
    assert.equal(mock.sms.at(-1).message, `Garnish Hunt higher discount\n${o.invoice_no}\n01799000111\nTk2,500 to Tk2,000\nby Admin`);
    const a = app.ctx.db.prepare("SELECT * FROM inv_alerts WHERE category = 'high_discount' ORDER BY id DESC").get();
    assert.match(a.reason, /sold 20% below the inventory prices \(৳2,500 → ৳2,000, ৳500 less\) by Admin/);
    assert.match(await admin.text('/inventory/auditor?view=discount'), /Higher Discount Bill|sold 20% below/);
    // saving again without changes: no second SMS
    const f = new URLSearchParams({ customer_name: o.customer_name, customer_phone: o.customer_phone, customer_address: o.customer_address, discount: '100', delivery_charge: String(o.delivery_charge) });
    for (const it of o.items) { f.append('product_id', it.product_id); f.append('qty', it.qty); f.append('price', it.price); }
    await admin.post(`/orders/${id}/edit`, f); await settle();
    assert.equal(mock.sms.length, n + 1);
  });

  test('12% is counted from the inventory price, not the agents’ discount price', async () => {
    app.ctx.db.prepare('UPDATE products SET discount_price = 900 WHERE id = ?').run(P); // 10% off for agents
    app.repo.setSettings({ agent_discount_on: '1' });
    const n = mock.sms.length;
    idFrom(await order([[P, 1, 900]])); await settle();
    assert.equal(mock.sms.length, n, 'the discount price itself is 10% below: no alert');
    const id = idFrom(await order([[P, 1, 850]])); await settle(); // 15% below ৳1,000 (only 5.6% below ৳900)
    assert.equal(mock.sms.length, n + 1);
    assert.match(mock.sms.at(-1).message, new RegExp(`${app.repo.getOrder(id).invoice_no}\\n01799000111\\nTk1,000 to Tk850\\nby Admin`));
    app.repo.setSettings({ agent_discount_on: '0' });
    // staff don't see anything about owners being alerted
    assert.ok(!(await (await admin.get('/public/app.js')).text()).includes('owner will be alerted'));
  });

  test('the limit and on/off switch come from Settings → Owner alerts (e.g. 15%)', async () => {
    await admin.post('/settings/alerts', { owner_numbers: '01711111111', notify_daily: '0', notify_discount: '1', notify_discount_pct: '15' });
    let n = mock.sms.length;
    idFrom(await order([[P, 1, 870]])); await settle(); // 13% below
    assert.equal(mock.sms.length, n, '13% < 15%: no SMS');
    const id = idFrom(await order([[P, 1, 800]])); await settle(); // 20% below
    assert.equal(mock.sms.length, n + 1);
    assert.match(mock.sms.at(-1).message, new RegExp(`${app.repo.getOrder(id).invoice_no}\n01799000111\nTk1,000 to Tk800`));
    // only discount (no price change): one SMS, in the same format
    n = mock.sms.length;
    idFrom(await order([[P, 1]], { discount: '200' })); await settle();
    assert.equal(mock.sms.length, n + 1);
    assert.match(mock.sms.at(-1).message, /higher discount\n.*\n01799000111\nTk1,000 to Tk800\nby Admin$/);
    // switch off: no SMS
    await admin.post('/settings/alerts', { owner_numbers: '01711111111', notify_daily: '0', notify_discount_pct: '15' });
    n = mock.sms.length;
    idFrom(await order([[P, 1, 700]])); await settle();
    assert.equal(mock.sms.length, n);
    await admin.post('/settings/alerts', { owner_numbers: '01711111111', notify_daily: '0', notify_discount: '1', notify_discount_pct: '12' });
  });

  test('agents can change the price in Create order; more than 12% below → alert + SMS once', async () => {
    await admin.post('/inventory/agent/users', { name: 'Mim', username: 'mim', password: 'agentpass1' });
    const ag = browser(app.base); await ag.post('/prices/login', { username: 'mim', password: 'agentpass1' });
    const send = (body) => fetch(`${app.base}/prices/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: Object.entries(ag.jar).map(([k, v]) => `${k}=${v}`).join('; ') }, body: JSON.stringify(body) });
    const n = mock.sms.length;
    let d = await (await send({ key: 'obpricekey01', items: [{ id: Q, qty: 2, price: 400 }], cust: '01788000222 Tuli', zone: 'inside', dc: 60 })).json();
    assert.equal(d.total, 860, '2 × 400 + 60');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(mock.sms.length, n + 1);
    assert.match(mock.sms.at(-1).message, /^Garnish Hunt higher discount\nAgent order #\d+\n01788000222\nTk1,000 to Tk800\nby Mim$/);
    d = await (await send({ key: 'obpricekey01', items: [{ id: Q, qty: 2, price: 400 }], cust: '01788000222 Tuli', zone: 'inside', dc: 60 })).json();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(mock.sms.length, n + 1, 'copied again: no second SMS');
    assert.ok(app.ctx.db.prepare("SELECT 1 FROM inv_alerts WHERE category = 'high_discount' AND reason LIKE 'Agent order%'").get());
  });
});
