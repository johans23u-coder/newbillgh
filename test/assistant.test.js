// 🤖 Shop Assistant: admin only, previews before any write, validation, purchase from a bill, photos, undo, budget.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startMock, startApp, browser } from './helpers.js';

// Fake OpenAI: replies come from a script; every request is kept so tests can inspect what the model was sent.
function fakeAi() {
  const ai = { script: [], requests: [] };
  ai.server = http.createServer((req, res) => {
    let body = ''; req.on('data', (c) => (body += c));
    req.on('end', () => {
      const b = JSON.parse(body || '{}'); ai.requests.push({ auth: req.headers.authorization, body: b });
      const next = ai.script.shift() || { content: 'ok' };
      const message = { role: 'assistant', content: next.content ?? null, ...(next.tools ? { tool_calls: next.tools.map(([name, args], i) => ({ id: `call_${ai.requests.length}_${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })) } : {}) };
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message }], usage: { prompt_tokens: 1000, completion_tokens: 200 } }));
    });
  });
  return ai;
}
const PNG = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString('base64')}`;

describe('Shop Assistant', () => {
  let mock; let app; let admin; let staff; let ai; let P; let Q;
  const say = (text, images = []) => admin.postJson('/assistant/send', { text, images });
  const act = (id, op, body = {}) => admin.postJson(`/assistant/actions/${id}/${op}`, body);
  const lastAction = () => app.ctx.db.prepare('SELECT * FROM assistant_actions ORDER BY id DESC LIMIT 1').get();

  before(async () => {
    mock = await startMock(); app = await startApp(mock);
    ai = fakeAi(); await new Promise((r) => ai.server.listen(0, '127.0.0.1', r));
    admin = browser(app.base); await admin.login('admin', 'secret123');
    await admin.post('/users', { name: 'Mina', username: 'mina', password: 'staffpass1', role: 'staff' });
    await admin.post('/users', { name: 'Raju', username: 'raju', password: 'managerpass1', role: 'manager' });
    staff = browser(app.base); await staff.login('mina', 'staffpass1');
    P = app.repo.saveProduct({ name: 'COSRX Snail Mucin 100ml', sku: '8809416470000', price: 1450, cost: 1100, stock: 10, active: 1, category: 'Serum' });
    Q = app.repo.saveProduct({ name: 'Anua Heartleaf Toner 250ml', sku: '8809640730000', price: 1800, cost: 1300, stock: 5, active: 1, category: 'Toner' });
    app.repo.saveProduct({ name: 'Anua Azelaic Serum 30ml', sku: '8809640730001', price: 1500, cost: 1000, stock: 5, active: 1, category: 'Serum' });
  });
  after(() => { app.server.close(); mock.server.close(); ai.server.close(); });

  test('admin only: page, API and menu; managers and staff can’t reach it', async () => {
    assert.match(await admin.text('/assistant'), /Shop Assistant/);
    assert.match(await admin.text('/orders'), /href="\/assistant"/);
    assert.match(await admin.text('/orders'), /class="ast-fab"/);
    const s = await staff.get('/assistant');
    assert.notEqual(s.status, 200);
    assert.doesNotMatch(await staff.text('/orders'), /href="\/assistant"/);
    assert.equal((await staff.postJson('/assistant/send', { text: 'hi' })).status, 403);
    const mgr = browser(app.base); await mgr.login('raju', 'managerpass1');
    assert.equal((await mgr.postJson('/assistant/send', { text: 'hi' })).status, 403);
    assert.notEqual((await mgr.get('/settings/assistant')).status, 200);
  });

  test('off until set up; settings keep the key on the server', async () => {
    let r = await say('hello');
    assert.equal(r.status, 422);
    assert.match((await r.json()).error, /turn it on/);
    await admin.post('/settings/assistant', { ai_on: '1', ai_key: 'sk-test-SECRET1234', ai_model: 'gpt-4o', ai_cap_usd: '10', ai_base: `http://127.0.0.1:${ai.server.address().port}` });
    const page = await admin.text('/settings/assistant');
    assert.doesNotMatch(page, /sk-test-SECRET1234/, 'key never sent back to the browser');
    assert.match(page, /saved: …1234/);
    assert.doesNotMatch(await admin.text('/assistant'), /SECRET/);
    // leaving the key empty keeps it
    await admin.post('/settings/assistant', { ai_on: '1', ai_key: '', ai_model: 'gpt-4o', ai_cap_usd: '10', ai_base: `http://127.0.0.1:${ai.server.address().port}` });
    ai.script.push({ content: 'Hi!' });
    r = await say('hello');
    assert.equal(r.status, 200);
    assert.equal(ai.requests.at(-1).auth, 'Bearer sk-test-SECRET1234');
    assert.match(ai.requests.at(-1).body.messages[0].content, /Garnish Hunt Shop Assistant/);
    assert.ok(ai.requests.at(-1).body.tools.some((t) => t.function.name === 'create_purchase'));
  });

  test('read tools answer straight away (search → reply)', async () => {
    ai.script.push({ tools: [['search_products', { query: 'Anua' }]] }, { content: 'Found 2 Anua products.' });
    const d = await (await say('show anua products')).json();
    assert.equal(d.reply, 'Found 2 Anua products.');
    const toolMsg = ai.requests.at(-1).body.messages.find((m) => m.role === 'tool');
    assert.match(toolMsg.content, /Anua Heartleaf Toner 250ml/);
    assert.match(toolMsg.content, /Anua Azelaic Serum 30ml/);
  });

  test('add product: preview only until Confirm; letter SKU refused; duplicate warning; undo', async () => {
    // letters in SKU → the tool returns an error to the model, no preview
    ai.script.push({ tools: [['add_product', { name: 'Test Cream 50ml', sku: 'ABC123', price: 900, cost: 500 }]] }, { content: 'SKU must be digits.' });
    await say('add test cream sku ABC123');
    assert.match(ai.requests.at(-1).body.messages.at(-1).content, /digits only/);
    assert.equal(app.repo.getProductBySku('ABC123'), undefined);
    // good one → preview card, nothing saved yet
    ai.script.push({ tools: [['add_product', { name: 'COSRX Snail Mucin 100ml Mini', sku: '8809416479999', price: 900, cost: 950, opening_stock: 4 }]] }, { content: 'Check the card.' });
    const d = await (await say('add cosrx mini')).json();
    assert.equal(d.cards.length, 1);
    assert.match(d.cards[0], /Confirm/);
    assert.match(d.cards[0], /price ৳900 is not above cost ৳950/, 'price ≤ cost warning');
    assert.match(d.cards[0], /Similar product already exists: #\d+ COSRX Snail Mucin 100ml/);
    assert.equal(app.repo.getProductBySku('8809416479999'), undefined, 'not saved before Confirm');
    const a = lastAction();
    // confirm → saved through saveProduct (opening stock in the ledger)
    const r = await (await act(a.id, 'confirm')).json();
    assert.ok(r.ok);
    const p = app.repo.getProductBySku('8809416479999');
    assert.equal(p.price, 900); assert.equal(p.stock, 4);
    assert.ok(app.ctx.db.prepare("SELECT 1 FROM stock_moves WHERE product_id = ? AND reason = 'Opening stock' AND delta = 4").get(p.id));
    assert.equal((await act(a.id, 'confirm')).status, 422, 'not twice');
    // undo → hidden (history kept)
    assert.ok((await (await act(a.id, 'undo')).json()).ok);
    assert.ok(app.repo.getProduct(p.id).deleted_at);
    // cancel
    ai.script.push({ tools: [['add_product', { name: 'Cancelled Gel', price: 300 }]] }, { content: 'ok' });
    await say('add gel');
    const c = lastAction();
    await act(c.id, 'cancel');
    assert.equal(lastAction().status, 'cancelled');
    assert.ok(!app.ctx.db.prepare("SELECT 1 FROM products WHERE name = 'Cancelled Gel'").get());
  });

  test('prices: single change with old → new, bulk % with second confirmation for big changes, undo', async () => {
    ai.script.push({ tools: [['update_product_fields', { product_id: P, fields: { price: 1350, discount_price: 1400 } }]] }, { content: 'ok' });
    const d = await (await say('set cosrx price 1350')).json();
    assert.match(d.cards[0], /৳1,450<\/td><td><b>৳1,350/);
    assert.match(d.cards[0], /discount price ৳1,400 is not below the price ৳1,350/);
    const a = lastAction();
    await act(a.id, 'confirm');
    assert.equal(app.repo.getProduct(P).price, 1350);
    assert.equal(app.repo.getProduct(P).stock, 10, 'stock untouched');
    assert.ok(app.ctx.db.prepare("SELECT 1 FROM stock_moves WHERE product_id = ? AND reason = 'Changed by Shop Assistant' AND note LIKE '%price ৳1,450 → ৳1,350%'").get(P), 'product history');
    await act(a.id, 'undo');
    assert.equal(app.repo.getProduct(P).price, 1450);
    // bulk +5% on Anua
    ai.script.push({ tools: [['bulk_update_prices', { field: 'price', mode: 'percent', value: 5, search: 'Anua', round_to: 10 }]] }, { content: 'ok' });
    await say('increase all anua by 5%');
    let b = lastAction();
    assert.equal(b.double_check, 0);
    await act(b.id, 'confirm');
    assert.equal(app.repo.getProduct(Q).price, 1890);
    // +50% → needs a second confirmation
    ai.script.push({ tools: [['bulk_update_prices', { field: 'price', mode: 'percent', value: 50, search: 'Anua' }]] }, { content: 'ok' });
    await say('anua +50%');
    b = lastAction();
    assert.equal(b.double_check, 1);
    const first = await (await act(b.id, 'confirm')).json();
    assert.ok(first.needSure);
    assert.equal(app.repo.getProduct(Q).price, 1890, 'not applied yet');
    await act(b.id, 'confirm', { sure: true });
    assert.equal(app.repo.getProduct(Q).price, 2835);
    await act(b.id, 'undo');
    assert.equal(app.repo.getProduct(Q).price, 1890);
  });

  test('purchase from a supplier bill: draft with matches, editable cells, totals check, then stock in', async () => {
    ai.script.push({ tools: [['create_purchase', { new_supplier: 'Seoul Beauty BD', date: '2026-12-01', ref_no: 'SB-77', bill_total: 30000,
      items: [{ name: 'COSRX Snail 100ml', barcode: '8809416470000', qty: 10, cost: 1050, lot_no: 'l23', expiry: '2028-01-31' }, { name: 'Anua Heartleaf Toner 250ml', qty: 12, cost: 1250 }] }]] }, { content: 'Draft ready.' });
    const d = await (await say('make purchase from this bill', [PNG])).json();
    const card = d.cards[0];
    assert.match(card, /Seoul Beauty BD/);
    assert.match(card, /→ COSRX Snail Mucin 100ml|value="8809416470000"/);
    assert.match(card, /Lines add up to ৳25,500 but the bill total is ৳30,000/);
    assert.match(card, /Every line needs a lot\/batch no\. and an expiry date/);
    const a = lastAction();
    // confirm without lot/expiry on line 2 → refused, nothing saved
    let r = await act(a.id, 'confirm');
    assert.equal(r.status, 422);
    assert.equal(app.repo.getProduct(P).stock, 10);
    // admin fills the cells
    r = await (await act(a.id, 'confirm', { edits: { items: [{}, { sku: '8809640730000', qty: '12', cost: '1250', lot_no: 'tn9', expiry: '2027-11-30' }] } })).json();
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(app.repo.getProduct(P).stock, 20);
    assert.equal(app.repo.getProduct(Q).stock, 17);
    assert.ok(app.ctx.db.prepare("SELECT 1 FROM lots WHERE product_id = ? AND lot_no = 'TN9' AND expiry = '2027-11-30'").get(Q));
    assert.ok(app.ctx.db.prepare("SELECT 1 FROM suppliers WHERE name = 'Seoul Beauty BD'").get());
    // the photo was sent to the model once
    const userMsg = ai.requests.at(-2).body.messages.filter((m) => m.role === 'user').at(-1);
    assert.ok(userMsg.content.some((c) => c.type === 'image_url'));
    assert.match(userMsg.content[0].text, /\[Attached photos: img\d+\]/);
  });

  test('product photo: preview → confirm saves the picture → undo restores', async () => {
    ai.script.push({ tools: [['set_product_photo', { product_id: Q, image_ref: 'img2' }]] }, { content: 'ok' });
    const d = await (await say('use this as the anua toner photo', [PNG])).json();
    assert.match(d.cards[0], /New photo for Anua Heartleaf Toner 250ml/);
    const a = lastAction();
    assert.equal(app.repo.getProduct(Q).image_url, null);
    await act(a.id, 'confirm');
    const url = app.repo.getProduct(Q).image_url;
    assert.match(url, /^\/uploads\/p-/);
    await act(a.id, 'undo');
    assert.equal(app.repo.getProduct(Q).image_url, null);
  });

  test('stock correction goes through the ledger with a reason; photos/bills are data (tools still need Confirm)', async () => {
    ai.script.push({ tools: [['stock_correction', { product_id: P, delta: -2, reason: 'Broken in shop' }]] }, { content: 'ok' });
    await say('2 cosrx broke');
    const a = lastAction();
    assert.equal(app.repo.getProduct(P).stock, 20);
    await act(a.id, 'confirm');
    assert.equal(app.repo.getProduct(P).stock, 18);
    assert.ok(app.ctx.db.prepare("SELECT 1 FROM stock_moves WHERE product_id = ? AND delta = -2 AND note LIKE 'Broken in shop%'").get(P));
    // no reason → refused
    ai.script.push({ tools: [['stock_correction', { product_id: P, delta: 5 }]] }, { content: 'need a reason' });
    await say('add 5 cosrx');
    assert.match(ai.requests.at(-1).body.messages.at(-1).content, /needs a reason/);
  });

  test('another admin can’t confirm my preview; monthly budget stops the assistant', async () => {
    ai.script.push({ tools: [['hide_product', { product_id: Q }]] }, { content: 'ok' });
    await say('hide anua toner');
    const a = lastAction();
    const id2 = app.repo.createUser({ name: 'Boss2', username: 'boss2', password: 'bosspass123', role: 'admin' });
    assert.ok(id2);
    const other = browser(app.base); await other.login('boss2', 'bosspass123');
    assert.equal((await other.postJson(`/assistant/actions/${a.id}/confirm`, {})).status, 404);
    assert.equal(app.repo.getProduct(Q).active, 1);
    // budget
    app.ctx.db.prepare("UPDATE assistant_usage SET cost = 999").run();
    const r = await say('hello');
    assert.equal(r.status, 422);
    assert.match((await r.json()).error, /budget/);
  });
});
