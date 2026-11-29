import { STATUSES } from './db.js';

export const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const tk = (n) => `৳${Number(n || 0).toLocaleString('en-IN')}`;

const label = (s) => String(s || '').replace(/_/g, ' ');
const badge = (s) => `<span class="badge s-${esc(s)}">${esc(label(s))}</span>`;
const fmtDate = (d) => (d ? esc(String(d).replace('T', ' ').slice(0, 16)) : '');

export function layout({ title, body, shop, authed = true, flash }) {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · ${esc(shop.name)} Billing</title>
<link rel="stylesheet" href="/public/style.css">
</head><body>
${authed ? `<header class="top">
  <a class="brand" href="/">${esc(shop.name)} <small>Billing</small></a>
  <nav>
    <a href="/">Dashboard</a><a href="/orders">Orders</a><a href="/orders/new" class="btn sm">+ New order</a><a href="/products">Products</a><a href="/courier">Courier</a>
    <form method="post" action="/logout" class="inline"><button class="link">Log out</button></form>
  </nav>
</header>` : ''}
<main>
${flash ? `<div class="flash ${esc(flash.type)}">${esc(flash.text)}</div>` : ''}
${body}
</main>
<script src="/public/app.js" defer></script>
</body></html>`;
}

export function loginPage({ error }) {
  return `<div class="card login">
  <h1>Sign in</h1>
  ${error ? `<p class="error">${esc(error)}</p>` : ''}
  <form method="post" action="/login">
    <label>Username <input name="username" autocomplete="username" required autofocus></label>
    <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
    <button class="btn">Sign in</button>
  </form>
</div>`;
}

export function dashboardPage(d, steadfastOn) {
  const tile = (t, v, href) => `<a class="tile" href="${href}"><span>${esc(t)}</span><strong>${v}</strong></a>`;
  return `<h1>Dashboard</h1>
${steadfastOn ? '' : '<p class="warn">Steadfast isn\'t connected yet — orders can\'t be sent to the courier. <a href="/courier">Set it up in Courier</a>.</p>'}
<div class="tiles">
  ${tile("Today's orders", `${d.today.n} · ${tk(d.today.amt)}`, '/orders')}
  ${tile('Pending', d.byStatus.pending, '/orders?status=pending')}
  ${tile('Confirmed (to ship)', d.byStatus.confirmed, '/orders?status=confirmed')}
  ${tile('With courier', d.byStatus.shipped + d.byStatus.in_transit + d.byStatus.on_hold, '/orders?status=in_transit')}
  ${tile('COD to collect', tk(d.codPending), '/orders?status=in_transit')}
  ${tile('Delivered value', tk(d.deliveredAmount), '/orders?status=delivered')}
  ${tile('Returned', d.byStatus.returned, '/orders?status=returned')}
</div>
<div class="grid2">
  <section class="card"><h2>Recent orders</h2>${ordersTable(d.recent)}</section>
  <section class="card"><h2>Low stock</h2>
  ${d.lowStock.length ? `<table><tr><th>Product</th><th>Stock</th></tr>${d.lowStock.map((p) => `<tr><td>${esc(p.name)}</td><td class="${p.stock <= 0 ? 'error' : ''}">${p.stock}</td></tr>`).join('')}</table>` : '<p class="muted">All good.</p>'}
  </section>
</div>`;
}

function ordersTable(rows) {
  if (!rows.length) return '<p class="muted">No orders yet.</p>';
  return `<table class="orders"><thead><tr><th>Invoice</th><th>Date</th><th>Customer</th><th>Phone</th><th class="r">Total</th><th class="r">COD</th><th>Status</th><th>Courier</th></tr></thead><tbody>
${rows.map((o) => `<tr>
  <td><a href="/orders/${o.id}">${esc(o.invoice_no)}</a></td><td>${fmtDate(o.created_at)}</td>
  <td>${esc(o.customer_name)}</td><td>${esc(o.customer_phone)}</td>
  <td class="r">${tk(o.total)}</td><td class="r">${tk(o.total - o.paid)}</td>
  <td>${badge(o.status)}</td><td>${o.consignment_id ? `<small>${esc(o.courier_status || '')}</small>` : ''}</td></tr>`).join('')}
</tbody></table>`;
}

export function ordersPage({ rows, total, status, search, page, pageSize }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const qs = (p) => `?${new URLSearchParams({ ...(status && { status }), ...(search && { q: search }), page: p })}`;
  return `<div class="row"><h1>Orders <small class="muted">${total}</small></h1>
  <a class="btn ghost" href="/orders/export.csv">Export CSV</a></div>
<form class="filters" method="get">
  <input name="q" placeholder="Search name, phone, invoice, consignment" value="${esc(search)}">
  <select name="status"><option value="">All statuses</option>${STATUSES.map((s) => `<option value="${s}" ${s === status ? 'selected' : ''}>${label(s)}</option>`).join('')}</select>
  <button class="btn">Filter</button>
</form>
<div class="card">${ordersTable(rows)}</div>
${pages > 1 ? `<p class="pager">${page > 1 ? `<a href="${qs(page - 1)}">← Prev</a>` : ''} Page ${page} of ${pages} ${page < pages ? `<a href="${qs(page + 1)}">Next →</a>` : ''}</p>` : ''}`;
}

export function newOrderPage({ products, values = {}, error, defaultDelivery }) {
  const v = (k, d = '') => esc(values[k] ?? d);
  const opts = products.filter((p) => p.active).map((p) =>
    `<option value="${p.id}" data-price="${p.price}" data-stock="${p.stock}">${esc(p.name)}${p.sku ? ` (${esc(p.sku)})` : ''} — ${tk(p.price)} · stock ${p.stock}</option>`).join('');
  return `<h1>New order</h1>
${error ? `<p class="error">${esc(error)}</p>` : ''}
${products.length ? '' : '<p class="warn">Add products first on the <a href="/products">Products</a> page.</p>'}
<form method="post" action="/orders" class="card order-form" id="order-form">
  <div class="grid2">
    <label>Customer name <input name="customer_name" value="${v('customer_name')}" required></label>
    <label>Mobile number <input name="customer_phone" value="${v('customer_phone')}" placeholder="01XXXXXXXXX" required inputmode="tel"></label>
  </div>
  <label>Delivery address <textarea name="customer_address" rows="2" required>${v('customer_address')}</textarea></label>
  <h2>Items</h2>
  <table class="items" id="items"><thead><tr><th>Product</th><th style="width:90px">Qty</th><th class="r" style="width:120px">Line total</th><th></th></tr></thead>
  <tbody></tbody></table>
  <template id="item-row"><tr>
    <td><select name="product_id" required><option value="">Choose…</option>${opts}</select></td>
    <td><input name="qty" type="number" min="1" value="1" required></td>
    <td class="r line">৳0</td><td><button type="button" class="link remove">✕</button></td>
  </tr></template>
  <button type="button" class="btn ghost sm" id="add-item">+ Add item</button>
  <div class="totals">
    <label>Delivery charge <input name="delivery_charge" type="number" min="0" value="${v('delivery_charge', defaultDelivery)}"></label>
    <label>Discount <input name="discount" type="number" min="0" value="${v('discount', 0)}"></label>
    <label>Advance paid <input name="paid" type="number" min="0" value="${v('paid', 0)}"></label>
    <div class="sum">Subtotal <b id="subtotal">৳0</b> · Total <b id="total">৳0</b> · COD <b id="cod">৳0</b></div>
  </div>
  <label>Note (shown to courier) <input name="note" value="${v('note')}" maxlength="200"></label>
  <button class="btn">Create order</button>
</form>`;
}

export function orderPage(o, { steadfastOn }) {
  const nextBtns = [];
  if (o.status === 'pending') nextBtns.push(statusBtn(o.id, 'confirmed', 'Mark confirmed'));
  if (!o.consignment_id && ['pending', 'confirmed'].includes(o.status)) {
    nextBtns.push(`<form method="post" action="/orders/${o.id}/send" class="inline"><button class="btn" ${steadfastOn ? '' : 'disabled title="Set up Steadfast on the Courier page"'}>Send to Steadfast</button></form>`);
  }
  if (o.consignment_id) nextBtns.push(`<form method="post" action="/orders/${o.id}/refresh" class="inline"><button class="btn ghost">Refresh courier status</button></form>`);
  if (['pending', 'confirmed'].includes(o.status)) nextBtns.push(statusBtn(o.id, 'cancelled', 'Cancel order', 'danger'));

  return `<div class="row"><h1>${esc(o.invoice_no)} ${badge(o.status)}</h1>
  <a class="btn ghost" href="/orders/${o.id}/invoice" target="_blank">Print invoice</a></div>
<div class="actions">${nextBtns.join('')}</div>
<div class="grid2">
  <section class="card"><h2>Customer</h2>
    <p><b>${esc(o.customer_name)}</b><br>${esc(o.customer_phone)}<br>${esc(o.customer_address)}</p>
    ${o.note ? `<p class="muted">Note: ${esc(o.note)}</p>` : ''}
    <p class="muted">Created ${fmtDate(o.created_at)}</p>
  </section>
  <section class="card"><h2>Courier</h2>
    ${o.consignment_id ? `<p>Consignment <b>${esc(o.consignment_id)}</b><br>Tracking <b>${esc(o.tracking_code || '-')}</b><br>Steadfast status: <b>${esc(label(o.courier_status || '-'))}</b>
    ${o.courier_message ? `<br><span class="muted">${esc(o.courier_message)}</span>` : ''}</p>
    ${o.tracking_code ? `<p><a href="https://steadfast.com.bd/t/${encodeURIComponent(o.tracking_code)}" target="_blank" rel="noopener">Track on Steadfast ↗</a></p>` : ''}` : '<p class="muted">Not sent to courier yet.</p>'}
  </section>
</div>
<section class="card"><h2>Items</h2>
<table><thead><tr><th>Product</th><th class="r">Price</th><th class="r">Qty</th><th class="r">Total</th></tr></thead><tbody>
${o.items.map((i) => `<tr><td>${esc(i.name)}</td><td class="r">${tk(i.price)}</td><td class="r">${i.qty}</td><td class="r">${tk(i.price * i.qty)}</td></tr>`).join('')}
</tbody><tfoot>
<tr><td colspan="3" class="r">Subtotal</td><td class="r">${tk(o.subtotal)}</td></tr>
<tr><td colspan="3" class="r">Delivery</td><td class="r">${tk(o.delivery_charge)}</td></tr>
${o.discount ? `<tr><td colspan="3" class="r">Discount</td><td class="r">−${tk(o.discount)}</td></tr>` : ''}
<tr><td colspan="3" class="r"><b>Total</b></td><td class="r"><b>${tk(o.total)}</b></td></tr>
<tr><td colspan="3" class="r">Advance paid</td><td class="r">${tk(o.paid)}</td></tr>
<tr><td colspan="3" class="r"><b>Cash on delivery</b></td><td class="r"><b>${tk(o.cod)}</b></td></tr>
</tfoot></table>
${o.consignment_id ? '' : `<form method="post" action="/orders/${o.id}/payment" class="inline-form">
  <label>Advance paid <input type="number" name="paid" min="0" max="${o.total}" value="${o.paid}"></label><button class="btn ghost sm">Update</button></form>`}
</section>
<div class="grid2">
<section class="card"><h2>Change status</h2>
  <form method="post" action="/orders/${o.id}/status" class="inline-form">
    <select name="status">${STATUSES.map((s) => `<option value="${s}" ${s === o.status ? 'selected' : ''}>${label(s)}</option>`).join('')}</select>
    <button class="btn ghost sm">Save</button>
  </form>
  <p class="muted">Steadfast updates this automatically once the parcel is with the courier.</p>
</section>
<section class="card"><h2>History</h2>
  <ul class="events">${o.events.map((e) => `<li><time>${fmtDate(e.created_at)}</time> ${esc(e.message)}</li>`).join('')}</ul>
</section>
</div>`;
}

const statusBtn = (id, status, text, cls = 'ghost') =>
  `<form method="post" action="/orders/${id}/status" class="inline"><input type="hidden" name="status" value="${status}"><button class="btn ${cls}">${text}</button></form>`;

export function invoicePage(o, shop) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Invoice ${esc(o.invoice_no)}</title>
<link rel="stylesheet" href="/public/style.css"></head><body class="invoice">
<div class="sheet">
  <div class="inv-head">
    <div><h1>${esc(shop.name)}</h1><p>${esc(shop.address)}<br>${esc(shop.phone)}${shop.email ? ` · ${esc(shop.email)}` : ''}</p></div>
    <div class="r"><h2>INVOICE</h2><p><b>${esc(o.invoice_no)}</b><br>${fmtDate(o.created_at).slice(0, 10)}</p></div>
  </div>
  <div class="inv-to"><b>Bill to</b><br>${esc(o.customer_name)}<br>${esc(o.customer_phone)}<br>${esc(o.customer_address)}</div>
  <table><thead><tr><th>#</th><th>Item</th><th class="r">Price</th><th class="r">Qty</th><th class="r">Amount</th></tr></thead><tbody>
  ${o.items.map((i, n) => `<tr><td>${n + 1}</td><td>${esc(i.name)}</td><td class="r">${tk(i.price)}</td><td class="r">${i.qty}</td><td class="r">${tk(i.price * i.qty)}</td></tr>`).join('')}
  </tbody><tfoot>
  <tr><td colspan="4" class="r">Subtotal</td><td class="r">${tk(o.subtotal)}</td></tr>
  <tr><td colspan="4" class="r">Delivery charge</td><td class="r">${tk(o.delivery_charge)}</td></tr>
  ${o.discount ? `<tr><td colspan="4" class="r">Discount</td><td class="r">−${tk(o.discount)}</td></tr>` : ''}
  <tr><td colspan="4" class="r"><b>Total</b></td><td class="r"><b>${tk(o.total)}</b></td></tr>
  ${o.paid ? `<tr><td colspan="4" class="r">Paid in advance</td><td class="r">−${tk(o.paid)}</td></tr>` : ''}
  <tr class="due"><td colspan="4" class="r"><b>Amount to collect (COD)</b></td><td class="r"><b>${tk(o.cod)}</b></td></tr>
  </tfoot></table>
  ${o.consignment_id ? `<p class="muted">Steadfast consignment ${esc(o.consignment_id)} · Tracking ${esc(o.tracking_code || '-')}</p>` : ''}
  <p class="thanks">Thank you for shopping with ${esc(shop.name)}!</p>
  <button class="btn noprint" onclick="window.print()">Print</button>
</div></body></html>`;
}

