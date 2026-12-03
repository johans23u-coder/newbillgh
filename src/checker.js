// 🤖 Stock & cost checker: looks for typing mistakes in cost price and stock, especially numbers that were
// swapped (qty typed in the cost box and cost in the qty box, or a product's cost and stock exchanged).
// It compares every product with its own purchase history, selling price, stock ledger and batches.

const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const off = (a, b) => (a > 0 && b > 0 ? Math.abs(Math.log(a / b)) : Infinity); // 0 = same, ln 3 ≈ 1.1 = 3× apart
const FAR = Math.log(3); const NEAR = 0.35; // "3× different" vs "within about 40%"
const po = (id) => `PO-${String(id).padStart(4, '0')}`;

/** Check one purchase line against the product's other purchases and selling price. */
function lineFindings(L, others, product) {
  const out = [];
  const costs = others.map((o) => o.cost).filter((c) => c > 0);
  const qtys = others.map((o) => o.qty).filter((q) => q > 0);
  const base = { pid: product.id, product, ref: `line${L.id}`, links: [{ href: `/purchases/${L.purchase_id}`, label: `Open ${po(L.purchase_id)}` }] };
  if (costs.length) {
    const medC = median(costs); const medQ = median(qtys);
    const now = off(L.cost, medC);
    if (now > FAR && off(L.qty, medC) < NEAR && (!medQ || off(L.cost, medQ) < 1)) {
      out.push({ ...base, type: 'swap_line', level: 'high', title: 'Qty and cost look swapped in a purchase',
        detail: `${po(L.purchase_id)} (${L.date}) has qty ${L.qty} at ৳${L.cost} each. This product usually costs about ৳${Math.round(medC)}${medQ ? ` and comes ${Math.round(medQ)} at a time` : ''}, so it was probably qty ${L.cost} at ৳${L.qty}.`, values: `${L.qty}/${L.cost}` });
    } else if (now > FAR) {
      out.push({ ...base, type: 'odd_cost', level: 'medium', title: `Purchase cost is ${L.cost > medC ? 'much higher' : 'much lower'} than usual`,
        detail: `${po(L.purchase_id)} (${L.date}): ৳${L.cost} each. Other purchases of this product cost about ৳${Math.round(medC)}. Check for a missing or extra digit.`, values: `${L.cost}` });
    }
  } else if (product.price > 0 && L.cost > product.price * 1.2) {
    const swapFits = L.qty > 0 && L.qty < product.price;
    out.push({ ...base, type: swapFits ? 'swap_line' : 'odd_cost', level: swapFits ? 'high' : 'medium',
      title: swapFits ? 'Qty and cost may be swapped in a purchase' : 'Purchase cost is higher than the selling price',
      detail: `${po(L.purchase_id)} (${L.date}): qty ${L.qty} at ৳${L.cost} each, but it sells for ৳${product.price}.${swapFits ? ` Qty ${L.cost} at ৳${L.qty} would make sense.` : ''}`, values: `${L.qty}/${L.cost}` });
  }
  return out;
}

