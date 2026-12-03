// Agent price list: 🧾 order message builder (products + customer + delivery → total and a message to send).
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { startMock, startApp, browser } from './helpers.js';

describe('agent order message builder', () => {
  let mock; let app; let admin;
  before(async () => { mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123'); });
  after(() => { app.server.close(); mock.server.close(); });
  test('price list has the Create order button with products, agent prices and delivery charges', async () => {
    const a = app.repo.saveProduct({ name: 'Rose Toner', sku: '5501', price: 900, cost: 300, stock: 10, active: 1 });
    const g = app.repo.saveProduct({ name: 'Gone Gel', sku: '5502', price: 500, cost: 200, stock: 0, active: 1 });
    app.ctx.db.prepare('UPDATE products SET stock_out = 1 WHERE id = ?').run(g);
    app.ctx.db.prepare('UPDATE products SET discount_price = 800 WHERE id = ?').run(a);
    app.repo.setSettings({ agent_discount_on: '1' });
    const h = await admin.text('/prices');
    assert.match(h, /id="ob-open"[^>]*>🧾 Create order/);
    assert.match(h, /<script src="\/public\/agent-order\.js\?v=\w+" defer>/);
    const d = JSON.parse(h.match(/<script type="application\/json" id="ob-data">([^<]*)<\/script>/)[1]);
    const rose = d.cat.find((p) => p.n === 'Rose Toner');
    assert.equal(rose.p, 800, 'agent (discount) price'); assert.equal(rose.r, 900);
    assert.equal(d.cat.find((p) => p.n === 'Gone Gel').o, 1, 'stock out marked');
    assert.equal(d.del.inside, 60); assert.equal(d.del.outside, 120);
    assert.ok(!('cost' in rose), 'no cost price sent to agents');
    const js = await (await admin.get('/public/agent-order.js')).text();
    assert.match(js, /সব ঠিক থাকলে "কনফার্ম" লিখে রিপ্লাই দিন/);
  });
});
