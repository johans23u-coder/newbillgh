// Owner alerts by SMS: scheduled daily / weekly / monthly sales reports and big-discount alerts.
// Reports use "Tk" instead of ৳ so English messages stay in the cheaper 160-character SMS format.
import { esc, fmtDate, settingsTabs } from './views.js';
import { normalizePhone } from './db.js';
import { smsParts } from './sms.js';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const money = (n) => `Tk${Math.round(Number(n || 0)).toLocaleString('en-IN')}`;
const SOLD = "('confirmed','shipped','in_transit','on_hold','pending_return','delivered','partial_delivered')";

export function install(ctx) {
  const { on, db, repo, page, redirect, formBody, S, tz, hooks, log } = ctx;
  const q = (sql) => db.prepare(sql);
  const offH = Number(tz.match(/-?\d+/)[0]);
  const localNow = (now = Date.now()) => new Date(now + offH * 3600e3); // use getUTC* on this
  const ymd = (d) => d.toISOString().slice(0, 10);
  const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
  const W = `date(created_at, '${tz}') BETWEEN ? AND ?`;
  const dm = (d) => `${Number(d.slice(8))} ${new Date(`${d}T00:00:00Z`).toLocaleString('en', { month: 'short', timeZone: 'UTC' })}`;

  const cfg = () => {
    const st = repo.getSettings();
    return {
      owners: String(st.owner_numbers || '').split(/[\s,;]+/).map(normalizePhone).filter(Boolean).filter((v, i, a) => a.indexOf(v) === i),
      daily: st.notify_daily !== '0', weekly: st.notify_weekly === '1', monthly: st.notify_monthly === '1',
      time: /^\d{2}:\d{2}$/.test(st.notify_time || '') ? st.notify_time : '22:00',
      weekStart: Number.isInteger(Number(st.notify_week_start)) && st.notify_week_start !== undefined ? Number(st.notify_week_start) : 6, // Saturday
      discount: st.notify_discount === '1', discountPct: Number(st.notify_discount_pct) > 0 ? Number(st.notify_discount_pct) : 10,
      last: { daily: st.notify_last_daily, weekly: st.notify_last_weekly, monthly: st.notify_last_monthly },
    };
  };

  // ------------------------------------------------------------ report text
  function summary(from, to) {
    const o = q(`SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS amt, SUM(status IN ${SOLD}) AS confirmed, SUM(status = 'cancelled') AS cancelled, SUM(status = 'pending') AS pending
      FROM orders WHERE ${W}`).get(from, to);
    const okAmt = q(`SELECT COALESCE(SUM(total),0) AS a FROM orders WHERE status != 'cancelled' AND ${W}`).get(from, to).a;
    const del = q(`SELECT COUNT(DISTINCT e.order_id) AS n, COALESCE(SUM(o.total),0) AS amt FROM order_events e JOIN orders o ON o.id = e.order_id
      WHERE e.kind = 'status' AND (e.message LIKE '%→ delivered%' OR e.message LIKE '%→ partial_delivered%') AND date(e.created_at, '${tz}') BETWEEN ? AND ?`).get(from, to);
    const ret = q(`SELECT COUNT(DISTINCT order_id) AS n FROM order_events WHERE kind = 'return' AND date(created_at, '${tz}') BETWEEN ? AND ?`).get(from, to).n;
    const top = q(`SELECT i.name, SUM(i.qty) AS q FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.status != 'cancelled' AND date(o.created_at, '${tz}') BETWEEN ? AND ? GROUP BY i.name ORDER BY q DESC LIMIT 1`).get(from, to);
    const p = ctx.reports ? ctx.reports.pl(from, to) : null;
    const low = repo.lowStockProducts().length;
    return { orders: o.n || 0, amt: okAmt, confirmed: o.confirmed || 0, cancelled: o.cancelled || 0, pending: o.pending || 0, delivered: del.n || 0, deliveredAmt: del.amt || 0, returns: ret || 0, top, profit: p?.net ?? null, low };
  }

  function reportText(kind, from, to) {
    const s = summary(from, to);
    const name = S().shop.name;
    const label = kind === 'daily' ? `Daily ${dm(to)}` : kind === 'weekly' ? `Weekly ${dm(from)}-${dm(to)}` : `${new Date(`${from}T00:00:00Z`).toLocaleString('en', { month: 'short', timeZone: 'UTC' })} 1-${Number(to.slice(8))}`;
    const parts = [`${name} ${label}:`, `Orders ${s.orders} ${money(s.amt)}`, `Confirmed ${s.confirmed}`, `Cancelled ${s.cancelled}`, `Delivered ${s.delivered} ${money(s.deliveredAmt)}`];
    if (s.returns) parts.push(`Returns ${s.returns}`);
    if (kind === 'daily') { if (s.pending) parts.push(`Pending ${s.pending}`); if (s.low) parts.push(`Low stock ${s.low}`); }
    else if (s.profit !== null) parts.push(`Profit ${money(s.profit)}`);
    if (kind !== 'daily' && s.top) parts.push(`Top: ${s.top.name} x${s.top.q}`);
    return parts.join(' | ').replace(': |', ':');
  }

  /** Date range for a report that is sent today. */
  function rangeFor(kind, todayStr, weekStart) {
    if (kind === 'daily') return [todayStr, todayStr];
    if (kind === 'monthly') return [`${todayStr.slice(0, 8)}01`, todayStr];
    // weekly: the 7 days ending today (today is the last day of the week)
    return [addDays(todayStr, -6), todayStr];
  }

  async function sendToOwners(text, kind) {
    const c = cfg();
    if (!c.owners.length) return { ok: false, response: 'No owner numbers set' };
    if (!ctx.smsReady()) return { ok: false, response: 'SMS is not set up (Settings → SMS)' };
    let okAll = true; let last = '';
    for (const to of c.owners) {
      const r = await ctx.sendSms(to, text);
      repo.logSms({ phone: to, message: text, kind, ok: r.ok, response: r.response });
      okAll = okAll && r.ok; last = r.response;
    }
    return { ok: okAll, response: last, count: c.owners.length };
  }

  /** Called every minute by the scheduler (and directly in tests with a fixed time). */
  async function runSchedule(now = Date.now()) {
    const c = cfg();
    if (!c.owners.length || !ctx.smsReady()) return [];
    const d = localNow(now);
    const todayStr = ymd(d);
    const hhmm = d.toISOString().slice(11, 16);
    if (hhmm < c.time) return [];
    const sent = [];
    const due = [];
    if (c.daily && c.last.daily !== todayStr) due.push(['daily', todayStr]);
    const lastDayOfWeek = (c.weekStart + 6) % 7;
    if (c.weekly && d.getUTCDay() === lastDayOfWeek && c.last.weekly !== todayStr) due.push(['weekly', todayStr]);
    const tomorrow = addDays(todayStr, 1);
    if (c.monthly && tomorrow.slice(8) === '01' && c.last.monthly !== todayStr.slice(0, 7)) due.push(['monthly', todayStr.slice(0, 7)]);
    for (const [kind, key] of due) {
      repo.setSettings({ [`notify_last_${kind}`]: key }); // mark first so a slow provider can't cause duplicates
      const [from, to] = rangeFor(kind, todayStr, c.weekStart);
      const r = await sendToOwners(reportText(kind, from, to), `owner_${kind}`);
      sent.push({ kind, ok: r.ok });
    }
    return sent;
  }

  let timer = null;
  hooks.start.push(() => {
    timer = setInterval(() => runSchedule().catch((e) => log.error(e)), 60 * 1000);
    timer.unref?.();
  });
  hooks.stop.push(() => clearInterval(timer));

  // ------------------------------------------------------------ discount alerts
  const pending = new Set();
  function discountCheck(orderId, user, edited) {
    const c = cfg();
    if (!c.discount || !c.owners.length || !ctx.smsReady()) return;
    const o = repo.getOrder(orderId);
    if (!o || !o.discount || !o.subtotal) return;
    const p = (o.discount / o.subtotal) * 100;
    if (p <= c.discountPct) return;
    const key = `Discount alert sent: ${o.discount}`;
    if (o.events.some((e) => e.kind === 'alert' && e.message === key)) return; // already alerted for this discount
    repo.addEvent(o.id, 'alert', key, null);
    const text = `${S().shop.name} discount alert: ${o.invoice_no} ${Math.round(p)}% off (${money(o.discount)} of ${money(o.subtotal)}). Customer ${o.customer_phone}.${user?.name ? ` By ${user.name}.` : ''}${edited ? ' (edited)' : ''}`;
    const job = sendToOwners(text, 'owner_discount').catch((e) => log.error(e)).finally(() => pending.delete(job));
    pending.add(job);
  }
  hooks.orderCreated.push((id, user) => discountCheck(id, user, false));
  hooks.orderEdited.push((id, user) => discountCheck(id, user, true));

  // ------------------------------------------------------------ higher discount bills (price cut + discount over 12%)
  const CUT_PCT = 12;
  const bdt = (n) => money(n).replace('Tk', '৳'); // shown in the app; SMS keep Tk
  /** How far a bill is below the inventory prices (the product's price; the agents' discount price doesn't count as the base). */
  function priceCut(items, discount = 0) {
    let list = 0; let charged = 0; const lines = [];
    for (const it of items) {
      const p = it.product_id ? repo.getProduct(it.product_id) : null;
      const usual = p ? p.price : it.price; // inventory price — not the agents' discount price
      list += usual * it.qty; charged += it.price * it.qty;
      if (it.price < usual) lines.push(`${it.name} ${it.qty}x${money(it.price)} (price ${money(usual)})`);
    }
    charged -= discount;
    return { list, charged, cut: list - charged, pct: list > 0 ? ((list - charged) / list) * 100 : 0, lines };
  }
  function priceCutCheck(orderId, user, edited) {
    const o = repo.getOrder(orderId);
    if (!o || o.status === 'cancelled') return;
    const c = priceCut(o.items, o.discount);
    if (c.pct <= CUT_PCT) return;
    const pct = Math.round(c.pct);
    const detail = [...c.lines, ...(o.discount ? [`discount ${money(o.discount)}`] : [])].join('; ');
    // 💸 auditor: a "Higher discount bill" for an admin to check
    ctx.auditor?.raise?.({ category: 'high_discount', feature: 'orders', dedupe: `hd|order|${o.id}|${c.charged}`, risk: pct >= 30 ? 85 : pct >= 20 ? 72 : 62, money: c.cut,
      reason: `${o.invoice_no}: sold ${pct}% below the inventory prices (${bdt(c.list)} → ${bdt(c.charged)}, ${bdt(c.cut)} less)${user?.name ? ` by ${user.name}` : ''}.`,
      evidence: [...c.lines, ...(o.discount ? [`Discount ${bdt(o.discount)}`] : []), `Customer ${o.customer_phone}`, `Limit ${CUT_PCT}%`],
      records: [{ type: 'order', id: o.id, label: o.invoice_no, href: `/orders/${o.id}`, facts: [['Customer', o.customer_phone], ["Inventory price", bdt(c.list)], ['Billed', bdt(c.charged)], ['By', user?.name || o.created_by || '—']] }],
      suggest: 'Check the reason with the staff member' }, { user, entry_type: 'order_save' });
    // 📱 owners: SMS once per bill amount
    const key = `Higher discount alert sent: ${c.charged}`;
    if (o.events.some((e) => e.kind === 'alert' && e.message === key)) return;
    if (!c.lines.length && o.events.some((e) => e.kind === 'alert' && e.message === `Discount alert sent: ${o.discount}`)) return; // owners already got the discount alert for this bill
    const cfgNow = cfg();
    if (!cfgNow.owners.length || !ctx.smsReady()) return;
    repo.addEvent(o.id, 'alert', key, null);
    const text = `${S().shop.name} higher discount: ${o.invoice_no} ${pct}% below price (${money(c.list)} -> ${money(c.charged)}). Customer ${o.customer_phone}. ${detail}.${user?.name || o.created_by ? ` By ${user?.name || o.created_by}.` : ''}${edited ? ' (edited)' : ''}`.slice(0, 480);
    const job = sendToOwners(text, 'owner_high_discount').catch((e) => log.error(e)).finally(() => pending.delete(job));
    pending.add(job);
  }
  hooks.orderCreated.push((id, user) => priceCutCheck(id, user, false));
  hooks.orderEdited.push((id, user) => priceCutCheck(id, user, true));
  ctx.priceCut = priceCut;
  ctx.priceCutAlert = ({ text, finding, user }) => { // used by the agents' Create order
    if (finding) ctx.auditor?.raise?.(finding, { user, entry_type: 'agent_order' });
    const cfgNow = cfg();
    if (!text || !cfgNow.owners.length || !ctx.smsReady()) return;
    const job = sendToOwners(text.slice(0, 480), 'owner_high_discount').catch((e) => log.error(e)).finally(() => pending.delete(job));
    pending.add(job);
  };

  // ------------------------------------------------------------ settings page
  const view = (req, res, extra = {}, status = 200) => {
    const c = cfg(); const st = repo.getSettings();
    const t = ymd(localNow());
    const preview = { daily: reportText('daily', t, t), weekly: reportText('weekly', ...rangeFor('weekly', t, c.weekStart)), monthly: reportText('monthly', ...rangeFor('monthly', t)) };
    const sw = (name, on, text) => `<label class="switch"><input type="checkbox" name="${name}" value="1" ${on ? 'checked' : ''}><span class="knob"></span> ${text}</label>`;
    page(req, res, 'Owner alerts', `<h1>Settings</h1>${settingsTabs('alerts')}
${extra.error ? `<p class="error">${esc(extra.error)}</p>` : ''}
${extra.result ? `<div class="flash ${extra.result.ok ? 'ok' : 'error'}">${extra.result.ok ? `✓ Sent to ${extra.result.count} owner number${extra.result.count === 1 ? '' : 's'}` : `✕ ${esc(extra.result.response)}`}</div>` : ''}
${!ctx.smsReady() ? '<p class="warn">SMS isn’t set up yet. <a href="/settings/sms">Set up your SMS provider</a> first.</p>' : ''}
<form method="post" action="/settings/alerts">
<div class="grid2">
<section class="card"><h2>Owner numbers</h2>
  <label>Mobile numbers <small class="muted">(one per line or comma separated)</small><textarea name="owner_numbers" rows="3" placeholder="01XXXXXXXXX">${esc(st.owner_numbers || '')}</textarea></label>
  ${c.owners.length ? `<p class="muted">${c.owners.length} valid: ${c.owners.join(', ')}</p>` : ''}
  <h2 class="mt">Big discount alert</h2>
  ${sw('notify_discount', c.discount, '<b>Alert owners when an order’s discount is more than</b>')}
  <label class="inline-form"><input type="number" name="notify_discount_pct" min="1" max="100" value="${c.discountPct}"> % of the product price</label>
  <p class="muted">The SMS includes the invoice number, discount, customer number and who made the order. Sent once per order (again only if the discount changes).</p>
</section>
<section class="card"><h2>Sales reports</h2>
  <div class="grid2"><label>Send at <input type="time" name="notify_time" value="${c.time}"></label>
  <label>Week starts on <select name="notify_week_start">${DAYS.map((d, i) => `<option value="${i}" ${i === c.weekStart ? 'selected' : ''}>${d}</option>`).join('')}</select></label></div>
  ${sw('notify_daily', c.daily, '<b>Daily report</b>: today’s sales, every day')}
  ${sw('notify_weekly', c.weekly, `<b>Weekly report</b>: the last 7 days, sent on ${DAYS[(c.weekStart + 6) % 7]}`)}
  ${sw('notify_monthly', c.monthly, '<b>Monthly report</b>: from the 1st, sent on the last day of the month')}
  <p class="muted">Last sent: daily ${esc(c.last.daily || '—')}, weekly ${esc(c.last.weekly || '—')}, monthly ${esc(c.last.monthly || '—')}</p>
</section></div>
<button class="btn">Save alerts</button></form>
<section class="card mt"><h2>Preview &amp; send now</h2>
${['daily', 'weekly', 'monthly'].map((k) => { const p = smsParts(preview[k]); return `<div class="report-preview"><div class="row"><b>${k[0].toUpperCase() + k.slice(1)}</b><small class="muted">${p.length} characters · ${p.parts} SMS</small></div>
  <div class="sms-preview">${esc(preview[k])}</div>
  <form method="post" action="/settings/alerts/send"><input type="hidden" name="kind" value="${k}"><button class="btn ghost sm" ${c.owners.length ? '' : 'disabled title="Add owner numbers first"'}>Send ${k} report now</button></form></div>`; }).join('')}
</section>`, { status, active: 'settings' });
  };

  on('GET', '/settings/alerts', (req, res) => view(req, res), { perm: 'admin' });
  on('POST', '/settings/alerts', async (req, res) => {
    const b = await formBody(req);
    const raw = String(b.get('owner_numbers') || '');
    const bad = raw.split(/[\s,;]+/).filter(Boolean).filter((x) => !normalizePhone(x));
    if (bad.length) return view(req, res, { error: `Not valid mobile numbers: ${bad.join(', ')}` }, 400);
    const time = String(b.get('notify_time') || '22:00');
    repo.setSettings({
      owner_numbers: raw.trim(), notify_daily: b.get('notify_daily') === '1' ? '1' : '0', notify_weekly: b.get('notify_weekly') === '1' ? '1' : '0',
      notify_monthly: b.get('notify_monthly') === '1' ? '1' : '0', notify_time: /^\d{2}:\d{2}$/.test(time) ? time : '22:00',
      notify_week_start: String(Math.min(6, Math.max(0, Math.round(Number(b.get('notify_week_start')) || 0)))),
      notify_discount: b.get('notify_discount') === '1' ? '1' : '0', notify_discount_pct: String(Math.min(100, Math.max(1, Number(b.get('notify_discount_pct')) || 10))),
    });
    redirect(res, '/settings/alerts', { type: 'ok', text: 'Owner alerts saved' });
  }, { perm: 'admin' });
  on('POST', '/settings/alerts/send', async (req, res) => {
    const k = (await formBody(req)).get('kind');
    if (!['daily', 'weekly', 'monthly'].includes(k)) return redirect(res, '/settings/alerts');
    const t = ymd(localNow());
    const [from, to] = rangeFor(k, t, cfg().weekStart);
    view(req, res, { result: await sendToOwners(reportText(k, from, to), `owner_${k}`) });
  }, { perm: 'admin' });

  ctx.notify = { runSchedule, reportText, summary, rangeFor, sendToOwners, discountPending: pending, cfg };
}
