import { markSizes } from './sizes.js';
import { STATUSES, OPEN_STATUSES, ordinal } from './db.js';
import { can, ROLES, ROLE_INFO, PERM_GROUPS, PERM_ITEMS, parsePerms, rolePerms } from './auth.js';
import { barcodeSvg } from './barcode.js';

// ---------------------------------------------------------------- helpers
export const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const tk = (n) => { const v = Math.round(Number(n || 0)); return `${v < 0 ? '−' : ''}৳${Math.abs(v).toLocaleString('en-IN')}`; };
const STATUS_NAMES = { partial_delivered: 'partial', pending_return: 'pending return' };
const label = (s) => STATUS_NAMES[s] || String(s || '').replace(/_/g, ' ');
const badge = (s) => `<span class="badge s-${esc(s)}">${esc(label(s))}</span>`;
const pct = (n) => (n === null || n === undefined ? '—' : `${n}%`);
// changes on every start, so browsers fetch the new script/styles after an update
const ASSET_V = Date.now().toString(36);

const qs = (obj) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null && v !== '') p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : '';
};

let TZ_HOURS = 6;
export function setTz(h) { TZ_HOURS = Number(h) || 0; }
/** DB stores UTC 'YYYY-MM-DD HH:MM:SS' → local 'YYYY-MM-DD HH:MM' */
export function fmtDate(d, withTime = true) {
  if (!d) return '';
  const t = new Date(`${String(d).replace(' ', 'T')}Z`);
  if (Number.isNaN(t.getTime())) return esc(d);
  const s = new Date(t.getTime() + TZ_HOURS * 3600e3).toISOString().replace('T', ' ');
  return esc(withTime ? s.slice(0, 16) : s.slice(0, 10));
}
const ago = (d) => {
  if (!d) return '';
  const mins = Math.round((Date.now() - new Date(`${String(d).replace(' ', 'T')}Z`).getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 1440) return `${Math.round(mins / 60)}h ago`;
  return `${Math.round(mins / 1440)}d ago`;
};
const waLink = (phone) => `https://wa.me/88${esc(phone)}`;

// ---------------------------------------------------------------- layout
/** 🔔 Notification bell: number of alerts; the list opens on click (public/app.js loads /notifications). */
export const bellButton = (bell) => (bell ? `<div class="bell-wrap"><button type="button" class="bell ${bell.count ? `has lv-${esc(bell.level || 'info')}` : ''}" data-bell aria-label="Notifications${bell.count ? `: ${bell.count}` : ''}" aria-expanded="false">
  <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path fill="currentColor" d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11a7 7 0 0 0-5.5-6.84V3.5a1.5 1.5 0 0 0-3 0v.66A7 7 0 0 0 5 11v5l-2 2v1h18v-1Z"/></svg>
  <span class="bell-n" data-bell-n ${bell.count ? '' : 'hidden'}>${bell.count > 99 ? '99+' : bell.count}</span></button>
  <div class="bell-pop" data-bell-pop hidden role="dialog" aria-label="Notifications"><p class="muted">Loading…</p></div></div>` : '');

export function layout({ title, body, shop, user, flash, active = '', bare = false, wide = false, allow = null, tasks = [], bell = null }) {
  const link = (href, text, key, perm) => ((allow ? allow(href) : !perm || can(user, perm))
    ? `<a href="${href}" class="${active === key ? 'on' : ''}">${text}</a>` : '');
  // a menu section links to the first of its pages this user may open
  const section = (text, key, hrefs, perm) => {
    const href = allow ? hrefs.find((h) => allow(h)) : can(user, perm) ? hrefs[0] : null;
    return href ? `<a href="${href}" class="${active === key ? 'on' : ''}">${text}</a>` : '';
  };
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} · ${esc(shop.name)}</title>
<link rel="stylesheet" href="/public/style.css?v=${ASSET_V}">
<link rel="stylesheet" href="/auditor/style.css?v=${ASSET_V}">
<link rel="icon" href="/public/favicon.svg" type="image/svg+xml">
${active === 'reports' ? `<link rel="manifest" href="/reports/manifest.webmanifest"><meta name="theme-color" content="#16241c"><link rel="apple-touch-icon" href="/public/app/apple-touch-icon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="black"><meta name="apple-mobile-web-app-title" content="Reports">` : ''}
</head><body>
${user && !bare ? `<header class="top">
  <a class="brand" href="/">${shop.logoUrl ? `<img src="${esc(shop.logoUrl)}" alt="">` : ''}${esc(shop.name)}</a>
  <button class="menu-toggle" type="button" aria-label="Menu" data-toggle="nav">☰</button>
  <nav id="nav">
    ${link('/', can(user, 'dashboard:view') ? 'Dashboard' : 'Home', 'dash')}
    ${section('Orders', 'orders', ['/orders'], 'orders')}
    ${section('Packing', 'packing', ['/packing'], 'orders')}
    ${section('Customers', 'customers', ['/customers'], 'customers')}
    ${section('Inventory', 'products', ['/inventory', '/products', '/inventory/ledger', '/inventory/lots', '/inventory/low-stock', '/inventory/add', '/inventory/checker'], 'products')}
    ${section('Purchases', 'purchases', ['/purchases', '/purchases/list', '/purchases/suppliers', '/purchases/expenses', '/purchases/new'], 'purchases')}
    ${section('Courier', 'courier', ['/courier'], 'courier')}
    ${section('Reports', 'reports', ['/reports', '/reports/pl', '/reports/orders', '/reports/courier', '/reports/products', '/reports/customers', '/reports/business', '/reports/areas'], 'reports')}
    ${section('HRM', 'hrm', ['/hrm'], 'hrm')}
    <a href="/tasks" class="${active === 'tasks' ? 'on' : ''}">Tasks${tasks.length ? ` <span class="nav-badge">${tasks.length}</span>` : ''}</a>
    ${link('/settings', 'Settings', 'settings', 'admin')}
    ${user.role === 'admin' ? `<a href="/assistant" class="${active === 'assistant' ? 'on' : ''}" title="Shop Assistant (admin only)">🤖 AI</a>` : ''}
    ${(allow ? allow('/orders/new') : can(user, 'orders')) ? '<a href="/orders/new" class="btn sm new">+ New order</a>' : ''}
    <span class="who"><a href="/account" title="My account">${esc(user.name)}</a> <small>${esc(user.role)}</small></span>
    <form method="post" action="/logout" class="inline"><button class="link">Log out</button></form>
  </nav>
  ${bellButton(bell)}
</header>
${user.role === 'admin' && active !== 'assistant' ? '<a class="ast-fab" href="/assistant" title="Shop Assistant" aria-label="Open Shop Assistant">🤖</a>' : ''}
${tasks.length && active !== 'tasks' ? `<div class="task-bar" role="region" aria-label="Your tasks"><a href="/tasks" class="tb-label">📋 ${tasks.length} task${tasks.length === 1 ? '' : 's'}</a>
  <div class="tb-roll" data-roll>${tasks.map((t, i) => `<a href="/tasks#task-${t.id}" class="tb-item ${i === 0 ? 'on' : ''} ${t.late ? 'late' : ''}">${esc(t.text)}${t.due ? ` <small>⏰ ${esc(t.due)}</small>` : ''}</a>`).join('')}</div>
  <a href="/tasks" class="tb-open">Mark done</a></div>` : ''}` : ''}
<main class="${bare ? 'bare' : ''}${wide ? ' wide' : ''}">
${flash ? `<div class="flash ${esc(flash.type)}" role="status">${esc(flash.text)}${flash.link && String(flash.link.href).startsWith('/') ? ` <a href="${esc(flash.link.href)}">${esc(flash.link.label)}</a>` : ''}</div>` : ''}
${body}
</main>
<script src="/public/app.js?v=${ASSET_V}" defer></script><script src="/auditor/client.js?v=${ASSET_V}" defer></script>
</body></html>`;
}

export function loginPage({ error, shop }) {
  return `<div class="card auth">
  <p class="muted">Sign in to manage orders</p>
  ${error ? `<p class="error">${esc(error)}</p>` : ''}
  <form method="post" action="/login">
    <label>Username <input name="username" autocomplete="username" required autofocus></label>
    <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
    <button class="btn block">Sign in</button>
  </form>
</div>`;
}

export function setupPage({ error }) {
  return `<div class="card auth">
  <h1>Welcome 👋</h1><p class="muted">Create the first admin account. You can add staff later.</p>
  ${error ? `<p class="error">${esc(error)}</p>` : ''}
  <form method="post" action="/setup">
    <label>Your name <input name="name" required autofocus></label>
    <label>Username <input name="username" required autocomplete="username"></label>
    <label>Password <small class="muted">(8+ characters)</small><input name="password" type="password" minlength="8" required autocomplete="new-password"></label>
    <button class="btn block">Create admin</button>
  </form>
</div>`;
}

// ---------------------------------------------------------------- dashboard
function barChart(series, { valueKey = 'amt' } = {}) {
  if (!series.length) return '';
  const max = Math.max(1, ...series.map((x) => x[valueKey]));
  const showDay = series.length <= 31;
  return `<div class="bars" role="img" aria-label="Daily sales chart">${series.map((x) => `<div class="bar-col" title="${esc(x.d)}: ${x.n} orders · ${tk(x.amt)}">
    <div class="bar" style="height:${((x[valueKey] / max) * 100).toFixed(1)}%"></div>${showDay ? `<span>${x.d.slice(8)}</span>` : ''}</div>`).join('')}</div>
  <p class="muted chart-max">Highest day ${tk(max)} · total ${tk(series.reduce((t, x) => t + x.amt, 0))} · ${series.reduce((t, x) => t + x.n, 0)} orders</p>`;
}

export function dashboardPage(d, { steadfastOn, user, extra = [] }) {
  const tile = (t, v, href, sub = '', cls = '') => `<a class="tile ${cls}" href="${href}"><span>${esc(t)}</span><strong>${v}</strong>${sub ? `<small>${sub}</small>` : ''}</a>`;
  const withCourier = d.byStatus.shipped + d.byStatus.in_transit + d.byStatus.on_hold;
  const alerts = [];
  if (!steadfastOn && can(user, 'admin')) alerts.push('Steadfast isn’t connected — <a href="/courier">connect it on the Courier page</a>.');
  if (d.shortCount) alerts.push(`<b>${d.shortCount}</b> pending order${d.shortCount > 1 ? 's' : ''} can’t be confirmed — not enough stock. <a href="/orders?cod=short">See which</a>${can(user, 'purchases.purchases:edit') ? ' or <a href="/purchases/new">buy stock</a>' : ''}.`);
  alerts.push(...extra);
  if (d.pendingReturns) alerts.push(`<b>${d.pendingReturns}</b> parcel${d.pendingReturns > 1 ? 's are' : ' is'} coming back from the courier — <a href="/orders?status=pending_return">receive returns</a> when they arrive.`);
  if (d.staleCount) alerts.push(`<b>${d.staleCount}</b> pending order${d.staleCount > 1 ? 's are' : ' is'} older than 24 hours — <a href="/orders?status=pending">call to confirm</a>.`);
  if (d.byStatus.on_hold) alerts.push(`<b>${d.byStatus.on_hold}</b> parcel${d.byStatus.on_hold > 1 ? 's are' : ' is'} on hold at the courier — <a href="/orders?status=on_hold">check them</a>.`);
  if (d.codDue.n && can(user, 'courier.cod:view')) alerts.push(`${tk(d.codDue.amt)} COD from <b>${d.codDue.n}</b> delivered orders not yet marked received — <a href="/orders?cod=due">reconcile</a>.`);
  return `<h1>Dashboard</h1>
${alerts.map((a) => `<p class="warn">${a}</p>`).join('')}
<div class="tiles">
  ${tile("Today", tk(d.today.amt), '/orders', `${d.today.n} orders`)}
  ${tile('This month', tk(d.month.amt), can(user, 'reports.sales:view') ? '/reports' : '/orders', `${d.month.n} orders`)}
  ${tile('Pending', d.byStatus.pending, '/orders?status=pending', 'to confirm', d.byStatus.pending ? 'hot' : '')}
  ${tile('To pack', d.toPack, '/packing', 'confirmed, not packed', d.toPack ? 'hot' : '')}
  ${tile('Ready to ship', d.byStatus.confirmed, '/courier', 'confirmed')}
  ${tile('With courier', withCourier, '/orders?status=with_courier', `${tk(d.codWithCourier)} COD`)}
  ${tile('Delivery success', pct(d.r30.successRate), can(user, 'reports.sales:view') ? '/reports' : '/orders', 'last 30 days')}
</div>
<div class="grid2 wide-left">
  <section class="card"><div class="row"><h2>Sales — last 14 days</h2>${can(user, 'reports.sales:view') ? '<a href="/reports">Full report →</a>' : ''}</div>${barChart(d.series)}</section>
  <section class="card"><h2>Orders by status</h2>
    <ul class="statuslist">${STATUSES.map((s) => `<li><a href="/orders?status=${s}">${badge(s)}</a><b>${d.byStatus[s]}</b></li>`).join('')}</ul>
  </section>
</div>
<div class="grid2 wide-left">
  <section class="card"><div class="row"><h2>Recent orders</h2><a href="/orders">All orders →</a></div>${ordersTable(d.recent, { compact: true })}</section>
  <section class="card"><h2>Low stock</h2>
  ${d.lowStock.length ? `<table>${d.lowStock.map((p) => `<tr><td>${esc(p.name)}</td><td class="r ${p.stock <= 0 ? 'error-text' : ''}"><b>${p.stock}</b></td></tr>`).join('')}</table>
  ${can(user, 'products') ? '<p><a href="/products">Update stock →</a></p>' : ''}` : '<p class="muted">All products are well stocked.</p>'}
  </section>
</div>`;
}

// ---------------------------------------------------------------- orders list
function ordersTable(rows, { compact = false, select = false } = {}) {
  if (!rows.length) return '<p class="muted empty">No orders found.</p>';
  return `<table class="orders"><thead><tr>
  ${select ? '<th class="w1"><input type="checkbox" data-check-all="order_id" aria-label="Select all"></th>' : ''}
  <th>Invoice</th><th>Date</th><th>Customer</th>${compact ? '' : '<th>Items</th><th>Source</th>'}<th class="r">Total</th>${compact ? '' : '<th class="r">COD</th>'}<th>Status</th></tr></thead><tbody>
${rows.map((o) => `<tr>
  ${select ? `<td><input type="checkbox" name="order_id" value="${o.id}" form="bulk"></td>` : ''}
  <td><a href="/orders/${o.id}"><b>${esc(o.invoice_no)}</b></a></td>
  <td title="${fmtDate(o.created_at)}"><small>${compact ? ago(o.created_at) : fmtDate(o.created_at)}</small></td>
  <td>${esc(o.customer_name)}<br><small class="muted">${esc(o.customer_phone)}</small></td>
  ${compact ? '' : `<td><small>${esc(o.items_text || '')}</small></td><td><small>${esc(o.source || '')}</small></td>`}
  <td class="r">${tk(o.total)}</td>
  ${compact ? '' : `<td class="r">${tk(o.total - o.paid)}${['delivered', 'partial_delivered'].includes(o.status) && o.total > o.paid ? (o.cod_received ? ' <span title="COD received" class="ok-text">✓</span>' : ' <span title="COD not yet received" class="muted">…</span>') : ''}</td>`}
  <td>${badge(o.status)}${o.short_stock && o.status === 'pending' ? ' <span class="badge stock-short" title="Not enough stock to confirm">⚠ stock</span>' : ''}${o.packed_at ? ` <span class="badge packed" title="Packed${o.packed_by ? ` by ${esc(o.packed_by)}` : ''}">📦 packed</span>` : ''}${o.courier_status && !compact ? `<br><small class="muted">${esc(label(o.courier_status))}</small>` : ''}</td></tr>`).join('')}
</tbody></table>`;
}

/** Steadfast merchant-panel link from the template in Courier settings. */
export const panelLink = (tpl, o) => String(tpl || '').replace(/\{(consignment_id|tracking_code|invoice)\}/g, (_, k) =>
  encodeURIComponent(k === 'invoice' ? o.invoice_no : o[k] || ''));
const trackLink = (o) => `https://steadfast.com.bd/t/${encodeURIComponent(o.tracking_code)}`;
const initials = (name) => esc(String(name || '?').trim().split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase());
const STATUS_LABEL = { pending: 'Pending', confirmed: 'Confirmed', shipped: 'Shipped', in_transit: 'In transit', on_hold: 'On hold', pending_return: 'Pending return', delivered: 'Delivered', partial_delivered: 'Partial', returned: 'Returned', cancelled: 'Cancelled' };

function rowMenu(o, { user, steadfastOn, smsReady }) {
  const open = OPEN_STATUSES.includes(o.status) && !o.consignment_id;
  const post = (action, label, extra = '', cls = '', confirm = '') =>
    `<form method="post" action="/orders/${o.id}/${action}">${extra}<button class="mi ${cls}" ${confirm ? `data-confirm="${esc(confirm)}"` : ''}>${label}</button></form>`;
  const st = (status, label, cls = '', confirm = '') => post('status', label, `<input type="hidden" name="status" value="${status}">`, cls, confirm);
  // status moves go through the bulk endpoint: when this order is ticked with others, the move applies to all ticked orders
  const mv = (action, label, cls = '', confirm = '') => `<form method="post" action="/orders/bulk" data-multi><input type="hidden" name="action" value="${action}"><input type="hidden" value="${o.id}" name="order_id"><button class="mi ${cls}" ${confirm ? `data-confirm="${esc(confirm)}"` : ''}>${label}</button></form>`;
  const canMove = can(user, 'orders.status:edit');
  const items = [
    `<a class="mi" href="/orders/${o.id}" data-od-pop>📄 Order details</a>`,
    open || o.status === 'pending' ? `<a class="mi" href="/orders/${o.id}/edit">✎ Edit</a>` : '',
    `<a class="mi" href="/orders/print?ids=${o.id}&amp;type=invoice" target="_blank">🖨 Print invoice</a>`,
    `<a class="mi" href="/orders/print?ids=${o.id}&amp;type=label" target="_blank">🏷 Print label</a>`,
    ['confirmed', 'shipped'].includes(o.status) ? `<a class="mi" href="/packing?invoice=${encodeURIComponent(o.invoice_no)}">📦 Pack</a>` : '',
    '<hr>',
    o.status === 'pending' && canMove ? (o.short_stock ? '<span class="mi disabled" title="Not enough stock">✓ Confirm (no stock)</span>' : mv('confirm', '✓ Confirm')) : '',
    ['pending', 'confirmed'].includes(o.status) && canMove ? mv('ship', o.packed_at ? '🚚 Mark shipped' : '🚚 Mark shipped <small>(not scanned)</small>') : '',
    o.status === 'pending' && o.packed_at && canMove ? mv('unpack', '↩ Packed → Pending') : '',
    ['shipped', 'in_transit', 'on_hold'].includes(o.status) && canMove ? mv('to_pending', '↩ Shipped → Pending', '', 'Move back to pending? The order keeps its stock.') : '',
    open && o.status === 'confirmed' && steadfastOn && can(user, 'courier') ? post('send', '🚚 Send to Steadfast') : '',
    o.status === 'confirmed' && canMove ? mv('to_pending', '↩ Send to pending') : '',
    o.status === 'pending_return' ? `<a class="mi" href="/orders/${o.id}/return">↩ Receive return</a>` : '',
    smsReady ? post('sms', '💬 Send order SMS') : '',
    `<a class="mi" href="/orders/new?copy=${o.id}">⧉ Duplicate</a>`,
    ['pending', 'confirmed'].includes(o.status) && canMove ? '<hr>' + mv('cancel', '✕ Cancel order', 'danger', o.consignment_id ? 'Cancel this order? It is already uploaded to Steadfast — cancel the parcel in your Steadfast panel too.' : 'Cancel this order? Stock goes back.') : '',
    can(user, 'admin') && o.status !== 'cancelled' ? `${['pending', 'confirmed'].includes(o.status) ? '' : '<hr>'}<a class="mi danger" href="/orders/${o.id}#force-cancel">⛔ Force cancel (admin)</a>` : '',
  ].filter(Boolean).join('');
  return `<details class="rowmenu"><summary aria-label="Order actions" title="Actions">⋮</summary><template class="lazy"><div class="menu">${items}</div></template></details>`; // built when opened
}

function tagCell(o, { allTags }) {
  const chips = [];
  if ((o.cust_orders || 0) > 1) chips.push('<span class="tag auto" title="This phone has ordered before">Repeat Customer</span>');
  if (o.success_rate !== null && o.success_rate < 50 && (o.cust_returned || 0) >= 2) chips.push('<span class="tag risk" title="Many returns">Return risk</span>');
  for (const t of o.tag_list) {
    chips.push(`<form method="post" action="/orders/${o.id}/tags" class="tag"><a href="/orders${qs({ tag: t })}" title="Show orders with this tag">${esc(t)}</a><input type="hidden" name="tag" value="${esc(t)}"><input type="hidden" name="action" value="remove"><button aria-label="Remove tag ${esc(t)}" title="Remove">×</button></form>`);
  }
  return `<div class="tags">${chips.join('')}
    <details class="tagadd"><summary title="Add tag" aria-label="Add tag">+</summary><template class="lazy">
      <form method="post" action="/orders/${o.id}/tags" class="pop"><input name="tag" list="all-tags" placeholder="Tag name" maxlength="40" required autocomplete="off"><button class="btn sm">Add</button></form>
    </template></details></div>`;
}

function statusTagCell(o, { statusTags }) {
  const chips = o.status_tag_list.map((t) => `<form method="post" action="/orders/${o.id}/tags" class="stag"><input type="hidden" name="kind" value="status_tags"><input type="hidden" name="tag" value="${esc(t)}"><input type="hidden" name="action" value="remove"><span>${esc(t)}</span><button aria-label="Remove" title="Remove">×</button></form>`);
  const avail = statusTags.filter((t) => !o.status_tag_list.includes(t));
  return `<div class="tags">${chips.join('')}${avail.length ? `<details class="tagadd"><summary title="Add status tag" aria-label="Add status tag">+</summary><template class="lazy"><div class="pop list">
    ${avail.map((t) => `<form method="post" action="/orders/${o.id}/tags"><input type="hidden" name="kind" value="status_tags"><input type="hidden" name="tag" value="${esc(t)}"><button class="mi">${esc(t)}</button></form>`).join('')}</div></template></details>` : ''}</div>`;
}

const dayText = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
// Pre book line in the orders list: waiting, due (ask the customer), or confirmed
function prebookBox(o) {
  if (!o.prebook_date) return '';
  const what = `${o.prebook_kind === 'receive' ? 'Receive' : 'Dispatch'} ${dayText(o.prebook_date)}`;
  if (o.prebook_confirmed_at) return `<div class="pb-box done">📅 Pre book: ${what} · ✓ Customer confirmed${o.prebook_confirmed_by ? ` <small>(${esc(o.prebook_confirmed_by)})</small>` : ''}</div>`;
  if (o.status !== 'pending') return `<div class="pb-box">📅 Pre book: ${what}</div>`;
  if (!o.prebook_ready) return `<div class="pb-box">📅 Pre book: ${what} · <small>comes to Pending on ${dayText(o.prebook_due)}</small></div>`;
  const ask = o.prebook_kind === 'receive' ? `Ask customer: you want to receive on ${dayText(o.prebook_date)} — dispatch tomorrow, sure?` : 'Ask customer: dispatch tomorrow, sure?';
  return `<div class="pb-box due">📅 Pre book: ${what}<br><b>${ask}</b>
    <form method="post" action="/orders/${o.id}/prebook-confirm"><button class="btn sm">✓ Customer confirmed</button></form></div>`;
}

function orderRow(o, ctx) {
  const rate = o.success_rate;
  const rateCls = rate === null ? 'new' : rate >= 80 ? 'good' : rate >= 50 ? 'mid' : 'bad';
  return `<tr class="${o.status === 'cancelled' ? 'row-cancelled' : ''}${o.dup_count ? ' row-dup' : ''}${o.prebook_ready ? ' row-prebook' : ''}">
  <td class="w1"><input type="checkbox" name="order_id" value="${o.id}" form="bulk" aria-label="Select ${esc(o.invoice_no)}"></td>
  <td class="c-date"><span title="${fmtDate(o.created_at)}">${fmtDate(o.created_at)}</span><small class="muted">Updated ${ago(o.updated_at)}</small></td>
  <td class="c-inv"><div class="inv-wrap"><a href="/orders/${o.id}"><b>${esc(o.invoice_no)}</b></a>${rowMenu(o, ctx)}</div>${o.cust_seq ? `<div class="cust-seq" title="This customer's ${ordinal(o.cust_seq)} order (old imported orders included, cancelled ones not counted)">${ordinal(o.cust_seq)}<small>order</small></div>` : ''}${o.dup_count ? `<a class="dup-badge" href="/orders${qs({ cod: 'duplicate', q: o.customer_phone })}" title="${o.dup_count} open orders (pending, confirmed or with courier) for ${esc(o.customer_phone)} — click to see them">⚠ Duplicate ×${o.dup_count}</a>` : ''}</td>
  <td class="c-cust">
    <div class="cl"><span class="ic">👤</span><span class="cn">${esc(o.customer_name)}</span><button type="button" class="copy-btn" data-copy-text="${esc(o.customer_name)}" title="Copy name" aria-label="Copy name">⧉</button></div>
    <div class="cl"><span class="ic">📞</span><a href="tel:${esc(o.customer_phone)}">${esc(o.customer_phone)}</a>
      <span class="rate ${rateCls}" title="${rate === null ? 'No finished orders yet' : `${o.cust_delivered} delivered, ${o.cust_returned} returned`}">${rate === null ? 'new' : `${rate}%`}</span>
      <button type="button" class="copy-btn" data-copy-text="${esc(o.customer_phone)}" title="Copy phone" aria-label="Copy phone">⧉</button>
</div>
    <div class="cl addr"><span class="ic">📍</span><span title="${esc(o.customer_address)}">${esc(o.customer_address)}</span></div>
  </td>
  <td class="c-note">${o.internal_note ? `<div class="nt" title="Internal note">${esc(o.internal_note)}</div>` : ''}${o.note ? `<div class="nt courier" title="Note for courier">🚚 ${esc(o.note)}</div>` : ''}${!o.internal_note && !o.note ? '<span class="muted">—</span>' : ''}</td>
  <td class="c-prod"><div class="st-dot s-${esc(o.status)}">${esc(STATUS_LABEL[o.status] || o.status)}${o.short_stock && o.status === 'pending' ? ' <span class="badge stock-short">⚠ stock</span>' : ''}${o.packed_at ? (o.packed_method === 'bulk' && can(ctx.user, 'admin') ? ' <span class="badge packed quick" title="Packed with “Send others to Packed”: nothing was scanned for this order">⚡ bulk packed</span>' : o.packed_method === 'quick' && can(ctx.user, 'admin') ? ' <span class="badge packed quick" title="Packed by quick scan: only the invoice / parcel ID was scanned, products were not">⚡ quick packed</span>' : ` <span class="badge packed"${can(ctx.user, 'admin') && o.packed_method === 'scan' ? ' title="Every product scanned at Packing"' : ''}>📦 packed${can(ctx.user, 'admin') && o.packed_method === 'scan' ? ' ✓ scanned' : ''}</span>`) : ''}${o.ship_unscanned && o.status !== 'pending' ? ' <span class="badge unscanned" title="Marked shipped without the packing scan">⚠ not scanned</span>' : ''}</div>
    ${prebookBox(o)}
    ${o.items.map((i) => `<div class="pi">${i.image_url ? `<img src="${esc(i.image_url)}" alt="" loading="lazy">` : `<span class="ph">${initials(i.name)}</span>`}<div><div class="pn" title="${esc(i.name)}">${esc(i.name)}</div><small class="muted">${i.sku ? `${esc(i.sku)} · ` : ''}Qty: ${i.qty}</small></div></div>`).join('')}</td>
  <td class="c-tags">${tagCell(o, ctx)}</td>
  <td class="c-stags">${statusTagCell(o, ctx)}</td>
  <td class="c-print">${o.printed_at ? `<span class="ok-text" title="Printed ${fmtDate(o.printed_at)}">✓ Printed</span>${o.printed_invoice ? `<br><small class="${o.printed_invoice > 1 ? 'reprint' : 'ok-text'}"${o.printed_invoice > 1 ? ` title="Invoice printed ${o.printed_invoice} times"` : ''}>🧾 Invoice${o.printed_invoice > 1 ? ` <b>×${o.printed_invoice}</b>` : ''}</small>` : ''}${o.printed_label ? `<br><small class="${o.printed_label > 1 ? 'reprint' : 'ok-text'}"${o.printed_label > 1 ? ` title="Label printed ${o.printed_label} times"` : ''}>🏷 Label${o.printed_label > 1 ? ` <b>×${o.printed_label}</b>` : ''}</small>` : ''}` : '<small class="muted" style="white-space:nowrap">Not printed</small>'}</td>
  <td class="c-total r"><b class="cod-big" title="Cash to collect (COD)">${tk(o.total - o.paid)}</b><br><small class="bill-lite" title="Total bill">Bill ${tk(o.total)}${o.paid ? ` · paid ${tk(o.paid)}` : ''}</small>${o.cod_collected !== null && o.cod_collected !== undefined && o.cod_collected < o.total - o.paid ? `<br><small class="warn-text">Paid partial ${tk(o.cod_collected)}</small>` : ''}${['delivered', 'partial_delivered'].includes(o.status) && o.total > o.paid ? `<br><small class="${o.cod_received ? 'ok-text' : 'muted'}">${o.cod_received ? 'COD received' : 'COD due'}</small>` : ''}${o.status === 'pending_return' ? `<br><a href="/orders/${o.id}/return" class="btn ghost sm">Receive return</a>` : ''}</td>
  <td class="c-up">${o.consignment_id ? `<div class="ok-text">✓ ${esc(o.consignment_id)}</div>
      ${o.tracking_code ? `<a href="${trackLink(o)}" target="_blank" rel="noopener">Public Tracking</a><br>` : ''}
      <a href="${esc(panelLink(ctx.panelUrl, o))}" target="_blank" rel="noopener">Panel Link</a>
      ${o.courier_status ? `<br><small class="muted">${esc(label(o.courier_status))}</small>` : ''}`
    : ['pending', 'confirmed'].includes(o.status) && ctx.steadfastOn && can(ctx.user, 'courier') ? `<form method="post" action="/orders/${o.id}/send"><button class="btn ghost sm">Upload</button></form>` : '<span class="muted">—</span>'}</td>
  <td class="c-user">${esc(o.created_by || '—')}</td>
  <td class="c-src">${esc(o.source || '—')}</td>
</tr>`;
}

export function ordersPage({ rows, total, amount, f, page, pageSize, sources, user, steadfastOn, statusTags = [], allTags = [], panelUrl, smsReady, dupCount = 0, notUploaded = 0, prebookCount = 0, returnCount = 0 }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const link = (p) => `/orders${qs({ ...f, page: p })}`;
  const perNav = f.status === 'pending' ? '<span class="per-page muted">All pending orders on one page</span>' : `<nav class="per-page" aria-label="Orders per page">Show ${['50', '100', '200'].map((n) => `<a href="/orders${qs({ ...f, per: n === '50' ? '' : n, page: '' })}" class="${(f.per || '50') === n ? 'on' : ''}">${n}</a>`).join('')} per page</nav>`;
  const statusTabs = [['pending', 'Pending'], ['packed', 'Packed'], ['with_courier', 'Shipped'], ['pending_return', 'Pending return'], ['delivered', 'Delivered'], ['partial_delivered', 'Partial'], ['returned', 'Returned'], ['cancelled', 'Cancelled']];
  const ctx = { user, steadfastOn, statusTags, allTags, panelUrl, smsReady };
  const reprinted = rows.filter((o) => o.printed_invoice > 1 || o.printed_label > 1).length;
  const sortTh = (label, key, cls = '') => {
    const cur = f.sort === `${key}_asc` ? 'asc' : f.sort === `${key}_desc` ? 'desc' : '';
    const next = cur === 'desc' ? `${key}_asc` : `${key}_desc`;
    return `<th class="sortable ${cur} ${cls}"><a href="/orders${qs({ ...f, sort: next, page: '' })}" title="Sort by ${label.toLowerCase()} ${cur === 'desc' ? '(ascending)' : '(descending)'}">${label}<i class="sort-ic">${cur === 'asc' ? '▲' : cur === 'desc' ? '▼' : '⇅'}</i></a></th>`;
  };
  return `<div class="row"><h1>Orders <small class="muted">${total}</small> <a class="not-up${f.up === 'not_uploaded' ? ' on' : ''}" href="/orders${qs({ up: 'not_uploaded' })}" title="Pending and confirmed orders not uploaded to the courier yet">${notUploaded} not uploaded</a></h1>
  <form class="all-search" method="get" action="/orders" role="search"><input type="hidden" name="all" value="1"><span aria-hidden="true">⌕</span><input type="search" name="q" value="${f.all ? esc(f.q) : ''}" placeholder="Search all statuses…" autocomplete="off" aria-label="Search orders in all statuses"></form>
  <div class="actions">
    ${can(user, 'orders.print:view') ? `<button type="button" class="btn ghost" data-picklist title="Tick orders below, then click to print their picking list">📋 Pick list</button>` : ''}
    <a class="btn ghost" href="/orders/needed" target="_blank" title="Products needed to confirm pending orders">🛒 Products needed</a>
    ${can(user, 'export') ? `<a class="btn ghost" href="/orders/export.csv${qs({ status: f.status, from: f.from, to: f.to })}">Export CSV</a>` : ''}<a class="btn" href="/orders/new">+ New order</a></div></div>
<nav class="tabs">${statusTabs.map(([k, t]) => `<a href="/orders${qs({ ...f, status: k, cod: '', page: '' })}" class="${(f.status || '') === k && !f.cod ? 'on' : ''}">${t}${k === 'pending_return' && returnCount ? ` <span class="tab-count rt" title="Parcels coming back — receive them when they arrive">${returnCount}</span>` : ''}</a>`).join('')}

  <a href="/orders${qs({ cod: 'short' })}" class="${f.cod === 'short' ? 'on' : ''}">Need stock</a>
  <a href="/orders${qs({ cod: 'duplicate' })}" class="tab-dup ${f.cod === 'duplicate' ? 'on' : ''}">Duplicates${dupCount ? ` <span class="dup-count">${dupCount}</span>` : ''}</a>
  ${can(user, 'courier.cod:view') ? `<a href="/orders${qs({ cod: 'due' })}" class="${f.cod === 'due' ? 'on' : ''}">COD due</a>` : ''}
  <a href="/orders${qs({ ...f, status: 'prebook', cod: '', page: '' })}" class="${f.status === 'prebook' && !f.cod ? 'on' : ''}">Pre book${prebookCount ? ` <span class="pb-count">${prebookCount}</span>` : ''}</a></nav>
<form class="filters" method="get" data-auto>
  ${f.status ? `<input type="hidden" name="status" value="${esc(f.status)}">` : ''}
  ${f.cod ? `<input type="hidden" name="cod" value="${esc(f.cod)}">` : ''}
  ${f.sort ? `<input type="hidden" name="sort" value="${esc(f.sort)}">` : ''}
  ${f.per ? `<input type="hidden" name="per" value="${esc(f.per)}">` : ''}
  <input name="q" placeholder="Search: name, phone, invoice, parcel ID or product…" value="${f.all ? '' : esc(f.q)}" class="grow">
  <select name="tag" aria-label="Tag"><option value="">All tags</option>${[...new Set([...statusTags, ...allTags])].map((t) => `<option ${t === f.tag ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select>
  <select name="up" aria-label="Upload / print"><option value="">Upload &amp; print: all</option>${[['uploaded', 'Uploaded'], ['not_uploaded', 'Not uploaded'], ['printed', 'Printed'], ['not_printed', 'Not printed'], ['reprinted', 'Printed more than once']].map(([k, t]) => `<option value="${k}" ${f.up === k ? 'selected' : ''}>${t}</option>`).join('')}</select>
  <select name="source" aria-label="Source"><option value="">All sources</option>${sources.map((x) => `<option ${x === f.source ? 'selected' : ''}>${esc(x)}</option>`).join('')}</select>
  <input type="date" name="from" value="${esc(f.from)}" aria-label="From date">
  <input type="date" name="to" value="${esc(f.to)}" aria-label="To date">
  <button class="btn ghost">Filter</button>${Object.entries(f).some(([k, v]) => k !== 'all' && v) ? '<a href="/orders" class="clear">Clear</a>' : ''}
</form>
<form id="bulk" method="post" action="/orders/bulk" class="bulkbar" data-bulk>
  <span class="muted" data-selected-count>0 selected</span>
  <select name="action" required>
    <option value="">Bulk action…</option>
    ${can(user, 'orders.status:edit') ? `<option value="confirm">Mark confirmed</option><option value="ship" ${f.status === 'packed' ? 'selected' : ''}>Mark shipped</option><option value="to_pending">Back to pending</option>` : ''}
    ${steadfastOn && can(user, 'courier.page:edit') ? '<option value="send">Send to Steadfast</option>' : ''}
    ${can(user, 'orders.print:view') ? `<option value="print_invoices">Print invoices</option>
    <option value="print_labels">Print shipping labels</option>
    <option value="print_picklist">Print pick list</option>` : ''}
    ${can(user, 'courier.cod:edit') ? '<option value="cod_received">Mark COD received</option>' : ''}
    ${can(user, 'orders.status:edit') ? '<option value="cancel">Cancel orders</option>' : ''}
  </select>
  <button class="btn sm">Apply</button>${dupCount ? `<a class="dup-pop${f.cod === 'duplicate' ? ' on' : ''}" href="/orders${qs({ cod: 'duplicate' })}" title="Same phone with more than one open order — click to see them">⚠ Duplicates <b>${dupCount}</b></a>` : ''}
  ${perNav}
</form>
${f.cod === 'short' ? '<p class="warn">These pending orders can’t be confirmed yet. <a href="/orders/needed" target="_blank">🛒 Print the products-needed list</a> to see what to buy.</p>' : ''}
<datalist id="all-tags">${allTags.map((t) => `<option value="${esc(t)}">`).join('')}</datalist>
<div class="card flush otable-wrap">${rows.length ? `<table class="otable"><thead><tr>
  <th class="w1"><input type="checkbox" data-check-all="order_id" aria-label="Select all"></th>
  ${sortTh('Date', 'date')}${sortTh('Invoice', 'inv')}<th>Customer</th><th>Note</th><th>Products</th><th>Tags</th><th>Status tags</th>${sortTh('Print', 'print', 'th-print').replace('<a href', reprinted ? `<a class="reprint-ic" href="/orders${qs({ ...f, up: 'reprinted', page: '' })}" title="${reprinted} order${reprinted === 1 ? '' : 's'} here printed more than once — click to see them">🖨 ${reprinted}</a><a href` : '<a href')}<th class="r">COD</th>${sortTh('Upload', 'up')}<th>User</th><th>Source</th>
</tr></thead><tbody>${rows.map((o) => orderRow(o, ctx)).join('')}</tbody></table>` : '<p class="muted empty">No orders found.</p>'}</div>
<div class="pager-row">${pages > 1 ? `<p class="pager">${page > 1 ? `<a href="${link(page - 1)}">← Prev</a>` : ''} Page ${page} of ${pages} ${page < pages ? `<a href="${link(page + 1)}">Next →</a>` : ''}</p>` : '<span></span>'}
  ${perNav}</div>`;
}

// ---------------------------------------------------------------- order form
/** 🎁 gift needed / gift too big: a pop-up card over the New order page */
const giftPop = (msg) => `<div class="gift-modal" role="dialog" aria-modal="true" aria-labelledby="gift-pop-h"><div class="gift-card"><div class="gc-ic" aria-hidden="true">🎁</div><h2 id="gift-pop-h">Add a gift</h2><p class="gc-msg">${esc(msg)}</p><p class="gc-rule">A gift is a product with price ৳0, worth up to 10% of the other products. Contest gifts have no limit.</p><button type="button" class="btn" data-gift-ok>OK</button></div></div>`;
export function orderFormPage({ mode, order, products, values = {}, error, settings, sources }) {
  const edit = mode === 'edit';
  const src = edit && !Object.keys(values).length ? order : values;
  const v = (k, d = '') => esc(src[k] ?? d);
  const zone = src.delivery_zone || 'inside';
  const items = edit && !values.items ? order.items.map((i) => ({ product_id: i.product_id, qty: i.qty, lot_key: i.lot_key || '', price: i.price, gift_kind: i.gift_kind || '' })) : values.items || [];
  // For a confirmed order being edited, the stock it already holds is available to it.
  const heldQty = (pid) => (edit && order.stock_held ? order.items.filter((i) => i.product_id === pid).reduce((t, i) => t + i.qty, 0) : 0);
  // Product catalogue for the search box (any part of the name / SKU), with the lot that FIFO will use next
  const catalog = products.map((p) => ({
    // nh: the name with sizes bold + coloured, as on the agents' list
    id: p.id, name: p.name, nh: markSizes(p.name, esc, p.size_color), sku: p.sku || '', price: p.list_price ?? p.price, reg: p.price, stock: p.stock + heldQty(p.id), img: p.image_url || '', cat: p.category || '',
    lot: p.next_lot ? lotText(p.next_lot) : '', off: p.active || items.some((i) => Number(i.product_id) === p.id) ? 0 : 1, sold: p.sold || 0, s30: p.s30 || 0, fav: p.favorite ? 1 : 0,
    // more than one batch in stock → the batch is chosen when the product is added
    batches: (p.batches || []).length > 1 ? p.batches.map((b) => ({ k: b.key, label: lotText(b) || 'No batch (older stock)', qty: b.qty, exp: b.expired ? 1 : 0 })) : [] }));
  const allSources = [...new Set([...settings.sources, ...sources])];
  return `<div class="row"><h1>${edit ? `Edit ${esc(order.invoice_no)}` : 'New order'}</h1>${edit ? `<a href="/orders/${order.id}">← Back</a>` : ''}</div>
${error && error.startsWith('🎁') ? giftPop(error.replace(/^🎁\s*/, '')) : error ? `<p class="error">${esc(error)}</p>` : ''}
${products.length ? '' : '<p class="warn">Add products first on the <a href="/products">Products</a> page.</p>'}
<form method="post" action="${edit ? `/orders/${order.id}/edit` : '/orders'}" class="order-form" id="order-form"
  data-items='${esc(JSON.stringify(items))}' data-inside="${settings.deliveryInside}" data-suburban="${settings.deliverySuburban}" data-outside="${settings.deliveryOutside}">
<div class="grid2 wide-left">
<div>
  <section class="card">
    <h2>Customer</h2>
    ${edit ? '' : `<details class="agent-paste" id="agent-paste">
      <summary>📋 Paste agent’s order message</summary>
      <textarea id="agent-msg" rows="5" placeholder="Paste the message the agent copied from 🧾 Create order — number, address, products, advance and bill are filled in automatically"></textarea>
      <div class="agent-paste-row"><button type="button" class="btn sm" id="agent-fill">Fill order</button><span class="agent-paste-out" id="agent-out" aria-live="polite"></span></div>
      <ol class="paste-lines" id="agent-lines" hidden></ol>
      <ul class="paste-warns" id="agent-warns" hidden></ul>
      <input type="hidden" name="agent_msg" id="agent-msg-keep" value="${esc(values?.agent_msg || '')}">
    </details>`}
    <div class="grid2">
      <label>Mobile number <input name="customer_phone" value="${v('customer_phone')}" placeholder="01XXXXXXXXX" required inputmode="numeric" autocomplete="off" data-lookup ${edit ? '' : 'autofocus'}></label>
      <label>Customer name <input name="customer_name" value="${v('customer_name')}" required></label>
    </div>
    <div id="customer-info" class="customer-info" hidden></div>
    <div id="risk-box" class="risk-box" hidden aria-live="polite"></div>
    <label>Delivery address <textarea name="customer_address" rows="2" required placeholder="House, road, area, thana, district">${v('customer_address')}</textarea></label>
    <label class="check" id="allow-blocked" hidden><input type="checkbox" name="allow_blocked" value="1"> Create anyway (customer is blocked)</label>
  </section>
  <section class="card">
    <h2>Items</h2>
    <div class="qpick" data-qpick="order" data-catalog="catalog" data-tbody="#items tbody">
      <div class="qp-top"><b>Click to add products</b><small class="muted">★ = favourite</small></div>
      <div class="qp-filters">
        <label>Code / SKU <input type="search" class="qp-sku" placeholder="Type or scan…" autocomplete="off" inputmode="numeric"></label>
        <label>Name <input type="search" class="qp-name" placeholder="Type to search…" autocomplete="off"></label>
        <button type="button" class="qp-favbtn" aria-pressed="false" title="Show favourites only">★</button>
      </div>
      <div class="qp-list" role="list"></div>
    </div>
    <div class="psearch" id="psearch" hidden>
      <span class="psearch-ic" aria-hidden="true">⌕</span>
      <input type="search" id="psearch-input" placeholder="Search product — type any part of the name or SKU" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="psearch-list" aria-label="Search product">
      <kbd>↑↓ Enter</kbd>
      <ul class="psearch-list" id="psearch-list" role="listbox" hidden></ul>
    </div>
    <script type="application/json" id="catalog">${JSON.stringify(catalog).replace(/</g, '\\u003c')}</script>
    <table class="items" id="items"><thead><tr><th>Product</th><th class="w-qty">Qty</th><th class="w-price">Price</th><th class="r w-amt">Amount</th><th class="w1"></th></tr></thead><tbody></tbody></table>
    <p class="muted items-empty" id="items-empty">No items yet — search above and press Enter to add.</p>
    <template id="item-row"><tr>
      <td class="it-prod"><input type="hidden" name="product_id"><input type="hidden" name="lot_key" value=""><input type="hidden" name="gift_kind" value=""><span class="it-img"></span><span><b class="it-name"></b><small class="muted it-meta"></small><small class="lot-line it-lot"></small></span></td>
      <td><input name="qty" type="number" min="1" value="1" required></td>
      <td class="it-pr"><span class="money"><input name="price" type="number" min="0" step="1" class="in-price" aria-label="Selling price (৳)"></span><small class="it-list"></small></td>
      <td class="r line">৳0</td><td><button type="button" class="link remove" aria-label="Remove item">✕</button></td>
    </tr></template>
    <p class="stock-alert" id="stock-warn" hidden>Not enough stock for some items. ${edit && order.stock_held ? 'This order is confirmed, so it can’t be saved until stock is added.' : 'You can save it as <b>pending</b>, but it can’t be confirmed until stock arrives.'}</p>
  </section>
</div>
<div>
  <section class="card sticky">
    <h2>Payment & delivery</h2>
    <label>Delivery area
      <select name="delivery_zone" id="zone">
        <option value="inside" ${zone === 'inside' ? 'selected' : ''}>Inside Dhaka — ${tk(settings.deliveryInside)}</option>
        <option value="suburban" ${zone === 'suburban' ? 'selected' : ''}>Sub-urban — ${tk(settings.deliverySuburban)}</option>
        <option value="outside" ${zone === 'outside' ? 'selected' : ''}>Outside Dhaka — ${tk(settings.deliveryOutside)}</option>
      </select></label>
    <div class="grid2">
      <label>Delivery charge <input name="delivery_charge" type="number" min="0" value="${v('delivery_charge', zone === 'outside' ? settings.deliveryOutside : zone === 'suburban' ? settings.deliverySuburban : settings.deliveryInside)}"></label>
      <label>Discount <input name="discount" type="number" min="0" value="${v('discount', 0)}"></label>
    </div>
    <label>Advance paid (bKash/Nagad) <input name="paid" type="number" min="0" value="${v('paid', 0)}"></label>
    <dl class="summary">
      <dt>Subtotal</dt><dd id="subtotal">৳0</dd>
      <dt>Total</dt><dd id="total">৳0</dd>
      <dt>Cash to collect</dt><dd id="cod" class="big">৳0</dd>
    </dl>
    <p class="price-cut-note" id="price-cut" hidden></p>
    <label>Order source
      <select name="source"><option value="">—</option>${allSources.map((s) => `<option ${s === (src.source || '') ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></label>
    <div class="prebook">
      <label class="check"><input type="checkbox" name="prebook" value="1" ${src.prebook === '1' || (src.prebook === undefined && src.prebook_date) ? 'checked' : ''}> 📅 Pre book <small class="muted">(customer gave a date to dispatch or receive)</small></label>
      <div class="prebook-box">
        <label>Date <input type="date" name="prebook_date" value="${v('prebook_date')}"></label>
        <label>Dispatch / receive <select name="prebook_kind"><option value="dispatch" ${src.prebook_kind !== 'receive' ? 'selected' : ''}>Dispatch</option><option value="receive" ${src.prebook_kind === 'receive' ? 'selected' : ''}>Receive</option></select></label>
      </div>
    </div>
    <label>Note for courier <input name="note" value="${v('note')}" maxlength="200" placeholder="e.g. Call before delivery"></label>
    <label>Internal note <small class="muted">(staff only)</small><textarea name="internal_note" rows="2">${v('internal_note')}</textarea></label>
    <button class="btn block">${edit ? 'Save changes' : 'Create order'}</button>
  </section>
</div>
</div>
</form>`;
}

// ---------------------------------------------------------------- order detail
// Product source: which supplier and which lot / batch each item of this order came from
export function productSourceTable(o, trace, { links = true } = {}) {
  const byItem = new Map();
  for (const r of trace) { if (!byItem.has(r.item_id)) byItem.set(r.item_id, { ...r, lots: [] }); if (r.lot_id) byItem.get(r.item_id).lots.push(r); }
  const rows = [...byItem.values()];
  const held = o.stock_held || ['delivered', 'partial_delivered', 'returned'].includes(o.status);
  return `<table class="source-table"><thead><tr><th>Product</th><th class="r">Qty</th><th>Supplier</th><th>Lot / batch</th><th>Expiry</th><th>Purchase</th></tr></thead><tbody>
${rows.map((it) => {
    const fromLots = it.lots.reduce((a, l) => a + l.lot_qty, 0);
    const units = it.qty - (it.returned_qty || 0);
    const lines = it.lots.map((l) => `<tr><td>${esc(it.name)}${links && l.product_id ? ` <a class="muted small" href="/inventory/lots?product=${l.product_id}&amp;lot=${l.lot_id}" title="Who else got this lot">log</a>` : ''}</td><td class="r">${l.lot_qty}</td>
      <td>${l.supplier_name ? (links ? `<a href="/purchases/suppliers/${l.supplier_id}">${esc(l.supplier_name)}</a>` : esc(l.supplier_name)) : '<span class="muted">—</span>'}</td>
      <td><b>${esc(l.lot_no || '—')}</b></td><td>${l.expiry ? esc(l.expiry) : '<span class="muted">—</span>'}</td>
      <td>${l.purchase_id ? (links ? `<a href="/purchases/${l.purchase_id}">PO-${String(l.purchase_id).padStart(4, '0')}</a>` : `PO-${String(l.purchase_id).padStart(4, '0')}`) : '—'}${l.received_at ? `<br><small class="muted">${esc(String(l.received_at).slice(0, 10))}</small>` : ''}</td></tr>`);
    const rest = units - fromLots;
    if (rest > 0) lines.push(`<tr class="muted"><td>${esc(it.name)}</td><td class="r">${rest}</td><td colspan="4">${held ? 'older stock (from before lots were recorded — no supplier / batch)' : 'not taken from stock yet — the batch is chosen when the order is confirmed'}</td></tr>`);
    for (const r of (trace.returns || []).filter((x) => x.item_id === it.item_id)) {
      lines.push(`<tr class="ret-row"><td>↩ ${esc(it.name)} <small class="muted">returned ${esc(fmtDate(r.created_at))}${r.user_name ? ` · ${esc(r.user_name)}` : ''}</small></td><td class="r">${r.qty}</td>
      <td>${r.supplier_name ? esc(r.supplier_name) : '<span class="muted">—</span>'}</td><td><b>${esc(r.lot_no || (r.lot_id ? '—' : 'no batch'))}</b></td><td>${r.expiry ? esc(r.expiry) : '<span class="muted">—</span>'}</td>
      <td>${r.purchase_id ? `PO-${String(r.purchase_id).padStart(4, '0')}` : '—'} <small class="muted">back in stock</small></td></tr>`);
    }
    return lines.join('');
  }).join('')}
</tbody></table>`;
}
const productSourceCard = (o) => (o.trace ? `<section class="card"><h2>📦 Product source <small class="muted">supplier &amp; batch the customer received</small></h2>${productSourceTable(o, o.trace)}</section>` : '');

export function orderPage(o, { steadfastOn, stats, customer, user, shop, shortages = [], smsReady = false, smsLog = [], panelUrl = '', smsDraft = '', statusTags = [], tasks = [] }) {
  const open = OPEN_STATUSES.includes(o.status) && !o.consignment_id;
  const short = shortages.length > 0;
  const shortTitle = 'Not enough stock — add stock or edit the order first';
  const btns = [];
  if (o.status === 'pending') btns.push(short
    ? `<button class="btn" disabled title="${shortTitle}">✓ Mark confirmed</button>`
    : statusBtn(o.id, 'confirmed', '✓ Mark confirmed', ''));
  if (open && can(user, 'courier')) {
    const why = !steadfastOn ? 'Connect Steadfast on the Courier page' : short && o.status !== 'pending' ? shortTitle : '';
    btns.push(`<form method="post" action="/orders/${o.id}/send" class="inline"><button class="btn" ${why ? `disabled title="${why}"` : ''}>Send to Steadfast</button></form>`);
  }
  if (open || o.status === 'pending') btns.push(`<a class="btn ghost" href="/orders/${o.id}/edit">Edit</a>`);
  if (o.consignment_id && ['shipped', 'in_transit', 'on_hold'].includes(o.status)) btns.push(`<form method="post" action="/orders/${o.id}/refresh" class="inline"><button class="btn ghost">↻ Refresh courier status</button></form>`);
  if (['confirmed', 'shipped'].includes(o.status)) btns.push(`<a class="btn ${o.packed_at ? 'ghost' : ''}" href="/packing${qs({ invoice: o.invoice_no })}">📦 ${o.packed_at ? 'Re-pack' : 'Pack'}</a>`);
  btns.push(`<a class="btn ghost" href="/orders/print${qs({ ids: o.id, type: 'invoice' })}" target="_blank">Print invoice</a>`);
  btns.push(`<a class="btn ghost" href="/orders/print${qs({ ids: o.id, type: 'label' })}" target="_blank">Print label</a>`);
  btns.push(`<a class="btn ghost" href="/orders/new${qs({ copy: o.id })}">Duplicate</a>`);
  if (can(user, 'admin')) btns.push(`<a class="btn ghost" href="/tasks${qs({ order: o.invoice_no })}#add">📝 Assign task</a>`);
  if (open) btns.push(statusBtn(o.id, 'cancelled', 'Cancel order', 'danger', 'Cancel this order? Stock goes back.'));

  const codRow = ['delivered', 'partial_delivered'].includes(o.status) && o.cod > 0
    ? `<p>${o.cod_received ? `<span class="ok-text">✓ COD received</span> <small class="muted">${fmtDate(o.cod_received_at)}</small>` : '<span class="warn-text">COD not yet received from courier</span>'}
       ${can(user, 'cod') ? `<form method="post" action="/orders/${o.id}/cod" class="inline"><input type="hidden" name="received" value="${o.cod_received ? '0' : '1'}"><button class="btn ghost sm">${o.cod_received ? 'Undo' : 'Mark received'}</button></form>` : ''}</p>` : '';

  return `<div class="row"><h1>${esc(o.invoice_no)} ${badge(o.status)}</h1><small class="muted">Created ${fmtDate(o.created_at)}${o.created_by ? ` by ${esc(o.created_by)}` : ''}${o.source ? ` · ${esc(o.source)}` : ''}</small></div>
<div class="actions">${btns.join('')}</div>
${tasks.length ? `<div class="task-alert"><b>📋 Open task${tasks.length > 1 ? 's' : ''} on this order</b><ul>${tasks.map((t) => `<li><b>${esc(t.label)}</b> — ${esc(t.text)} <small class="muted">for ${esc(t.staff || '')}</small></li>`).join('')}</ul><small class="muted">It must be marked done before the order can be packed.</small></div>` : ''}
${o.duplicates?.length ? `<div class="dup-alert"><b>⚠ Possible duplicate order</b> — ${esc(o.customer_phone)} has ${o.duplicates.length} other open order${o.duplicates.length > 1 ? 's' : ''} (pending, confirmed or with courier). Check before confirming or sending:
  <ul>${o.duplicates.map((d) => `<li><a href="/orders/${d.id}"><b>${esc(d.invoice_no)}</b></a> ${badge(d.status)} ${tk(d.total)} <small class="muted">${fmtDate(d.created_at)}</small></li>`).join('')}</ul></div>` : ''}
${o.status === 'pending_return' ? `<div class="return-alert"><b>↩ Parcel is coming back${o.courier_status === 'partial_delivered' ? ' (partly delivered)' : ''}.</b> When it arrives, count what came back. Received items go back into stock.
  <a class="btn sm" href="/orders/${o.id}/return">Receive return</a></div>` : ''}
${o.return_received_at ? `<p class="muted">↩ Return received ${fmtDate(o.return_received_at)}</p>` : ''}
${short ? `<div class="stock-alert"><b>Can’t confirm yet — not enough stock.</b>
  <ul>${shortages.map((x) => `<li>${esc(x.name)}: need <b>${x.need}</b>, only <b>${x.have}</b> in stock</li>`).join('')}</ul>
  ${can(user, 'purchases.purchases:edit') ? '<a href="/purchases/new">Buy stock (new purchase)</a> · ' : ''}${(open || o.status === 'pending') && can(user, 'orders.edit:edit') ? `<a href="/orders/${o.id}/edit">Edit the order</a>` : ''}</div>` : ''}
${o.internal_note ? `<p class="note">📝 ${esc(o.internal_note)}</p>` : ''}${o.prebook_date ? `<p class="note">📅 Pre book: ${o.prebook_kind === 'receive' ? 'receive' : 'dispatch'} on ${dayText(o.prebook_date)}${o.prebook_confirmed_at ? ` · ✓ customer confirmed${o.prebook_confirmed_by ? ` (${esc(o.prebook_confirmed_by)})` : ''}` : ''}</p>` : ''}
<div class="grid3">
  <section class="card"><h2>Customer</h2>
    <p><b>${customer ? `<a href="/customers/${customer.id}">${esc(o.customer_name)}</a>` : esc(o.customer_name)}</b><br>
    <a href="tel:${esc(o.customer_phone)}">${esc(o.customer_phone)}</a> · <a href="${waLink(o.customer_phone)}" target="_blank" rel="noopener">WhatsApp</a><br>
    ${esc(o.customer_address)}</p>
    ${o.note ? `<p class="muted">Courier note: ${esc(o.note)}</p>` : ''}
  </section>
  <section class="card"><h2>Customer history</h2>
    ${stats ? `<p><b>${stats.orders}</b> orders · <b>${stats.delivered}</b> delivered · <b class="${stats.returned ? 'error-text' : ''}">${stats.returned}</b> returned</p>
    <p>${riskBadge(stats)} ${customer?.blocked ? '<span class="badge s-cancelled">Blocked</span>' : ''}</p>
    ${customer?.note ? `<p class="muted">${esc(customer.note)}</p>` : ''}` : ''}
  </section>
  <section class="card"><h2>Courier</h2>
    ${o.consignment_id ? `<p>Consignment <b>${esc(o.consignment_id)}</b><br>Tracking <b>${esc(o.tracking_code || '-')}</b><br>Steadfast: <b>${esc(label(o.courier_status || '-'))}</b>
    ${o.courier_charge !== null && o.courier_charge !== undefined ? `<br>Courier charge: ${tk(o.courier_charge)}` : ''}
    ${o.courier_message ? `<br><span class="muted">${esc(o.courier_message)}</span>` : ''}</p>
    <p>${o.tracking_code ? `<a href="https://steadfast.com.bd/t/${encodeURIComponent(o.tracking_code)}" target="_blank" rel="noopener">Public Tracking ↗</a> · ` : ''}<a href="${esc(panelLink(panelUrl, o))}" target="_blank" rel="noopener">Panel Link ↗</a></p>` : '<p class="muted">Not sent to the courier yet.</p>'}
    ${codRow}
    ${o.packed_at ? `<p class="ok-text">📦 Packed${o.packed_by ? ` by ${esc(o.packed_by)}` : ''} <small class="muted">${fmtDate(o.packed_at)}</small>${can(user, 'admin') && o.packed_method ? `<br><small class="${o.packed_method !== 'scan' ? 'warn-text' : 'muted'}">${o.packed_method === 'quick' ? '⚡ Quick pack — only the invoice / parcel ID was scanned, products were not checked' : o.packed_method === 'bulk' ? '⚡ Bulk packed with “Send others to Packed” — nothing was scanned for this order' : '✓ Every product was scanned at Packing'}</small>` : ''}</p>` : ['confirmed', 'shipped'].includes(o.status) ? '<p class="warn-text">Not packed yet</p>' : ''}
  </section>
</div>
<section class="card"><div class="row"><h2>Items</h2><small class="muted">${o.stock_held ? '✓ Stock taken for this order' : ['cancelled', 'returned'].includes(o.status) ? 'Stock returned' : 'Waiting for stock — taken when the purchase arrives or at packing'}</small></div>
<table><thead><tr><th>Product</th><th class="r">Price</th><th class="r">Qty</th><th class="r">Amount</th></tr></thead><tbody>
${o.items.map((i) => { const sh = shortages.find((x) => x.name === i.name); return `<tr class="${sh ? 'row-short' : ''}"><td>${esc(i.name)}${sh ? ` <small class="error-text">only ${sh.have} in stock</small>` : ''}${i.returned_qty ? ` <span class="badge s-returned">${i.returned_qty} returned</span>` : ''}${lotLine(i)}</td><td class="r">${tk(i.price)}</td><td class="r">${i.qty}</td><td class="r">${tk(i.price * i.qty)}</td></tr>`; }).join('')}
</tbody><tfoot>
<tr><td colspan="3" class="r">Subtotal</td><td class="r">${tk(o.subtotal)}</td></tr>
<tr><td colspan="3" class="r">Delivery${o.delivery_zone ? ` (${o.delivery_zone === 'suburban' ? 'sub-urban' : `${o.delivery_zone} Dhaka`})` : ''}</td><td class="r">${tk(o.delivery_charge)}</td></tr>
${o.discount ? `<tr><td colspan="3" class="r">Discount</td><td class="r">−${tk(o.discount)}</td></tr>` : ''}
<tr><td colspan="3" class="r"><b>Total</b></td><td class="r"><b>${tk(o.total)}</b></td></tr>
<tr><td colspan="3" class="r">Advance paid</td><td class="r">${tk(o.paid)}</td></tr>
<tr class="due"><td colspan="3" class="r"><b>Cash on delivery</b></td><td class="r"><b>${tk(o.cod)}</b></td></tr>
${o.cod_collected !== null && o.cod_collected !== undefined ? `<tr><td colspan="3" class="r">Collected by courier</td><td class="r ${o.cod_collected < o.cod ? 'warn-text' : 'ok-text'}">${tk(o.cod_collected)}${o.cod_collected < o.cod ? ' (partial)' : ''}</td></tr>` : ''}
</tfoot></table>
${o.consignment_id ? '' : `<form method="post" action="/orders/${o.id}/payment" class="inline-form">
  <label>Advance paid <input type="number" name="paid" min="0" max="${o.total}" value="${o.paid}"></label><button class="btn ghost sm">Update</button></form>`}
</section>
<div class="grid2">
<section class="card"><h2>Tags</h2>
  <div class="otable-tags">${tagCell({ ...o, tag_list: splitTagStr(o.tags), cust_orders: stats?.orders, success_rate: stats?.returnRate !== undefined && (stats.delivered + stats.returned) ? 100 - stats.returnRate : null, cust_returned: stats?.returned }, {})}</div>
  <h2 class="mt">Status tags</h2>
  <div class="otable-tags">${statusTagCell({ ...o, status_tag_list: splitTagStr(o.status_tags) }, { statusTags })}</div>
  <datalist id="all-tags"></datalist>
</section>
<section class="card"><h2>💬 SMS to customer</h2>
  ${smsReady ? `<form method="post" action="/orders/${o.id}/sms" class="sms-form">
    <textarea name="message" rows="3" maxlength="600" data-sms-count>${esc(smsDraft)}</textarea>
    <div class="row"><small class="muted" data-sms-counter></small><button class="btn sm">Send SMS</button></div>
  </form>` : `<p class="muted">SMS isn’t set up yet.${can(user, 'admin') ? ' <a href="/settings/sms">Set up SMS →</a>' : ''}</p>`}
  ${smsLog.length ? `<ul class="events">${smsLog.map((m) => `<li><time>${fmtDate(m.created_at)}</time> ${m.ok ? '<span class="ok-text">✓ sent</span>' : '<span class="error-text">✕ failed</span>'} ${esc(m.message)}${m.ok ? '' : `<br><small class="muted">${esc(m.response)}</small>`}</li>`).join('')}</ul>` : ''}
</section>
</div>
<div class="grid2">
<section class="card"><h2>Change status</h2>
  <form method="post" action="/orders/${o.id}/status" class="inline-form">
    <select name="status">${STATUSES.map((s) => `<option value="${s}" ${s === o.status ? 'selected' : ''}>${label(s)}</option>`).join('')}</select>
    <button class="btn ghost sm">Save</button>
  </form>
  <p class="muted">Confirmed and later statuses take the products out of stock, so they need enough stock. Once the parcel is with Steadfast, its status updates automatically.</p>
  <form method="post" action="/orders/${o.id}/note" class="inline-form">
    <label class="grow">Add a note to history <input name="message" maxlength="300" required></label><button class="btn ghost sm">Add</button>
  </form>
</section>
${can(user, 'admin') && o.status !== 'cancelled' ? `<section class="card danger-card" id="force-cancel"><h2>⛔ Force cancel <small class="muted">admin only</small></h2>
  <p class="muted">Cancels this order whatever its status${o.consignment_id ? ' — even with the courier. Steadfast updates won’t change it back; cancel the parcel in your Steadfast panel too' : ''}.</p>
  <form method="post" action="/orders/${o.id}/force-cancel" class="force-form">
    <label>Reason <input name="reason" maxlength="300" required placeholder="e.g. customer refused, fake order"></label>
    ${o.stock_held ? '<label class="check"><input type="checkbox" name="restock" value="1" checked> Put the products back in stock</label>' : '<input type="hidden" name="restock" value="1">'}
    <button class="btn danger" data-confirm="Force cancel ${esc(o.invoice_no)}? This can’t be undone.">Force cancel order</button>
  </form>
</section>` : ''}
${o.force_cancelled_at ? `<p class="warn">⛔ Force-cancelled ${fmtDate(o.force_cancelled_at)} — courier updates no longer change this order.</p>` : ''}
${productSourceCard(o)}
${o.agent_msg ? `<section class="card pasted-msg"><details open><summary><h2>📋 Pasted agent message</h2></summary><pre>${esc(o.agent_msg)}</pre></details></section>` : ''}
<section class="card"><h2>History</h2>
  <ul class="events">${o.events.map((e) => `<li class="ev-${esc(e.kind)}"><time title="${fmtDate(e.created_at)}">${fmtDate(e.created_at)}</time> ${esc(e.message)}${e.user_name ? ` <small class="muted">— ${esc(e.user_name)}</small>` : ''}</li>`).join('')}</ul>
</section>
</div>
<p class="muted">Customer tracking link: <a href="/track?invoice=${encodeURIComponent(o.invoice_no)}" target="_blank" rel="noopener"><code>/track?invoice=${esc(o.invoice_no)}</code></a> (the customer enters their phone number)</p>`;
}

const riskBadge = (st) => st.orders <= 1 && !st.returned ? '<span class="badge">New customer</span>'
  : `<span class="badge risk-${st.risk}">${st.risk === 'high' ? '⚠ High return risk' : st.risk === 'medium' ? 'Some returns' : '✓ Reliable'} · ${st.returnRate}% returns</span>`;

const statusBtn = (id, status, text, cls = 'ghost', confirm = '') =>
  `<form method="post" action="/orders/${id}/status" class="inline"><input type="hidden" name="status" value="${status}"><button class="btn ${cls}" ${confirm ? `data-confirm="${esc(confirm)}"` : ''}>${text}</button></form>`;

// ---------------------------------------------------------------- printing
// "Lot B12 · Exp 2027-03-01" (one line per lot an item came from)
export const lotText = (l) => [l.lot_no ? `Lot ${l.lot_no}` : '', l.expiry ? `Exp ${l.expiry}` : ''].filter(Boolean).join(' · ');
const lotLine = (i) => (i.lots?.length ? `<br><small class="lot-line">${i.lots.map((l) => esc(lotText(l)) + (i.lots.length > 1 ? ` ×${l.qty}` : '')).join('<br>')}</small>` : '');

function invoiceSheet(o, shop) {
  return `<div class="sheet"><div class="sheet-in">
  <div class="inv-top">
    ${shop.logoUrl ? `<img src="${esc(shop.logoUrl)}" alt="" class="logo">` : ''}<h1>${esc(shop.name)}</h1>
    <div class="inv-parcel">${o.consignment_id ? `Parcel ID: <b>${esc(o.consignment_id)}</b>` : '<span class="muted">Parcel ID: not uploaded yet</span>'}</div>
    ${o.consignment_id ? `<div class="parcel-bc">${barcodeSvg(o.consignment_id, { height: 44, module: 2, className: 'barcode bc-parcel' })}</div>` : ''}
    <p class="inv-shop">${esc(shop.address)}${shop.address && shop.phone ? ' · ' : ''}${esc(shop.phone)}${shop.email ? ` · ${esc(shop.email)}` : ''}</p>
  </div>
  ${o.cust_seq ? `<div class="inv-seq">${ordinal(o.cust_seq)} <small>order</small></div>` : ''}
  <div class="inv-mid">
    <div class="inv-to"><b>Bill to</b><br>${esc(o.customer_name)}<br>${esc(o.customer_phone)}<br>${esc(o.customer_address)}</div>
    <div class="inv-no"><h2>INVOICE</h2><b>${esc(o.invoice_no)}</b> · ${fmtDate(o.created_at, false)}
      <div class="inv-bc">${barcodeSvg(o.invoice_no, { height: 22, module: 1, className: 'barcode bc-inv' })}</div></div>
  </div>
  <table><thead><tr><th>#</th><th>Item</th><th class="r">Price</th><th class="r">Qty</th><th class="r">Amount</th></tr></thead><tbody>
  ${o.items.map((i, n) => `<tr><td>${n + 1}</td><td>${esc(i.name)}${lotLine(i)}</td><td class="r">${tk(i.price)}</td><td class="r">${i.qty}</td><td class="r">${tk(i.price * i.qty)}</td></tr>`).join('')}
  </tbody><tfoot>
  <tr><td colspan="4" class="r">Subtotal</td><td class="r">${tk(o.subtotal)}</td></tr>
  <tr><td colspan="4" class="r">Delivery charge</td><td class="r">${tk(o.delivery_charge)}</td></tr>
  ${o.discount ? `<tr><td colspan="4" class="r">Discount</td><td class="r">−${tk(o.discount)}</td></tr>` : ''}
  <tr><td colspan="4" class="r"><b>Total</b></td><td class="r"><b>${tk(o.total)}</b></td></tr>
  ${o.paid ? `<tr><td colspan="4" class="r">Paid in advance</td><td class="r">−${tk(o.paid)}</td></tr>` : ''}
  <tr class="due"><td colspan="4" class="r"><b>Amount to collect (COD)</b></td><td class="r"><b>${tk(o.cod)}</b></td></tr>
  </tfoot></table>
  <div class="inv-foot">${o.consignment_id ? `<span>Steadfast consignment ${esc(o.consignment_id)} · Tracking ${esc(o.tracking_code || '-')}</span>` : ''}<span class="thanks">${esc(shop.footer || `Thank you for shopping with ${shop.name}!`)}</span></div>
</div></div>`;
}

// Invoice paper: A5 portrait invoices, two side by side on an A4 landscape sheet (default), or one A5 portrait per page.
const INVOICE_PAGE = { a5: '@page { size: 148mm 210mm; margin: 0; }', a4: '@page { size: 297mm 210mm; margin: 0; }' };

function labelCard(o, shop) {
  return `<div class="label">
  <div class="lab-head"><b>${esc(shop.name)}</b><span>${esc(shop.phone)}</span></div>
  ${o.consignment_id ? `<div class="lab-parcel">${barcodeSvg(o.consignment_id, { height: 44, module: 2, className: 'barcode bc-parcel' })}<div class="pid">Parcel ID <b>${esc(o.consignment_id)}</b></div></div>` : ''}
  <div class="lab-inv">${barcodeSvg(o.invoice_no, o.consignment_id ? { height: 22, module: 1, className: 'barcode bc-inv' } : { height: 38 })}<span>${esc(o.invoice_no)}${o.tracking_code ? ` · <b>${esc(o.tracking_code)}</b>` : ''}</span></div>
  <div class="lab-to"><small>TO</small><br><b>${esc(o.customer_name)}</b><br>${esc(o.customer_phone)}<br>${esc(o.customer_address)}</div>
  <div class="lab-items">${o.items.map((i) => `${esc(i.name)} ×${i.qty}`).join(', ')}</div>
  <div class="lab-cod">COD <b>${tk(o.cod)}</b></div>
  ${o.note ? `<div class="lab-note">${esc(o.note)}</div>` : ''}
</div>`;
}

export function printPage(orders, type, shop, layout = 'a4') {
  if (type === 'label') {
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Labels (${orders.length})</title>
<link rel="stylesheet" href="/public/style.css?v=${ASSET_V}"></head><body class="print print-labels">
<div class="noprint printbar"><b>${orders.length} label${orders.length === 1 ? '' : 's'}</b> <button class="btn" data-print>Print</button></div>
<div class="labels">${orders.map((o) => labelCard(o, shop)).join('')}</div><script src="/public/app.js?v=${ASSET_V}" defer></script></body></html>`;
  }
  const lay = layout === 'a5' ? 'a5' : 'a4';
  const pairs = [];
  for (let k = 0; k < orders.length; k += 2) pairs.push(orders.slice(k, k + 2));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Invoices (${orders.length})</title>
<link rel="stylesheet" href="/public/style.css?v=${ASSET_V}"><style id="inv-page" data-a5="${INVOICE_PAGE.a5}" data-a4="${INVOICE_PAGE.a4}">${INVOICE_PAGE[lay]}</style></head><body class="print print-invoices lay-${lay}" data-inv-layout="${lay}">
<div class="noprint printbar"><b>${orders.length} invoice${orders.length === 1 ? '' : 's'}</b>
  <span class="lay-pick" role="group" aria-label="Paper"><button type="button" class="btn ghost" data-inv-lay="a4">2 per A4 landscape (cut line)</button><button type="button" class="btn ghost" data-inv-lay="a5">1 A5 portrait</button></span>
  <button class="btn" data-print>Print</button>
  <small class="print-tip">Print dialog → <b>More settings</b> → untick <b>Headers and footers</b> (stops the web address and date printing) · Margins: Default · Scale: 100%</small></div>
<div class="inv-pages">${pairs.map((two) => `<div class="pair">${two.map((o) => invoiceSheet(o, shop)).join('')}</div>`).join('')}</div>
<script src="/public/app.js?v=${ASSET_V}" defer></script></body></html>`;
}

// ---------------------------------------------------------------- products
const SORT_LABELS = [['', 'Default order'], ['price_asc', 'Price: low → high'], ['price_desc', 'Price: high → low'], ['stock_asc', 'Stock: low → high'], ['stock_desc', 'Stock: high → low'], ['cost_asc', 'Cost: low → high'], ['cost_desc', 'Cost: high → low'], ['name_asc', 'Name: A → Z'], ['name_desc', 'Name: Z → A'], ['disc_asc', 'Agent discount: low → high'], ['disc_desc', 'Agent discount: high → low']];
// clickable column header that flips asc/desc
const sortTh = (label, key, sort, search) => {
  const cur = sort === `${key}_asc` ? 'asc' : sort === `${key}_desc` ? 'desc' : '';
  const next = cur === 'asc' ? `${key}_desc` : `${key}_asc`;
  return `<th class="r sortable ${cur}"><a href="/products${qs({ q: search, sort: next })}" title="Sort by ${label.toLowerCase()} ${cur === 'asc' ? 'high → low' : 'low → high'}">${label}<i class="sort-ic">${cur === 'asc' ? '▲' : cur === 'desc' ? '▼' : '⇅'}</i></a></th>`;
};

/** Expiry as Year / Month "Jan (1)" / Day (0 = month only) → hidden yyyy-mm-dd; public/app.js keeps it in sync. */
export function expPick(value = '') {
  const [y, m, d] = String(value || '').split('-');
  const now = new Date().getFullYear();
  const years = [...new Set([...Array.from({ length: 13 }, (_, k) => String(now - 2 + k)), ...(y ? [y] : [])])].sort();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `<div class="exp-pick"><input type="hidden" name="expiry" value="${esc(value || '')}">
    <select class="exp-y" required aria-label="Expiry year"><option value="">Year</option>${years.map((v) => `<option ${v === y ? 'selected' : ''}>${v}</option>`).join('')}</select>
    <select class="exp-m" required aria-label="Expiry month"><option value="">Month</option>${months.map((n, k) => { const v = String(k + 1).padStart(2, '0'); return `<option value="${v}" ${v === m ? 'selected' : ''}>${n} (${k + 1})</option>`; }).join('')}</select>
    <select class="exp-d" required aria-label="Expiry day"><option value="">Day</option><option value="00" ${d === '00' ? 'selected' : ''}>0 (month)</option>${Array.from({ length: 31 }, (_, k) => { const v = String(k + 1).padStart(2, '0'); return `<option value="${v}" ${v === d ? 'selected' : ''}>${k + 1}</option>`; }).join('')}</select></div>`;
}

export const PRODUCT_FILTERS = [['', 'All'], ['new', '🆕 New added'], ['active', 'Active'], ['inactive', 'Inactive'], ['low', 'Low stock'], ['out', 'Out of stock'], ['deleted', 'Deleted']];
export function productsPage({ discountOn = false, products, edit, error, categories, search, sort = '', user, lowStock, filter = '', per = 20, page = 1, total = products.length, counts = {}, stockValue = 0, stockCost = 0, stockPrice = 0, openForm = false, lots = [], notesCard = '' , sizeColor = new Map()}) {
  const e = edit || {};
  const editable = can(user, 'inventory.products:edit');
  const showCost = can(user, 'products');
  const pages = Math.max(1, Math.ceil(total / per));
  const link = (o) => `/products${qs({ q: search, sort, filter, per: per === 20 ? '' : per, ...o })}`;
  const from = total ? (page - 1) * per + 1 : 0;
  const to = Math.min(total, page * per);
  const stockCls = (p) => (p.stock <= 0 ? 'out' : p.stock <= (p.reorder_level ?? lowStock) ? 'low' : 'ok');
  const menu = (p) => `<details class="rowmenu"><summary aria-label="Product actions" title="More">⋮</summary><div class="menu">
    <a class="mi" href="/inventory/ledger${qs({ product: p.id })}">📜 Stock history</a>
    <a class="mi" href="/inventory/lots${qs({ product: p.id })}">🏷 Lots & product log</a>
    ${p.sku && !p.deleted_at ? `<a class="mi" href="/products/barcodes${qs({ ids: p.id, copies: Math.max(1, p.stock) })}" target="_blank">▥ Print barcode (${Math.max(1, p.stock)})</a>` : ''}
    ${can(user, 'admin') && !p.deleted_at ? `<a class="mi" href="${link({ edit: p.id, page: page > 1 ? page : '' })}#adjust">± Adjust stock (admin)</a>` : ''}
    ${editable && !p.deleted_at ? `<a class="mi" href="/purchases/new">🛒 Buy more (new purchase)</a><hr>
    <form method="post" action="/products/${p.id}/delete"><button class="mi danger" data-confirm="Delete “${esc(p.name)}”? It disappears from products and new orders. Its orders, stock history, lots and purchases are kept, and you can restore it later.">🗑 Delete product</button></form>` : ''}
    ${editable && p.deleted_at ? `<hr><form method="post" action="/products/${p.id}/restore"><button class="mi">↺ Restore product</button></form>` : ''}
  </div></details>`;
  // admin: click price / cost / stock, type, and it saves by itself
  const inlineOk = can(user, 'admin');
  // agents' price list settings right here (saved by themselves): discount price + on, highlight, note, stock out
  const agentCols = editable;
  // one big ✓ for every product: agents see the discount price (where set) or the regular price
  const discTick = `<form method="post" action="/inventory/agent/discount-all" class="disc-tick"><input type="hidden" name="on" value="${discountOn ? 0 : 1}"><button class="dt-btn${discountOn ? ' on' : ''}" aria-pressed="${discountOn ? 'true' : 'false'}" title="Tap to ${discountOn ? 'show agents the regular price' : 'show agents the discount price'}"><span class="dt-box" aria-hidden="true">${discountOn ? '✓' : ''}</span><span class="dt-txt"><b>Agents see discount price</b><small>${discountOn ? 'On — the discount price where one is set' : 'Off — agents see regular prices'}</small></span></button></form>`;
  const agentCells = (p) => {
    if (p.deleted_at) return '<td class="ag-cell muted">—</td><td class="ag-cell"></td><td class="ag-cell"></td><td class="ag-cell"></td>';
    const u = `/inventory/agent/${p.id}`;
    return `<td class="ag-cell"><div class="ag-disc"><input class="ag-in" type="number" inputmode="numeric" min="1" data-url="${u}/discount" data-field="discount_price" value="${p.discount_price || ''}" placeholder="৳" aria-label="Agent discount price for ${esc(p.name)}"></div></td>
  <td class="ag-cell"><input class="ag-in" data-url="${u}/highlight" data-field="agent_highlight" maxlength="40" value="${esc(p.agent_highlight || '')}" placeholder="e.g. 30 ML · BIG" aria-label="Highlight for ${esc(p.name)}"></td>
  <td class="ag-cell"><input class="ag-in" data-url="${u}/note" data-field="agent_note" maxlength="300" value="${esc(p.agent_note || '')}" placeholder="Note for agents" aria-label="Agent note for ${esc(p.name)}"></td>
  <td class="ag-cell"><button type="button" class="ag-out${p.stock_out ? ' on' : ''}" data-url="${u}/stockout" data-out="${p.stock_out ? 0 : 1}" title="Agents see this product as stock out">${p.stock_out ? 'Stock out' : 'Available'}</button></td>`;
  };
  const ie = (p, field, html) => (inlineOk && !p.deleted_at ? `<button type="button" class="ie" data-ie="${field}" data-id="${p.id}" data-v="${p[field] ?? 0}" title="Click to change ${field}">${html}</button>` : html);
  const row = (p, i) => `<tr class="${p.deleted_at ? 'row-deleted' : ''} ${!p.active && !p.deleted_at ? 'row-inactive' : ''}" style="--i:${i}">
  <td><div class="pcell">${p.image_url ? `<img src="${esc(p.image_url)}" alt="" class="pthumb" loading="lazy">` : `<span class="pthumb ph">${initials(p.name)}</span>`}
    <div class="pinfo"><b class="pname">${editable && !p.deleted_at ? `<a href="${link({ edit: p.id, page: page > 1 ? page : '' })}">${markSizes(p.name, esc, sizeColor.get(p.id))}</a>` : markSizes(p.name, esc, sizeColor.get(p.id))}</b>
    <span class="pmeta">${p.sku ? `<code>${esc(p.sku)}</code>` : '<span class="muted">no SKU</span>'}${p.category ? ` · ${esc(p.category)}` : ''}
    ${!p.checked_at && !p.deleted_at ? ' · <span class="pill new">New</span>' : ''}${p.deleted_at ? ` · <span class="pill del">Deleted ${esc(String(p.deleted_at).slice(0, 10))}${p.deleted_by ? ` by ${esc(p.deleted_by)}` : ''}</span>` : p.active ? '' : ' · <span class="pill inactive">Inactive</span>'}</span></div></div></td>
  <td class="r">${ie(p, 'price', `<b>${tk(p.price)}</b>`)}</td>
  ${showCost ? `<td class="r">${ie(p, 'cost', p.cost ? tk(p.cost) : '<span class="muted">—</span>')}</td><td class="r c-margin">${p.cost && p.price ? `<span class="margin ${p.price - p.cost < 0 ? 'neg' : ''}">${Math.round(((p.price - p.cost) / p.price) * 100)}%</span>` : '<span class="muted">—</span>'}</td>` : ''}
  <td class="r">${ie(p, 'stock', `<span class="stock-pill ${stockCls(p)}">${p.stock}</span>`)}</td>
  <td class="r">${p.pending_qty ? `<span class="${p.pending_qty > p.stock ? 'error-text' : 'muted'}" title="${p.pending_qty > p.stock ? `Short by ${p.pending_qty - p.stock}` : 'Enough stock'}">${p.pending_qty}${p.pending_qty > p.stock ? ' ⚠' : ''}</span>` : '<span class="muted">—</span>'}</td>
  ${agentCols ? agentCells(p) : ''}
  <td class="r nowrap">${editable && !p.deleted_at && !p.checked_at ? `<form method="post" action="/products/${p.id}/checked" class="inline"><button class="chk-btn" title="Price and details checked — remove from New added">✓ Checked</button></form> ` : ''}${editable && !p.deleted_at ? `<form method="post" action="/products/${p.id}/active" class="inline"><input type="hidden" name="active" value="${p.active ? 0 : 1}"><button class="act-btn ${p.active ? '' : 'is-off'}" title="${p.active ? 'Hide from new orders' : 'Make available for new orders again'}">${p.active ? 'Deactivate' : 'Activate'}</button></form><a class="btn ghost sm" href="${link({ edit: p.id, page: page > 1 ? page : '' })}">Edit</a>` : ''}${menu(p)}</td></tr>`;
  const drawerOpen = editable && (openForm || e.id || error);
  return `${inventoryTabs('products')}
${notesCard}
<div class="row phead"><h2>Products <small class="muted">${counts.all ?? total}${can(user, 'admin') ? '' : ` · stock value ${tk(stockValue)}`}</small></h2>
  <div class="actions">
    <details class="bc-pop"><summary class="btn ghost">▥ Print barcodes</summary><form method="get" action="/products/barcodes" target="_blank" class="pop"><label>Copies of each <input type="number" name="copies" value="1" min="1" max="200"></label><button class="btn sm">Print all SKU barcodes</button></form></details>
  </div></div>
${can(user, 'admin') || agentCols ? `<div class="inv-totals" id="inv-totals">${can(user, 'admin') ? `<div><span>Total inventory cost</span><b>${tk(stockCost)}</b><small>stock × cost price, all products</small></div><div><span>Total inventory price</span><b>${tk(stockPrice)}</b><small>stock × selling price, all products</small></div>` : ''}${agentCols ? discTick : ''}</div>` : ''}
<p class="muted hint">Stock is changed only by <a href="/purchases/new">purchases</a> (and automatically by orders and returns). Pending orders don’t take stock until confirmed; “Waiting” shows what they need.</p>
${error && !drawerOpen ? `<p class="error">${esc(error)}</p>` : ''}
<section class="card flush ptable-card" data-live-results>
<form class="ptoolbar" method="get">
  <div class="psearch-box"><span aria-hidden="true">⌕</span><input name="q" type="search" placeholder="Search name, SKU or category" value="${esc(search)}" autocomplete="off" data-live-search></div>
  <select name="sort" aria-label="Sort" data-autosubmit>${SORT_LABELS.filter(([k]) => showCost || !k.startsWith('cost')).map(([k, l]) => `<option value="${k}" ${k === sort ? 'selected' : ''}>${l}</option>`).join('')}</select>
  <label class="per">Show <select name="per" data-autosubmit>${[10, 20, 50, 100].map((n) => `<option ${n === per ? 'selected' : ''}>${n}</option>`).join('')}</select> per page</label>
  ${filter ? `<input type="hidden" name="filter" value="${esc(filter)}">` : ''}
  ${search || sort || filter ? '<a href="/products" class="clear">Clear</a>' : ''}
</form>
${filter === 'new' ? `<p class="new-hint">Products added since they were last checked. Check each one’s price and details, then press <b>✓ Checked</b> and it leaves this list.${editable && counts.new ? ` <form method="post" action="/products/checked-all" class="inline"><button class="btn ghost sm" data-confirm="Mark all ${counts.new} new products as checked?">Mark all checked</button></form>` : ''}</p>` : ''}
<nav class="fchips">${PRODUCT_FILTERS.map(([k, l]) => `<a href="${link({ filter: k, page: '' })}" class="fchip ${filter === k ? 'on' : ''} ${k === 'deleted' ? 'fchip-del' : ''}">${l}${counts[k || 'all'] !== undefined ? ` <span>${counts[k || 'all']}</span>` : ''}</a>`).join('')}</nav>
<div class="table-wrap"><table class="products-table"><thead><tr><th>Product</th>${sortTh('Price', 'price', sort, search)}${showCost ? `${sortTh('Cost', 'cost', sort, search)}<th class="r">Margin</th>` : ''}${sortTh('Stock', 'stock', sort, search)}<th class="r" title="Quantity in pending orders, not yet taken from stock">Waiting</th>${agentCols ? '' + sortTh('Agent discount', 'disc', sort, search).replace('class="r sortable', 'class="ag-col sortable') + '<th class="ag-col" title="Box next to the price on the agents’ list">Highlight</th><th class="ag-col">Agent note</th><th class="ag-col">For agents</th>' : ''}<th class="r w1"></th></tr></thead><tbody>
${products.map(row).join('') || `<tr><td colspan="7" class="muted empty">${filter === 'deleted' ? 'No deleted products.' : search ? 'No product matches your search.' : 'No products yet.'}</td></tr>`}
</tbody></table></div>
<div class="pfoot"><span class="muted">${total ? `Showing <b>${from}–${to}</b> of <b>${total}</b>` : ''}</span>
${pages > 1 ? `<nav class="pages">${page > 1 ? `<a href="${link({ page: page - 1, edit: '' })}" aria-label="Previous page">‹</a>` : '<span class="off">‹</span>'}
${Array.from({ length: pages }, (_, i) => i + 1).filter((n) => n === 1 || n === pages || Math.abs(n - page) <= 2).map((n, i, arr) => `${i && n - arr[i - 1] > 1 ? '<span class="gap">…</span>' : ''}${n === page ? `<span class="cur">${n}</span>` : `<a href="${link({ page: n, edit: '' })}">${n}</a>`}`).join('')}
${page < pages ? `<a href="${link({ page: page + 1, edit: '' })}" aria-label="Next page">›</a>` : '<span class="off">›</span>'}</nav>` : ''}</div>
</section>
${editable ? `<div class="drawer ${drawerOpen ? 'open' : ''}" data-drawer ${drawerOpen ? '' : 'hidden'}>
<a class="drawer-bg" href="${link({ page: page > 1 ? page : '' })}" data-drawer-close aria-label="Close"></a>
<aside class="drawer-panel" role="dialog" aria-label="${e.id ? 'Edit product' : 'Add product'}">
<div class="drawer-head"><h2>${e.id ? 'Edit product' : 'Add product'}</h2><a href="${link({ page: page > 1 ? page : '' })}" class="drawer-x" data-drawer-close aria-label="Close">✕</a></div>
${error ? `<p class="error">${esc(error)}</p>` : ''}
<form method="post" action="/products" class="drawer-form">
  ${e.id ? `<input type="hidden" name="id" value="${esc(e.id)}">` : ''}
  <div class="photo-field big"><span class="ph-prev" data-photo-preview>${e.image_url ? `<img src="${esc(e.image_url)}" alt="">` : '📷'}</span>
    <label class="grow">Product photo <small class="muted">(from your phone or computer)</small><input type="file" accept="image/*" data-photo></label></div>
  <input type="hidden" name="image_data">
  <label>Name <input name="name" value="${esc(e.name)}" required ${e.id ? '' : 'autofocus'}></label>
  <div class="grid2"><label>SKU <input name="sku" value="${esc(e.sku)}" placeholder="GH-001"></label>
  <label>Category <input name="category" value="${esc(e.category)}" list="cats"></label></div>
  <datalist id="cats">${categories.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
  <div class="grid2"><label>Selling price (৳) <input name="price" type="number" min="0" value="${esc(e.price ?? 0)}" required></label>
  <label>Cost price (৳) <input name="cost" type="number" min="0" value="${esc(e.cost ?? 0)}"></label></div>
  <div class="grid2"><div class="stock-ro"><span>Stock</span><b>${e.id ? esc(e.stock ?? 0) : 0}</b><small class="muted">${e.id ? (can(user, 'admin') ? 'purchases add stock · admin can adjust below' : 'changes only through purchases') : 'add stock with a purchase'}</small></div>
  <label>Low-stock alert at <input name="reorder_level" type="number" min="0" placeholder="default ${lowStock}" value="${esc(e.reorder_level ?? '')}"></label></div>
  <details class="more"><summary>Image link instead of a photo</summary><label>Image link <small class="muted">(https://…)</small><input name="image_url" value="${esc(e.image_url)}" placeholder="https://…/product.jpg"></label></details>
  <div class="drawer-actions"><button class="btn">${e.id ? 'Save changes' : 'Add product'}</button><a href="${link({ page: page > 1 ? page : '' })}" data-drawer-close>Cancel</a>
  ${e.id ? '<a href="/purchases/new" class="btn ghost sm">🛒 Add stock (purchase)</a>' : ''}</div>
</form>
${e.id && can(user, 'admin') ? `<form method="post" action="/products/${esc(e.id)}/stock" class="adjust-form" id="adjust">
  <h3>± Adjust stock <small class="muted">admin only</small></h3>
  <div class="grid2"><label>Change by <input name="delta" type="number" step="1" placeholder="e.g. 5 or -2" required></label>
  <label>Reason <select name="reason"><option value="count">Stock count correction</option><option value="damaged">Damaged / lost</option><option value="manual">Other adjustment</option></select></label></div>
  <label>Note <input name="note" maxlength="200" placeholder="optional"></label>
  <button class="btn ghost sm">Adjust stock</button>
  <p class="muted small">Logged in the stock ledger with your name. Use purchases for stock you bought.</p>
</form>` : ''}
${e.id && can(user, 'admin') ? `<section class="lot-edit" id="batches"><h3>🏷 Batches <small class="muted">admin only · fix a lot no. or expiry</small></h3>
  ${lots.length ? lots.slice().reverse().map((l) => `<form method="post" action="/products/${esc(e.id)}/lots/${l.id}" class="lot-row ${l.qty_left > 0 ? '' : 'is-empty'}">
    <div class="lot-info"><b>${l.qty_left}</b> of ${l.qty_in} left<br><small class="muted">received ${esc(String(l.received_at).slice(0, 10))}${l.purchase_id ? ` · PO-${String(l.purchase_id).padStart(4, '0')}` : ''}</small></div>
    <label>Lot / batch no. <input name="lot_no" value="${esc(l.lot_no || '')}" maxlength="60" required></label>
    <label>Expiry ${expPick(l.expiry || '')}</label>
    <button class="btn ghost sm">Save</button></form>`).join('') : '<p class="muted">No batches yet — they are made by purchases.</p>'}
  <p class="muted small">Changes show on new invoices, the agent page, packing and purchase history, and are logged in the stock ledger. Stock doesn’t change.</p>
</section>` : ''}
</aside></div>` : ''}`;
}

// ---------------------------------------------------------------- customers
export function customersPage({ rows, total, search, filter, page, pageSize }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const tabs = [['', 'All'], ['repeat', 'Repeat buyers'], ['returners', 'Have returns'], ['blocked', 'Blocked']];
  return `<div class="row"><h1>Customers <small class="muted">${total}</small></h1><div class="actions"><a class="btn ghost" href="/customers/import">⇪ Import old customers</a></div></div>
<nav class="tabs">${tabs.map(([k, t]) => `<a href="/customers${qs({ q: search, filter: k })}" class="${(filter || '') === k ? 'on' : ''}">${t}</a>`).join('')}</nav>
<form class="filters" method="get">${filter ? `<input type="hidden" name="filter" value="${esc(filter)}">` : ''}<input name="q" class="grow" placeholder="Search name, phone, address" value="${esc(search)}"><button class="btn ghost">Search</button></form>
<div class="card flush">${rows.length ? `<table><thead><tr><th>Customer</th><th>Address</th><th class="r">Orders</th><th class="r">Delivered</th><th class="r">Returned</th><th class="r">Spent</th><th>Last order</th></tr></thead><tbody>
${rows.map((c) => `<tr><td><a href="/customers/${c.id}"><b>${esc(c.name)}</b></a>${c.blocked ? ' <span class="badge s-cancelled">blocked</span>' : ''}<br><small class="muted">${esc(c.phone)}</small></td>
<td><small>${esc(c.address || '')}</small></td><td class="r">${c.orders}${c.old_orders ? `<br><small class="muted" title="Imported from the old system">+${c.old_orders} old</small>` : ''}</td><td class="r">${c.delivered}</td><td class="r ${c.returned ? 'error-text' : ''}">${c.returned}</td><td class="r">${tk(c.spent)}${c.old_amount ? `<br><small class="muted" title="Imported from the old system">+${tk(c.old_amount)} old</small>` : ''}</td><td><small>${ago(c.last_order_at)}</small></td></tr>`).join('')}
</tbody></table>` : '<p class="muted empty">No customers found.</p>'}</div>
${pages > 1 ? `<p class="pager">${page > 1 ? `<a href="/customers${qs({ q: search, filter, page: page - 1 })}">← Prev</a>` : ''} Page ${page} of ${pages} ${page < pages ? `<a href="/customers${qs({ q: search, filter, page: page + 1 })}">Next →</a>` : ''}</p>` : ''}`;
}

export function customerImportPage({ error = '', csv = '' }) {
  return `<div class="row"><h1>Import old customers</h1><a href="/customers">← Customers</a></div>
${error ? `<p class="error">${esc(error)}</p>` : ''}
<section class="card">
  <p>Upload a CSV file (from Excel: <i>Save as → CSV</i>) or paste the rows. Columns in this order: <b>Name, number, order count, total amount</b>. A header row is fine.</p>
  <pre class="csv-eg">Name,number,order count,total amount
Rahim Uddin,01712345678,5,6500
Nusrat Jahan,01812345679,2,1800</pre>
  <form method="post" action="/customers/import" data-csv-import>
    <label>CSV file <input type="file" accept=".csv,text/csv,.txt" data-csv-file></label>
    <label>…or paste rows <textarea name="csv" rows="10" required placeholder="Name,number,order count,total amount">${esc(csv)}</textarea></label>
    <p class="muted">Numbers can be 01XXXXXXXXX, +8801…, or in Bangla digits. Importing the same number again replaces its old history (not added twice). Existing customers keep their name.</p>
    <button class="btn">Import</button>
  </form>
</section>`;
}

export function customerPage({ c, stats, orders }) {
  return `<div class="row"><h1>${esc(c.name)} ${c.blocked ? '<span class="badge s-cancelled">Blocked</span>' : ''}</h1>
  <div class="actions"><a class="btn" href="/orders/new${qs({ phone: c.phone })}">+ New order</a></div></div>
<div class="tiles">
  <div class="tile"><span>Orders</span><strong>${stats.orders}</strong></div>
  <div class="tile"><span>Delivered</span><strong>${stats.delivered}</strong></div>
  <div class="tile"><span>Returned</span><strong class="${stats.returned ? 'error-text' : ''}">${stats.returned}</strong><small>${stats.returnRate}% return rate</small></div>
  <div class="tile"><span>Total spent</span><strong>${tk(stats.spent)}</strong></div>
  ${c.old_orders || c.old_amount ? `<div class="tile"><span>Old history (imported)</span><strong>${c.old_orders || 0} orders</strong><small>${tk(c.old_amount || 0)}</small></div>` : ''}
</div>
<div class="grid2 wide-left">
  <section class="card flush"><h2 class="pad">Orders</h2>${ordersTable(orders)}</section>
  <section class="card"><h2>Profile</h2>
    <p><a href="tel:${esc(c.phone)}">${esc(c.phone)}</a> · <a href="${waLink(c.phone)}" target="_blank" rel="noopener">WhatsApp</a></p>
    <p>${riskBadge(stats)}</p>
    <form method="post" action="/customers/${c.id}">
      <label>Name <input name="name" value="${esc(c.name)}" required></label>
      <label>Address <textarea name="address" rows="2">${esc(c.address)}</textarea></label>
      <label>Note <textarea name="note" rows="3" placeholder="e.g. prefers evening delivery">${esc(c.note)}</textarea></label>
      <label class="check"><input type="checkbox" name="blocked" value="1" ${c.blocked ? 'checked' : ''}> Block this customer (new orders need an override)</label>
      <button class="btn">Save</button>
    </form>
    <p class="muted">Customer since ${fmtDate(c.created_at, false)}</p>
  </section>
</div>`;
}

// ---------------------------------------------------------------- reports
export function reportsPage({ r, series, from, to, est = null, picker = '' }) {
  const metric = (t, v, sub = '') => `<div class="tile"><span>${t}</span><strong>${v}</strong>${sub ? `<small>${sub}</small>` : ''}</div>`;
  // profit as % of the delivered orders' revenue (estimated: + the orders on the way expected to be delivered)
  const rev = r.productRevenue - r.discounts + r.deliveryCollected;
  const gp = rev > 0 ? Math.round((r.grossProfit / rev) * 100) : null;
  const erev = rev + (est ? Math.round((est.openValue || 0) * (est.rate / 100)) : 0);
  const ep = est && erev > 0 ? Math.round(((r.grossProfit + est.est) / erev) * 100) : null;
  return `${reportTabs('overview', { from, to })}<div class="row"><h2>Overview</h2><span><button type="button" class="btn ghost" data-reports-app hidden>📱 Add to Home Screen</button> <a class="btn ghost" href="/orders/export.csv${qs({ from, to })}">Export orders CSV</a></span></div>
${picker}
<div class="tiles">
  ${metric('Orders placed', r.placed, `${tk(r.gross)} gross`)}
  ${metric('Average order', tk(r.aov))}
  ${metric('Delivered', r.delivered, tk(r.deliveredAmount))}
  ${metric('Returned', r.returned, `${r.cancelled} cancelled`)}
  ${metric('Delivery success', pct(r.successRate), 'delivered ÷ (delivered + returned)')}
  ${metric('With courier now', r.withCourier)}
  ${metric('COD received', tk(r.codReceived))}
  ${metric('Gross profit', tk(r.grossProfit), `${gp === null ? '' : `<b>${gp}%</b> of revenue · `}delivered orders, after product cost, discounts & courier fees`)}
  ${est ? metric('Estimated gross profit', tk(r.grossProfit + est.est), `${ep === null ? '' : `<b>${ep}%</b> of revenue · `}+ ${est.open} orders on the way at ${est.rate}% delivery success`) : ''}
</div>
<section class="card"><h2>Daily sales</h2>${barChart(series)}</section>
<div class="grid2">
<section class="card flush"><h2 class="pad">Top products</h2>${r.products.length ? `<table><thead><tr><th>Product</th><th class="r">Qty</th><th class="r">Revenue</th><th class="r">Margin</th></tr></thead><tbody>
${r.products.map((p) => `<tr><td>${esc(p.name)}</td><td class="r">${p.qty}</td><td class="r">${tk(p.revenue)}</td><td class="r">${tk(p.margin)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted pad">No sales in this period.</p>'}</section>
<section class="card flush"><h2 class="pad">By source</h2>${r.sources.length ? `<table><thead><tr><th>Source</th><th class="r">Orders</th><th class="r">Value</th><th class="r">Success</th></tr></thead><tbody>
${r.sources.map((s) => `<tr><td>${esc(s.source)}</td><td class="r">${s.n}</td><td class="r">${tk(s.amount)}</td><td class="r">${s.delivered + s.returned ? `${Math.round((s.delivered / (s.delivered + s.returned)) * 100)}%` : '—'}</td></tr>`).join('')}</tbody></table>` : '<p class="muted pad">No orders in this period.</p>'}
<h2 class="pad">By staff</h2>${r.staff.length ? `<table><thead><tr><th>Created by</th><th class="r">Orders</th><th class="r">Value</th></tr></thead><tbody>
${r.staff.map((s) => `<tr><td>${esc(s.who)}</td><td class="r">${s.n}</td><td class="r">${tk(s.amount)}</td></tr>`).join('')}</tbody></table>` : ''}</section>
</div>
<section class="card"><h2>Profit breakdown <small class="muted">delivered orders</small></h2>
<table class="narrow"><tr><td>Product sales</td><td class="r">${tk(r.productRevenue)}</td></tr>
<tr><td>− Product cost</td><td class="r">${tk(r.cogs)}</td></tr>
<tr><td>− Discounts</td><td class="r">${tk(r.discounts)}</td></tr>
<tr><td>+ Delivery charged to customers</td><td class="r">${tk(r.deliveryCollected)}</td></tr>
<tr><td>− Steadfast delivery fees</td><td class="r">${tk(r.courierCost)}</td></tr>
<tr class="due"><td><b>Gross profit</b>${gp === null ? '' : ` <small class="muted">${gp}% of revenue</small>`}</td><td class="r"><b>${tk(r.grossProfit)}</b></td></tr></table>
<p class="muted">Set cost prices on products for accurate profit. Steadfast fees come in through the webhook.</p></section>`;
}

// ---------------------------------------------------------------- settings
export function settingsPage({ s, apiKeys, newKey, error, baseUrl }) {
  return `<h1>Settings</h1>
${settingsTabs('general')}
${error ? `<p class="error">${esc(error)}</p>` : ''}
<div class="grid2">
<section class="card"><h2>Shop & invoices</h2>
<form method="post" action="/settings">
  <label>Shop name <input name="shop_name" value="${esc(s.shop.name)}" required></label>
  <div class="grid2"><label>Phone <input name="shop_phone" value="${esc(s.shop.phone)}"></label>
  <label>Email <input name="shop_email" type="email" value="${esc(s.shop.email)}"></label></div>
  <label>Address <input name="shop_address" value="${esc(s.shop.address)}"></label>
  <label>Logo URL <small class="muted">(optional, https://…png)</small><input name="shop_logo_url" type="url" value="${esc(s.shop.logoUrl)}"></label>
  <label>Invoice footer <input name="invoice_footer" value="${esc(s.shop.footer)}" placeholder="Thank you for shopping with us!"></label>
  <h2>Orders</h2>
  <div class="grid2"><label>Invoice prefix <input name="invoice_prefix" value="${esc(s.invoicePrefix)}" maxlength="6" pattern="[A-Za-z0-9-]+" required></label>
  <label>Low-stock warning at <input name="low_stock" type="number" min="0" value="${esc(s.lowStock)}"></label></div>
  <div class="grid2"><label>Delivery inside Dhaka (৳) <input name="delivery_inside" type="number" min="0" value="${esc(s.deliveryInside)}"></label>
  <label>Delivery sub-urban (৳) <input name="delivery_suburban" type="number" min="0" value="${esc(s.deliverySuburban)}"></label>
  <label>Delivery outside Dhaka (৳) <input name="delivery_outside" type="number" min="0" value="${esc(s.deliveryOutside)}"></label></div>
  <label>Order sources <small class="muted">(comma separated)</small><input name="order_sources" value="${esc(s.sources.join(', '))}"></label>
  <label>Status tags <small class="muted">(comma separated, shown in the orders list)</small><input name="status_tags" value="${esc(s.statusTags.join(', '))}"></label>
  <label class="check"><input type="checkbox" name="require_packing" value="1" ${s.requirePacking ? 'checked' : ''}> Orders must be scan-packed before they can be sent to Steadfast</label>
  <label>Public address <small class="muted">(used in SMS tracking links)</small><input name="public_url" value="${esc(s.publicUrl)}" placeholder="https://billing.etechs.net"></label>
  <button class="btn">Save settings</button>
</form></section>
<div>
<section class="card"><h2>Website API</h2>
  <p class="muted">Let the Garnish Hunt website or app send orders straight in. Each key is shown only once.</p>
  ${newKey ? `<div class="newkey"><b>New key — copy it now:</b><span class="copy"><input readonly id="newkey" value="${esc(newKey)}"><button type="button" class="btn ghost sm" data-copy="newkey">Copy</button></span></div>` : ''}
  ${apiKeys.length ? `<table><thead><tr><th>Name</th><th>Key</th><th>Last used</th><th></th></tr></thead><tbody>
  ${apiKeys.map((k) => `<tr><td>${esc(k.name)}</td><td><code>ghk_…${esc(k.key_hint)}</code></td><td><small>${k.last_used_at ? ago(k.last_used_at) : 'never'}</small></td>
  <td><form method="post" action="/settings/api-keys/${k.id}/delete" class="inline"><button class="link danger-text" data-confirm="Revoke this key? Anything using it stops working.">Revoke</button></form></td></tr>`).join('')}</tbody></table>` : ''}
  <form method="post" action="/settings/api-keys" class="inline-form"><label class="grow">Key name <input name="name" placeholder="Website" required></label><button class="btn ghost sm">Create key</button></form>
  <details><summary>How to use it</summary>
<pre>POST ${esc(baseUrl)}/api/v1/orders
X-API-Key: ghk_…
Content-Type: application/json

{"customer_name":"Rahim","customer_phone":"01712345678",
 "customer_address":"House 5, Road 2, Mirpur 10, Dhaka",
 "delivery_zone":"inside",
 "items":[{"sku":"GH-001","qty":2}],
 "paid":0, "note":"Call first", "source":"Website"}</pre>
<p>Also: <code>GET /api/v1/products</code>, <code>GET /api/v1/orders/{invoice}</code></p>
  </details>
</section>
<section class="card"><h2>Backup</h2>
  <p class="muted">Download a complete copy of the database (orders, customers, products, settings). Keep it somewhere safe.</p>
  <a class="btn ghost" href="/settings/backup">Download backup</a>
</section>
<section class="card"><h2>Customer tracking page</h2>
  <p class="muted">Share this link with customers. They enter their invoice number and phone to see where their parcel is.</p>
  <span class="copy"><input readonly id="tracklink" value="${esc(baseUrl)}/track"><button type="button" class="btn ghost sm" data-copy="tracklink">Copy</button></span>
</section>
</div></div>`;
}

// Detailed access: every area → sub-options → View / Edit. Pre-ticked from saved perms or the role's defaults.
const permsField = (role, perms) => {
  const on = parsePerms(perms) || rolePerms(role);
  const defaults = Object.fromEntries(ROLES.map((r) => [r, Object.fromEntries(rolePerms(r))]));
  const box = (key, lvl, levels) => (levels.includes(lvl)
    ? `<label class="pbox" title="${lvl === 'view' ? 'Can open and see' : 'Can add, change and delete'}"><input type="checkbox" name="perm" value="${key}:${lvl}" data-lvl="${lvl}" data-key="${key}" ${(lvl === 'view' ? on.has(key) : on.get(key) === 'edit') ? 'checked' : ''}><span></span></label>`
    : '<span class="pna" title="Not needed for this option">—</span>');
  return `<fieldset class="perms" data-perms data-defaults='${esc(JSON.stringify(defaults))}' ${role === 'admin' ? 'disabled' : ''}>
  <legend>Access</legend>
  <input type="hidden" name="perms_set" value="1">
  <div class="perm-tools"><span class="muted">Tick what this user can <b>view</b> and <b>edit</b>. Edit includes view.</span>
    <span class="perm-quick"><button type="button" class="link" data-perm-all="view">All view</button> · <button type="button" class="link" data-perm-all="edit">Everything</button> · <button type="button" class="link" data-perm-all="none">Nothing</button> · <button type="button" class="link" data-perm-all="role">Role default</button></span></div>
  <div class="perm-matrix">
  ${PERM_GROUPS.map((g) => `<details class="pgroup" open data-group="${g.key}"><summary><b>${esc(g.label)}</b><span class="pcount" data-count></span>
    <span class="pg-all"><button type="button" class="link" data-group-all="view">view all</button><button type="button" class="link" data-group-all="edit">edit all</button><button type="button" class="link" data-group-all="none">none</button></span></summary>
    <table class="ptable"><thead><tr><th>Option</th><th class="c">View</th><th class="c">Edit</th></tr></thead><tbody>
    ${g.items.map(([key, label, hint, levels]) => `<tr><td><b>${esc(label)}</b>${hint ? `<small class="muted">${esc(hint)}</small>` : ''}</td><td class="c">${box(key, 'view', levels)}</td><td class="c">${box(key, 'edit', levels)}</td></tr>`).join('')}
    </tbody></table></details>`).join('')}
  </div>
  <p class="muted admin-note">Admins can open and change everything, including settings and users.</p></fieldset>`;
};
// short summary for the users table
const permSummary = (u) => {
  const g = parsePerms(u.perms);
  if (u.role === 'admin' || !g) return '';
  const edits = [...g.values()].filter((l) => l === 'edit').length;
  return `<br><small class="muted">Custom: ${g.size} of ${PERM_ITEMS.length} options${edits ? ` · ${edits} with edit` : ''}${g.has('dashboard') ? '' : ' · no dashboard'}</small>`;
};

export function usersPage({ users, edit, error, me }) {
  const e = edit || {};
  return `<h1>Users</h1>
${settingsTabs('users')}
${error ? `<p class="error">${esc(error)}</p>` : ''}
<div class="grid2 wide-left">
<section class="card flush"><table><thead><tr><th>Name</th><th>Username</th><th>Mobile</th><th>Role</th><th>Last login</th><th></th></tr></thead><tbody>
${users.map((u) => `<tr class="${u.active ? '' : 'muted'}"><td>${esc(u.name)}${u.id === me.id ? ' <small>(you)</small>' : ''}${u.active ? '' : ' <small>(disabled)</small>'}</td><td>${esc(u.username)}</td><td>${u.phone ? esc(u.phone) : '<span class="muted">—</span>'}</td>
<td>${badge(u.role)}${permSummary(u)}</td><td><small>${u.last_login_at ? ago(u.last_login_at) : 'never'}</small></td><td><a href="/users${qs({ edit: u.id })}">Edit</a></td></tr>`).join('')}
</tbody></table></section>
<section class="card">${e.id ? `<h2>Edit ${esc(e.name)}</h2>
<form method="post" action="/users/${e.id}">
  <label>Name <input name="name" value="${esc(e.name)}" required></label>
  <label>Mobile number <small class="muted">(for task SMS)</small><input name="phone" value="${esc(e.phone || '')}" inputmode="numeric" placeholder="01XXXXXXXXX"></label>
  <label>Role <select name="role" data-role-select>${ROLES.map((r) => `<option value="${r}" ${r === e.role ? 'selected' : ''}>${r}</option>`).join('')}</select></label>
  ${permsField(e.role, e.perms)}
  <label class="check"><input type="checkbox" name="active" value="1" ${e.active ? 'checked' : ''}> Account enabled</label>
  <label>New password <small class="muted">(leave blank to keep)</small><input name="password" type="password" minlength="8" autocomplete="new-password"></label>
  <button class="btn">Save</button> <a href="/users">Cancel</a>
</form>` : `<h2>Add a user</h2>
<form method="post" action="/users">
  <label>Name <input name="name" required></label>
  <label>Username <input name="username" required autocomplete="off"></label>
  <label>Mobile number <small class="muted">(for task SMS)</small><input name="phone" inputmode="numeric" placeholder="01XXXXXXXXX"></label>
  <label>Password <input name="password" type="password" minlength="8" required autocomplete="new-password"></label>
  <label>Role <select name="role" data-role-select>${ROLES.map((r) => `<option value="${r}" ${r === 'staff' ? 'selected' : ''}>${r}</option>`).join('')}</select></label>
  ${permsField('staff', null)}
  <button class="btn">Add user</button>
</form>`}
<h3>Roles</h3><dl class="roles">${ROLES.map((r) => `<dt>${r}</dt><dd>${ROLE_INFO[r]}</dd>`).join('')}</dl>
</section></div>`;
}

export function accountPage({ user, error }) {
  return `<h1>My account</h1>
${error ? `<p class="error">${esc(error)}</p>` : ''}
<section class="card narrow-card"><p><b>${esc(user.name)}</b> · ${esc(user.username)} · ${badge(user.role)}</p>
<h2>Change password</h2>
<form method="post" action="/account/password">
  <label>Current password <input name="current" type="password" required autocomplete="current-password"></label>
  <label>New password <input name="password" type="password" minlength="8" required autocomplete="new-password"></label>
  <button class="btn">Change password</button>
</form>
<p class="muted">Changing your password signs you out on other devices.</p></section>`;
}

// ---------------------------------------------------------------- courier
const mask = (v) => (v ? `••••••••${esc(String(v).slice(-4))}` : '');

export function courierPage({ cfg, fromPage, configured, webhookUrl, readyToShip, inFlight, error, user, panelUrl = '', riskCard = '' }) {
  const admin = can(user, 'admin');
  const src = (onPage, val) => (onPage ? '<small class="muted">saved here</small>' : val ? '<small class="muted">from .env</small>' : '<small class="error-text">not set</small>');
  return `<div class="row"><h1>Courier</h1>
  <span class="badge ${configured ? 's-delivered' : 's-cancelled'}">${configured ? '● Steadfast API connected' : 'API not connected'}</span></div>
${admin ? settingsTabs('courier') : ''}
${error ? `<p class="error">${esc(error)}</p>` : ''}

<section class="card flush">
  <div class="row pad"><h2>Ready to ship <small class="muted">${readyToShip.length} confirmed, not sent</small></h2></div>
  ${readyToShip.length ? `<form method="post" action="/courier/send">
  <table><thead><tr><th class="w1"><input type="checkbox" data-check-all="order_id" checked aria-label="Select all"></th><th>Invoice</th><th>Customer</th><th>Address</th><th>Packed</th><th class="r">COD</th></tr></thead><tbody>
  ${readyToShip.map((o) => `<tr><td><input type="checkbox" name="order_id" value="${o.id}" checked></td><td><a href="/orders/${o.id}">${esc(o.invoice_no)}</a></td>
  <td>${esc(o.customer_name)}<br><small class="muted">${esc(o.customer_phone)}</small></td><td><small>${esc(o.customer_address)}</small></td><td>${o.packed_at ? '<span class="ok-text">📦 Yes</span>' : `<a href="/packing${qs({ invoice: o.invoice_no })}" class="warn-text">Pack →</a>`}</td><td class="r">${tk(o.total - o.paid)}</td></tr>`).join('')}
  </tbody></table>
  <div class="pad"><button class="btn" ${configured ? '' : 'disabled title="Connect Steadfast first"'}>Send selected to Steadfast</button></div>
  </form>` : '<p class="muted pad">Nothing waiting. Confirmed orders appear here.</p>'}
</section>

<section class="card flush">
  <div class="row pad"><h2>With courier <small class="muted">${inFlight.length} parcels · ${tk(inFlight.reduce((s, o) => s + o.total - o.paid, 0))} COD</small></h2>
  <form method="post" action="/courier/sync" class="inline"><button class="btn ghost sm" ${configured ? '' : 'disabled'}>↻ Sync statuses now</button></form></div>
  ${inFlight.length ? `<table><thead><tr><th>Invoice</th><th>Customer</th><th>Tracking</th><th>Status</th><th class="r">COD</th><th>Updated</th></tr></thead><tbody>
  ${inFlight.map((o) => `<tr><td><a href="/orders/${o.id}">${esc(o.invoice_no)}</a><br><small class="muted">${esc(o.consignment_id)}</small></td><td>${esc(o.customer_name)}</td>
  <td>${o.tracking_code ? `<a href="https://steadfast.com.bd/t/${encodeURIComponent(o.tracking_code)}" target="_blank" rel="noopener">${esc(o.tracking_code)}</a>` : '-'}<br><a href="${esc(panelLink(panelUrl, o))}" target="_blank" rel="noopener"><small>Panel Link</small></a></td>
  <td>${badge(o.status)}<br><small class="muted">${esc(label(o.courier_status || ''))}</small></td><td class="r">${tk(o.total - o.paid)}</td><td><small>${ago(o.updated_at)}</small></td></tr>`).join('')}
  </tbody></table>` : '<p class="muted pad">No parcels with the courier right now.</p>'}
</section>

${admin ? `<div class="grid2">
<section class="card">
  <h2>Steadfast API</h2>
  <p class="muted">From the Steadfast merchant panel → <b>API</b>. Leave a key blank to keep the saved one.</p>
  <form method="post" action="/courier/settings" autocomplete="off">
    <label>API Key ${src(fromPage.apiKey, cfg.apiKey)}
      <input name="api_key" placeholder="${cfg.apiKey ? mask(cfg.apiKey) : 'Paste API key'}" autocomplete="off"></label>
    <label>Secret Key ${src(fromPage.secretKey, cfg.secretKey)}
      <input name="secret_key" type="password" placeholder="${cfg.secretKey ? mask(cfg.secretKey) : 'Paste secret key'}" autocomplete="new-password"></label>
    <label>Auto-sync every (minutes, 0 = off)
      <input name="poll_minutes" type="number" min="0" max="1440" value="${esc(cfg.pollMinutes)}"></label>
    <label>Panel link <small class="muted">(opens a parcel in your Steadfast merchant panel; use {consignment_id}, {tracking_code} or {invoice})</small>
      <input name="panel_url" value="${esc(panelUrl)}"></label>
    <details><summary class="muted">Advanced</summary>
      <label>API base URL <input name="base_url" value="${esc(cfg.baseUrl)}"></label>
    </details>
    <button class="btn">Save</button>
  </form>
  <div class="actions mt">
    <form method="post" action="/courier/test" class="inline"><button class="btn ghost">Test connection</button></form>
    ${fromPage.apiKey || fromPage.secretKey ? '<form method="post" action="/courier/clear" class="inline"><button class="btn danger" data-confirm="Remove the saved Steadfast keys?">Remove saved keys</button></form>' : ''}
  </div>
</section>
<section class="card">
  <h2>Automatic status updates (webhook)</h2>
  <p class="muted">Paste these into Steadfast’s webhook settings so delivery updates arrive instantly.</p>
  <label>Callback URL
    <span class="copy"><input readonly value="${esc(webhookUrl)}" id="wh-url"><button type="button" class="btn ghost sm" data-copy="wh-url">Copy</button></span></label>
  <label>Auth token (Bearer) ${src(fromPage.webhookToken, cfg.webhookToken)}
    <span class="copy"><input type="password" readonly value="${esc(cfg.webhookToken)}" id="wh-token" placeholder="Generate a token →" autocomplete="off"><button type="button" class="btn ghost sm" data-reveal="wh-token" ${cfg.webhookToken ? '' : 'disabled'}>Show</button><button type="button" class="btn ghost sm" data-copy="wh-token" ${cfg.webhookToken ? '' : 'disabled'}>Copy</button></span></label>
  <form method="post" action="/courier/settings" class="inline">
    <input type="hidden" name="regenerate_token" value="1">
    <button class="btn ghost sm" ${cfg.webhookToken ? 'data-confirm="Generate a new token? You must paste the new one into Steadfast again."' : ''}>${cfg.webhookToken ? 'Generate new token' : 'Generate token'}</button>
  </form>
  ${webhookUrl.startsWith('https://') ? '' : '<p class="warn">Steadfast needs an <b>https://</b> address. Set up the domain and certificate first (see README).</p>'}
</section>
${riskCard}
</div>` : ''}`;
}

// ---------------------------------------------------------------- public tracking
const TRACK_STEPS = [['pending', 'Order placed'], ['confirmed', 'Confirmed'], ['shipped', 'Handed to courier'], ['in_transit', 'On the way'], ['delivered', 'Delivered']];
export function trackPage({ order, error, invoice, phone, shop }) {
  let result = '';
  if (order) {
    const idx = { pending: 0, confirmed: 1, shipped: 2, in_transit: 3, on_hold: 3, delivered: 4, partial_delivered: 4 }[order.status];
    const ended = ['cancelled', 'returned'].includes(order.status);
    const timeline = order.events.filter((e) => e.kind === 'created' || e.kind === 'status' || (e.kind === 'courier' && /—/.test(e.message) && !/^Sent to/.test(e.message)));
    result = `<section class="card"><div class="row"><h2>${esc(order.invoice_no)}</h2>${badge(order.status)}</div>
    ${ended ? `<p class="warn">This order was ${esc(order.status)}. ${shop.phone ? `Please call us at ${esc(shop.phone)} if you have questions.` : 'Please contact us if you have questions.'}</p>`
      : `<ol class="steps">${TRACK_STEPS.map(([, t], i) => `<li class="${i <= idx ? 'done' : ''}">${t}</li>`).join('')}</ol>`}
    ${order.status === 'on_hold' ? '<p class="warn">The courier has put this parcel on hold. They or we will contact you shortly.</p>' : ''}
    <p>Amount to pay on delivery: <b>${tk(order.cod)}</b></p>
    ${order.tracking_code ? `<p>Courier: Steadfast · Tracking <b>${esc(order.tracking_code)}</b> · <a href="https://steadfast.com.bd/t/${encodeURIComponent(order.tracking_code)}" target="_blank" rel="noopener">Live tracking ↗</a></p>` : ''}
    ${timeline.length ? `<ul class="events">${timeline.map((e) => `<li><time>${fmtDate(e.created_at)}</time> ${esc(e.kind === 'created' ? 'Order placed' : e.kind === 'status' ? `Status: ${label(e.message.split('→').pop().split('(')[0].trim())}` : e.message.split('—').pop().trim())}</li>`).join('')}</ul>` : ''}
    </section>`;
  }
  return `<div class="track">
  <div class="track-head">${shop.logoUrl ? `<img src="${esc(shop.logoUrl)}" alt="">` : ''}<h1>${esc(shop.name)}</h1><p class="muted">Track your order</p></div>
  <form method="get" action="/track" class="card">
    ${error ? `<p class="error">${esc(error)}</p>` : ''}
    <label>Invoice number <input name="invoice" value="${esc(invoice)}" placeholder="${esc(shop.invoicePrefix || 'GH')}00001" required ${invoice ? '' : 'autofocus'}></label>
    <label>Your phone number <input name="phone" value="${esc(phone)}" placeholder="01XXXXXXXXX" inputmode="tel" required ${invoice && !phone ? 'autofocus' : ''}></label>
    <button class="btn block">Track</button>
  </form>
  ${result}
  ${shop.phone ? `<p class="muted center">Need help? Call <a href="tel:${esc(shop.phone)}">${esc(shop.phone)}</a></p>` : ''}
</div>`;
}

// ---------------------------------------------------------------- welcome (users without dashboard access)
export function welcomePage({ user, work, shortcuts, shop, tzHours }) {
  const now = new Date(Date.now() + tzHours * 3600e3);
  const h = now.getUTCHours();
  const greet = h < 5 ? 'Working late' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  const first = esc(String(user.name || '').split(' ')[0]);
  const hrs = (m) => (m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`);
  return `<section class="welcome" data-tz="${tzHours}">
  <div class="wl-art" aria-hidden="true">
    <svg viewBox="0 0 400 400" class="wl-svg">
      <defs>
        <radialGradient id="wlg" cx="50%" cy="45%" r="55%"><stop offset="0" stop-color="#9fdcb5"/><stop offset=".6" stop-color="#4aa872"/><stop offset="1" stop-color="#2f7d4f"/></radialGradient>
        <linearGradient id="wlr" x1="0" x2="1"><stop offset="0" stop-color="#4aa872" stop-opacity="0"/><stop offset="1" stop-color="#4aa872"/></linearGradient>
      </defs>
      <circle class="wl-halo" cx="200" cy="200" r="150"/>
      <g class="wl-orbit o1"><circle cx="200" cy="200" r="120" class="wl-ring"/><circle cx="320" cy="200" r="7" class="wl-dot"/></g>
      <g class="wl-orbit o2"><circle cx="200" cy="200" r="92" class="wl-ring dash"/><circle cx="200" cy="108" r="5" class="wl-dot b"/></g>
      <g class="wl-orbit o3"><circle cx="200" cy="200" r="150" class="wl-ring faint"/><rect x="343" y="193" width="14" height="14" rx="4" class="wl-dot c"/></g>
      <path class="wl-sweep" d="M200 200 L200 80 A120 120 0 0 1 304 140 Z" fill="url(#wlr)"/>
      <circle class="wl-core" cx="200" cy="200" r="62" fill="url(#wlg)"/>
      <g class="wl-box"><path d="M178 196 l22-11 22 11-22 11z" fill="#fff" opacity=".95"/><path d="M178 196 v24 l22 11 v-24z" fill="#e8f5ec"/><path d="M222 196 v24 l-22 11 v-24z" fill="#cfe9d8"/></g>
      ${[0, 1, 2, 3, 4, 5].map((i) => `<circle class="wl-spark" style="--i:${i}" cx="${200 + Math.round(170 * Math.cos(i * 1.05))}" cy="${200 + Math.round(170 * Math.sin(i * 1.05))}" r="3"/>`).join('')}
    </svg>
  </div>
  <div class="wl-text">
    <p class="wl-hello">${greet}, <b>${first}</b> 👋</p>
    <h1 class="wl-clock" data-clock>${String(h).padStart(2, '0')}:${String(now.getUTCMinutes()).padStart(2, '0')}</h1>
    <p class="muted wl-date" data-date>${now.toISOString().slice(0, 10)}</p>
    <div class="wl-stats">
      <div class="wl-stat"><span>Started work today</span><strong>${work.start ? esc(work.start) : '—'}</strong>${work.start ? '' : '<small>starts with your first click</small>'}</div>
      <div class="wl-stat"><span>Active time</span><strong>${hrs(work.active || 0)}</strong><small>${work.sessions || 0} session${work.sessions === 1 ? '' : 's'}</small></div>
      <div class="wl-stat"><span>Last active</span><strong>${work.last ? esc(work.last) : '—'}</strong></div>
    </div>
    ${shortcuts.length ? `<div class="wl-links">${shortcuts.map(([href, ic, t], i) => `<a href="${href}" style="--i:${i}"><span>${ic}</span>${esc(t)}</a>`).join('')}</div>` : '<p class="muted">You don’t have access to any pages yet. Ask an admin.</p>'}
  </div>
</section>`;
}

export const notFoundPage = () => '<div class="card empty-state"><h1>Not found</h1><p><a href="/">Back to the dashboard</a></p></div>';
export const forbiddenPage = () => '<div class="card empty-state"><h1>No access</h1><p>Your role doesn’t allow this page. Ask an admin.</p><p><a href="/">Back to the dashboard</a></p></div>';

// ---------------------------------------------------------------- packing station
export function packingPage({ requirePacking }) {
  return `<div class="row"><h1>📦 Packing</h1><small class="muted">Works with any USB or Bluetooth barcode scanner. You can also type a code and press Enter.</small></div>
<nav class="tabs pack-mode" role="tablist"><button type="button" class="on" data-pack-mode="full" role="tab">Scan products</button><button type="button" data-pack-mode="quick" role="tab">⚡ Quick pack — invoice / parcel ID only</button><button type="button" data-pack-mode="keep" role="tab">🚫 Scan NOT packed → pack all others</button></nav>
<section class="card keep-pack" id="keep-pack" hidden>
  <label for="keep-scan"><b>Scan the parcels that are NOT packed</b> <small class="muted">invoice or parcel ID — then every other pending order goes to Packed</small></label>
  <input id="keep-scan" class="scan-input" autocomplete="off" placeholder="Scan a parcel that is NOT ready…" inputmode="none">
  <p class="scan-msg" id="keep-msg" hidden></p>
  <div class="keep-sum" id="keep-sum"></div>
  <ul class="keep-list" id="keep-list"></ul>
  <div class="keep-need" id="keep-need" hidden></div>
  <div class="actions"><button type="button" class="btn big" id="keep-go" disabled>📦 Send others to Packed</button><button type="button" class="btn ghost" id="keep-clear">Clear list</button></div>
</section>
<section class="card quick-pack" id="quick-pack" hidden>
  <label for="quick-scan"><b>Scan the invoice or parcel ID</b> <small class="muted">a pending order goes straight to Packed — products are not scanned</small></label>
  <input id="quick-scan" class="scan-input" autocomplete="off" placeholder="Scan invoice or parcel ID…" inputmode="none">
  <p class="scan-msg" id="quick-msg" hidden></p>
  <ul class="quick-done" id="quick-done"></ul>
</section>
<div id="packing" class="packing" data-require="${requirePacking ? '1' : '0'}">
  <section class="card scan-step" id="step-invoice">
    <label for="scan-invoice"><b>1. Scan the invoice</b> <small class="muted">barcode on the invoice or shipping label</small></label>
    <input id="scan-invoice" class="scan-input" autocomplete="off" autofocus placeholder="Scan invoice barcode…" inputmode="none">
    <p class="scan-msg" id="invoice-msg" hidden></p>
  </section>

  <div id="pack-area" hidden>
    <div class="grid2">
      <section class="card">
        <div class="row"><h2 id="pk-invoice"></h2><button type="button" class="btn ghost sm" id="pk-reset" title="Esc">✕ Next order</button></div>
        <p id="pk-customer"></p>
        <p class="note" id="pk-note" hidden></p>
        <p class="warn" id="pk-repack" hidden></p>
        <div class="task-alert" id="pk-tasks" hidden></div>
        <table class="pack-lines"><thead><tr><th>Product</th><th>SKU</th><th class="r">Need</th><th class="r">Scanned</th><th></th></tr></thead><tbody id="pk-lines"></tbody></table>
        <div class="progress"><div class="bar-fill" id="pk-progress"></div></div>
        <p class="muted center" id="pk-count"></p>
      </section>

      <section class="card box">
        <label for="scan-sku"><b>2. Scan each product into the box</b></label>
        <input id="scan-sku" class="scan-input" autocomplete="off" placeholder="Scan product SKU…" inputmode="none">
        <div class="pack-status" id="pk-status"></div>
        <ul class="scans" id="pk-scans"></ul>
        <div class="actions pack-actions">
          <button type="button" class="btn big" id="pk-confirm" disabled>✓ Confirm pack</button>
          <button type="button" class="btn ghost" id="pk-undo" title="Backspace on an empty scan box">↶ Undo last scan</button>
        </div>
      </section>
    </div>
  </div>

  <section class="card done-card" id="pk-done" hidden>
    <div class="done-icon">✓</div>
    <h2 id="pk-done-title">Packed</h2>
    <p class="muted" id="pk-done-sub"></p>
    <p class="muted">Ready for the next order: scan another invoice.</p>
  </section>
</div>
<details class="card help"><summary>How packing works</summary>
<ol>
  <li>Scan the invoice or label barcode. The order's products appear.</li>
  <li>Scan each product's SKU barcode as you put it in the box. Matching items turn <b class="ok-text">green</b>.</li>
  <li>A product that isn't in the order, or one too many, turns <b class="error-text">red</b>, and <b>Confirm pack</b> stays locked. Take the wrong item out, press ✕ on the red line (or Backspace), then scan the right product.</li>
  <li>When every item is scanned exactly, press <b>Confirm pack</b> (or Enter). The order is marked packed, with your name and the time.</li>
</ol>
<p class="muted">No SKU stickers yet? Print them from <a href="/products">Products → Print all SKU barcodes</a>.</p>
</details>`;
}

export function barcodeSheet(products, copies, shop) {
  const withSku = products.filter((p) => p.sku);
  const missing = products.filter((p) => !p.sku);
  const stickers = withSku.flatMap((p) => Array.from({ length: copies }, () => `<div class="sticker">
    <div class="st-name">${esc(p.name)}</div>${barcodeSvg(p.sku, { height: 42 })}<div class="st-foot"><span>${esc(p.sku)}</span><b>${tk(p.price)}</b></div></div>`)).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>SKU barcodes</title>
<link rel="stylesheet" href="/public/style.css?v=${ASSET_V}"></head><body class="print print-stickers">
<div class="noprint printbar"><b>${withSku.length * copies} sticker${withSku.length * copies === 1 ? '' : 's'}</b> · ${esc(shop.name)} <button class="btn" data-print>Print</button>
${missing.length ? `<span class="warn-text">Skipped (no SKU): ${missing.map((p) => esc(p.name)).join(', ')}</span>` : ''}</div>
<div class="stickers">${stickers || '<p class="center">No products with a SKU.</p>'}</div>
<script src="/public/app.js?v=${ASSET_V}" defer></script></body></html>`;
}

const splitTagStr = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);

export const settingsTabs = (on) => `<nav class="tabs">${[['general', '/settings', 'General'], ['sms', '/settings/sms', 'SMS'], ['alerts', '/settings/alerts', 'Owner alerts'], ['users', '/users', 'Users'], ['courier', '/courier', 'Courier'], ['assistant', '/settings/assistant', '🤖 Shop Assistant']]
  .map(([k, href, t]) => `<a href="${href}" class="${k === on ? 'on' : ''}">${t}</a>`).join('')}</nav>`;

// ---------------------------------------------------------------- SMS settings
export function smsSettingsPage({ s, presets, log, error, test, baseUrl }) {
  const m = s.sms;
  const fields = { customer_name: 'Customer name', invoice: 'Invoice no.', total: 'Total', cod: 'Cash to collect', paid: 'Advance paid', delivery_charge: 'Delivery charge', items: 'Products', shop_name: 'Shop name', shop_phone: 'Shop phone', tracking_link: 'Tracking link' };
  const sample = { customer_name: 'Rahim', invoice: `${s.invoicePrefix}00042`, total: 1250, cod: 1250, paid: 0, delivery_charge: s.deliveryInside, items: 'Garnish Box ×2', shop_name: s.shop.name, shop_phone: s.shop.phone, tracking_link: `${s.publicUrl || baseUrl}/track?invoice=${s.invoicePrefix}00042` };
  return `<h1>Settings</h1>
${settingsTabs('sms')}
${error ? `<p class="error">${esc(error)}</p>` : ''}
${test ? `<div class="${test.ok ? 'flash ok' : 'flash error'}"><b>${test.ok ? '✓ Test SMS sent' : '✕ Test SMS failed'}</b> to ${esc(test.phone)}${test.status ? ` · HTTP ${test.status}` : ''}<br><small>Provider answered: <code>${esc(test.response)}</code></small></div>` : ''}
<form method="post" action="/settings/sms" id="sms-form" data-presets='${esc(JSON.stringify(presets))}' data-sample='${esc(JSON.stringify(sample))}'>
<div class="grid2">
<section class="card">
  <h2>Order message</h2>
  <label class="switch"><input type="checkbox" name="sms_auto_create" value="1" ${m.autoOnCreate ? 'checked' : ''}><span class="knob"></span> <b>Send this SMS automatically when an order is created</b></label>
  <label>Message template
    <textarea name="sms_template" rows="5" maxlength="1000" required data-sms-count data-sms-preview>${esc(m.template)}</textarea></label>
  <div class="row"><small class="muted" data-sms-counter></small></div>
  <p class="muted">Click to insert:</p>
  <div class="chips">${Object.entries(fields).map(([k, t]) => `<button type="button" class="chip" data-insert="{${k}}" title="${esc(t)}">{${k}}</button>`).join('')}</div>
  <h3>Preview</h3>
  <div class="sms-preview" id="sms-preview"></div>
  <p class="muted">Bangla messages use 70 characters per SMS, English 160. Longer messages are sent as several SMS and cost more.</p>
</section>
<section class="card">
  <h2>SMS provider (API)</h2>
  <label>Provider
    <select name="sms_provider" id="sms-provider">${Object.entries(presets).map(([k, p]) => `<option value="${k}" ${k === m.provider ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}</select></label>
  <div class="grid2">
    <label>API key / token <input name="sms_api_key" type="password" autocomplete="new-password" placeholder="${m.apiKey ? `saved ••••${esc(m.apiKey.slice(-4))} (leave blank to keep)` : 'Paste your API key'}"></label>
    <label>Sender ID <small class="muted">(if your provider gave one)</small><input name="sms_sender_id" value="${esc(m.senderId)}"></label>
  </div>
  <label>API URL <small class="muted">placeholders: {api_key} {sender_id} {to} {message}</small>
    <input name="sms_url" id="sms-url" value="${esc(m.url)}" placeholder="https://provider.example/api/send?key={api_key}&amp;to={to}&amp;msg={message}"></label>
  <div class="grid2">
    <label>Method <select name="sms_method" id="sms-method"><option ${m.method === 'GET' ? 'selected' : ''}>GET</option><option ${m.method === 'POST' ? 'selected' : ''}>POST</option></select></label>
    <label>Phone format <select name="sms_phone_format" id="sms-phone"><option value="880" ${m.phoneFormat === '880' ? 'selected' : ''}>8801XXXXXXXXX</option><option value="01" ${m.phoneFormat === '01' ? 'selected' : ''}>01XXXXXXXXX</option></select></label>
  </div>
  <div class="post-only">
    <label>POST body <small class="muted">same placeholders</small><textarea name="sms_body" id="sms-body" rows="2">${esc(m.body)}</textarea></label>
    <label>Body type <select name="sms_content_type" id="sms-ctype"><option value="form" ${m.contentType === 'form' ? 'selected' : ''}>Form (key=value&amp;…)</option><option value="json" ${m.contentType === 'json' ? 'selected' : ''}>JSON</option></select></label>
  </div>
  <label>Success text <small class="muted">(the reply must contain this to count as sent; blank = any HTTP 200)</small><input name="sms_success" id="sms-success" value="${esc(m.success)}"></label>
  <p class="muted">Presets are a starting point. Check the exact API address and parameters in your SMS provider’s dashboard.</p>
</section>
</div>
<button class="btn">Save SMS settings</button>
</form>

<section class="card mt">
  <h2>Send a test SMS</h2>
  <p class="muted">Sends the template above (filled with sample order details) using the <b>saved</b> settings. Save first if you changed something.</p>
  <form method="post" action="/settings/sms/test" class="inline-form"><label class="grow">Mobile number <input name="phone" placeholder="01XXXXXXXXX" inputmode="tel" required value="${esc(test?.phone || s.shop.phone || '')}"></label><button class="btn ghost">Send test</button></form>
</section>

<section class="card flush">
  <h2 class="pad">SMS log <small class="muted">last 50</small></h2>
  ${log.length ? `<table><thead><tr><th>Time</th><th>To</th><th>Order</th><th>Type</th><th>Message</th><th>Result</th></tr></thead><tbody>
  ${log.map((l) => `<tr><td><small>${fmtDate(l.created_at)}</small></td><td>${esc(l.phone)}</td><td>${l.order_id ? `<a href="/orders/${l.order_id}">${esc(l.invoice_no || l.order_id)}</a>` : '—'}</td><td><small>${esc(label(l.kind))}</small></td>
  <td><small>${esc(l.message)}</small></td><td>${l.ok ? '<span class="ok-text">✓ sent</span>' : `<span class="error-text" title="${esc(l.response)}">✕ failed</span><br><small class="muted">${esc(String(l.response).slice(0, 80))}</small>`}</td></tr>`).join('')}
  </tbody></table>` : '<p class="muted pad">No SMS sent yet.</p>'}
</section>`;
}

// ---------------------------------------------------------------- receive return
export function returnPage(o) {
  const open = o.items.filter((i) => i.qty - (i.returned_qty || 0) > 0);
  return `<div class="row"><h1>↩ Receive return · ${esc(o.invoice_no)} ${badge(o.status)}</h1><a href="/orders/${o.id}">← Back to order</a></div>
<div class="grid2 wide-left">
<section class="card">
  <p>Count what physically came back from the courier. <b>Received units go straight back into stock.</b></p>
  <form method="post" action="/orders/${o.id}/return" id="return-form">
    <table><thead><tr><th>Product</th><th class="r">Ordered</th><th class="r">Already back</th><th class="r w-qty">Received now</th></tr></thead><tbody>
    ${open.map((i) => `<tr><td>${esc(i.name)}</td><td class="r">${i.qty}</td><td class="r">${i.returned_qty || 0}</td>
      <td class="r"><input type="number" name="qty_${i.id}" min="0" max="${i.qty - (i.returned_qty || 0)}" value="${o.courier_status === 'partial_delivered' ? 0 : i.qty - (i.returned_qty || 0)}" data-max="${i.qty - (i.returned_qty || 0)}"></td></tr>`).join('')}
    </tbody></table>
    <div class="actions mt">
      <button type="button" class="btn ghost" data-fill="all">All came back</button>
      <button type="button" class="btn ghost" data-fill="none">Clear</button>
      <button class="btn">✓ Receive into stock</button>
    </div>
    <p class="muted">Everything back → the order becomes <b>Returned</b>. Only some items back → it becomes <b>Partial</b> (the rest counts as delivered or lost).</p>
  </form>
</section>
<section class="card"><h2>Parcel</h2>
  <p><b>${esc(o.customer_name)}</b> · ${esc(o.customer_phone)}<br><small class="muted">${esc(o.customer_address)}</small></p>
  ${o.consignment_id ? `<p>Consignment <b>${esc(o.consignment_id)}</b><br>Steadfast: ${esc(label(o.courier_status || ''))}${o.courier_message ? `<br><small class="muted">${esc(o.courier_message)}</small>` : ''}</p>` : ''}
  ${o.cod_collected !== null && o.cod_collected !== undefined ? `<p>Courier collected <b>${tk(o.cod_collected)}</b> of ${tk(o.cod)}</p>` : ''}
</section>
</div>`;
}

export { ago, qs, badge, label, initials, STATUS_LABEL };

// ---------------------------------------------------------------- pick list & needed stock (printable)
const printShell = (title, bar, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title>
<link rel="stylesheet" href="/public/style.css?v=${ASSET_V}"></head><body class="print print-list">
<div class="noprint printbar">${bar} <button class="btn" data-print>Print</button></div>
<div class="sheet list-sheet">${body}</div><script src="/public/app.js?v=${ASSET_V}" defer></script></body></html>`;

export function pickListPage({ orders, lines }) {
  const now = new Date(Date.now() + TZ_HOURS * 3600e3);
  const h = now.getUTCHours();
  const date = `${now.getUTCDate()}/${now.getUTCMonth() + 1}/${now.getUTCFullYear()}, ${h % 12 || 12}:${String(now.getUTCMinutes()).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Picking List</title>
<link rel="stylesheet" href="/public/style.css?v=${ASSET_V}"></head><body class="picking" data-autoprint="${lines.length ? 1 : 0}">
<div class="noprint printbar"><b>Picking List</b> · ${orders.length} order${orders.length === 1 ? '' : 's'} <button class="btn" data-print>Print</button></div>
<div class="pk-sheet">
  <div class="pk-summary">Total Orders: ${orders.length}<br>Total Products: ${lines.length}<br>Date: ${esc(date)}</div>
  ${lines.length ? `<table class="pk-table"><thead><tr><th class="pk-img">Image</th><th>SKU</th><th class="pk-qty">Qty</th><th>Name</th><th class="pk-orders">Order Numbers</th><th class="pk-picked">Picked</th></tr></thead><tbody>
  ${lines.map((l) => `<tr><td class="pk-img">${l.image_url ? `<img src="${esc(l.image_url)}" alt="">` : ''}</td><td>${esc(l.sku || '')}</td><td class="pk-qty">${l.qty}</td><td>${esc(l.name)}</td>
    <td class="pk-orders"><small>${esc(l.orders.join(', '))}</small></td><td class="pk-picked"></td></tr>`).join('')}
  </tbody></table>` : '<p class="pk-empty">No orders selected. Go back, tick the orders and click Pick list.</p>'}
  <div class="pk-sign"><div><b>Picked By:</b><span></span></div><div><b>Date:</b><span></span></div></div>
  <div class="pk-sign full"><div><b>Signature:</b><span></span></div></div>
</div>
<script src="/public/app.js?v=${ASSET_V}" defer></script></body></html>`;
}

export function neededPage({ rows, shop }) {
  const short = rows.filter((r) => r.short > 0);
  const cost = short.reduce((t, r) => t + r.short * (r.cost || 0), 0);
  const body = `<div class="list-head"><div><h1>Products needed</h1><p class="muted">${esc(shop.name)} · to confirm all pending orders · ${fmtDate(new Date().toISOString().slice(0, 19).replace('T', ' '))}</p></div></div>
  <div class="mini-stats"><div><b>${short.length}</b><span>products short</span></div><div><b>${short.reduce((t, r) => t + r.short, 0)}</b><span>units to buy</span></div><div><b>${tk(cost)}</b><span>estimated cost</span></div></div>
  ${rows.length ? `<table class="pick"><thead><tr><th>Product</th><th>SKU</th><th class="r">Needed</th><th class="r">In stock</th><th class="r">Short</th><th class="r">Est. cost</th><th>Orders</th></tr></thead><tbody>
  ${rows.map((r) => `<tr class="${r.short ? 'row-short' : ''}"><td><b>${esc(r.name)}</b></td><td><code>${esc(r.sku || '—')}</code></td><td class="r">${r.needed}</td><td class="r">${r.stock}</td>
    <td class="r big-num ${r.short ? 'error-text' : 'ok-text'}">${r.short || '✓'}</td><td class="r">${r.short && r.cost ? tk(r.short * r.cost) : '—'}</td><td><small>${r.orders} order${r.orders > 1 ? 's' : ''}: ${esc(r.invoices)}</small></td></tr>`).join('')}
  </tbody></table>` : '<p class="muted">No pending orders.</p>'}`;
  return printShell('Products needed', `<b>Products needed to confirm pending orders</b> · ${short.length} short`, body);
}

export const inventoryTabs = (on) => `<div class="row"><h1>Inventory</h1><a class="btn" href="/inventory/add"${on === 'products' ? ' data-drawer-open' : ''}>+ Add product</a></div>
<nav class="tabs">${[['dash', '/inventory', 'Dashboard'], ['products', '/products', 'Products'], ['add', '/inventory/add', 'Add products'], ['ledger', '/inventory/ledger', 'Stock ledger'], ['lots', '/inventory/lots', 'Lots & expiry'], ['low', '/inventory/low-stock', 'Low stock'], ['agent', '/inventory/agent', 'Agent prices'], ['checker', '/inventory/checker', '🤖 Checker'], ['auditor', '/inventory/auditor', '🛡 Auditor']]
  .map(([k, href, t]) => `<a href="${href}" class="${k === on ? 'on' : ''}">${t}</a>`).join('')}</nav>`;

export const reportTabs = (on, keep = null) => `<div class="row"><h1>Reports</h1></div>
<nav class="tabs">${[['overview', '/reports', 'Overview'], ['pl', '/reports/pl', 'Profit & loss'], ['calc', '/reports/calc', '🧮 Calculation'], ['orders', '/reports/orders', 'Orders'], ['courier', '/reports/courier', 'Courier'], ['products', '/reports/products', 'Products'], ['customers', '/reports/customers', 'Customers'], ['customer', '/reports/customer', '👤 Customer profit'], ['gifts', '/reports/gifts', '🎁 Gifts'], ['business', '/reports/business', 'Business'], ['areas', '/reports/areas', 'Areas']]
  .map(([k, href, t]) => `<a href="${href}${keep && k !== 'business' && k !== 'customer' ? qs(keep) : ''}" class="${k === on ? 'on' : ''}">${t}</a>`).join('')}</nav>`;
