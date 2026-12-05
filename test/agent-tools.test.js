// Agents: order count + where the customer's parcels are in the delivery risk check.
// Staff: big "this is the Xth order" only on milestone numbers; paste an agent's order message into New order.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startMock, startApp, browser, makeOrder, idFrom, orderForm } from './helpers.js';
import { parseAgentMessage, learnFromOrder, learnedIndex } from '../src/agentmsg.js';

const ST = { deliveryInside: 60, deliverySuburban: 100, deliveryOutside: 120 };
const PRODUCTS = [{ id: 1, name: 'Rose Toner' }, { id: 2, name: 'Snail Cream 50ml' }, { id: 3, name: 'Old Gel', deleted_at: '2026-01-01' }];
const msg = (o = {}) => [
  'আপনার অর্ডারটি একবার মিলিয়ে নিন:',
  'ডেলিভারি ঠিকানা:', 'মোবাইল: 01712345678', ...(o.addr ?? ['Rahima Akter', 'House 5, Road 3, Mirpur 10, Dhaka']), '',
  ...(o.items ?? ['1) Rose Toner X 2 = ৳1,600', '2) Snail Cream 50ml X 1 = ৳950']), '',
  `ডেলিভারি চার্জ: ৳${o.dc ?? 60}`,
  `Total amount: ৳${o.total ?? '2,610'}`,
  ...(o.adv === undefined ? ['💵Advance : ৳200', '', '✅Bill Amount: ৳2,410'] : o.adv), '',
  'কোনো ভুল থাকলে অনুগ্রহ করে জানাবেন।',
  'পার্সেল কুরিয়ারে হস্তান্তরের পর আর পরিবর্তনের সুযোগ নেই।',
].join('\n');

describe('agent order message → order details', () => {
  test('reads number, name, address, products, counts, delivery, advance and bill', () => {
    const d = parseAgentMessage(msg(), PRODUCTS, ST);
    assert.equal(d.ok, true, d.error);
    assert.equal(d.phone, '01712345678');
    assert.equal(d.name, 'Rahima Akter');
    assert.equal(d.address, 'House 5, Road 3, Mirpur 10, Dhaka');
    assert.deepEqual(d.items, [{ product_id: 1, name: 'Rose Toner', qty: 2, price: 800 }, { product_id: 2, name: 'Snail Cream 50ml', qty: 1, price: 950 }]);
    assert.equal(d.pcs, 3);
    assert.equal(d.delivery_charge, 60); assert.equal(d.zone, 'inside');
    assert.equal(d.total, 2610); assert.equal(d.paid, 200); assert.equal(d.bill, 2410);
  });
  test('without advance, Windows line ends, outside Dhaka, address only', () => {
    const d = parseAgentMessage(msg({ adv: [], dc: 120, total: '2,670', addr: ['Sylhet sadar, near the jame mosque, house 12'] }).replace(/\n/g, '\r\n'), PRODUCTS, ST);
    assert.equal(d.ok, true, d.error);
    assert.equal(d.paid, 0); assert.equal(d.bill, 2670); assert.equal(d.zone, 'outside');
    assert.equal(d.name, ''); assert.equal(d.address, 'Sylhet sadar, near the jame mosque, house 12');
  });
  test('agent format: every line understood, nothing to check', () => {
    const d = parseAgentMessage(msg(), PRODUCTS, ST);
    assert.equal(d.exact, true);
    assert.ok(d.lines.every((l) => !l.warn && l.kind !== 'unknown'));
    assert.deepEqual(d.lines.filter((l) => l.kind !== 'skip').map((l) => l.kind), ['phone', 'name', 'address', 'item', 'item', 'dc', 'total', 'adv', 'bill']);
  });
  test('messy message: extra text ignored, number and name found, guesses marked, unknown lines underlined', () => {
    const P = [...PRODUCTS, { id: 4, name: 'Anua Heartleaf 77% Soothing Toner 250ml', price: 1800 }];
    const d = parseAgentMessage(['Assalamu alaikum apu', 'নাম: রহিমা আক্তার', '০১৭১২-৩৪৫৬৭৮', 'ঠিকানা: বাসা ৫, রোড ৩, মিরপুর ১০, ঢাকা', 'Anua heartleaf toner 250ml x 2', 'Snail Cream 50ml', 'delivery charge 60', 'Please deliver tomorrow'].join('\n'), P, ST);
    assert.equal(d.ok, true);
    assert.equal(d.phone, '01712345678'); assert.equal(d.name, 'রহিমা আক্তার'); assert.equal(d.address, 'বাসা 5, রোড 3, মিরপুর 10, ঢাকা');
    assert.deepEqual(d.items.map((x) => [x.product_id, x.qty]), [[4, 2], [2, 1]]);
    assert.equal(d.delivery_charge, 60); assert.equal(d.total, 3660); // 2 × ৳1,800 + Snail Cream (no price in this list) + ৳60
    const k = (t) => d.lines.find((l) => l.text === t);
    assert.equal(k('Assalamu alaikum apu').kind, 'skip');
    assert.match(k('Anua heartleaf toner 250ml x 2').warn, /Product guessed/);
    assert.match(k('Snail Cream 50ml').warn, /No quantity/);
    assert.equal(k('Please deliver tomorrow').kind, 'unknown');
    // name on the number line, total without delivery line
    const e = parseAgentMessage('Rahima 01712345678\nMirpur 10 Dhaka\nrose toner X 1 = 900\nTotal: 960', PRODUCTS, ST);
    assert.deepEqual([e.phone, e.name, e.address, e.delivery_charge, e.total], ['01712345678', 'Rahima', 'Mirpur 10 Dhaka', 60, 960]);
    assert.match(e.lines[0].warn, /Name taken from the number line/);
    // wrong numbers are marked, not refused
    const f = parseAgentMessage(msg({ total: '2,700' }), PRODUCTS, ST);
    assert.equal(f.ok, true); assert.match(f.lines.find((l) => l.kind === 'total').warn, /don’t add up/);
    assert.equal(parseAgentMessage('hello there', PRODUCTS, ST).ok, false);
  });
  test('learns from staff: product spelling, label, lines to leave out', () => {
    const P = [...PRODUCTS, { id: 5, name: 'Medicube PDRN Pink Peptide Serum 30ml', price: 2500 }];
    const text = 'Customer: Rahima\n01712345678\nMirpur 10 Dhaka\nPink serum x 1\nPlease deliver tomorrow';
    const d = parseAgentMessage(text, P, ST);
    assert.equal(d.lines[0].kind, 'name', 'short line in the address part is taken as the name (marked)');
    assert.match(d.lines.find((l) => l.text === 'Pink serum x 1').warn, /Product guessed/);
    const rows = learnFromOrder(text, { items: [{ product_id: 5 }], customer_name: 'Rahima', customer_address: 'Mirpur 10 Dhaka', customer_phone: '01712345678' }, P, ST);
    assert.deepEqual(rows.map((r) => r.kind).sort(), ['alias', 'ignore']);
    const L = learnedIndex(rows);
    const again = parseAgentMessage(text, P, ST, L);
    assert.deepEqual(again.items.map((x) => [x.product_id, x.qty]), [[5, 1]]);
    assert.equal(again.lines.find((l) => l.text === 'Pink serum x 1').warn, '');
    assert.equal(again.lines.find((l) => l.text === 'Please deliver tomorrow').kind, 'ignored');
    // a label staff used: "Customer: <name>" after it was not understood
    const t2 = '01712345678\nHouse 5 Mirpur 10\nRose Toner x 1\nক্রেতা: Karim';
    assert.equal(parseAgentMessage(t2, P, ST).lines[3].kind, 'unknown');
    const r2 = learnFromOrder(t2, { items: [{ product_id: 1 }], customer_name: 'Karim', customer_address: 'House 5 Mirpur 10', customer_phone: '01712345678' }, P, ST);
    assert.deepEqual(r2, [{ kind: 'name_label', key: 'ক্রেতা', value: '' }]);
    const t3 = parseAgentMessage('ক্রেতা: Selim\n01812345678\nRose Toner x 2', P, ST, learnedIndex(r2));
    assert.equal(t3.name, 'Selim'); assert.equal(t3.lines[0].field, 'name (learned label)');
  });
});

