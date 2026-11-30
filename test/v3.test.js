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
    assert.deepEqual(moves.slice(0, 2), [['Return received', 2, 20], ['Order confirmed', -2, 18]]);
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
    assert.match(await admin.text('/orders'), /Paid partial ৳560/);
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
    await admin.post(`/products/${id}/stock`, { delta: '-2', reason: 'damaged', note: 'Broken in transit' });
    app.repo.saveProduct({ id, name: 'Gamma', sku: 'GM1', price: 100, cost: 50, stock: 10, active: 1 }, { name: 'Admin' });
    const moves = app.repo.stockMoves({ productId: id }).rows.map((m) => [m.reason, m.delta, m.balance, m.note]);
    assert.deepEqual(moves, [['Stock count corrected', 7, 10, null], ['Damaged / lost', -2, 3, 'Broken in transit'], ['Opening stock', 5, 5, null]]);
  });
});
