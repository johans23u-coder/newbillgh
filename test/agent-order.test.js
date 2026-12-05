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
    assert.match(js, /✓ Already selected/, 'a product already in the order shows as selected in the search list');
    assert.match(js, /পার্সেল কুরিয়ারে হস্তান্তরের পর আর পরিবর্তনের সুযোগ নেই।/); assert.match(js, /✅Bill Amount: /);
  });
});

describe('agent orders saved from the price list, advance verification, totals, login IPs', () => {
  let mock; let app; let admin; let agent; let P;
  before(async () => {
    mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123');
    P = app.repo.saveProduct({ name: 'Mint Toner', sku: '5601', price: 700, cost: 300, stock: 10, active: 1 });
    await admin.post('/inventory/agent/users', { name: 'Rumi', username: 'rumi', password: 'agentpass1' });
    agent = browser(app.base);
    const r = await agent.post('/prices/login', { username: 'rumi', password: 'agentpass1' }, { 'X-Real-IP': '10.0.0.1' });
    assert.equal(r.status, 303);
  });
  after(() => { app.server.close(); mock.server.close(); });
  const send = (body) => fetch(`${app.base}/prices/orders`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: Object.entries(agent.jar).map(([k, v]) => `${k}=${v}`).join('; ') }, body: JSON.stringify(body) });

  test('copying saves the order with server prices; advance needs its number; same order updates, not duplicates', async () => {
    let r = await send({ key: 'obtestkey001', items: [{ id: P, qty: 2 }], cust: '01712345678 Rahim, Mirpur', zone: 'inside', dc: 60, advance: 200, advance_no: '' });
    assert.equal(r.status, 400); assert.match((await r.json()).error, /advance number/);
    r = await send({ key: 'obtestkey001', items: [{ id: P, qty: 2 }], cust: '01712345678 Rahim, Mirpur', zone: 'inside', dc: 60, advance: 200, advance_no: '01811111111' });
    const d = await r.json();
    assert.equal(d.total, 1460, '2 × 700 + 60, price from the price list');
    r = await send({ key: 'obtestkey001', items: [{ id: P, qty: 3 }], cust: '01712345678 Rahim, Mirpur', zone: 'inside', dc: 60, advance: 200, advance_no: '01811111111' });
    assert.equal((await r.json()).id, d.id);
    const rows = app.ctx.db.prepare('SELECT * FROM agent_orders').all();
    assert.equal(rows.length, 1); assert.equal(rows[0].total, 2160); assert.equal(rows[0].phone, '01712345678'); assert.equal(rows[0].who, 'Rumi');
  });

  test('admin sees totals per agent and verifies the advance', async () => {
    let h = await admin.text('/inventory/agent');
    assert.match(h, /Orders made by agents/); assert.match(h, /<b>Rumi<\/b><\/a><\/td><td class="r">1<\/td><td class="r"><b>৳2,160<\/b>/);
    assert.match(h, /1<\/b> advance payment \(৳200\) waiting to be verified/);
    for (const ap of ['week', 'month']) assert.match(await admin.text(`/inventory/agent?ap=${ap}`), /৳2,160/);
    const id = app.ctx.db.prepare('SELECT id FROM agent_orders').get().id;
    await admin.post(`/inventory/agent/orders/${id}/verify`, {});
    assert.match(admin.flash().text, /Advance ৳200 from 01811111111 .* marked verified/);
    h = await admin.text('/inventory/agent?av=1');
    assert.match(h, /No advance payments waiting/);
    // verified advances leave the manager page and go to their own page
    assert.ok(!(await admin.text('/inventory/agent')).includes('✓ Verified</span>'));
    const v = await admin.text('/inventory/agent/advances');
    assert.match(v, /Verified advances/); assert.match(v, /<b>৳200<\/b><\/td><td><code>01811111111<\/code>/);
    // a verified advance can't be changed from the phone
    await send({ key: 'obtestkey001', items: [{ id: P, qty: 3 }], cust: 'x', zone: 'inside', dc: 60, advance: 999, advance_no: 'other' });
    assert.equal(app.ctx.db.prepare('SELECT advance FROM agent_orders').get().advance, 200);
  });

  test('same customer number made again: only the last order counts in the totals', async () => {
    await send({ key: 'obtestkey002', items: [{ id: P, qty: 1 }], cust: '+880 1712-345678 Rahim again', zone: 'inside', dc: 60 });
    await send({ key: 'obtestkey003', items: [{ id: P, qty: 1 }], cust: '01999000111 Karim', zone: 'inside', dc: 60 });
    await send({ key: 'obtestkey004', items: [{ id: P, qty: 2 }], cust: '019-9900-0111 Karim, new address', zone: 'inside', dc: 60 });
    const h = await admin.text('/inventory/agent');
    // 4 orders made; Karim twice → only his last (৳1,460) counts: ৳2,160 + ৳760 + ৳1,460 = ৳4,380
    assert.match(h, /<b>Rumi<\/b><\/a><\/td><td class="r">3<\/td><td class="r"><b>৳4,380<\/b><\/td><td class="r">৳200<\/td><td class="r">1<\/td>/);
    assert.match(h, /not counted · replaced by #\d+/);
    // more than 48 hours apart = two separate customers' orders, both count
    app.ctx.db.prepare("UPDATE agent_orders SET created_at = datetime(created_at, '-3 days') WHERE client_key = 'obtestkey003'").run();
    assert.match(await admin.text('/inventory/agent?ap=week'), /<b>Rumi<\/b><\/a><\/td><td class="r">4<\/td>/);
  });

  test('agent logins from more than one IP are shown in red', async () => {
    let h = await admin.text('/inventory/agent');
    assert.ok(!h.includes('ip-alert'));
    const other = browser(app.base);
    await other.post('/prices/login', { username: 'rumi', password: 'agentpass1' }, { 'X-Real-IP': '10.0.0.2' });
    await other.post('/prices/login', { username: 'rumi', password: 'wrong-pass' }, { 'X-Real-IP': '10.0.0.3' });
    h = await admin.text('/inventory/agent');
    assert.match(h, /class=" ip-alert"|class="\s*ip-alert"/);
    assert.match(h, /⚠ 2 IPs/); assert.match(h, /1 wrong password/);
  });
});