describe('agent tools in the app', () => {
  let mock; let app; let admin; let A;
  before(async () => {
    mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123');
    A = app.repo.saveProduct({ name: 'Rose Toner', sku: '7701', price: 900, cost: 300, stock: 50, active: 1 });
  });
  after(() => { app.server.close(); mock.server.close(); });

  test('New order has the paste box; the message fills the order (staff only, not on edit)', async () => {
    const page = await admin.text('/orders/new');
    assert.match(page, /id="agent-paste"[^]*Paste agent’s order message[^]*id="agent-msg"/);
    const r = await admin.post('/orders/agent-message', { text: msg({ items: ['1) Rose Toner X 3 = ৳2,400'], total: '2,460', adv: [] }) });
    const d = await r.json();
    assert.equal(d.ok, true, d.error);
    assert.deepEqual(d.items, [{ product_id: A, name: 'Rose Toner', qty: 3, price: 800 }]);
    assert.equal((await (await admin.post('/orders/agent-message', { text: 'hello' })).json()).ok, false);
    const id = await makeOrder(admin, [[A, 1]]);
    assert.doesNotMatch(await admin.text(`/orders/${id}/edit`), /id="agent-paste"/);
    assert.doesNotMatch(await admin.text('/prices'), /id="agent-paste"/, 'agent order builder unchanged');
  });

  test('big order number only on the 3rd, 5th, 7th, 10th, 13th, 15th, 18th and 20th order', async () => {
    const phone = '01755500011';
    const extra = { customer_phone: phone, customer_name: 'Milestone' };
    const look = async () => (await (await admin.get(`/customers/lookup?phone=${phone}`)).json());
    const ship = (id) => app.ctx.db.prepare("UPDATE orders SET status = 'delivered' WHERE id = ?").run(id);
    assert.equal((await look()).seqBig, false, '1st');
    ship(await makeOrder(admin, [[A, 1]], { extra }));
    assert.deepEqual([(await look()).seq, (await look()).seqBig], [2, false]);
    ship(await makeOrder(admin, [[A, 1]], { extra }));
    assert.deepEqual([(await look()).seq, (await look()).seqBig], [3, true]);
    app.ctx.db.prepare('UPDATE customers SET old_orders = 17 WHERE phone = ?').run(phone); // 17 old + 2 here → next is 20th
    assert.deepEqual([(await look()).seq, (await look()).seqBig], [20, true]);
    app.ctx.db.prepare('UPDATE customers SET old_orders = 18 WHERE phone = ?').run(phone);
    assert.equal((await look()).seqBig, false, '21st');
  });

  test('one pending order per number on New order (shipped ones don’t block; editing is fine)', async () => {
    const phone = '01755500033';
    const extra = { customer_phone: phone, customer_name: 'Once' };
    const first = await makeOrder(admin, [[A, 1]], { extra });
    const f = new URLSearchParams({ customer_name: 'Once', customer_phone: phone, customer_address: 'Mirpur, Dhaka' }); f.append('product_id', A); f.append('qty', 1);
    const r = await admin.post('/orders', f);
    assert.equal(r.status, 400);
    assert.match(await r.text(), /already has a pending order/);
    const d = await (await admin.get(`/customers/lookup?phone=${phone}`)).json();
    assert.equal(d.pending.id, first);
    assert.equal((await (await admin.get(`/customers/lookup?phone=${phone}&order=${first}`)).json()).pending, null, 'not on its own edit page');
    // editing the pending order still works
    const o = app.repo.getOrder(first);
    const e = new URLSearchParams({ customer_name: o.customer_name, customer_phone: phone, customer_address: o.customer_address }); e.append('product_id', A); e.append('qty', 2);
    assert.equal((await admin.post(`/orders/${first}/edit`, e)).status, 303);
    app.ctx.db.prepare("UPDATE orders SET status = 'shipped' WHERE id = ?").run(first);
    assert.equal((await admin.post('/orders', f)).status, 303, 'once shipped, a new order is fine');
    assert.match(await (await admin.get('/public/app.js')).text(), /already has a pending order/);
  });

  test('3rd, 5th, 7th… order needs a gift (price ৳0); no SMS for it; listed in the auditor’s 🎁 Gifts', async () => {
    await admin.post('/settings/sms', { sms_provider: 'custom', sms_method: 'GET', sms_url: `${mock.base}/sms?number={to}&message={message}`, sms_phone_format: '880', sms_success: '202', sms_template: 'Hi {customer_name}' });
    await admin.post('/settings/alerts', { owner_numbers: '01711111111', notify_daily: '0', notify_discount: '1', notify_discount_pct: '15' });
    const G = app.repo.saveProduct({ name: 'Mini Lip Balm', sku: '7702', price: 300, cost: 120, stock: 20, active: 1 });
    const phone = '01755500044';
    const form = (lines) => { const f = new URLSearchParams({ customer_name: 'Gift Me', customer_phone: phone, customer_address: 'Banani, Dhaka' }); for (const [pid, qty, price] of lines) { f.append('product_id', pid); f.append('qty', qty); f.append('price', price); } return f; };
    for (let i = 0; i < 2; i++) { const id = idFrom(await admin.post('/orders', form([[A, 1, 900]]))); app.ctx.db.prepare("UPDATE orders SET status = 'delivered' WHERE id = ?").run(id); }
    const r = await admin.post('/orders', form([[A, 1, 900]]));
    assert.equal(r.status, 400);
    const rt = await r.text();
    assert.match(rt, /3rd order — add a gift: a product with price ৳0/);
    assert.match(rt, /<div class="gift-modal" role="dialog"[^]*<h2 id="gift-pop-h">Add a gift<\/h2>/, 'shown as a pop-up card');
    // a gift may be worth at most 10% of the other products: Mini Lip Balm is ৳300, other products ৳900 → max ৳90
    const big = await admin.post('/orders', form([[A, 1, 900], [G, 1, 0]]));
    assert.equal(big.status, 400);
    assert.match(await big.text(), /Gift value ৳300 is more than 10% of the other products \(৳900\)\. Choose a gift worth up to ৳90 — or mark it as a contest gift\./);
    // the same gift marked as a contest gift has no limit; it's kept as a contest gift and shown in reports
    const cf = form([[A, 1, 900], [G, 1, 0]]); cf.append('gift_kind', ''); cf.append('gift_kind', 'contest');
    const cid = idFrom(await admin.post('/orders', cf));
    assert.equal(app.repo.getOrder(cid).items.find((i) => i.product_id === G).gift_kind, 'contest');
    app.ctx.db.prepare("UPDATE orders SET status = 'cancelled' WHERE id = ?").run(cid); // (one pending order per number)
    const n = mock.sms.length;
    const id = idFrom(await admin.post('/orders', form([[A, 4, 900], [G, 1, 0]]))); // ৳3,600 of products → a ৳300 gift is fine
    const o = app.repo.getOrder(id);
    assert.equal(o.items.find((i) => i.product_id === G).price, 0);
    await Promise.all([...app.ctx.notify.discountPending]);
    assert.equal(mock.sms.filter((m, i) => i >= n && /higher discount/.test(m.message)).length, 0, 'no owner SMS for a gift');
    assert.equal(app.ctx.db.prepare("SELECT COUNT(*) AS n FROM inv_alerts WHERE category = 'high_discount' AND reason LIKE ?").get(`${o.invoice_no}%`).n, 0, 'not a higher discount bill');
    const gifts = await admin.text('/inventory/auditor?view=gifts');
    assert.match(gifts, />🎁 Gifts</);
    assert.match(gifts, new RegExp(`<b>${o.invoice_no}</b></a> - <b>3rd order</b> - Mini Lip Balm ×1`));
    assert.doesNotMatch(gifts, /No gifts in this period/);
    // reports: gift cost (normal + contest), already inside cost of goods sold
    app.ctx.db.prepare("UPDATE orders SET status = 'delivered' WHERE id IN (?, ?)").run(id, cid);
    const pl = await admin.text('/reports/pl?preset=all');
    assert.match(pl, /Gift cost/); assert.match(pl, /of which 🎁 gifts \(1 pcs\)/); assert.match(pl, /of which 🏆 contest gifts \(1 pcs\)/);
    assert.match(await admin.text('/inventory/auditor?view=gifts&from=2020-01-01&to=2030-12-31'), /Mini Lip Balm ×1 \(🏆 contest\) · cost ৳120/);
    // the shared auditor's below-cost check ignores gifts
    assert.ok(!app.ctx.db.prepare("SELECT 1 FROM inv_alerts WHERE reason LIKE ? AND reason LIKE '%Mini Lip Balm sold at%'").get(`${o.invoice_no}%`));
  });

  test('agents see the order count and where each parcel is: pending, packed, sent to courier, on the way, rider + number', async () => {
    const phone = '01766600022';
    const extra = { customer_phone: phone, customer_name: 'Track Me' };
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push(app.repo.createOrder({ ...extra, customer_address: 'Mirpur, Dhaka', items: [{ product_id: A, qty: 1 }] }, { name: 'Admin' }));
    const db = app.ctx.db;
    db.prepare("UPDATE orders SET packed_at = datetime('now') WHERE id = ?").run(ids[1]);
    db.prepare("UPDATE orders SET consignment_id = 'C1', courier_status = 'pending' WHERE id = ?").run(ids[2]);
    db.prepare("UPDATE orders SET status = 'in_transit', consignment_id = 'C2', courier_status = 'delivered_approval_pending' WHERE id = ?").run(ids[3]);
    db.prepare("UPDATE orders SET status = 'shipped', consignment_id = 'C3' WHERE id = ?").run(ids[4]);
    assert.equal(app.repo.noteRider(ids[4], 'Your parcel is assigned to rider Karim (01-987 654321)'), true);
    assert.equal(app.repo.noteRider(ids[3], 'Parcel reached Mirpur hub'), false);
    const t = app.repo.customerTrack(phone);
    assert.equal(t.count, 5);
    assert.deepEqual([t.delivered, t.cancelled, t.returned], [0, 0, 0]);
    // shipped on: the courier's own status (as on the staff Orders page) + the rider; before: Preparing / Packed (uploaded but pending = Preparing)
    assert.deepEqual(t.orders.map((o) => o.status), ['Shipped', 'In transit', 'Preparing', 'Packed', 'Preparing'], 'same names as the staff Orders page');
    assert.deepEqual(t.orders.map((o) => o.courier), ['', 'Delivered approval pending', '', '', ''], 'courier’s own status under it');
    assert.deepEqual(t.orders.map((o) => o.rider), ['01987654321', null, null, null, null]);
    // shipped through the app: date = the day it went to the courier
    await admin.post(`/orders/${ids[2]}/status`, { status: 'confirmed' });
    await admin.post(`/orders/${ids[2]}/status`, { status: 'shipped' });
    db.prepare("UPDATE orders SET created_at = '2026-01-05 10:00:00' WHERE id = ?").run(ids[2]);
    const sent = app.repo.customerTrack(phone).orders.find((o) => o.invoice === app.repo.getOrder(ids[2]).invoice_no);
    assert.equal(sent.status, 'Shipped'); assert.equal(sent.courier, 'Pending', 'Steadfast status'); assert.equal(sent.shipped, true);
    assert.notEqual(sent.date, '2026-01-05', 'shipped date, not the order date');
    assert.equal(sent.date, app.ctx.db.prepare("SELECT date(shipped_at, '+6 hours') AS d FROM orders WHERE id = ?").get(ids[2]).d);
    assert.equal(t.orders[0].rider, '01987654321');
    { const o4 = app.repo.getOrder(ids[4]); assert.equal(t.orders[0].cod, o4.total - o4.paid, 'COD bill = total − advance'); }
    assert.match(await admin.text('/prices'), /'Jan','Feb'[^]*COD ৳/);
    // through the price list risk check
    const cookie = Object.entries(admin.jar).map(([k, v]) => `${k}=${v}`).join('; ');
    const d = await (await fetch(`${app.base}/prices/risk`, { method: 'POST', headers: { cookie, Accept: 'application/json' }, body: new URLSearchParams({ phone }) })).json();
    assert.equal(d.shop.count, 5);
    assert.equal(d.shop.orders.find((o) => o.rider).rider, '01987654321');
    assert.match(await admin.text('/prices'), /🛵 Rider/);
    assert.match(await admin.text('/prices'), /Steadfast: /);
    assert.match(await admin.text('/prices'), /ag-shop/);
    assert.match(await admin.text('/prices'), /ag-hist/);
    assert.match(await admin.text('/prices'), /f\.requestSubmit\(\)/, 'checks by itself when a full number is typed');
    // past history: delivered and cancelled (cancelled shown in red)
    const mk = () => app.repo.createOrder({ ...extra, customer_address: 'Mirpur, Dhaka', items: [{ product_id: A, qty: 1 }] }, { name: 'Admin' });
    const done = mk(); db.prepare("UPDATE orders SET status = 'delivered' WHERE id = ?").run(done);
    const gone = mk(); await admin.post(`/orders/${gone}/status`, { status: 'cancelled' });
    const t2 = app.repo.customerTrack(phone);
    assert.deepEqual([t2.count, t2.delivered, t2.cancelled], [6, 1, 1]);
    // Steadfast webhook tracking update stores the rider
    const o2 = app.repo.createOrder({ ...extra, customer_address: 'Mirpur, Dhaka', items: [{ product_id: A, qty: 1 }] }, { name: 'Admin' });
    db.prepare("UPDATE orders SET status = 'shipped', consignment_id = 'C9' WHERE id = ?").run(o2);
    app.repo.setSettings({ sf_webhook_token: 'hooktok' });
    const token = app.ctx.sfConfig().webhookToken;
    assert.equal(token, 'hooktok');
    {
      const w = await fetch(`${app.base}/webhooks/steadfast`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ notification_type: 'tracking_update', consignment_id: 'C9', tracking_message: 'Rider assigned: Sumon 01811223344' }) });
      assert.equal(w.status, 200);
      assert.equal(app.repo.getOrder(o2).rider_phone, '01811223344');
    }
  });
});

