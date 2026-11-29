#!/usr/bin/env node
/* Copy data from the first version (data/billing.db) into OMS v2 (data/oms.db).
   Usage:  node scripts/migrate-v1.js [path/to/billing.db]
   Run it once, with the v2 server stopped. Orders that already exist (same invoice) are skipped. */
'use strict';
process.removeAllListeners('warning');
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const src = process.argv[2] || path.join(dataDir, 'billing.db');
if (!fs.existsSync(src)) { console.log('No old database found at', src); process.exit(1); }
if (!fs.existsSync(path.join(dataDir, 'oms.db'))) { console.log('Start the new server once first (it creates data/oms.db), stop it, then run this again.'); process.exit(1); }
const old = new DatabaseSync(src, { readOnly: true }), db = new DatabaseSync(path.join(dataDir, 'oms.db'));
let seq = +((db.prepare("SELECT v FROM meta WHERE k='seq'").get() || {}).v || 0);
const put = db.prepare('INSERT INTO docs(col,id,data,seq,deleted) VALUES(?,?,?,?,0) ON CONFLICT(col,id) DO UPDATE SET data=excluded.data, seq=excluded.seq, deleted=0');
const write = (col, id, d) => put.run(col, id, JSON.stringify(d), ++seq);
const uid = () => Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const ts = s => { const t = Date.parse(String(s).replace(' ', 'T') + 'Z'); return isNaN(t) ? Date.now() : t; };
const ST = { pending: 'Pending', confirmed: 'Confirmed', shipped: 'RTS', in_transit: 'Shipped', on_hold: 'Hold', delivered: 'Delivered', partial_delivered: 'Partial', returned: 'Returned', cancelled: 'Cancelled' };
const have = new Set(db.prepare("SELECT data FROM docs WHERE col='orders' AND deleted=0").all().map(r => JSON.parse(r.data).inv));
const pmap = {}; let np = 0, no = 0, skipped = 0;
db.exec('BEGIN');
try {
  for (const p of old.prepare('SELECT * FROM products').all()) {
    const id = 'v1p' + p.id; pmap[p.id] = id;
    if (db.prepare("SELECT 1 FROM docs WHERE col='products' AND id=?").get(id)) continue;
    write('products', id, { name: p.name, sku: p.sku || '', price: p.price, cost: 0, stock: p.stock, stockBy: { main: p.stock }, cat: '', warranty: 0, inactive: !p.active }); np++;
  }
  for (const o of old.prepare('SELECT * FROM orders ORDER BY id').all()) {
    if (have.has(o.invoice_no)) { skipped++; continue; }
    const items = old.prepare('SELECT * FROM order_items WHERE order_id=?').all(o.id).map(i => ({ pid: i.product_id ? pmap[i.product_id] : undefined, name: i.name, qty: i.qty, price: i.price, cost: 0 }));
    const ev = old.prepare('SELECT * FROM order_events WHERE order_id=? ORDER BY id').all(o.id);
    const status = ST[o.status] || 'Pending', t = ts(o.created_at);
    const doc = { inv: o.invoice_no, t, by: 'v1', name: o.customer_name, phone: o.customer_phone, address: o.customer_address, area: /dhaka/i.test(o.customer_address) ? 'inside' : 'outside',
      items, disc: o.discount, dlv: o.delivery_charge, adv: o.paid, note: o.note || '', source: 'Facebook', campaign: '', courier: o.consignment_id ? 'Steadfast' : '', track: o.tracking_code || '', status, branch: 'main',
      hist: [{ s: 'Pending', t, by: 'v1' }].concat(status !== 'Pending' ? [{ s: status, t: ts(o.updated_at), by: 'v1' }] : []), v1notes: ev.map(e => e.created_at + ' ' + e.message).slice(-30) };
    if (o.consignment_id) doc.sf = { cid: o.consignment_id, code: o.tracking_code, status: o.courier_status || '', label: String(o.courier_status || '').replace(/_/g, ' '), lastMessage: o.courier_message || '', updatedAt: o.updated_at };
    write('orders', uid(), doc); no++;
  }
  const s = Object.fromEntries(old.prepare('SELECT key, value FROM settings').all().map(r => [r.key, r.value]));
  if (s.sf_api_key || s.sf_webhook_token) {
    const cur = JSON.parse((db.prepare("SELECT v FROM meta WHERE k='settings'").get() || {}).v || '{}'); cur.sf = cur.sf || {};
    if (s.sf_api_key && !cur.sf.key) cur.sf.key = s.sf_api_key; if (s.sf_secret_key && !cur.sf.secret) cur.sf.secret = s.sf_secret_key;
    if (s.sf_webhook_token && !cur.sf.webhookToken) cur.sf.webhookToken = s.sf_webhook_token; if (s.sf_poll_minutes && cur.sf.syncMinutes == null) cur.sf.syncMinutes = +s.sf_poll_minutes;
    db.prepare("INSERT INTO meta(k,v) VALUES('settings',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(JSON.stringify(cur));
  }
  db.prepare("INSERT INTO meta(k,v) VALUES('seq',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(String(seq));
  db.exec('COMMIT');
} catch (e) { db.exec('ROLLBACK'); console.error('Nothing was copied:', e.message); process.exit(1); }
console.log(`Copied ${np} products and ${no} orders (${skipped} already there). Steadfast settings carried over if they were saved on the old Courier page.`);
console.log('Product cost prices were not in the old version: add them in Products so profit reports are right.');