describe('📣 stock news pops up full screen for agents', () => {
  let mock; let app; let admin; let agent; let P;
  before(async () => {
    mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123');
    P = app.repo.saveProduct({ name: 'Neem Soap', sku: '5701', price: 250, cost: 90, stock: 10, active: 1 });
    await admin.post('/inventory/agent/users', { name: 'Tania', username: 'tania', password: 'agentpass1' });
    agent = browser(app.base); await agent.post('/prices/login', { username: 'tania', password: 'agentpass1' });
  });
  after(() => { app.server.close(); mock.server.close(); });
  const news = async () => { const h = await agent.text('/prices'); const m = h.match(/<script type="application\/json" id="nw-data">([^<]*)<\/script>/); return m ? JSON.parse(m[1]) : []; };

  test('stock out → red news for each agent until Understood; a quick switch back is treated as a misclick', async () => {
    assert.deepEqual(await news(), []);
    await admin.post(`/inventory/agent/${P}/stockout`, { out: '1' });
    let n = await news();
    assert.equal(n.length, 1); assert.equal(n[0].k, 'out'); assert.equal(n[0].n, 'Neem Soap');
    assert.match(await agent.text('/prices'), /<script src="\/public\/agent-news\.js\?v=\w+" defer>/);
    await agent.post(`/prices/news/${n[0].id}/seen`);
    assert.deepEqual(await news(), [], 'gone after Understood');
    // back in stock later → green news
    app.ctx.db.prepare("UPDATE agent_news SET created_at = datetime('now', '-10 minutes')").run();
    await admin.post(`/inventory/agent/${P}/stockout`, { out: '0' });
    n = await news(); assert.equal(n.length, 1); assert.equal(n[0].k, 'in');
    // misclick: out then in within 2 minutes → nothing new for agents
    await agent.post(`/prices/news/${n[0].id}/seen`);
    await admin.post(`/inventory/agent/${P}/stockout`, { out: '1' });
    await admin.post(`/inventory/agent/${P}/stockout`, { out: '0' });
    assert.deepEqual(await news(), []);
    // two changes → two screens, in order
    const Q = app.repo.saveProduct({ name: 'Aloe Cream', sku: '5702', price: 400, cost: 150, stock: 5, active: 1 });
    app.ctx.db.prepare("UPDATE agent_news SET created_at = datetime('now', '-10 minutes')").run();
    await admin.post(`/inventory/agent/${P}/stockout`, { out: '1' });
    await admin.post(`/inventory/agent/${Q}/stockout`, { out: '1' });
    n = await news(); assert.deepEqual(n.map((x) => x.n), ['Neem Soap', 'Aloe Cream']);
    const live = await (await agent.get('/prices/news')).json(); // news that arrives after the page was opened
    assert.deepEqual(live.news.map((x) => x.n), ['Neem Soap', 'Aloe Cream']);
    // a new agent doesn't get old news
    await admin.post('/inventory/agent/users', { name: 'Nila', username: 'nila', password: 'agentpass1' });
    const nila = browser(app.base); await nila.post('/prices/login', { username: 'nila', password: 'agentpass1' });
    const nn = (await nila.text('/prices')).match(/<script type="application\/json" id="nw-data">([^<]*)<\/script>/);
    assert.deepEqual(nn ? JSON.parse(nn[1]) : [], []);
    // billing staff looking at the price list don't get the screens
    assert.ok(!(await admin.text('/prices')).includes('nw-data'));
  });
});

