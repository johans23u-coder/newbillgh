// Reports: profit & loss, orders, courier, products sold, customers, business (12 months), areas.
import { esc, tk, qs, STATUS_LABEL, reportTabs } from './views.js';
import * as C from './charts.js';
import { detectDistrict, divisionOf, DIVISIONS } from './geo.js';
import { normalizePhone } from './db.js';

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
const pct = (a, b) => (b ? Math.round((a / b) * 100) : null);
// % change is only meaningful when both values are on the same side of zero
const growth = (now, before) => (!before || (now < 0) !== (before < 0) ? null : Math.round(((now - before) / Math.abs(before)) * 100));
const SOLD = "('confirmed','shipped','in_transit','on_hold','pending_return','delivered','partial_delivered')";
const DONE = "('delivered','partial_delivered')";
const OLD_PROFIT = 0.2; // imported old-system purchases: 20% of the amount counted as profit
export const NOT_EARLY_CANCEL = "NOT (o.status = 'cancelled' AND COALESCE(o.courier_status,'') IN ('','in_review','pending'))";

export function install(ctx) {
  const { on, db, page, send, tz } = ctx;
  const q = (sql) => db.prepare(sql);
  const offH = Number(tz.match(/-?\d+/)[0]);
  const today = () => new Date(Date.now() + offH * 3600e3).toISOString().slice(0, 10);
  const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
  const days = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400e3) + 1;

  // One date filter for every report: Today · Yesterday · This week · Last 7 days · This month · Last month · 30 / 90 days · 1 year · custom.
  const weekStart = () => { try { return ctx.notify?.cfg?.().weekStart ?? 6; } catch { return 6; } }; // same week as the owner reports (Saturday)
  const PRESETS = [['today', 'Today'], ['yesterday', 'Yesterday'], ['week', 'This week'], ['7d', 'Last 7 days'], ['month', 'This month'], ['lastmonth', 'Last month'], ['30d', '30 days'], ['90d', '90 days'], ['1y', '1 year']];
  function presetRange(preset) {
    const t = today();
    const dow = new Date(`${t}T00:00:00Z`).getUTCDay();
    switch (preset) {
      case 'today': case '0': return [t, t];
      case 'yesterday': return [addDays(t, -1), addDays(t, -1)];
      case 'week': return [addDays(t, -((dow - weekStart() + 7) % 7)), t];
      case '7d': case '6': return [addDays(t, -6), t];
      case 'month': return [`${t.slice(0, 8)}01`, t];
      case 'lastmonth': { const d = new Date(`${t.slice(0, 8)}01T00:00:00Z`); d.setUTCDate(0); const e = d.toISOString().slice(0, 10); return [`${e.slice(0, 8)}01`, e]; }
      case '30d': case '29': return [addDays(t, -29), t];
      case '90d': case '89': return [addDays(t, -89), t];
      case '1y': case '364': return [addDays(t, -364), t];
      default: return /^\d+$/.test(String(preset)) ? [addDays(t, -Number(preset)), t] : null;
    }
  }
  function range(req, defDays = 30) {
    const sp = req.url_.searchParams;
    let from = sp.get('from'); let to = sp.get('to');
    const pr = sp.get('preset') ? presetRange(sp.get('preset')) : null;
    if (pr) [from, to] = pr;
    if (!isDate(to)) to = today();
    if (!isDate(from)) from = addDays(to, -(defDays - 1));
    if (from > to) [from, to] = [to, from];
    const len = days(from, to);
    const asked = PRESETS.find(([k]) => k === sp.get('preset'))?.[0];
    const active = asked || PRESETS.find(([k]) => { const x = presetRange(k); return x[0] === from && x[1] === to; })?.[0] || 'custom';
    return { from, to, prevFrom: addDays(from, -len), prevTo: addDays(from, -1), len, active };
  }
  // Orders cancelled before they reached the courier (never shipped, or Steadfast still "in review"/"pending") are left out
  // of every report: they never happened as far as sales, counts and success rates go.
  const W = (col = 'o.created_at') => `date(${col}, '${tz}') BETWEEN ? AND ? AND ${NOT_EARLY_CANCEL}`;

  const picker = (path, r, extra = '') => `<form class="filters range" method="get" action="${path}">${extra}
    ${PRESETS.map(([v, t]) => `<button class="btn ghost sm ${r.active === v ? 'on' : ''}" name="preset" value="${v}">${t}</button>`).join('')}
    <input type="date" name="from" value="${r.from}" aria-label="From"><span class="muted">to</span><input type="date" name="to" value="${r.to}" aria-label="To"><button class="btn sm">Apply</button>
    <small class="muted range-now">${r.from === r.to ? r.from : `${r.from} → ${r.to}`} · ${r.len} day${r.len === 1 ? '' : 's'}</small></form>`;
  const tabs = (on, r) => reportTabs(on, r ? { from: r.from, to: r.to } : null);

  // ------------------------------------------------------------ estimated profit
  // Orders not finished yet (pending, packed, confirmed, with the courier) are counted at the expected delivery
  // success rate: 97% up to and including December 2026, after that the shop's real rate from the 3 months before.
  const EST = { fixedUntil: '2026-12', fixedRate: 97, minFinished: 20 };
  function successRate(month) {
    if (month <= EST.fixedUntil) return { rate: EST.fixedRate, why: `${EST.fixedRate}% (fixed until ${EST.fixedUntil})` };
    const start = new Date(`${month}-01T00:00:00Z`); start.setUTCMonth(start.getUTCMonth() - 3);
    const end = new Date(`${month}-01T00:00:00Z`); end.setUTCDate(0);
    const a = start.toISOString().slice(0, 10); const b = end.toISOString().slice(0, 10);
    const r = q(`SELECT COALESCE(SUM(status IN ${DONE}),0) AS d, COALESCE(SUM(status IN ('returned','pending_return')),0) AS r FROM orders o WHERE ${W()}`).get(a, b);
    if (r.d + r.r < EST.minFinished) return { rate: EST.fixedRate, why: `${EST.fixedRate}% (not enough finished orders yet)` };
    const rate = Math.round((r.d / (r.d + r.r)) * 1000) / 10;
    return { rate, why: `${rate}% (real delivery success ${a.slice(0, 7)} → ${b.slice(0, 7)})` };
  }
  /** Every unfinished order with its expected profit (the notebook lines behind the estimate). */
  function estimateLines(from, to) {
    const sr = successRate(to.slice(0, 7));
    const avgFee = q("SELECT AVG(courier_charge) AS f FROM orders WHERE courier_charge IS NOT NULL AND created_at >= datetime('now','-90 days')").get().f;
    const open = q(`SELECT o.id, o.invoice_no, o.status, o.discount, o.delivery_charge, o.courier_charge,
        (SELECT COALESCE(SUM(i.price * i.qty),0) FROM order_items i WHERE i.order_id = o.id) AS sales,
        (SELECT COALESCE(SUM(i.cost * i.qty),0) FROM order_items i WHERE i.order_id = o.id) AS cogs
      FROM orders o WHERE status IN ('pending','confirmed','shipped','in_transit','on_hold') AND ${W()} ORDER BY o.id`).all(from, to);
    const sum = { sales: 0, discount: 0, delivery: 0, cogs: 0, margin: 0, weighted: 0, fee: 0, expected: 0 };
    const lines = open.map((o) => {
      const margin = o.sales - o.discount + o.delivery_charge - o.cogs; // what a delivered order earns before the courier fee
      const fee = o.courier_charge == null ? (avgFee ?? o.delivery_charge) : 0; // known fees are already in "Courier fees"
      const weighted = (sr.rate / 100) * margin;
      const l = { id: o.id, invoice_no: o.invoice_no, status: o.status, sales: o.sales, discount: o.discount, delivery: o.delivery_charge, cogs: o.cogs, margin, weighted, fee, expected: weighted - fee }; // a returned parcel earns nothing but still costs the fee
      for (const k of Object.keys(sum)) sum[k] += l[k];
      return l;
    });
    return { lines, sum, rate: sr.rate, why: sr.why, avgFee };
  }
  function estimate(from, to) {
    const nb = estimateLines(from, to);
    return { open: nb.lines.length, openValue: nb.sum.sales - nb.sum.discount + nb.sum.delivery, est: Math.round(nb.sum.expected), rate: nb.rate, rateWhy: nb.why };
  }

  // ------------------------------------------------------------ profit & loss
  function pl(from, to) {
    const s = q(`SELECT COALESCE(SUM(i.price * (i.qty - i.returned_qty)),0) AS sales, COALESCE(SUM(i.cost * (i.qty - i.returned_qty)),0) AS cogs
      FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.status IN ${DONE} AND ${W()}`).get(from, to);
    const o = q(`SELECT COUNT(*) AS n, COALESCE(SUM(discount),0) AS discounts, COALESCE(SUM(delivery_charge),0) AS delivery
      FROM orders o WHERE status IN ${DONE} AND ${W()}`).get(from, to);
    const fees = q(`SELECT COALESCE(SUM(courier_charge),0) AS f FROM orders o WHERE courier_charge IS NOT NULL AND ${W()}`).get(from, to).f;
    const expenses = ctx.purchases ? ctx.purchases.expenseTotals({ from, to }) : [];
    const exp = expenses.reduce((t, e) => t + e.value, 0);
    const revenue = s.sales - o.discounts + o.delivery;
    const gross = revenue - s.cogs - fees;
    const cash = q(`SELECT COALESCE(SUM(paid),0) AS adv, COALESCE(SUM(CASE WHEN status IN ${DONE} THEN COALESCE(cod_collected, total - paid) ELSE 0 END),0) AS cod,
      COALESCE(SUM(CASE WHEN cod_received = 1 THEN total - paid ELSE 0 END),0) AS received FROM orders o WHERE status IN ${SOLD} AND ${W()}`).get(from, to);
    // 🎁 gifts (৳0 lines) — their cost is already inside cost of goods sold; shown separately
    const g = q(`SELECT COALESCE(SUM(CASE WHEN COALESCE(i.gift_kind, 'purchase') != 'contest' THEN i.cost * (i.qty - i.returned_qty) ELSE 0 END),0) AS gp,
        COALESCE(SUM(CASE WHEN i.gift_kind = 'contest' THEN i.cost * (i.qty - i.returned_qty) ELSE 0 END),0) AS gc,
        COALESCE(SUM(CASE WHEN COALESCE(i.gift_kind, 'purchase') != 'contest' THEN i.qty - i.returned_qty ELSE 0 END),0) AS np,
        COALESCE(SUM(CASE WHEN i.gift_kind = 'contest' THEN i.qty - i.returned_qty ELSE 0 END),0) AS nc
      FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.price = 0 AND i.product_id IS NOT NULL AND o.status IN ${DONE} AND ${W()}`).get(from, to);
    const e = estimate(from, to);
    return { giftCost: g.gp, contestCost: g.gc, giftQty: g.np, contestQty: g.nc, orders: o.n, sales: s.sales, discounts: o.discounts, delivery: o.delivery, revenue, cogs: s.cogs, fees, gross, expenses, exp, net: gross - exp, margin: pct(gross - exp, revenue), cash,
      est: e.est, estOpen: e.open, estRate: e.rate, estWhy: e.rateWhy, estNet: gross - exp + e.est,
      // profit as % of revenue; estimated: of revenue + the unfinished orders expected to be delivered
      grossPct: pct(gross, revenue), netPct: pct(gross - exp, revenue), estPct: pct(gross - exp + e.est, revenue + Math.round(e.openValue * (e.rate / 100))) };
  }

  // ------------------------------------------------------------ 👤 customer profit (search a number)
  function customerProfit(phone) {
    const sr = successRate(today().slice(0, 7));
    const avgFee = q("SELECT AVG(courier_charge) AS f FROM orders WHERE courier_charge IS NOT NULL AND created_at >= datetime('now','-90 days')").get().f || 0;
    const rows = q(`SELECT o.id, o.invoice_no, o.status, o.discount, o.delivery_charge, o.courier_charge, date(o.created_at, ?) AS day,
        (SELECT COALESCE(SUM(i.price * (i.qty - i.returned_qty)),0) FROM order_items i WHERE i.order_id = o.id) AS sales,
        (SELECT COALESCE(SUM(i.cost * (i.qty - i.returned_qty)),0) FROM order_items i WHERE i.order_id = o.id) AS cogs,
        (SELECT COALESCE(SUM(i.price * i.qty),0) FROM order_items i WHERE i.order_id = o.id) AS sales_all,
        (SELECT COALESCE(SUM(i.cost * i.qty),0) FROM order_items i WHERE i.order_id = o.id) AS cogs_all,
        (SELECT COALESCE(SUM(i.cost * i.qty),0) FROM order_items i WHERE i.order_id = o.id AND i.price = 0 AND i.product_id IS NOT NULL) AS gift_cost
      FROM orders o WHERE o.customer_phone = ? ORDER BY o.id DESC`).all(tz, phone);
    const OPEN = ['pending', 'confirmed', 'shipped', 'in_transit', 'on_hold'];
    const t = { revenue: 0, cogs: 0, fees: 0, profit: 0, est: 0, gifts: 0, delivered: 0, returned: 0, cancelled: 0, open: 0 };
    const lines = rows.map((o) => {
      const fee = o.courier_charge || 0;
      let revenue = 0; let cogs = 0; let profit = 0; let kind = 'done';
      if (['delivered', 'partial_delivered'].includes(o.status)) { revenue = o.sales - o.discount + o.delivery_charge; cogs = o.cogs; profit = revenue - cogs - fee; t.delivered++; t.gifts += o.gift_cost; }
      else if (['returned', 'pending_return'].includes(o.status)) { profit = -fee; kind = 'lost'; t.returned++; } // parcel came back: only the courier fee is lost
      else if (o.status === 'cancelled') { kind = 'none'; t.cancelled++; }
      else if (OPEN.includes(o.status)) { // on the way: expected at the delivery success rate
        revenue = o.sales_all - o.discount + o.delivery_charge; cogs = o.cogs_all;
        profit = Math.round((sr.rate / 100) * (revenue - cogs) - (o.courier_charge == null ? avgFee : fee)); kind = 'est'; t.open++;
      }
      if (kind === 'est') t.est += profit; else { t.revenue += revenue; t.cogs += cogs; t.fees += fee; t.profit += profit; }
      return { ...o, revenue, cogs, fee, profit, kind, pct: revenue > 0 ? Math.round((profit / revenue) * 100) : null };
    });
    return { lines, t, rate: sr.rate };
  }
  on('GET', '/reports/customer', (req, res) => {
    const raw = String(req.url_.searchParams.get('phone') || '').trim();
    const phone = raw ? normalizePhone(raw) : '';
    const cust = phone ? q('SELECT * FROM customers WHERE phone = ?').get(phone) : null;
    const d = phone ? customerProfit(phone) : null;
    const st = (o) => `<span class="badge s-${esc(o.status)}">${esc(STATUS_LABEL?.[o.status] || o.status.replace(/_/g, ' '))}</span>`;
    const money = (v) => `<span class="${v < 0 ? 'error-text' : ''}">${v < 0 ? '−' : ''}${tk(Math.abs(v))}</span>`;
    const dash = '<span class="muted">—</span>';
    const tp = d && d.t.revenue > 0 ? Math.round((d.t.profit / d.t.revenue) * 100) : null;
    const oldProfit = Math.round((cust?.old_amount || 0) * OLD_PROFIT);
    const old = cust && (cust.old_orders || cust.old_amount) ? `<p class="muted">📜 Old imported history: <b>${cust.old_orders || 0} orders</b> · ${tk(cust.old_amount || 0)} · profit <b>${tk(oldProfit)}</b> (20% of old purchases)</p>` : '';
    const body = `${tabs('customer')}
<section class="card"><h2>👤 Customer profit <small class="muted">search a mobile number</small></h2>
<form method="get" action="/reports/customer" class="filters"><input type="search" name="phone" value="${esc(raw)}" placeholder="01XXXXXXXXX" inputmode="tel" class="grow" autofocus><button class="btn sm">Show</button></form>
${raw && !phone ? '<p class="error">Not a valid mobile number.</p>' : ''}${old}</section>
${d ? (d.lines.length || oldProfit ? `${C.kpis([
  { label: 'Total profit', value: d.t.profit + oldProfit, money: true, cls: d.t.profit + oldProfit < 0 ? 'bad' : 'good', sub: oldProfit ? `${tk(d.t.profit)} here${tp === null ? '' : ` (<b>${tp}%</b>)`} + ${tk(oldProfit)} old (20%)` : `${tp === null ? '' : `<b>${tp}%</b> of revenue · `}after product cost & courier fees` },
  { label: 'Estimated profit', value: d.t.profit + d.t.est + oldProfit, money: true, sub: `+ ${d.t.open} order${d.t.open === 1 ? '' : 's'} on the way at ${d.rate}%` },
  { label: 'Revenue', value: d.t.revenue, money: true, sub: `${d.t.delivered} delivered` },
  { label: 'Product cost', value: d.t.cogs, money: true, sub: d.t.gifts ? `incl. 🎁 gifts ${tk(d.t.gifts)}` : '' },
  { label: 'Courier fees', value: d.t.fees, money: true, sub: `${d.t.returned} returned · ${d.t.cancelled} cancelled` },
])}
<section class="card flush"><h2 class="pad">${esc(cust?.name || phone)} <small class="muted">${esc(phone)} · ${d.lines.length} order${d.lines.length === 1 ? '' : 's'}${cust?.id ? ` · <a href="/customers/${cust.id}">customer page</a>` : ''}</small></h2>
<table class="cust-profit"><thead><tr><th>Order</th><th>Date</th><th>Status</th><th class="r">Sale</th><th class="r">Product cost</th><th class="r">Courier fee</th><th class="r">Profit</th><th class="r">%</th></tr></thead><tbody>
${d.lines.map((o) => { const skip = o.kind === 'none' || o.kind === 'lost'; return `<tr class="${o.kind}"><td><a href="/orders/${o.id}">${esc(o.invoice_no)}</a>${o.gift_cost ? ' <small title="gift in this order">🎁</small>' : ''}</td><td>${esc(o.day)}</td><td>${st(o)}</td><td class="r">${skip ? dash : tk(o.revenue)}</td><td class="r">${skip ? dash : tk(o.cogs)}</td><td class="r">${o.fee ? tk(o.fee) : dash}</td>
<td class="r"><b>${o.kind === 'none' ? dash : money(o.profit)}</b>${o.kind === 'est' ? ' <small class="muted">est.</small>' : ''}</td><td class="r">${o.pct === null ? '' : `${o.pct}%`}</td></tr>`; }).join('')}
</tbody><tfoot><tr class="due"><td colspan="3"><b>Total</b> <small class="muted">delivered + returned</small></td><td class="r"><b>${tk(d.t.revenue)}</b></td><td class="r"><b>${tk(d.t.cogs)}</b></td><td class="r"><b>${tk(d.t.fees)}</b></td><td class="r"><b>${money(d.t.profit)}</b></td><td class="r">${tp === null ? '' : `${tp}%`}</td></tr>
${oldProfit ? `<tr><td colspan="3">📜 Old imported history <small class="muted">${cust.old_orders || 0} orders · 20% of ${tk(cust.old_amount || 0)}</small></td><td class="r">${tk(cust.old_amount || 0)}</td><td colspan="2"></td><td class="r"><b>${tk(oldProfit)}</b></td><td class="r">20%</td></tr>
<tr class="due"><td colspan="6"><b>Total profit with old history</b></td><td class="r"><b>${money(d.t.profit + oldProfit)}</b></td><td></td></tr>` : ''}</tfoot></table>
<p class="muted pad">Profit = sale − product cost − courier fee. A returned parcel counts its courier fee as a loss; cancelled orders count nothing; orders on the way are estimated at ${d.rate}% delivery success.</p></section>`
      : `<section class="card"><p class="muted">No orders for ${esc(phone)} here yet.</p></section>`) : ''}`;
    page(req, res, 'Customer profit', body, { active: 'reports' });
  }, { perm: 'reports.pl:view' });

  // ------------------------------------------------------------ 🎁 gifts report (spending)
  on('GET', '/reports/gifts', (req, res) => {
    const r = range(req);
    const rows = q(`SELECT o.id, o.invoice_no, o.customer_phone, o.customer_name, o.status, o.created_by, date(o.created_at, ?) AS day,
        i.name, i.qty - i.returned_qty AS qty, i.cost * (i.qty - i.returned_qty) AS cost, COALESCE(i.gift_kind, 'purchase') AS kind
      FROM orders o JOIN order_items i ON i.order_id = o.id AND i.price = 0 AND i.product_id IS NOT NULL
      WHERE o.status != 'cancelled' AND ${W()} ORDER BY o.id DESC`).all(tz, r.from, r.to);
    const t = { purchase: 0, contest: 0, pq: 0, cq: 0, orders: new Set() };
    const byProduct = new Map(); const byDay = new Map(); const byStaff = new Map();
    const orders = new Map();
    for (const x of rows) {
      t[x.kind === 'contest' ? 'contest' : 'purchase'] += x.cost; t[x.kind === 'contest' ? 'cq' : 'pq'] += x.qty; t.orders.add(x.id);
      const p = byProduct.get(x.name) || { qty: 0, cost: 0 }; p.qty += x.qty; p.cost += x.cost; byProduct.set(x.name, p);
      byDay.set(x.day, (byDay.get(x.day) || 0) + x.cost);
      byStaff.set(x.created_by || '—', (byStaff.get(x.created_by || '—') || 0) + x.cost);
      const o = orders.get(x.id) || { ...x, items: [], total: 0 }; o.items.push(`${esc(x.name)} ×${x.qty}${x.kind === 'contest' ? ' 🏆' : ''}`); o.total += x.cost; orders.set(x.id, o);
    }
    const total = t.purchase + t.contest;
    const sales = pl(r.from, r.to);
    const series = []; for (let d = r.from; d <= r.to; d = addDays(d, 1)) series.push({ label: d.slice(5), value: byDay.get(d) || 0 });
    const body = `${tabs('gifts', r)}${picker('/reports/gifts', r)}
${C.kpis([
  { label: 'Gift spending', value: total, money: true, cls: 'bad', sub: sales.revenue > 0 ? `<b>${pct(total, sales.revenue)}%</b> of revenue` : '' },
  { label: '🎁 Order count gifts', value: t.purchase, money: true, sub: `${t.pq} pcs` },
  { label: '🏆 Contest gifts', value: t.contest, money: true, sub: `${t.cq} pcs` },
  { label: 'Orders with gifts', value: t.orders.size, sub: t.orders.size ? `avg ${tk(Math.round(total / t.orders.size))} per order` : '' },
])}
${rows.length ? `${r.len > 1 ? `<section class="card"><h2>Gift spending per day</h2>${C.bars(series, { showLabels: series.length <= 31 })}</section>` : ''}
<div class="grid2 wide-left">
<section class="card flush"><h2 class="pad">Gift orders</h2><table><thead><tr><th>Order</th><th>Date</th><th>Customer</th><th>Gifts</th><th class="r">Cost</th></tr></thead><tbody>
${[...orders.values()].map((o) => `<tr><td><a href="/orders/${o.id}">${esc(o.invoice_no)}</a></td><td>${esc(o.day)}</td><td><a href="/reports/customer?phone=${encodeURIComponent(o.customer_phone)}">${esc(o.customer_name || o.customer_phone)}</a><br><small class="muted">${esc(o.customer_phone)} · ${esc(o.created_by || '')}</small></td><td><small>${o.items.join(', ')}</small></td><td class="r"><b>${tk(o.total)}</b></td></tr>`).join('')}
</tbody><tfoot><tr class="due"><td colspan="4"><b>Total</b></td><td class="r"><b>${tk(total)}</b></td></tr></tfoot></table></section>
<div><section class="card flush"><h2 class="pad">By product</h2><table><thead><tr><th>Product</th><th class="r">Pcs</th><th class="r">Cost</th></tr></thead><tbody>
${[...byProduct].sort((a, b) => b[1].cost - a[1].cost).map(([n, p]) => `<tr><td>${esc(n)}</td><td class="r">${p.qty}</td><td class="r">${tk(p.cost)}</td></tr>`).join('')}</tbody></table></section>
<section class="card flush"><h2 class="pad">By staff</h2><table><tbody>
${[...byStaff].sort((a, b) => b[1] - a[1]).map(([n, v]) => `<tr><td>${esc(n)}</td><td class="r">${tk(v)}</td></tr>`).join('')}</tbody></table></section></div>
</div>` : '<section class="card"><p class="muted empty">No gifts in this period.</p></section>'}`;
    page(req, res, 'Gift report', body, { active: 'reports' });
  }, { perm: 'reports.pl:view' });

  on('GET', '/reports/pl', (req, res) => {
    const r = range(req);
    const a = pl(r.from, r.to); const b = pl(r.prevFrom, r.prevTo);
    const row = (label, v, prev, { neg = false, strong = false, cls = '' } = {}) => `<tr class="${strong ? 'due' : ''} ${cls}"><td>${strong ? `<b>${label}</b>` : label}</td><td class="r">${strong ? `<b>${neg ? '−' : ''}${tk(v)}</b>` : `${neg ? '−' : ''}${tk(v)}`}</td>
      <td class="r muted">${neg ? '−' : ''}${tk(prev)}</td><td class="r">${growth(v, prev) === null ? '' : `<span class="trend ${(growth(v, prev) >= 0) !== neg ? 'up' : 'down'}">${growth(v, prev) >= 0 ? '▲' : '▼'} ${Math.abs(growth(v, prev))}%</span>`}</td></tr>`;
    const body = `${tabs('pl', r)}${picker('/reports/pl', r)}
${C.kpis([
  { label: 'Revenue', value: a.revenue, money: true, trend: growth(a.revenue, b.revenue) },
  { label: 'Gross profit', value: a.gross, money: true, trend: growth(a.gross, b.gross), sub: a.grossPct === null ? '' : `${a.grossPct}% of revenue` },
  { label: 'Expenses', value: a.exp, money: true, href: '/purchases/expenses' },
  { label: 'Net profit', value: a.net, money: true, trend: growth(a.net, b.net), cls: a.net < 0 ? 'bad' : 'good', sub: `${a.netPct === null ? '' : `<b>${a.netPct}%</b> · `}delivered orders` },
  { label: 'Estimated net profit', value: a.estNet, money: true, trend: growth(a.estNet, b.estNet), cls: a.estNet < 0 ? 'bad' : 'good', sub: `${a.estPct === null ? '' : `<b>${a.estPct}%</b> · `}+ ${a.estOpen} orders on the way at ${a.estRate}%` },
  { label: 'Net margin', html: a.margin === null ? '—' : `${a.margin}%` },
  { label: 'Gift cost', value: a.giftCost + a.contestCost, money: true, sub: `🎁 ${tk(a.giftCost)} · 🏆 contest ${tk(a.contestCost)}`, href: `/inventory/auditor?view=gifts&from=${r.from}&to=${r.to}` },
])}
<div class="grid2 wide-left">
<section class="card"><h2>Profit &amp; loss <small class="muted">${r.from} → ${r.to} · delivered orders, by order date · vs previous ${r.len} days</small></h2>
<table class="pl"><thead><tr><th></th><th class="r">This period</th><th class="r">Previous</th><th class="r">Change</th></tr></thead><tbody>
${row('Product sales', a.sales, b.sales)}${row('Discounts given', a.discounts, b.discounts, { neg: true })}${row('Delivery charged to customers', a.delivery, b.delivery)}
${row('Revenue', a.revenue, b.revenue, { strong: true })}
${row('Cost of goods sold', a.cogs, b.cogs, { neg: true })}${a.giftCost || b.giftCost ? row(`&nbsp;&nbsp;↳ of which 🎁 gifts (${a.giftQty} pcs)`, a.giftCost, b.giftCost, { neg: true, cls: 'sub' }) : ''}${a.contestCost || b.contestCost ? row(`&nbsp;&nbsp;↳ of which 🏆 contest gifts (${a.contestQty} pcs)`, a.contestCost, b.contestCost, { neg: true, cls: 'sub' }) : ''}${row('Courier fees (incl. returns)', a.fees, b.fees, { neg: true })}
${row(`Gross profit${a.grossPct === null ? '' : ` <small class="muted">${a.grossPct}%</small>`}`, a.gross, b.gross, { strong: true })}
${a.expenses.map((e) => row(`Expense: ${esc(e.label)}`, e.value, b.expenses.find((x) => x.label === e.label)?.value || 0, { neg: true })).join('')}
${row('Total expenses', a.exp, b.exp, { neg: true })}
${row(`Net profit${a.netPct === null ? '' : ` <small class="muted">${a.netPct}%</small>`}`, a.net, b.net, { strong: true, cls: a.net < 0 ? 'loss' : 'profit' })}
${row(`Expected from ${a.estOpen} unfinished order${a.estOpen === 1 ? '' : 's'} (at ${a.estRate}% delivery success)`, a.est, b.est)}
${row(`Estimated net profit${a.estPct === null ? '' : ` <small class="muted">${a.estPct}%</small>`}`, a.estNet, b.estNet, { strong: true, cls: a.estNet < 0 ? 'loss' : 'profit' })}
</tbody></table><p class="muted">Estimate: pending, packed, confirmed and with-courier orders are counted at ${esc(a.estWhy)}; a returned parcel earns nothing and still costs the courier fee.</p></section>
<div>
<section class="card"><h2>Where the money went</h2>${C.donut([{ label: 'Product cost', value: a.cogs }, { label: 'Courier fees', value: a.fees }, { label: 'Expenses', value: a.exp }, { label: 'Net profit', value: Math.max(0, a.net), color: '#2f7d4f' }], { center: tk(a.revenue), sub: 'revenue', money: true })}</section>
<section class="card"><h2>Cash</h2><table class="narrow"><tr><td>Advance payments</td><td class="r">${tk(a.cash.adv)}</td></tr><tr><td>COD collected by courier</td><td class="r">${tk(a.cash.cod)}</td></tr>
<tr><td>COD received from courier</td><td class="r">${tk(a.cash.received)}</td></tr><tr class="due"><td><b>Still with courier</b></td><td class="r"><b>${tk(Math.max(0, a.cash.cod - a.cash.received))}</b></td></tr></table></section>
</div></div>`;
    page(req, res, 'Profit & loss', body, { active: 'reports' });
  }, { perm: 'reports.pl:view' });

  // ------------------------------------------------------------ orders
  on('GET', '/reports/orders', (req, res) => {
    const r = range(req);
    const byStatus = q(`SELECT status, COUNT(*) AS n, COALESCE(SUM(total),0) AS amt FROM orders o WHERE ${W()} GROUP BY status`).all(r.from, r.to);
    const total = byStatus.reduce((t, x) => t + x.n, 0);
    const amt = byStatus.filter((x) => x.status !== 'cancelled').reduce((t, x) => t + x.amt, 0);
    const n = (st) => byStatus.find((x) => x.status === st)?.n || 0;
    const sources = q(`SELECT COALESCE(NULLIF(source,''),'Unknown') AS label, COUNT(*) AS value FROM orders o WHERE ${W()} GROUP BY 1 ORDER BY value DESC`).all(r.from, r.to);
    const daily = q(`SELECT date(created_at, '${tz}') AS d, COUNT(*) AS n, COALESCE(SUM(total),0) AS amt FROM orders o WHERE ${W()} GROUP BY d ORDER BY d`).all(r.from, r.to);
    const hours = q(`SELECT CAST(strftime('%H', created_at, '${tz}') AS INTEGER) AS h, COUNT(*) AS n FROM orders o WHERE ${W()} GROUP BY h`).all(r.from, r.to);
    const staff = q(`SELECT COALESCE(created_by,'API / website') AS label, COUNT(*) AS value FROM orders o WHERE ${W()} GROUP BY 1 ORDER BY value DESC`).all(r.from, r.to);
    const prev = q(`SELECT COUNT(*) AS n FROM orders o WHERE ${W()}`).get(r.prevFrom, r.prevTo).n;
    const map = new Map(daily.map((x) => [x.d, x]));
    const series = []; for (let d = r.from; d <= r.to && series.length < 400; d = addDays(d, 1)) series.push({ label: d.slice(5), value: map.get(d)?.n || 0, sub: tk(map.get(d)?.amt || 0) });
    const body = `${tabs('orders', r)}${picker('/reports/orders', r)}
${C.kpis([
  { label: 'Orders', value: total, trend: growth(total, prev) },
  { label: 'Order value', value: amt, money: true, sub: 'excluding cancelled' },
  { label: 'Average order', value: total - n('cancelled') ? Math.round(amt / (total - n('cancelled'))) : 0, money: true },
  { label: 'Confirm rate', html: total ? `${pct(total - n('pending') - n('cancelled'), total)}%` : '—', sub: 'confirmed or later' },
  { label: 'Cancelled', value: n('cancelled'), sub: total ? `${pct(n('cancelled'), total)}% of orders` : '' },
])}
<section class="card"><h2>Orders per day</h2>${C.bars(series, { money: false, showLabels: series.length <= 31 })}</section>
<div class="grid3">
  <section class="card"><h2>By status</h2>${C.donut(byStatus.map((x) => ({ label: STATUS_LABEL[x.status] || x.status, value: x.n })), { center: String(total), sub: 'orders' })}</section>
  <section class="card"><h2>By source</h2>${C.hbars(sources)}</section>
  <section class="card"><h2>By staff</h2>${C.hbars(staff)}</section>
</div>
<section class="card"><h2>Busiest hours</h2>${C.bars(Array.from({ length: 24 }, (_, h) => ({ label: String(h).padStart(2, '0'), value: hours.find((x) => x.h === h)?.n || 0 })), { money: false, height: 140 })}</section>`;
    page(req, res, 'Order report', body, { active: 'reports' });
  }, { perm: 'reports.orders:view' });

  // ------------------------------------------------------------ courier
  on('GET', '/reports/courier', (req, res) => {
    const r = range(req);
    const rows = q(`SELECT status, COUNT(*) AS n, COALESCE(SUM(total - paid),0) AS cod, COALESCE(SUM(cod_collected),0) AS collected,
        COALESCE(SUM(CASE WHEN cod_received = 1 THEN total - paid ELSE 0 END),0) AS received, COALESCE(SUM(courier_charge),0) AS fees
      FROM orders o WHERE consignment_id IS NOT NULL AND consignment_id != '' AND ${W()} GROUP BY status`).all(r.from, r.to);
    const sum = (k, f = () => true) => rows.filter(f).reduce((t, x) => t + x[k], 0);
    const st = (s) => rows.find((x) => x.status === s)?.n || 0;
    const sent = sum('n');
    const delivered = st('delivered') + st('partial_delivered');
    const back = st('returned') + st('pending_return');
    const times = q(`SELECT o.id, MIN(CASE WHEN e.message LIKE 'Sent to Steadfast%' THEN e.created_at END) AS sent_at, MIN(CASE WHEN e.kind = 'status' AND e.message LIKE '%→ delivered%' THEN e.created_at END) AS done_at
      FROM orders o JOIN order_events e ON e.order_id = o.id WHERE o.status = 'delivered' AND ${W()} GROUP BY o.id`).all(r.from, r.to)
      .filter((x) => x.sent_at && x.done_at).map((x) => (Date.parse(`${x.done_at.replace(' ', 'T')}Z`) - Date.parse(`${x.sent_at.replace(' ', 'T')}Z`)) / 86400e3);
    const avgDays = times.length ? (times.reduce((t, x) => t + x, 0) / times.length).toFixed(1) : null;
    const reasons = q(`SELECT courier_message AS label, COUNT(*) AS value FROM orders o WHERE status IN ('returned','pending_return') AND courier_message IS NOT NULL AND courier_message != '' AND ${W()} GROUP BY 1 ORDER BY value DESC LIMIT 8`).all(r.from, r.to);
    const area = new Map();
    for (const o of q(`SELECT customer_address, status FROM orders o WHERE consignment_id IS NOT NULL AND consignment_id != '' AND ${W()}`).all(r.from, r.to)) {
      const d = detectDistrict(o.customer_address) || 'Unknown'; const a = area.get(d) || { d: 0, b: 0, n: 0 };
      a.n++; if (['delivered', 'partial_delivered'].includes(o.status)) a.d++; if (['returned', 'pending_return'].includes(o.status)) a.b++; area.set(d, a);
    }
    const worst = [...area.entries()].filter(([, a]) => a.d + a.b >= 2).map(([k, a]) => ({ label: k, value: pct(a.b, a.d + a.b), sub: `${a.b} returned of ${a.d + a.b}`, color: '#d9644a' })).sort((a, b) => b.value - a.value).slice(0, 8);
    const body = `${tabs('courier', r)}${picker('/reports/courier', r)}
${C.kpis([
  { label: 'Parcels sent', value: sent },
  { label: 'Delivery success', html: delivered + back ? `${pct(delivered, delivered + back)}%` : '—', sub: `${delivered} delivered · ${back} returned`, cls: delivered + back && pct(delivered, delivered + back) < 80 ? 'hot' : 'good' },
  { label: 'COD collected', value: sum('collected'), money: true, sub: `of ${tk(sum('cod', (x) => ['delivered', 'partial_delivered'].includes(x.status)))} expected` },
  { label: 'COD still with courier', value: Math.max(0, sum('collected') - sum('received')), money: true, href: '/orders?cod=due' },
  { label: 'Courier fees', value: sum('fees'), money: true, sub: avgDays ? `avg ${avgDays} days to deliver` : '' },
])}
<div class="grid3">
  <section class="card"><h2>Parcel status</h2>${C.donut(rows.map((x) => ({ label: STATUS_LABEL[x.status] || x.status, value: x.n })), { center: String(sent), sub: 'parcels' })}</section>
  <section class="card"><h2>Return reasons</h2>${C.hbars(reasons, { color: '#e0a32e' })}</section>
  <section class="card"><h2>Highest return areas</h2>${C.hbars(worst.map((w) => ({ ...w, label: `${w.label} · ${w.value}%` })), { max: 100 })}</section>
</div>
<section class="card flush"><table><thead><tr><th>Status</th><th class="r">Parcels</th><th class="r">COD booked</th><th class="r">Collected</th><th class="r">Received from courier</th><th class="r">Fees</th></tr></thead><tbody>
${rows.map((x) => `<tr><td><a href="/orders?status=${x.status}">${esc(STATUS_LABEL[x.status] || x.status)}</a></td><td class="r">${x.n}</td><td class="r">${tk(x.cod)}</td><td class="r">${tk(x.collected)}</td><td class="r">${tk(x.received)}</td><td class="r">${tk(x.fees)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">No parcels in this period.</td></tr>'}
</tbody></table></section>`;
    page(req, res, 'Courier report', body, { active: 'reports' });
  }, { perm: 'reports.courier:view' });

  // ------------------------------------------------------------ products sold
  function soldProducts(from, to, basis) {
    const st = basis === 'delivered' ? DONE : SOLD;
    return q(`SELECT COALESCE(p.name, i.name) AS name, p.sku, p.id AS pid, SUM(i.qty) AS ordered, SUM(i.returned_qty) AS returned, SUM(i.qty - i.returned_qty) AS sold,
        SUM(i.price * (i.qty - i.returned_qty)) AS revenue, SUM(i.cost * (i.qty - i.returned_qty)) AS cost, COUNT(DISTINCT o.id) AS orders
      FROM order_items i JOIN orders o ON o.id = i.order_id LEFT JOIN products p ON p.id = i.product_id
      WHERE (o.status IN ${st} OR (o.status = 'returned' AND i.returned_qty > 0)) AND ${W()} GROUP BY COALESCE(i.product_id, i.name) ORDER BY revenue DESC`).all(from, to)
      .map((x) => ({ ...x, profit: x.revenue - x.cost, margin: pct(x.revenue - x.cost, x.revenue) }));
  }
  on('GET', '/reports/products', (req, res) => {
    const r = range(req);
    const basis = req.url_.searchParams.get('basis') === 'delivered' ? 'delivered' : 'all';
    const rows = soldProducts(r.from, r.to, basis);
    const t = rows.reduce((a, x) => ({ sold: a.sold + x.sold, returned: a.returned + x.returned, revenue: a.revenue + x.revenue, profit: a.profit + x.profit }), { sold: 0, returned: 0, revenue: 0, profit: 0 });
    const body = `${tabs('products', r)}${picker('/reports/products', r, `<select name="basis" aria-label="Count"><option value="all">Confirmed &amp; later</option><option value="delivered" ${basis === 'delivered' ? 'selected' : ''}>Delivered only</option></select>`)}
${C.kpis([{ label: 'Units sold', value: t.sold }, { label: 'Returned units', value: t.returned }, { label: 'Product revenue', value: t.revenue, money: true }, { label: 'Product profit', value: t.profit, money: true, sub: t.revenue ? `${pct(t.profit, t.revenue)}% margin` : '' }, { label: 'Products sold', value: rows.length }])}
<div class="grid2 wide-left">
<section class="card flush"><div class="row pad"><h2>Sold products <small class="muted">${r.from} → ${r.to}</small></h2><a class="btn ghost sm" href="/reports/products.csv${qs({ from: r.from, to: r.to, basis })}">Export CSV</a></div>
${rows.length ? `<table><thead><tr><th>#</th><th>Product</th><th class="r">Sold</th><th class="r">Returned</th><th class="r">Orders</th><th class="r">Revenue</th><th class="r">Profit</th><th class="r">Margin</th></tr></thead><tbody>
${rows.map((x, i) => `<tr><td class="muted">${i + 1}</td><td>${x.pid ? `<a href="/inventory/ledger?product=${x.pid}">${esc(x.name)}</a>` : esc(x.name)}${x.sku ? `<br><small class="muted">${esc(x.sku)}</small>` : ''}</td><td class="r"><b>${x.sold}</b></td><td class="r ${x.returned ? 'error-text' : 'muted'}">${x.returned || '—'}</td><td class="r">${x.orders}</td>
<td class="r">${tk(x.revenue)}</td><td class="r ${x.profit < 0 ? 'error-text' : ''}">${tk(x.profit)}</td><td class="r">${x.margin === null ? '—' : `${x.margin}%`}</td></tr>`).join('')}
</tbody><tfoot><tr><td></td><td><b>Total</b></td><td class="r"><b>${t.sold}</b></td><td class="r">${t.returned}</td><td></td><td class="r"><b>${tk(t.revenue)}</b></td><td class="r"><b>${tk(t.profit)}</b></td><td></td></tr></tfoot></table>` : '<p class="muted empty">Nothing sold in this period.</p>'}</section>
<div><section class="card"><h2>Top by revenue</h2>${C.hbars(rows.slice(0, 8).map((x) => ({ label: x.name, value: x.revenue })), { money: true })}</section>
<section class="card"><h2>Most returned</h2>${C.hbars(rows.filter((x) => x.returned).sort((a, b) => b.returned / b.ordered - a.returned / a.ordered).slice(0, 6).map((x) => ({ label: x.name, value: x.returned, sub: `${pct(x.returned, x.ordered)}% of ordered`, color: '#d9644a' })))}</section></div>
</div>`;
    page(req, res, 'Product report', body, { active: 'reports' });
  }, { perm: 'reports.products:view' });

  on('GET', '/reports/products.csv', (req, res) => {
    const r = range(req);
    const rows = soldProducts(r.from, r.to, req.url_.searchParams.get('basis') === 'delivered' ? 'delivered' : 'all');
    const cell = (v) => { let s = String(v ?? ''); if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const lines = ['product,sku,sold,returned,orders,revenue,cost,profit,margin_pct', ...rows.map((x) => [x.name, x.sku, x.sold, x.returned, x.orders, x.revenue, x.cost, x.profit, x.margin].map(cell).join(','))];
    send(res, 200, `﻿${lines.join('\r\n')}`, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="products-sold-${r.from}-${r.to}.csv"` });
  }, { perm: 'reports.products:view&export:view' });

  // ------------------------------------------------------------ customers
  on('GET', '/reports/customers', (req, res) => {
    const r = range(req);
    const custs = q(`SELECT o.customer_phone AS phone, MAX(o.customer_name) AS name, COUNT(*) AS orders,
        SUM(o.status IN ${DONE}) AS delivered, SUM(o.status = 'returned') AS returned, COALESCE(SUM(CASE WHEN o.status IN ${DONE} THEN o.total ELSE 0 END),0) AS spent,
        (SELECT MIN(created_at) FROM orders x WHERE x.customer_phone = o.customer_phone) AS first_at, MAX(o.customer_address) AS address,
        COALESCE(SUM(CASE WHEN o.status IN ${DONE} THEN (SELECT COALESCE(SUM((i.price - i.cost) * (i.qty - i.returned_qty)),0) FROM order_items i WHERE i.order_id = o.id) - o.discount + o.delivery_charge - COALESCE(o.courier_charge,0)
          WHEN o.status IN ('returned','pending_return') THEN -COALESCE(o.courier_charge,0) ELSE 0 END),0) AS profit
      FROM orders o WHERE o.status != 'cancelled' AND ${W()} GROUP BY o.customer_phone`).all(r.from, r.to);
    // imported history from the old system (customers.old_orders / old_amount) counts too
    const oldH = new Map(q('SELECT phone, old_orders, old_amount FROM customers WHERE COALESCE(old_orders,0) > 0 OR COALESCE(old_amount,0) > 0').all().map((c) => [c.phone, c]));
    for (const c of custs) { const h = oldH.get(c.phone); c.old_orders = h?.old_orders || 0; c.old_amount = h?.old_amount || 0; c.old_profit = Math.round(c.old_amount * OLD_PROFIT); }
    const profitHere = custs.reduce((t, c) => t + c.profit, 0); const profitOld = custs.reduce((t, c) => t + c.old_profit, 0);
    const isNew = (c) => { if (c.old_orders) return false; const d = new Date(Date.parse(`${c.first_at.replace(' ', 'T')}Z`) + offH * 3600e3).toISOString().slice(0, 10); return d >= r.from; };
    const withOld = custs.filter((c) => c.old_orders).length;
    const fresh = custs.filter(isNew).length;
    const repeat = custs.filter((c) => c.orders > 1).length;
    const top = [...custs].sort((a, b) => b.spent - a.spent).slice(0, 15);
    const oldTotals = q('SELECT COUNT(*) AS n, COALESCE(SUM(old_orders),0) AS o, COALESCE(SUM(old_amount),0) AS a FROM customers WHERE COALESCE(old_orders,0) > 0 OR COALESCE(old_amount,0) > 0').get();
    const risky = custs.filter((c) => c.returned >= 1).sort((a, b) => b.returned - a.returned).slice(0, 10);
    const ids = new Map(q('SELECT id, phone FROM customers').all().map((c) => [c.phone, c.id]));
    const link = (c) => (ids.get(c.phone) ? `<a href="/customers/${ids.get(c.phone)}">${esc(c.name)}</a>` : esc(c.name));
    const body = `${tabs('customers', r)}${picker('/reports/customers', r)}
${C.kpis([
  { label: 'Customers', value: custs.length },
  { label: 'New customers', value: fresh, sub: custs.length ? `${pct(fresh, custs.length)}% of buyers` : '' },
  { label: 'Returning', value: custs.length - fresh, sub: withOld ? `${withOld} with old imported history` : '' },
  { label: 'Repeat in period', value: repeat, sub: 'ordered 2+ times' },
  { label: 'Avg spend', value: custs.length ? Math.round(custs.reduce((t, c) => t + c.spent, 0) / custs.length) : 0, money: true },
  { label: 'Total profit', value: profitHere + profitOld, money: true, cls: 'good', sub: `${tk(profitHere)} here${profitOld ? ` + ${tk(profitOld)} old (20%)` : ''}` },
  ...(oldTotals.n ? [{ label: 'Imported history', value: oldTotals.o, sub: `${oldTotals.n} customers · ${tk(oldTotals.a)} (old system) · profit ${tk(Math.round(oldTotals.a * OLD_PROFIT))} (20%)` }] : []),
])}
<div class="grid2 wide-left">
<section class="card flush"><h2 class="pad">Top customers</h2>${top.length ? `<table><thead><tr><th>Customer</th><th class="r">Orders</th><th class="r">Delivered</th><th class="r">Returned</th><th class="r">Spent</th><th class="r">Profit</th></tr></thead><tbody>
${top.map((c) => `<tr><td>${link(c)}<br><small class="muted">${esc(c.phone)} · ${esc(detectDistrict(c.address) || '')}</small></td><td class="r">${c.orders}${c.old_orders ? `<br><small class="muted" title="Imported from the old system">+${c.old_orders} old</small>` : ''}</td><td class="r">${c.delivered}</td><td class="r ${c.returned ? 'error-text' : 'muted'}">${c.returned}</td><td class="r"><b>${tk(c.spent)}</b>${c.old_amount ? `<br><small class="muted" title="Imported from the old system">+${tk(c.old_amount)} old</small>` : ''}</td><td class="r"><a href="/reports/customer?phone=${encodeURIComponent(c.phone)}" title="Profit details"><b class="${c.profit + c.old_profit < 0 ? 'error-text' : ''}">${tk(c.profit + c.old_profit)}</b></a>${c.old_profit ? `<br><small class="muted">${tk(c.profit)} + ${tk(c.old_profit)} old</small>` : ''}</td></tr>`).join('')}
</tbody></table>` : '<p class="muted empty">No customers in this period.</p>'}</section>
<div><section class="card"><h2>New vs returning</h2>${C.donut([{ label: 'New', value: fresh, color: '#5b8def' }, { label: 'Returning', value: custs.length - fresh, color: '#2f7d4f' }], { center: String(custs.length), sub: 'customers' })}</section>
<section class="card"><h2>Returns by customer</h2>${C.hbars(risky.map((c) => ({ label: `${c.name} · ${c.phone}`, value: c.returned, color: '#d9644a', sub: `${c.orders} orders` })))}</section></div>
</div>`;
    page(req, res, 'Customer report', body, { active: 'reports' });
  }, { perm: 'reports.customers:view' });

  // ------------------------------------------------------------ business (12 months)
  on('GET', '/reports/business', (req, res) => {
    const end = today().slice(0, 7);
    const months = [];
    for (let k = 11; k >= 0; k--) {
      const d = new Date(`${end}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - k);
      const from = d.toISOString().slice(0, 10); const e = new Date(d); e.setUTCMonth(e.getUTCMonth() + 1); e.setUTCDate(0);
      const to = e.toISOString().slice(0, 10) > today() ? today() : e.toISOString().slice(0, 10);
      const p = pl(from, to);
      const o = q(`SELECT COUNT(*) AS n, SUM(status IN ${DONE}) AS d, SUM(status IN ('returned','pending_return')) AS b, COALESCE(SUM(CASE WHEN status != 'cancelled' THEN total ELSE 0 END),0) AS amt
        FROM orders o WHERE status != 'cancelled' AND ${W()}`).get(from, to);
      const pur = ctx.purchases ? ctx.purchases.purchaseTotal({ from, to }).t : 0;
      months.push({ label: d.toLocaleString('en', { month: 'short', year: '2-digit', timeZone: 'UTC' }), from, to, ...p, orders: o.n, booked: o.amt, success: pct(o.d || 0, (o.d || 0) + (o.b || 0)), purchases: pur, aov: o.n ? Math.round(o.amt / o.n) : 0 });
    }
    const cur = months[months.length - 1]; const prev = months[months.length - 2];
    const ytdStart = `${today().slice(0, 4)}-01-01`; const ytd = pl(ytdStart, today());
    const body = `${tabs('business')}
${C.kpis([
  { label: 'This month revenue', value: cur.revenue, money: true, trend: growth(cur.revenue, prev.revenue) },
  { label: 'This month net profit', value: cur.net, money: true, trend: growth(cur.net, prev.net), cls: cur.net < 0 ? 'bad' : '', sub: cur.netPct === null ? '' : `<b>${cur.netPct}%</b> of revenue` },
  { label: 'This month est. net profit', value: cur.estNet, money: true, cls: cur.estNet < 0 ? 'bad' : '', sub: `${cur.estPct === null ? '' : `<b>${cur.estPct}%</b> · `}at ${cur.estRate}% delivery success` },
  { label: 'This month orders', value: cur.orders, trend: growth(cur.orders, prev.orders) },
  { label: `Revenue ${today().slice(0, 4)} so far`, value: ytd.revenue, money: true },
  { label: `Net profit ${today().slice(0, 4)}`, value: ytd.net, money: true },
])}
<section class="card"><h2>Revenue &amp; profit · 12 months</h2>${C.line(months.map((m) => m.label), [{ name: 'Revenue', values: months.map((m) => m.revenue), color: '#5b8def' }, { name: 'Gross profit', values: months.map((m) => m.gross), color: '#2f7d4f' }, { name: 'Net profit', values: months.map((m) => m.net), color: '#e0a32e' }])}</section>
<section class="card flush"><table><thead><tr><th>Month</th><th class="r">Orders</th><th class="r">Booked</th><th class="r">Avg order</th><th class="r">Revenue</th><th class="r">Gross profit</th><th class="r">Expenses</th><th class="r">Net profit</th><th class="r" title="Net profit + unfinished orders at the expected delivery success">Est. net</th><th class="r">Purchases</th><th class="r">Success</th></tr></thead><tbody>
${[...months].reverse().map((m) => `<tr><td><a href="/reports/pl?from=${m.from}&to=${m.to}">${m.label}</a></td><td class="r">${m.orders}</td><td class="r">${tk(m.booked)}</td><td class="r">${tk(m.aov)}</td><td class="r">${tk(m.revenue)}</td><td class="r">${tk(m.gross)}</td><td class="r">${tk(m.exp)}</td>
<td class="r ${m.net < 0 ? 'error-text' : 'ok-text'}"><b>${tk(m.net)}</b>${m.netPct === null ? '' : ` <small class="muted">${m.netPct}%</small>`}</td><td class="r" title="${esc(m.estWhy)}">${tk(m.estNet)}${m.estPct === null ? '' : ` <small class="muted">${m.estPct}%</small>`}</td><td class="r">${tk(m.purchases)}</td><td class="r">${m.success === null ? '—' : `${m.success}%`}</td></tr>`).join('')}
</tbody></table></section>`;
    page(req, res, 'Business report', body, { active: 'reports' });
  }, { perm: 'reports.business:view' });

  // ------------------------------------------------------------ areas
  on('GET', '/reports/areas', (req, res) => {
    const r = range(req);
    const dist = new Map();
    for (const o of q(`SELECT customer_address, status, total FROM orders o WHERE status != 'cancelled' AND ${W()}`).all(r.from, r.to)) {
      const d = detectDistrict(o.customer_address) || 'Unknown';
      const a = dist.get(d) || { n: 0, d: 0, b: 0, amt: 0 };
      a.n++; a.amt += o.total;
      if (['delivered', 'partial_delivered'].includes(o.status)) a.d++;
      if (['returned', 'pending_return'].includes(o.status)) a.b++;
      dist.set(d, a);
    }
    const div = {};
    for (const name of DIVISIONS) div[name] = { value: 0, n: 0 };
    for (const [d, a] of dist) { const v = divisionOf(d); if (v) { div[v].value += a.n; div[v].amt = (div[v].amt || 0) + a.amt; } }
    for (const v of Object.values(div)) v.sub = v.amt ? tk(v.amt) : '';
    const rows = [...dist.entries()].map(([k, a]) => ({ k, ...a, rate: pct(a.d, a.d + a.b) })).sort((a, b) => b.n - a.n);
    const known = rows.filter((x) => x.k !== 'Unknown');
    const body = `${tabs('areas', r)}${picker('/reports/areas', r)}
<div class="grid2">
  <section class="card"><h2>Orders by division</h2>${C.divisionMap(div)}<p class="muted">Districts are recognised from the delivery address (English or Bangla, incl. common Dhaka areas).</p></section>
  <section class="card"><h2>Top districts</h2>${C.hbars(known.slice(0, 10).map((x) => ({ label: x.k, value: x.n, sub: `${tk(x.amt)} · ${x.rate === null ? 'no finished parcels' : `${x.rate}% delivered`}` })))}</section>
</div>
<section class="card flush"><table><thead><tr><th>District</th><th>Division</th><th class="r">Orders</th><th class="r">Value</th><th class="r">Delivered</th><th class="r">Returned</th><th class="r">Success</th></tr></thead><tbody>
${rows.map((x) => `<tr><td>${esc(x.k)}</td><td><small class="muted">${esc(divisionOf(x.k) || '—')}</small></td><td class="r">${x.n}</td><td class="r">${tk(x.amt)}</td><td class="r">${x.d}</td><td class="r ${x.b ? 'error-text' : 'muted'}">${x.b}</td>
<td class="r">${x.rate === null ? '—' : `<span class="rate ${x.rate >= 80 ? 'good' : x.rate >= 50 ? 'mid' : 'bad'}">${x.rate}%</span>`}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">No orders in this period.</td></tr>'}
</tbody></table></section>`;
    page(req, res, 'Area report', body, { active: 'reports' });
  }, { perm: 'reports.areas:view' });

  // ------------------------------------------------------------ calculation: the P&L worked out step by step
  on('GET', '/reports/calc', (req, res) => {
    const r = range(req);
    const a = pl(r.from, r.to);
    const e = estimate(r.from, r.to);
    const byStatus = q(`SELECT status, COUNT(*) AS n, COALESCE(SUM(total),0) AS amt FROM orders o WHERE ${W()} GROUP BY status ORDER BY n DESC`).all(r.from, r.to);
    const products = q(`SELECT i.name, SUM(i.qty - i.returned_qty) AS qty, SUM(i.price * (i.qty - i.returned_qty)) AS sales, SUM(i.cost * (i.qty - i.returned_qty)) AS cogs
      FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.status IN ${DONE} AND ${W()} GROUP BY i.name ORDER BY sales DESC`).all(r.from, r.to);
    const fees = q(`SELECT CASE WHEN status IN ${DONE} THEN 'delivered' WHEN status IN ('returned','pending_return') THEN 'returned' ELSE 'other' END AS k, COUNT(*) AS n, COALESCE(SUM(courier_charge),0) AS f
      FROM orders o WHERE courier_charge IS NOT NULL AND ${W()} GROUP BY k`).all(r.from, r.to);
    const fee = (k) => fees.find((x) => x.k === k) || { n: 0, f: 0 };
    const orders = q(`SELECT o.id, o.invoice_no, o.status, o.discount, o.delivery_charge, COALESCE(o.courier_charge,0) AS fee,
        (SELECT COALESCE(SUM(i.price * (i.qty - i.returned_qty)),0) FROM order_items i WHERE i.order_id = o.id) AS sales,
        (SELECT COALESCE(SUM(i.cost * (i.qty - i.returned_qty)),0) FROM order_items i WHERE i.order_id = o.id) AS cogs
      FROM orders o WHERE o.status IN ${DONE} AND ${W()} ORDER BY o.id DESC LIMIT 500`).all(r.from, r.to);
    const openBy = q(`SELECT status, COUNT(*) AS n FROM orders o WHERE status IN ('pending','confirmed','shipped','in_transit','on_hold') AND ${W()} GROUP BY status`).all(r.from, r.to);
    const nb = estimateLines(r.from, r.to);
    const L = (sign, label, v, note = '') => `<tr><td class="calc-sign">${sign}</td><td>${label}${note ? `<br><small class="muted">${note}</small>` : ''}</td><td class="r">${tk(v)}</td></tr>`;
    const T = (label, v, note = '') => `<tr class="calc-total"><td>=</td><td><b>${label}</b>${note ? `<br><small class="muted">${note}</small>` : ''}</td><td class="r"><b class="${v < 0 ? 'error-text' : ''}">${tk(v)}</b></td></tr>`;
    const lbl = (st) => STATUS_LABEL?.[st] || st.replace(/_/g, ' ');
    const body = `${tabs('calc', r)}${picker('/reports/calc', r)}
<div class="grid2 wide-left">
<section class="card calc"><h2>Profit &amp; loss — step by step <small class="muted">${r.from === r.to ? r.from : `${r.from} → ${r.to}`}</small></h2>
<p class="muted">Counted: <b>${a.orders}</b> delivered / partly delivered order${a.orders === 1 ? '' : 's'} created in this period. Returned units are not counted as sold.</p>
<table class="calc-tbl">
${L('', 'Product sales', a.sales, 'price × units the customers kept')}
${L('−', 'Discounts given', a.discounts)}
${L('+', 'Delivery charge paid by customers', a.delivery)}
${T('Revenue', a.revenue, `${tk(a.sales)} − ${tk(a.discounts)} + ${tk(a.delivery)}`)}
${L('−', 'Cost of goods sold', a.cogs, 'purchase cost of each unit sold (oldest batch first)')}
${L('−', 'Courier fees', a.fees, `${fee('delivered').n} delivered parcel${fee('delivered').n === 1 ? '' : 's'} ${tk(fee('delivered').f)} · ${fee('returned').n} returned ${tk(fee('returned').f)}${fee('other').n ? ` · ${fee('other').n} on the way ${tk(fee('other').f)}` : ''}`)}
${T('Gross profit', a.gross, `${tk(a.revenue)} − ${tk(a.cogs)} − ${tk(a.fees)}`)}
${a.expenses.map((x) => L('−', `Expense: ${esc(x.label)}`, x.value)).join('')}
${T('Net profit', a.net, `${tk(a.gross)} − expenses ${tk(a.exp)}${a.margin !== null ? ` · ${a.margin}% of revenue` : ''}`)}
${L('+', `Expected from ${e.open} unfinished order${e.open === 1 ? '' : 's'}`, e.est, `${openBy.map((x) => `${x.n} ${lbl(x.status).toLowerCase()}`).join(', ') || 'none'} · counted at ${esc(e.rateWhy)} · each: rate × (sales − discount + delivery − cost) − courier fee`)}
${T('Estimated net profit', a.estNet, `${tk(a.net)} + ${tk(e.est)}`)}
</table></section>
<div>
<section class="card"><h2>Orders in this period</h2><table class="narrow">${byStatus.map((x) => `<tr><td>${esc(lbl(x.status))}</td><td class="r">${x.n}</td><td class="r muted">${tk(x.amt)}</td></tr>`).join('') || '<tr><td class="muted">No orders</td></tr>'}</table>
<p class="muted">Only delivered / partly delivered orders are in the profit above; unfinished ones are in the estimate; cancelled and returned ones earn nothing (returns still cost the courier fee).</p></section>
<section class="card"><h2>Cash</h2><table class="narrow"><tr><td>Advance payments</td><td class="r">${tk(a.cash.adv)}</td></tr><tr><td>COD collected by courier</td><td class="r">${tk(a.cash.cod)}</td></tr>
<tr><td>COD received from courier</td><td class="r">${tk(a.cash.received)}</td></tr><tr class="due"><td><b>Still with courier</b></td><td class="r"><b>${tk(Math.max(0, a.cash.cod - a.cash.received))}</b></td></tr></table></section>
</div></div>
<section class="card notebook"><h2>📓 Estimated profit — notebook <small>${r.from === r.to ? r.from : `${r.from} → ${r.to}`}</small></h2>
<div class="nb-rule">Each unfinished order: <b>expected = ${nb.rate}% × (sales − discount + delivery − cost) − courier fee</b><br>${esc(nb.why)} · courier fee = the parcel’s own fee if Steadfast has sent it (then it’s already in “Courier fees”, so 0 here), otherwise the 90-day average ${nb.avgFee == null ? '(none yet → the delivery charge)' : tk(Math.round(nb.avgFee))}</div>
${nb.lines.length ? `<div class="table-wrap"><table class="nb-tbl"><thead><tr><th>#</th><th>Invoice</th><th>Status</th><th class="r">Sales</th><th class="r">− Disc.</th><th class="r">+ Deliv.</th><th class="r">− Cost</th><th class="r">= Margin</th><th class="r">× ${nb.rate}%</th><th class="r">− Fee</th><th class="r">= Expected</th></tr></thead><tbody>
${nb.lines.map((l, i) => `<tr><td>${i + 1}</td><td><a href="/orders/${l.id}">${esc(l.invoice_no)}</a></td><td>${esc(lbl(l.status))}</td><td class="r">${tk(l.sales)}</td><td class="r">${l.discount ? tk(l.discount) : '—'}</td><td class="r">${tk(l.delivery)}</td><td class="r">${tk(l.cogs)}</td><td class="r">${tk(l.margin)}</td><td class="r">${tk(Math.round(l.weighted))}</td><td class="r">${l.fee ? tk(Math.round(l.fee)) : '0'}</td><td class="r"><b class="${l.expected < 0 ? 'error-text' : ''}">${tk(Math.round(l.expected))}</b></td></tr>`).join('')}</tbody>
<tfoot><tr><td></td><td colspan="2"><b>Total ${nb.lines.length} order${nb.lines.length === 1 ? '' : 's'}</b></td><td class="r">${tk(nb.sum.sales)}</td><td class="r">${tk(nb.sum.discount)}</td><td class="r">${tk(nb.sum.delivery)}</td><td class="r">${tk(nb.sum.cogs)}</td><td class="r">${tk(nb.sum.margin)}</td><td class="r">${tk(Math.round(nb.sum.weighted))}</td><td class="r">${tk(Math.round(nb.sum.fee))}</td><td class="r"><b>${tk(e.est)}</b></td></tr></tfoot></table></div>
<p class="nb-sum">Net profit ${tk(a.net)} + expected ${tk(e.est)} = <b>Estimated net profit ${tk(a.estNet)}</b></p>` : '<p class="muted">No unfinished orders in this period — estimated net profit = net profit.</p>'}
</section>
<section class="card flush"><h2 class="pad">Products sold <small class="muted">delivered orders</small></h2>${products.length ? `<table><thead><tr><th>Product</th><th class="r">Units</th><th class="r">Sales</th><th class="r">Cost</th><th class="r">Profit</th></tr></thead><tbody>
${products.map((x) => `<tr><td>${esc(x.name)}</td><td class="r">${x.qty}</td><td class="r">${tk(x.sales)}</td><td class="r">${tk(x.cogs)}</td><td class="r ${x.sales - x.cogs < 0 ? 'error-text' : ''}">${tk(x.sales - x.cogs)}</td></tr>`).join('')}</tbody>
<tfoot><tr><td><b>Total</b></td><td class="r">${products.reduce((t, x) => t + x.qty, 0)}</td><td class="r"><b>${tk(a.sales)}</b></td><td class="r"><b>${tk(a.cogs)}</b></td><td class="r"><b>${tk(a.sales - a.cogs)}</b></td></tr></tfoot></table>` : '<p class="muted pad">Nothing delivered in this period.</p>'}</section>
<section class="card flush"><h2 class="pad">Every delivered order <small class="muted">profit = sales − discount + delivery − cost − courier fee${orders.length === 500 ? ' · first 500' : ''}</small></h2>${orders.length ? `<div class="table-wrap"><table><thead><tr><th>Invoice</th><th>Status</th><th class="r">Sales</th><th class="r">Discount</th><th class="r">Delivery</th><th class="r">Cost</th><th class="r">Courier</th><th class="r">Profit</th></tr></thead><tbody>
${orders.map((o) => { const pr = o.sales - o.discount + o.delivery_charge - o.cogs - o.fee; return `<tr><td><a href="/orders/${o.id}">${esc(o.invoice_no)}</a></td><td>${esc(lbl(o.status))}</td><td class="r">${tk(o.sales)}</td><td class="r">${o.discount ? `−${tk(o.discount)}` : '—'}</td><td class="r">${tk(o.delivery_charge)}</td><td class="r">−${tk(o.cogs)}</td><td class="r">${o.fee ? `−${tk(o.fee)}` : '—'}</td><td class="r ${pr < 0 ? 'error-text' : 'ok-text'}"><b>${tk(pr)}</b></td></tr>`; }).join('')}</tbody></table></div>` : '<p class="muted pad">No delivered orders in this period.</p>'}</section>`;
    page(req, res, 'Profit calculation', body, { active: 'reports' });
  }, { perm: 'reports.pl:view' });

  ctx.reports = { pl, soldProducts, estimate, successRate, range, picker };
}
