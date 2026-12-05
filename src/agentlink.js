// Support-agent price list at gh.etechs.net/prices (or <billing>/prices).
// Agents sign in once with their own username + password and stay signed in (long-lived session).
// They see only product name, photo, price, discount price (when switched on) and Available / Stock out.
// Managed from Inventory → Agent prices: Stock out button, discount price + on/off, agent logins.
import { newToken, hashPassword, verifyPassword, sha256 } from './auth.js';
import { esc, inventoryTabs } from './views.js';
import { normalizePhone } from './db.js';
import { sizeColors, markSizes } from './sizes.js';

const tk = (n) => `৳${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;
const SESSION_DAYS = 400; // browsers cap cookies at ~400 days; renewed on every visit, so agents never have to sign in again
const DEFAULT_URL = 'https://gh.etechs.net/prices';

export function install(ctx) {
  const { on, repo, db, redirect, formBody, send, back, S, page } = ctx;
  const q = (sql) => db.prepare(sql);
  for (const [col, ddl] of [['stock_out', 'INTEGER NOT NULL DEFAULT 0'], ['discount_price', 'INTEGER'], ['discount_on', 'INTEGER NOT NULL DEFAULT 0'], ['agent_note', 'TEXT'], ['agent_checked_at', 'TEXT'], ['agent_highlight', 'TEXT']]) {
    if (!q('PRAGMA table_info(products)').all().some((c) => c.name === col)) {
      db.exec(`ALTER TABLE products ADD COLUMN ${col} ${ddl}`);
      if (col === 'agent_checked_at') db.exec("UPDATE products SET agent_checked_at = datetime('now')"); // products from before count as checked
    }
  }
  db.exec(`
