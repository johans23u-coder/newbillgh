// Tasks (admin → staff) and admin notes.
//  - Admin assigns a task to a staff member, optionally with a deadline and/or an order to edit or check.
//  - Staff see their open tasks rolling in a bar at the top of every page and mark them done with a note.
//  - SMS in Bangla: 1 hour before a deadline; tasks without a deadline get a reminder every day at 12:00.
//  - Order tasks show up (and must be finished) when the order is scanned at the packing station.
//  - Admin notes: a small to-do list with a Done tick, on top of Inventory → Products.

const BN = '০১২৩৪৫৬৭৮৯';
export const bnNum = (v) => String(v).replace(/\d/g, (d) => BN[d]);
export const KINDS = { task: 'Task', order_edit: 'Edit order', order_check: 'Check order' };

export function install(ctx) {
  const { on, db, repo, page, redirect, formBody, rawBody, json, can, UserError, hooks, log, V, S, config, back } = ctx;
  const esc = V.esc;
  const q = (sql) => db.prepare(sql);
  if (!q('PRAGMA table_info(users)').all().some((c) => c.name === 'phone')) db.exec('ALTER TABLE users ADD COLUMN phone TEXT');
  db.exec(`
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY, text TEXT NOT NULL, assigned_to INTEGER NOT NULL, order_id INTEGER,
  kind TEXT NOT NULL DEFAULT 'task',          -- task | order_edit | order_check
  due_at TEXT,                                -- shop time 'YYYY-MM-DD HH:MM'; NULL = no deadline
  status TEXT NOT NULL DEFAULT 'open',        -- open | done
  done_note TEXT, done_at TEXT, done_by TEXT,
  created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
  reminded_at TEXT, daily_sent TEXT
);
CREATE INDEX IF NOT EXISTS idx_tasks_open ON tasks(status, assigned_to);
CREATE INDEX IF NOT EXISTS idx_tasks_order ON tasks(order_id);
CREATE TABLE IF NOT EXISTS admin_notes (
  id INTEGER PRIMARY KEY, text TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0,
  created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), done_at TEXT, done_by TEXT
);`);

  const tzH = Number(config.tzOffsetHours ?? 6);
  const nowLocal = () => new Date(Date.now() + tzH * 3600e3).toISOString().slice(0, 16).replace('T', ' '); // 'YYYY-MM-DD HH:MM'
  const minutesUntil = (due) => (Date.parse(`${due.replace(' ', 'T')}:00Z`) - Date.parse(`${nowLocal().replace(' ', 'T')}:00Z`)) / 60000;
  const isAdmin = (u) => can(u, 'admin');

  const T = {
    get: (id) => q('SELECT t.*, u.name AS staff, u.phone AS staff_phone, o.invoice_no FROM tasks t LEFT JOIN users u ON u.id = t.assigned_to LEFT JOIN orders o ON o.id = t.order_id WHERE t.id = ?').get(id),
    list: ({ status = 'open', userId, limit = 200 } = {}) => q(`SELECT t.*, u.name AS staff, o.invoice_no FROM tasks t LEFT JOIN users u ON u.id = t.assigned_to LEFT JOIN orders o ON o.id = t.order_id
      WHERE t.status = ? ${userId ? 'AND t.assigned_to = ?' : ''} ORDER BY ${status === 'open' ? "CASE WHEN t.due_at IS NULL THEN 1 ELSE 0 END, t.due_at, t.id DESC" : 't.done_at DESC, t.id DESC'} LIMIT ?`)
      .all(...[status, ...(userId ? [userId] : []), limit]),
    openFor: (userId) => q(`SELECT t.*, o.invoice_no FROM tasks t LEFT JOIN orders o ON o.id = t.order_id WHERE t.status = 'open' AND t.assigned_to = ?
      ORDER BY CASE WHEN t.due_at IS NULL THEN 1 ELSE 0 END, t.due_at, t.id`).all(userId),
    forOrder: (orderId) => q(`SELECT t.*, u.name AS staff FROM tasks t LEFT JOIN users u ON u.id = t.assigned_to WHERE t.order_id = ? AND t.status = 'open' ORDER BY t.id`).all(orderId),
  };
  const staffList = () => q('SELECT id, name, role, phone FROM users WHERE active = 1 ORDER BY name COLLATE NOCASE').all();

  /** Who-sees-what text for one task (used in the bar, lists and packing). */
  const taskLine = (t) => `${t.kind !== 'task' && t.invoice_no ? `${KINDS[t.kind]} ${t.invoice_no}: ` : ''}${t.text}`;
  const dueText = (t) => {
    if (!t.due_at) return '';
    const m = minutesUntil(t.due_at);
    const day = t.due_at.slice(0, 10) === nowLocal().slice(0, 10) ? 'today' : t.due_at.slice(0, 10);
    return `${m < 0 ? 'overdue · ' : m <= 60 ? 'within 1 hour · ' : ''}${day} ${t.due_at.slice(11)}`;
  };

  // ---------------- for the layout + other pages ----------------
  ctx.myTasks = (user) => (user ? T.openFor(user.id).map((t) => ({ id: t.id, text: taskLine(t), due: dueText(t), late: t.due_at ? minutesUntil(t.due_at) < 0 : false })) : []);
  ctx.orderTasks = (orderId) => T.forOrder(orderId).map((t) => ({ id: t.id, kind: t.kind, label: KINDS[t.kind], text: t.text, staff: t.staff }));

  function finish(id, user, note) {
    const t = T.get(id);
    if (!t || t.status !== 'open') throw new UserError('This task is already done or was removed');
    if (t.assigned_to !== user.id && !isAdmin(user)) throw new UserError('This task is assigned to someone else');
    note = String(note || '').trim().slice(0, 500);
    if (!note) throw new UserError('Write a short note about what you did');
    q("UPDATE tasks SET status = 'done', done_note = ?, done_at = datetime('now'), done_by = ? WHERE id = ?").run(note, user.name, id);
    if (t.order_id) repo.addEvent(t.order_id, 'task', `Task done (${KINDS[t.kind]}): ${t.text} — ${note}`, user.name);
    return t;
  }

  // ---------------- SMS reminders (Bangla) ----------------
  async function sms(t, text, kind) {
    if (!t.staff_phone || !ctx.smsReady()) return false;
    const r = await ctx.sendSms(t.staff_phone, text);
    repo.logSms({ order_id: t.order_id || null, phone: t.staff_phone, message: text, kind, ok: r.ok, response: r.response, user_name: null });
    return r.ok;
  }
  async function runReminders() {
    if (!ctx.smsReady()) return { hour: 0, daily: 0 };
    const shop = S().shop.name;
    const now = nowLocal();
    let hour = 0; let daily = 0;
    // 1 hour before the deadline (once)
    for (const t of q("SELECT t.*, u.name AS staff, u.phone AS staff_phone, o.invoice_no FROM tasks t JOIN users u ON u.id = t.assigned_to LEFT JOIN orders o ON o.id = t.order_id WHERE t.status = 'open' AND t.due_at IS NOT NULL AND t.reminded_at IS NULL").all()) {
      const m = minutesUntil(t.due_at);
      if (m > 60 || m < -30) continue;
      q("UPDATE tasks SET reminded_at = datetime('now') WHERE id = ?").run(t.id); // mark first: no double SMS
      const text = `প্রিয় ${t.staff}, আপনার একটি কাজ ১ ঘণ্টার মধ্যে শেষ করতে হবে: ${taskLine(t).slice(0, 90)}। সময়: ${bnNum(t.due_at.slice(11))}। কাজ শেষে Done করুন। — ${shop}`;
      if (await sms(t, text, 'task_deadline')) hour++;
    }
    // every day at 12:00 for tasks without a deadline (one SMS per person)
    if (now.slice(11, 13) === '12') {
      const today = now.slice(0, 10);
      const rows = q("SELECT t.*, u.name AS staff, u.phone AS staff_phone, o.invoice_no FROM tasks t JOIN users u ON u.id = t.assigned_to LEFT JOIN orders o ON o.id = t.order_id WHERE t.status = 'open' AND t.due_at IS NULL AND COALESCE(t.daily_sent, '') != ? ORDER BY t.id").all(today);
      const byUser = new Map();
      for (const t of rows) { if (!byUser.has(t.assigned_to)) byUser.set(t.assigned_to, []); byUser.get(t.assigned_to).push(t); }
      for (const list of byUser.values()) {
        for (const t of list) q('UPDATE tasks SET daily_sent = ? WHERE id = ?').run(today, t.id);
        const t = list[0];
        const text = list.length === 1
          ? `প্রিয় ${t.staff}, আপনার একটি কাজ বাকি আছে: ${taskLine(t).slice(0, 100)}। কাজ শেষে Done করুন। — ${shop}`
          : `প্রিয় ${t.staff}, আপনার ${bnNum(list.length)}টি কাজ বাকি আছে। প্রথমটি: ${taskLine(t).slice(0, 80)}। কাজ শেষে Done করুন। — ${shop}`;
        if (await sms(t, text, 'task_daily')) daily++;
      }
    }
    return { hour, daily };
  }
  ctx.runTaskReminders = runReminders;
  let timer;
  hooks.start.push(() => { timer = setInterval(() => runReminders().catch((e) => log.error(e)), 60e3); timer.unref?.(); });
  hooks.stop.push(() => clearInterval(timer));

  // ---------------- pages ----------------
  const quickDue = () => {
    const n = nowLocal(); const d = n.slice(0, 10);
    const plus = (h) => new Date(Date.now() + (tzH + h) * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
    const tomorrow = new Date(Date.now() + (tzH + 24) * 3600e3).toISOString().slice(0, 10);
    return [['', 'No deadline'], [plus(1), 'In 1 hour'], [plus(3), 'In 3 hours'], [`${d} 18:00`, 'Today 6 pm'], [`${tomorrow} 12:00`, 'Tomorrow 12 pm']]
      .filter(([v]) => !v || v > n);
  };
  const card = (t, me) => {
    const late = t.due_at && t.status === 'open' && minutesUntil(t.due_at) < 0;
    return `<article class="task ${t.status} ${late ? 'late' : ''}" id="task-${t.id}">
  <div class="task-main"><p class="task-text">${t.kind !== 'task' ? `<span class="tk-kind">${esc(KINDS[t.kind])}</span> ` : ''}${t.order_id ? `<a href="/orders/${t.order_id}">${esc(t.invoice_no || `#${t.order_id}`)}</a> · ` : ''}${esc(t.text)}</p>
  <p class="task-meta">${isAdmin(me) ? `<b>${esc(t.staff || '—')}</b> · ` : ''}${t.due_at ? `<span class="${late ? 'error-text' : ''}">⏰ ${esc(dueText(t))}</span>` : 'no deadline · reminder 12:00 daily'}${t.created_by ? ` · by ${esc(t.created_by)}` : ''}</p>
  ${t.status === 'done' ? `<p class="task-done">✓ ${esc(t.done_by || '')} · ${esc(String(t.done_at || '').slice(0, 16))}${t.done_note ? ` — ${esc(t.done_note)}` : ''}</p>` : ''}</div>
  ${t.status === 'open' && (t.assigned_to === me.id || isAdmin(me)) ? `<form method="post" action="/tasks/${t.id}/done" class="task-donef"><input name="note" placeholder="What did you do?" required maxlength="500" aria-label="Note"><button class="btn sm">✓ Done</button></form>` : ''}
  ${isAdmin(me) ? `<form method="post" action="/tasks/${t.id}/delete" class="inline task-del"><button class="link" data-confirm="Remove this task?" aria-label="Remove task">✕</button></form>` : ''}
</article>`;
  };

  on('GET', '/tasks', (req, res) => {
    const me = req.user; const sp = req.url_.searchParams;
    const admin = isAdmin(me);
    const show = sp.get('show') === 'done' ? 'done' : 'open';
    const orderPre = String(sp.get('order') || '').trim();
    const staff = staffList();
    const list = T.list({ status: show, userId: admin ? (Number(sp.get('staff')) || undefined) : me.id, limit: show === 'done' ? 60 : 300 });
    const openCount = admin ? q("SELECT COUNT(*) AS n FROM tasks WHERE status = 'open'").get().n : T.openFor(me.id).length;
    const body = `<div class="row phead"><h1>${admin ? 'Tasks' : 'My tasks'} <small class="muted">${openCount} open</small></h1></div>
${admin ? `<section class="card task-add" id="add">
<form method="post" action="/tasks" autocomplete="off">
  <label class="tl">Task <textarea name="text" rows="2" maxlength="500" required placeholder="e.g. Call the customer and confirm the address">${esc(sp.get('text') || '')}</textarea></label>
  <div class="tl">For <div class="tchips staff-chips">${staff.map((u, i) => `<label class="tchip"><input type="radio" name="assigned_to" value="${u.id}" ${i === 0 && staff.length === 1 ? 'checked' : ''} required><span>${esc(u.name)}${u.phone ? '' : ' <small title="No mobile number — no SMS">📵</small>'}</span></label>`).join('')}</div></div>
  <div class="tl">Deadline <div class="tchips">${quickDue().map(([v, l], i) => `<label class="tchip"><input type="radio" name="due_quick" value="${esc(v)}" ${i === 0 ? 'checked' : ''}><span>${l}</span></label>`).join('')}<label class="tchip"><input type="radio" name="due_quick" value="pick"><span>Pick…</span></label></div>
    <div class="due-pick" hidden><input type="date" name="due_date" aria-label="Deadline date"><input type="time" name="due_time" aria-label="Deadline time" value="17:00"></div></div>
  <div class="grid2"><label class="tl">Order <small class="muted">(optional)</small><input name="order" value="${esc(orderPre)}" placeholder="Invoice no., e.g. GH00125" inputmode="text"></label>
  <label class="tl">Order task <select name="kind"><option value="order_check">Check order (before packing)</option><option value="order_edit">Edit order</option></select></label></div>
  <button class="btn big">Assign task</button>
  <p class="muted small">SMS reminders go to the staff member's mobile (set it in Settings → Users): 1 hour before a deadline, or every day at 12:00 when there is no deadline. Order tasks also appear when the order is scanned for packing.</p>
</form></section>` : ''}
<nav class="fchips"><a class="fchip ${show === 'open' ? 'on' : ''}" href="/tasks">Open</a><a class="fchip ${show === 'done' ? 'on' : ''}" href="/tasks?show=done">Done</a>
${admin && staff.length > 1 ? staff.map((u) => `<a class="fchip ${Number(sp.get('staff')) === u.id ? 'on' : ''}" href="/tasks?${new URLSearchParams({ ...(show === 'done' ? { show } : {}), staff: u.id })}">${esc(u.name)}</a>`).join('') : ''}</nav>
<div class="task-list">${list.map((t) => card(t, me)).join('') || `<p class="empty card">${show === 'open' ? (admin ? 'No open tasks. Assign one above.' : 'No tasks right now. 🎉') : 'Nothing done yet.'}</p>`}</div>`;
    page(req, res, admin ? 'Tasks' : 'My tasks', body, { active: 'tasks' });
  });

  on('POST', '/tasks', async (req, res) => {
    const b = await formBody(req);
    const text = String(b.get('text') || '').replace(/\s+/g, ' ').trim().slice(0, 500);
    const uid = Number(b.get('assigned_to'));
    const u = uid ? q('SELECT id, name, active FROM users WHERE id = ?').get(uid) : null;
    if (!text) return redirect(res, '/tasks#add', { type: 'error', text: 'Write the task' });
    if (!u || !u.active) return redirect(res, '/tasks#add', { type: 'error', text: 'Choose who should do it' });
    let due = String(b.get('due_quick') || '');
    if (due === 'pick') {
      const d = String(b.get('due_date') || ''); const tm = String(b.get('due_time') || '') || '17:00';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !/^\d{2}:\d{2}$/.test(tm)) return redirect(res, '/tasks#add', { type: 'error', text: 'Choose the deadline date and time' });
      due = `${d} ${tm}`;
    }
    if (due && !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(due)) due = '';
    let orderId = null; let kind = 'task';
    const ord = String(b.get('order') || '').trim();
    if (ord) {
      const o = repo.findOrderByScan(ord) || repo.getOrderByInvoice?.(ord.toUpperCase());
      if (!o) return redirect(res, `/tasks?${new URLSearchParams({ order: ord, text })}#add`, { type: 'error', text: `No order found for “${ord}”` });
      orderId = o.id; kind = b.get('kind') === 'order_edit' ? 'order_edit' : 'order_check';
    }
    q('INSERT INTO tasks (text, assigned_to, order_id, kind, due_at, created_by) VALUES (?,?,?,?,?,?)').run(text, u.id, orderId, kind, due || null, req.user.name);
    if (orderId) repo.addEvent(orderId, 'task', `Task for ${u.name} (${KINDS[kind]}): ${text}${due ? ` · by ${due}` : ''}`, req.user.name);
    if (due && minutesUntil(due) <= 60) runReminders().catch((e) => log.error(e)); // deadline already within the hour → SMS now
    redirect(res, String(b.get('back') || '').startsWith('/') && !String(b.get('back')).startsWith('//') ? String(b.get('back')) : '/tasks', { type: 'ok', text: `Task assigned to ${u.name}${due ? ` · deadline ${due.slice(5)}` : ''}` });
  }, { perm: 'admin' });

  on('POST', '/tasks/:id/done', async (req, res, { id }) => {
    const asJson = String(req.headers.accept || '').includes('application/json') || String(req.headers['content-type'] || '').includes('json');
    let note;
    if (String(req.headers['content-type'] || '').includes('json')) { try { note = JSON.parse(await rawBody(req)).note; } catch { note = ''; } } else note = (await formBody(req)).get('note');
    try {
      const t = finish(id, req.user, note);
      if (asJson) return json(res, 200, { ok: true });
      redirect(res, back(req, '/tasks'), { type: 'ok', text: `Done: ${t.text.slice(0, 60)}` });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      if (asJson) return json(res, 422, { error: e.message });
      redirect(res, back(req, '/tasks'), { type: 'error', text: e.message });
    }
  });

  on('POST', '/tasks/:id/delete', (req, res, { id }) => {
    q('DELETE FROM tasks WHERE id = ?').run(id);
    redirect(res, back(req, '/tasks'), { type: 'ok', text: 'Task removed' });
  }, { perm: 'admin' });

  // ---------------- admin notes (Inventory → Products, top) ----------------
  ctx.adminNotesCard = (user) => {
    if (!isAdmin(user)) return '';
    const open = q('SELECT * FROM admin_notes WHERE done = 0 ORDER BY id DESC').all();
    const done = q('SELECT * FROM admin_notes WHERE done = 1 ORDER BY done_at DESC LIMIT 15').all();
    return `<section class="card notes-card" id="notes"><div class="row"><h2>📝 Notes <small class="muted">admin only · ${open.length} to do</small></h2></div>
<form method="post" action="/notes" class="note-add"><input name="text" maxlength="300" required placeholder="Write a work to do… (Enter to add)" aria-label="New note"><button class="btn sm">Add</button></form>
<ul class="note-list">${open.map((n) => `<li><form method="post" action="/notes/${n.id}/done" class="inline"><button class="note-tick" title="Mark done" aria-label="Mark done">○</button></form><span>${esc(n.text)}</span><small class="muted">${esc(String(n.created_at).slice(5, 16))}</small></li>`).join('') || '<li class="muted">Nothing to do. Add a note above.</li>'}</ul>
${done.length ? `<details class="notes-done"><summary>Done (${done.length})</summary><ul class="note-list">${done.map((n) => `<li class="done"><form method="post" action="/notes/${n.id}/undo" class="inline"><button class="note-tick on" title="Not done yet" aria-label="Undo">✓</button></form><span>${esc(n.text)}</span><form method="post" action="/notes/${n.id}/delete" class="inline"><button class="link" aria-label="Delete note">✕</button></form></li>`).join('')}</ul></details>` : ''}
</section>`;
  };
  on('POST', '/notes', async (req, res) => {
    const t = String((await formBody(req)).get('text') || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    if (t) q('INSERT INTO admin_notes (text, created_by) VALUES (?,?)').run(t, req.user.name);
    redirect(res, back(req, '/products#notes'), t ? null : { type: 'error', text: 'Write the note' });
  }, { perm: 'admin' });
  on('POST', '/notes/:id/done', (req, res, { id }) => { q("UPDATE admin_notes SET done = 1, done_at = datetime('now'), done_by = ? WHERE id = ?").run(req.user.name, id); redirect(res, back(req, '/products#notes')); }, { perm: 'admin' });
  on('POST', '/notes/:id/undo', (req, res, { id }) => { q('UPDATE admin_notes SET done = 0, done_at = NULL WHERE id = ?').run(id); redirect(res, back(req, '/products#notes')); }, { perm: 'admin' });
  on('POST', '/notes/:id/delete', (req, res, { id }) => { q('DELETE FROM admin_notes WHERE id = ?').run(id); redirect(res, back(req, '/products#notes')); }, { perm: 'admin' });
}