describe('highlight box for agents and product sizes on the Products page', () => {
  let mock; let app; let admin;
  before(async () => { mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123'); });
  after(() => { app.server.close(); mock.server.close(); });
  test('admin adds a highlight; agents see it next to the price and in Create order', async () => {
    const id = app.repo.saveProduct({ name: 'COSRX Snail Essence 100ml', sku: '6601', price: 1500, cost: 900, stock: 5, active: 1 });
    let r = await admin.post(`/inventory/agent/${id}/highlight`, { agent_highlight: '  BIG   100 ML ' });
    assert.match(admin.flash().text, /highlight “BIG 100 ML” saved/);
    assert.match(await admin.text('/inventory/agent'), /name="agent_highlight" maxlength="40" value="BIG 100 ML"/);
    const h = await admin.text('/prices');
    assert.match(h, /<div class="ag-price"><span class="ag-hl">BIG 100 ML<\/span><b>৳1,500<\/b>/);
    const d = JSON.parse(h.match(/<script type="application\/json" id="ob-data">([^<]*)<\/script>/)[1]);
    assert.equal(d.cat.find((p) => p.id === id).h, 'BIG 100 ML');
    r = await admin.post(`/inventory/agent/${id}/highlight`, { agent_highlight: '' });
    assert.match(admin.flash().text, /highlight removed/);
  });
  test('sizes in names are bold; the same product in two sizes gets red and blue', async () => {
    app.repo.saveProduct({ name: 'Rose Toner 30 ML', sku: '6602', price: 500, cost: 200, stock: 5, active: 1 });
    app.repo.saveProduct({ name: 'Rose Toner 100ml', sku: '6603', price: 1200, cost: 500, stock: 5, active: 1 });
    app.repo.saveProduct({ name: 'Clay Mask 50g', sku: '6604', price: 700, cost: 300, stock: 5, active: 1 });
    const h = await admin.text('/products?per=100');
    assert.match(h, /Rose Toner <b class="sz sz-red">30 ML<\/b>/, 'smaller size red');
    assert.match(h, /Rose Toner <b class="sz sz-blue">100ml<\/b>/, 'bigger size blue');
    assert.match(h, /Clay Mask <b class="sz">50g<\/b>/, 'only one size: bold, no colour');
    // same colours on the agent price list, the Agent prices page and in Create order
    const a = await admin.text('/prices');
    assert.match(a, /<b>Rose Toner <b class="sz sz-red">30 ML<\/b><\/b>/); assert.match(a, /Rose Toner <b class="sz sz-blue">100ml<\/b>/);
    const d = JSON.parse(a.match(/<script type="application\/json" id="ob-data">([^<]*)<\/script>/)[1]);
    assert.equal(d.cat.find((p) => p.n === 'Rose Toner 100ml').nh, 'Rose Toner <b class="sz sz-blue">100ml</b>');
    assert.match(await admin.text('/inventory/agent?q=Rose'), /<b class="pname">Rose Toner <b class="sz sz-red">30 ML<\/b><\/b>/);
  });
});

describe('price list works on older phone browsers', () => {
  test('every script the agents get parses as ES2019 (no ?? or ?.), and a broken saved order cannot block Create order', async () => {
    const mock = await startMock(); const app = await startApp(mock); const admin = browser(app.base); await admin.login('admin', 'secret123');
    try {
      const { createRequire } = await import('node:module');
      let acorn = null; try { acorn = createRequire(import.meta.url)('/opt/npm-tools/node_modules/acorn/dist/acorn.js'); } catch { /* no parser here */ }
      app.repo.saveProduct({ name: 'Old Phone Gel', sku: '5991', price: 500, cost: 200, stock: 3, active: 1 });
      const h = await admin.text('/prices');
      const inline = [...h.matchAll(/<script>([^]*?)<\/script>/g)].map((m) => m[1]);
      const files = await Promise.all(['agent-order.js', 'agent-news.js'].map(async (f) => (await admin.get(`/public/${f}`)).text()));
      for (const src of [...inline, ...files]) {
        assert.doesNotMatch(src, /\?\?|[\w)\]]\?\.[\w([]/, 'no ?? / ?. (Chrome before 80 stops the whole script)');
        if (acorn) assert.doesNotThrow(() => acorn.parse(src, { ecmaVersion: 2019 }));
      }
      assert.match(files[0], /if \(!Array\.isArray\(st\.items\)\) st\.items = \[\];/);
      assert.match(files[0], /broken saved order → start fresh/);
      // the Create order sheet fits the screen without dvh / inset (older browsers), and its body scrolls
      assert.match(h, /\.ob\{position:fixed;top:0;right:0;bottom:0;left:0;/);
      assert.match(h, /\.ob-sheet\{[^}]*height:94vh;height:94dvh;max-height:100%/);
      assert.match(h, /\.ob-body\{flex:1 1 auto;min-height:0;overflow-y:auto;/);
    } finally { app.server.close(); mock.server.close(); }
  });
});

describe('price list installs as an app', () => {
  let mock; let app; let admin;
  before(async () => { mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123'); });
  after(() => { app.server.close(); mock.server.close(); });
  test('manifest, service worker, icons and the install icon', async () => {
    const h = await admin.text('/prices');
    assert.match(h, /<link rel="manifest" href="\/prices\/manifest\.webmanifest">/);
    assert.match(h, /id="app-dl"/);
    assert.match(h, /<script src="\/public\/agent-app\.js\?v=\w+" defer>/);
    const anon = browser(app.base);
    const m = await anon.get('/prices/manifest.webmanifest');
    assert.equal(m.status, 200);
    const j = await m.json();
    assert.equal(j.start_url, '/prices'); assert.equal(j.display, 'standalone');
    assert.ok(j.icons.some((i) => i.sizes === '512x512' && i.purpose === 'maskable'));
    for (const i of j.icons) assert.equal((await anon.get(i.src)).status, 200, i.src);
    const sw = await anon.get('/prices/sw.js');
    assert.equal(sw.headers.get('service-worker-allowed'), '/prices');
    assert.match(await sw.text(), /addEventListener\('fetch'/);
  });
});

describe('reports install as an iPhone home-screen app', () => {
  let mock; let app; let admin;
  before(async () => { mock = await startMock(); app = await startApp(mock); admin = browser(app.base); await admin.login('admin', 'secret123'); });
  after(() => { app.server.close(); mock.server.close(); });
  test('reports pages carry the manifest and iOS tags; other pages do not', async () => {
    const h = await admin.text('/reports');
    assert.match(h, /<link rel="manifest" href="\/reports\/manifest\.webmanifest">/);
    assert.match(h, /<link rel="apple-touch-icon" href="\/public\/app\/apple-touch-icon\.png">/);
    assert.match(h, /apple-mobile-web-app-title" content="Reports"/);
    assert.match(h, /data-reports-app/);
    assert.doesNotMatch(await admin.text('/orders'), /reports\/manifest/);
    const anon = browser(app.base);
    const m = await anon.get('/reports/manifest.webmanifest');
    assert.equal(m.status, 200);
    const j = await m.json();
    assert.equal(j.start_url, '/reports'); assert.equal(j.display, 'standalone'); assert.equal(j.short_name, 'Reports');
    for (const i of j.icons) assert.equal((await anon.get(i.src)).status, 200, i.src);
  });
  test('iPhone download: Web Clip profile opening /reports full screen', async () => {
    const anon = browser(app.base);
    const r = await anon.get('/reports/app.mobileconfig');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/x-apple-aspen-config');
    const x = await r.text();
    assert.match(x, /<key>PayloadType<\/key><string>com\.apple\.webClip\.managed<\/string>/);
    assert.match(x, /<key>URL<\/key><string>http:\/\/[^<]+\/reports<\/string>/);
    assert.match(x, /<key>FullScreen<\/key><true\/>/);
    assert.match(x, /<key>Icon<\/key><data>iVBOR/);
    assert.equal(x, await (await anon.get('/reports/app.mobileconfig')).text(), 'same UUIDs each time');
  });
});
