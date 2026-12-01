// HRM: staff working time from real activity (clicks, typing, page actions) — not just logging in.
// Each active minute is stored once per user. Sessions are runs of active minutes separated by
// gaps longer than the idle limit.
import { esc, fmtDate, qs } from './views.js';
import * as C from './charts.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS activity (
  user_id INTEGER NOT NULL,
  minute  INTEGER NOT NULL,           -- unix time / 60
  clicks  INTEGER NOT NULL DEFAULT 0,
  pages   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, minute)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_activity_minute ON activity(minute);
`;

export const fmtMins = (m) => (m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`);

export function install(ctx) {
  const { on, db, repo, page, send, json, redirect, formBody, rawBody, S, tz, hooks } = ctx;
  db.exec(SCHEMA);
  const q = (sql) => db.prepare(sql);
  const offH = Number(tz.match(/-?\d+/)[0]);
  const nowMin = () => Math.floor(Date.now() / 60000);
  const localDay = (minute) => new Date(minute * 60000 + offH * 3600e3).toISOString().slice(0, 10);
  const dayStartMin = (day) => Math.floor((Date.parse(`${day}T00:00:00Z`) - offH * 3600e3) / 60000);
  const hm = (minute) => new Date(minute * 60000 + offH * 3600e3).toISOString().slice(11, 16);
  const today = () => localDay(nowMin());
  const idleGap = () => Math.max(2, Number(repo.getSettings().hrm_idle_minutes) || 10);

  const upsert = q(`INSERT INTO activity (user_id, minute, clicks, pages) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id, minute) DO UPDATE SET clicks = clicks + excluded.clicks, pages = pages + excluded.pages`);

  // every signed-in page request counts as activity
  hooks.request.push((req) => {
    if (req.url_.pathname === '/hrm/ping' || req.url_.pathname.startsWith('/public/')) return;
    upsert.run(req.user.id, nowMin(), 0, 1);
  });

  // clicks / key presses from the browser (sent at most once a minute)
  on('POST', '/hrm/ping', async (req, res) => {
    let b = {};
    try { b = JSON.parse(await rawBody(req, 2000)); } catch { /* ignore */ }
    const clicks = Math.min(500, Math.max(1, Math.round(Number(b.clicks) || 1)));
    upsert.run(req.user.id, nowMin(), clicks, 0);
    json(res, 200, { ok: true });
  });

  /** Sessions for one user between two minute marks. */
  function sessions(userId, fromMin, toMin) {
    const rows = q('SELECT minute, clicks, pages FROM activity WHERE user_id = ? AND minute >= ? AND minute < ? ORDER BY minute').all(userId, fromMin, toMin);
    const gap = idleGap();
    const out = [];
    for (const r of rows) {
      const last = out[out.length - 1];
      if (last && r.minute - last.end <= gap) { last.end = r.minute; last.mins++; last.clicks += r.clicks; last.pages += r.pages; }
      else out.push({ start: r.minute, end: r.minute, mins: 1, clicks: r.clicks, pages: r.pages });
    }
    return out;
  }

  /** Per-day summary for a user: start, end, worked (session spans), active minutes, idle. */
  function day(userId, dayStr) {
    const from = dayStartMin(dayStr);
    const ss = sessions(userId, from, from + 1440);
    if (!ss.length) return null;
    const worked = ss.reduce((t, s) => t + (s.end - s.start + 1), 0);
    const active = ss.reduce((t, s) => t + s.mins, 0);
    return { day: dayStr, start: ss[0].start, end: ss[ss.length - 1].end, sessions: ss, worked, active, span: ss[ss.length - 1].end - ss[0].start + 1,
      clicks: ss.reduce((t, s) => t + s.clicks, 0), pages: ss.reduce((t, s) => t + s.pages, 0) };
  }

  function actions(userName, fromDay, toDay) {
    const from = new Date(Date.parse(`${fromDay}T00:00:00Z`) - offH * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
    const to = new Date(Date.parse(`${toDay}T00:00:00Z`) + 86400e3 - offH * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
    const r = q(`SELECT
        SUM(kind = 'created') AS created, SUM(kind = 'status' AND message LIKE '%→ confirmed%') AS confirmed,
        SUM(kind = 'packing') AS packed, SUM(kind = 'courier' AND message LIKE 'Sent to Steadfast%') AS sent, COUNT(*) AS total
      FROM order_events WHERE user_name = ? AND created_at >= ? AND created_at < ?`).get(userName, from, to);
    return { created: r.created || 0, confirmed: r.confirmed || 0, packed: r.packed || 0, sent: r.sent || 0, total: r.total || 0 };
  }

  const status = (userId) => {
    const last = q('SELECT MAX(minute) AS m FROM activity WHERE user_id = ?').get(userId).m;
    if (!last) return { key: 'never', text: 'No activity yet', last: null };
    const ago = nowMin() - last;
    if (ago <= 3) return { key: 'online', text: 'Working now', last };
    if (ago <= idleGap()) return { key: 'idle', text: `Idle ${ago}m`, last };
    return { key: 'offline', text: localDay(last) === today() ? `Away since ${hm(last)}` : `Last seen ${localDay(last)}`, last };
  };

  const tabs = (on) => `<div class="row"><h1>HRM · Staff time</h1></div>
<nav class="tabs">${[['today', '/hrm', 'Today'], ['sheet', '/hrm/timesheet', 'Timesheet'], ['settings', '/hrm/settings', 'Settings']]
  .map(([k, href, t]) => `<a href="${href}" class="${k === on ? 'on' : ''}">${t}</a>`).join('')}</nav>`;

  /** A minimal day timeline from 06:00 to 24:00 with animated session blocks. */
  function timeline(d) {
    const startH = 0; const span = 24 * 60;
    const base = dayStartMin(d.day) + startH * 60;
    return `<div class="timeline" title="00:00 – 24:00">${d.sessions.map((s, i) => {
      const l = Math.max(0, (s.start - base) / span * 100); const w = Math.max(0.6, (s.end - s.start + 1) / span * 100);
      return `<i style="left:${l.toFixed(2)}%;--w:${Math.min(100 - l, w).toFixed(2)}%;--i:${i}" title="${hm(s.start)}–${hm(s.end + 1)} · ${fmtMins(s.mins)} active · ${s.clicks} clicks"></i>`;
    }).join('')}${[3, 6, 9, 12, 15, 18, 21].map((h) => `<span style="left:${((h - startH) / 24 * 100).toFixed(1)}%">${String(h).padStart(2, '0')}</span>`).join('')}</div>`;
  }

  on('GET', '/hrm', (req, res) => {
    const sp = req.url_.searchParams;
    const d = /^\d{4}-\d{2}-\d{2}$/.test(sp.get('date') || '') ? sp.get('date') : today();
    const users = repo.listUsers().filter((u) => u.active);
    const rows = users.map((u) => ({ u, st: status(u.id), d: day(u.id, d), a: actions(u.name, d, d) }));
    const online = rows.filter((r) => r.st.key === 'online').length;
    const totalWorked = rows.reduce((t, r) => t + (r.d?.worked || 0), 0);
    const body = `${tabs('today')}
<form class="filters" method="get"><input type="date" name="date" value="${d}" max="${today()}"><button class="btn ghost">Show</button>${d !== today() ? '<a href="/hrm">Today</a>' : ''}</form>
${C.kpis([
  { label: 'Working now', value: online, sub: `of ${users.length} staff`, cls: online ? 'good' : '' },
  { label: 'Started today', value: rows.filter((r) => r.d).length },
  { label: 'Total time worked', html: fmtMins(totalWorked) },
  { label: 'Orders created', value: rows.reduce((t, r) => t + r.a.created, 0) },
  { label: 'Orders packed', value: rows.reduce((t, r) => t + r.a.packed, 0) },
])}
<section class="card flush"><table class="hrm"><thead><tr><th>Staff</th><th>Status</th><th>Started</th><th>Last active</th><th class="r">Worked</th><th class="r">Active</th><th>Day (00–24)</th><th class="r">Created</th><th class="r">Confirmed</th><th class="r">Packed</th></tr></thead><tbody>
${rows.map(({ u, st, d: x, a }) => `<tr><td><b>${esc(u.name)}</b><br><small class="muted">${esc(u.role)}</small></td>
  <td><span class="presence ${st.key}">${esc(st.text)}</span></td>
  <td>${x ? `<b>${hm(x.start)}</b>` : '—'}</td><td>${x ? hm(x.end) : '—'}</td>
  <td class="r">${x ? fmtMins(x.worked) : '—'}</td><td class="r">${x ? `${fmtMins(x.active)}<br><small class="muted">${x.clicks} clicks</small>` : '—'}</td>
  <td class="tl-cell">${x ? timeline(x) : '<span class="muted">no activity</span>'}</td>
  <td class="r">${a.created}</td><td class="r">${a.confirmed}</td><td class="r">${a.packed}</td></tr>`).join('')}
</tbody></table></section>
<p class="muted">Time is tracked from real activity: clicks, typing and page actions. A gap longer than ${idleGap()} minutes ends a work session. <b>Worked</b> = time inside sessions; <b>Active</b> = minutes with activity.</p>`;
    page(req, res, 'HRM', body, { active: 'hrm' });
  }, { perm: 'hrm:view' });

  function sheet(from, to, userId) {
    const users = repo.listUsers().filter((u) => !userId || u.id === userId);
    const days = [];
    for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`) && days.length < 93; t += 86400e3) days.push(new Date(t).toISOString().slice(0, 10));
    const rows = [];
    for (const u of users) for (const dd of days) { const x = day(u.id, dd); if (x) rows.push({ u, ...x, a: actions(u.name, dd, dd) }); }
    return { rows, days, users };
  }

  on('GET', '/hrm/timesheet', (req, res) => {
    const sp = req.url_.searchParams;
    const to = /^\d{4}-\d{2}-\d{2}$/.test(sp.get('to') || '') ? sp.get('to') : today();
    const from = /^\d{4}-\d{2}-\d{2}$/.test(sp.get('from') || '') ? sp.get('from') : `${to.slice(0, 8)}01`;
    const userId = Number(sp.get('user')) || null;
    const { rows, users } = sheet(from, to, userId);
    const per = new Map();
    for (const r of rows) { const p = per.get(r.u.id) || { u: r.u, days: 0, worked: 0, active: 0, created: 0, packed: 0 }; p.days++; p.worked += r.worked; p.active += r.active; p.created += r.a.created; p.packed += r.a.packed; per.set(r.u.id, p); }
    const body = `${tabs('sheet')}
<form class="filters" method="get"><select name="user"><option value="">All staff</option>${repo.listUsers().map((u) => `<option value="${u.id}" ${u.id === userId ? 'selected' : ''}>${esc(u.name)}</option>`).join('')}</select>
<input type="date" name="from" value="${from}"><input type="date" name="to" value="${to}"><button class="btn ghost">Show</button>
<a class="btn ghost" href="/hrm/timesheet.csv${qs({ from, to, user: userId || '' })}">Export CSV</a></form>
<div class="grid2 wide-left">
<section class="card flush">${rows.length ? `<table><thead><tr><th>Date</th><th>Staff</th><th>Start</th><th>End</th><th class="r">Worked</th><th class="r">Active</th><th class="r">Sessions</th><th class="r">Orders</th></tr></thead><tbody>
${rows.sort((a, b) => b.day.localeCompare(a.day) || a.u.name.localeCompare(b.u.name)).map((r) => `<tr><td>${r.day}</td><td>${esc(r.u.name)}</td><td><b>${hm(r.start)}</b></td><td>${hm(r.end + 1)}</td><td class="r">${fmtMins(r.worked)}</td><td class="r">${fmtMins(r.active)}</td><td class="r">${r.sessions.length}</td><td class="r">${r.a.created}</td></tr>`).join('')}
</tbody></table>` : '<p class="muted empty">No activity in this period.</p>'}</section>
<section class="card"><h2>Totals</h2>${C.hbars([...per.values()].sort((a, b) => b.worked - a.worked).map((p) => ({ label: p.u.name, value: Math.round(p.worked / 60 * 10) / 10, sub: `${p.days} days · avg ${fmtMins(Math.round(p.worked / p.days))}/day · ${p.created} orders · ${p.packed} packed` })))}
<p class="muted">Bars show hours worked in the period.</p></section></div>`;
    page(req, res, 'Timesheet', body, { active: 'hrm' });
  }, { perm: 'hrm:view' });

  on('GET', '/hrm/timesheet.csv', (req, res) => {
    const sp = req.url_.searchParams;
    const to = sp.get('to') || today(); const from = sp.get('from') || `${to.slice(0, 8)}01`;
    const { rows } = sheet(from, to, Number(sp.get('user')) || null);
    const lines = ['date,staff,start,end,worked_minutes,active_minutes,sessions,clicks,orders_created,orders_packed',
      ...rows.map((r) => [r.day, `"${r.u.name.replace(/"/g, '""')}"`, hm(r.start), hm(r.end + 1), r.worked, r.active, r.sessions.length, r.clicks, r.a.created, r.a.packed].join(','))];
    send(res, 200, `﻿${lines.join('\r\n')}`, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="timesheet-${from}-${to}.csv"` });
  }, { perm: 'hrm:view&export:view' });

  on('GET', '/hrm/settings', (req, res) => {
    page(req, res, 'HRM settings', `${tabs('settings')}
<section class="card narrow-card"><form method="post" action="/hrm/settings">
  <label>Idle limit (minutes) <small class="muted">a gap longer than this ends a work session</small><input type="number" name="idle" min="2" max="120" value="${idleGap()}"></label>
  <button class="btn">Save</button></form>
  <p class="muted">Staff are tracked automatically while they use the app (any click, key press or page action). Nothing to install.</p></section>`, { active: 'hrm' });
  }, { perm: 'hrm:edit' });

  on('POST', '/hrm/settings', async (req, res) => {
    const n = Math.min(120, Math.max(2, Math.round(Number((await formBody(req)).get('idle')) || 10)));
    repo.setSettings({ hrm_idle_minutes: String(n) });
    redirect(res, '/hrm/settings', { type: 'ok', text: `Idle limit set to ${n} minutes` });
  }, { perm: 'hrm:edit' });

  /** Today's work for one user: when they started, active time, sessions (for the welcome screen). */
  function myDay(userId) {
    const from = dayStartMin(today());
    const ss = sessions(userId, from, from + 1440);
    return { start: ss.length ? hm(ss[0].start) : null, active: ss.reduce((a, s) => a + s.mins, 0), sessions: ss.length, last: ss.length ? hm(ss[ss.length - 1].end) : null };
  }
  ctx.hrm = { day, sessions, status, upsert, nowMin, localDay, today, myDay };
}
