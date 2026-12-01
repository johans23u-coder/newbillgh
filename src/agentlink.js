// Support-agent price list at gh.etechs.net/prices (or <billing>/prices).
// Agents sign in once with their own username + password and stay signed in (long-lived session).
// They see only product name, photo, price, discount price (when switched on) and Available / Stock out.
// Managed from Inventory → Agent prices: Stock out button, discount price + on/off, agent logins.
import { newToken, hashPassword, verifyPassword, sha256 } from './auth.js';
import { esc, inventoryTabs } from './views.js';

const tk = (n) => `৳${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;
const SESSION_DAYS = 400; // browsers cap cookies at ~400 days; renewed on every visit, so agents never have to sign in again
const DEFAULT_URL = 'https://gh.etechs.net/prices';

export function install(ctx) {
  const { on, repo, db, redirect, formBody, send, back, S, page } = ctx;
  const q = (sql) => db.prepare(sql);
  for (const [col, ddl] of [['stock_out', 'INTEGER NOT NULL DEFAULT 0'], ['discount_price', 'INTEGER'], ['discount_on', 'INTEGER NOT NULL DEFAULT 0']]) {
    if (!q('PRAGMA table_info(products)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE products ADD COLUMN ${col} ${ddl}`);
  }
  db.exec(`
CREATE TABLE IF NOT EXISTS agents (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, username TEXT NOT NULL UNIQUE COLLATE NOCASE, password_hash TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')), last_seen_at TEXT
);
CREATE TABLE IF NOT EXISTS agent_sessions (
  token_hash TEXT PRIMARY KEY, agent_id INTEGER NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), seen_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);

  // -------- settings --------
  const cfg = () => {
    const st = repo.getSettings();
    const url = (st.agent_url || DEFAULT_URL).replace(/\/+$/, '');
    let host = '';
    try { host = new URL(url).host.toLowerCase(); } catch { /* ignore */ }
    return { url, host, on: st.agent_link_on !== '0' };
  };
  const agentView = (p) => ({
    out: Boolean(p.stock_out),
    discount: p.discount_on && p.discount_price > 0 && p.discount_price < p.price ? p.discount_price : null,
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
      try { return Number(q('INSERT INTO agents (name, username, password_hash) VALUES (?,?,?)').run(name, username, hashPassword(password)).lastInsertRowid); } catch (e) {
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

  // On the agent domain (gh.etechs.net) only the price list is reachable — never billing.
  ctx.agentHostGate = (req, res) => {
    const { host } = cfg();
    const reqHost = String(req.headers.host || '').toLowerCase();
    if (!host || reqHost !== host) return false;
    let billingHost = '';
    try { billingHost = new URL(S().publicUrl).host.toLowerCase(); } catch { /* not set */ }
    if (billingHost === host) return false; // agent link on the billing domain itself: nothing to fence off
    const path = req.url_.pathname;
    if (path === '/prices' || path.startsWith('/prices/') || path.startsWith('/public/') || path.startsWith('/uploads/') || path === '/healthz') return false;
    redirect(res, '/prices');
    return true;
  };

  // -------- billing: Inventory → Agent prices --------
  const editPerm = 'inventory.products:edit';
  on('POST', '/inventory/agent/:id/stockout', async (req, res, { id }) => {
    const b = await formBody(req);
    const p = repo.getProduct(id);
    if (!p || p.deleted_at) return redirect(res, back(req, '/inventory/agent'), { type: 'error', text: 'Product not found' });
    const out = b.get('out') === '1';
    q('UPDATE products SET stock_out = ? WHERE id = ?').run(out ? 1 : 0, id);
    redirect(res, back(req, '/inventory/agent'), { type: 'ok', text: `${p.name}: ${out ? 'Stock out' : 'Available'} for agents` });
  }, { perm: editPerm });

  on('POST', '/inventory/agent/:id/discount', async (req, res, { id }) => {
    const b = await formBody(req);
    const p = repo.getProduct(id);
    const to = back(req, '/inventory/agent');
    if (!p || p.deleted_at) return redirect(res, to, { type: 'error', text: 'Product not found' });
    if (b.has('discount_price')) { // save the discount price
      const v = String(b.get('discount_price') || '').trim();
      if (v === '') { q('UPDATE products SET discount_price = NULL, discount_on = 0 WHERE id = ?').run(id); return redirect(res, to, { type: 'ok', text: `${p.name}: discount removed` }); }
      const n = Math.round(Number(v));
      if (!(n > 0 && n < p.price)) return redirect(res, to, { type: 'error', text: `${p.name}: discount price must be above 0 and lower than ${tk(p.price)}` });
      q('UPDATE products SET discount_price = ? WHERE id = ?').run(n, id);
      return redirect(res, to, { type: 'ok', text: `${p.name}: discount price ${tk(n)}${p.discount_on ? ' (shown to agents)' : ' — switch it on to show agents'}` });
    }
    const turnOn = b.get('on') === '1'; // on / off switch
    if (turnOn && !(p.discount_price > 0 && p.discount_price < p.price)) return redirect(res, to, { type: 'error', text: `${p.name}: enter a discount price first` });
    q('UPDATE products SET discount_on = ? WHERE id = ?').run(turnOn ? 1 : 0, id);
    redirect(res, to, { type: 'ok', text: `${p.name}: discount ${turnOn ? `on (${tk(p.discount_price)})` : 'off'}` });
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
    const filter = ['out', 'in', 'disc'].includes(sp.get('filter')) ? sp.get('filter') : '';
    const per = [10, 20, 50, 100].includes(Number(sp.get('per'))) ? Number(sp.get('per')) : 20;
    const all = repo.listProducts({ search, sort: 'name_asc' });
    const tests = { '': () => true, in: (p) => !p.stock_out, out: (p) => p.stock_out, disc: (p) => agentView(p).discount };
    const counts = Object.fromEntries(Object.entries(tests).map(([k, t]) => [k || 'all', all.filter(t).length]));
    const list = all.filter(tests[filter]);
    const pages = Math.max(1, Math.ceil(list.length / per));
    const pg = Math.min(pages, Math.max(1, Number(sp.get('page')) || 1));
    const rows = list.slice((pg - 1) * per, pg * per);
    const link = (o) => {
      const u = new URLSearchParams();
      for (const [k, v] of Object.entries({ q: search, filter, per: per === 20 ? '' : per, ...o })) if (v !== '' && v !== undefined && v !== null) u.set(k, v);
      const s = u.toString();
      return `/inventory/agent${s ? `?${s}` : ''}`;
    };
    const c = cfg();
    const agents = A.list();
    const when = (t) => (t ? String(t).slice(0, 16) : 'never');

    const row = (p) => {
      const v = agentView(p);
      const hasDisc = p.discount_price > 0 && p.discount_price < p.price;
      return `<tr class="${p.stock_out ? 'row-so' : ''}">
  <td><div class="pcell">${p.image_url ? `<img src="${esc(p.image_url)}" alt="" class="pthumb" loading="lazy">` : `<span class="pthumb ph">${esc(p.name.slice(0, 2).toUpperCase())}</span>`}
    <div class="pinfo"><b class="pname">${esc(p.name)}</b><span class="pmeta">${p.sku ? `<code>${esc(p.sku)}</code> · ` : ''}stock ${p.stock}</span></div></div></td>
  <td class="r"><b>${tk(p.price)}</b></td>
  <td>${editable ? `<form method="post" action="/inventory/agent/${p.id}/discount" class="disc-form"><input name="discount_price" type="number" min="1" value="${esc(p.discount_price ?? '')}" placeholder="—" aria-label="Discount price for ${esc(p.name)}"><button class="btn ghost sm">Save</button></form>` : (hasDisc ? tk(p.discount_price) : '—')}</td>
  <td>${hasDisc ? (editable ? `<form method="post" action="/inventory/agent/${p.id}/discount" class="inline"><input type="hidden" name="on" value="${p.discount_on ? 0 : 1}"><button class="switch disc ${p.discount_on ? 'on' : ''}" title="${p.discount_on ? 'Agents see the discount — click to hide it' : 'Hidden from agents — click to show it'}"><i></i><span>${p.discount_on ? 'On' : 'Off'}</span></button></form>` : (p.discount_on ? 'On' : 'Off')) : '<span class="muted">—</span>'}</td>
  <td>${editable ? `<form method="post" action="/inventory/agent/${p.id}/stockout" class="inline"><input type="hidden" name="out" value="${p.stock_out ? 0 : 1}"><button class="so-btn ${p.stock_out ? 'is-out' : ''}" title="${p.stock_out ? 'Agents see Stock out — click to show Available' : 'Agents see Available — click to mark Stock out'}">${p.stock_out ? '● Stock out' : 'Stock out'}</button></form>` : `<span class="so-btn ${p.stock_out ? 'is-out' : ''}">${p.stock_out ? '● Stock out' : 'Available'}</span>`}</td>
  <td class="agent-sees">${v.out ? '<span class="ag-pill out">Stock out</span>' : '<span class="ag-pill in">Available</span>'} ${v.discount ? `<s class="muted">${tk(p.price)}</s> <b class="disc-on">${tk(v.discount)}</b>` : tk(p.price)}</td>
</tr>`;
    };

    const body = `${inventoryTabs('agent')}
<div class="grid2 agent-top">
<section class="card">
  <div class="row"><h2>Agent price list</h2><span class="badge ${c.on ? 's-delivered' : 's-cancelled'}">${c.on ? '● On' : 'Off'}</span></div>
  <p class="muted">Support agents open this link, sign in once with their agent login and stay signed in. They see only <b>product name, price, discount price</b> (when switched on) and <b>Available / Stock out</b> — no costs, no stock numbers, no billing.</p>
  <span class="copy"><input readonly value="${esc(c.url)}" id="agent-url"><button type="button" class="btn ghost sm" data-copy="agent-url">Copy</button><a class="btn ghost sm" href="${esc(c.url)}" target="_blank" rel="noopener">Open</a></span>
  ${editable ? `<details class="more"><summary>Change link / turn off</summary>
  <form method="post" action="/inventory/agent/settings" class="mt"><label>Link <input name="agent_url" value="${esc(c.url)}"></label>
  <label class="check"><input type="hidden" name="on" value="0"><input type="checkbox" name="on" value="1" ${c.on ? 'checked' : ''}> Agent price list is on</label><button class="btn sm">Save</button></form>
  <p class="muted small">The domain must point to this server. The same page also works at <code>${esc(ctx.baseUrl(req))}/prices</code>.</p></details>` : ''}
</section>
<section class="card" id="agents">
  <h2>Agent logins <small class="muted">${agents.length}</small></h2>
  ${agents.length ? `<table class="agents-table"><thead><tr><th>Agent</th><th>Last seen</th><th></th></tr></thead><tbody>
  ${agents.map((a) => `<tr class="${a.active ? '' : 'muted'}"><td><b>${esc(a.name)}</b><br><small class="muted">${esc(a.username)} · ${a.devices} device${a.devices === 1 ? '' : 's'} signed in${a.active ? '' : ' · disabled'}</small></td><td><small>${esc(when(a.last_seen_at))}</small></td>
  <td class="r nowrap">${editable ? `<details class="rowmenu"><summary aria-label="Agent actions">⋮</summary><div class="menu">
    <form method="post" action="/inventory/agent/users/${a.id}" class="pw-form"><input type="hidden" name="action" value="password"><input name="password" type="text" placeholder="New password" minlength="6" required><button class="mi">🔑 Set password</button></form>
    <form method="post" action="/inventory/agent/users/${a.id}"><input type="hidden" name="action" value="signout"><button class="mi">↪ Sign out all devices</button></form>
    <form method="post" action="/inventory/agent/users/${a.id}"><input type="hidden" name="action" value="${a.active ? 'disable' : 'enable'}"><button class="mi">${a.active ? '⏸ Disable' : '▶ Enable'}</button></form>
    <hr><form method="post" action="/inventory/agent/users/${a.id}"><input type="hidden" name="action" value="delete"><button class="mi danger" data-confirm="Delete agent login ${esc(a.username)}?">🗑 Delete</button></form>
  </div></details>` : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No agent logins yet. Add one below and give the username and password to your support agent.</p>'}
  ${editable ? `<form method="post" action="/inventory/agent/users" class="agent-add"><input name="name" placeholder="Agent name" required><input name="username" placeholder="username" required autocomplete="off" pattern="[A-Za-z0-9._\\-]{3,32}"><input name="password" type="text" placeholder="password (6+)" minlength="6" required autocomplete="off"><button class="btn sm">+ Add agent</button></form>` : ''}
</section>
</div>
<section class="card flush ptable-card" data-live-results>
<form class="ptoolbar" method="get">
  <div class="psearch-box"><span aria-hidden="true">⌕</span><input name="q" type="search" placeholder="Search products — type 2 letters" value="${esc(search)}" autocomplete="off" data-live-search></div>
  <label class="per">Show <select name="per" data-autosubmit>${[10, 20, 50, 100].map((n) => `<option ${n === per ? 'selected' : ''}>${n}</option>`).join('')}</select> per page</label>
  ${filter ? `<input type="hidden" name="filter" value="${filter}">` : ''}${search || filter ? '<a href="/inventory/agent" class="clear">Clear</a>' : ''}
</form>
<nav class="fchips">${[['', 'All'], ['in', 'Available'], ['out', 'Stock out'], ['disc', 'Discount on']].map(([k, l]) => `<a href="${link({ filter: k, page: '' })}" class="fchip ${filter === k ? 'on' : ''}">${l} <span>${counts[k || 'all']}</span></a>`).join('')}</nav>
<div class="table-wrap"><table class="products-table agent-table"><thead><tr><th>Product</th><th class="r">Price</th><th>Discount price</th><th>Discount</th><th>Stock out</th><th>Agents see</th></tr></thead><tbody>
${rows.map(row).join('') || `<tr><td colspan="6" class="muted empty">${search ? 'No product matches.' : 'No products.'}</td></tr>`}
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

  on('GET', '/prices', (req, res) => {
    const c = cfg();
    if (!c.on) return send(res, 404, shell(S().shop, '<p class="ag-empty">The price list is turned off.</p>'), headers);
    const agent = A.fromToken(req.cookies.agent_sid);
    const staff = !agent && req.user && ctx.can(req.user, 'inventory.products:view'); // billing staff can look too
    if (!agent && !staff) return send(res, 200, shell(S().shop, loginForm(req.url_.searchParams.get('e'))), headers);
    const h = { ...headers };
    if (agent) h['Set-Cookie'] = agentCookie(req.cookies.agent_sid, SESSION_DAYS); // keep the session alive
    send(res, 200, shell(S().shop, priceList(agent ? agent.name : req.user.name, Boolean(agent)), true), h);
  }, { auth: false });

  on('POST', '/prices/login', async (req, res) => {
    const b = await formBody(req);
    const ip = ipOf(req);
    if (blocked(ip)) return redirect(res, '/prices?e=wait');
    const token = A.login(b.get('username'), b.get('password'));
    if (!token) {
      const f = failed.get(ip) || [0, 0]; failed.set(ip, [f[0] + 1, Date.now() + 15 * 60e3]);
      return redirect(res, '/prices?e=bad');
    }
    failed.delete(ip);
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
  <button>Sign in</button></form>`;
  }

  function priceList(who, isAgent) {
    const products = repo.listProducts({ sort: 'name_asc' }).map((p) => ({ ...p, ...agentView(p) }));
    const avail = products.filter((p) => !p.out).length;
    const cats = [...new Set(products.map((p) => p.category).filter(Boolean))].sort();
    return `<div class="ag-who"><span>Signed in as <b>${esc(who)}</b> · ${products.length} products</span>${isAgent ? '<form method="post" action="/prices/logout"><button class="ag-link">Sign out</button></form>' : ''}</div>
<div class="ag-tools">
  <input type="search" id="ag-q" placeholder="Search product…" autocomplete="off">
  <div class="ag-filters"><button type="button" class="on" data-f="">All <span>${products.length}</span></button><button type="button" data-f="in">Available <span>${avail}</span></button><button type="button" data-f="out">Stock out <span>${products.length - avail}</span></button><button type="button" data-f="disc">Discount <span>${products.filter((p) => p.discount).length}</span></button></div>
  ${cats.length > 1 ? `<select id="ag-cat"><option value="">All categories</option>${cats.map((x) => `<option>${esc(x)}</option>`).join('')}</select>` : ''}
</div>
<ul class="ag-list" id="ag-list">
${products.map((p) => `<li class="${p.out ? 'is-out' : ''}" data-s="${esc(`${p.name} ${p.sku || ''} ${p.category || ''}`.toLowerCase())}" data-out="${p.out ? 1 : 0}" data-disc="${p.discount ? 1 : 0}" data-cat="${esc(p.category || '')}">
  ${p.image_url ? `<img src="${esc(p.image_url)}" alt="" loading="lazy">` : `<span class="ag-ph">${esc(p.name.slice(0, 2).toUpperCase())}</span>`}
  <div class="ag-main"><b>${esc(p.name)}</b>${p.sku ? `<small>${esc(p.sku)}</small>` : ''}</div>
  <div class="ag-price">${p.discount ? `<s>${tk(p.price)}</s><b class="ag-disc">${tk(p.discount)}</b><small class="ag-save">save ${tk(p.price - p.discount)}</small>` : `<b>${tk(p.price)}</b>`}</div>
  <span class="ag-badge ${p.out ? 'out' : 'in'}">${p.out ? 'Stock out' : 'Available'}</span>
</li>`).join('')}
</ul>
<p class="ag-empty" id="ag-none" hidden>No product matches.</p>`;
  }

  function shell(shop, body, list = false) {
    const now = new Date(Date.now() + Number(String(ctx.tz).match(/-?\d+/)?.[0] || 6) * 3600e3).toISOString().slice(11, 16);
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${esc(shop.name)} — price list</title>
<style>
*{box-sizing:border-box}body{margin:0;font:15px/1.45 Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f4f3ee;color:#18241e}
header{position:sticky;top:0;z-index:5;background:#16241c;color:#fff;padding:14px 18px;display:flex;align-items:center;justify-content:space-between;gap:10px}
header b{font-size:1.05rem}header small{opacity:.7}.wrap{max-width:860px;margin:0 auto;padding:14px}
.ag-who{display:flex;justify-content:space-between;align-items:center;gap:10px;font-size:.85rem;color:#5d6862;margin-bottom:8px}.ag-who form{margin:0}
.ag-link{background:none;border:0;color:#2f7d4f;font:600 .85rem inherit;cursor:pointer;padding:4px}
.ag-tools{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px;position:sticky;top:56px;z-index:4;background:#f4f3ee;padding:6px 0}
#ag-q{flex:1 1 240px;padding:12px 14px;border:1.5px solid #ddd9cf;border-radius:12px;font:inherit;background:#fff}#ag-q:focus{outline:none;border-color:#2f7d4f;box-shadow:0 0 0 4px rgba(47,125,79,.12)}
#ag-cat{padding:10px;border:1.5px solid #ddd9cf;border-radius:12px;font:inherit;background:#fff}
.ag-filters{display:flex;gap:6px;flex-wrap:wrap}.ag-filters button{border:1px solid #ddd9cf;background:#fff;border-radius:99px;padding:8px 13px;font:600 .85rem/1 inherit;cursor:pointer;color:#3d4a43}
.ag-filters button span{font-size:.72rem;background:#efede6;border-radius:99px;padding:2px 7px;margin-left:3px}.ag-filters button.on{background:#2f7d4f;border-color:#2f7d4f;color:#fff}.ag-filters button.on span{background:rgba(255,255,255,.25)}
.ag-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.ag-list li{display:grid;grid-template-columns:48px 1fr auto auto;align-items:center;gap:12px;background:#fff;border:1px solid #e6e3da;border-radius:14px;padding:10px 12px;animation:in .3s ease backwards}
.ag-list li.is-out{background:#fdf1f0;border-color:#f3c9c4}.ag-list li.is-out .ag-main b{color:#7a2a22}
.ag-list img,.ag-ph{width:48px;height:48px;border-radius:10px;object-fit:cover;background:#efede6;display:grid;place-items:center;font-weight:700;font-size:.8rem;color:#7c857f}
.ag-main{min-width:0;display:flex;flex-direction:column}.ag-main b{font-weight:600}.ag-main small{color:#7c857f;font-size:.78rem}
.ag-price{text-align:right;display:flex;flex-direction:column;align-items:flex-end;line-height:1.2}.ag-price b{font-size:1.05rem}.ag-price s{color:#9aa19c;font-size:.82rem}
.ag-disc{color:#c62828}.ag-save{color:#c62828;font-size:.72rem;font-weight:600}
.ag-badge{font-size:.78rem;font-weight:700;padding:5px 10px;border-radius:99px;white-space:nowrap}.ag-badge.in{background:#e3f4e8;color:#1f6b3d}.ag-badge.out{background:#c62828;color:#fff}
.ag-empty{text-align:center;color:#7c857f;padding:30px}
.ag-login{max-width:360px;margin:8vh auto;background:#fff;border:1px solid #e6e3da;border-radius:18px;padding:26px;display:flex;flex-direction:column;gap:12px;box-shadow:0 10px 30px rgba(24,36,30,.08);animation:in .4s ease backwards}
.ag-login h1{margin:0;font-size:1.4rem}.ag-login .muted{color:#7c857f;margin:0;font-size:.9rem}.ag-login label{display:flex;flex-direction:column;gap:4px;font-weight:600;font-size:.88rem}
.ag-login input{padding:12px;border:1.5px solid #ddd9cf;border-radius:10px;font:inherit}.ag-login input:focus{outline:none;border-color:#2f7d4f}
.ag-login button{padding:12px;border:0;border-radius:10px;background:#2f7d4f;color:#fff;font:700 1rem inherit;cursor:pointer}.ag-err{background:#fdecea;color:#a61f1f;border-radius:8px;padding:8px 10px;margin:0;font-size:.88rem}
@keyframes in{from{opacity:0;transform:translateY(4px)}}
@media(max-width:560px){.ag-list li{grid-template-columns:42px 1fr auto;}.ag-badge{grid-column:2/4;justify-self:start}.ag-list img,.ag-ph{width:42px;height:42px}}
</style></head><body>
<header><b>${esc(shop.name)} · Price list</b>${list ? `<small>updated ${now} · refreshes every minute</small>` : ''}</header>
<main class="wrap">${body}</main>
${list ? `<script>
(()=>{const q=document.getElementById('ag-q');if(!q)return;const items=[...document.querySelectorAll('#ag-list li')];const cat=document.getElementById('ag-cat');let f='';
const key='ag-state';try{const s=JSON.parse(sessionStorage.getItem(key)||'{}');q.value=s.q||'';f=s.f||'';if(cat&&s.c)cat.value=s.c;}catch(e){}
const apply=()=>{const words=q.value.toLowerCase().split(/\\s+/).filter(Boolean);let n=0;
items.forEach(li=>{const ok=words.every(w=>li.dataset.s.includes(w))&&(!f||(f==='in'&&li.dataset.out==='0')||(f==='out'&&li.dataset.out==='1')||(f==='disc'&&li.dataset.disc==='1'))&&(!cat||!cat.value||li.dataset.cat===cat.value);li.hidden=!ok;if(ok)n++;});
document.getElementById('ag-none').hidden=n>0;document.querySelectorAll('.ag-filters button').forEach(b=>b.classList.toggle('on',b.dataset.f===f));
try{sessionStorage.setItem(key,JSON.stringify({q:q.value,f,c:cat?cat.value:''}));}catch(e){}};
q.addEventListener('input',apply);cat&&cat.addEventListener('change',apply);document.querySelectorAll('.ag-filters button').forEach(b=>b.addEventListener('click',()=>{f=b.dataset.f;apply();}));apply();
setInterval(()=>{if(document.activeElement!==q||!q.value)location.reload();},60000);})();
</script>` : ''}</body></html>`;
  }
}
