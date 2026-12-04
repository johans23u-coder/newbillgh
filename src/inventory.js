// Inventory: dashboard, add products (form + CSV import), stock ledger, low-stock alerts.
import { esc, tk, fmtDate, ago, qs, initials, inventoryTabs, productSourceTable } from './views.js';
import { normalizePhone, expEnd } from './db.js';
import * as C from './charts.js';

export function install(ctx) {
  const { on, db, repo, page, send, redirect, formBody, attempt, back, S, UserError, tz } = ctx;
  const q = (sql) => db.prepare(sql);

  // ------------------------------------------------------------ data
  function stats() {
    const t = q(`SELECT COUNT(*) AS products, COALESCE(SUM(active),0) AS active,
        COALESCE(SUM(MAX(stock,0)),0) AS units, COALESCE(SUM(MAX(stock,0) * cost),0) AS costValue, COALESCE(SUM(MAX(stock,0) * price),0) AS retailValue,
        COALESCE(SUM(active = 1 AND stock <= 0),0) AS outOfStock FROM products WHERE deleted_at IS NULL`).get();
    t.low = repo.lowStockProducts().filter((p) => p.stock > 0).length;
    const days = [];
    const map = new Map(q(`SELECT date(created_at, ?) AS d, SUM(CASE WHEN delta > 0 THEN delta ELSE 0 END) AS i, SUM(CASE WHEN delta < 0 THEN -delta ELSE 0 END) AS o
      FROM stock_moves WHERE created_at >= datetime('now', '-30 days') GROUP BY d`).all(tz).map((r) => [r.d, r]));
    for (let k = 29; k >= 0; k--) {
      const d = new Date(Date.now() + Number(tz.match(/-?\d+/)[0]) * 3600e3 - k * 86400e3).toISOString().slice(0, 10);
      days.push({ d, i: map.get(d)?.i || 0, o: map.get(d)?.o || 0 });
    }
    t.days = days;
    t.categories = q(`SELECT COALESCE(NULLIF(category,''),'Uncategorised') AS label, SUM(MAX(stock,0) * cost) AS value FROM products WHERE deleted_at IS NULL GROUP BY 1 ORDER BY value DESC`).all();
    t.topSellers = q(`SELECT p.id, p.name, p.sku, p.stock, -SUM(m.delta) AS qty FROM stock_moves m JOIN products p ON p.id = m.product_id
      WHERE m.reason LIKE 'Order%' AND m.delta < 0 AND m.created_at >= datetime('now', '-30 days') GROUP BY p.id ORDER BY qty DESC LIMIT 8`).all();
    t.slow = q(`SELECT p.* FROM products p WHERE p.active = 1 AND p.stock > 0 AND NOT EXISTS (
      SELECT 1 FROM stock_moves m WHERE m.product_id = p.id AND m.delta < 0 AND m.created_at >= datetime('now', '-30 days')) ORDER BY p.stock * p.cost DESC LIMIT 8`).all();
    t.recent = repo.stockMoves({ limit: 10 }).rows;
    return t;
  }

  function parseCsv(text) {
    const rows = [];
    for (const raw of String(text || '').split(/\r?\n/)) {
      if (!raw.trim()) continue;
      const cells = []; let cur = ''; let inQ = false;
      for (let i = 0; i < raw.length; i++) {
        const c = raw[i];
        if (inQ) { if (c === '"' && raw[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') inQ = false; else cur += c; }
        else if (c === '"') inQ = true;
        else if (c === ',' || c === '\t') { cells.push(cur.trim()); cur = ''; }
        else cur += c;
      }
      cells.push(cur.trim());
      rows.push(cells);
    }
    if (rows.length && /name/i.test(rows[0][0] || '') && /sku|price/i.test(rows[0].join(' '))) rows.shift(); // header
    return rows;
  }

  function importCsv(text, _opts, user) {
    const out = { added: 0, updated: 0, errors: [] };
    parseCsv(text).forEach((r, n) => {
      const [name, sku, price, cost, , category, reorder] = r; // stock column is ignored: stock only comes in through purchases
      try {
        const existing = sku ? repo.getProductBySku(sku) : null;
        if (existing) {
          repo.saveProduct({ id: existing.id, name: name || existing.name, sku: existing.sku, price: price === '' || price === undefined ? existing.price : price,
            cost: cost === '' || cost === undefined ? existing.cost : cost, stock: existing.stock,
            category: category ?? existing.category, active: existing.active, image_url: existing.image_url, reorder_level: reorder ?? existing.reorder_level }, user);
          out.updated++;
        } else {
          repo.saveProduct({ name, sku, price, cost, stock: 0, category, active: 1, reorder_level: reorder }, user);
          out.added++;
        }
      } catch (e) {
        if (!(e instanceof UserError)) throw e;
        out.errors.push(`Line ${n + 1}: ${e.message}`);
      }
    });
    return out;
  }

  // ------------------------------------------------------------ pages
  on('GET', '/inventory', (req, res) => {
    const t = stats();
    const body = `${inventoryTabs('dash')}
${C.kpis([
  { label: 'Products', value: t.active, sub: `${t.products} incl. hidden` },
  { label: 'Units in stock', value: t.units },
  { label: 'Stock value (cost)', value: t.costValue, money: true, sub: `retail ${tk(t.retailValue)}` },
  { label: 'Low stock', value: t.low, href: '/inventory/low-stock', cls: t.low ? 'hot' : '' },
  { label: 'Out of stock', value: t.outOfStock, href: '/inventory/low-stock', cls: t.outOfStock ? 'bad' : '' },
])}
<div class="grid2 wide-left">
  <section class="card"><div class="row"><h2>Stock in vs out · 30 days</h2><a href="/inventory/ledger">Stock ledger →</a></div>
    ${C.line(t.days.map((d) => d.d.slice(8)), [{ name: 'In (purchases, returns)', values: t.days.map((d) => d.i), color: '#2f7d4f' }, { name: 'Out (orders, damage)', values: t.days.map((d) => d.o), color: '#d9644a' }], { money: false })}
  </section>
  <section class="card"><h2>Stock value by category</h2>${C.donut(t.categories, { center: tk(t.costValue), sub: 'at cost', money: true })}</section>
</div>
<div class="grid3">
  <section class="card"><h2>Best sellers · 30 days</h2>${C.hbars(t.topSellers.map((p) => ({ label: p.name, value: p.qty, sub: `${p.stock} left` })))}</section>
  <section class="card"><h2>Not moving · 30 days</h2>${t.slow.length ? `<table>${t.slow.map((p) => `<tr><td>${esc(p.name)}</td><td class="r">${p.stock}</td><td class="r muted">${tk(p.stock * p.cost)}</td></tr>`).join('')}</table><p class="muted">Stock with no sales in 30 days. Consider a promotion.</p>` : '<p class="muted">Everything is moving.</p>'}</section>
  <section class="card"><h2>Latest stock moves</h2><ul class="events">${t.recent.map((m) => `<li><time>${ago(m.created_at)}</time> <b class="${m.delta > 0 ? 'ok-text' : 'error-text'}">${m.delta > 0 ? '+' : ''}${m.delta}</b> ${esc(m.name)} <small class="muted">${esc(m.reason)}</small></li>`).join('') || '<li class="muted">No moves yet.</li>'}</ul></section>
</div>`;
    page(req, res, 'Inventory', body, { active: 'products' });
  }, { perm: 'inventory.dashboard:view' });

  const addView = (req, res, extra = {}, status = 200) => page(req, res, 'Add products', `${inventoryTabs('add')}
${extra.error ? `<p class="error">${esc(extra.error)}</p>` : ''}
${extra.result ? `<div class="flash ${extra.result.errors.length ? 'error' : 'ok'}">Imported: ${extra.result.added} added, ${extra.result.updated} updated${extra.result.errors.length ? `<br>${extra.result.errors.slice(0, 10).map(esc).join('<br>')}` : ''}</div>` : ''}
<div class="grid2">
<section class="card"><h2>Add a product</h2>
<form method="post" action="/inventory/add">
  <label>Name <input name="name" required value="${esc(extra.values?.name)}"></label>
  <div class="grid2"><label>SKU / barcode <input name="sku" value="${esc(extra.values?.sku)}" placeholder="GH-001"></label>
  <label>Category <input name="category" list="cats" value="${esc(extra.values?.category)}"></label></div>
  <datalist id="cats">${repo.productCategories().map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
  <div class="grid2"><label>Selling price (৳) <input name="price" type="number" min="0" required value="${esc(extra.values?.price ?? '')}"></label>
  <label>Cost price (৳) <input name="cost" type="number" min="0" value="${esc(extra.values?.cost ?? '')}"></label></div>
  <div class="grid2"><div class="stock-ro"><span>Stock</span><b>0</b><small class="muted">add stock with a <a href="/purchases/new">purchase</a></small></div>
  <label>Low-stock alert at <input name="reorder_level" type="number" min="0" placeholder="default ${S().lowStock}" value="${esc(extra.values?.reorder_level ?? '')}"></label></div>
  <div class="photo-field"><span class="ph-prev" data-photo-preview>${extra.values?.image_url ? `<img src="${esc(extra.values?.image_url)}" alt="">` : '📷'}</span>
    <label class="grow">Product photo <small class="muted">(JPG/PNG from your phone or computer)</small><input type="file" accept="image/*" data-photo></label></div>
  <input type="hidden" name="image_data">
  <label>…or image link <small class="muted">(optional)</small><input name="image_url" placeholder="https://…" value="${esc(extra.values?.image_url)}"></label>
  <div class="actions"><button class="btn">Add product</button><button class="btn ghost" name="again" value="1">Add &amp; add another</button></div>
</form></section>
<section class="card"><h2>Import many (CSV)</h2>
<p class="muted">One product per line: <code>name, sku, price, cost, stock, category, low-stock level</code>. A header row is fine. Copy straight from Excel or Google Sheets (tabs work too). Existing SKUs are updated. The stock column is ignored — stock comes in through purchases.</p>
<form method="post" action="/inventory/import">
  <textarea name="csv" rows="9" placeholder="Garnish Box Classic, GB-01, 650, 400, 40, Boxes, 5&#10;Herb Pack, HP-01, 220, 120, 60, Herbs"></textarea>
  <button class="btn ghost">Import</button>
</form></section>
</div>`, { status, active: 'products' });

  on('GET', '/inventory/add', (req, res) => addView(req, res), { perm: 'inventory.products:edit' });
  on('POST', '/inventory/add', async (req, res) => {
    const b = await formBody(req, 4e6);
    const values = Object.fromEntries(b);
    try {
      if (values.image_data) values.image_url = await ctx.savePhoto(values.image_data);
      delete values.image_data;
      const newId = repo.saveProduct({ ...values, stock: 0, active: true }, req.user); // stock comes in through purchases
      const flagged = ctx.auditor && newId ? ctx.auditor.productSaved(null, newId, req.user, { warned: values.audit_ack === '1' }) : [];
      redirect(res, b.get('again') ? '/inventory/add' : '/products', flagged.length && ctx.can(req.user, 'admin')
        ? { type: 'warn', text: `Added “${values.name}”. 🛡 Auditor: ${flagged[0].reason}`, link: { href: ctx.auditorLink ? ctx.auditorLink(req.user) : '/inventory/auditor', label: 'Review alert' } }
        : { type: 'ok', text: `Added “${values.name}”` });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      addView(req, res, { error: e.message, values }, 400);
    }
  }, { perm: 'inventory.products:edit' });
  on('POST', '/inventory/import', async (req, res) => {
    const b = await formBody(req);
    if (!String(b.get('csv') || '').trim()) return addView(req, res, { error: 'Paste at least one line' }, 400);
    addView(req, res, { result: importCsv(b.get('csv'), {}, req.user) });
  }, { perm: 'inventory.products:edit' });

  // ------------------------------------------------------------ stock ledger
  const refLink = (m) => (m.ref_type === 'order' ? `<a href="/orders/${m.ref_id}">${esc(m.note || `Order #${m.ref_id}`)}</a>`
    : m.ref_type === 'purchase' ? `<a href="/purchases/${m.ref_id}">${esc(m.note || `Purchase #${m.ref_id}`)}</a>` : esc(m.note || ''));

  on('GET', '/inventory/ledger', (req, res) => {
    const sp = req.url_.searchParams;
    const f = { product: Number(sp.get('product')) || '', reason: sp.get('reason') || '', from: sp.get('from') || '', to: sp.get('to') || '' };
    const pg = Math.max(1, Number(sp.get('page')) || 1);
    const size = 100;
    const { rows, total } = repo.stockMoves({ productId: f.product, reason: f.reason, from: f.from, to: f.to, limit: size, offset: (pg - 1) * size });
    const prod = f.product ? repo.getProduct(f.product) : null;
    const pages = Math.max(1, Math.ceil(total / size));
    const body = `${inventoryTabs('ledger')}
<form class="filters" method="get">
  <select name="product"><option value="">All products</option>${repo.listProducts({ deleted: 'all' }).map((p) => `<option value="${p.id}" ${p.id === f.product ? 'selected' : ''}>${esc(p.name)}${p.sku ? ` (${esc(p.sku)})` : ''}</option>`).join('')}</select>
  <select name="reason"><option value="">All reasons</option>${repo.stockReasons().map((r) => `<option ${r === f.reason ? 'selected' : ''}>${esc(r)}</option>`).join('')}</select>
  <input type="date" name="from" value="${esc(f.from)}"><input type="date" name="to" value="${esc(f.to)}">
  <button class="btn ghost">Filter</button>${Object.values(f).some(Boolean) ? '<a href="/inventory/ledger">Clear</a>' : ''}
  <a class="btn ghost" href="/inventory/ledger.csv${qs(f)}">Export CSV</a>
</form>
${prod ? `<div class="tiles kpis">${['In stock', 'Cost value'].map((l, i) => `<div class="tile kpi" style="--i:${i}"><span>${l}</span><strong>${i ? tk(prod.stock * prod.cost) : prod.stock}</strong></div>`).join('')}<div class="tile kpi"><span>${esc(prod.name)}</span><strong><a href="/products?edit=${prod.id}">Edit product</a></strong></div></div>` : ''}
<div class="card flush">${rows.length ? `<table><thead><tr><th>Time</th><th>Product</th><th>Reason</th><th>Reference</th><th class="r">Change</th><th class="r">Balance</th><th>By</th></tr></thead><tbody>
${rows.map((m) => `<tr><td><small>${fmtDate(m.created_at)}</small></td><td><a href="/inventory/ledger?product=${m.product_id}">${esc(m.name)}</a>${m.sku ? `<br><small class="muted">${esc(m.sku)}</small>` : ''}</td>
<td>${esc(m.reason)}</td><td><small>${refLink(m)}</small></td><td class="r"><b class="${m.delta > 0 ? 'ok-text' : 'error-text'}">${m.delta > 0 ? '+' : ''}${m.delta}</b></td><td class="r">${m.balance}</td><td><small>${esc(m.user_name || '—')}</small></td></tr>`).join('')}
</tbody></table>` : '<p class="muted empty">No stock moves found.</p>'}</div>
${pages > 1 ? `<p class="pager">${pg > 1 ? `<a href="/inventory/ledger${qs({ ...f, page: pg - 1 })}">← Prev</a>` : ''} Page ${pg} of ${pages} ${pg < pages ? `<a href="/inventory/ledger${qs({ ...f, page: pg + 1 })}">Next →</a>` : ''}</p>` : ''}`;
    page(req, res, 'Stock ledger', body, { active: 'products' });
  }, { perm: 'inventory.ledger:view' });

  on('GET', '/inventory/ledger.csv', (req, res) => {
    const sp = req.url_.searchParams;
    const { rows } = repo.stockMoves({ productId: Number(sp.get('product')) || null, reason: sp.get('reason'), from: sp.get('from'), to: sp.get('to'), limit: 100000 });
    const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const lines = ['time,product,sku,reason,reference,change,balance,user', ...rows.map((m) => [fmtDate(m.created_at), m.name, m.sku, m.reason, m.note, m.delta, m.balance, m.user_name].map(cell).join(','))];
    send(res, 200, `﻿${lines.join('\r\n')}`, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="stock-ledger.csv"' });
  }, { perm: 'inventory.ledger:view&export:view' });

  // ------------------------------------------------------------ lots & expiry (product log)
  const today = () => new Date(Date.now() + Number(tz.match(/-?\d+/)[0]) * 3600e3).toISOString().slice(0, 10);
  const daysTo = (d) => Math.round((Date.parse(`${expEnd(d)}T00:00:00Z`) - Date.parse(`${today()}T00:00:00Z`)) / 86400e3);
  const expBadge = (e, left) => {
    if (!e) return '<span class="muted">—</span>';
    const d = daysTo(e);
    if (!left) return `<span class="muted">${esc(e)}</span>`;
    return d < 0 ? `<span class="badge s-cancelled">Expired ${esc(e)}</span>` : d <= 30 ? `<span class="badge s-on_hold">${esc(e)} · ${d}d left</span>` : esc(e);
  };
  on('GET', '/inventory/lots', (req, res) => {
    const sp = req.url_.searchParams;
    const pid = Number(sp.get('product')) || null;
    const lotId = Number(sp.get('lot')) || null;
    const orderQ = (sp.get('order') || '').trim().slice(0, 40);
    const prods = repo.listProducts({ deleted: 'all' });
    const supName = new Map((ctx.purchases?.suppliers({ includeInactive: true }) || []).map((s) => [s.id, s.name]));
    const soon = q(`SELECT l.*, p.name FROM lots l JOIN products p ON p.id = l.product_id WHERE l.qty_left > 0 AND l.expiry GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND (CASE WHEN substr(l.expiry, 9, 2) = '00' THEN date(substr(l.expiry, 1, 7) || '-01', '+1 month', '-1 day') ELSE l.expiry END) <= date(?, '+30 days') ORDER BY l.expiry`).all(today());
    let body = `${inventoryTabs('lots')}
<form class="filters" method="get"><select name="product" data-autosubmit><option value="">Choose a product to see its log…</option>${prods.map((p) => `<option value="${p.id}" ${p.id === pid ? 'selected' : ''}>${esc(p.name)}${p.sku ? ` (${esc(p.sku)})` : ''}</option>`).join('')}</select><button class="btn ghost">Show</button>${pid ? '<a href="/inventory/lots">All lots</a>' : ''}</form>
<p class="muted">Every purchase line is a lot. Orders take stock from the oldest lot first (first in, first out). Stock from before lots were used (opening stock, manual adjustments) counts as the oldest.</p>
<form class="filters order-trace-form" method="get" id="order-trace"><label class="grow">🔎 Order product log — which supplier and batch did the customer get?
  <input name="order" value="${esc(orderQ)}" placeholder="Invoice number (e.g. GH00012) or customer phone" autocomplete="off"></label><button class="btn ghost">Find order</button>${orderQ ? '<a href="/inventory/lots">Clear</a>' : ''}</form>`;
    if (orderQ) {
      const phone = normalizePhone(orderQ);
      const orders = q(`SELECT id FROM orders WHERE invoice_no = ? COLLATE NOCASE ${phone ? 'OR customer_phone = ?' : ''} ORDER BY id DESC LIMIT 20`).all(...(phone ? [orderQ, phone] : [orderQ])).map((r) => repo.getOrder(r.id));
      body += orders.length ? orders.map((o) => `<section class="card flush trace-card"><div class="row pad"><h2><a href="/orders/${o.id}">${esc(o.invoice_no)}</a> <small class="muted">${esc(o.customer_name)} · ${esc(o.customer_phone)} · ${fmtDate(o.created_at)}</small></h2><span class="badge s-${esc(o.status)}">${esc(String(o.status).replace(/_/g, ' '))}</span></div>
${productSourceTable(o, repo.orderTrace(o.id))}</section>`).join('') : `<p class="warn">No order found for “${esc(orderQ)}”. Use the full invoice number or the customer’s phone.</p>`;
      return page(req, res, 'Lots & expiry', body, { active: 'products' });
    }
    if (!pid) {
      const lots = q(`SELECT l.*, p.name, p.sku, (SELECT COALESCE(SUM(qty),0) FROM lot_allocations WHERE lot_id = l.id) AS sold FROM lots l JOIN products p ON p.id = l.product_id ORDER BY l.received_at DESC, l.id DESC LIMIT 300`).all();
      body += `${soon.length ? `<section class="card warn-card"><h2>⚠ Expired or expiring within 30 days</h2><table><thead><tr><th>Product</th><th>Lot</th><th>Expiry</th><th class="r">Left</th></tr></thead><tbody>
${soon.map((l) => `<tr><td><a href="/inventory/lots?product=${l.product_id}">${esc(l.name)}</a></td><td>${esc(l.lot_no || '—')}</td><td>${expBadge(l.expiry, l.qty_left)}</td><td class="r"><b>${l.qty_left}</b></td></tr>`).join('')}</tbody></table></section>` : ''}
<div class="card flush">${lots.length ? `<table><thead><tr><th>Received</th><th>Product</th><th>Lot / batch</th><th>Expiry</th><th>Supplier</th><th>Purchase</th><th class="r">In</th><th class="r">Sold</th><th class="r">Left</th></tr></thead><tbody>
${lots.map((l) => `<tr><td><small>${esc(String(l.received_at).slice(0, 10))}</small></td><td><a href="/inventory/lots?product=${l.product_id}">${esc(l.name)}</a></td><td><b>${esc(l.lot_no || '—')}</b></td><td>${expBadge(l.expiry, l.qty_left)}</td>
<td>${l.supplier_id ? `<a href="/purchases/suppliers/${l.supplier_id}">${esc(supName.get(l.supplier_id) || '—')}</a>` : '—'}</td><td>${l.purchase_id ? `<a href="/purchases/${l.purchase_id}">PO-${String(l.purchase_id).padStart(4, '0')}</a>` : '—'}</td>
<td class="r">${l.qty_in}</td><td class="r">${l.sold}</td><td class="r"><b>${l.qty_left}</b></td></tr>`).join('')}</tbody></table>` : '<p class="muted empty">No lots yet. Lots are created when you save a purchase.</p>'}</div>`;
    } else {
      const p = repo.getProduct(pid);
      if (!p) return redirect(res, '/inventory/lots');
      const lots = repo.lotsForProduct(pid);
      const trace = repo.lotTrace({ productId: pid, lotId });
      const tracked = lots.reduce((a, l) => a + l.qty_left, 0);
      const next = repo.nextLot(pid);
      body += `${C.kpis([
  { label: 'In stock', value: p.stock },
  { label: 'In lots', value: tracked, sub: `${Math.max(0, p.stock - tracked)} without lot` },
  { label: 'Next to sell (FIFO)', html: next ? `<b>${esc(next.lot_no || 'no lot no.')}</b>${next.expiry ? `<small class="kpi-sub">exp ${esc(next.expiry)}</small>` : ''}` : '<span class="muted">stock without lot</span>' },
  { label: 'Customers received', value: new Set(trace.map((t) => t.customer_phone)).size },
])}
<div class="grid2 wide-left">
<section class="card flush"><h2 class="pad">Product log · ${esc(p.name)}${lotId ? ` <small class="muted">lot filter on — <a href="/inventory/lots?product=${pid}">show all</a></small>` : ''}</h2>
${trace.length ? `<table><thead><tr><th>Date</th><th>Customer</th><th>Order</th><th>Lot / batch</th><th>Expiry</th><th>Supplier</th><th class="r">Qty</th></tr></thead><tbody>
${trace.map((t) => `<tr><td><small>${fmtDate(t.created_at)}</small></td><td><b>${esc(t.customer_name)}</b><br><small class="muted">${esc(t.customer_phone)}</small></td><td><a href="/orders/${t.order_id}">${esc(t.invoice_no)}</a><br><small class="muted">${esc(String(t.status).replace(/_/g, ' '))}</small></td>
<td><a href="/inventory/lots?product=${pid}&lot=${t.lot_id}">${esc(t.lot_no || '—')}</a></td><td>${t.expiry ? esc(t.expiry) : '—'}</td><td>${t.supplier_id ? esc(supName.get(t.supplier_id) || '—') : '—'}</td><td class="r">${t.qty}</td></tr>`).join('')}</tbody></table>`
  : '<p class="muted empty">No customer has received units from a lot of this product yet.</p>'}</section>
<section class="card flush"><h2 class="pad">Lots (oldest first)</h2>${lots.length ? `<table><thead><tr><th>Lot</th><th>Expiry</th><th>Supplier</th><th class="r">In</th><th class="r">Left</th></tr></thead><tbody>
${lots.map((l) => `<tr class="${l.qty_left ? '' : 'muted'}"><td><a href="/inventory/lots?product=${pid}&lot=${l.id}"><b>${esc(l.lot_no || '—')}</b></a><br><small class="muted">${esc(String(l.received_at).slice(0, 10))}${l.purchase_id ? ` · <a href="/purchases/${l.purchase_id}">PO-${String(l.purchase_id).padStart(4, '0')}</a>` : ''}</small></td>
<td>${expBadge(l.expiry, l.qty_left)}</td><td>${l.supplier_id ? `<a href="/purchases/suppliers/${l.supplier_id}">${esc(supName.get(l.supplier_id) || '—')}</a>` : '—'}</td><td class="r">${l.qty_in}</td><td class="r"><b>${l.qty_left}</b></td></tr>`).join('')}</tbody></table>` : '<p class="muted empty">No lots for this product yet.</p>'}</section>
</div>`;
    }
    page(req, res, 'Lots & expiry', body, { active: 'products' });
  }, { perm: 'inventory.lots:view' });

  // ------------------------------------------------------------ low stock
  on('GET', '/inventory/low-stock', (req, res) => {
    const rows = repo.lowStockProducts();
    const body = `${inventoryTabs('low')}
<p class="muted">Products at or below their low-stock level (default ${S().lowStock}; set per product). “Suggested” = enough for twice the alert level plus pending orders.</p>
${rows.length ? `<form method="get" action="/purchases/new" class="card flush">
<table><thead><tr><th class="w1"><input type="checkbox" data-check-all="pick" aria-label="Select all"></th><th>Product</th><th class="r">In stock</th><th class="r">Alert at</th><th class="r">Waiting (pending)</th><th class="r">Sold 30d</th><th class="r">Days left</th><th class="r">Suggested order</th></tr></thead><tbody>
${rows.map((p) => `<tr class="${p.stock <= 0 ? 'row-short' : ''}"><td><input type="checkbox" name="pick" value="${p.id}:${p.suggest || 1}"></td>
<td class="prod-cell">${p.image_url ? `<img src="${esc(p.image_url)}" class="thumb" alt="">` : `<span class="ph">${initials(p.name)}</span>`}<span><a href="/inventory/ledger?product=${p.id}">${esc(p.name)}</a>${p.sku ? `<br><small class="muted">${esc(p.sku)}</small>` : ''}</span></td>
<td class="r"><b class="${p.stock <= 0 ? 'error-text' : 'warn-text'}">${p.stock}</b></td>
<td class="r"><small>${p.level}${p.reorder_level === null ? ' (default)' : ''}</small></td><td class="r">${p.pending_qty || '—'}</td><td class="r">${p.sold_30d || '—'}</td>
<td class="r">${p.days_left === null ? '—' : p.days_left <= 3 ? `<b class="error-text">${p.days_left}</b>` : p.days_left}</td><td class="r"><b>${p.suggest}</b></td></tr>`).join('')}
</tbody></table>
<div class="pad actions"><button class="btn">🛒 Create purchase for selected</button><a class="btn ghost" href="/orders/needed" target="_blank">Products needed for pending orders</a></div>
</form>` : '<div class="card empty-state"><h2>✓ All stocked up</h2><p class="muted">No product is at or below its alert level.</p></div>'}`;
    page(req, res, 'Low stock', body, { active: 'products' });
  }, { perm: 'inventory.low:view' });

  ctx.inventoryStats = stats;
}