export function productsPage({ products, edit, error }) {
  const e = edit || {};
  return `<h1>Products</h1>
${error ? `<p class="error">${esc(error)}</p>` : ''}
<div class="grid2 wide-left">
<section class="card">
<table><thead><tr><th>Name</th><th>SKU</th><th class="r">Price</th><th class="r">Stock</th><th></th></tr></thead><tbody>
${products.map((p) => `<tr class="${p.active ? '' : 'muted'}"><td>${esc(p.name)}${p.active ? '' : ' (hidden)'}</td><td>${esc(p.sku || '')}</td>
<td class="r">${tk(p.price)}</td><td class="r ${p.stock <= 0 ? 'error' : ''}">${p.stock}</td><td><a href="/products?edit=${p.id}">Edit</a></td></tr>`).join('') || '<tr><td colspan="5" class="muted">No products yet.</td></tr>'}
</tbody></table></section>
<section class="card"><h2>${e.id ? 'Edit product' : 'Add product'}</h2>
<form method="post" action="/products">
  ${e.id ? `<input type="hidden" name="id" value="${e.id}">` : ''}
  <label>Name <input name="name" value="${esc(e.name)}" required></label>
  <label>SKU <input name="sku" value="${esc(e.sku)}"></label>
  <div class="grid2"><label>Price (৳) <input name="price" type="number" min="0" value="${esc(e.price ?? 0)}" required></label>
  <label>Stock <input name="stock" type="number" value="${esc(e.stock ?? 0)}" required></label></div>
  <label class="check"><input type="checkbox" name="active" value="1" ${e.id && !e.active ? '' : 'checked'}> Available for new orders</label>
  <button class="btn">${e.id ? 'Save' : 'Add product'}</button> ${e.id ? '<a href="/products">Cancel</a>' : ''}
</form></section></div>`;
}