export function install(ctx) {
  const { on, db, page, redirect, formBody, can, V, back } = ctx;
  const esc = V.esc;
  const q = (sql) => db.prepare(sql);
  db.exec('CREATE TABLE IF NOT EXISTS checker_ignored (key TEXT PRIMARY KEY, by_name TEXT, at TEXT NOT NULL DEFAULT (datetime(\'now\')))');

  function run({ productIds = null, lineIds = null } = {}) {
    const products = q('SELECT id, name, sku, price, cost, stock FROM products WHERE deleted_at IS NULL').all()
      .filter((p) => !productIds || productIds.includes(p.id));
    const lines = q('SELECT i.id, i.purchase_id, i.product_id, i.qty, i.cost, p.date FROM purchase_items i JOIN purchases p ON p.id = i.purchase_id WHERE i.product_id IS NOT NULL ORDER BY p.date, i.id').all();
    const byProduct = new Map();
    for (const l of lines) { if (!byProduct.has(l.product_id)) byProduct.set(l.product_id, []); byProduct.get(l.product_id).push(l); }
    const ledger = new Map(q('SELECT product_id, balance FROM stock_moves WHERE id IN (SELECT MAX(id) FROM stock_moves GROUP BY product_id)').all().map((r) => [r.product_id, r.balance]));
    const lotsLeft = new Map(q('SELECT product_id, SUM(qty_left) AS n FROM lots GROUP BY product_id').all().map((r) => [r.product_id, r.n]));
    const since = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10);
    const found = [];
    for (const p of products) {
      const mine = byProduct.get(p.id) || [];
      const edit = { href: `/products?edit=${p.id}`, label: 'Edit product' };
      const hist = { href: `/inventory/ledger?product=${p.id}`, label: 'Stock history' };
      // purchase lines
      let swappedLine = false;
      for (const L of mine) {
        if (lineIds ? !lineIds.includes(L.id) : L.date < since) continue;
        const f = lineFindings(L, mine.filter((o) => o.id !== L.id), p);
        if (f.some((x) => x.type === 'swap_line')) swappedLine = true;
        found.push(...f);
      }
      if (lineIds) continue; // after a purchase: only its own lines
      const medC = median(mine.map((l) => l.cost).filter((c) => c > 0));
      // product cost and stock exchanged?
      if (medC && p.stock > 0 && p.cost > 0 && off(p.stock, medC) < NEAR && off(p.cost, medC) > FAR) {
        found.push({ pid: p.id, product: p, ref: 'cs', type: 'swap_product', level: 'high', title: 'Cost price and stock look exchanged',
          detail: `Cost price is ৳${p.cost} and stock is ${p.stock}, but purchases cost about ৳${Math.round(medC)}. The stock number looks like the cost price.`, values: `${p.cost}/${p.stock}`, links: [edit, hist] });
      } else if (medC && p.cost > 0 && off(p.cost, medC) > FAR && !swappedLine) {
        found.push({ pid: p.id, product: p, ref: 'cm', type: 'cost_vs_purchases', level: 'medium', title: "Cost price doesn't match the purchases",
          detail: `Cost price is ৳${p.cost}, but this product was bought for about ৳${Math.round(medC)}.`, values: `${p.cost}`, links: [edit] });
      }
      if (p.price > 0 && p.cost > p.price && !swappedLine) {
        found.push({ pid: p.id, product: p, ref: 'cp', type: 'cost_over_price', level: 'medium', title: 'Cost price is higher than the selling price',
          detail: `Cost ৳${p.cost}, selling price ৳${p.price}. Every sale loses money, or the two numbers are swapped.`, values: `${p.cost}/${p.price}`, links: [edit] });
      }
      if (p.stock < 0) {
        found.push({ pid: p.id, product: p, ref: 'neg', type: 'negative_stock', level: 'high', title: 'Stock is below zero', detail: `Stock shows ${p.stock}. More was sold than bought — a purchase may be missing.`, values: `${p.stock}`, links: [hist] });
      }
      if (ledger.has(p.id) && ledger.get(p.id) !== p.stock) {
        found.push({ pid: p.id, product: p, ref: 'led', type: 'ledger_mismatch', level: 'high', title: "Stock doesn't match the stock history",
          detail: `Product shows ${p.stock} in stock, but the stock history ends at ${ledger.get(p.id)}. The number was changed without a record.`, values: `${p.stock}/${ledger.get(p.id)}`, links: [hist, edit] });
      }
      if ((lotsLeft.get(p.id) || 0) > Math.max(0, p.stock)) {
        found.push({ pid: p.id, product: p, ref: 'lots', type: 'lots_over_stock', level: 'medium', title: 'Batches show more than the stock',
          detail: `Batches still hold ${lotsLeft.get(p.id)}, but stock is ${p.stock}.`, values: `${lotsLeft.get(p.id)}/${p.stock}`, links: [{ href: `/inventory/lots?product=${p.id}`, label: 'Lots & expiry' }, hist] });
      }
      if (p.stock > 0 && !p.cost) {
        found.push({ pid: p.id, product: p, ref: 'nocost', type: 'no_cost', level: 'low', title: 'No cost price', detail: `${p.stock} in stock but no cost price, so profit can't be counted.`, values: '0', links: [edit] });
      }
    }
    const ignored = new Set(q('SELECT key FROM checker_ignored').all().map((r) => r.key));
    for (const f of found) f.key = `${f.type}|${f.pid}|${f.ref}|${f.values}`;
    const rank = { high: 0, medium: 1, low: 2 };
    return found.filter((f) => !ignored.has(f.key)).sort((a, b) => rank[a.level] - rank[b.level] || a.product.name.localeCompare(b.product.name));
  }
  const allowed = (u) => can(u, 'inventory.products:view') && can(u, 'products'); // needs to see costs
  ctx.checker = { run };
  // 🔔 bell: checker findings (cached for a minute — the full check reads every product)
  let bellCache = { at: 0, list: [] };
  if (Array.isArray(ctx.notifications)) ctx.notifications.push((user) => {
    if (!allowed(user)) return null;
    if (Date.now() - bellCache.at > 60e3) bellCache = { at: Date.now(), list: run() };
    const list = bellCache.list; if (!list.length) return null;
    const lv = { high: 'high', medium: 'warning', low: 'info' };
    return { key: 'checker', title: 'Stock & cost checker', icon: '🤖', count: list.length, level: lv[list[0].level] || 'info', href: '/inventory/checker', tab: '/inventory/checker',
      items: list.slice(0, 6).map((f) => ({ text: `${f.product.name}: ${f.title}`, href: '/inventory/checker', level: lv[f.level] || 'info' })) };
  });
  ctx.checkerBanner = (user) => {
    if (!allowed(user)) return '';
    const f = run(); if (!f.length) return '';
    const high = f.filter((x) => x.level === 'high').length;
    return `<a class="checker-banner ${high ? 'hi' : ''}" href="/inventory/checker">🤖 <b>Checker found ${f.length} thing${f.length === 1 ? '' : 's'} to look at</b>${high ? ` · ${high} important` : ''} <span>Review</span></a>`;
  };
  /** After a purchase is saved: warn about its own lines. */
  ctx.checkPurchase = (purchaseId) => {
    const ids = q('SELECT id FROM purchase_items WHERE purchase_id = ?').all(purchaseId).map((r) => r.id);
    return ids.length ? run({ lineIds: ids }).filter((f) => f.level !== 'low') : [];
  };

  on('GET', '/inventory/checker', (req, res) => {
    if (!allowed(req.user)) return redirect(res, '/products', { type: 'error', text: 'The checker needs permission to see cost prices' });
    const list = run();
    const n = (l) => list.filter((f) => f.level === l).length;
    const ign = q('SELECT COUNT(*) AS n FROM checker_ignored').get().n;
    const icon = { high: '⛔', medium: '⚠', low: 'ℹ' };
    const body = `${V.inventoryTabs('checker')}
<section class="card checker-head"><h2>🤖 Stock & cost checker</h2>
<p class="muted">Checks every product for typing mistakes: qty and cost swapped in a purchase, cost price and stock exchanged, cost far from what you paid, cost above the selling price, stock changed without a record, and batches that don't add up. Fix the number, or press <b>Looks fine</b> if it's correct.</p>
<div class="checker-sum"><span class="cs-hi">⛔ ${n('high')} important</span><span class="cs-md">⚠ ${n('medium')} to check</span><span class="cs-lo">ℹ ${n('low')} minor</span>${ign ? `<form method="post" action="/inventory/checker/reset" class="inline"><button class="link" data-confirm="Show the ${ign} hidden findings again?">Show ${ign} hidden</button></form>` : ''}</div></section>
${list.length ? `<div class="checker-list">${list.map((f) => `<article class="finding lv-${f.level}"><div class="f-ic">${icon[f.level]}</div><div class="f-body">
  <p class="f-title"><b>${esc(f.title)}</b> · <a href="/products?edit=${f.pid}">${esc(f.product.name)}</a>${f.product.sku ? ` <code>${esc(f.product.sku)}</code>` : ''}</p>
  <p class="f-detail">${esc(f.detail)}</p>
  <div class="f-acts">${f.links.map((l) => `<a class="btn ghost sm" href="${esc(l.href)}">${esc(l.label)}</a>`).join('')}
  <form method="post" action="/inventory/checker/ignore" class="inline"><input type="hidden" name="key" value="${esc(f.key)}"><button class="btn ghost sm">✓ Looks fine</button></form></div></div></article>`).join('')}</div>`
    : '<section class="card empty"><p>✅ Everything looks right. No mistakes found in cost prices or stock.</p></section>'}`;
    page(req, res, 'Stock & cost checker', body, { active: 'products' });
  }, { perm: 'inventory.products:view' });

  on('POST', '/inventory/checker/ignore', async (req, res) => {
    const key = String((await formBody(req)).get('key') || '').slice(0, 300);
    if (key) q('INSERT OR REPLACE INTO checker_ignored (key, by_name) VALUES (?, ?)').run(key, req.user.name);
    redirect(res, back(req, '/inventory/checker'), { type: 'ok', text: 'Marked as fine — it comes back only if the numbers change' });
  }, { perm: 'inventory.products:edit' });
  on('POST', '/inventory/checker/reset', (req, res) => {
    q('DELETE FROM checker_ignored').run();
    redirect(res, '/inventory/checker', { type: 'ok', text: 'Hidden findings are shown again' });
  }, { perm: 'inventory.products:edit' });
}