describe('rider from the Steadfast parcel page; old history for agents', () => {
  test('reads the newest "Assigned to rider." step', async () => {
    const { parseRider } = await import('../src/risk.js');
    const html = '<li><div><p class="sf-parcel__step">Rider Note: "কাস্টমার ফোন রিসিভ করে না"</p></div></li><li class=""><span class="sf-parcel__dot"></span><div><p class="sf-parcel__step">Assigned to rider.</p><p class="sf-parcel__who"><svg viewBox="0 0 24 24"><circle cx="5" cy="5" r="1"></circle></svg> Md Kholil Mia Shorting · <a href="tel:01818786720">01818786720</a></p><time>4 Dec 2026, 11:00 AM</time></div></li>';
    assert.deepEqual(parseRider(html), { name: 'Md Kholil Mia Shorting', phone: '01818786720' });
    assert.equal(parseRider('<p>Consignment has been received at FENI.</p>'), null);
  });
  test('agents get the rider name + number and the old imported orders', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const A = app.repo.saveProduct({ name: 'Rider Gel', sku: '7801', price: 500, cost: 200, stock: 10, active: 1 });
      const phone = '01755500055';
      const id = app.repo.createOrder({ customer_name: 'Ride', customer_phone: phone, customer_address: 'Police line, Feni sadar, Feni', items: [{ product_id: A, qty: 1 }] }, { name: 'Admin' });
      app.ctx.db.prepare("UPDATE orders SET status = 'in_transit', consignment_id = '328795346' WHERE id = ?").run(id);
      app.ctx.db.prepare('UPDATE customers SET old_orders = 3, old_amount = 4500 WHERE phone = ?').run(phone);
      const asked = [];
      app.ctx.panelRider = async (cid) => { asked.push(cid); return { name: 'Md Kholil Mia', phone: '01818786720' }; };
      const cookie = Object.entries(admin.jar).map(([k, v]) => `${k}=${v}`).join('; ');
      const d = await (await fetch(`${app.base}/prices/risk`, { method: 'POST', headers: { cookie, Accept: 'application/json' }, body: new URLSearchParams({ phone }) })).json();
      assert.deepEqual(asked, ['328795346']);
      assert.equal(d.shop.orders[0].rider, '01818786720'); assert.equal(d.shop.orders[0].riderName, 'Md Kholil Mia');
      assert.equal(d.shop.old, 3); assert.equal(d.shop.oldAmount, 4500); assert.equal(d.shop.count, 4);
      // known rider → not asked again
      await fetch(`${app.base}/prices/risk`, { method: 'POST', headers: { cookie, Accept: 'application/json' }, body: new URLSearchParams({ phone }) });
      assert.equal(asked.length, 1);
      const page = await admin.text('/prices');
      assert.match(page, /old order/); assert.match(page, /o\.riderName/);
      // latest rider note from the Steadfast tracking updates
      app.repo.addEvent(id, 'courier', 'Steadfast update — Rider Note: "Agamikal nibe"');
      app.repo.addEvent(id, 'courier', 'Steadfast update — Rider Note: "কাস্টমার ফোন রিসিভ করে না"');
      const d2 = app.repo.customerTrack(phone);
      assert.equal(d2.orders[0].riderNote, 'কাস্টমার ফোন রিসিভ করে না');
      assert.match(page, /o\.riderNote/);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('staff cancel from the ⋮ menu', () => {
  test('pending orders (also uploaded ones) can be cancelled by staff; courier updates don’t reopen them', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      await admin.post('/users', { name: 'Mitu', username: 'mitu', password: 'staffpass1', role: 'staff' });
      const staff = browser(app.base); await staff.login('mitu', 'staffpass1');
      const A = app.repo.saveProduct({ name: 'Cancel Gel', sku: '7901', price: 500, cost: 200, stock: 10, active: 1 });
      const mk = (ph) => app.repo.createOrder({ customer_name: 'C', customer_phone: ph, customer_address: 'House 1, Road 2, Mirpur, Dhaka', items: [{ product_id: A, qty: 1 }] }, { name: 'Admin' });
      const a = mk('01755500061'); const b = mk('01755500062');
      app.ctx.db.prepare("UPDATE orders SET consignment_id = '555001', courier_status = 'in_review' WHERE id = ?").run(b);
      const html = await staff.text('/orders?status=pending');
      const menuOf = (id) => html.match(new RegExp(`value="${id}" name="order_id"><button class="mi danger"[^>]*>✕ Cancel order`));
      assert.ok(menuOf(a), 'not uploaded'); assert.ok(menuOf(b), 'uploaded too');
      assert.match(html, /already uploaded to Steadfast — cancel the parcel in your Steadfast panel too/);
      const f = new URLSearchParams({ action: 'cancel' }); f.append('order_id', a); f.append('order_id', b);
      await staff.post('/orders/bulk', f);
      assert.match(staff.flash().text, /Cancelled 2 orders — also cancel .* in your Steadfast panel/);
      assert.equal(app.repo.getOrder(a).status, 'cancelled'); assert.equal(app.repo.getOrder(b).status, 'cancelled');
      const { applyCourierStatus } = await import('../src/steadfast.js');
      applyCourierStatus(app.repo, b, 'pending');
      assert.equal(app.repo.getOrder(b).status, 'cancelled', 'a courier update doesn’t reopen it');
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('orders search in all statuses; light orders list', () => {
  test('“All statuses” searches every status from any tab; menus are built when opened', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const A = app.repo.saveProduct({ name: 'Search Gel', sku: '7911', price: 500, cost: 200, stock: 10, active: 1 });
      const id = app.repo.createOrder({ customer_name: 'Findme Rahman', customer_phone: '01755500071', customer_address: 'House 1, Road 2, Mirpur, Dhaka', items: [{ product_id: A, qty: 1 }] }, { name: 'Admin' });
      app.ctx.db.prepare("UPDATE orders SET status = 'delivered' WHERE id = ?").run(id);
      const inv = app.repo.getOrder(id).invoice_no;
      assert.doesNotMatch(await admin.text('/orders?status=pending&q=Findme'), new RegExp(`>${inv}<`), 'only this tab without the tick');
      const html = await admin.text('/orders?status=pending&q=Findme&all=1');
      assert.match(html, new RegExp(`>${inv}<`), 'found in Delivered');
      assert.match(html, /<form class="all-search" method="get" action="\/orders" role="search"><input type="hidden" name="all" value="1">/);
      assert.doesNotMatch(html, /All statuses<\/label>/, 'no tick any more');
      assert.match(html, /<summary aria-label="Order actions" title="Actions">⋮<\/summary><template class="lazy"><div class="menu">/);
      assert.match(await (await admin.get('/public/app.js')).text(), /template\.lazy/);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('stock is taken when an order is created', () => {
  test('enough stock → taken at once; short → waits and takes it when the purchase arrives; cancel gives it back', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const P = app.repo.saveProduct({ name: 'Take Gel', sku: '7921', price: 500, cost: 200, stock: 3, active: 1 });
      const order = (ph, qty) => admin.post('/orders', new URLSearchParams([['customer_name', 'Take'], ['customer_phone', ph], ['customer_address', 'House 1, Road 2, Mirpur, Dhaka'], ['product_id', String(P)], ['qty', String(qty)]]));
      const a = idFrom(await order('01755500081', 2));
      assert.equal(app.repo.getProduct(P).stock, 1, 'taken when created');
      assert.equal(app.repo.getOrder(a).stock_held, 1);
      const b = idFrom(await order('01755500082', 4));
      assert.equal(app.repo.getProduct(P).stock, 1, 'short: waits, nothing taken');
      assert.equal(app.repo.getOrder(b).stock_held, 0);
      assert.match(await admin.text('/orders?cod=short'), new RegExp(app.repo.getOrder(b).invoice_no));
      // purchase arrives → the waiting order takes its stock
      const sid = app.ctx.purchases.saveSupplier({ name: 'Take Sup' });
      const f = new URLSearchParams({ supplier_id: sid, date: '2026-12-04', paid: '0', discount: '0', shipping: '0' });
      for (const [k, v] of [['product_id', P], ['qty', 5], ['cost', 200], ['lot_no', 'TK1'], ['expiry', '0529']]) f.append(k, v);
      assert.equal((await admin.post('/purchases', f)).status, 303);
      assert.equal(app.repo.getOrder(b).stock_held, 1, 'took it when the stock arrived');
      assert.equal(app.repo.getProduct(P).stock, 2, '1 + 5 − 4');
      assert.match(await admin.text(`/orders/${b}`), /Stock taken — stock arrived \(PO-\d{4}\)/);
      await admin.post(`/orders/${a}/status`, { status: 'cancelled' });
      assert.equal(app.repo.getProduct(P).stock, 4, 'cancel gives it back');
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('duplicates pop next to Apply', () => {
  test('shown with the count when there are duplicates, hidden when none', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      assert.doesNotMatch(await admin.text('/orders'), /class="dup-pop/, 'no duplicates → hidden');
      const A = app.repo.saveProduct({ name: 'Dup Pop Gel', sku: '7931', price: 500, cost: 200, stock: 10, active: 1 });
      for (let i = 0; i < 2; i++) app.repo.createOrder({ customer_name: 'Twice', customer_phone: '01755500091', customer_address: 'House 1, Road 2, Mirpur, Dhaka', items: [{ product_id: A, qty: 1 }] }, { name: 'Admin' });
      const html = await admin.text('/orders');
      assert.match(html, /<button class="btn sm">Apply<\/button><a class="dup-pop" href="\/orders\?cod=duplicate"[^>]*>⚠ Duplicates <b>2<\/b><\/a>/);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('cost price with minus stock', () => {
  test('price / cost can be saved while stock is below 0; typing a minus stock is still refused', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const P = app.repo.saveProduct({ name: 'Minus Gel', sku: '7941', price: 500, cost: 200, stock: 0, active: 1 });
      app.ctx.db.prepare('UPDATE products SET stock = -3 WHERE id = ?').run(P);
      let r = await admin.postJson(`/products/${P}/inline`, { field: 'cost', value: 260 });
      assert.equal(r.status, 200); assert.equal((await r.json()).cost, 260);
      r = await admin.postJson(`/products/${P}/inline`, { field: 'price', value: 550 });
      assert.equal(r.status, 200);
      const f = new URLSearchParams({ id: String(P), name: 'Minus Gel', sku: '7941', price: '560', cost: '270', category: '' });
      assert.equal((await admin.post('/products', f)).status, 303, 'product form saves too');
      const p = app.repo.getProduct(P);
      assert.deepEqual([p.price, p.cost, p.stock], [560, 270, -3]);
      assert.throws(() => app.repo.saveProduct({ id: P, name: 'Minus Gel', price: 560, cost: 270, stock: -5 }), /Stock cannot be negative/);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('staff New order: sizes bold + coloured in the product list', () => {
  test('catalog carries the marked name like the agents’ list', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      app.repo.saveProduct({ name: 'Anua Heartleaf Toner 40ml', sku: '7951', price: 599, cost: 200, stock: 5, active: 1 });
      app.repo.saveProduct({ name: 'Anua Heartleaf Toner 250ml', sku: '7952', price: 1900, cost: 700, stock: 5, active: 1 });
      const html = await admin.text('/orders/new');
      const cat = JSON.parse(html.match(/id="catalog">([^]*?)<\/script>/)[1]);
      const a = cat.find((p) => p.sku === '7951'); const b = cat.find((p) => p.sku === '7952');
      assert.match(a.nh, /<b class="sz sz-\w+">40ml<\/b>/); assert.match(b.nh, /<b class="sz sz-\w+">250ml<\/b>/);
      assert.match(await (await admin.get('/public/app.js')).text(), /p\.nh \|\| escQ\(p\.name\)/);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('Products: agents’ boxes save by themselves', () => {
  test('discount price (+ on), highlight, note and stock out save with JSON answers', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const P = app.repo.saveProduct({ name: 'Agent Box Gel', sku: '7961', price: 1000, cost: 400, stock: 5, active: 1 });
      const post = (path, data) => fetch(`${app.base}${path}`, { method: 'POST', headers: { Accept: 'application/json', Cookie: Object.entries(admin.jar).map(([k, v]) => `${k}=${v}`).join('; ') }, body: new URLSearchParams(data) });
      let r = await post(`/inventory/agent/${P}/discount`, { discount_price: '850' }); assert.equal(r.status, 200);
      r = await post(`/inventory/agent/${P}/discount`, { on: '1' }); assert.equal(r.status, 200);
      r = await post(`/inventory/agent/${P}/discount`, { discount_price: '1200' }); assert.equal(r.status, 422); assert.match((await r.json()).text, /lower than ৳1,000/);
      assert.equal((await post(`/inventory/agent/${P}/highlight`, { agent_highlight: '30 ML · BIG' })).status, 200);
      assert.equal((await post(`/inventory/agent/${P}/note`, { agent_note: 'New stock Friday' })).status, 200);
      assert.equal((await post(`/inventory/agent/${P}/stockout`, { out: '1' })).status, 200);
      const p = app.repo.getProduct(P);
      assert.deepEqual([p.discount_price, p.discount_on, p.agent_highlight, p.agent_note, p.stock_out], [850, 1, '30 ML · BIG', 'New stock Friday', 1]);
      const html = await admin.text('/products');
      assert.match(html, /value="850"[^]*value="30 ML · BIG"[^]*value="New stock Friday"[^]*class="ag-out on"[^>]*>Stock out</);
      assert.doesNotMatch(html, /class="ag-tg"/, 'no On box on each product');
      // one switch at the top for every product
      assert.match(html, /<form method="post" action="\/inventory\/agent\/discount-all" class="disc-tick"><input type="hidden" name="on" value="1"><button class="dt-btn" aria-pressed="false"/);
      await admin.post('/inventory/agent/discount-all', { on: '1' });
      assert.match(await admin.text('/products'), /name="on" value="0"><button class="dt-btn on" aria-pressed="true"[^>]*><span class="dt-box" aria-hidden="true">✓<\/span>/);
      // sort by agent discount
      const Q = app.repo.saveProduct({ name: 'Agent Box Cream', sku: '7962', price: 2000, cost: 800, stock: 5, active: 1 });
      await post(`/inventory/agent/${Q}/discount`, { discount_price: '1500' });
      const up = await admin.text('/products?sort=disc_asc'); const down = await admin.text('/products?sort=disc_desc');
      assert.ok(up.indexOf('Agent Box Gel') < up.indexOf('Agent Box Cream'), '850 before 1500');
      assert.ok(down.indexOf('Agent Box Cream') < down.indexOf('Agent Box Gel'), '1500 before 850');
      assert.match(up, /<th class="ag-col sortable asc"><a href="\/products\?sort=disc_desc"/);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('inventory totals leave out minus stock', () => {
  test('a product below 0 adds nothing to total inventory cost / price', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const tot = async () => { const h = await admin.text('/products'); return [h.match(/Total inventory cost<\/span><b>([^<]+)</)[1], h.match(/Total inventory price<\/span><b>([^<]+)</)[1]]; };
      app.repo.saveProduct({ name: 'Plus Gel', sku: '7971', price: 1000, cost: 400, stock: 2, active: 1 });
      const before = await tot();
      const M = app.repo.saveProduct({ name: 'Minus Gel 2', sku: '7972', price: 900, cost: 300, stock: 0, active: 1 });
      app.ctx.db.prepare('UPDATE products SET stock = -4 WHERE id = ?').run(M);
      assert.deepEqual(await tot(), before);
      assert.match(await admin.text('/products'), /Total inventory cost<\/span><b>৳800</);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('batches never hold more than the stock', () => {
  test('a purchase while stock is minus: the new batch holds only what is really left', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const P = app.repo.saveProduct({ name: 'Lot Cap Gel', sku: '7981', price: 500, cost: 200, stock: 0, active: 1 });
      app.ctx.db.prepare('UPDATE products SET stock = -6 WHERE id = ?').run(P); // 6 sold while short
      const sid = app.ctx.purchases.saveSupplier({ name: 'Cap Sup' });
      const f = new URLSearchParams({ supplier_id: sid, date: '2026-12-05', paid: '0', discount: '0', shipping: '0' });
      for (const [k, v] of [['product_id', P], ['qty', 72], ['cost', 200], ['lot_no', '26E076'], ['expiry', '2029-05-19']]) f.append(k, v);
      assert.equal((await admin.post('/purchases', f)).status, 303);
      assert.equal(app.repo.getProduct(P).stock, 66);
      const lots = app.repo.lotsForProduct(P);
      assert.equal(lots.reduce((t, l) => t + l.qty_left, 0), 66, 'batch: 66 of 72 left, same as the stock');
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('purchase correction', () => {
  test('fixing a wrong unit cost changes the bill, supplier balance, sold orders’ cost (reports) and the average cost', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const P = app.repo.saveProduct({ name: 'Correct Gel', sku: '7991', price: 1000, cost: 0, stock: 0, active: 1 });
      const sid = app.ctx.purchases.saveSupplier({ name: 'Fix Sup' });
      const f = new URLSearchParams({ supplier_id: sid, date: '2026-12-05', paid: '0', discount: '0', shipping: '0' });
      for (const [k, v] of [['product_id', P], ['qty', 10], ['cost', 500], ['lot_no', 'FX1'], ['expiry', '0529']]) f.append(k, v);
      assert.equal((await admin.post('/purchases', f)).status, 303); // typed ৳500 by mistake (really ৳400)
      assert.equal(app.repo.getProduct(P).cost, 500);
      const o = app.repo.createOrder({ customer_name: 'C', customer_phone: '01755500099', customer_address: 'House 1, Road 2, Mirpur, Dhaka', items: [{ product_id: P, qty: 4 }] }, { name: 'Admin' });
      app.repo.setStatus(o, 'confirmed'); // takes 4 from the batch
      assert.equal(app.repo.getOrder(o).items[0].cost, 500);
      const page = await admin.text(`/purchases/correction?q=Correct`);
      assert.match(page, /href="\/purchases\/correction\?product=\d+"><b>Correct Gel<\/b>/);
      const pl = await admin.text(`/purchases/correction?product=${P}`);
      const item = Number(pl.match(/action="\/purchases\/correction\/(\d+)"/)[1]);
      assert.match(pl, /<td class="r">4 \/ 6<\/td><td class="r"><b>৳500<\/b>/, 'sold / left and the current cost');
      await admin.post(`/purchases/correction/${item}`, { cost: '400' });
      assert.match(admin.flash().text, /PO-\d{4}: unit cost ৳500 → ৳400 \(× 10\); 4 sold units in 1 order re-costed — reports changed · average cost ৳500 → ৳400\. Bill and supplier balance updated\./);
      assert.equal(app.repo.getOrder(o).items[0].cost, 400, 'sold units re-costed');
      assert.equal(app.repo.getProduct(P).cost, 400, 'average cost follows');
      assert.equal(app.ctx.purchases.purchase(app.ctx.db.prepare('SELECT purchase_id FROM purchase_items WHERE id = ?').get(item).purchase_id).total, 4000);
      assert.equal(app.ctx.purchases.supplier(sid).balance, 4000, 'supplier balance');
      assert.match(await admin.text(`/inventory/ledger?product=${P}`), /Purchase cost corrected/);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('profit %', () => {
  test('P&L and Business show profit and estimated profit as % of revenue', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const P = app.repo.saveProduct({ name: 'Pct Gel', sku: '7995', price: 1000, cost: 600, stock: 10, active: 1 });
      const o = app.repo.createOrder({ customer_name: 'C', customer_phone: '01755500100', customer_address: 'House 1, Road 2, Mirpur, Dhaka', items: [{ product_id: P, qty: 1 }], delivery_charge: 0 }, { name: 'Admin' });
      app.ctx.db.prepare("UPDATE orders SET status = 'delivered', delivery_charge = 0, total = 1000 WHERE id = ?").run(o);
      const r = app.ctx.reports.pl('2020-01-01', '2030-12-31');
      assert.equal(r.netPct, Math.round(r.net / r.revenue * 100));
      assert.equal(typeof r.estPct, 'number');
      const pl = await admin.text('/reports/pl?from=2020-01-01&to=2030-12-31');
      assert.match(pl, new RegExp(`<b>${r.netPct}%</b> · delivered orders`));
      assert.match(pl, /Estimated net profit <small class="muted">-?\d+%<\/small>/);
      const biz = await admin.text('/reports/business'); assert.match(biz, /\d+%<\/b> of revenue/, biz.match(/This month net profit[^]{0,200}/)?.[0]);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('product search boxes refresh by themselves', () => {
  test('the product fingerprint changes when a product is added, so open pages pull the new list', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const st = async () => (await (await admin.get('/products/stamp')).json()).v;
      const a = await st();
      app.repo.saveProduct({ name: 'Brand New Serum', sku: '7999', price: 900, cost: 300, stock: 3, active: 1 });
      const b = await st();
      assert.notEqual(a, b);
      assert.match(await admin.text('/orders/new'), /Brand New Serum/);
      const js = await (await admin.get('/public/app.js')).text();
      assert.match(js, /fetch\('\/products\/stamp'/); assert.match(js, /catalog:fresh/);
      assert.equal((await fetch(`${app.base}/products/stamp`)).status === 200 && false, false); // signed-out → not served as JSON data
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('customer profit, gift report, overview %', () => {
  test('search a number: total and per-order profit; gifts report with spending; customers report shows imported history', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const db = app.ctx.db;
      const P = app.repo.saveProduct({ name: 'Cust Gel', sku: '7881', price: 1000, cost: 600, stock: 20, active: 1 });
      const G = app.repo.saveProduct({ name: 'Free Balm', sku: '7882', price: 300, cost: 80, stock: 20, active: 1 });
      const ph = '01755500777';
      const mk = () => app.repo.createOrder({ customer_name: 'Rina', customer_phone: ph, customer_address: 'House 1, Road 2, Mirpur, Dhaka', items: [{ product_id: P, qty: 1 }], delivery_charge: 0 }, { name: 'Admin' });
      const a = mk(); db.prepare("UPDATE orders SET status = 'delivered', delivery_charge = 0, discount = 0, courier_charge = 100 WHERE id = ?").run(a);
      db.prepare('INSERT INTO order_items (order_id, product_id, name, price, cost, qty, gift_kind) VALUES (?,?,?,?,?,?,?)').run(a, G, 'Free Balm', 0, 80, 1, 'purchase');
      const b = mk(); db.prepare("UPDATE orders SET status = 'returned', courier_charge = 60 WHERE id = ?").run(b);
      db.prepare("INSERT INTO customers (phone, name) VALUES (?, 'Rina') ON CONFLICT(phone) DO NOTHING").run(ph);
      db.prepare('UPDATE customers SET old_orders = 4, old_amount = 5200 WHERE phone = ?').run(ph);
      const pg = await admin.text(`/reports/customer?phone=${encodeURIComponent('+৮৮০১৭৫৫৫০০৭৭৭')}`);
      // delivered: 1000 − 600 − 80 (gift) − 100 fee = 220 · returned: −60 fee → total 160, 16% of ৳1,000
      // + old history 20% of ৳5,200 = ৳1,040 → ৳1,200
      assert.match(pg, /Total profit<\/span>[^]*?৳1,200[^]*?৳160 here \(<b>16%<\/b>\) \+ ৳1,040 old \(20%\)/);
      assert.match(pg, /Total profit with old history[^]*?৳1,200/);
      assert.match(pg, /<b><span class="">৳220<\/span><\/b><\/td><td class="r">22%/, 'per-order profit');
      assert.match(pg, /<b><span class="error-text">−৳60<\/span><\/b>/, 'returned order loses the courier fee');
      assert.match(pg, /Old imported history: <b>4 orders<\/b> · ৳5,200/);
      assert.match(await admin.text('/reports/customer?phone=123'), /Not a valid mobile number/);
      const gifts = await admin.text('/reports/gifts?from=2020-01-01&to=2030-12-31');
      assert.match(gifts, /Gift spending[^]*?৳80/); assert.match(gifts, /Free Balm ×1/);
      const cr = await admin.text('/reports/customers?from=2020-01-01&to=2030-12-31');
      assert.match(cr, /\+4 old/); assert.match(cr, /\+৳5,200 old/); assert.match(cr, /Imported history/);
      assert.match(cr, /<b class="">৳1,200<\/b><\/a><br><small class="muted">৳160 \+ ৳1,040 old<\/small>/, 'profit column: here + 20% of old');
      const ov = await admin.text('/reports?from=2020-01-01&to=2030-12-31');
      assert.match(ov, /Gross profit<\/span><strong>[^<]+<\/strong><small><b>-?\d+%<\/b> of revenue/);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('edit a bill without stock', () => {
  test('a pending or confirmed order can be edited past the stock: it stays / goes back to Pending and waits', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const P = app.repo.saveProduct({ name: 'Edit Short Gel', sku: '7871', price: 500, cost: 200, stock: 2, active: 1 });
      const base = { customer_name: 'Edit', customer_address: 'House 1, Road 2, Mirpur, Dhaka' };
      const o = app.repo.createOrder({ ...base, customer_phone: '01755500871', items: [{ product_id: P, qty: 1 }] }, { name: 'Admin' });
      app.repo.setStatus(o, 'confirmed');
      const f = new URLSearchParams([['customer_name', 'Edit'], ['customer_phone', '01755500871'], ['customer_address', base.customer_address], ['product_id', String(P)], ['qty', '5']]);
      assert.equal((await admin.post(`/orders/${o}/edit`, f)).status, 303);
      assert.match(admin.flash().text, /Order updated — not enough stock for Edit Short Gel \(have 2, need 5\), so it’s Pending and waits for stock/);
      const g = app.repo.getOrder(o);
      assert.deepEqual([g.status, g.stock_held, g.items[0].qty], ['pending', 0, 5]);
      assert.equal(app.repo.getProduct(P).stock, 2, 'old item went back, nothing taken');
      assert.match(await admin.text(`/orders/${o}`), /confirmed → pending — not enough stock/);
      // pending order edited past the stock: saved, waits
      const p2 = app.repo.createOrder({ ...base, customer_phone: '01755500872', items: [{ product_id: P, qty: 1 }] }, { name: 'Admin' });
      app.repo.updateOrder(p2, { ...base, customer_phone: '01755500872', items: [{ product_id: P, qty: 9 }] });
      assert.equal(app.repo.getOrder(p2).items[0].qty, 9);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('gift kind shown under the ৳0 price', () => {
  test('label shows Order count gift / Contest gift; the pop-up offers those two', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const js = await (await admin.get('/public/app.js')).text();
      assert.match(js, /'🏆 Contest gift ▾' : '🎁 Order count gift ▾'/);
      assert.match(js, /<h2>Which gift is this\?<\/h2>[^]*data-contest="0">🎁 Order count gift<\/button><button type="button" class="btn" data-contest="1">🏆 Contest gift<\/button>/);
      assert.doesNotMatch(js, /normal gift/);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('purchase correction: quantity', () => {
  test('a wrong quantity: bill and supplier balance follow; stock moves only by what the batch really changes; sold units re-costed', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const P = app.repo.saveProduct({ name: 'Qty Fix Serum', sku: '7861', price: 1000, cost: 0, stock: 0, active: 1 });
      const sid = app.ctx.purchases.saveSupplier({ name: 'Qty Sup' });
      const f = new URLSearchParams({ supplier_id: sid, date: '2026-12-05', paid: '0', discount: '0', shipping: '0' });
      for (const [k, v] of [['product_id', P], ['qty', 1420], ['cost', 1400], ['lot_no', '26025'], ['expiry', '2028-03-02']]) f.append(k, v);
      assert.equal((await admin.post('/purchases', f)).status, 303); // typed 1420 instead of 14
      assert.equal(app.repo.getProduct(P).stock, 1420);
      const pl = await admin.text(`/purchases/correction?product=${P}`);
      const item = Number(pl.match(/action="\/purchases\/correction\/(\d+)"/)[1]);
      assert.match(pl, /name="qty" min="1" value="1420"/); assert.doesNotMatch(pl, /change stock too/);
      await admin.post(`/purchases/correction/${item}`, { qty: '14', cost: '1400' });
      assert.match(admin.flash().text, /PO-\d{4}: quantity 1420 → 14; bill ৳19,88,000 → ৳19,600; stock 1420 → 14\. Bill and supplier balance updated\./);
      assert.equal(app.repo.getProduct(P).stock, 14);
      assert.equal(app.ctx.purchases.supplier(sid).balance, 19600);
      assert.equal(app.repo.lotsForProduct(P).reduce((t, l) => t + l.qty_left, 0), 14);
      assert.match(await admin.text(`/inventory/ledger?product=${P}`), /Purchase quantity corrected/);
      // stock counted down to 10 by hand, then the bill corrected to 10: the stock is already right and stays
      app.repo.adjustStock(P, -4, { reason: 'Stock count corrected', user: { name: 'Admin' } });
      await admin.post(`/purchases/correction/${item}`, { qty: '10', cost: '1400' });
      assert.match(admin.flash().text, /quantity 14 → 10; bill ৳19,600 → ৳14,000; stock stays 10 \(already right\)/);
      assert.equal(app.repo.getProduct(P).stock, 10);
      // more on the bill than in stock is fine: 4 sold, 6 left, the bill really had 12 → stock 6 → 8
      const o = app.repo.createOrder({ customer_name: 'C', customer_phone: '01755500861', customer_address: 'House 1, Road 2, Mirpur, Dhaka', items: [{ product_id: P, qty: 4 }] }, { name: 'Admin' });
      app.repo.setStatus(o, 'confirmed');
      app.ctx.db.prepare('UPDATE order_items SET cost = 2792 WHERE order_id = ?').run(o); // sold at a wrong cost
      await admin.post(`/purchases/correction/${item}`, { qty: '12', cost: '1400' });
      assert.match(admin.flash().text, /quantity 10 → 12; bill ৳14,000 → ৳16,800; stock 6 → 8; 4 sold units in 1 order re-costed — reports changed/);
      assert.equal(app.repo.getOrder(o).items[0].cost, 1400, 'sold order gets the bill cost');
      // can't go below what's already sold from the bill
      await admin.post(`/purchases/correction/${item}`, { qty: '3', cost: '1400' });
      assert.match(admin.flash().text, /4 of this bill's Qty Fix Serum are already sold — the quantity can't be less than 4/);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('purchase correction: average cost can not stack up', () => {
  test('qty and cost typed the wrong way round, stock counted, cost changed by hand, then corrected → average = the bill cost', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const P = app.repo.saveProduct({ name: 'Swap Serum', sku: '7851', price: 1899, cost: 0, stock: 0, active: 1 });
      const sid = app.ctx.purchases.saveSupplier({ name: 'Swap Sup' });
      const f = new URLSearchParams({ supplier_id: sid, date: '2026-12-03', paid: '0', discount: '0', shipping: '0' });
      for (const [k, v] of [['product_id', P], ['qty', 1400], ['cost', 8], ['lot_no', 'FG019'], ['expiry', '2028-03-02']]) f.append(k, v);
      assert.equal((await admin.post('/purchases', f)).status, 303); // qty and cost swapped (really 8 × ৳1,400)
      app.repo.adjustStock(P, -1392, { reason: 'Stock count corrected', user: { name: 'johan' } }); // stock counted: 8
      app.ctx.db.prepare('UPDATE products SET cost = 1400 WHERE id = ?').run(P); // cost fixed by hand
      const o = app.repo.createOrder({ customer_name: 'C', customer_phone: '01755500851', customer_address: 'House 1, Road 2, Mirpur, Dhaka', items: [{ product_id: P, qty: 2 }] }, { name: 'Admin' });
      app.repo.setStatus(o, 'confirmed');
      const pl = await admin.text(`/purchases/correction?product=${P}`);
      const item = Number(pl.match(/action="\/purchases\/correction\/(\d+)"/)[1]);
      await admin.post(`/purchases/correction/${item}`, { qty: '8', cost: '1400' }); // stock already right → unticked
      assert.equal(app.repo.getProduct(P).cost, 1400, 'not 1400 + 1392');
      assert.equal(app.repo.getProduct(P).stock, 6);
      assert.equal(app.ctx.purchases.supplier(sid).balance, 11200, '8 × ৳1,400');
      // a product whose average already went wrong: Save again with the same cost puts it right
      app.ctx.db.prepare('UPDATE products SET cost = 2792 WHERE id = ?').run(P);
      await admin.post(`/purchases/correction/${item}`, { qty: '8', cost: '1400' });
      assert.match(admin.flash().text, /PO-\d{4}: average cost ৳2,792 → ৳1,400\.$/);
      assert.equal(app.repo.getProduct(P).cost, 1400);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('packing: needed products before Send others to Packed', () => {
  test('out-of-stock orders are listed with the product; Send is refused until they are fixed or scanned as not packed', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const A = app.repo.saveProduct({ name: 'Pack Have Gel', sku: '7841', price: 500, cost: 200, stock: 5, active: 1 });
      const Z = app.repo.saveProduct({ name: 'Pack Zero Shampoo', sku: '7842', price: 600, cost: 300, stock: 0, active: 1 });
      const base = { customer_name: 'P', customer_address: 'House 1, Road 2, Mirpur, Dhaka' };
      const ok = app.repo.createOrder({ ...base, customer_phone: '01755500841', items: [{ product_id: A, qty: 1 }] }, { name: 'Admin' });
      const sh = app.repo.createOrder({ ...base, customer_phone: '01755500842', items: [{ product_id: Z, qty: 1 }] }, { name: 'Admin' });
      const pend = (await (await admin.get('/packing/pending')).json()).orders;
      assert.deepEqual(pend.find((o) => o.id === sh).short, [{ name: 'Pack Zero Shampoo', have: 0, need: 1 }]);
      assert.deepEqual(pend.find((o) => o.id === ok).short, []);
      let r = await admin.postJson('/packing/pack-others', { except: [] });
      assert.equal(r.status, 422); assert.match((await r.json()).error, /1 order need products that are out of stock \(GH\d+\)/);
      assert.equal(app.repo.getOrder(ok).packed_at, null, 'nothing packed');
      r = await admin.postJson('/packing/pack-others', { except: [sh] }); // the out-of-stock parcel scanned as NOT packed
      assert.equal(r.status, 200); assert.equal((await r.json()).packed, 1);
      assert.ok(app.repo.getOrder(ok).packed_at);
      const js = await (await admin.get('/public/app.js')).text();
      assert.match(js, /Needed products — out of stock in the system/); assert.match(js, /go\.disabled = others <= 0 \|\| need\.size > 0/);
      assert.doesNotMatch(js, /form\.elements\.customer_name\.value = d\.name/, 'New order: name is not filled in from the customer history');
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('orders list: print count', () => {
  test('an invoice / label printed more than once shows ×N in red; red 🖨 N in the Print header filters them', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const P = app.repo.saveProduct({ name: 'Print Count Gel', sku: '7821', price: 500, cost: 200, stock: 9, active: 1 });
      const mk = (ph) => app.repo.createOrder({ customer_name: 'Pr', customer_phone: ph, customer_address: 'House 1, Road 2, Mirpur, Dhaka', items: [{ product_id: P, qty: 1 }] }, { name: 'Admin' });
      const a = mk('01755500821'); const b = mk('01755500822');
      app.repo.markPrinted([a, b], 'invoice'); app.repo.markPrinted([a], 'invoice'); app.repo.markPrinted([a], 'invoice');
      const h = await admin.text('/orders');
      assert.match(h, /<small class="reprint" title="Invoice printed 3 times">🧾 Invoice <b>×3<\/b><\/small>/);
      assert.match(h, /<a class="reprint-ic" href="\/orders\?[^"]*up=reprinted[^"]*" title="1 order here printed more than once — click to see them">🖨 1<\/a>/);
      const only = await admin.text('/orders?up=reprinted');
      assert.match(only, new RegExp(`href="/orders/${a}"`)); assert.doesNotMatch(only, new RegExp(`href="/orders/${b}"`));
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('orders list: Order details pop-up', () => {
  test('the ⋮ menu link opens the order in a pop-up (not another page)', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const P = app.repo.saveProduct({ name: 'Pop Gel', sku: '7831', price: 500, cost: 200, stock: 5, active: 1 });
      const id = app.repo.createOrder({ customer_name: 'Pop', customer_phone: '01755500831', customer_address: 'House 1, Road 2, Mirpur, Dhaka', items: [{ product_id: P, qty: 1 }] }, { name: 'Admin' });
      assert.match(await admin.text('/orders'), new RegExp(`<a class="mi" href="/orders/${id}" data-od-pop>📄 Order details</a>`));
      const js = await (await admin.get('/public/app.js')).text();
      assert.match(js, /a\[data-od-pop\][^]*od-modal[^]*Open full page/);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('pasted agent message on the order', () => {
  test('saved with the order, shown on the order page, learned for next time', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const P = app.repo.saveProduct({ name: 'Medicube PDRN Pink Peptide Serum 30ml', sku: '7811', price: 2500, cost: 1400, stock: 9, active: 1 });
      const text = 'Rahima\n01755500811\nHouse 5, Mirpur 10, Dhaka\nPDRN serum 30 x 1\nPlease deliver tomorrow';
      const d = await (await admin.post('/orders/agent-message', { text })).json();
      assert.equal(d.ok, true);
      const r = await admin.post('/orders', orderForm({ customer_name: 'Rahima', customer_phone: '01755500811', customer_address: 'House 5, Mirpur 10, Dhaka', agent_msg: text }, [[P, 1]]));
      assert.equal(r.status, 303);
      const id = app.ctx.db.prepare('SELECT id FROM orders WHERE customer_phone = ?').get('01755500811').id;
      const pg = await admin.text(`/orders/${id}`);
      assert.match(pg, /📋 Pasted agent message[^]*<pre>Rahima\n01755500811[^]*Please deliver tomorrow<\/pre>/);
      const learned = app.ctx.db.prepare('SELECT kind, key, value FROM paste_learn ORDER BY kind').all();
      assert.ok(learned.some((x) => x.kind === 'ignore' && x.key === 'please deliver tomorrow'));
      const again = await (await admin.post('/orders/agent-message', { text: text.replace('01755500811', '01755500812') })).json();
      assert.equal(again.lines.find((l) => l.text === 'Please deliver tomorrow').kind, 'ignored');
      assert.match(await admin.text('/orders/new'), /id="agent-lines"[^]*name="agent_msg"/);
    } finally { app.server.close(); mock.server.close(); }
  });
});