CREATE TABLE IF NOT EXISTS agents (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')), last_seen_at TEXT
);
CREATE TABLE IF NOT EXISTS risk_checks (
  id INTEGER PRIMARY KEY, agent_id INTEGER, user_id INTEGER, who TEXT NOT NULL, phone TEXT NOT NULL,
  delivered INTEGER, cancelled INTEGER, ratio INTEGER, level TEXT, error TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_risk_checks_time ON risk_checks(created_at);
CREATE TABLE IF NOT EXISTS agent_sessions (
  token_hash TEXT PRIMARY KEY, agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), seen_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);

  // -------- 📣 stock news: every Stock out / Available change pops up full screen for each agent until they press Understood --------
  db.exec(`CREATE TABLE IF NOT EXISTS agent_news (id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL, kind TEXT NOT NULL, by_name TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')));`);
  if (!q('PRAGMA table_info(agents)').all().some((c) => c.name === 'news_seen_id')) {
    db.exec('ALTER TABLE agents ADD COLUMN news_seen_id INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE agents SET news_seen_id = COALESCE((SELECT MAX(id) FROM agent_news), 0)'); // no backlog for existing agents
  }
  function addNews(productId, out, by) {
    // switched back within 2 minutes = a misclick: remove the first news instead of sending two
    const last = q("SELECT * FROM agent_news WHERE product_id = ? ORDER BY id DESC LIMIT 1").get(productId);
    if (last && last.kind !== (out ? 'out' : 'in') && last.created_at >= new Date(Date.now() - 120e3).toISOString().replace('T', ' ').slice(0, 19)) {
      q('DELETE FROM agent_news WHERE id = ?').run(last.id);
      return;
    }
    q('INSERT INTO agent_news (product_id, kind, by_name) VALUES (?,?,?)').run(productId, out ? 'out' : 'in', by || null);
  }
  const newsFor = (agent) => q(`SELECT n.id, n.kind, n.created_at, p.name, p.sku, p.price, p.image_url FROM agent_news n JOIN products p ON p.id = n.product_id
    WHERE n.id > ? AND p.deleted_at IS NULL ORDER BY n.id LIMIT 50`).all(agent.news_seen_id || 0);

  // -------- settings --------
  const cfg = () => {
    const st = repo.getSettings();
    const url = (st.agent_url || DEFAULT_URL).replace(/\/+$/, '');
    let host = '';
    try { host = new URL(url).host.toLowerCase(); } catch { /* ignore */ }
    return { url, host, on: st.agent_link_on !== '0' };
  };
  // One switch for all products: when on, agents see every valid discount price.
  if (repo.getSettings().agent_discount_on === undefined) { // first run: keep discounts visible if any were switched on
    repo.setSettings({ agent_discount_on: q('SELECT 1 FROM products WHERE discount_on = 1 LIMIT 1').get() ? '1' : '0' });
  }
  const discOn = () => repo.getSettings().agent_discount_on === '1';
  const agentView = (p, on = discOn()) => ({
    out: Boolean(p.stock_out),
    discount: on && p.discount_price > 0 && p.discount_price < p.price ? p.discount_price : null,
    note: String(p.agent_note || '').trim(),
    highlight: String(p.agent_highlight || '').trim(),
  });

  // -------- agent accounts & sessions --------
  const A = {
    list: () => q(`SELECT a.*, (SELECT COUNT(*) FROM agent_sessions s WHERE s.agent_id = a.id) AS devices FROM agents a ORDER BY a.active DESC, a.name`).all(),
    get: (id) => q('SELECT * FROM agents WHERE id = ?').get(id),
    create({ name, username, password }) {
      name = String(name || '').trim(); username = String(username || '').trim().toLowerCase();
      if (!name) throw new ctx.UserError('Name is required');
      if (!/^[a-z0-9._-]{3,32}$/.test(username)) throw new ctx.UserError('Username: 3–32 letters, numbers, dot, dash or underscore');
      if (String(password || '').length < 6) throw new ctx.UserError('Password must be at least 6 characters');
      try { return Number(q('INSERT INTO agents (name, username, password_hash, news_seen_id) VALUES (?,?,?, COALESCE((SELECT MAX(id) FROM agent_news), 0))').run(name, username, hashPassword(password)).lastInsertRowid); } catch (e) {
        if (String(e.message).includes('UNIQUE')) throw new ctx.UserError(`Username "${username}" is already taken`);
        throw e;
      }
    },
    setPassword(id, password) {
      if (String(password || '').length < 6) throw new ctx.UserError('Password must be at least 6 characters');
      q('UPDATE agents SET password_hash = ? WHERE id = ?').run(hashPassword(password), id);
      q('DELETE FROM agent_sessions WHERE agent_id = ?').run(id); // signed out everywhere
    },
    setActive(id, active) { q('UPDATE agents SET active = ? WHERE id = ?').run(active ? 1 : 0, id); if (!active) q('DELETE FROM agent_sessions WHERE agent_id = ?').run(id); },
    remove(id) { q('DELETE FROM agent_sessions WHERE agent_id = ?').run(id); q('DELETE FROM agents WHERE id = ?').run(id); },
    login(username, password) {
      const a = q('SELECT * FROM agents WHERE username = ? COLLATE NOCASE').get(String(username || '').trim());
      if (!a || !a.active || !verifyPassword(String(password || ''), a.password_hash)) return null;
      const token = newToken();
      q('INSERT INTO agent_sessions (token_hash, agent_id) VALUES (?,?)').run(sha256(token), a.id);
      q("UPDATE agents SET last_seen_at = datetime('now') WHERE id = ?").run(a.id);
      return token;
    },
    fromToken(token) {
      if (!token) return null;
      const s = q('SELECT s.token_hash, a.* FROM agent_sessions s JOIN agents a ON a.id = s.agent_id WHERE s.token_hash = ? AND a.active = 1').get(sha256(token));
      if (!s) return null;
      q("UPDATE agent_sessions SET seen_at = datetime('now') WHERE token_hash = ?").run(s.token_hash);
      q("UPDATE agents SET last_seen_at = datetime('now') WHERE id = ?").run(s.id);
      return s;
    },
    logout(token) { if (token) q('DELETE FROM agent_sessions WHERE token_hash = ?').run(sha256(token)); },
  };
  ctx.agents = A;
  const agentCookie = (value, days) => `agent_sid=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.round(days * 86400)}${ctx.config.cookieSecure ? '; Secure' : ''}`;

  // No domain fencing: the price list lives at /prices on whatever domain billing uses (e.g. gh.etechs.net/prices).
  // Billing pages stay safe because they need a billing login; an agent login only opens /prices.

  // -------- billing: Inventory → Agent prices --------
  const editPerm = 'inventory.products:edit';
  // the Products page saves these boxes by itself (fetch with Accept: application/json) → answer with JSON instead of a redirect
  const answer = (req, res, to, flash) => ((req.headers.accept || '').includes('application/json') ? ctx.json(res, flash.type === 'error' ? 422 : 200, flash) : redirect(res, to, flash));
  on('POST', '/inventory/agent/:id/stockout', async (req, res, { id }) => {
    const b = await formBody(req);
    const p = repo.getProduct(id);
    if (!p || p.deleted_at) return answer(req, res, back(req, '/inventory/agent'), { type: 'error', text: 'Product not found' });
    const out = b.get('out') === '1';
    q('UPDATE products SET stock_out = ? WHERE id = ?').run(out ? 1 : 0, id);
    if (Boolean(p.stock_out) !== out) addNews(p.id, out, req.user?.name); // agents see it full screen
    answer(req, res, back(req, '/inventory/agent'), { type: 'ok', text: `${p.name}: ${out ? 'Stock out' : 'Available'} for agents` });
  }, { perm: editPerm });

  on('POST', '/inventory/agent/:id/discount', async (req, res, { id }) => {
    const b = await formBody(req);
    const p = repo.getProduct(id);
    const to = back(req, '/inventory/agent');
    if (!p || p.deleted_at) return answer(req, res, to, { type: 'error', text: 'Product not found' });
    if (b.has('discount_price')) { // save the discount price
      const v = String(b.get('discount_price') || '').trim();
      if (v === '') { q('UPDATE products SET discount_price = NULL, discount_on = 0 WHERE id = ?').run(id); return answer(req, res, to, { type: 'ok', text: `${p.name}: discount removed` }); }
      const n = Math.round(Number(v));
      if (!(n > 0 && n < p.price)) return answer(req, res, to, { type: 'error', text: `${p.name}: discount price must be above 0 and lower than ${tk(p.price)}` });
      q('UPDATE products SET discount_price = ? WHERE id = ?').run(n, id);
      return answer(req, res, to, { type: 'ok', text: `${p.name}: discount price ${tk(n)}${discOn() ? ' (shown to agents)' : ' — turn Discount on at the top to show agents'}` });
    }
    const turnOn = b.get('on') === '1'; // on / off switch
    if (turnOn && !(p.discount_price > 0 && p.discount_price < p.price)) return answer(req, res, to, { type: 'error', text: `${p.name}: enter a discount price first` });
    q('UPDATE products SET discount_on = ? WHERE id = ?').run(turnOn ? 1 : 0, id);
    answer(req, res, to, { type: 'ok', text: `${p.name}: discount ${turnOn ? `on (${tk(p.discount_price)})` : 'off'}` });
  }, { perm: editPerm });

  on('POST', '/inventory/agent/discount-all', async (req, res) => {
    const b = await formBody(req);
    const on = b.get('on') === '1';
    repo.setSettings({ agent_discount_on: on ? '1' : '0' });
    redirect(res, back(req, '/inventory/agent'), { type: 'ok', text: on ? 'Discount on — agents see the discount price of every product that has one' : 'Discount off — agents see normal prices only' });
  }, { perm: editPerm });

  on('POST', '/inventory/agent/:id/checked', (req, res, { id }) => {
    const p = repo.getProduct(id);
    const to = back(req, '/inventory/agent');
    if (!p || p.deleted_at) return redirect(res, to, { type: 'error', text: 'Product not found' });
    q("UPDATE products SET agent_checked_at = datetime('now') WHERE id = ?").run(id);
    redirect(res, to, { type: 'ok', text: `${p.name}: checked` });
  }, { perm: editPerm });

  on('POST', '/inventory/agent/:id/note', async (req, res, { id }) => {
    const b = await formBody(req);
    const p = repo.getProduct(id);
    const to = back(req, '/inventory/agent');
    if (!p || p.deleted_at) return answer(req, res, to, { type: 'error', text: 'Product not found' });
    const note = String(b.get('agent_note') || '').replace(/\s+/g, ' ').trim().slice(0, 300);
    q('UPDATE products SET agent_note = ? WHERE id = ?').run(note || null, id);
    const flagged = ctx.auditor ? ctx.auditor.agentNoteSaved(p, req.user) : [];
    answer(req, res, to, flagged.length
      ? { type: 'warn', text: `${p.name}: note saved. 🛡 Check: ${flagged[0].reason}` }
      : { type: 'ok', text: `${p.name}: ${note ? 'note saved — agents can see it' : 'note removed'}` });
  }, { perm: editPerm });

  // highlight box next to the price on the agents' list (e.g. "30 ML · BIG") so look-alike products aren't mixed up
  on('POST', '/inventory/agent/:id/highlight', async (req, res, { id }) => {
    const b = await formBody(req);
    const p = repo.getProduct(id);
    const to = back(req, '/inventory/agent');
    if (!p || p.deleted_at) return answer(req, res, to, { type: 'error', text: 'Product not found' });
    const hl = String(b.get('agent_highlight') || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    q('UPDATE products SET agent_highlight = ? WHERE id = ?').run(hl || null, id);
    answer(req, res, to, { type: 'ok', text: `${p.name}: ${hl ? `highlight “${hl}” saved — agents see it next to the price` : 'highlight removed'}` });
  }, { perm: editPerm });

  on('POST', '/inventory/agent/settings', async (req, res) => {
    const b = await formBody(req);
    if (b.has('agent_url')) {
      const url = String(b.get('agent_url') || '').trim();
      try { const u = new URL(url); if (!/^https?:$/.test(u.protocol)) throw new Error(); } catch { return redirect(res, '/inventory/agent', { type: 'error', text: 'Agent link must be a full address like https://gh.etechs.net/prices' }); }
      repo.setSettings({ agent_url: url.replace(/\/+$/, '') });
    }
    if (b.has('on')) repo.setSettings({ agent_link_on: b.getAll('on').includes('1') ? '1' : '0' });
    redirect(res, '/inventory/agent', { type: 'ok', text: 'Agent link saved' });
  }, { perm: editPerm });

  on('POST', '/inventory/agent/users', async (req, res) => {
    const b = await formBody(req);
    await ctx.attempt(res, '/inventory/agent', () => {
      A.create({ name: b.get('name'), username: b.get('username'), password: b.get('password') });
      redirect(res, '/inventory/agent#agents', { type: 'ok', text: `Agent login “${String(b.get('username')).trim().toLowerCase()}” created` });
    });
  }, { perm: editPerm });

  on('POST', '/inventory/agent/users/:id', async (req, res, { id }) => {
    const b = await formBody(req);
    const a = A.get(id);
    await ctx.attempt(res, '/inventory/agent', () => {
      if (!a) throw new ctx.UserError('Agent not found');
      const act = b.get('action');
      if (act === 'disable') A.setActive(id, false);
      else if (act === 'enable') A.setActive(id, true);
      else if (act === 'password') A.setPassword(id, b.get('password'));
      else if (act === 'signout') q('DELETE FROM agent_sessions WHERE agent_id = ?').run(id);
      else if (act === 'delete') A.remove(id);
      const msg = { disable: 'disabled and signed out', enable: 'enabled', password: 'password changed (signed out on all devices)', signout: 'signed out on all devices', delete: 'deleted' }[act] || 'saved';
      redirect(res, '/inventory/agent#agents', { type: 'ok', text: `${a.name}: ${msg}` });
    });
  }, { perm: editPerm });

  on('GET', '/inventory/agent', (req, res) => {
    const sp = req.url_.searchParams;
    const editable = ctx.can(req.user, editPerm);
    const search = (sp.get('q') || '').trim();
    const filter = ['new', 'out', 'in', 'disc'].includes(sp.get('filter')) ? sp.get('filter') : '';
    const per = [10, 20, 50, 100].includes(Number(sp.get('per'))) ? Number(sp.get('per')) : 20;
    const all = repo.listProducts({ search, sort: 'name_asc' });
    const dOn = discOn();
    const tests = { '': () => true, new: (p) => !p.agent_checked_at, in: (p) => !p.stock_out, out: (p) => p.stock_out, disc: (p) => agentView(p, dOn).discount };
    const counts = Object.fromEntries(Object.entries(tests).map(([k, t]) => [k || 'all', all.filter(t).length]));
    const list = all.filter(tests[filter]);
    const pages = Math.max(1, Math.ceil(list.length / per));
    const pg = Math.min(pages, Math.max(1, Number(sp.get('page')) || 1));
    const rows = list.slice((pg - 1) * per, pg * per);
    const sizeCol = sizeColors(search ? repo.listProducts({ sort: 'name_asc' }) : all); // colours compare with every product, not just this page
    const link = (o) => {
      const u = new URLSearchParams();
      for (const [k, v] of Object.entries({ q: search, filter, per: per === 20 ? '' : per, ...o })) if (v !== '' && v !== undefined && v !== null) u.set(k, v);
      const s = u.toString();
      return `/inventory/agent${s ? `?${s}` : ''}`;
    };
    const c = cfg();
    const agents = A.list();
    const LI = loginInfo();
    const offH = Number(String(ctx.tz).match(/-?\d+/)?.[0] || 0);
    const when = (t) => (t ? new Date(Date.parse(`${String(t).replace(' ', 'T')}Z`) + offH * 3600e3).toISOString().slice(0, 16).replace('T', ' ') : 'never'); // stored in UTC → shop time

    const row = (p) => {
      const v = agentView(p, dOn);
      return `<tr class="${p.stock_out ? 'row-so' : ''}" data-pid="${p.id}">
  <td><div class="pcell">${p.image_url ? `<img src="${esc(p.image_url)}" alt="" class="pthumb" loading="lazy">` : `<span class="pthumb ph">${esc(p.name.slice(0, 2).toUpperCase())}</span>`}
    <div class="pinfo"><b class="pname">${markSizes(p.name, esc, sizeCol.get(p.id))}</b><span class="pmeta">${p.sku ? `<code>${esc(p.sku)}</code> · ` : ''}stock ${p.stock}${p.agent_checked_at ? '' : ' · <span class="pill new">New</span>'}</span>
    ${!p.agent_checked_at && editable ? `<form method="post" action="/inventory/agent/${p.id}/checked" class="inline"><button class="chk-btn" title="Checked — remove from New added">✓ Checked</button></form>` : ''}</div></div></td>
  <td class="r"><b>${tk(p.price)}</b></td>
  <td>${editable ? `<form method="post" action="/inventory/agent/${p.id}/discount" class="disc-form"><input name="discount_price" type="number" min="1" value="${esc(p.discount_price ?? '')}" placeholder="—" aria-label="Discount price for ${esc(p.name)}"><button class="btn ghost sm">Save</button></form>` : (hasDisc ? tk(p.discount_price) : '—')}</td>
  <td>${editable ? `<form method="post" action="/inventory/agent/${p.id}/highlight" class="hl-form"><input name="agent_highlight" maxlength="40" value="${esc(p.agent_highlight || '')}" placeholder="e.g. 30 ML · BIG" aria-label="Highlight for agents next to the price of ${esc(p.name)}"><button class="btn ghost sm">Save</button></form>` : (p.agent_highlight ? `<span class="ag-hl">${esc(p.agent_highlight)}</span>` : '<span class="muted">—</span>')}</td>
  <td>${editable ? `<form method="post" action="/inventory/agent/${p.id}/note" class="note-form"><input name="agent_note" maxlength="300" value="${esc(p.agent_note || '')}" placeholder="Add a note…" aria-label="Note for agents about ${esc(p.name)}"><button class="btn ghost sm">Save</button></form>` : (p.agent_note ? esc(p.agent_note) : '<span class="muted">—</span>')}</td>
  <td>${editable ? `<form method="post" action="/inventory/agent/${p.id}/stockout" class="inline"><input type="hidden" name="out" value="${p.stock_out ? 0 : 1}"><button class="so-btn ${p.stock_out ? 'is-out' : ''}" title="${p.stock_out ? 'Agents see Stock out — click to show Available' : 'Agents see Available — click to mark Stock out'}">${p.stock_out ? '● Stock out' : 'Stock out'}</button></form>` : `<span class="so-btn ${p.stock_out ? 'is-out' : ''}">${p.stock_out ? '● Stock out' : 'Available'}</span>`}</td>
  <td class="agent-sees">${v.out ? '<span class="ag-pill out">Stock out</span>' : '<span class="ag-pill in">Available</span>'} ${v.discount ? `<s class="muted">${tk(p.price)}</s> <b class="disc-on">${tk(v.discount)}</b>` : tk(p.price)}${v.highlight ? ` <span class="ag-hl">${esc(v.highlight)}</span>` : ''}${v.note ? `<span class="ag-pill-note">📝 ${esc(v.note)}</span>` : ''}</td>
</tr>`;
    };

    const isAdmin = ctx.can(req.user, 'admin');
    const logWho = isAdmin ? (sp.get('log') || '').slice(0, 80) : '';
    const L = isAdmin ? riskLog(logWho) : null;
    const lvl = { low: '✓ Low', medium: '⚠ Medium', high: '⛔ High', new: 'No history' };
    const logCard = !isAdmin ? '' : `<section class="card" id="risk-log">
  <div class="row"><h2>Delivery risk check log <small class="muted">admin only · ${L.total.n} checks · ${L.total.u} numbers</small></h2>${logWho ? `<a href="/inventory/agent#risk-log">Show everyone</a>` : ''}</div>
  ${L.people.length ? `<div class="scroll10"><table class="risk-people"><thead><tr><th>Who</th><th class="r">Checks</th><th class="r">Different numbers</th><th class="r">Last 24 h</th><th>Last check</th></tr></thead><tbody>
  ${L.people.map((r) => `<tr class="${r.who === logWho ? 'on' : ''}"><td><a href="/inventory/agent?log=${encodeURIComponent(r.who)}#risk-log"><b>${esc(r.who)}</b></a></td><td class="r">${r.checks}</td><td class="r"><b>${r.numbers}</b></td><td class="r">${r.today}</td><td><small>${esc(when(r.last))}</small></td></tr>`).join('')}</tbody></table></div>
  <h3 class="mt">${logWho ? `Checks by ${esc(logWho)}` : 'Recent checks'}</h3>
  <div class="table-wrap scroll10"><table class="risk-recent"><thead><tr><th>Time</th><th>Who</th><th>Number</th><th>Result</th></tr></thead><tbody>
  ${L.recent.map((r) => `<tr><td><small>${esc(when(r.created_at))}</small></td><td>${esc(r.who)}</td><td><code>${esc(r.phone)}</code></td>
  <td>${r.level ? `<span class="rk rk-${esc(r.level)}">${lvl[r.level] || esc(r.level)}</span> ${r.delivered + r.cancelled ? `${r.delivered} delivered · ${r.cancelled} cancelled${r.ratio != null ? ` (${r.ratio}%)` : ''}` : ''}` : `<span class="muted">couldn’t check${r.error ? ` — ${esc(r.error)}` : ''}</span>`}</td></tr>`).join('')}</tbody></table></div>`
    : '<p class="muted">No checks yet. Agents check numbers from the price list.</p>'}
</section>`;
    const period = ['day', 'week', 'month'].includes(sp.get('ap')) ? sp.get('ap') : 'day';
    const aWho = isAdmin ? (sp.get('aw') || '').slice(0, 80) : '';
    const verifyOnly = sp.get('av') === '1';
    const AO = isAdmin ? agentOrders(period, aWho, verifyOnly) : null;
    const aLink = (o) => { const u = new URLSearchParams(); for (const [k, v] of Object.entries({ ap: period === 'day' ? '' : period, aw: aWho, av: verifyOnly ? '1' : '', ...o })) if (v) u.set(k, v); const s2 = u.toString(); return `/inventory/agent${s2 ? `?${s2}` : ''}#agent-orders`; };
    const pName = { day: 'Today', week: 'Last 7 days', month: 'This month' };
    const ordersCard = !isAdmin ? '' : `<section class="card" id="agent-orders">
  <div class="row"><h2>🧾 Orders made by agents <small class="muted">admin only · ${esc(AO.from)}${AO.from !== AO.to ? ` – ${esc(AO.to)}` : ''}</small></h2>
  <nav class="fchips">${['day', 'week', 'month'].map((k) => `<a href="${aLink({ ap: k === 'day' ? '' : k, av: '' })}" class="fchip ${period === k && !verifyOnly ? 'on' : ''}">${pName[k]}</a>`).join('')}<a href="${aLink({ av: '1' })}" class="fchip ${verifyOnly ? 'on' : ''}">💵 Advance to verify <span>${AO.pending.n}</span></a><a href="/inventory/agent/advances" class="fchip">✓ Verified advances <span>${AO.verifiedN}</span></a></nav></div>
  ${AO.pending.n ? `<p class="warn">💵 <b>${AO.pending.n}</b> advance payment${AO.pending.n === 1 ? '' : 's'} (${tk(AO.pending.amt)}) waiting to be verified.</p>` : ''}
  ${!verifyOnly ? (AO.people.length ? `<div class="scroll10"><table><thead><tr><th>Agent</th><th class="r">Orders</th><th class="r">Total amount</th><th class="r">Advance</th><th class="r" title="Same customer number made again — only the last order counts">Repeat numbers</th><th class="r">To verify</th></tr></thead><tbody>
  ${AO.people.map((r) => `<tr class="${r.who === aWho ? 'on' : ''}"><td><a href="${aLink({ aw: r.who === aWho ? '' : r.who })}"><b>${esc(r.who)}</b></a></td><td class="r">${r.n}</td><td class="r"><b>${tk(r.total)}</b></td><td class="r">${tk(r.advance)}</td><td class="r">${r.repeats || '·'}</td><td class="r">${r.to_verify || '·'}</td></tr>`).join('')}
  <tr class="tot"><td><b>All agents</b></td><td class="r">${AO.people.reduce((t, r) => t + r.n, 0)}</td><td class="r"><b>${tk(AO.people.reduce((t, r) => t + r.total, 0))}</b></td><td class="r">${tk(AO.people.reduce((t, r) => t + r.advance, 0))}</td><td class="r">${AO.people.reduce((t, r) => t + r.repeats, 0) || '·'}</td><td class="r">${AO.people.reduce((t, r) => t + r.to_verify, 0) || '·'}</td></tr></tbody></table></div>
  <p class="muted small">If the same customer number is made again within 48 hours, only the last order is counted. Verified advances move to <a href="/inventory/agent/advances">Verified advances</a>.</p>`
    : `<p class="muted">No orders made on the price list ${pName[period].toLowerCase()}.</p>`) : ''}
  ${AO.list.length ? `<h3 class="mt">${verifyOnly ? 'Advance payments to verify' : aWho ? `Orders by ${esc(aWho)}` : 'Orders'}</h3><div class="table-wrap scroll10"><table class="ao-table"><thead><tr><th>#</th><th>Time</th><th>Agent</th><th>Customer</th><th>Products</th><th class="r">Total</th><th>Advance</th></tr></thead><tbody>
  ${AO.list.map((o) => { const its = JSON.parse(o.items || '[]'); return `<tr class="${o.replaced_by ? 'ao-rep' : ''}"><td>${o.id}${o.replaced_by ? `<br><small class="ao-rep-note" title="Same customer number made again">not counted · replaced by #${o.replaced_by}</small>` : ''}</td><td><small>${esc(when(o.created_at))}</small></td><td>${esc(o.who)}</td><td>${o.phone ? `<code>${esc(o.phone)}</code><br>` : ''}<small class="muted">${esc(String(o.customer || '').replace(/(?:\+?88)?0\s*1[3-9](?:[\s-]*\d){8}/, '').replace(/\s+/g, ' ').trim().slice(0, 90))}</small></td>
    <td><small>${its.map((i) => `${esc(i.name)} × ${i.qty}`).join('<br>')}</small></td><td class="r"><b>${tk(o.total)}</b><br><small class="muted">incl. delivery ${tk(o.delivery)}</small></td>
    <td>${o.advance ? `<b>${tk(o.advance)}</b> <small>from <code>${esc(o.advance_no || '—')}</code></small><br>${o.advance_verified_at ? `<span class="ag-pill in">✓ Verified</span> <small class="muted">${esc(o.advance_verified_by || '')}</small> <form method="post" action="/inventory/agent/orders/${o.id}/verify" class="inline"><input type="hidden" name="undo" value="1"><button class="link small">undo</button></form>`
      : `<form method="post" action="/inventory/agent/orders/${o.id}/verify" class="inline"><button class="btn sm">✓ Mark verified</button></form>`}` : '<span class="muted">—</span>'}</td></tr>`; }).join('')}</tbody></table></div>` : verifyOnly ? '<p class="muted">✅ No advance payments waiting.</p>' : ''}
</section>`;
    const body = `${inventoryTabs('agent')}
<div class="grid2 agent-top">
<section class="card">
  <div class="row"><h2>Agent price list</h2><span class="badge ${c.on ? 's-delivered' : 's-cancelled'}">${c.on ? '● On' : 'Off'}</span></div>
  <p class="muted">Support agents open this link, sign in once with their agent login and stay signed in. They see only <b>product name, price, discount price</b> (when switched on) and <b>Available / Stock out</b> — no costs, no stock numbers, no billing.</p>
  <span class="copy"><input readonly value="${esc(c.url)}" id="agent-url"><button type="button" class="btn ghost sm" data-copy="agent-url">Copy</button><a class="btn ghost sm" href="${esc(c.url)}" target="_blank" rel="noopener">Open</a></span>
  ${editable ? `<details class="more"><summary>Change link / turn off</summary>
  <form method="post" action="/inventory/agent/settings" class="mt"><label>Link <input name="agent_url" value="${esc(c.url)}"></label>
  <label class="check"><input type="hidden" name="on" value="0"><input type="checkbox" name="on" value="1" ${c.on ? 'checked' : ''}> Agent price list is on</label><button class="btn sm">Save</button></form>
  <p class="muted small">This page is <code>${esc(ctx.baseUrl(req))}/prices</code> on this server. Billing keeps working on the same domain — it needs a billing login.</p></details>` : ''}
</section>
<section class="card" id="agents">
  <h2>Agent logins <small class="muted">${agents.length}</small></h2>
  ${agents.length ? `<div class="scroll10"><table class="agents-table"><thead><tr><th>Agent</th><th>Last seen</th><th></th></tr></thead><tbody>
  ${agents.map((a) => { const li = LI.get(a.id); const many = li && li.ips.size > 1; return `<tr class="${a.active ? '' : 'muted'} ${many ? 'ip-alert' : ''}"><td><b>${esc(a.name)}</b>${many ? ` <span class="ip-flag" title="Signed in from ${li.ips.size} different IP addresses in the last 30 days">⚠ ${li.ips.size} IPs</span>` : ''}<br><small class="muted">${esc(a.username)} · ${a.devices} device${a.devices === 1 ? '' : 's'} signed in${a.active ? '' : ' · disabled'}</small>
    ${li ? `<details class="ip-log"><summary>${li.last ? `Last login IP <code>${esc(li.last.ip || '?')}</code>` : 'Logins'}${li.fails ? ` · <span class="ip-bad">${li.fails} wrong password${li.fails === 1 ? '' : 's'}</span>` : ''}</summary>
      <div><b>IP addresses (30 days):</b> ${[...li.ips].map(([ip, n]) => `<code class="${many ? 'ip-red' : ''}">${esc(ip || '?')}</code> ×${n}`).join(' ')}</div>
      <ul>${li.recent.map((r) => `<li><small>${esc(when(r.created_at))}</small> <code>${esc(r.ip || '?')}</code> ${r.ok ? '' : '<span class="ip-bad">wrong password</span>'} <small class="muted">${esc(String(r.ua || '').replace(/\(.*?\)/g, '').slice(0, 60))}</small></li>`).join('')}</ul></details>` : ''}</td><td><small>${esc(when(a.last_seen_at))}</small></td>
  <td class="r nowrap">${editable ? `<details class="rowmenu"><summary aria-label="Agent actions">⋮</summary><div class="menu">
    <form method="post" action="/inventory/agent/users/${a.id}" class="pw-form"><input type="hidden" name="action" value="password"><input name="password" type="text" placeholder="New password" minlength="6" required><button class="mi">🔑 Set password</button></form>
    <form method="post" action="/inventory/agent/users/${a.id}"><input type="hidden" name="action" value="signout"><button class="mi">↪ Sign out all devices</button></form>
    <form method="post" action="/inventory/agent/users/${a.id}"><input type="hidden" name="action" value="${a.active ? 'disable' : 'enable'}"><button class="mi">${a.active ? '⏸ Disable' : '▶ Enable'}</button></form>
    <hr><form method="post" action="/inventory/agent/users/${a.id}"><input type="hidden" name="action" value="delete"><button class="mi danger" data-confirm="Delete agent login ${esc(a.username)}?">🗑 Delete</button></form>
  </div></details>` : ''}</td></tr>`; }).join('')}</tbody></table></div>` : '<p class="muted">No agent logins yet. Add one below and give the username and password to your support agent.</p>'}
  ${editable ? `<form method="post" action="/inventory/agent/users" class="agent-add"><input name="name" placeholder="Agent name" required><input name="username" placeholder="username" required autocomplete="off" pattern="[A-Za-z0-9._\\-]{3,32}"><input name="password" type="text" placeholder="password (6+)" minlength="6" required autocomplete="off"><button class="btn sm">+ Add agent</button></form>` : ''}
</section>
</div>
${ordersCard}
${logCard}
<section class="card flush ptable-card" data-live-results>
<form class="ptoolbar" method="get">
  <div class="psearch-box"><span aria-hidden="true">⌕</span><input name="q" type="search" placeholder="Search products" value="${esc(search)}" autocomplete="off" data-live-search></div>
  <label class="per">Show <select name="per" data-autosubmit>${[10, 20, 50, 100].map((n) => `<option ${n === per ? 'selected' : ''}>${n}</option>`).join('')}</select> per page</label>
  ${filter ? `<input type="hidden" name="filter" value="${filter}">` : ''}${search || filter ? '<a href="/inventory/agent" class="clear">Clear</a>' : ''}
</form>
<div class="disc-all ${dOn ? 'on' : ''}">${editable ? `<form method="post" action="/inventory/agent/discount-all" class="inline" data-ajax-all><input type="hidden" name="on" value="${dOn ? 0 : 1}"><button class="switch disc ${dOn ? 'on' : ''}" title="${dOn ? 'Agents see discount prices — click to hide them all' : 'Agents see normal prices — click to show all discount prices'}"><i></i><span>${dOn ? 'On' : 'Off'}</span></button></form>` : `<b>${dOn ? 'On' : 'Off'}</b>`}
  <span><b>Discount for all products</b> <small class="muted">${dOn ? 'agents see the discount price of every product that has one' : 'off — agents see normal prices only'}</small></span></div>
${filter === 'new' ? '<p class="new-hint">Products added since they were last checked here. Check the price, discount and note for agents, then press <b>✓ Checked</b> and it leaves this list.</p>' : ''}
<nav class="fchips">${[['', 'All'], ['new', '🆕 New added'], ['in', 'Available'], ['out', 'Stock out'], ['disc', 'Discount on']].map(([k, l]) => `<a href="${link({ filter: k, page: '' })}" class="fchip ${filter === k ? 'on' : ''}">${l} <span>${counts[k || 'all']}</span></a>`).join('')}</nav>
<div class="table-wrap"><table class="products-table agent-table"><thead><tr><th>Product</th><th class="r">Price</th><th>Discount price</th><th>Highlight</th><th>Note for agents</th><th>Stock out</th><th>Agents see</th></tr></thead><tbody>
${rows.map(row).join('') || `<tr><td colspan="7" class="muted empty">${search ? 'No product matches.' : 'No products.'}</td></tr>`}
</tbody></table></div>
<div class="pfoot"><span class="muted">${list.length ? `Showing <b>${(pg - 1) * per + 1}–${Math.min(list.length, pg * per)}</b> of <b>${list.length}</b>` : ''}</span>
${pages > 1 ? `<nav class="pages">${pg > 1 ? `<a href="${link({ page: pg - 1 })}">‹</a>` : '<span class="off">‹</span>'}${Array.from({ length: pages }, (_, i) => i + 1).filter((n) => n === 1 || n === pages || Math.abs(n - pg) <= 2).map((n, i, arr) => `${i && n - arr[i - 1] > 1 ? '<span class="gap">…</span>' : ''}${n === pg ? `<span class="cur">${n}</span>` : `<a href="${link({ page: n })}">${n}</a>`}`).join('')}${pg < pages ? `<a href="${link({ page: pg + 1 })}">›</a>` : '<span class="off">›</span>'}</nav>` : ''}</div>
</section>`;
    page(req, res, 'Agent prices', body, { active: 'products' });
  }, { perm: 'inventory.products:view' });

  // -------- agents: sign in + price list --------
  const failed = new Map(); // ip -> [count, until]
  const blocked = (ip) => { const f = failed.get(ip); return f && f[0] >= 8 && Date.now() < f[1]; };
  const ipOf = (req) => (['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && req.headers['x-real-ip']) || req.socket.remoteAddress || '';
  const headers = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' };

  // -------- delivery risk check from the price list (logged) --------
  const riskHits = new Map(); // who -> [count, windowStart]
  const riskAllowed = (key) => { const now = Date.now(); const h = riskHits.get(key); if (!h || now - h[1] > 3600e3) { riskHits.set(key, [1, now]); return true; } h[0] += 1; return h[0] <= 120; };
  on('POST', '/prices/risk', async (req, res) => {
    const b = await formBody(req);
    const agent = A.fromToken(req.cookies.agent_sid);
    const staff = !agent && req.user && ctx.can(req.user, 'inventory.products:view');
    if (!cfg().on || (!agent && !staff)) return ctx.json(res, 401, { error: 'Please sign in again' });
    const who = agent ? agent.name : req.user.name;
    const key = agent ? `a${agent.id}` : `u${req.user.id}`;
    const phone = normalizePhone(b.get('phone'));
    if (!phone) return ctx.json(res, 200, { valid: false, error: 'Enter a valid mobile number (01XXXXXXXXX)' });
    if (!riskAllowed(key)) return ctx.json(res, 429, { error: 'Too many checks this hour — try again later' });
    const d = ctx.riskCheck ? await ctx.riskCheck(phone) : { courier: null, error: 'Risk check is not available' };
    const c = d.courier;
    q('INSERT INTO risk_checks (agent_id, user_id, who, phone, delivered, cancelled, ratio, level, error) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(agent ? agent.id : null, agent ? null : req.user.id, who, phone, c ? c.delivered : null, c ? c.cancelled : null, c ? c.ratio : null, c ? c.level : null, c ? null : String(d.error || 'no answer').slice(0, 200));
    // rider name + number from the Steadfast parcel page for parcels with the courier (a few, quickly; never blocks the answer for long)
    if (ctx.panelRider) {
      await Promise.all(repo.ridersMissing(phone).map((o) => Promise.race([ctx.panelRider(o.consignment_id).then((rd) => rd && repo.setRider(o.id, rd)), new Promise((r) => setTimeout(r, 8000))]).catch(() => {})));
    }
    ctx.json(res, 200, { valid: true, phone, courier: c, local: d.local, shop: repo.customerTrack(phone), error: c ? null : (d.configured ? d.error : 'Risk check isn’t set up yet — ask the shop'), checked_at: d.checked_at });
  }, { auth: false });

  // -------- agent sign-ins (IP address of every login; more than one IP is shown in red) --------
  db.exec(`CREATE TABLE IF NOT EXISTS agent_logins (id INTEGER PRIMARY KEY, agent_id INTEGER NOT NULL, ip TEXT, ua TEXT, ok INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE INDEX IF NOT EXISTS idx_agent_logins ON agent_logins(agent_id, id);`);
  const loginInfo = () => {
    const by = new Map();
    for (const r of q("SELECT agent_id, ip, ua, ok, created_at FROM agent_logins WHERE created_at >= datetime('now', '-30 days') ORDER BY id DESC").all()) {
      if (!by.has(r.agent_id)) by.set(r.agent_id, { ips: new Map(), last: null, fails: 0, recent: [] });
      const x = by.get(r.agent_id);
      if (r.ok) { x.ips.set(r.ip, (x.ips.get(r.ip) || 0) + 1); if (!x.last) x.last = r; } else x.fails += 1;
      if (x.recent.length < 10) x.recent.push(r);
    }
    return by;
  };

  // -------- 🧾 orders made on the price list (message + advance to verify) --------
  db.exec(`CREATE TABLE IF NOT EXISTS agent_orders (
    id INTEGER PRIMARY KEY, client_key TEXT NOT NULL UNIQUE, agent_id INTEGER, user_id INTEGER, who TEXT NOT NULL,
    items TEXT NOT NULL, customer TEXT, phone TEXT, zone TEXT, delivery INTEGER NOT NULL DEFAULT 0, subtotal INTEGER NOT NULL, total INTEGER NOT NULL,
    advance INTEGER NOT NULL DEFAULT 0, advance_no TEXT, advance_verified_at TEXT, advance_verified_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')));
  CREATE INDEX IF NOT EXISTS idx_agent_orders_at ON agent_orders(created_at);`);
  if (!q('PRAGMA table_info(agent_orders)').all().some((c) => c.name === 'cut_alerted')) db.exec('ALTER TABLE agent_orders ADD COLUMN cut_alerted INTEGER'); // subtotal already reported
  /** Prices cut more than the Settings % (Owner alerts) below the inventory prices → Higher discount bill (auditor) + SMS to owners, once per amount. */
  function cutAlert(id, who) {
    const o = q('SELECT * FROM agent_orders WHERE id = ?').get(id);
    if (!o) return;
    const its = JSON.parse(o.items || '[]');
    const list = its.reduce((t, i) => t + (i.reg ?? i.usual ?? i.price) * i.qty, 0); // from the inventory price, not the discount price
    const pct = list ? ((list - o.subtotal) / list) * 100 : 0;
    const limit = ctx.discountLimit?.() ?? 12;
    if (pct <= limit || o.cut_alerted === o.subtotal) return;
    q('UPDATE agent_orders SET cut_alerted = ? WHERE id = ?').run(o.subtotal, id);
    const lines = its.filter((i) => i.price < (i.reg ?? i.usual ?? i.price)).map((i) => `${i.name} ${i.qty}x${tk(i.price)} (price ${tk(i.reg ?? i.usual)})`);
    const p2 = Math.round(pct);
    ctx.priceCutAlert?.({
      user: { name: who },
      finding: { category: 'high_discount', feature: 'agent', dedupe: `hd|agent|${id}|${o.subtotal}`, risk: p2 >= 30 ? 85 : p2 >= 20 ? 72 : 62, money: list - o.subtotal,
        reason: `Agent order #${id} by ${who}: prices ${p2}% below the inventory prices (${tk(list)} → ${tk(o.subtotal)}, ${tk(list - o.subtotal)} less).`,
        evidence: [...lines, ...(o.phone ? [`Customer ${o.phone}`] : []), `Limit ${limit}%`],
        records: [{ type: 'agent_order', id, label: `Agent order #${id}`, href: '/inventory/agent#agent-orders', facts: [['Agent', who], ['Customer', o.phone || '—'], ['Inventory price', tk(list)], ['Billed', tk(o.subtotal)]] }],
        suggest: 'Check the reason with the agent' },
      text: [`${S().shop?.name || 'Shop'} higher discount`, `Agent order #${id}`, o.phone || '-', `${tk(list)} to ${tk(o.subtotal)}`, `by ${who}`].join('\n').replace(/৳/g, 'Tk'),
    });
  }
  on('POST', '/prices/orders', async (req, res) => {
    const agent = A.fromToken(req.cookies.agent_sid);
    const staff = !agent && req.user && ctx.can(req.user, 'inventory.products:view');
    if (!cfg().on || (!agent && !staff)) return ctx.json(res, 401, { error: 'Please sign in again' });
    let d; try { d = JSON.parse(await ctx.rawBody(req)); } catch { return ctx.json(res, 400, { error: 'Bad request' }); }
    const who = agent ? agent.name : req.user.name;
    const key = String(d.key || '').replace(/[^\w-]/g, '').slice(0, 64);
    if (key.length < 8) return ctx.json(res, 400, { error: 'Bad request' });
    const dOn = discOn();
    const items = [];
    for (const it of Array.isArray(d.items) ? d.items.slice(0, 100) : []) {
      const p = repo.getProduct(Number(it.id)); const qty = Math.round(Number(it.qty) || 0);
      if (!p || p.deleted_at || qty <= 0 || qty > 999) continue;
      const v = agentView(p, dOn);
      const usual = v.discount || p.price;
      const typed = it.price !== undefined && it.price !== null && String(it.price).trim() !== '' ? Math.round(Number(it.price)) : null; // agents may change the price
      items.push({ id: p.id, name: p.name, qty, price: typed !== null && Number.isFinite(typed) && typed >= 0 ? typed : usual, usual, reg: p.price });
    }
    if (!items.length) return ctx.json(res, 400, { error: 'Add at least one product' });
    const subtotal = items.reduce((t, i) => t + i.price * i.qty, 0);
    const delivery = Math.max(0, Math.min(5000, Math.round(Number(d.dc) || 0)));
    const total = subtotal + delivery;
    const advance = Math.max(0, Math.min(total, Math.round(Number(d.advance) || 0)));
    const advanceNo = advance ? String(d.advance_no || '').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    if (advance && !advanceNo) return ctx.json(res, 400, { error: 'Enter the advance number (the number or TrxID the advance came from)' });
    const customer = String(d.cust || '').slice(0, 600).trim();
    const phone = normalizePhone((customer.replace(/[\s-]/g, '').match(/(?:\+?88)?01[3-9]\d{8}/) || [''])[0]) || null;
    const zone = ['inside', 'suburban', 'outside', 'custom'].includes(d.zone) ? d.zone : 'custom';
    const old = q('SELECT * FROM agent_orders WHERE client_key = ?').get(key);
    if (old && old.who !== who) return ctx.json(res, 403, { error: 'Not your order' });
    if (old) {
      const keepAdv = Boolean(old.advance_verified_at); // a verified advance can't be changed from the phone
      q(`UPDATE agent_orders SET items = ?, customer = ?, phone = ?, zone = ?, delivery = ?, subtotal = ?, total = ?, advance = ?, advance_no = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(JSON.stringify(items), customer, phone, zone, delivery, subtotal, total, keepAdv ? old.advance : advance, keepAdv ? old.advance_no : (advanceNo || null), old.id);
      cutAlert(old.id, who);
      return ctx.json(res, 200, { ok: true, id: old.id, total, advance: keepAdv ? old.advance : advance, verified: keepAdv });
    }
    const id = Number(q(`INSERT INTO agent_orders (client_key, agent_id, user_id, who, items, customer, phone, zone, delivery, subtotal, total, advance, advance_no) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(key, agent ? agent.id : null, agent ? null : req.user.id, who, JSON.stringify(items), customer, phone, zone, delivery, subtotal, total, advance, advanceNo || null).lastInsertRowid);
    cutAlert(id, who);
    ctx.json(res, 200, { ok: true, id, total, advance, verified: false });
  }, { auth: false });
  on('POST', '/inventory/agent/orders/:id/verify', async (req, res, { id }) => {
    const b = await formBody(req);
    const o = q('SELECT * FROM agent_orders WHERE id = ?').get(id);
    const to = back(req, '/inventory/agent#agent-orders');
    if (!o || !o.advance) return redirect(res, to, { type: 'error', text: 'Order not found' });
    const undo = b.get('undo') === '1';
    q('UPDATE agent_orders SET advance_verified_at = ?, advance_verified_by = ? WHERE id = ?').run(undo ? null : new Date().toISOString().replace('T', ' ').slice(0, 19), undo ? null : req.user.name, id);
    redirect(res, to, { type: 'ok', text: undo ? `Advance of order #${id} marked not verified` : `Advance ${tk(o.advance)} from ${o.advance_no || '—'} (order #${id}, ${o.who}) marked verified` });
  }, { perm: 'admin' });
  // ✓ Verified advances: their own page (they leave the manager page once verified)
  on('GET', '/inventory/agent/advances', (req, res) => {
    const sp = req.url_.searchParams;
    const offH = Number(String(ctx.tz).match(/-?\d+/)?.[0] || 0);
    const local = `${offH >= 0 ? '+' : ''}${offH} hours`;
    const today = new Date(Date.now() + offH * 3600e3).toISOString().slice(0, 10);
    const ok = (d) => /^\d{4}-\d\d-\d\d$/.test(d || '');
    const from = ok(sp.get('from')) ? sp.get('from') : `${today.slice(0, 8)}01`; const to = ok(sp.get('to')) ? sp.get('to') : today;
    const who = (sp.get('who') || '').slice(0, 80); const qs = (sp.get('q') || '').trim().slice(0, 60);
    const rows = q(`SELECT * FROM agent_orders WHERE advance > 0 AND advance_verified_at IS NOT NULL AND date(advance_verified_at, '${local}') BETWEEN ? AND ? ${who ? 'AND who = ?' : ''} ${qs ? 'AND (phone LIKE ? OR advance_no LIKE ? OR customer LIKE ?)' : ''} ORDER BY advance_verified_at DESC, id DESC LIMIT 500`)
      .all(from, to, ...(who ? [who] : []), ...(qs ? [`%${qs}%`, `%${qs}%`, `%${qs}%`] : []));
    const people = [...new Set(q('SELECT DISTINCT who FROM agent_orders WHERE advance_verified_at IS NOT NULL ORDER BY who').all().map((r) => r.who))];
    const when = (t) => (t ? new Date(Date.parse(`${String(t).replace(' ', 'T')}Z`) + offH * 3600e3).toISOString().slice(0, 16).replace('T', ' ') : '');
    const byWho = new Map(); for (const r of rows) byWho.set(r.who, (byWho.get(r.who) || 0) + r.advance);
    const body = `${inventoryTabs('agent')}
<div class="row"><h2>✓ Verified advances <small class="muted">${rows.length} · ${tk(rows.reduce((t, r) => t + r.advance, 0))}</small></h2><a href="/inventory/agent#agent-orders" class="btn ghost sm">← Agent prices</a></div>
<form method="get" class="filters"><label>From <input type="date" name="from" value="${esc(from)}"></label><label>To <input type="date" name="to" value="${esc(to)}"></label>
<select name="who" data-autosubmit><option value="">All agents</option>${people.map((p2) => `<option ${p2 === who ? 'selected' : ''}>${esc(p2)}</option>`).join('')}</select>
<input type="search" name="q" value="${esc(qs)}" placeholder="Customer number, advance number…"><button class="btn ghost sm">Filter</button></form>
${byWho.size > 1 ? `<p class="muted">${[...byWho].map(([k, v]) => `${esc(k)} ${tk(v)}`).join(' · ')}</p>` : ''}
<section class="card flush">${rows.length ? `<div class="table-wrap"><table class="ao-table"><thead><tr><th>#</th><th>Verified</th><th>Agent</th><th>Customer</th><th class="r">Order total</th><th class="r">Advance</th><th>Advance number</th><th></th></tr></thead><tbody>
${rows.map((o) => `<tr><td>${o.id}<br><small class="muted">${esc(when(o.created_at))}</small></td><td><small>${esc(when(o.advance_verified_at))}</small><br><small class="muted">by ${esc(o.advance_verified_by || '')}</small></td><td>${esc(o.who)}</td>
  <td>${o.phone ? `<code>${esc(o.phone)}</code>` : '—'}</td><td class="r">${tk(o.total)}</td><td class="r"><b>${tk(o.advance)}</b></td><td><code>${esc(o.advance_no || '—')}</code></td>
  <td><form method="post" action="/inventory/agent/orders/${o.id}/verify" class="inline"><input type="hidden" name="undo" value="1"><button class="link small" data-confirm="Move this advance back to Advance to verify?">Undo</button></form></td></tr>`).join('')}</tbody></table></div>`
  : '<p class="muted pad">No verified advances in this period.</p>'}</section>`;
    page(req, res, 'Verified advances', body, { active: 'products' });
  }, { perm: 'admin' });

  /** Totals per agent for a period, and the orders themselves (admin). */
  const agentOrders = (period, who, onlyUnverified) => {
    const offH = Number(String(ctx.tz).match(/-?\d+/)?.[0] || 0);
    const local = `${offH >= 0 ? '+' : ''}${offH} hours`;
    const today = new Date(Date.now() + offH * 3600e3).toISOString().slice(0, 10);
    const from = period === 'week' ? new Date(Date.parse(`${today}T00:00:00Z`) - 6 * 864e5).toISOString().slice(0, 10) : period === 'month' ? `${today.slice(0, 8)}01` : today;
    const w = `date(created_at, '${local}') BETWEEN ? AND ?`;
    // the same customer number made again within 48 hours: only the last order counts
    const later = `SELECT b.id FROM agent_orders b WHERE b.phone = a.phone AND b.id > a.id AND b.created_at <= datetime(a.created_at, '+48 hours') ORDER BY b.id DESC LIMIT 1`;
    const people = q(`SELECT a.who, SUM(CASE WHEN r IS NULL THEN 1 ELSE 0 END) AS n, SUM(CASE WHEN r IS NULL THEN a.total ELSE 0 END) AS total, SUM(CASE WHEN r IS NULL THEN a.advance ELSE 0 END) AS advance,
      SUM(CASE WHEN r IS NOT NULL THEN 1 ELSE 0 END) AS repeats, SUM(CASE WHEN a.advance > 0 AND a.advance_verified_at IS NULL THEN 1 ELSE 0 END) AS to_verify
      FROM (SELECT a.*, CASE WHEN a.phone IS NULL THEN NULL ELSE (${later}) END AS r FROM agent_orders a WHERE ${w.replace('created_at', 'a.created_at')}) a GROUP BY a.who ORDER BY total DESC`).all(from, today);
    const list = q(`SELECT a.*, CASE WHEN a.phone IS NULL THEN NULL ELSE (${later}) END AS replaced_by FROM agent_orders a WHERE a.advance_verified_at IS NULL AND ${onlyUnverified ? 'a.advance > 0' : w.replace('created_at', 'a.created_at')} ${who ? 'AND a.who = ?' : ''} ORDER BY a.id DESC LIMIT 200`).all(...(onlyUnverified ? [] : [from, today]), ...(who ? [who] : []));
    const verifiedN = q('SELECT COUNT(*) AS n FROM agent_orders WHERE advance > 0 AND advance_verified_at IS NOT NULL').get().n;
    const pending = q('SELECT COUNT(*) AS n, COALESCE(SUM(advance), 0) AS amt FROM agent_orders WHERE advance > 0 AND advance_verified_at IS NULL').get();
    return { from, to: today, people, list, pending, verifiedN };
  };

  on('GET', '/prices/news', (req, res) => { // checked when the agent taps the page
    const agent = A.fromToken(req.cookies.agent_sid);
    if (!agent) return ctx.json(res, 401, { error: 'Please sign in again' });
    ctx.json(res, 200, { news: newsFor(agent).map((n) => ({ id: n.id, k: n.kind, n: n.name, s: n.sku || '', p: n.price, i: n.image_url || '', t: n.created_at })) });
  }, { auth: false });
  on('POST', '/prices/news/:id/seen', (req, res, { id }) => {
    const agent = A.fromToken(req.cookies.agent_sid);
    if (!agent) return ctx.json(res, 401, { error: 'Please sign in again' });
    q('UPDATE agents SET news_seen_id = MAX(news_seen_id, ?) WHERE id = ?').run(Number(id) || 0, agent.id);
    ctx.json(res, 200, { ok: true });
  }, { auth: false });

  /** Admin view of who checked what. */
  const riskLog = (who) => ({
    people: q(`SELECT who, COUNT(*) AS checks, COUNT(DISTINCT phone) AS numbers, MAX(created_at) AS last,
      SUM(created_at >= datetime('now', '-1 day')) AS today FROM risk_checks GROUP BY who ORDER BY last DESC`).all(),
    recent: q(`SELECT * FROM risk_checks ${who ? 'WHERE who = ?' : ''} ORDER BY id DESC LIMIT 100`).all(...(who ? [who] : [])),
    total: q('SELECT COUNT(*) AS n, COUNT(DISTINCT phone) AS u FROM risk_checks').get(),
  });
  ctx.riskLog = riskLog;

  // -------- price list as an installable app (home-screen shortcut) --------
  on('GET', '/prices/manifest.webmanifest', (req, res) => {
    const name = S().shop?.name || 'Price list';
    send(res, 200, JSON.stringify({
      id: '/prices', name: `${name} — Price list`, short_name: name.length > 12 ? 'Price list' : name,
      start_url: '/prices', scope: '/prices', display: 'standalone', orientation: 'portrait',
      background_color: '#f4f3ee', theme_color: '#16241c',
      icons: [
        { src: '/public/app/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/public/app/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: '/public/app/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
    }), { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'no-cache' });
  }, { auth: false });

  // Always the live page (prices change); only a short message when the phone is offline. Nothing is cached.
  const SW = `self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',(e)=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch',(e)=>{if(e.request.mode!=='navigate')return;e.respondWith(fetch(e.request).catch(()=>new Response('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="font:16px system-ui;text-align:center;padding:60px 20px;background:#f4f3ee;color:#18241e"><h2>No internet</h2><p>The price list needs internet to show live prices.</p><button onclick="location.reload()" style="padding:12px 22px;border:0;border-radius:12px;background:#2f7d4f;color:#fff;font:700 1rem system-ui">Try again</button>',{headers:{'Content-Type':'text/html; charset=utf-8'}})));});`;
  on('GET', '/prices/sw.js', (req, res) => send(res, 200, SW, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache', 'Service-Worker-Allowed': '/prices' }), { auth: false });

  on('GET', '/prices', (req, res) => {
    const c = cfg();
    if (!c.on) return send(res, 404, shell(S().shop, '<p class="ag-empty">The price list is turned off.</p>'), headers);
    const agent = A.fromToken(req.cookies.agent_sid);
    const staff = !agent && req.user && ctx.can(req.user, 'inventory.products:view'); // billing staff can look too
    if (!agent && !staff) return send(res, 200, shell(S().shop, loginForm(req.url_.searchParams.get('e'))), headers);
    const h = { ...headers };
    if (agent) h['Set-Cookie'] = agentCookie(req.cookies.agent_sid, SESSION_DAYS); // keep the session alive
    send(res, 200, shell(S().shop, priceList(agent ? agent.name : req.user.name, Boolean(agent), agent ? newsFor(agent) : []), true), h);
  }, { auth: false });

  on('POST', '/prices/login', async (req, res) => {
    const b = await formBody(req);
    const ip = ipOf(req);
    if (blocked(ip)) return redirect(res, '/prices?e=wait');
    const token = A.login(b.get('username'), b.get('password'));
    const ua = String(req.headers['user-agent'] || '').slice(0, 200);
    if (!token) {
      const f = failed.get(ip) || [0, 0]; failed.set(ip, [f[0] + 1, Date.now() + 15 * 60e3]);
      const tried = q('SELECT id FROM agents WHERE username = ? COLLATE NOCASE').get(String(b.get('username') || '').trim());
      if (tried) q('INSERT INTO agent_logins (agent_id, ip, ua, ok) VALUES (?,?,?,0)').run(tried.id, ip, ua); // wrong password on a real agent login
      return redirect(res, '/prices?e=bad');
    }
    failed.delete(ip);
    const ag = A.fromToken(token);
    if (ag) q('INSERT INTO agent_logins (agent_id, ip, ua, ok) VALUES (?,?,?,1)').run(ag.id, ip, ua);
    res.writeHead(303, { Location: '/prices', 'Set-Cookie': agentCookie(token, SESSION_DAYS), 'Cache-Control': 'no-store' });
    res.end();
  }, { auth: false });

  on('POST', '/prices/logout', (req, res) => {
    A.logout(req.cookies.agent_sid);
    res.writeHead(303, { Location: '/prices', 'Set-Cookie': agentCookie('', 0) });
    res.end();
  }, { auth: false });

  function loginForm(err) {
    return `<form method="post" action="/prices/login" class="ag-login">
  <h1>Price list</h1><p class="muted">Sign in with your agent login. You’ll stay signed in on this device.</p>
  ${err === 'bad' ? '<p class="ag-err">Wrong username or password.</p>' : err === 'wait' ? '<p class="ag-err">Too many tries. Wait 15 minutes.</p>' : ''}
  <label>Username <input name="username" autocomplete="username" autocapitalize="none" required autofocus></label>
  <label>Password <input name="password" type="password" autocomplete="current-password" required></label>
  <button>Sign in</button></form>
<p style="text-align:center"><button type="button" class="app-btn" data-app-install hidden>📲 Install app</button></p>`;
  }

  function priceList(who, isAgent, news = []) {
    const dOn = discOn();
    const products = repo.listProducts({ sort: 'name_asc', includeInactive: false }).map((p) => ({
      ...p, ...agentView(p, dOn),
      // batches in stock with a lot no. or expiry, oldest first (agents see every one)
      lots: (repo.batches?.(p.id) || []).filter((b) => b.qty > 0 && (b.lot_no || b.expiry)),
    }));
    const avail = products.filter((p) => !p.out).length;
    const sizeCol = sizeColors(products);
    const cats = [...new Set(products.map((p) => p.category).filter(Boolean))].sort();
    return `<div class="ag-who"><span>Signed in as <b>${esc(who)}</b> · ${products.length} products</span><span class="ag-who-r"><button type="button" class="app-btn" data-app-install hidden>📲 Install app</button>${isAgent ? '<form method="post" action="/prices/logout"><button class="ag-link">Sign out</button></form>' : ''}</span></div>
<form class="ag-risk" id="ag-risk" autocomplete="off">
  <b>🚚 Delivery risk check</b>
  <div class="ag-risk-row"><input name="phone" id="ag-phone" inputmode="numeric" placeholder="Customer number 01XXXXXXXXX" maxlength="20"><button>Check</button></div>
  <div class="ag-risk-out" id="ag-risk-out" hidden></div>
</form>
<div class="ag-tools">
  <input type="search" id="ag-q" placeholder="Search product name, SKU or category…" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="search">
  <div class="ag-filters"><button type="button" class="on" data-f="">All <span>${products.length}</span></button><button type="button" data-f="in">Available <span>${avail}</span></button><button type="button" data-f="out">Stock out <span>${products.length - avail}</span></button><button type="button" data-f="disc">Discount <span>${products.filter((p) => p.discount).length}</span></button></div>
  ${cats.length > 1 ? `<select id="ag-cat"><option value="">All categories</option>${cats.map((x) => `<option>${esc(x)}</option>`).join('')}</select>` : ''}
</div>
<ul class="ag-list" id="ag-list">
${products.map((p) => `<li class="${p.out ? 'is-out' : ''}" data-s="${esc(`${p.name} ${p.sku || ''} ${p.category || ''} ${p.note || ''} ${p.highlight || ''} ${p.lots.map((b) => b.lot_no || '').join(' ')}`.toLowerCase())}" data-out="${p.out ? 1 : 0}" data-disc="${p.discount ? 1 : 0}" data-cat="${esc(p.category || '')}">
  ${p.image_url ? `<img src="${esc(p.image_url)}" alt="" loading="lazy">` : `<span class="ag-ph">${esc(p.name.slice(0, 2).toUpperCase())}</span>`}
  <div class="ag-main"><b>${markSizes(p.name, esc, sizeCol.get(p.id))}</b>${p.sku ? `<small>${esc(p.sku)}</small>` : ''}${p.lots.length ? `<span class="ag-lots">${p.lots.map((b) => `<span class="ag-lot ${b.expired ? 'exp' : ''}">${b.lot_no ? `Lot ${esc(b.lot_no)}` : ''}${b.lot_no && b.expiry ? ' · ' : ''}${b.expiry ? `Exp ${esc(b.expiry)}` : ''}${b.expired ? ' ⚠' : ''}</span>`).join('')}</span>` : ''}${p.note ? `<span class="ag-note">📝 ${esc(p.note)}</span>` : ''}</div>
  <div class="ag-price">${p.highlight ? `<span class="ag-hl">${esc(p.highlight)}</span>` : ''}${p.discount ? `<s>${tk(p.price)}</s><b class="ag-disc">${tk(p.discount)}</b><small class="ag-save">save ${tk(p.price - p.discount)}</small>` : `<b>${tk(p.price)}</b>`}</div>
  <span class="ag-badge ${p.out ? 'out' : 'in'}">${p.out ? 'Stock out' : 'Available'}</span>
</li>`).join('')}
</ul>
<p class="ag-empty" id="ag-none" hidden>No product matches.</p>
${orderBuilder(products, who, sizeCol)}
${isAgent ? `<div class="nw" id="nw" role="alertdialog" aria-modal="true" aria-live="assertive" hidden></div><script type="application/json" id="nw-data">${JSON.stringify(news.map((n) => ({ id: n.id, k: n.kind, n: n.name, s: n.sku || '', p: n.price, i: n.image_url || '', t: n.created_at }))).replace(/</g, '\\u003c')}</script>` : ''}`;
  }

  /** 🧾 Order message builder for agents: pick products, add the customer's number and address and the delivery
   *  charge, get the total and a ready message to send the customer (Meta Business Suite) to check. Nothing is saved. */
  function orderBuilder(products, who, sizeCol = new Map()) {
    const st = S();
    const cat = products.map((p) => ({ id: p.id, n: p.name, s: p.sku || '', p: p.discount || p.price, r: p.price, o: p.out ? 1 : 0, i: p.image_url || '', h: p.highlight || '', nh: markSizes(p.name, esc, sizeCol.get(p.id)) }));
    const del = { inside: st.deliveryInside, suburban: st.deliverySuburban ?? null, outside: st.deliveryOutside };
    return `<button type="button" class="ob-fab" id="ob-open" aria-haspopup="dialog">🧾 Create order<span id="ob-fab-n" hidden></span></button>
<div class="ob" id="ob" hidden role="dialog" aria-modal="true" aria-labelledby="ob-t">
  <div class="ob-sheet">
    <div class="ob-head"><b id="ob-t">🧾 New order message</b><button type="button" class="ob-x" id="ob-close" aria-label="Close">✕</button></div>
    <div class="ob-body">
      <section class="ob-sec"><label class="ob-l" for="ob-q">1 · Products</label>
        <input type="search" id="ob-q" placeholder="Search product or SKU…" autocomplete="off" autocorrect="off" autocapitalize="none" spellcheck="false" enterkeyhint="search">
        <ul class="ob-res" id="ob-res"></ul>
        <ul class="ob-cart" id="ob-cart"></ul><p class="ob-hint" id="ob-cart-empty">Search and tap a product to add it.</p></section>
      <section class="ob-sec"><label class="ob-l" for="ob-cust">2 · Customer number, name &amp; address</label>
        <textarea id="ob-cust" rows="4" placeholder="01XXXXXXXXX&#10;Name&#10;House, road, area, district"></textarea>
        <p class="ob-hint" id="ob-phone"></p><div class="ob-risk" id="ob-risk" aria-live="polite"></div></section>
      <section class="ob-sec"><span class="ob-l">3 · Delivery charge</span>
        <div class="ob-zones" id="ob-zones">${[['inside', 'Inside Dhaka', del.inside], ['suburban', 'Sub-urban', del.suburban], ['outside', 'Outside Dhaka', del.outside]].filter(([, , v]) => v != null).map(([k, l, v]) => `<button type="button" data-z="${k}" data-v="${Number(v) || 0}">${l}<b>${tk(v)}</b></button>`).join('')}</div>
        <label class="ob-dc">Delivery ৳ <input type="number" id="ob-dc" inputmode="numeric" min="0" step="1"></label></section>
      <section class="ob-sec"><span class="ob-l">4 · Advance <small class="ob-opt">(if the customer paid in advance)</small></span>
        <div class="ob-adv"><label>Amount ৳ <input type="number" id="ob-adv" inputmode="numeric" min="0" step="1" placeholder="0"></label>
        <label>Advance number <input id="ob-advno" inputmode="text" maxlength="60" placeholder="bKash / Nagad number or TrxID" autocomplete="off"></label></div>
        <p class="ob-hint">The shop checks and verifies every advance.</p></section>
      <section class="ob-sec ob-total" id="ob-total"></section>
      <section class="ob-sec"><div class="ob-msgh"><span class="ob-l">5 · Message for the customer</span></div>
        <textarea id="ob-msg" rows="10" readonly></textarea>
        <div class="ob-acts"><button type="button" class="ob-copy" id="ob-copy">📋 Copy message</button><button type="button" class="ob-clear" id="ob-clear">Clear</button></div>
        <p class="ob-hint" id="ob-saved">Copying saves the order for the shop. Paste the message in Meta Business Suite and send it to the customer to check.</p></section>
    </div>
  </div>
</div>
<script type="application/json" id="ob-data">${JSON.stringify({ cat, del, shop: st.shop?.name || '', who }).replace(/</g, '\\u003c')}</script>`;
  }

  function shell(shop, body, list = false) {
    const now = new Date(Date.now() + Number(String(ctx.tz).match(/-?\d+/)?.[0] || 6) * 3600e3).toISOString().slice(11, 16);
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${esc(shop.name)} — price list</title>
<link rel="manifest" href="/prices/manifest.webmanifest"><meta name="theme-color" content="#16241c"><link rel="icon" href="/public/favicon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/public/app/apple-touch-icon.png"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Price list">
<style>
*{box-sizing:border-box}body{margin:0;font:15px/1.45 Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f4f3ee;color:#18241e}
header{position:sticky;top:0;z-index:5;background:#16241c;color:#fff;padding:14px 18px;display:flex;align-items:center;justify-content:space-between;gap:10px}
header b{font-size:1.05rem}header small{opacity:.7}.hd-r{display:flex;align-items:center;gap:10px}.app-dl{flex:none;width:30px;height:30px;border-radius:9px;border:1px solid rgba(255,255,255,.25);background:rgba(255,255,255,.1);color:#fff;display:grid;place-items:center;cursor:pointer;padding:0}.app-dl:hover{background:rgba(255,255,255,.2)}.app-dl[hidden]{display:none}.wrap{max-width:860px;margin:0 auto;padding:14px}
.ag-who{display:flex;justify-content:space-between;align-items:center;gap:10px;font-size:.85rem;color:#5d6862;margin-bottom:8px}.ag-who form{margin:0}.ag-who-r{display:flex;align-items:center;gap:8px}.app-btn{background:#2f7d4f;color:#fff;border:0;border-radius:10px;padding:7px 12px;font:700 .85rem inherit;cursor:pointer;white-space:nowrap}.app-btn:hover{background:#276a43}.app-btn[hidden]{display:none}
.ag-link{background:none;border:0;color:#2f7d4f;font:600 .85rem inherit;cursor:pointer;padding:4px}
.ag-tools{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;position:sticky;top:56px;z-index:4;background:#f4f3ee;padding:6px 0}
#ag-q{flex:1 1 240px;padding:12px 14px;border:1.5px solid #ddd9cf;border-radius:12px;font:inherit;background:#fff}#ag-q:focus{outline:none;border-color:#2f7d4f;box-shadow:0 0 0 4px rgba(47,125,79,.12)}
#ag-cat{padding:10px;border:1.5px solid #ddd9cf;border-radius:12px;font:inherit;background:#fff}
.ag-filters{display:flex;gap:6px;flex-wrap:wrap}.ag-filters button{border:1px solid #ddd9cf;background:#fff;border-radius:99px;padding:8px 13px;font:600 .85rem/1 inherit;cursor:pointer;color:#3d4a43}
.ag-filters button span{font-size:.72rem;background:#efede6;border-radius:99px;padding:2px 7px;margin-left:3px}.ag-filters button.on{background:#2f7d4f;border-color:#2f7d4f;color:#fff}.ag-filters button.on span{background:rgba(255,255,255,.25)}
.ag-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.ag-list li[hidden]{display:none!important}.ag-list.live li{animation:none}#ag-count{margin:2px 2px 0;font-size:.8rem;color:#7c857f;min-height:1em}
.ag-lots{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}.ag-lot{font-size:.75rem;color:#2c5d45;background:#e9f4ee;border-radius:6px;padding:2px 7px;white-space:nowrap}.ag-lot.exp{color:#9b2c22;background:#fdecea}
.ag-note{display:block;margin-top:4px;font-size:.8rem;color:#8a5a00;background:#fff6e0;border-radius:6px;padding:3px 7px;width:fit-content;max-width:100%}
.ag-list li{display:grid;grid-template-columns:48px 1fr auto auto;align-items:center;gap:12px;background:#fff;border:1px solid #e6e3da;border-radius:14px;padding:10px 12px;animation:in .3s ease backwards}
.ag-list li.is-out{background:#fdf1f0;border-color:#f3c9c4}.ag-list li.is-out .ag-main b{color:#7a2a22}
.ag-list img,.ag-ph{width:48px;height:48px;border-radius:10px;object-fit:cover;background:#efede6;display:grid;place-items:center;font-weight:700;font-size:.8rem;color:#7c857f}
.ag-main{min-width:0;display:flex;flex-direction:column}.ag-main b{font-weight:600}.ag-main small{color:#7c857f;font-size:.78rem}
.ag-price{text-align:right;display:flex;flex-direction:column;align-items:flex-end;line-height:1.2}.ag-price b{font-size:1.05rem}.ag-price s{color:#9aa19c;font-size:.82rem}
.ag-hl{display:inline-block;margin-bottom:3px;background:#ffeb3b;color:#3a2f00;border:1.5px solid #f9a825;border-radius:7px;padding:2px 8px;font-weight:800;font-size:.8rem;line-height:1.3;white-space:nowrap;box-shadow:0 1px 0 rgba(0,0,0,.08)}
.sz{font-weight:800;font-size:1.08em}.sz-red{color:#d32f2f}.sz-blue{color:#1565c0}.sz-purple{color:#7b1fa2}.sz-orange{color:#e65100}.sz-teal{color:#00796b}
.ag-disc{color:#c62828}.ag-save{color:#c62828;font-size:.72rem;font-weight:600}
.ag-badge{font-size:.78rem;font-weight:700;padding:5px 10px;border-radius:99px;white-space:nowrap}.ag-badge.in{background:#e3f4e8;color:#1f6b3d}.ag-badge.out{background:#c62828;color:#fff}
.ag-empty{text-align:center;color:#7c857f;padding:30px}
.ag-risk{background:#fff;border:1px solid #e6e3da;border-radius:14px;padding:12px;margin-bottom:12px;display:flex;flex-direction:column;gap:8px}
.ag-risk-row{display:flex;gap:8px}.ag-risk-row input{flex:1;padding:11px 12px;border:1.5px solid #ddd9cf;border-radius:10px;font:inherit}.ag-risk-row input:focus{outline:none;border-color:#2f7d4f}
.ag-risk-row button{padding:0 18px;border:0;border-radius:10px;background:#2f7d4f;color:#fff;font:700 .95rem inherit;cursor:pointer}.ag-risk-row button:disabled{opacity:.6}
.ag-risk-out{border-radius:10px;padding:10px 12px;font-size:.9rem;animation:in .3s ease backwards;background:#f6f5f0}
.ag-risk-out.low{background:#e3f4e8}.ag-risk-out.medium{background:#fff4d6}.ag-risk-out.high{background:#fdecea}.ag-risk-out.new{background:#eef2f7}
.ag-shop{margin:8px 0 4px;padding-top:8px;border-top:1px dashed rgba(0,0,0,.12)}.ag-shop ul{list-style:none;margin:6px 0 0;padding:0;display:flex;flex-direction:column;gap:4px}
.ag-shop li{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;background:#fff;border-radius:8px;padding:6px 9px;border-left:4px solid #9aa39d}.ag-shop li span{flex:1;min-width:120px}.ag-shop li small{color:#7c857f}
.ag-hist{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}.ag-hist span{background:#fff;border-radius:999px;padding:3px 10px;font-size:.85rem}.ag-hist .ok{color:#1f6b3d}.ag-hist .old{color:#5a4a2a}.ag-hist .x{color:#c62828}
.ag-shop li b{text-align:right}.ag-shop li b .cs{display:block;font-weight:500;font-size:.75rem;color:#5f6b64}
.ag-shop li .rnote{flex-basis:100%;font-size:.85rem;color:#7a4e00;background:#fff6e0;border-radius:6px;padding:3px 7px}.ag-shop li .rnote small{color:#8c7a5a}
.ag-shop li .rider{flex-basis:100%;font-size:.85rem;color:#2f6fbf}
.ag-shop li .cod{font-style:normal;font-weight:700;color:#3b4a40;white-space:nowrap}
.ag-shop li.wait{border-color:#d9a400}.ag-shop li.go{border-color:#2f6fbf}.ag-shop li.ok{border-color:#2f7d4f}.ag-shop li.x{border-color:#c62828}.ag-shop li a{color:#2f6fbf;font-weight:700;text-decoration:none}
.ag-risk-out .lv{font-weight:800;font-size:1rem}.ag-risk-out.low .lv{color:#1f6b3d}.ag-risk-out.medium .lv{color:#8a6100}.ag-risk-out.high .lv{color:#a61f1f}
.ag-bar{height:8px;border-radius:99px;background:#f3d2cc;margin:6px 0;overflow:hidden}.ag-bar i{display:block;height:100%;background:#2f7d4f;border-radius:99px;animation:grow .8s cubic-bezier(.2,.8,.2,1) backwards}
.ag-risk-out.medium .ag-bar i{background:#d9a400}.ag-risk-out.high .ag-bar i{background:#c62828}
@keyframes grow{from{width:0!important}}
.ag-login{max-width:360px;margin:8vh auto;background:#fff;border:1px solid #e6e3da;border-radius:18px;padding:26px;display:flex;flex-direction:column;gap:12px;box-shadow:0 10px 30px rgba(24,36,30,.08);animation:in .4s ease backwards}
.ag-login h1{margin:0;font-size:1.4rem}.ag-login .muted{color:#7c857f;margin:0;font-size:.9rem}.ag-login label{display:flex;flex-direction:column;gap:4px;font-weight:600;font-size:.88rem}
.ag-login input{padding:12px;border:1.5px solid #ddd9cf;border-radius:10px;font:inherit}.ag-login input:focus{outline:none;border-color:#2f7d4f}
.ag-login button{padding:12px;border:0;border-radius:10px;background:#2f7d4f;color:#fff;font:700 1rem inherit;cursor:pointer}.ag-err{background:#fdecea;color:#a61f1f;border-radius:8px;padding:8px 10px;margin:0;font-size:.88rem}
@keyframes in{from{opacity:0;transform:translateY(4px)}}
.ob-fab{position:fixed;right:16px;bottom:16px;z-index:20;border:0;border-radius:99px;background:#2f7d4f;color:#fff;font:700 1rem inherit;padding:14px 20px;box-shadow:0 10px 28px rgba(24,36,30,.28);cursor:pointer;display:flex;gap:8px;align-items:center}
.ob-fab span{background:#fff;color:#2f7d4f;border-radius:99px;padding:1px 8px;font-size:.8rem}
.ob[hidden]{display:none!important}.ob{position:fixed;top:0;right:0;bottom:0;left:0;z-index:30;background:rgba(16,24,20,.5);display:flex;align-items:flex-end;justify-content:center}
.ob-sheet{background:#f4f3ee;width:100%;max-width:640px;height:94vh;height:94dvh;max-height:100%;border-radius:18px 18px 0 0;display:flex;flex-direction:column;animation:up .25s ease}
@keyframes up{from{transform:translateY(30px);opacity:.6}}
@media(min-width:700px){.ob{align-items:center}.ob-sheet{height:90vh;border-radius:18px}}
.ob-head{flex-shrink:0;display:flex;justify-content:space-between;align-items:center;padding:14px 16px;background:#16241c;color:#fff;border-radius:18px 18px 0 0}
.ob-x{background:rgba(255,255,255,.12);border:0;color:#fff;width:38px;height:38px;border-radius:10px;font-size:1.05rem;cursor:pointer}
.ob-body{flex:1 1 auto;min-height:0;overflow-y:auto;padding:12px 14px 30px;display:flex;flex-direction:column;gap:12px;-webkit-overflow-scrolling:touch}
.ob-sec{background:#fff;border:1px solid #e6e3da;border-radius:14px;padding:12px;display:flex;flex-direction:column;gap:8px}
.ob-l{font-weight:700;font-size:.9rem}.ob-hint{margin:0;font-size:.82rem;color:#7c857f}
#ob-q,#ob-cust,#ob-msg,.ob-dc input{width:100%;padding:12px;border:1.5px solid #ddd9cf;border-radius:10px;font:inherit;font-size:16px;background:#fff}
#ob-q:focus,#ob-cust:focus,.ob-dc input:focus{outline:none;border-color:#2f7d4f;box-shadow:0 0 0 4px rgba(47,125,79,.12)}
.ob-res,.ob-cart{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
.ob-res li button{width:100%;display:grid;grid-template-columns:36px 1fr auto;gap:10px;align-items:center;text-align:left;border:1px solid #e6e3da;background:#fbfaf7;border-radius:10px;padding:8px;font:inherit;cursor:pointer;color:inherit}
.ob-res li button:disabled{opacity:.55;cursor:not-allowed}.ob-res img,.ob-res .ph{width:36px;height:36px;border-radius:8px;object-fit:cover;background:#efede6;display:grid;place-items:center;font-size:.7rem;font-weight:700;color:#7c857f}
.ob-risk{font-size:.78rem;line-height:1.45;margin-top:4px;padding:6px 9px;border-radius:8px;background:#f4f6f5;color:#46524b}.ob-risk:empty{display:none}.ob-risk b{font-weight:700}
.ob-risk.low{background:#e8f5ec}.ob-risk.medium{background:#fff4d6}.ob-risk.high{background:#fdecea}.ob-risk .lv{font-weight:800}.ob-risk.low .lv{color:#1f6b3d}.ob-risk.medium .lv{color:#8a5a00}.ob-risk.high .lv{color:#c62828}.ob-risk .x{color:#c62828}.ob-risk .ok{color:#1f6b3d}
.ob-res li button.sel{border:1px solid #b9dfc5;background:#eefaf1}.ob-res .in{color:#2f7d4f;font-weight:700;font-size:.76rem;white-space:nowrap;background:#d9f2e1;border-radius:999px;padding:2px 9px}
.ob-res small{display:block;color:#7c857f;font-size:.75rem}.ob-res .ag-hl,.ob-cart .ag-hl{margin:2px 0 0;font-size:.72rem}.ob-res .pr{font-weight:700}.ob-res .out{color:#c62828;font-size:.75rem;font-weight:700}
.ob-cart li{display:grid;grid-template-columns:1fr auto auto;gap:8px;align-items:center;border-bottom:1px dashed #e6e3da;padding:8px 0}
.ob-cart .nm{font-weight:600;line-height:1.25}.ob-cart .nm small{display:block;color:#7c857f;font-weight:400}.ob-pr{display:flex;align-items:center;gap:4px;margin-top:4px;font-weight:600;font-size:.82rem;color:#5d6862}.ob-pr input{width:84px;padding:6px 8px;border:1.5px solid #ddd9cf;border-radius:8px;font:700 15px Inter,system-ui,sans-serif}.ob-pr input:focus{outline:none;border-color:#2f7d4f}
.ob-cut{color:#8a5a00!important;font-weight:700!important}.ob-cut.over{color:#c62828!important}
.ob-q{display:flex;align-items:center;border:1.5px solid #ddd9cf;border-radius:10px;overflow:hidden}.ob-q button{width:38px;height:38px;border:0;background:#f4f3ee;font:700 1.1rem inherit;cursor:pointer}.ob-q input{width:44px;height:38px;border:0;text-align:center;font:700 16px inherit;-moz-appearance:textfield}
.ob-q input::-webkit-inner-spin-button{-webkit-appearance:none}
input[type=number]{-moz-appearance:textfield;appearance:textfield}input[type=number]::-webkit-outer-spin-button,input[type=number]::-webkit-inner-spin-button{-webkit-appearance:none;margin:0}.ob-cart .lt{font-weight:700;min-width:70px;text-align:right}
.ob-zones{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:6px}.ob-zones button{border:1.5px solid #ddd9cf;background:#fff;border-radius:10px;padding:10px 8px;font:600 .85rem inherit;cursor:pointer;display:flex;flex-direction:column;gap:2px;color:#3d4a43}
.ob-zones button b{font-size:1rem;color:#18241e}.ob-zones button.on{border-color:#2f7d4f;background:#e7f3ec}.ob-dc{display:flex;align-items:center;gap:8px;font-weight:600;font-size:.88rem}.ob-dc input{max-width:140px}
.ob-total{position:sticky;bottom:-30px;z-index:2;box-shadow:0 -6px 18px rgba(24,36,30,.06)}.ob-total .row{display:flex;justify-content:space-between}.ob-total .grand{font-size:1.25rem;font-weight:800;color:#1f6b3d;border-top:1px solid #e6e3da;padding-top:6px}
.ob-msgh{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}.ob-lang{display:flex;border:1.5px solid #ddd9cf;border-radius:99px;overflow:hidden}.ob-lang button{border:0;background:#fff;padding:6px 12px;font:600 .82rem inherit;cursor:pointer}.ob-lang button.on{background:#2f7d4f;color:#fff}
#ob-msg{background:#fbfaf7;font-size:15px;line-height:1.45}.ob-acts{display:flex;gap:8px}.ob-copy{flex:1;padding:14px;border:0;border-radius:12px;background:#2f7d4f;color:#fff;font:700 1rem inherit;cursor:pointer}.ob-copy.done{background:#1d6b3d}
.ob-adv{display:grid;grid-template-columns:1fr 1.4fr;gap:8px}.ob-adv label{display:flex;flex-direction:column;gap:4px;font-weight:600;font-size:.85rem}.ob-adv input{width:100%;padding:12px;border:1.5px solid #ddd9cf;border-radius:10px;font:inherit;font-size:16px}.ob-adv input:focus{outline:none;border-color:#2f7d4f}
@media(max-width:420px){.ob-adv{grid-template-columns:1fr}}.ob-opt{font-weight:400;color:#7c857f}.ob-total .adv{color:#8a5a00}.ob-hint.ok{color:#1f6b3d;font-weight:600}.ob-hint.bad{color:#a61f1f;font-weight:600}
.ob-clear{padding:14px 16px;border:1.5px solid #ddd9cf;border-radius:12px;background:#fff;font:600 .95rem inherit;cursor:pointer;color:#7a2a22}
body.ob-open{overflow:hidden}
.nw[hidden]{display:none!important}.nw{position:fixed;top:0;right:0;bottom:0;left:0;z-index:100;display:flex;justify-content:center;padding:14px 16px calc(16px + env(safe-area-inset-bottom));color:#fff}
.nw.out{background:radial-gradient(120% 70% at 50% 0%,#e53935 0%,#a3151b 55%,#5e0b10 100%)}.nw.in{background:radial-gradient(120% 70% at 50% 0%,#43a047 0%,#1b6b34 55%,#0b3b1d 100%)}
.nw-card{width:100%;max-width:460px;height:100%;display:flex;flex-direction:column;gap:12px;animation:nwin .45s cubic-bezier(.2,.9,.3,1.2)}
@keyframes nwin{from{opacity:0;transform:scale(.94) translateY(14px)}}
.nw-top{display:flex;align-items:center;gap:14px;padding:6px 4px 2px}
.nw-badge{flex:0 0 70px;height:70px;border-radius:50%;display:grid;place-items:center;font-size:2.4rem;background:rgba(255,255,255,.16);box-shadow:0 0 0 8px rgba(255,255,255,.07);animation:nwpulse 1.6s ease-in-out infinite}
@keyframes nwpulse{50%{box-shadow:0 0 0 14px rgba(255,255,255,.1)}}
.nw-tt{flex:1;min-width:0}.nw-big{font-weight:900;font-size:clamp(1.3rem,6.6vw,2rem);white-space:nowrap;line-height:1;letter-spacing:.02em;margin:0;text-transform:uppercase}.nw-sub{margin:6px 0 0;font-size:.92rem;opacity:.92;line-height:1.3}
.nw-step{position:absolute;top:10px;right:10px;font-weight:800;font-size:.8rem;line-height:1;background:rgba(24,36,30,.75);color:#fff;border-radius:99px;padding:6px 11px;white-space:nowrap}
.nw-prod{flex:1;min-height:0;background:#fff;color:#18241e;border-radius:20px;padding:14px;display:flex;flex-direction:column;gap:10px;box-shadow:0 18px 40px rgba(0,0,0,.25)}
.nw.out .nw-prod{border:4px solid #ffcdd2}.nw.in .nw-prod{border:4px solid #c8e6c9}
.nw-img{flex:1;min-height:120px;border-radius:14px;background:#f4f3ee;overflow:hidden;display:grid;place-items:center;position:relative}
.nw-img img{width:100%;height:100%;object-fit:contain}.nw-img .ph{font-weight:900;font-size:4.5rem;color:#9aa19c}
.nw-img .tag{position:absolute;top:10px;left:10px;font-weight:800;font-size:.8rem;color:#fff;border-radius:99px;padding:5px 11px}.nw.out .nw-img .tag{background:#c62828}.nw.in .nw-img .tag{background:#2e7d32}
.nw-info{text-align:center}.nw-info b{display:block;font-size:1.2rem;line-height:1.25}.nw-info small{color:#7c857f}.nw-info .pr{display:block;font-weight:800;font-size:1.1rem;margin-top:2px}
.nw-when{text-align:center;font-size:.85rem;opacity:.85}
.nw-ok{width:100%;padding:17px;border:0;border-radius:16px;background:#fff;font-family:inherit;font-weight:800;font-size:1.2rem;cursor:pointer;box-shadow:0 10px 26px rgba(0,0,0,.25)}
.nw.out .nw-ok{color:#b71c1c}.nw.in .nw-ok{color:#1b6b34}.nw-ok:active{transform:scale(.98)}.nw-ok:focus-visible{outline:4px solid rgba(255,255,255,.7);outline-offset:3px}
@media (min-height:900px){.nw-card{max-height:860px;margin:auto 0}}
@media (prefers-reduced-motion:reduce){.nw-card,.nw-badge{animation:none}}
body.nw-open{overflow:hidden}.wrap{padding-bottom:90px}
@media(max-width:560px){.ag-list li{grid-template-columns:42px 1fr auto;}.ag-badge{grid-column:2/4;justify-self:start}.ag-list img,.ag-ph{width:42px;height:42px}}
</style></head><body>
<header><b>${esc(shop.name)} · Price list</b><span class="hd-r">${list ? `<small>updated ${now} · refreshes every minute</small><button type="button" id="app-dl" class="app-dl" title="Install app" aria-label="Install app" hidden><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M12 4v11m0 0l-4.5-4.5M12 15l4.5-4.5M5 19h14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg></button>` : ''}</span></header>
<main class="wrap">${body}</main>
${list ? `<script>
(()=>{const f=document.getElementById('ag-risk');if(!f)return;const out=document.getElementById('ag-risk-out');const btn=f.querySelector('button');
const e=(t)=>String(t==null?'':t).replace(/[&<>"']/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// same as the New order number box: Bangla digits → English, keep only digits; +880 / 880 / 88 in front is dropped so the number starts with 0
const clean=(v)=>{let d=String(v||'').replace(/[০-৯]/g,(c)=>String(c.charCodeAt(0)-0x09E6)).replace(/\\D/g,'');if(d.startsWith('880'))d=d.slice(2);else if(d.startsWith('88')&&d.length>=13)d=d.slice(2);return d.slice(0,11);};
let last='';// checks by itself as soon as a full number (01XXXXXXXXX) is typed or pasted
f.phone.addEventListener('input',()=>{const v=clean(f.phone.value);if(v!==f.phone.value){f.phone.value=v;f.phone.setSelectionRange(v.length,v.length);}if(/^01[3-9]\\d{8}$/.test(v)&&v!==last&&!btn.disabled)f.requestSubmit();});
f.addEventListener('submit',async(ev)=>{ev.preventDefault();const phone=clean(f.phone.value);f.phone.value=phone;if(!phone)return;last=phone;btn.disabled=true;out.hidden=false;out.className='ag-risk-out';out.textContent='Checking courier history…';
try{const r=await fetch('/prices/risk',{method:'POST',body:new URLSearchParams({phone}),headers:{Accept:'application/json'}});const d=await r.json();
if(r.status===401){location.reload();return;}
const md=(t)=>{const m=/^(\\d{4})-(\\d{2})-(\\d{2})/.exec(t||'');return m?['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][m[2]-1]+' '+Number(m[3])+', '+m[1]:t;};// 2026-12-03 → Dec 3, 2026
const hm=(t)=>{const m=/(\\d{2}):(\\d{2})/.exec(String(t||'').slice(10));if(!m)return'';const h=Number(m[1]);return (h%12||12)+':'+m[2]+(h<12?' am':' pm');};// 2026-12-04 11:33 → 11:33 am
const sh=d.shop?('<div class="ag-shop"><b>'+(d.shop.count?'🛍 '+d.shop.count+' order'+(d.shop.count>1?'s':'')+' with us':'🛍 No orders with us yet')+'</b>'+(d.shop.count||d.shop.cancelled?'<div class="ag-hist">'+(d.shop.old?'<span class="old">🗂 <b>'+d.shop.old+'</b> old order'+(d.shop.old>1?'s':'')+(d.shop.oldAmount?' · ৳'+Number(d.shop.oldAmount).toLocaleString('en-IN'):'')+'</span>':'')+'<span class="ok"><b>'+d.shop.delivered+'</b> delivered</span><span class="x"><b>'+d.shop.cancelled+'</b> cancelled</span>'+(d.shop.returned?'<span class="x"><b>'+d.shop.returned+'</b> returned</span>':'')+'</div>':'')+(d.shop.orders.length?'<ul>'+d.shop.orders.map(o=>'<li class="'+o.tone+'"><span>'+e(o.invoice)+' <small title="'+(o.shipped?'Sent to courier on':'Order date')+'">'+(o.shipped?'🚚 ':'')+e(md(o.date))+'</small></span><em class="cod">COD ৳'+Number(o.cod||0).toLocaleString('en-IN')+'</em><b>'+e(o.status)+(o.courier?'<small class="cs">Steadfast: '+e(o.courier)+'</small>':'')+'</b>'+(o.rider!=null?'<span class="rider">🛵 Rider'+(o.riderName?' '+e(o.riderName):'')+(o.rider?' · <a href="tel:'+e(o.rider)+'">📞 '+e(o.rider)+'</a>':' assigned')+'</span>':'')+(o.riderNote?'<span class="rnote">📝 Rider note: “'+e(o.riderNote)+'”'+(o.riderNoteAt?' <small>'+e(md(o.riderNoteAt))+' '+e(hm(o.riderNoteAt))+'</small>':'')+'</span>':'')+'</li>').join('')+'</ul>':'')+'</div>'):'';
if(!d.valid){out.innerHTML=e(d.error||'Couldn’t check this number');}
else if(!d.courier){out.innerHTML=e(d.error||'Couldn’t check courier history')+sh;}
else{const c=d.courier;const pct=c.ratio==null?0:c.ratio;const lab={low:'✓ Low risk',medium:'⚠ Medium risk',high:'⛔ High risk',new:'No courier history'}[c.level];
out.className='ag-risk-out '+c.level;out.innerHTML='<div class="lv">'+lab+'</div>'+(c.total||c.ratio!=null?'<div class="ag-bar"><i style="width:'+pct+'%"></i></div>':'')+
(c.total?'<div><b>'+c.total+'</b> parcels · <b>'+c.delivered+'</b> delivered · <b>'+c.cancelled+'</b> cancelled'+(c.ratio!=null?' · <b>'+pct+'%</b> success':'')+(c.frauds?' · <b>'+c.frauds+'</b> fraud report'+(c.frauds>1?'s':''):'')+'</div>':(c.ratio!=null?'<div><b>'+pct+'%</b> delivered</div>':'<div>First parcel with Steadfast</div>'))+
sh+'<small style="color:#7c857f">'+e(d.phone)+'</small>';}}catch(err){out.textContent='Couldn’t check right now — try again';}finally{btn.disabled=false;}});})();
(()=>{const q=document.getElementById('ag-q');if(!q)return;const items=[...document.querySelectorAll('#ag-list li')];const cat=document.getElementById('ag-cat');let f='';
const key='ag-state';try{const s=JSON.parse(sessionStorage.getItem(key)||'{}');q.value=s.q||'';f=s.f||'';if(cat&&s.c)cat.value=s.c;}catch(e){}
const norm=(t)=>String(t||'').toLowerCase().normalize('NFKD').replace(/[\\u0300-\\u036f]/g,'').replace(/[^a-z0-9\\u0980-\\u09ff]+/g,' ').trim();
items.forEach(li=>{li._s=norm(li.dataset.s);li._c=li._s.replace(/ /g,'');});
const list=document.getElementById('ag-list');const cnt=document.createElement('p');cnt.id='ag-count';list.before(cnt);
let raf=0;const later=()=>{list.classList.add('live');cancelAnimationFrame(raf);raf=requestAnimationFrame(apply);};
const apply=()=>{const qs=norm(q.value);const words=qs.split(' ').filter(Boolean);const compact=qs.replace(/ /g,'');let n=0;
items.forEach(li=>{const ok=(!words.length||words.every(w=>li._s.includes(w))||li._c.includes(compact))&&(!f||(f==='in'&&li.dataset.out==='0')||(f==='out'&&li.dataset.out==='1')||(f==='disc'&&li.dataset.disc==='1'))&&(!cat||!cat.value||li.dataset.cat===cat.value);li.hidden=!ok;if(ok)n++;});
document.getElementById('ag-none').hidden=n>0;cnt.textContent=words.length||f||(cat&&cat.value)?n+' of '+items.length+' products':'';document.querySelectorAll('.ag-filters button').forEach(b=>b.classList.toggle('on',b.dataset.f===f));
try{sessionStorage.setItem(key,JSON.stringify({q:q.value,f,c:cat?cat.value:''}));}catch(e){}};
q.addEventListener('input',later);q.addEventListener('search',later);q.addEventListener('keydown',(ev)=>{if(ev.key==='Escape'){q.value='';apply();}else if(ev.key==='Enter'){ev.preventDefault();q.blur();}});cat&&cat.addEventListener('change',apply);document.querySelectorAll('.ag-filters button').forEach(b=>b.addEventListener('click',()=>{f=b.dataset.f;apply();}));apply();
setInterval(()=>{if((window.obBusy&&window.obBusy())||(window.nwBusy&&window.nwBusy())||(window.appBusy&&window.appBusy()))return;if(document.activeElement!==q||!q.value)location.reload();},60000);})();
</script><script src="/public/agent-order.js?v=${Date.now().toString(36).slice(0, 5)}" defer></script><script src="/public/agent-news.js?v=${Date.now().toString(36).slice(0, 5)}" defer></script>` : ''}<script src="/public/agent-app.js?v=${Date.now().toString(36).slice(0, 5)}" defer></script></body></html>`;
  }
}
