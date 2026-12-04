// 🛡 Inventory & business auditor — stored-data and cross-feature checks (shared by Garnish Hunt and Avenik).
// Every check only READS the business's own database and returns findings; nothing is changed here.
// A finding: { rule, feature, risk, reason, evidence[], records[], suggest, fixes[], money, product_id, key }
//   records: [{ type, id, label, href, facts: [[label, value], …] }] — every finding points to real records.

export const FEATURES = {
  products: 'Products & inventory', stock: 'Stock & ledger', orders: 'Orders', returns: 'Returns', lots: 'Lots & expiry',
  purchases: 'Purchases & suppliers', expenses: 'Expenses', agent: 'Agent prices', packing: 'Packing', courier: 'Courier',
  customers: 'Customers', sms: 'SMS & alerts', staff: 'Staff activity', security: 'Security',
};
const SENT = "('shipped','in_transit','on_hold','delivered','partial_delivered','pending_return','returned')";
const DONE = "('delivered','partial_delivered')";

/** env: { q, money, po, inv, today, tz, S, has(table, col?), lotsOn, packingOn } */
export function runChecks(env) {
  const { q, money, po, today, tz } = env;
  const out = []; const scanned = {};
  const add = (f) => out.push(f);
  const count = (feature, n) => { scanned[feature] = (scanned[feature] || 0) + n; };
  const pRec = (p, facts = []) => ({ type: 'product', id: p.id, label: `${p.name}${p.sku ? ` (${p.sku})` : ''}`, href: `/products?edit=${p.id}`, facts });
  const oRec = (o, facts = []) => ({ type: 'order', id: o.id, label: o.invoice_no || `#${o.id}`, href: `/orders/${o.id}`, facts });
  const daysOld = (d) => Math.floor((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${String(d).slice(0, 10)}T00:00:00Z`)) / 864e5);
  const run = (name, fn) => { try { fn(); } catch (e) { env.log?.error?.(`auditor check ${name}: ${e.message}`); } };
  const has = env.has;
  const only = env.onlyOrder || null; // live check of one saved order: only order checks for that order

  // ---------------- products & inventory ----------------
  const products = q('SELECT * FROM products WHERE deleted_at IS NULL').all();
  count('products', products.length);
  if (!only) run('products', () => {
    const active = products.filter((p) => p.active);
    const noSku = active.filter((p) => !String(p.sku || '').trim());
    if (noSku.length) add({ rule: 'sku_missing', feature: 'products', risk: 35, key: noSku.map((p) => p.id).join(','), reason: `${noSku.length} active product${noSku.length > 1 ? 's have' : ' has'} no SKU, so ${noSku.length > 1 ? 'they' : 'it'} can't be scanned at packing.`,
      evidence: ['SKU must be present (numbers only)'], records: noSku.slice(0, 50).map((p) => pRec(p)), suggest: 'Add the barcode number as the SKU' });
    const noPic = active.filter((p) => !p.image_url);
    if (noPic.length) add({ rule: 'no_picture', feature: 'products', risk: 15, key: noPic.map((p) => p.id).join(','), reason: `${noPic.length} active product${noPic.length > 1 ? 's have' : ' has'} no picture.`,
      evidence: ['Each product should have a picture'], records: noPic.slice(0, 50).map((p) => pRec(p)), suggest: 'Upload a photo for each' });
    const byName = new Map();
    for (const p of active) { const k = String(p.name).trim().toLowerCase().replace(/\s+/g, ' '); if (!byName.has(k)) byName.set(k, []); byName.get(k).push(p); }
    for (const list of byName.values()) if (list.length > 1) add({ rule: 'dup_product', feature: 'products', risk: 40, key: list.map((p) => p.id).join(','), product_id: list[0].id,
      reason: `${list.length} products have the same name “${list[0].name}”. Stock and sales may be split between them.`, evidence: list.map((p) => `#${p.id}: SKU ${p.sku || '—'}, stock ${p.stock}, price ${money(p.price)}`), records: list.map((p) => pRec(p, [['Stock', p.stock], ['Price', money(p.price)]])), suggest: 'Merge them or rename one' });
    // dead stock: in stock, nothing sold in 90 days, older than 90 days
    const sold = new Map(q(`SELECT i.product_id, MAX(o.created_at) AS last FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.status != 'cancelled' GROUP BY i.product_id`).all().map((r) => [r.product_id, r.last]));
    const dead = active.filter((p) => p.stock > 0 && daysOld(p.created_at) > 90 && (!sold.get(p.id) || daysOld(sold.get(p.id)) > 90));
    if (dead.length) add({ rule: 'dead_stock', feature: 'products', risk: 15, admin: true, key: dead.map((p) => `${p.id}:${p.stock}`).join(','), money: dead.reduce((t, p) => t + p.stock * (p.cost || 0), 0),
      reason: `${dead.length} product${dead.length > 1 ? 's have' : ' has'} stock but no sale in the last 90 days (dead stock).`, evidence: [`Stock value at cost: ${money(dead.reduce((t, p) => t + p.stock * (p.cost || 0), 0))}`],
      records: dead.slice(0, 50).map((p) => pRec(p, [['Stock', p.stock], ['Last sale', sold.get(p.id) ? String(sold.get(p.id)).slice(0, 10) : 'never']])), suggest: 'Consider a discount or stop buying' });
  });

  // ---------------- stock ledger ----------------
  run('ledger', () => {
    const moves = only ? [] : q('SELECT id, product_id, delta, balance, reason, created_at FROM stock_moves ORDER BY product_id, id').all();
    count('stock', moves.length);
    let prev = null;
    const gaps = new Map();
    for (const m of moves) {
      if (prev && prev.product_id === m.product_id && prev.balance + m.delta !== m.balance && !gaps.has(m.product_id)) gaps.set(m.product_id, { prev, m });
      prev = m;
    }
    const byId = new Map(products.map((p) => [p.id, p]));
    for (const [pid, { prev: a, m }] of gaps) {
      const p = byId.get(pid); if (!p) continue;
      add({ rule: 'ledger_gap', feature: 'stock', risk: 62, product_id: pid, key: `${pid}:${m.id}`, reason: `The stock history of ${p.name} has a gap: after ${a.balance}, a change of ${m.delta > 0 ? '+' : ''}${m.delta} should give ${a.balance + m.delta}, but it shows ${m.balance}.`,
        evidence: [`${String(a.created_at).slice(0, 16)}: balance ${a.balance}`, `${String(m.created_at).slice(0, 16)}: ${m.reason}, ${m.delta > 0 ? '+' : ''}${m.delta} → ${m.balance}`], records: [pRec(p, [['Stock now', p.stock]])], suggest: 'Count the shelf and correct the stock with a note' });
    }
    // stock taken exactly once: each order's moves must equal what it holds
    const firstMove = q('SELECT MIN(created_at) AS t FROM stock_moves').get()?.t;
    if (firstMove) {
      const want = q(`SELECT o.id, o.invoice_no, o.status, o.stock_held, o.created_at, o.force_cancelled_at, i.product_id, SUM(i.qty) AS qty, SUM(COALESCE(i.returned_qty,0)) AS ret
        FROM orders o JOIN order_items i ON i.order_id = o.id WHERE i.product_id IS NOT NULL AND o.created_at >= ? ${only ? 'AND o.id = ?' : ''} GROUP BY o.id, i.product_id`).all(firstMove, ...(only ? [only] : []));
      const got = new Map(q("SELECT ref_id, product_id, SUM(delta) AS d FROM stock_moves WHERE ref_type = 'order' GROUP BY ref_id, product_id").all().map((r) => [`${r.ref_id}:${r.product_id}`, r.d]));
      count('orders', new Set(want.map((w) => w.id)).size);
      for (const w of want) {
        if (w.force_cancelled_at) continue; // force cancel may keep stock out on purpose
        const expect = w.stock_held ? -(w.qty - w.ret) : 0;
        const actual = got.get(`${w.id}:${w.product_id}`) || 0;
        if (actual === expect) continue;
        const p = byId.get(w.product_id);
        add({ rule: 'order_stock', feature: 'stock', risk: 80, product_id: w.product_id, key: `${w.id}:${w.product_id}:${actual}:${expect}`,
          reason: `${w.invoice_no}: stock for ${p ? p.name : `product #${w.product_id}`} was moved ${actual > 0 ? '+' : ''}${actual}, but the order ${w.stock_held ? `holds ${w.qty - w.ret}` : 'holds no stock'} (status ${w.status}). Stock was ${actual < expect ? 'taken twice or not given back' : 'not taken, or given back twice'}.`,
          evidence: [`Order items: ${w.qty} ordered, ${w.ret} returned`, `Stock ledger for this order: ${actual}`], records: [oRec(w, [['Status', w.status]]), ...(p ? [pRec(p, [['Stock', p.stock]])] : [])],
          suggest: `Correct ${p ? p.name : 'the product'} stock by ${expect - actual > 0 ? '+' : ''}${expect - actual} after checking the shelf` });
      }
    }
  });

  // ---------------- lots & expiry ----------------
  if (env.lotsOn && !only) run('lots', () => {
    const lots = q('SELECT l.*, p.name, p.sku, p.stock FROM lots l JOIN products p ON p.id = l.product_id WHERE p.deleted_at IS NULL').all();
    count('lots', lots.length);
    const expEnd = (e) => (!/^\d{4}-\d{2}-\d{2}$/.test(e) ? '9999-12-31' : /-00$/.test(e) ? `${e.slice(0, 8)}28` : e); // expiry typed as on the box (not a date) is never "expired"
    const lRec = (l, facts = []) => ({ type: 'lot', id: l.id, label: `${l.name} · Lot ${l.lot_no || '—'}`, href: `/inventory/lots?product=${l.product_id}&lot=${l.id}`, facts: [['Expiry', l.expiry || '—'], ['Left', l.qty_left], ...facts] });
    const expired = lots.filter((l) => l.qty_left > 0 && l.expiry && expEnd(l.expiry) < today);
    for (const l of expired) add({ rule: 'expired_stock', feature: 'lots', risk: 60, product_id: l.product_id, key: `${l.id}:${l.qty_left}`, reason: `${l.qty_left} pcs of ${l.name} (lot ${l.lot_no || '—'}) expired on ${l.expiry} but are still in stock and can be sold.`, evidence: ['Expired stock should be removed or written off'], records: [lRec(l)], suggest: 'Remove the expired units (Damaged / lost)' });
    const soon = lots.filter((l) => l.qty_left > 0 && l.expiry && expEnd(l.expiry) >= today && daysOld(expEnd(l.expiry)) >= -30);
    if (soon.length) add({ rule: 'expiring_soon', feature: 'lots', risk: 25, key: soon.map((l) => `${l.id}:${l.qty_left}`).join(','), reason: `${soon.length} batch${soon.length > 1 ? 'es expire' : ' expires'} within 30 days.`, evidence: soon.slice(0, 5).map((l) => `${l.name}: ${l.qty_left} pcs, expires ${l.expiry}`), records: soon.slice(0, 50).map((l) => lRec(l)), suggest: 'Sell these first or offer a discount' });
    for (const l of lots) if (l.expiry && expEnd(l.expiry) < String(l.received_at).slice(0, 10)) add({ rule: 'expiry_before_purchase', feature: 'lots', risk: 62, product_id: l.product_id, key: `${l.id}:${l.expiry}`, reason: `Lot ${l.lot_no || '—'} of ${l.name} expires (${l.expiry}) before it was bought (${String(l.received_at).slice(0, 10)}). The date was probably typed wrong.`, evidence: ['Expiry should be after the purchase date'], records: [lRec(l)], suggest: 'Correct the expiry date' });
    const dupLot = new Map(); for (const l of lots) if (l.lot_no) { const k = `${l.product_id}|${String(l.lot_no).toUpperCase()}`; if (!dupLot.has(k)) dupLot.set(k, []); dupLot.get(k).push(l); }
    for (const list of dupLot.values()) { const exps = new Set(list.map((l) => l.expiry || '')); if (exps.size > 1) add({ rule: 'dup_lot', feature: 'lots', risk: 40, product_id: list[0].product_id, key: list.map((l) => l.id).join(','), reason: `Lot ${list[0].lot_no} of ${list[0].name} appears with different expiry dates (${[...exps].join(', ')}).`, evidence: ['The same lot number should have one expiry'], records: list.map((l) => lRec(l)), suggest: 'Check the purchase bills and correct the expiry' }); }
    const fromExpired = q(`SELECT a.lot_id, a.order_id, a.qty, l.expiry, l.lot_no, p.name, o.invoice_no, o.created_at FROM lot_allocations a JOIN lots l ON l.id = a.lot_id JOIN products p ON p.id = l.product_id JOIN orders o ON o.id = a.order_id
      WHERE l.expiry IS NOT NULL AND o.status != 'cancelled'`).all().filter((r) => expEnd(r.expiry) < String(r.created_at).slice(0, 10));
    for (const r of fromExpired) add({ rule: 'sold_expired', feature: 'lots', risk: 55, key: `${r.order_id}:${r.lot_id}`, reason: `${r.invoice_no}: ${r.qty} × ${r.name} came from lot ${r.lot_no || '—'}, which had expired (${r.expiry}) before the order.`, evidence: [`Order date ${String(r.created_at).slice(0, 10)}`], records: [oRec({ id: r.order_id, invoice_no: r.invoice_no })], suggest: 'Check what was sent to the customer' });
  });

  // ---------------- orders ----------------
  run('orders', () => {
    const orders = only ? q('SELECT * FROM orders WHERE id = ?').all(only) : q("SELECT * FROM orders WHERE created_at >= datetime('now', '-400 days')").all();
    count('orders', 0);
    const items = new Map();
    for (const i of (only ? q('SELECT * FROM order_items WHERE order_id = ?').all(only) : q("SELECT i.* FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.created_at >= datetime('now', '-400 days')").all())) { if (!items.has(i.order_id)) items.set(i.order_id, []); items.get(i.order_id).push(i); }
    const customers = new Map(q('SELECT phone, blocked, name FROM customers').all().map((c) => [c.phone, c]));
    if (!only) count('customers', customers.size);
    const recent = []; // for duplicates
    if (only && orders[0]) for (const o2 of q("SELECT * FROM orders WHERE customer_phone = ? AND id != ? AND status != 'cancelled' AND created_at >= datetime(?, '-2 hours') AND created_at <= datetime(?, '+2 hours')").all(orders[0].customer_phone, only, orders[0].created_at, orders[0].created_at)) {
      recent.push({ o: o2, sig: q('SELECT product_id, qty FROM order_items WHERE order_id = ?').all(o2.id).map((i) => `${i.product_id}x${i.qty}`).sort().join(',') });
    }
    const cons = new Map();
    for (const o of orders) {
      const its = items.get(o.id) || [];
      if (o.status === 'cancelled') continue;
      const sub = its.reduce((t, i) => t + i.price * i.qty, 0);
      if (its.length && sub !== o.subtotal) add({ rule: 'order_subtotal', feature: 'orders', risk: 72, key: `${o.id}:${o.subtotal}:${sub}`, money: Math.abs(sub - o.subtotal), reason: `${o.invoice_no}: subtotal is ${money(o.subtotal)}, but its items add up to ${money(sub)}.`, evidence: its.map((i) => `${i.name}: ${i.qty} × ${money(i.price)}`), records: [oRec(o)], suggest: 'Open the order and save it again to recalculate' });
      const tot = o.subtotal + o.delivery_charge - o.discount;
      if (tot !== o.total) add({ rule: 'order_total', feature: 'orders', risk: 75, key: `${o.id}:${o.total}:${tot}`, money: Math.abs(tot - o.total), reason: `${o.invoice_no}: total is ${money(o.total)}, but subtotal ${money(o.subtotal)} + delivery ${money(o.delivery_charge)} − discount ${money(o.discount)} = ${money(tot)}.`, evidence: ['Total must equal subtotal + delivery − discount'], records: [oRec(o)], suggest: 'Open the order and save it again to recalculate' });
      if (o.paid > o.total) add({ rule: 'paid_over_total', feature: 'orders', risk: 70, key: `${o.id}:${o.paid}:${o.total}`, money: o.paid - o.total, reason: `${o.invoice_no}: advance paid ${money(o.paid)} is more than the order total ${money(o.total)}.`, evidence: ['COD would be negative'], records: [oRec(o)], suggest: 'Correct the advance or the order' });
      if (!its.length || !String(o.customer_phone || '').trim() || !String(o.customer_address || '').trim()) add({ rule: 'order_missing', feature: 'orders', risk: 50, key: `${o.id}:${its.length}:${Boolean(o.customer_phone)}:${Boolean(o.customer_address)}`, reason: `${o.invoice_no}: ${[!its.length && 'no items', !String(o.customer_phone || '').trim() && 'no phone', !String(o.customer_address || '').trim() && 'no address'].filter(Boolean).join(', ')}.`, evidence: ['Every order needs items, a phone and an address'], records: [oRec(o)], suggest: 'Complete the order details' });
      const below = its.filter((i) => i.price > 0 && i.cost > 0 && i.price < i.cost); // price 0 = a gift, not a mistake
      if (below.length) add({ rule: 'sold_below_cost', feature: 'orders', risk: 45, admin: true, key: `${o.id}:${below.map((i) => `${i.id}:${i.price}`).join(',')}`, money: below.reduce((t, i) => t + (i.cost - i.price) * i.qty, 0), reason: `${o.invoice_no}: ${below.map((i) => `${i.name} sold at ${money(i.price)}, cost ${money(i.cost)}`).join('; ')}.`, evidence: ['Selling below cost loses money'], records: [oRec(o)], suggest: 'Check the price or discount' });
      if (o.subtotal > 0 && o.discount > o.subtotal * 0.5) add({ rule: 'big_discount', feature: 'orders', risk: 45, admin: true, key: `${o.id}:${o.discount}`, money: o.discount, reason: `${o.invoice_no}: discount ${money(o.discount)} is ${Math.round((o.discount / o.subtotal) * 100)}% of the items.`, evidence: ['Discounts above 50% are unusual'], records: [oRec(o)], suggest: 'Check that this discount was intended' });
      const c = customers.get(o.customer_phone);
      if (c?.blocked && ['pending', 'confirmed'].includes(o.status)) add({ rule: 'blocked_customer', feature: 'customers', risk: 40, key: `${o.id}`, reason: `${o.invoice_no} (${o.status}) is for a blocked customer (${c.name}, ${o.customer_phone}).`, evidence: ['The customer is marked as blocked'], records: [oRec(o), { type: 'customer', id: o.customer_phone, label: `${c.name} (${o.customer_phone})`, href: `/customers?q=${encodeURIComponent(o.customer_phone)}`, facts: [] }], suggest: 'Confirm with the customer or cancel' });
      const zoneRate = o.delivery_zone === 'outside' ? env.S().deliveryOutside : o.delivery_zone === 'suburban' ? env.S().deliverySuburban : env.S().deliveryInside;
      if (zoneRate > 0 && (o.delivery_charge > zoneRate * 3 || (o.delivery_zone === 'outside' && o.delivery_charge === 0 && daysOld(o.created_at) <= 60))) add({ rule: 'delivery_charge', feature: 'orders', risk: 25, key: `${o.id}:${o.delivery_charge}`, reason: `${o.invoice_no}: delivery charge ${money(o.delivery_charge)} for ${o.delivery_zone || 'inside'} (usual rate ${money(zoneRate)}).`, evidence: ['Delivery charge far from the area rate'], records: [oRec(o)], suggest: 'Check the delivery area and charge' });
      for (const i of its) if ((i.returned_qty || 0) > i.qty) add({ rule: 'returned_over', feature: 'returns', risk: 85, key: `${i.id}:${i.returned_qty}`, reason: `${o.invoice_no}: ${i.returned_qty} × ${i.name} returned, but only ${i.qty} were ordered.`, evidence: ['Returned qty can’t be more than ordered'], records: [oRec(o)], suggest: 'Correct the return qty' });
      // courier & delivery
      const sent = ['shipped', 'in_transit', 'on_hold', 'delivered', 'partial_delivered', 'pending_return', 'returned'].includes(o.status);
      if (['shipped', 'in_transit', 'on_hold'].includes(o.status) && !o.consignment_id && !o.tracking_code && daysOld(o.created_at) <= 120) add({ rule: 'no_tracking', feature: 'courier', risk: 45, key: `${o.id}:${o.status}`, reason: `${o.invoice_no} is ${o.status.replace('_', ' ')} but has no parcel / tracking ID.`, evidence: ['Sent orders should have a courier record'], records: [oRec(o)], suggest: 'Add the tracking ID or check the courier panel' });
      if (o.consignment_id) { const k = String(o.consignment_id); if (!cons.has(k)) cons.set(k, []); cons.get(k).push(o); }
      const cs = String(o.courier_status || '').toLowerCase();
      if (cs.includes('delivered') && !['delivered', 'partial_delivered', 'returned', 'pending_return'].includes(o.status)) add({ rule: 'courier_conflict', feature: 'courier', risk: 55, key: `${o.id}:${o.status}:${cs}`, reason: `${o.invoice_no}: courier says “${o.courier_status}”, but the order is ${o.status.replace('_', ' ')}.`, evidence: ['Courier and order status disagree'], records: [oRec(o)], suggest: 'Update the order status from the courier' });
      if (o.status === 'delivered' && /cancel|return/.test(cs)) add({ rule: 'cancelled_as_delivered', feature: 'courier', risk: 78, key: `${o.id}:${cs}`, money: o.total - o.paid, reason: `${o.invoice_no} is marked delivered, but the courier says “${o.courier_status}”.`, evidence: ['A cancelled parcel counted as delivered inflates sales and COD'], records: [oRec(o)], suggest: 'Check with the courier and mark it returned' });
      if (DONE.includes(`'${o.status}'`) && !o.cod_received && o.total - o.paid > 0 && daysOld(o.updated_at || o.created_at) > 14) add({ rule: 'cod_not_received', feature: 'courier', risk: 48, admin: true, key: `${o.id}`, money: (o.cod_collected ?? (o.total - o.paid)), reason: `${o.invoice_no} was delivered ${daysOld(o.updated_at || o.created_at)} days ago, but COD ${money(o.cod_collected ?? (o.total - o.paid))} isn't marked received.`, evidence: ['COD should be reconciled within 2 weeks'], records: [oRec(o)], suggest: 'Check the courier payment and mark COD received' });
      if (o.status === 'pending_return' && daysOld(o.updated_at || o.created_at) > 14) add({ rule: 'return_open', feature: 'returns', risk: 35, key: `${o.id}`, reason: `${o.invoice_no} has been coming back for ${daysOld(o.updated_at || o.created_at)} days and isn't received yet.`, evidence: ['Pending returns left open'], records: [oRec(o)], suggest: 'Receive the return or chase the courier' });
      if (env.packingOn && o.packed_at && o.status === 'pending') add({ rule: 'packed_unconfirmed', feature: 'packing', risk: 40, key: `${o.id}`, reason: `${o.invoice_no} is packed but still pending (not confirmed).`, evidence: [`Packed ${String(o.packed_at).slice(0, 16)}`], records: [oRec(o)], suggest: 'Confirm the order or clear the pack' });
      if (env.packingOn && env.S().requirePacking && sent && !o.packed_at && daysOld(o.created_at) <= 60) add({ rule: 'sent_unpacked', feature: 'packing', risk: 40, key: `${o.id}`, reason: `${o.invoice_no} went to the courier without being scan-packed, while scan-packing is required.`, evidence: ['Must-pack is on in Settings'], records: [oRec(o)], suggest: 'Check the parcel contents with the courier' });
      recent.push({ o, sig: its.map((i) => `${i.product_id}x${i.qty}`).sort().join(',') });
    }
    count('orders', orders.length);
    for (const list of cons.values()) if (list.length > 1) add({ rule: 'dup_parcel', feature: 'courier', risk: 82, key: list.map((o) => o.id).join(','), reason: `Parcel ID ${list[0].consignment_id} is on ${list.length} orders: ${list.map((o) => o.invoice_no).join(', ')}.`, evidence: ['Each parcel belongs to one order'], records: list.map((o) => oRec(o)), suggest: 'Correct the parcel ID on the wrong order' });
    // duplicate orders: same phone + same items within an hour
    const byPhone = new Map(); for (const r of recent) { const k = `${r.o.customer_phone}|${r.sig}`; if (!byPhone.has(k)) byPhone.set(k, []); byPhone.get(k).push(r.o); }
    for (const list of byPhone.values()) {
      list.sort((a, b) => a.created_at.localeCompare(b.created_at));
      for (let i = 1; i < list.length; i++) {
        const a = list[i - 1]; const b = list[i];
        if (Math.abs(Date.parse(`${b.created_at}Z`) - Date.parse(`${a.created_at}Z`)) <= 3600e3) add({ rule: 'dup_order', feature: 'orders', risk: 50, key: `${a.id},${b.id}`, money: b.total, reason: `${a.invoice_no} and ${b.invoice_no} look like the same order: same phone, same items, ${Math.round(Math.abs(Date.parse(`${b.created_at}Z`) - Date.parse(`${a.created_at}Z`)) / 60000)} minutes apart.`, evidence: [`Phone ${a.customer_phone}`], records: [oRec(a), oRec(b)], suggest: 'Cancel the extra one if it is a duplicate' });
      }
    }
  });

  // ---------------- purchases & suppliers ----------------
  if (!only) run('purchases', () => {
    const ps = q('SELECT p.*, s.name AS supplier FROM purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id').all();
    count('purchases', ps.length);
    const items = new Map(); for (const i of q('SELECT i.*, st.qty AS fqty FROM purchase_items i LEFT JOIN inv_line_state st ON st.line_id = i.id').all()) { if (!items.has(i.purchase_id)) items.set(i.purchase_id, []); items.get(i.purchase_id).push(i); }
    const moved = new Map(q("SELECT ref_id, SUM(delta) AS d FROM stock_moves WHERE ref_type = 'purchase' GROUP BY ref_id").all().map((r) => [r.ref_id, r.d]));
    const rec = (p) => ({ type: 'purchase', id: p.id, label: `${po(p.id)} · ${p.supplier || 'missing supplier'}`, href: `/purchases/${p.id}`, facts: [['Date', p.date], ['Total', money(p.total)]] });
    const seen = new Map();
    for (const p of ps) {
      const its = items.get(p.id) || [];
      const sub = its.reduce((t, i) => t + i.qty * i.cost, 0);
      if (sub !== p.subtotal || p.subtotal - p.discount + p.shipping !== p.total) add({ rule: 'purchase_total', feature: 'purchases', risk: 62, admin: true, key: `${p.id}:${p.subtotal}:${p.total}`, money: Math.abs(p.subtotal - p.discount + p.shipping - p.total) + Math.abs(sub - p.subtotal), reason: `${po(p.id)}: totals don't add up — lines ${money(sub)}, subtotal ${money(p.subtotal)}, total ${money(p.total)} (discount ${money(p.discount)}, shipping ${money(p.shipping)}).`, evidence: ['Subtotal = Σ qty × cost; total = subtotal − discount + shipping'], records: [rec(p)], suggest: 'Check the purchase bill' });
      const expectQty = its.filter((i) => i.product_id).reduce((t, i) => t + (i.fqty ?? i.qty), 0);
      if (moved.has(p.id) && moved.get(p.id) !== expectQty) add({ rule: 'purchase_stock', feature: 'stock', risk: 70, key: `${p.id}:${moved.get(p.id)}:${expectQty}`, reason: `${po(p.id)} added ${moved.get(p.id)} pcs to stock, but its lines total ${expectQty} pcs.`, evidence: ['Purchase qty must equal the stock increase'], records: [rec(p)], suggest: 'Check the stock ledger for this purchase' });
      if (!p.supplier) add({ rule: 'purchase_no_supplier', feature: 'purchases', risk: 50, key: `${p.id}`, reason: `${po(p.id)} points to a supplier that doesn't exist (#${p.supplier_id}).`, evidence: ['Broken link to supplier'], records: [rec(p)], suggest: 'Choose the right supplier' });
      for (const i of its) if (i.product_id && !products.find((x) => x.id === i.product_id) && !q('SELECT 1 FROM products WHERE id = ?').get(i.product_id)) add({ rule: 'purchase_no_product', feature: 'purchases', risk: 45, key: `${i.id}`, reason: `${po(p.id)}: line “${i.name}” points to a product that no longer exists.`, evidence: ['Broken link to product'], records: [rec(p)], suggest: 'Check the purchase' });
      const sig = p.ref_no ? `ref|${p.supplier_id}|${String(p.ref_no).trim().toUpperCase()}` : `amt|${p.supplier_id}|${p.date}|${p.total}|${its.length}`;
      if (seen.has(sig)) { const a = seen.get(sig); add({ rule: 'dup_purchase', feature: 'purchases', risk: p.ref_no ? 70 : 50, admin: true, key: `${a.id},${p.id}`, money: p.total, reason: `${po(a.id)} and ${po(p.id)} look like the same purchase${p.ref_no ? ` (same supplier invoice ${p.ref_no})` : ' (same supplier, date and total)'}. Stock and supplier due may be counted twice.`, evidence: [`${p.supplier || '—'} · ${money(p.total)}`], records: [rec(a), rec(p)], suggest: 'Delete the extra purchase if it is a duplicate' }); } else seen.set(sig, p);
    }
    const pays = q('SELECT sp.*, s.name AS supplier FROM supplier_payments sp LEFT JOIN suppliers s ON s.id = sp.supplier_id').all();
    count('purchases', pays.length);
    const pk = new Map();
    for (const x of pays) { const k = `${x.supplier_id}|${x.date}|${x.amount}`; if (pk.has(k)) { const a = pk.get(k); add({ rule: 'dup_payment', feature: 'purchases', risk: 45, admin: true, key: `${a.id},${x.id}`, money: x.amount, reason: `Two payments of ${money(x.amount)} to ${x.supplier || 'a supplier'} on ${x.date}.`, evidence: [a.note || '', x.note || ''].filter(Boolean), records: [{ type: 'payment', id: a.id, label: `Payment #${a.id}`, href: `/purchases/suppliers/${x.supplier_id}`, facts: [['Amount', money(a.amount)]] }, { type: 'payment', id: x.id, label: `Payment #${x.id}`, href: `/purchases/suppliers/${x.supplier_id}`, facts: [['Amount', money(x.amount)]] }], suggest: 'Delete the extra payment if it is a duplicate' }); } else pk.set(k, x); }
  });

  // ---------------- expenses ----------------
  if (!only) run('expenses', () => {
    const ex = q('SELECT * FROM expenses').all();
    count('expenses', ex.length);
    const rec = (x) => ({ type: 'expense', id: x.id, label: `${x.category} · ${x.date}`, href: '/purchases/expenses', facts: [['Amount', money(x.amount)], ['Note', x.note || '—']] });
    const seen = new Map(); const byCat = new Map();
    for (const x of ex) {
      const k = `${x.date}|${x.category}|${x.amount}`;
      if (seen.has(k)) add({ rule: 'dup_expense', feature: 'expenses', risk: 40, admin: true, key: `${seen.get(k).id},${x.id}`, money: x.amount, reason: `Two ${x.category} expenses of ${money(x.amount)} on ${x.date}.`, evidence: ['Same date, category and amount'], records: [rec(seen.get(k)), rec(x)], suggest: 'Delete one if it was entered twice' }); else seen.set(k, x);
      if (x.date > today) add({ rule: 'future_expense', feature: 'expenses', risk: 30, key: `${x.id}:${x.date}`, reason: `${x.category} expense of ${money(x.amount)} is dated in the future (${x.date}).`, evidence: [`Today is ${today}`], records: [rec(x)], suggest: 'Correct the date' });
      if (!byCat.has(x.category)) byCat.set(x.category, []); byCat.get(x.category).push(x);
    }
    for (const list of byCat.values()) {
      if (list.length < 5) continue;
      const s = list.map((x) => x.amount).sort((a, b) => a - b); const med = s[s.length >> 1];
      for (const x of list) if (med > 0 && x.amount > med * 5) add({ rule: 'odd_expense', feature: 'expenses', risk: 32, admin: true, key: `${x.id}:${x.amount}`, money: x.amount - med, reason: `${x.category} expense of ${money(x.amount)} on ${x.date} is ${Math.round(x.amount / med)} times the usual ${money(med)}.`, evidence: [`${list.length} ${x.category} expenses compared`], records: [rec(x)], suggest: 'Check for an extra zero' });
    }
  });

  // ---------------- agent prices ----------------
  if (!only) run('agent', () => {
    if (!has('products', 'discount_price')) return;
    const disc = env.agentDiscountOn?.() ?? true;
    count('agent', products.filter((p) => p.active).length);
    for (const p of products) {
      if (!p.active) continue;
      if (p.discount_price != null && p.discount_price !== '' && (p.discount_price <= 0 || p.discount_price >= p.price)) add({ rule: 'agent_disc_invalid', feature: 'agent', risk: 30, product_id: p.id, key: `${p.id}:${p.discount_price}:${p.price}`, reason: `${p.name}: discount price ${money(p.discount_price)} is not below the price ${money(p.price)}, so agents don't see it.`, evidence: ['Discount price must be less than the price'], records: [pRec(p)], suggest: 'Correct or remove the discount price' });
      else if (p.discount_price > 0 && p.cost > 0 && p.discount_price < p.cost) add({ rule: 'agent_below_cost', feature: 'agent', risk: disc ? 72 : 45, admin: true, product_id: p.id, key: `${p.id}:${p.discount_price}:${p.cost}`, money: p.cost - p.discount_price, reason: `${p.name}: agent discount price ${money(p.discount_price)} is below the cost price ${money(p.cost)}${disc ? ' and discounts are switched on for agents' : ''}.`, evidence: ['Each sale at this price loses money'], records: [pRec(p, [['Price', money(p.price)], ['Discount', money(p.discount_price)], ['Cost', money(p.cost)]])], suggest: 'Raise the discount price above cost' });
      if (has('products', 'stock_out')) {
        if (p.stock_out && p.stock > 5) add({ rule: 'agent_stockout_wrong', feature: 'agent', risk: 25, product_id: p.id, key: `${p.id}:so`, reason: `${p.name} is shown to agents as stock out, but ${p.stock} are in stock.`, evidence: ['Agents may miss sales'], records: [pRec(p)], suggest: 'Switch stock-out off on the Agent prices page' });
      }
    }
  });

  // ---------------- customers & SMS ----------------
  if (!only) run('sms', () => {
    if (!has('sms_log')) return;
    const fails = q("SELECT * FROM sms_log WHERE ok = 0 AND created_at >= datetime('now', '-7 days') ORDER BY id DESC").all();
    count('sms', q("SELECT COUNT(*) AS n FROM sms_log WHERE created_at >= datetime('now', '-7 days')").get().n);
    if (fails.length >= 3) add({ rule: 'sms_failed', feature: 'sms', risk: 35, key: `${fails[0].id}`, reason: `${fails.length} SMS failed to send in the last 7 days.`, evidence: fails.slice(0, 3).map((f) => `${String(f.created_at).slice(0, 16)} to ${f.phone}: ${String(f.response || '').slice(0, 60)}`), records: fails.slice(0, 20).map((f) => ({ type: 'sms', id: f.id, label: `${f.kind || 'SMS'} to ${f.phone}`, href: f.order_id ? `/orders/${f.order_id}` : '/settings', facts: [['When', String(f.created_at).slice(0, 16)]] })), suggest: 'Check the SMS balance and settings' });
    const dups = q("SELECT phone, message, COUNT(*) AS n, MIN(id) AS a, MAX(id) AS b FROM sms_log WHERE ok = 1 AND created_at >= datetime('now', '-7 days') GROUP BY phone, message HAVING n > 1").all();
    if (dups.length) add({ rule: 'sms_dup', feature: 'sms', risk: 20, key: dups.map((d) => d.b).join(','), reason: `${dups.length} SMS message${dups.length > 1 ? 's were' : ' was'} sent more than once to the same number in the last 7 days.`, evidence: dups.slice(0, 3).map((d) => `${d.phone}: ${d.n} times`), records: dups.slice(0, 20).map((d) => ({ type: 'sms', id: d.b, label: `${d.phone} ×${d.n}`, href: '/settings', facts: [] })), suggest: 'Check for double sends' });
  });

  // ---------------- staff activity (facts and patterns only) ----------------
  if (!only) run('staff', () => {
    const tzH = Number(String(tz).match(/-?\d+(\.\d+)?/)?.[0]) || 0;
    const night = q(`SELECT created_by AS who, COUNT(*) AS n FROM orders WHERE created_by IS NOT NULL AND created_at >= datetime('now', '-30 days')
      AND CAST(strftime('%H', created_at, '${tzH >= 0 ? '+' : ''}${tzH} hours') AS INTEGER) BETWEEN 1 AND 5 GROUP BY created_by HAVING n >= 3`).all();
    count('staff', q("SELECT COUNT(*) AS n FROM orders WHERE created_at >= datetime('now', '-30 days')").get().n);
    for (const r of night) add({ rule: 'odd_hours', feature: 'staff', risk: 15, key: `${r.who}:${r.n}`, reason: `${r.n} orders were created by ${r.who} between 1 am and 6 am in the last 30 days.`, evidence: ['Activity at unusual hours (a fact, not an accusation)'], records: [{ type: 'user', id: r.who, label: r.who, href: '/orders', facts: [] }], suggest: 'No action needed if this was planned' });
    const canc = q(`SELECT user_name AS who, COUNT(*) AS n FROM order_events WHERE kind = 'status' AND message LIKE '%cancel%' AND user_name IS NOT NULL AND created_at >= datetime('now', '-30 days') GROUP BY user_name`).all();
    const totalC = canc.reduce((t, r) => t + r.n, 0);
    for (const r of canc) if (r.n >= 10 && canc.length > 1 && r.n > totalC * 0.6) add({ rule: 'many_cancels', feature: 'staff', risk: 20, key: `${r.who}:${r.n}`, reason: `${r.who} made ${r.n} of the ${totalC} cancellations in the last 30 days.`, evidence: ['A pattern worth a look, not an accusation'], records: [{ type: 'user', id: r.who, label: r.who, href: '/orders?status=cancelled', facts: [] }], suggest: 'Check the reasons for these cancellations' });
  });

  // ---------------- security ----------------
  if (!only) run('security', () => {
    const admins = q("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get().n;
    count('security', q('SELECT COUNT(*) AS n FROM users').get().n);
    if (admins > 3) add({ rule: 'many_admins', feature: 'security', risk: 30, key: `${admins}`, reason: `${admins} active users are admins. Admins can see costs, profit and change everything.`, evidence: ['Give staff the staff or manager role when possible'], records: [{ type: 'user', id: 'admins', label: `${admins} admins`, href: '/users', facts: [] }], suggest: 'Review user roles' });
    const stale = q("SELECT id, name, last_login_at FROM users WHERE active = 1 AND role = 'admin' AND (last_login_at IS NULL OR last_login_at < datetime('now', '-90 days'))").all();
    for (const u of stale) add({ rule: 'stale_admin', feature: 'security', risk: 25, key: `${u.id}`, reason: `Admin account “${u.name}” hasn't been used for 90+ days but is still active.`, evidence: [u.last_login_at ? `Last login ${String(u.last_login_at).slice(0, 10)}` : 'Never logged in'], records: [{ type: 'user', id: u.id, label: u.name, href: '/users', facts: [] }], suggest: 'Deactivate it if no longer needed' });
  });

  return { findings: out, scanned };
}