const mask = (v) => (v ? `••••••••${esc(String(v).slice(-4))}` : '');

export function courierPage({ cfg, fromPage, configured, webhookUrl, readyToShip, inFlight, error }) {
  const src = (onPage, val) => (onPage ? '<small class="muted">saved here</small>' : val ? '<small class="muted">from .env</small>' : '<small class="error-text">not set</small>');
  return `<div class="row"><h1>Courier management</h1>
  <span class="badge ${configured ? 's-delivered' : 's-cancelled'}">${configured ? 'Steadfast connected' : 'Not connected'}</span></div>
${error ? `<p class="error">${esc(error)}</p>` : ''}

<div class="grid2">
<section class="card">
  <h2>Steadfast API</h2>
  <p class="muted">Get these in the Steadfast merchant panel → <b>API</b>. Leave a key field blank to keep the saved value.</p>
  <form method="post" action="/courier/settings" autocomplete="off">
    <label>API Key ${src(fromPage.apiKey, cfg.apiKey)}
      <input name="api_key" placeholder="${cfg.apiKey ? mask(cfg.apiKey) : 'Paste API key'}" autocomplete="off"></label>
    <label>Secret Key ${src(fromPage.secretKey, cfg.secretKey)}
      <input name="secret_key" type="password" placeholder="${cfg.secretKey ? mask(cfg.secretKey) : 'Paste secret key'}" autocomplete="new-password"></label>
    <label>Auto-sync every (minutes, 0 = off)
      <input name="poll_minutes" type="number" min="0" max="1440" value="${esc(cfg.pollMinutes)}"></label>
    <details><summary class="muted">Advanced</summary>
      <label>API base URL <input name="base_url" value="${esc(cfg.baseUrl)}"></label>
    </details>
    <button class="btn">Save settings</button>
  </form>
  <div class="actions" style="margin-top:12px">
    <form method="post" action="/courier/test" class="inline"><button class="btn ghost">Test connection</button></form>
    ${fromPage.apiKey || fromPage.secretKey ? '<form method="post" action="/courier/clear" class="inline"><button class="btn danger">Remove saved keys</button></form>' : ''}
  </div>
</section>

<section class="card">
  <h2>Automatic status updates (webhook)</h2>
  <p class="muted">Paste these two values into Steadfast's webhook settings so delivery updates arrive instantly.</p>
  <label>Callback URL
    <span class="copy"><input readonly value="${esc(webhookUrl)}" id="wh-url"><button type="button" class="btn ghost sm" data-copy="wh-url">Copy</button></span></label>
  <label>Auth token (Bearer) ${src(fromPage.webhookToken, cfg.webhookToken)}
    <span class="copy"><input readonly value="${esc(cfg.webhookToken)}" id="wh-token" placeholder="Generate a token →"><button type="button" class="btn ghost sm" data-copy="wh-token" ${cfg.webhookToken ? '' : 'disabled'}>Copy</button></span></label>
  <form method="post" action="/courier/settings" class="inline">
    <input type="hidden" name="regenerate_token" value="1">
    <button class="btn ghost sm" ${cfg.webhookToken ? 'data-confirm="Generate a new token? You must paste the new one into Steadfast again."' : ''}>${cfg.webhookToken ? 'Generate new token' : 'Generate token'}</button>
  </form>
  ${webhookUrl.startsWith('https://') ? '' : '<p class="warn">Steadfast needs an <b>https://</b> address — set up the domain + certificate first (see README).</p>'}
</section>
</div>

<section class="card">
  <div class="row"><h2>Ready to ship <small class="muted">${readyToShip.length} confirmed, not sent</small></h2></div>
  ${readyToShip.length ? `<form method="post" action="/courier/send">
  <table><thead><tr><th><input type="checkbox" data-check-all="order_id" checked aria-label="Select all"></th><th>Invoice</th><th>Customer</th><th>Phone</th><th>Address</th><th class="r">COD</th></tr></thead><tbody>
  ${readyToShip.map((o) => `<tr><td><input type="checkbox" name="order_id" value="${o.id}" checked></td><td><a href="/orders/${o.id}">${esc(o.invoice_no)}</a></td>
  <td>${esc(o.customer_name)}</td><td>${esc(o.customer_phone)}</td><td><small>${esc(o.customer_address)}</small></td><td class="r">${tk(o.total - o.paid)}</td></tr>`).join('')}
  </tbody></table>
  <button class="btn" style="margin-top:10px" ${configured ? '' : 'disabled title="Connect Steadfast first"'}>Send selected to Steadfast</button>
  </form>` : '<p class="muted">Nothing waiting. Mark orders as <b>confirmed</b> and they appear here.</p>'}
</section>

<section class="card">
  <div class="row"><h2>With courier <small class="muted">${inFlight.length} parcels</small></h2>
  <form method="post" action="/courier/sync" class="inline"><button class="btn ghost sm" ${configured ? '' : 'disabled'}>Sync statuses now</button></form></div>
  ${inFlight.length ? `<table><thead><tr><th>Invoice</th><th>Customer</th><th>Consignment</th><th>Tracking</th><th>Steadfast status</th><th class="r">COD</th><th>Updated</th></tr></thead><tbody>
  ${inFlight.map((o) => `<tr><td><a href="/orders/${o.id}">${esc(o.invoice_no)}</a></td><td>${esc(o.customer_name)}</td><td>${esc(o.consignment_id)}</td>
  <td>${o.tracking_code ? `<a href="https://steadfast.com.bd/t/${encodeURIComponent(o.tracking_code)}" target="_blank" rel="noopener">${esc(o.tracking_code)}</a>` : '-'}</td>
  <td>${badge(o.status)} <small>${esc(label(o.courier_status || ''))}</small></td><td class="r">${tk(o.total - o.paid)}</td><td><small>${fmtDate(o.updated_at)}</small></td></tr>`).join('')}
  </tbody></table>` : '<p class="muted">No parcels with the courier right now.</p>'}
</section>`;
}

export function notFoundPage() {
  return '<h1>Not found</h1><p><a href="/">Back to dashboard</a></p>';
}
