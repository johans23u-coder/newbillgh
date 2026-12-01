// Support-agent price list: a secret public link that shows only product name, photo, price,
// discount price (when switched on) and Available / Stock out. No login, no stock numbers, no costs.
// Billing side: red "Stock out" button + discount price + discount on/off per product.
import { newToken } from './auth.js';
import { esc } from './views.js';

const tk = (n) => `৳${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;

export function install(ctx) {
  const { on, repo, db, redirect, formBody, send, back, S } = ctx;
  const q = (sql) => db.prepare(sql);
  for (const [col, ddl] of [['stock_out', 'INTEGER NOT NULL DEFAULT 0'], ['discount_price', 'INTEGER'], ['discount_on', 'INTEGER NOT NULL DEFAULT 0']]) {
    if (!q('PRAGMA table_info(products)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE products ADD COLUMN ${col} ${ddl}`);
  }

  const cfg = () => { const st = repo.getSettings(); return { token: st.agent_link_token || '', on: st.agent_link_on !== '0' }; };
  const ensureToken = () => { let { token } = cfg(); if (!token) { token = newToken().slice(0, 24); repo.setSettings({ agent_link_token: token }); } return token; };
  const agentUrl = (req) => `${ctx.baseUrl ? ctx.baseUrl(req) : ''}/agent/${ensureToken()}`;

  /** What agents see for a product. */
  const agentView = (p) => ({
    out: Boolean(p.stock_out),
    discount: p.discount_on && p.discount_price > 0 && p.discount_price < p.price ? p.discount_price : null,
  });
  ctx.agentLink = { cfg, agentView, url: agentUrl };

  // -------- billing side --------
  on('POST', '/products/:id/stockout', async (req, res, { id }) => {
    const b = await formBody(req);
    const p = repo.getProduct(id);
    if (!p || p.deleted_at) return redirect(res, back(req, '/products'), { type: 'error', text: 'Product not found' });
    const out = b.get('out') === '1';
    q('UPDATE products SET stock_out = ? WHERE id = ?').run(out ? 1 : 0, id);
    redirect(res, back(req, '/products'), { type: 'ok', text: `${p.name}: ${out ? 'Stock out' : 'Available'} on the agent link` });
  }, { perm: 'inventory.products:edit' });

  on('POST', '/products/:id/discount', async (req, res, { id }) => {
    const b = await formBody(req);
    const p = repo.getProduct(id);
    if (!p || p.deleted_at) return redirect(res, back(req, '/products'), { type: 'error', text: 'Product not found' });
    const turnOn = b.get('on') === '1';
    if (turnOn && !(p.discount_price > 0 && p.discount_price < p.price)) {
      return redirect(res, back(req, '/products'), { type: 'error', text: `${p.name}: set a discount price lower than ${tk(p.price)} first (Edit product)` });
    }
    q('UPDATE products SET discount_on = ? WHERE id = ?').run(turnOn ? 1 : 0, id);
    redirect(res, back(req, '/products'), { type: 'ok', text: `${p.name}: discount ${turnOn ? `on (${tk(p.discount_price)})` : 'off'}` });
  }, { perm: 'inventory.products:edit' });

  /** Discount price typed on the product form ('' = none). */
  ctx.saveDiscountPrice = (id, value, price) => {
    const v = String(value ?? '').trim();
    if (v === '') { q('UPDATE products SET discount_price = NULL, discount_on = 0 WHERE id = ?').run(id); return; }
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n <= 0) throw new ctx.UserError('Discount price must be a number above 0');
    if (n >= Number(price)) throw new ctx.UserError('Discount price must be lower than the selling price');
    q('UPDATE products SET discount_price = ? WHERE id = ?').run(n, id);
  };

  on('POST', '/products/agent-link', async (req, res) => {
    const b = await formBody(req);
    const action = b.get('action');
    if (action === 'new') repo.setSettings({ agent_link_token: newToken().slice(0, 24) });
    if (action === 'off') repo.setSettings({ agent_link_on: '0' });
    if (action === 'on') { ensureToken(); repo.setSettings({ agent_link_on: '1' }); }
    redirect(res, back(req, '/products'), { type: 'ok', text: action === 'new' ? 'New agent link made — the old link no longer works' : action === 'off' ? 'Agent link turned off' : 'Agent link is on' });
  }, { perm: 'inventory.products:edit' });

  /** Small panel on the products page. */
  ctx.agentLinkPanel = (req) => {
    const c = cfg();
    const url = agentUrl(req);
    return `<details class="bc-pop agent-pop"><summary class="btn ghost">🔗 Agent link</summary><div class="pop wide">
  <b>Price list for support agents</b>
  <p class="muted">Agents see only product name, price, discount price and <b>Available / Stock out</b>. No login needed — share it only with your team.</p>
  ${c.on ? `<span class="copy"><input readonly value="${esc(url)}" id="agent-url"><button type="button" class="btn ghost sm" data-copy="agent-url">Copy</button></span>
  <div class="agent-actions"><a class="btn sm" href="${esc(url)}" target="_blank" rel="noopener">Open</a>
  <form method="post" action="/products/agent-link"><input type="hidden" name="action" value="new"><button class="link" data-confirm="Make a new link? The old link stops working.">New link</button></form>
  <form method="post" action="/products/agent-link"><input type="hidden" name="action" value="off"><button class="link danger">Turn off</button></form></div>`
    : `<p class="warn">The agent link is off.</p><form method="post" action="/products/agent-link"><input type="hidden" name="action" value="on"><button class="btn sm">Turn on</button></form>`}
  </div></details>`;
  };

  // -------- public page for agents --------
  on('GET', '/agent/:token', (req, res, { token }) => {
    const c = cfg();
    const ok = Boolean(c.on && c.token && token.length === c.token.length && ctx.safeEqual(token, c.token));
    const headers = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' };
    if (!ok) return send(res, 404, page(S().shop, '<p class="ag-empty">This link is not active. Ask the shop for the current link.</p>', 0), headers);
    const products = repo.listProducts().map((p) => ({ ...p, ...agentView(p) }));
    const avail = products.filter((p) => !p.out).length;
    const cats = [...new Set(products.map((p) => p.category).filter(Boolean))].sort();
    const body = `<div class="ag-tools">
  <input type="search" id="ag-q" placeholder="Search product…" autocomplete="off" autofocus>
  <div class="ag-filters"><button type="button" class="on" data-f="">All <span>${products.length}</span></button><button type="button" data-f="in">Available <span>${avail}</span></button><button type="button" data-f="out">Stock out <span>${products.length - avail}</span></button><button type="button" data-f="disc">Discount <span>${products.filter((p) => p.discount).length}</span></button></div>
  ${cats.length > 1 ? `<select id="ag-cat"><option value="">All categories</option>${cats.map((c2) => `<option>${esc(c2)}</option>`).join('')}</select>` : ''}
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
    send(res, 200, page(S().shop, body, products.length), headers);
  }, { auth: false });

  function page(shop, body, n) {
    const now = new Date(Date.now() + Number(String(ctx.tz).match(/-?\d+/)?.[0] || 6) * 3600e3).toISOString().slice(11, 16);
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${esc(shop.name)} — price list</title>
<style>
*{box-sizing:border-box}body{margin:0;font:15px/1.45 Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f4f3ee;color:#18241e}
header{position:sticky;top:0;z-index:5;background:#16241c;color:#fff;padding:14px 18px;display:flex;align-items:center;justify-content:space-between;gap:10px}
header b{font-size:1.05rem}header small{opacity:.7}.wrap{max-width:860px;margin:0 auto;padding:14px}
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
@keyframes in{from{opacity:0;transform:translateY(4px)}}
@media(max-width:560px){.ag-list li{grid-template-columns:42px 1fr auto;}.ag-badge{grid-column:2/4;justify-self:start}.ag-list img,.ag-ph{width:42px;height:42px}}
</style></head><body>
<header><b>${esc(shop.name)} · Price list</b><small>${n ? `${n} products · ` : ''}updated ${now} · refreshes every minute</small></header>
<main class="wrap">${body}</main>
<script>
(()=>{const q=document.getElementById('ag-q');if(!q)return;const items=[...document.querySelectorAll('#ag-list li')];const cat=document.getElementById('ag-cat');let f='';
const key='ag-state';try{const s=JSON.parse(sessionStorage.getItem(key)||'{}');q.value=s.q||'';f=s.f||'';if(cat&&s.c)cat.value=s.c;}catch(e){}
const apply=()=>{const words=q.value.toLowerCase().split(/\\s+/).filter(Boolean);let n=0;
items.forEach(li=>{const ok=words.every(w=>li.dataset.s.includes(w))&&(!f||(f==='in'&&li.dataset.out==='0')||(f==='out'&&li.dataset.out==='1')||(f==='disc'&&li.dataset.disc==='1'))&&(!cat||!cat.value||li.dataset.cat===cat.value);li.hidden=!ok;if(ok)n++;});
document.getElementById('ag-none').hidden=n>0;document.querySelectorAll('.ag-filters button').forEach(b=>b.classList.toggle('on',b.dataset.f===f));
try{sessionStorage.setItem(key,JSON.stringify({q:q.value,f,c:cat?cat.value:''}));}catch(e){}};
q.addEventListener('input',apply);cat&&cat.addEventListener('change',apply);document.querySelectorAll('.ag-filters button').forEach(b=>b.addEventListener('click',()=>{f=b.dataset.f;apply();}));apply();
setInterval(()=>{if(document.activeElement!==q||!q.value)location.reload();},60000);})();
</script></body></html>`;
  }
}
