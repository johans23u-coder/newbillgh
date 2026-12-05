// Garnish Hunt Billing — small progressive enhancements. Everything works without JS too.
const fmt = (n) => '৳' + Math.round(n).toLocaleString('en-IN');
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// Orders list: row ⋮ menus and tag pop-ups are sent as <template> and built only when opened (a long list stays light)
document.addEventListener('toggle', (e) => {
  const d = e.target;
  if (!(d instanceof HTMLDetailsElement) || !d.open) return;
  const tpl = d.querySelector(':scope > template.lazy');
  if (tpl) tpl.replaceWith(tpl.content.cloneNode(true));
}, true);

/**
 * Keep a page's product list fresh without reloading the tab: re-reads the page in the background
 * (at most every 15 s, while you search) and swaps in the newest catalogue, e.g. products just added.
 */
function freshCatalog(scriptId, apply) {
  let at = Date.now(); let busy = false;
  return async () => {
    if (busy || Date.now() - at < 15000) return false;
    busy = true; at = Date.now();
    try {
      const html = await (await fetch(location.href, { credentials: 'same-origin', headers: { Accept: 'text/html' } })).text();
      const el = new DOMParser().parseFromString(html, 'text/html').getElementById(scriptId);
      if (!el) return false;
      return apply(JSON.parse(el.textContent || '[]'));
    } catch { return false; } finally { busy = false; }
  };
}

// Live catalogue: New order / New purchase / edit order check every few seconds (and when you come back to the tab or
// click a product search box) whether products changed; if so the product lists update without reloading the page.
(() => {
  const ids = ['catalog', 'p-catalog'].filter((id) => document.getElementById(id));
  if (!ids.length) return;
  const pageFor = { catalog: '/orders/new', 'p-catalog': '/purchases/new' };
  let stamp = null; let busy = false;
  const pull = async () => {
    const docOf = async (url) => new DOMParser().parseFromString(await (await fetch(url, { credentials: 'same-origin', headers: { Accept: 'text/html' } })).text(), 'text/html');
    let doc = await docOf(location.href);
    for (const id of ids) {
      let el = doc.getElementById(id);
      if (!el) { doc = await docOf(pageFor[id]); el = doc.getElementById(id); }
      if (!el) continue;
      try { document.dispatchEvent(new CustomEvent('catalog:fresh', { detail: { id, list: JSON.parse(el.textContent || '[]') } })); } catch { /* ignore */ }
    }
  };
  const check = async () => {
    if (busy || document.hidden) return;
    busy = true;
    try {
      const d = await (await fetch('/products/stamp', { credentials: 'same-origin', headers: { Accept: 'application/json' } })).json();
      if (stamp !== null && d.v !== stamp) await pull();
      stamp = d.v;
    } catch { /* offline: try again later */ } finally { busy = false; }
  };
  check();
  setInterval(check, 6000);
  document.addEventListener('visibilitychange', check);
  window.addEventListener('focus', check);
  document.addEventListener('focusin', (e) => { if (e.target.closest?.('[data-qpick], #psearch')) check(); });
})();

/** Fill a search dropdown 20 rows at a time; the next rows load as you scroll down (or arrow past the last one). */
function lazyFill(list, items, row, heads = {}, step = 20) {
  let shown = 0;
  list.innerHTML = '';
  list._more = () => {
    if (shown >= items.length) return false;
    const end = Math.min(items.length, shown + step);
    let html = '';
    for (let i = shown; i < end; i++) html += (heads[i] || '') + row(items[i], i);
    list.insertAdjacentHTML('beforeend', html);
    shown = end;
    return true;
  };
  list._upTo = (i) => { while (shown <= i && list._more()) { /* load until row i exists */ } };
  list._more();
  if (!list._lazy) {
    list._lazy = true;
    list.addEventListener('scroll', () => { if (list.scrollTop + list.clientHeight >= list.scrollHeight - 80) list._more?.(); }, { passive: true });
  }
}

/**
 * Batch picker popup (order form + packing). options: [{ key, label, qty, expired, note }].
 * Resolves with the chosen key, or null when closed. Keys 1–9 pick, Esc closes.
 */
function pickBatch({ title, sub = '', options }) {
  return new Promise((resolve) => {
    const e = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const prev = document.activeElement;
    const ov = document.createElement('div');
    ov.className = 'bp-overlay';
    ov.innerHTML = `<div class="bp-box" role="dialog" aria-modal="true" aria-label="${e(title)}">
      <h3>${e(title)}</h3>${sub ? `<p class="muted">${e(sub)}</p>` : ''}
      <div class="bp-list">${options.map((o, i) => `<button type="button" class="bp-opt ${o.expired ? 'bp-exp' : ''} ${o.on ? 'on' : ''}" data-k="${e(o.key)}" ${o.disabled ? 'disabled' : ''}>
        <kbd>${i + 1}</kbd><span class="bp-label"><b>${e(o.label)}</b>${o.note ? `<small>${e(o.note)}</small>` : ''}</span>
        ${o.qty != null ? `<span class="bp-qty">${o.qty} in stock</span>` : ''}${o.expired ? '<span class="bp-badge">⚠ expired</span>' : ''}</button>`).join('')}</div>
      <button type="button" class="link bp-close">Cancel (Esc)</button></div>`;
    const done = (k) => { document.removeEventListener('keydown', onKey, true); ov.remove(); prev?.focus?.(); resolve(k); };
    const choose = (btn) => {
      if (!btn || btn.disabled) return;
      if (btn.classList.contains('bp-exp') && !confirm('This batch is past its expiry date. Use it anyway?')) return;
      done(btn.dataset.k);
    };
    const onKey = (ev) => {
      if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); done(null); return; }
      const n = Number(ev.key);
      if (n >= 1 && n <= 9) { ev.preventDefault(); ev.stopPropagation(); choose($$('.bp-opt', ov)[n - 1]); return; }
      if (ev.key === 'Enter' && !ev.target.closest?.('.bp-box')) { ev.preventDefault(); ev.stopPropagation(); }
    };
    ov.addEventListener('click', (ev) => { if (ev.target === ov || ev.target.closest('.bp-close')) done(null); else choose(ev.target.closest('.bp-opt')); });
    document.addEventListener('keydown', onKey, true);
    document.body.appendChild(ov);
    ($('.bp-opt.on', ov) || $('.bp-opt:not([disabled])', ov))?.focus({ preventScroll: true });
  });
}

// ---------- order form ----------
(() => {
  const form = document.getElementById('order-form');
  if (!form) return;
  const tbody = $('#items tbody', form);
  const tpl = document.getElementById('item-row');
  const num = (name) => Number(form.elements[name]?.value) || 0;
  const dc = form.elements.delivery_charge;
  const zone = form.elements.delivery_zone;
  let catalog = [];
  try { catalog = JSON.parse(document.getElementById('catalog')?.textContent || '[]'); } catch { /* ignore */ }
  const byId = new Map(catalog.map((p) => [String(p.id), p]));
  // new products added in another tab appear here without reloading
  const applyCatalog = (fresh) => {
    if (!Array.isArray(fresh)) return false;
    const before = JSON.stringify(catalog);
    catalog.splice(0, catalog.length, ...fresh);
    byId.clear(); for (const p of catalog) byId.set(String(p.id), p);
    return JSON.stringify(catalog) !== before;
  };
  const refreshCatalog = freshCatalog('catalog', applyCatalog);
  document.addEventListener('catalog:fresh', (e) => { if (e.detail.id === 'catalog') applyCatalog(e.detail.list); });
  const escH = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function recalc() {
    let subtotal = 0;
    $$('tr', tbody).forEach((tr) => {
      const p = byId.get(tr.querySelector('[name="product_id"]').value);
      const qty = Number(tr.querySelector('[name="qty"]').value) || 0;
      const pin = tr.querySelector('[name="price"]');
      const price = pin && pin.value !== '' ? Math.max(0, Number(pin.value) || 0) : (p ? p.price : 0);
      if (pin && p) { // price changed by hand: show the usual price and how much less / more
        const diff = price - p.price; const pct = p.price ? Math.round((diff / p.price) * 100) : 0;
        const lst = tr.querySelector('.it-list');
        if (lst) { lst.textContent = diff ? `${diff < 0 ? '' : '+'}${pct}% · usual ${fmt(p.price)}` : ''; lst.className = `it-list ${diff < 0 ? 'warn-text' : ''}`; }
        tr.classList.toggle('price-cut', diff < 0);
      }
      const gift = Boolean(pin && p && pin.value !== '' && price === 0); // 🎁 price ৳0 = a gift
      const gk = tr.querySelector('[name="gift_kind"]');
      if (gift && !tr.classList.contains('gift-row') && gk && !gk.value) { // a new gift line: the first is an order count gift; from the second, ask which kind
        const others = $$('tr.gift-row', tbody).filter((r) => r !== tr).length;
        gk.value = 'purchase';
        if (others && window.giftAsk) window.giftAsk(p.name, (contest) => { gk.value = contest ? 'contest' : 'purchase'; recalc(); });
      }
      if (!gift && gk) gk.value = '';
      tr.classList.toggle('gift-row', gift);
      tr.classList.toggle('contest-row', gift && gk?.value === 'contest');
      if (gift) { const lst = tr.querySelector('.it-list'); if (lst) { lst.textContent = gk?.value === 'contest' ? '🏆 Contest gift ▾' : '🎁 Order count gift ▾'; lst.className = `it-list gift-text ${gk?.value === 'contest' ? 'gk-contest' : 'gk-count'}`; lst.title = 'Tap to change: order count gift or contest gift'; } }
      tr.classList.toggle('over', Boolean(p) && qty > p.stock);
      $('.line', tr).textContent = fmt(price * qty);
      subtotal += price * qty;
    });
    const empty = document.getElementById('items-empty');
    if (empty) empty.hidden = tbody.children.length > 0;
    const warn = document.getElementById('stock-warn');
    if (warn) warn.hidden = !$$('tr.over', tbody).length;
    const total = Math.max(0, subtotal + num('delivery_charge') - num('discount'));
    // price cut + discount compared with the inventory (regular) prices
    let listSum = 0; $$('tr', tbody).forEach((tr) => { if (tr.classList.contains('gift-row')) return; const p = byId.get(tr.querySelector('[name="product_id"]').value); listSum += (p ? (p.reg ?? p.price) : 0) * (Number(tr.querySelector('[name="qty"]').value) || 0); }); // gifts don't count as a price cut
    const cut = listSum ? Math.round(((listSum - (subtotal - num('discount'))) / listSum) * 100) : 0;
    const cutEl = document.getElementById('price-cut');
    if (cutEl) { cutEl.hidden = cut <= 0; cutEl.className = 'price-cut-note'; cutEl.textContent = `${cut}% below the regular prices (${fmt(listSum - (subtotal - num('discount')))})`; }
    $('#subtotal').textContent = fmt(subtotal);
    $('#total').textContent = fmt(total);
    $('#cod').textContent = fmt(Math.max(0, total - num('paid')));
  }

  (window.__qpAdd ||= {}).order = (id) => addRow({ product_id: id, qty: 1, ask: true });
  function addRow(item) {
    const p = byId.get(String(item.product_id));
    if (!p) return null;
    const existing = $$('tr', tbody).find((r) => r.querySelector('[name="product_id"]').value === String(p.id));
    if (existing) { // same product again → just add to its quantity
      const q = existing.querySelector('[name="qty"]'); q.value = (Number(q.value) || 0) + (Number(item.qty) || 1);
      existing.classList.remove('flash-row'); void existing.offsetWidth; existing.classList.add('flash-row');
      recalc(); return existing;
    }
    tbody.appendChild(tpl.content.cloneNode(true));
    const tr = tbody.lastElementChild;
    tr.querySelector('[name="product_id"]').value = p.id;
    tr.querySelector('[name="qty"]').value = item.qty || 1;
    const pin = tr.querySelector('[name="price"]'); if (pin) pin.value = item.price !== undefined && item.price !== null && item.price !== '' ? item.price : p.price;
    const gkIn = tr.querySelector('[name="gift_kind"]'); if (gkIn && item.gift_kind) gkIn.value = item.gift_kind;
    $('.it-img', tr).innerHTML = p.img ? `<img src="${escH(p.img)}" alt="">` : `<span class="ph">${escH(p.name.slice(0, 2).toUpperCase())}</span>`;
    $('.it-name', tr).textContent = p.name;
    $('.it-meta', tr).textContent = `${p.sku ? `${p.sku} · ` : ''}${fmt(p.price)} · ${p.stock} in stock`;
    $('.it-lot', tr).textContent = p.lot;
    if (p.batches?.length > 1) {
      setBatch(tr, p, item.lot_key || '');
      if (item.ask) chooseBatch(tr, p);
    }
    tr.classList.add('row-in');
    recalc();
    return tr;
  }
  // Products with more than one batch in stock: pick the batch (or leave it on oldest first)
  function setBatch(tr, p, key) {
    tr.querySelector('[name="lot_key"]').value = key;
    const b = p.batches.find((x) => x.k === key);
    const el = $('.it-lot', tr);
    el.innerHTML = `${b ? `🏷 <b>${escH(b.label)}</b>${b.exp ? ' <span class="error-text">⚠ expired</span>' : ''}` : `🏷 Auto — oldest batch first${p.lot ? ` (${escH(p.lot)})` : ''}`} · ${p.batches.length} batches <button type="button" class="link pick-batch">change</button>`;
    tr.classList.toggle('batch-set', Boolean(b));
  }
  async function chooseBatch(tr, p) {
    const cur = tr.querySelector('[name="lot_key"]').value;
    const qty = Number(tr.querySelector('[name="qty"]').value) || 1;
    const k = await pickBatch({
      title: `Which batch of ${p.name}?`,
      sub: 'This product has more than one lot / expiry in stock. Choose the one to send, so returns go back to the right batch.',
      options: [{ key: '', label: 'Auto — oldest batch first', note: p.lot ? `next: ${p.lot}` : 'first in, first out', on: !cur },
        ...p.batches.map((b) => ({ key: b.k, label: b.label, qty: b.qty, expired: b.exp, on: b.k === cur, note: b.qty < qty ? `only ${b.qty} — the rest comes from the next batch` : '' }))],
    });
    if (k !== null && tr.isConnected) setBatch(tr, p, k);
  }
  tbody.addEventListener('click', (e) => {
    const btn = e.target.closest('.pick-batch');
    if (!btn) return;
    const tr = btn.closest('tr');
    const p = byId.get(tr.querySelector('[name="product_id"]').value);
    if (p) chooseBatch(tr, p);
  });

  let items = [];
  try { items = JSON.parse(form.dataset.items || '[]'); } catch { /* ignore */ }
  items.forEach(addRow);
  recalc();

  tbody.addEventListener('click', (e) => {
    const lst = e.target.closest('.it-list.gift-text'); if (!lst) return;
    const tr = lst.closest('tr'); const gk = tr.querySelector('[name="gift_kind"]'); const p = byId.get(tr.querySelector('[name="product_id"]').value);
    if (gk && window.giftAsk) window.giftAsk(p?.name || 'this product', (contest) => { gk.value = contest ? 'contest' : 'purchase'; recalc(); });
  });
  // 🎁 before saving: a gift is needed on the 3rd, 5th, 7th… order, and a gift may be worth at most 10% of the other products
  form.addEventListener('submit', (e) => {
    let giftVal = 0; let others = 0; let gifts = 0;
    $$('tr', tbody).forEach((tr) => {
      const p = byId.get(tr.querySelector('[name="product_id"]').value); if (!p) return;
      const qty = Math.max(1, Number(tr.querySelector('[name="qty"]').value) || 1);
      const pin = tr.querySelector('[name="price"]'); const price = pin && pin.value !== '' ? Number(pin.value) || 0 : p.price;
      if (pin && pin.value !== '' && price === 0) { gifts++; if (tr.querySelector('[name="gift_kind"]')?.value !== 'contest') giftVal += (p.reg ?? p.price) * qty; } else others += price * qty; // contest gifts: no limit
    });
    let msg = '';
    if (form.dataset.giftNeed && !gifts) msg = form.dataset.giftNeed;
    else if (giftVal > Math.floor(others * 0.1)) msg = `Gift value ${fmt(giftVal)} is more than 10% of the other products (${fmt(others)}). Choose a gift worth up to ${fmt(Math.floor(others * 0.1))} — or mark it as a contest gift.`;
    if (msg) { e.preventDefault(); e.stopImmediatePropagation(); window.giftPop?.(msg); }
  }, true);

  // 📋 agent's order message → fill the form. Every line is shown: understood (green), guessed (yellow, staff ticks
  // "Fixed" after checking), not understood (red underline). The order can't be saved until every guess is ticked.
  const agentMsg = document.getElementById('agent-msg');
  if (agentMsg) {
    const out = document.getElementById('agent-out');
    const btn = document.getElementById('agent-fill');
    const linesEl = document.getElementById('agent-lines'); const warnsEl = document.getElementById('agent-warns');
    const keepEl = document.getElementById('agent-msg-keep');
    const setF = (name, val) => { const f = form.elements[name]; if (f && val !== undefined && val !== null && val !== '') { f.value = val; f.dispatchEvent(new Event('input', { bubbles: true })); f.dispatchEvent(new Event('change', { bubbles: true })); } };
    const KIND = { phone: 'ok', name: 'ok', address: 'ok', item: 'ok', dc: 'ok', total: 'ok', adv: 'ok', bill: 'ok', ignored: 'skip', skip: 'skip', unknown: 'bad' };
    const showLines = (d) => {
      linesEl.innerHTML = ''; warnsEl.innerHTML = '';
      (d.lines || []).forEach((l, i) => {
        if (!l.text) return;
        const li = document.createElement('li'); li.className = `pl ${l.warn ? 'warn' : KIND[l.kind] || 'skip'}`;
        const tx = document.createElement('span'); tx.className = 'pl-t'; tx.textContent = l.text;
        li.append(tx);
        if (l.field && l.kind !== 'skip') { const tg = document.createElement('small'); tg.className = 'pl-f'; tg.textContent = l.field; li.append(tg); }
        if (l.warn) {
          const w = document.createElement('small'); w.className = 'pl-w'; w.textContent = `⚠ ${l.warn}`;
          const lab = document.createElement('label'); lab.className = 'pl-fix'; lab.innerHTML = '<input type="checkbox" data-fix> Fixed';
          li.append(w, lab);
        } else if (l.kind === 'unknown') { li.title = 'Not understood — fill this in yourself; it is learned for next time'; }
        linesEl.append(li);
      });
      (d.warnings || []).forEach((w) => { const li = document.createElement('li'); li.textContent = `⚠ ${w}`; warnsEl.append(li); });
      linesEl.hidden = !linesEl.children.length; warnsEl.hidden = !warnsEl.children.length;
    };
    const fill = async () => {
      const text = agentMsg.value.trim();
      if (!text) { out.className = 'agent-paste-out'; out.textContent = ''; linesEl.hidden = true; warnsEl.hidden = true; keepEl.value = ''; return; }
      btn.disabled = true; out.className = 'agent-paste-out'; out.textContent = 'Reading…';
      try {
        const r = await fetch('/orders/agent-message', { method: 'POST', body: new URLSearchParams({ text }), headers: { Accept: 'application/json' } });
        const d = await r.json();
        showLines(d);
        if (!d.ok) { out.className = 'agent-paste-out bad'; out.textContent = `✕ ${d.error || 'Not an order message'}`; keepEl.value = ''; return; }
        if (d.items.length) { $$('tr', tbody).forEach((tr) => tr.remove()); d.items.forEach((it) => addRow({ product_id: it.product_id, qty: it.qty, price: it.price })); }
        if (d.zone) setF('delivery_zone', d.zone);
        setF('delivery_charge', d.delivery_charge);
        form.elements.paid.value = d.paid || 0;
        setF('customer_address', d.address);
        if (d.name) setF('customer_name', d.name);
        if (d.phone) setF('customer_phone', d.phone); // last: the customer lookup runs on the number
        recalc();
        keepEl.value = text;
        const marks = linesEl.querySelectorAll('[data-fix]').length; const bad = linesEl.querySelectorAll('.pl.bad').length;
        out.className = `agent-paste-out ${marks || bad || (d.warnings || []).length ? 'warn' : 'ok'}`;
        out.textContent = `✓ Filled: ${d.phone || 'no number'} · ${d.items.length} product${d.items.length === 1 ? '' : 's'} (${d.pcs} pcs) · total ৳${d.total.toLocaleString('en-IN')}${d.paid ? ` · advance ৳${d.paid.toLocaleString('en-IN')} · bill ৳${d.bill.toLocaleString('en-IN')}` : ''}${marks ? ` · ${marks} to check (tick ✓ Fixed)` : ''}${bad ? ` · ${bad} line${bad === 1 ? '' : 's'} not understood (underlined)` : ''}`;
      } catch { out.className = 'agent-paste-out bad'; out.textContent = 'Couldn’t read the message — try again.'; } finally { btn.disabled = false; }
    };
    btn.addEventListener('click', fill);
    agentMsg.addEventListener('paste', () => setTimeout(fill, 0));
    linesEl.addEventListener('change', (e) => { const c = e.target.closest('[data-fix]'); if (c) c.closest('.pl').classList.toggle('fixed', c.checked); });
    // can't save while a guessed line isn't ticked "Fixed"
    form.addEventListener('submit', (e) => {
      if (linesEl.hidden) return;
      const open = [...linesEl.querySelectorAll('[data-fix]')].filter((c) => !c.checked);
      if (!open.length) return;
      e.preventDefault(); e.stopImmediatePropagation();
      document.getElementById('agent-paste').open = true;
      open[0].closest('.pl').scrollIntoView({ block: 'center', behavior: 'smooth' });
      open.forEach((c) => { const li = c.closest('.pl'); li.classList.remove('nudge'); void li.offsetWidth; li.classList.add('nudge'); });
      out.className = 'agent-paste-out bad'; out.textContent = `✕ Check the ${open.length} marked line${open.length === 1 ? '' : 's'} and tick ✓ Fixed before saving.`;
    }, true);
  }

  tbody.addEventListener('click', (e) => {
    if (e.target.classList.contains('remove')) {
      const tr = e.target.closest('tr');
      tr.classList.add('row-out');
      setTimeout(() => { tr.remove(); recalc(); }, 180);
    }
  });

  // ---- product search: any part of name / SKU / category, every word must match
  const sInput = document.getElementById('psearch-input');
  const sList = document.getElementById('psearch-list');
  let hits = []; let active = 0;
  const norm = (t) => String(t || '').toLowerCase();
  const mark = (text, words) => {
    let h = escH(text);
    for (const w of words) if (w) h = h.replace(new RegExp(`(${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig'), '<mark>$1</mark>');
    return h;
  };
  const orow = (p, i, words) => `<li role="option" data-i="${i}" class="${i === 0 ? 'on' : ''} ${p.off ? 'off' : ''}" ${p.off ? 'aria-disabled="true" title="Inactive product — activate it in Inventory → Products"' : ''} style="--i:${i % 20}">
      <span class="ps-img">${p.img ? `<img src="${escH(p.img)}" alt="">` : `<span class="ph">${escH(p.name.slice(0, 2).toUpperCase())}</span>`}</span>
      <span class="ps-main"><b>${mark(p.name, words)}</b><small>${p.sku ? `${mark(p.sku, words)} · ` : ''}${!words.length && p.sold ? `${p.sold} sold · ` : ''}${p.lot ? `<span class="lot-line">${escH(p.lot)}</span>` : `${p.cat ? escH(p.cat) : ''}`}</small></span>
      <span class="ps-side"><b>${fmt(p.price)}</b>${p.off ? '<small class="warn-text">inactive — not for sale</small>' : `<small class="${p.stock <= 0 ? 'error-text' : ''}">${p.stock <= 0 ? 'out of stock' : `${p.stock} in stock`}</small>`}</span></li>`;
  function search() {
    const words = norm(sInput.value).split(/\s+/).filter(Boolean);
    let heads = {};
    if (words.join('').length < 2) { // before 2 letters: the 5 best sellers first, then every product (scroll for more)
      const best = catalog.filter((p) => !p.off && p.sold > 0).sort((a, b) => b.sold - a.sold || a.name.localeCompare(b.name)).slice(0, 5);
      const rest = catalog.filter((p) => !p.off && !best.includes(p)).sort((a, b) => a.name.localeCompare(b.name));
      hits = [...best, ...rest];
      if (!hits.length || document.activeElement !== sInput) { sList.hidden = true; sInput.setAttribute('aria-expanded', 'false'); return; }
      heads = best.length ? { 0: '<li class="ps-head">🔥 Best sellers</li>', [best.length]: `<li class="ps-head">All products (${rest.length})</li>` } : { 0: `<li class="ps-head">All products (${rest.length})</li>` };
    } else {
      hits = catalog.filter((p) => { const hay = norm(`${p.name} ${p.sku} ${p.cat}`); return words.every((w) => hay.includes(w)); })
        .sort((a, b) => (a.off || 0) - (b.off || 0) || (norm(a.name).startsWith(words[0]) ? 0 : 1) - (norm(b.name).startsWith(words[0]) ? 0 : 1) || (b.stock > 0) - (a.stock > 0) || a.name.localeCompare(b.name));
      if (hits.length > 1) heads = { 0: `<li class="ps-head">${hits.length} products match</li>` };
    }
    active = 0;
    if (hits.length) lazyFill(sList, hits, (p, i) => orow(p, i, words), heads);
    else sList.innerHTML = '<li class="ps-none">No product matches. Check the spelling or add it in Inventory.</li>';
    sList.scrollTop = 0;
    sList.hidden = false; sInput.setAttribute('aria-expanded', 'true');
  }
  const pick = (i) => {
    const p = hits[i]; if (!p) return;
    if (p.off) { const li = $$('li[data-i]', sList)[i]; li?.classList.remove('shake'); void li?.offsetWidth; li?.classList.add('shake'); return; }
    const y = window.scrollY; // stay where you are — don't jump down to the new row
    addRow({ product_id: p.id, qty: 1, ask: true });
    sInput.value = ''; sList.hidden = true; sInput.setAttribute('aria-expanded', 'false'); sInput.focus({ preventScroll: true });
    window.scrollTo({ top: y });
  };
  const setActive = (i) => { active = (i + hits.length) % hits.length; sList._upTo?.(active); $$('li[data-i]', sList).forEach((li, n) => li.classList.toggle('on', n === active)); $$('li[data-i]', sList)[active]?.scrollIntoView({ block: 'nearest' }); };
  if (sInput) {
    sInput.addEventListener('input', search);
    sInput.addEventListener('focus', search);
    const quietRefresh = async () => { if (await refreshCatalog() && document.activeElement === sInput) search(); };
    sInput.addEventListener('focus', quietRefresh); sInput.addEventListener('input', quietRefresh);
    sInput.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); if (hits.length) setActive(active + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); if (hits.length) setActive(active - 1); }
      else if (e.key === 'Enter') { e.preventDefault(); if (!sList.hidden) pick(active); }
      else if (e.key === 'Escape') { sList.hidden = true; }
    });
    sList.addEventListener('mousedown', (e) => { const li = e.target.closest('li[data-i]'); if (li) { e.preventDefault(); pick(Number(li.dataset.i)); } });
    document.addEventListener('click', (e) => { if (!e.target.closest('#psearch')) sList.hidden = true; });
  }
  form.addEventListener('submit', (e) => {
    if (!tbody.children.length) { e.preventDefault(); sInput?.focus(); document.getElementById('items-empty')?.classList.add('shake'); setTimeout(() => document.getElementById('items-empty')?.classList.remove('shake'), 500); }
  });
  zone?.addEventListener('change', () => {
    dc.value = zone.value === 'outside' ? form.dataset.outside : zone.value === 'suburban' ? form.dataset.suburban : form.dataset.inside;
    recalc();
  });
  form.addEventListener('input', recalc);
  form.addEventListener('change', recalc);

  // Customer lookup by phone
  const phone = form.querySelector('[data-lookup]');
  const info = $('#customer-info');
  const blockedBox = $('#allow-blocked');
  let last = '';
  // keep only digits; +880 / 880 / 88 in front is dropped so the number starts with 0
  const cleanPhone = (v) => { let d = String(v || '').replace(/\D/g, ''); if (d.startsWith('880')) d = d.slice(2); else if (d.startsWith('88') && d.length >= 13) d = d.slice(2); return d.slice(0, 11); };
  const tidy = () => { const v = cleanPhone(phone.value); if (v !== phone.value) { phone.value = v; try { phone.setSelectionRange(v.length, v.length); } catch { /* ignore */ } } };
  phone.addEventListener('input', tidy);
  form.addEventListener('submit', tidy);
  tidy();
  async function lookup() {
    const p = phone.value.replace(/\D/g, '');
    if (p.length < 11 || p === last) return;
    last = p;
    try {
      const editId = (form.getAttribute('action') || '').match(/^\/orders\/(\d+)\/edit/)?.[1] || '';
      const r = await fetch(`/customers/lookup?phone=${encodeURIComponent(phone.value)}${editId ? `&order=${editId}` : ''}`, { headers: { Accept: 'application/json' } });
      const d = await r.json();
      info.hidden = false;
      form.dataset.giftNeed = '';
      if (!d.valid) { info.className = 'customer-info bad'; info.textContent = 'This doesn’t look like a valid BD mobile number.'; blockedBox.hidden = true; return; }
      const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
      // big "8th" badge: which order of this customer this one is
      const seqBadge = () => {
        if (!d.seqText) return null;
        const b = el('div', d.seqBig ? 'ci-seq' : 'ci-seq ci-seq-sm'); // big only on the 3rd, 5th, 7th, 10th, 13th, 15th, 18th, 20th order
        const num = el('b', null, d.seqText);
        b.append(el('small', null, 'This is the'), num, el('small', null, 'order'));
        if (d.seqBig) b.append(el('span', 'ci-gift', '🎁 Add a gift (price ৳0)'));
        form.dataset.giftNeed = d.seqBig && !editId ? `This is ${phone.value}'s ${d.seqText} order — add a gift: a product with price ৳0.` : '';
        b.title = 'Old imported orders + orders here (cancelled not counted)';
        return b;
      };
      // a number with a pending order can't get another order
      const pendingNote = () => {
        if (!d.pending) return null;
        const n = el('div', 'ci-pending');
        n.append('⛔ This number already has a pending order ');
        const a = el('a', null, d.pending.invoice); a.href = `/orders/${d.pending.id}/edit`; n.append(a, ' — add the products to that order instead.');
        return n;
      };
      const rich = (cls) => { info.className = `customer-info ci-rich ${cls}`; info.replaceChildren(); const main = el('div', 'ci-main'); info.append(main); const b = seqBadge(); if (b) info.append(b); const pn = pendingNote(); if (pn) main.append(pn); return main; };
      if (!d.found) { const main = rich(''); main.append(el('div', 'ci-line ci-new', '✨ New customer')); blockedBox.hidden = true; return; }
      const s = d.stats;
      const main = rich(`risk-${d.blocked ? 'high' : s.risk}`);
      const tk = (n) => `৳${Number(n || 0).toLocaleString('en-IN')}`;
      // line 1: returning summary as chips
      const l1 = el('div', 'ci-line ci-sum');
      if (d.blocked) l1.append(el('span', 'ci-chip ci-block', '⛔ BLOCKED'));
      if (s.orders) {
        l1.append(el('span', 'ci-tag', 'Returning customer'), el('span', 'ci-chip', `${s.orders} order${s.orders === 1 ? '' : 's'}`), el('span', 'ci-chip ci-ok', `${s.delivered} delivered`), el('span', `ci-chip ${s.returned ? 'ci-bad' : ''}`, `${s.returned} returned · ${s.returnRate}%`));
      } else l1.append(el('span', 'ci-tag', 'Old customer'));
      main.append(l1);
      if (d.note) main.append(el('div', 'ci-line ci-note', `📝 ${d.note}`));
      // line 2: imported history
      if (d.old) { const l2 = el('div', 'ci-line ci-old'); l2.append(el('span', 'ci-old-ic', '🗂'), el('span', null, 'Old history'), el('b', null, `${d.old.orders} orders`), el('b', null, tk(d.old.amount))); main.append(l2); }
      // line 3: previous orders — red = still open, green = delivered, off-white = cancelled, grey = returned
      if (d.history?.length) {
        const LBL = { pending: 'Pending', confirmed: 'Confirmed', packed: 'Packed', shipped: 'Shipped', in_transit: 'In transit', on_hold: 'On hold', pending_return: 'Pending return', delivered: 'Delivered', partial_delivered: 'Partial', returned: 'Returned', cancelled: 'Cancelled' };
        const tone = (st) => (['delivered', 'partial_delivered'].includes(st) ? 'green' : st === 'cancelled' ? 'off' : st === 'returned' ? 'grey' : 'red');
        const box = el('ul', 'hist');
        d.history.forEach((h, k) => {
          const li = el('li', `h-${tone(h.status)}`); li.style.animationDelay = `${0.12 + k * 0.06}s`;
          const ar = el('span', `h-arrow h-${tone(h.status)}`, '➜'); ar.setAttribute('aria-hidden', 'true');
          const a = el('a', null, h.invoice); a.href = `/orders/${h.id}`; a.target = '_blank';
          li.append(ar, a, el('span', 'h-st', LBL[h.status] || h.status), el('span', 'h-amt', tk(h.total)), el('span', 'h-date', h.date));
          box.append(li);
        });
        main.append(box);
      }
      blockedBox.hidden = !d.blocked;
      if (d.address) { // previous address is offered, not filled in
        const use = document.createElement('button');
        use.type = 'button'; use.className = 'link use-addr';
        use.textContent = `Use previous address: ${d.address}`;
        use.addEventListener('click', () => { form.elements.customer_address.value = d.address; form.elements.customer_address.dispatchEvent(new Event('input', { bubbles: true })); });
        (info.querySelector('.ci-main') || info).append(use);
      }
    } catch { /* offline: ignore */ }
  }
  phone?.addEventListener('blur', lookup);
  phone?.addEventListener('input', () => { if (phone.value.replace(/\D/g, '').length === 11) lookup(); });
  // Courier delivery-risk check (Steadfast history for this number)
  const riskBox = document.getElementById('risk-box');
  let lastRisk = '';
  async function riskCheck(fresh = false) {
    const p = phone.value.replace(/\D/g, '');
    if (!riskBox || p.length < 11 || (p === lastRisk && !fresh)) return;
    lastRisk = p;
    riskBox.hidden = false;
    riskBox.className = 'risk-box loading';
    riskBox.innerHTML = '<span class="spin"></span> Checking courier delivery history…';
    try {
      const r = await fetch(`/orders/risk?phone=${encodeURIComponent(phone.value)}${fresh ? '&fresh=1' : ''}`, { headers: { Accept: 'application/json' } });
      const d = await r.json();
      if (p !== phone.value.replace(/\D/g, '')) return; // number changed meanwhile
      if (!d.valid) { riskBox.hidden = true; return; }
      const c = d.courier; const l = d.local || {};
      const localLine = l.orders ? `<small>In your shop: ${l.orders} order${l.orders === 1 ? '' : 's'} · ${l.delivered} delivered · ${l.returned} returned</small>` : '<small>New customer in your shop</small>';
      if (!c) {
        riskBox.className = 'risk-box none';
        riskBox.innerHTML = `<div class="rb-head"><b>Courier risk</b><span class="muted">${d.configured ? `couldn’t check — ${escH(d.error || 'no answer')}` : 'not set up — <a href="/courier#risk">turn it on on the Courier page</a>'}</span>${d.configured ? '<button type="button" class="link" data-risk-retry>Retry</button>' : ''}</div>${localLine}`;
        return;
      }
      const label = { low: '✓ Low risk', medium: '⚠ Medium risk', high: '⛔ High risk', new: 'No courier history' }[c.level];
      const pct = c.ratio ?? 0;
      riskBox.className = `risk-box lvl-${c.level}`;
      riskBox.innerHTML = `<div class="rb-head"><b>${label}</b><span>${c.total || c.ratio != null ? `${pct}% delivered` : 'first parcel with Steadfast'}</span><button type="button" class="link" data-risk-retry title="Check again">↻</button></div>
        <div class="rb-bar" role="img" aria-label="${pct}% delivered"><i style="--w:${pct}%"></i></div>
        <div class="rb-stats">${c.total ? `<span><b>${c.total}</b> parcels</span><span class="ok-text"><b>${c.delivered}</b> delivered</span><span class="error-text"><b>${c.cancelled}</b> cancelled</span>` : c.volume ? `<span>Parcels: <b>${escH(c.volume)}</b></span>` : ''}${c.frauds ? `<span class="error-text"><b>${c.frauds}</b> fraud report${c.frauds === 1 ? '' : 's'}</span>` : ''}</div>${localLine}`;
    } catch {
      riskBox.className = 'risk-box none'; riskBox.innerHTML = '<div class="rb-head"><b>Courier risk</b><span class="muted">check failed</span><button type="button" class="link" data-risk-retry>Retry</button></div>';
    }
  }
  riskBox?.addEventListener('click', (e) => { if (e.target.closest('[data-risk-retry]')) riskCheck(true); });

  phone?.addEventListener('input', () => { if (phone.value.replace(/\D/g, '').length >= 11) { lookup(); riskCheck(); } });
  if (phone?.value) { lookup(); riskCheck(); }
})();

// ---------- bulk selection bar (selection is remembered while you filter, search, change tab or clear filters) ----------
(() => {
  const bar = document.querySelector('[data-bulk]');
  if (!bar) return;
  const KEY = 'orderSel';
  const boxes = () => $$('input[type="checkbox"][name="order_id"]');
  let sel;
  try { sel = new Set(JSON.parse(sessionStorage.getItem(KEY) || '[]')); } catch { sel = new Set(); }
  const save = () => { try { sessionStorage.setItem(KEY, JSON.stringify([...sel])); } catch { /* storage unavailable */ } };
  boxes().forEach((c) => { if (sel.has(c.value)) c.checked = true; });
  const count = $('[data-selected-count]', bar);
  let clearBtn = null;
  const update = () => {
    boxes().forEach((c) => (c.checked ? sel.add(c.value) : sel.delete(c.value)));
    save();
    const n = sel.size;
    const here = boxes().filter((c) => c.checked).length;
    count.textContent = `${n} selected${n > here ? ` (${n - here} not shown here)` : ''}`;
    bar.classList.toggle('active', n > 0);
    if (!clearBtn) {
      clearBtn = document.createElement('button'); clearBtn.type = 'button'; clearBtn.className = 'linkbtn sel-clear'; clearBtn.textContent = 'Clear selection';
      clearBtn.addEventListener('click', () => { sel.clear(); boxes().forEach((c) => (c.checked = false)); const all = $('[data-check-all="order_id"]'); if (all) all.checked = false; save(); update(); });
      count.after(clearBtn);
    }
    clearBtn.hidden = n === 0;
  };
  document.addEventListener('change', (e) => { if (e.target.name === 'order_id' || e.target.dataset.checkAll) update(); });
  // also send ticked orders that aren't on this page
  const addHidden = (form) => {
    const here = new Set(boxes().filter((c) => c.checked).map((c) => c.value));
    form.querySelectorAll('input[data-extra-sel]').forEach((i) => i.remove());
    for (const id of sel) if (!here.has(id)) { const i = document.createElement('input'); i.type = 'hidden'; i.name = 'order_id'; i.value = id; i.dataset.extraSel = '1'; form.append(i); }
  };
  bar.addEventListener('submit', (e) => {
    const action = bar.elements.action.value;
    if (action === 'cancel' && !confirm('Cancel the selected orders? Their stock goes back.')) { e.preventDefault(); return; }
    if (action === 'send' && !confirm('Send the selected orders to Steadfast now?')) { e.preventDefault(); return; }
    if (action === 'to_pending' && !confirm('Move the selected orders back to pending?')) { e.preventDefault(); return; }
    if (action.startsWith('print')) bar.target = '_blank'; else bar.removeAttribute('target');
    addHidden(bar);
    if (!action.startsWith('print')) { sel.clear(); save(); }
  });
  // ⋮ menu status moves: if this order is ticked together with others, apply the move to every ticked order
  document.addEventListener('submit', (e) => {
    const f = e.target.closest?.('form[data-multi]');
    if (!f) return;
    const id = f.querySelector('input[name="order_id"]').value;
    const btn = f.querySelector('button');
    const label = btn.textContent.trim();
    if (sel.has(id) && sel.size > 1) {
      if (!confirm(`${label} — all ${sel.size} selected orders?`)) { e.preventDefault(); return; }
      f.querySelectorAll('input[data-extra-sel]').forEach((i) => i.remove());
      for (const x of sel) if (x !== id) { const i = document.createElement('input'); i.type = 'hidden'; i.name = 'order_id'; i.value = x; i.dataset.extraSel = '1'; f.append(i); }
      sel.clear(); save();
      btn.removeAttribute('data-confirm'); // already asked
    }
  }, true);
  window.orderSelection = () => [...sel];
  update();
})();

// ---------- orders filters apply by themselves (no need to click Filter) ----------
(() => {
  const f = document.querySelector('form.filters[data-auto]');
  if (!f) return;
  const go = () => { try { sessionStorage.setItem('ordersFocus', document.activeElement?.name || ''); } catch { /* ignore */ } f.requestSubmit ? f.requestSubmit() : f.submit(); };
  f.addEventListener('change', (e) => { if (e.target.matches('select, input[type="date"]')) go(); });
  let t = null;
  f.addEventListener('input', (e) => { if (e.target.name === 'q') { clearTimeout(t); t = setTimeout(go, 450); } });
  let last = '';
  try { last = sessionStorage.getItem('ordersFocus') || ''; sessionStorage.removeItem('ordersFocus'); } catch { /* ignore */ }
  if (last === 'q') { const q = f.elements.q; q.focus(); q.setSelectionRange(q.value.length, q.value.length); }
  // 🔎 the separate "Search all statuses" box next to the title searches by itself too
  const af = document.querySelector('form.all-search');
  if (af) { let t2 = null; af.elements.q.addEventListener('input', () => { clearTimeout(t2); t2 = setTimeout(() => { try { sessionStorage.setItem('ordersFocus', 'allq'); } catch { /* ignore */ } af.requestSubmit(); }, 450); }); if (last === 'allq') { const q = af.elements.q; q.focus(); q.setSelectionRange(q.value.length, q.value.length); } }
})();

// ---------- top bar: stays on top, slimmer once the page is scrolled ----------
(() => {
  const top = document.querySelector('header.top');
  if (!top) return;
  let on = false;
  const set = () => { const want = window.scrollY > 40; if (want !== on) { on = want; top.classList.toggle('slim', on); document.documentElement.style.setProperty('--top-h', `${top.offsetHeight}px`); } };
  window.addEventListener('scroll', set, { passive: true }); set();
})();

// ---------- 🎁 gift pop-up card (New order) ----------
window.giftPop = (msg) => {
  document.querySelector('.gift-modal')?.remove();
  const m = document.createElement('div'); m.className = 'gift-modal'; m.setAttribute('role', 'dialog'); m.setAttribute('aria-modal', 'true');
  m.innerHTML = '<div class="gift-card"><div class="gc-ic" aria-hidden="true">🎁</div><h2>Add a gift</h2><p class="gc-msg"></p><p class="gc-rule">A gift is a product with price ৳0, worth up to 10% of the other products. Contest gifts have no limit.</p><button type="button" class="btn" data-gift-ok>OK</button></div>';
  m.querySelector('.gc-msg').textContent = msg; document.body.append(m); m.querySelector('[data-gift-ok]').focus();
};
// a second gift: order count gift or contest gift? (contest gifts don't count in the 10% limit)
window.giftAsk = (name, done) => {
  document.querySelector('.gift-modal')?.remove();
  const m = document.createElement('div'); m.className = 'gift-modal'; m.setAttribute('role', 'dialog'); m.setAttribute('aria-modal', 'true');
  m.innerHTML = '<div class="gift-card"><div class="gc-ic" aria-hidden="true">🎁</div><h2>Which gift is this?</h2><p class="gc-msg"></p><p class="gc-rule">Order count gift (3rd, 5th, 7th… order): all together up to 10% of the other products. Contest gift: no limit.</p><div class="gc-btns"><button type="button" class="btn" data-contest="0">🎁 Order count gift</button><button type="button" class="btn" data-contest="1">🏆 Contest gift</button></div></div>';
  m.querySelector('.gc-msg').textContent = name;
  m.addEventListener('click', (e) => { const b = e.target.closest('[data-contest]'); if (!b) return; m.remove(); done(b.dataset.contest === '1'); });
  document.body.append(m); m.querySelector('[data-contest="0"]').focus();
};
(() => {
  const close = () => { const m = document.querySelector('.gift-modal'); if (!m) return; m.remove(); (document.querySelector('.qp-name') || document.getElementById('psearch-input'))?.focus({ preventScroll: true }); };
  document.addEventListener('click', (e) => { if (e.target.closest('[data-gift-ok]') || e.target.classList?.contains('gift-modal')) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
  document.querySelector('.gift-modal [data-gift-ok]')?.focus();
})();

// ---------- Products: agents' discount / highlight / note / stock out boxes save by themselves ----------
(() => {
  if (!document.querySelector('.ag-in, .ag-out')) return;
  const save = async (el, data) => {
    el.classList.remove('ag-ok', 'ag-bad'); el.classList.add('ag-busy');
    try {
      const r = await fetch(el.dataset.url, { method: 'POST', headers: { Accept: 'application/json' }, body: new URLSearchParams(data) });
      const d = await r.json().catch(() => ({}));
      el.classList.add(r.ok ? 'ag-ok' : 'ag-bad'); el.title = d.text || '';
      if (!r.ok && d.text) alertBox(d.text);
      return r.ok;
    } catch { el.classList.add('ag-bad'); return false; } finally { el.classList.remove('ag-busy'); }
  };
  const alertBox = (t) => { let b = document.getElementById('ag-msg'); if (!b) { b = document.createElement('div'); b.id = 'ag-msg'; b.className = 'flash error ag-msg'; document.body.append(b); } b.textContent = t; b.hidden = false; clearTimeout(b._t); b._t = setTimeout(() => { b.hidden = true; }, 4000); };
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.classList?.contains('ag-in')) { e.preventDefault(); e.target.blur(); } });
  document.addEventListener('change', async (e) => {
    const el = e.target;
    if (el.classList?.contains('ag-in')) {
      const ok = await save(el, { [el.dataset.field]: el.value });
      void ok; // agents see it while the one switch at the top says "Discount price"
    }
  });
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('.ag-out'); if (!b) return;
    const out = b.dataset.out;
    if (await save(b, { out })) { const now = out === '1'; b.classList.toggle('on', now); b.textContent = now ? 'Stock out' : 'Available'; b.dataset.out = now ? '0' : '1'; }
  });
})();

// ---------- number boxes: the mouse wheel scrolls the page, it never changes a price or quantity by accident ----------
document.addEventListener('wheel', (e) => { const el = e.target; if (el instanceof HTMLInputElement && el.type === 'number' && document.activeElement === el) el.blur(); }, { passive: true });

// ---------- global helpers: copy, select-all, confirm, print, mobile nav ----------
document.addEventListener('click', (e) => {
  const copy = e.target.closest('[data-copy]');
  if (copy) {
    const input = document.getElementById(copy.dataset.copy);
    input.select();
    (navigator.clipboard ? navigator.clipboard.writeText(input.value) : Promise.resolve(document.execCommand('copy')))
      .then(() => { const t = copy.textContent; copy.textContent = 'Copied ✓'; setTimeout(() => (copy.textContent = t), 1500); });
  }
  const reveal = e.target.closest('[data-reveal]');
  if (reveal) {
    const input = document.getElementById(reveal.dataset.reveal);
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    reveal.textContent = show ? 'Hide' : 'Show';
  }
  const all = e.target.closest('[data-check-all]');
  if (all) {
    $$(`input[type="checkbox"][name="${all.dataset.checkAll}"]`).forEach((c) => (c.checked = all.checked));
    all.dispatchEvent(new Event('change', { bubbles: true }));
  }
  if (e.target.closest('[data-print]')) window.print();
  const tog = e.target.closest('[data-toggle]');
  if (tog) document.getElementById(tog.dataset.toggle)?.classList.toggle('open');
});
document.addEventListener('submit', (e) => {
  const btn = e.submitter && e.submitter.dataset.confirm ? e.submitter : e.target.querySelector('[data-confirm]');
  if (btn && btn.dataset.confirm && !window.confirm(btn.dataset.confirm)) e.preventDefault();
});

// Auto-hide success messages
setTimeout(() => $$('.flash.ok').forEach((f) => f.classList.add('fade')), 4000);

// ---------- packing station ----------
(() => {
  const root = document.getElementById('packing');
  if (!root) return;
  const invInput = $('#scan-invoice');
  const skuInput = $('#scan-sku');
  const invMsg = $('#invoice-msg');
  const area = $('#pack-area');
  const done = $('#pk-done');
  const confirmBtn = $('#pk-confirm');
  let order = null;   // { id, invoice_no, lines: [{sku, name, qty}] }
  let scans = [];     // [{ sku, ok, reason, name }]
  let busy = false;

  // Short beeps so staff can work without looking at the screen
  let ac;
  const beep = (ok) => {
    try {
      ac ||= new (window.AudioContext || window.webkitAudioContext)();
      const o = ac.createOscillator(); const g = ac.createGain();
      o.type = ok ? 'sine' : 'square'; o.frequency.value = ok ? 1046 : 220;
      g.gain.value = 0.08; o.connect(g); g.connect(ac.destination);
      o.start(); o.stop(ac.currentTime + (ok ? 0.08 : 0.35));
    } catch { /* no audio */ }
  };
  const norm = (v) => String(v || '').trim().toUpperCase();
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  function showInvoiceError(text) {
    invMsg.hidden = false; invMsg.className = 'scan-msg bad'; invMsg.textContent = text;
    beep(false); invInput.select();
  }

  // order tasks (from admin) show here and must be marked done before packing
  function showTasks() {
    const box = $('#pk-tasks'); if (!box) return;
    const list = order?.tasks || [];
    box.hidden = !list.length;
    if (list.length) setTimeout(() => box.scrollIntoView({ block: 'center', behavior: 'smooth' }), 50);
    const e = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    box.innerHTML = list.length ? `<b>📋 Task on this order — do it before packing</b>${list.map((t) => `<div class="pk-task" data-id="${t.id}"><p><b>${e(t.label)}</b> — ${e(t.text)} <small class="muted">for ${e(t.staff || '')}</small></p>
      <div class="pk-task-done"><input placeholder="What did you do?" maxlength="500" aria-label="Note"><button type="button" class="btn sm">✓ Done</button></div></div>`).join('')}` : '';
  }
  $('#pk-tasks')?.addEventListener('click', async (ev) => {
    const btn = ev.target.closest('.pk-task-done button'); if (!btn) return;
    const row = btn.closest('.pk-task'); const note = row.querySelector('input').value.trim();
    if (!note) { row.querySelector('input').focus(); row.querySelector('input').placeholder = 'Write a short note first'; return; }
    btn.disabled = true;
    const r = await fetch(`/tasks/${row.dataset.id}/done`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ note }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { btn.disabled = false; alertBox(d.error || 'Could not save'); return; }
    order.tasks = order.tasks.filter((t) => String(t.id) !== row.dataset.id);
    showTasks(); render(); skuInput?.focus();
  });
  const alertBox = (m) => { const s = $('#pk-status'); if (s) { s.className = 'pack-status bad'; s.textContent = m; } };
  async function loadOrder(code) {
    if (!code || busy) return;
    busy = true;
    try {
      const r = await fetch(`/packing/lookup?code=${encodeURIComponent(code)}`, { headers: { Accept: 'application/json' } });
      const d = await r.json();
      if (!r.ok) return showInvoiceError(d.error || 'Order not found');
      order = d.order; scans = [];
      invMsg.hidden = true; done.hidden = true; area.hidden = false;
      $('#step-invoice').classList.add('compact');
      $('#pk-invoice').textContent = order.invoice_no;
      $('#pk-customer').innerHTML = `<b>${esc(order.customer_name)}</b> · ${esc(order.customer_phone)}<br><small class="muted">${esc(order.customer_address)}</small><br>COD <b>৳${Number(order.cod).toLocaleString('en-IN')}</b>`;
      $('#pk-note').hidden = !order.note; $('#pk-note').textContent = order.note ? `Courier note: ${order.note}` : '';
      showTasks();
      $('#pk-repack').hidden = !order.packed_at;
      $('#pk-repack').textContent = order.packed_at ? `Already packed${order.packed_by ? ` by ${order.packed_by}` : ''} at ${order.packed_at}. Scanning again will re-pack it.` : '';
      invInput.value = '';
      render(); beep(true);
      skuInput.focus();
    } catch { showInvoiceError('Network error, try again'); } finally { busy = false; }
  }

  function counts() {
    const c = new Map();
    for (const s of scans) if (s.ok) c.set(s.sku, (c.get(s.sku) || 0) + 1);
    return c;
  }

  let picking = false;
  async function addScan(raw) {
    const sku = norm(raw);
    if (!sku || !order || picking) return;
    const line = order.lines.find((l) => l.sku === sku);
    const have = counts().get(sku) || 0;
    let entry;
    if (!line) entry = { sku, ok: false, reason: 'Not in this order' };
    else if (have >= line.qty) entry = { sku, ok: false, name: line.name, reason: `Extra: only ${line.qty} needed` };
    else entry = { sku, ok: true, name: line.name };
    if (entry.ok && line.batches) { // more than one batch in stock: which one went into the box?
      beep(true);
      picking = true;
      const used = new Map();
      for (const s of scans) if (s.ok && s.sku === sku) used.set(s.batch, (used.get(s.batch) || 0) + 1);
      const booked = new Map((line.booked || []).map((b) => [b.key, b.n]));
      const key = await pickBatch({
        title: `${line.name}: which batch is this?`,
        sub: 'Check the lot no. / expiry printed on the product and choose it.',
        options: line.batches.map((b) => {
          const left = b.qty - (used.get(b.key) || 0);
          return { key: b.key, label: b.label, qty: left, expired: b.expired, disabled: left <= 0, on: booked.has(b.key) && left > 0, note: booked.has(b.key) ? `booked for this order ×${booked.get(b.key)}` : '' };
        }),
      });
      picking = false;
      skuInput.focus();
      if (key === null) { $('#pk-status').className = 'pack-status bad'; $('#pk-status').textContent = 'Scan cancelled — no batch chosen. Scan it again.'; return; }
      entry.batch = key;
      entry.batchLabel = line.batches.find((b) => b.key === key)?.label || '';
      scans.unshift(entry);
      render();
      return;
    }
    scans.unshift(entry);
    beep(entry.ok);
    render();
  }

  function removeScan(i) {
    scans.splice(i, 1);
    // re-validate remaining scans in scan order (an "extra" may now be valid)
    const ordered = scans.slice().reverse();
    scans = [];
    for (const old of ordered) {
      const { sku } = old;
      const line = order.lines.find((l) => l.sku === sku);
      const have = counts().get(sku) || 0;
      const batch = old.batch !== undefined ? { batch: old.batch, batchLabel: old.batchLabel } : {};
      scans.unshift(!line ? { sku, ok: false, reason: 'Not in this order' }
        : have >= line.qty ? { sku, ok: false, name: line.name, reason: `Extra: only ${line.qty} needed` }
          : line.batches && old.batch === undefined ? { sku, ok: false, name: line.name, reason: 'No batch chosen — remove and scan again' }
            : { sku, ok: true, name: line.name, ...batch });
    }
    render();
    skuInput.focus();
  }

  function render() {
    const c = counts();
    const need = order.lines.reduce((t, l) => t + l.qty, 0);
    const got = order.lines.reduce((t, l) => t + Math.min(l.qty, c.get(l.sku) || 0), 0);
    const bad = scans.filter((s) => !s.ok).length;
    const complete = got === need && bad === 0;

    $('#pk-lines').innerHTML = order.lines.map((l) => {
      const n = c.get(l.sku) || 0;
      const st = n >= l.qty ? 'done' : n > 0 ? 'part' : '';
      const picked = l.batches ? [...scans.filter((s) => s.ok && s.sku === l.sku).reduce((m, s) => m.set(s.batchLabel, (m.get(s.batchLabel) || 0) + 1), new Map())] : [];
      const bLine = l.batches ? `<br><small class="lot-line">🏷 ${picked.length ? picked.map(([lb, k]) => `${esc(lb)} ×${k}`).join(', ') : `${l.batches.length} batches in stock — choose after each scan`}</small>` : '';
      return `<tr class="pl-${st || 'todo'}"><td>${esc(l.name)}${bLine}</td><td><code>${esc(l.sku)}</code></td><td class="r">${l.qty}</td><td class="r"><b>${n}</b></td><td>${st === 'done' ? '✓' : ''}</td></tr>`;
    }).join('');
    $('#pk-progress').style.width = `${need ? (got / need) * 100 : 0}%`;
    $('#pk-progress').classList.toggle('full', complete);
    $('#pk-count').textContent = `${got} of ${need} item${need === 1 ? '' : 's'} scanned`;

    $('#pk-scans').innerHTML = scans.map((s, i) => `<li class="${s.ok ? 'ok' : 'bad'}">
      <span class="sc-icon">${s.ok ? '✓' : '✕'}</span>
      <span class="sc-text"><code>${esc(s.sku)}</code> ${s.name ? esc(s.name) : ''}${s.batchLabel ? ` <small class="lot-line">🏷 ${esc(s.batchLabel)}</small>` : ''}${s.ok ? '' : ` <b>${esc(s.reason)}</b>`}</span>
      <button type="button" class="sc-del" data-del="${i}" aria-label="Remove this scan" title="Remove">✕</button></li>`).join('')
      || '<li class="empty">Box is empty. Scan the first product.</li>';

    const status = $('#pk-status');
    if (bad) { status.className = 'pack-status bad'; status.textContent = `✕ ${bad} wrong scan${bad > 1 ? 's' : ''}: take the item out, remove the red line, then scan the right product`; }
    else if (complete) { status.className = 'pack-status ok'; status.textContent = '✓ All items verified. Press Enter or Confirm pack.'; }
    else { status.className = 'pack-status'; status.textContent = `${need - got} more to scan`; }

    confirmBtn.disabled = !complete || (order?.tasks || []).length > 0; // an open order task must be done first
    skuInput.classList.toggle('has-error', bad > 0);
  }

  async function confirmPack() {
    if (confirmBtn.disabled || busy) return;
    busy = true; confirmBtn.disabled = true;
    try {
      const r = await fetch(`/packing/${order.id}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ scans: scans.filter((s) => s.ok).map((s) => (s.batch !== undefined ? { sku: s.sku, batch: s.batch } : s.sku)) }),
      });
      const d = await r.json();
      if (!r.ok) { $('#pk-status').className = 'pack-status bad'; $('#pk-status').textContent = d.error || 'Could not confirm'; beep(false); return; }
      beep(true); setTimeout(() => beep(true), 120);
      $('#pk-done-title').textContent = `${order.invoice_no} packed`;
      $('#pk-done-sub').textContent = `${order.lines.reduce((t, l) => t + l.qty, 0)} items verified · ${d.order.packed_by || ''} · ${d.order.packed_at}`;
      reset(true);
    } catch { $('#pk-status').textContent = 'Network error, try again'; } finally { busy = false; if (order) render(); }
  }

  function reset(showDone = false) {
    order = null; scans = [];
    area.hidden = true; done.hidden = !showDone;
    $('#step-invoice').classList.remove('compact');
    invInput.value = ''; skuInput.value = '';
    invInput.focus();
  }

  invInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); loadOrder(invInput.value.trim()); }
  });
  skuInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const v = skuInput.value.trim();
      skuInput.value = '';
      if (v) addScan(v); else confirmPack();   // Enter on an empty box = confirm
    } else if (e.key === 'Backspace' && !skuInput.value && scans.length) {
      e.preventDefault(); removeScan(0);
    } else if (e.key === 'Escape') { reset(); }
  });
  confirmBtn.addEventListener('click', confirmPack);
  $('#pk-undo').addEventListener('click', () => { if (scans.length) removeScan(0); });
  $('#pk-reset').addEventListener('click', () => reset());
  $('#pk-scans').addEventListener('click', (e) => { const b = e.target.closest('[data-del]'); if (b) removeScan(Number(b.dataset.del)); });
  // Keep the cursor in the right box so a scanner never types into nowhere
  document.addEventListener('click', (e) => {
    if (e.target.closest('input, button, a, select, textarea, summary')) return;
    if (root.hidden) { (document.getElementById('keep-pack')?.hidden === false ? document.getElementById('keep-scan') : document.getElementById('quick-scan'))?.focus(); return; } // other packing modes
    (order ? skuInput : invInput).focus();
  });

  const pre = new URLSearchParams(location.search).get('invoice');
  if (pre) loadOrder(pre);
})();

// ---------- orders list: row menus, tag pop-ups, copy buttons ----------
document.addEventListener('toggle', (e) => {
  const d = e.target;
  if (!(d instanceof HTMLDetailsElement) || !d.open) return;
  if (d.matches('.rowmenu, .tagadd')) {
    $$('details.rowmenu[open], details.tagadd[open]').forEach((o) => { if (o !== d) o.open = false; });
    d.querySelector('.pop input')?.focus();
  }
}, true);
document.addEventListener('click', (e) => {
  if (!e.target.closest('details.rowmenu, details.tagadd')) $$('details.rowmenu[open], details.tagadd[open]').forEach((o) => (o.open = false));
  const c = e.target.closest('[data-copy-text]');
  if (c) {
    navigator.clipboard?.writeText(c.dataset.copyText).then(() => { const t = c.textContent; c.textContent = '✓'; setTimeout(() => (c.textContent = t), 1000); });
  }
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $$('details.rowmenu[open], details.tagadd[open]').forEach((o) => (o.open = false)); });

// ---------- SMS: character / part counter, preview, presets ----------
function smsParts(text) {
  const unicode = /[^\x00-\x7F]/.test(text);
  const len = [...text].length;
  const [single, multi] = unicode ? [70, 67] : [160, 153];
  return { len, unicode, parts: len === 0 ? 0 : len <= single ? 1 : Math.ceil(len / multi) };
}
(() => {
  const form = document.getElementById('sms-form');
  const sample = form ? JSON.parse(form.dataset.sample || '{}') : {};
  const presets = form ? JSON.parse(form.dataset.presets || '{}') : {};
  const preview = document.getElementById('sms-preview');
  const fill = (t) => t.replace(/\{(\w+)\}/g, (m, k) => (sample[k] !== undefined ? sample[k] : m));

  $$('[data-sms-count]').forEach((ta) => {
    const counter = ta.closest('form').querySelector('[data-sms-counter]');
    const update = () => {
      const text = ta.hasAttribute('data-sms-preview') ? fill(ta.value) : ta.value;
      const p = smsParts(text);
      if (counter) counter.textContent = `${p.len} characters · ${p.parts} SMS${p.unicode ? ' (Bangla/Unicode)' : ''}`;
      if (preview && ta.hasAttribute('data-sms-preview')) preview.textContent = text;
    };
    ta.addEventListener('input', update);
    update();
  });
  if (!form) return;

  // insert placeholder at cursor
  const tpl = form.elements.sms_template;
  $$('[data-insert]', form).forEach((b) => b.addEventListener('click', () => {
    const v = b.dataset.insert; const s = tpl.selectionStart ?? tpl.value.length; const e = tpl.selectionEnd ?? s;
    tpl.value = tpl.value.slice(0, s) + v + tpl.value.slice(e);
    tpl.focus(); tpl.selectionStart = tpl.selectionEnd = s + v.length;
    tpl.dispatchEvent(new Event('input'));
  }));

  // provider preset fills the API fields
  const sel = document.getElementById('sms-provider');
  const method = document.getElementById('sms-method');
  const postOnly = $('.post-only', form);
  const syncPost = () => { postOnly.hidden = method.value !== 'POST'; };
  sel.addEventListener('change', () => {
    const p = presets[sel.value];
    if (!p || sel.value === 'custom') return;
    form.elements.sms_url.value = p.url;
    method.value = p.method;
    form.elements.sms_body.value = p.body;
    form.elements.sms_content_type.value = p.contentType;
    form.elements.sms_phone_format.value = p.phoneFormat;
    form.elements.sms_success.value = p.success;
    syncPost();
  });
  method.addEventListener('change', syncPost);
  syncPost();
})();

// Menus/pop-ups float above the scrolling table (fixed position) and flip up when there's no room below.
(() => {
  const place = (d) => {
    const panel = d.querySelector(':scope > .menu, :scope > .pop');
    const sum = d.querySelector(':scope > summary');
    if (!panel || !sum) return;
    panel.style.position = 'fixed';
    panel.style.visibility = 'hidden';
    panel.style.top = '0px'; panel.style.left = '0px';
    const r = sum.getBoundingClientRect();
    const pr = panel.getBoundingClientRect();
    const below = window.innerHeight - r.bottom;
    const top = below >= pr.height + 8 || r.top < pr.height + 8 ? r.bottom + 4 : r.top - pr.height - 4;
    const left = Math.min(Math.max(8, r.left), window.innerWidth - pr.width - 8);
    panel.style.top = `${Math.max(8, top)}px`;
    panel.style.left = `${left}px`;
    panel.style.maxHeight = `${window.innerHeight - 16}px`;
    panel.style.overflowY = 'auto';
    panel.style.visibility = '';
  };
  document.addEventListener('toggle', (e) => {
    const d = e.target;
    if (d instanceof HTMLDetailsElement && d.open && d.matches('.rowmenu, .tagadd')) place(d);
  }, true);
  const closeAll = () => $$('details.rowmenu[open], details.tagadd[open]').forEach((o) => (o.open = false));
  window.addEventListener('resize', closeAll);
  document.querySelector('.otable-wrap')?.addEventListener('scroll', closeAll, { passive: true });
  window.addEventListener('scroll', () => $$('details.rowmenu[open], details.tagadd[open]').forEach(place), { passive: true });
})();

// ---------- receive return: quick fill ----------
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-fill]');
  if (!b) return;
  $$('#return-form input[data-max]').forEach((i) => { i.value = b.dataset.fill === 'all' ? i.dataset.max : 0; });
});

// ---------- purchase form ----------
(() => {
  const form = document.getElementById('purchase-form');
  if (!form) return;
  const tbody = $('#p-items tbody', form);
  const tpl = document.getElementById('p-row');
  const recalc = () => {
    let sub = 0;
    let units = 0;
    $$('tr', tbody).forEach((tr) => {
      const q = Number(tr.querySelector('[name="qty"]').value) || 0;
      const c = Number(tr.querySelector('[name="cost"]').value) || 0;
      tr.querySelector('.line').textContent = fmt(q * c); sub += q * c; units += q;
    });
    const lines = $('#p-lines'); if (lines) lines.textContent = tbody.children.length;
    const un = $('#p-units'); if (un) un.textContent = units;
    const total = Math.max(0, sub - (Number(form.elements.discount.value) || 0) + (Number(form.elements.shipping.value) || 0));
    $('#p-sub').textContent = fmt(sub); $('#p-total').textContent = fmt(total);
    const paid = Number(form.elements.paid.value) || 0;
    $('#p-due').textContent = paid >= total ? (paid > total ? `Advance ${fmt(paid - total)} stays as supplier credit` : 'Fully paid') : `Due ${fmt(total - paid)} — added to the supplier's balance`;
  };
  let pcat = [];
  try { pcat = JSON.parse(document.getElementById('p-catalog')?.textContent || '[]'); } catch { /* ignore */ }
  const pById = new Map(pcat.map((p) => [String(p.id), p]));
  const applyPcat = (fresh) => {
    if (!Array.isArray(fresh)) return false;
    const before = JSON.stringify(pcat);
    pcat.splice(0, pcat.length, ...fresh);
    pById.clear(); for (const p of pcat) pById.set(String(p.id), p);
    return JSON.stringify(pcat) !== before;
  };
  const refreshPcat = freshCatalog('p-catalog', applyPcat);
  document.addEventListener('catalog:fresh', (e) => { if (e.detail.id === 'p-catalog') applyPcat(e.detail.list); });
  const escP = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const emptyP = document.getElementById('p-items-empty');
  const syncEmpty = () => { if (emptyP) emptyP.hidden = tbody.children.length > 0; };
  // each pick adds a row (the same product can come in two lots with different expiry)
  (window.__qpAdd ||= {}).purchase = (id) => add({ product_id: id, qty: 1 });
  const add = (item) => {
    const p = pById.get(String(item?.product_id));
    if (!p) return null;
    tbody.appendChild(tpl.content.cloneNode(true));
    const tr = tbody.lastElementChild;
    tr.querySelector('[name="product_id"]').value = p.id;
    $('.it-img', tr).innerHTML = p.img ? `<img src="${escP(p.img)}" alt="">` : `<span class="ph">${escP(p.name.slice(0, 2).toUpperCase())}</span>`;
    $('.it-name', tr).textContent = p.name;
    $('.it-meta', tr).textContent = `${p.sku ? `${p.sku} · ` : ''}${p.stock} in stock`;
    tr.querySelector('[name="qty"]').value = item.qty || 1;
    tr.querySelector('[name="cost"]').value = item.cost ?? p.cost ?? 0;
    tr.querySelector('[name="lot_no"]').value = item.lot_no || '';
    tr.querySelector('[name="expiry"]').value = item.expiry || '';
    // ✓ "Old batch": fills the last purchase's batch and expiry (untick clears them)
    const same = tr.querySelector('.same-lot');
    if (same && p.lot) {
      same.hidden = false;
      same.querySelector('.sl-txt').textContent = `${p.lot}${p.exp ? ` · ${String(p.exp).replace(/-00$/, '')}` : ''}`;
      same.querySelector('.use-last').checked = Boolean(item.lot_no) && item.lot_no === p.lot && (item.expiry || '') === (p.exp || '');
    }
    tr.classList.add('row-in');
    recalc(); syncEmpty();
    return tr;
  };
  let items = [];
  try { items = JSON.parse(form.dataset.items || '[]'); } catch { /* ignore */ }
  items.forEach(add); syncEmpty();
  tbody.addEventListener('change', (e) => {
    const cb = e.target.closest?.('.use-last');
    if (!cb) return;
    const tr = cb.closest('tr'); const p = pById.get(tr.querySelector('[name="product_id"]').value);
    if (!p?.lot) return;
    tr.querySelector('[name="lot_no"]').value = cb.checked ? p.lot : '';
    tr.querySelector('[name="expiry"]').value = cb.checked ? (p.exp || '') : '';
    if (!cb.checked) tr.querySelector('[name="lot_no"]').focus(); else tr.querySelector('[name="qty"]').focus();
  });
  // lot / batch in capitals while typing; typing a different batch unticks "Old batch"
  tbody.addEventListener('input', (e) => {
    if (e.target.name === 'lot_no') { const tr = e.target.closest('tr'); const cb = tr.querySelector('.use-last'); const p = pById.get(tr.querySelector('[name="product_id"]').value); if (cb && p) cb.checked = e.target.value.trim().toUpperCase() === String(p.lot || '').toUpperCase(); }
    const el = e.target;
    if (el.name !== 'lot_no') return;
    const up = el.value.toUpperCase();
    if (up !== el.value) { const a = el.selectionStart; const b = el.selectionEnd; el.value = up; try { el.setSelectionRange(a, b); } catch { /* ignore */ } }
  });
  // keyboard: Lot → Expiry → Qty → Unit cost, Enter moves on (never saves the form by accident)
  const order = ['lot_no', 'expiry', 'qty', 'cost'];
  const keyOf = (el) => (el.name && order.includes(el.name) ? el.name : [...el.classList].find((c) => order.includes(c)));
  const fieldIn = (tr, k) => (k.startsWith('exp-') ? tr.querySelector(`.${k}`) : tr.querySelector(`[name="${k}"]`));
  const typed = new WeakMap(); // select → { s, t }
  const choose = (sel, value) => {
    if (![...sel.options].some((o) => o.value === value && !o.disabled)) return false;
    sel.value = value; sel.dispatchEvent(new Event('change', { bubbles: true })); return true;
  };
  tbody.addEventListener('keydown', (e) => {
    const el = e.target; const tr = el.closest('tr'); const k = keyOf(el);
    if (!tr || !k) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      if (el.tagName === 'SELECT') el.dispatchEvent(new Event('change', { bubbles: true }));
      const next = order[order.indexOf(k) + 1];
      if (next) { const n = fieldIn(tr, next); n?.focus(); n?.select?.(); } else document.getElementById('pp-search-input')?.focus(); // last box → add the next product
      return;
    }
    if (el.tagName !== 'SELECT' || !/^\d$/.test(e.key)) return;
    // numbers pick the option: year 2028 or 28, month 1–12, day 0–31
    e.preventDefault();
    const now = Date.now(); const prev = typed.get(el);
    let s = prev && now - prev.t < 1200 ? prev.s + e.key : e.key;
    if (k === 'exp-y') {
      if (s.length > 4) s = e.key;
      const v = s.length === 2 ? `20${s}` : s.length === 4 ? s : '';
      if (v) choose(el, v);
    } else {
      if (s.length > 2) s = e.key;
      const max = k === 'exp-m' ? 12 : 31;
      if (Number(s) > max) s = e.key;
      const v = k === 'exp-d' && s === '0' ? '00' : String(Number(s)).padStart(2, '0');
      if (!choose(el, v) && s.length > 1) { s = e.key; choose(el, k === 'exp-d' && s === '0' ? '00' : s.padStart(2, '0')); }
    }
    typed.set(el, { s, t: now });
  });
  tbody.addEventListener('click', (e) => { if (e.target.classList.contains('remove')) { const tr = e.target.closest('tr'); tr.classList.add('row-out'); setTimeout(() => { tr.remove(); recalc(); syncEmpty(); }, 180); } });
  // ---- product search (same as new order): any part of name / SKU / category; best sellers before typing
  const pIn = document.getElementById('pp-search-input'); const pList = document.getElementById('pp-search-list');
  let phits = []; let pact = 0;
  const pnorm = (t) => String(t || '').toLowerCase();
  const pmark = (text, words) => { let h = escP(text); for (const w of words) if (w) h = h.replace(new RegExp(`(${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'ig'), '<mark>$1</mark>'); return h; };
  const prow = (p, i, words) => `<li role="option" data-i="${i}" class="${i === 0 ? 'on' : ''}" style="--i:${i % 20}">
    <span class="ps-img">${p.img ? `<img src="${escP(p.img)}" alt="">` : `<span class="ph">${escP(p.name.slice(0, 2).toUpperCase())}</span>`}</span>
    <span class="ps-main"><b>${pmark(p.name, words)}</b><small>${p.sku ? `${pmark(p.sku, words)} · ` : ''}${!words.length && p.sold ? `${p.sold} sold · ` : ''}last cost ${fmt(p.cost)}</small></span>
    <span class="ps-side"><b class="${p.stock <= 0 ? 'error-text' : p.low ? 'warn-text' : ''}">${p.stock} in stock</b><small>${p.low ? 'low — reorder' : ''}</small></span></li>`;
  const psearch = () => {
    const words = pnorm(pIn.value).split(/\s+/).filter(Boolean);
    let heads = {};
    if (words.join('').length < 2) { // best sellers first, then every product (scroll for more)
      const best = pcat.filter((p) => p.sold > 0).sort((a, b) => b.sold - a.sold || a.name.localeCompare(b.name)).slice(0, 5);
      const rest = pcat.filter((p) => !best.includes(p)).sort((a, b) => a.name.localeCompare(b.name));
      phits = [...best, ...rest];
      if (!phits.length || document.activeElement !== pIn) { pList.hidden = true; pIn.setAttribute('aria-expanded', 'false'); return; }
      heads = best.length ? { 0: '<li class="ps-head">🔥 Best sellers</li>', [best.length]: `<li class="ps-head">All products (${rest.length})</li>` } : { 0: `<li class="ps-head">All products (${rest.length})</li>` };
    } else {
      phits = pcat.filter((p) => { const hay = pnorm(`${p.name} ${p.sku} ${p.cat}`); return words.every((w) => hay.includes(w)); })
        .sort((a, b) => (pnorm(a.name).startsWith(words[0]) ? 0 : 1) - (pnorm(b.name).startsWith(words[0]) ? 0 : 1) || a.name.localeCompare(b.name));
      if (phits.length > 1) heads = { 0: `<li class="ps-head">${phits.length} products match</li>` };
    }
    pact = 0;
    if (phits.length) lazyFill(pList, phits, (p, i) => prow(p, i, words), heads);
    else pList.innerHTML = '<li class="ps-none">No product matches. Add it first in Inventory → Add products.</li>';
    pList.scrollTop = 0;
    pList.hidden = false; pIn.setAttribute('aria-expanded', 'true');
  };
  const ppick = (i) => { // stay where you are — the cursor goes to the new line's Lot box without scrolling down
    const p = phits[i]; if (!p) return; const y = window.scrollY;
    const tr = add({ product_id: p.id, qty: 1 }); pIn.value = ''; pList.hidden = true;
    tr?.querySelector('[name="lot_no"]')?.focus({ preventScroll: true }); window.scrollTo({ top: y });
  };
  const pset = (i) => { pact = (i + phits.length) % phits.length; pList._upTo?.(pact); $$('li[data-i]', pList).forEach((li, n) => li.classList.toggle('on', n === pact)); $$('li[data-i]', pList)[pact]?.scrollIntoView({ block: 'nearest' }); };
  if (pIn) {
    pIn.addEventListener('input', psearch); pIn.addEventListener('focus', psearch);
    const pQuiet = async () => { if (await refreshPcat() && document.activeElement === pIn) psearch(); };
    pIn.addEventListener('focus', pQuiet); pIn.addEventListener('input', pQuiet);
    pIn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); if (phits.length) pset(pact + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); if (phits.length) pset(pact - 1); }
      else if (e.key === 'Enter') { e.preventDefault(); if (!pList.hidden) ppick(pact); }
      else if (e.key === 'Escape') pList.hidden = true;
    });
    pList.addEventListener('mousedown', (e) => { const li = e.target.closest('li[data-i]'); if (li) { e.preventDefault(); ppick(Number(li.dataset.i)); } });
    document.addEventListener('click', (e) => { if (!e.target.closest('#pp-search')) pList.hidden = true; });
  }
  form.addEventListener('submit', (e) => { if (!tbody.children.length) { e.preventDefault(); pIn?.focus(); emptyP?.classList.add('shake'); setTimeout(() => emptyP?.classList.remove('shake'), 500); } });
  form.addEventListener('input', recalc);
  const sup = form.elements.supplier_id; const ns = $('.new-sup', form);
  const syncSup = () => { ns.hidden = Boolean(sup.value); };
  sup.addEventListener('change', syncSup); syncSup();
})();

// ---------- HRM: report activity (clicks / typing), at most once a minute ----------
(() => {
  if (!document.querySelector('header.top')) return; // only for signed-in pages
  let clicks = 0; let lastSent = 0;
  const flush = (force) => {
    if (!clicks) return;
    const now = Date.now();
    if (!force && now - lastSent < 60000) return;
    lastSent = now;
    const body = JSON.stringify({ clicks });
    clicks = 0;
    try { fetch('/hrm/ping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, keepalive: true }); } catch { /* offline */ }
  };
  const bump = () => { clicks++; flush(false); };
  document.addEventListener('click', bump, { passive: true, capture: true });
  document.addEventListener('keydown', bump, { passive: true, capture: true });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(true); });
  setInterval(() => flush(false), 30000);
})();

// ---------- count-up numbers ----------
(() => {
  const els = $$('.count[data-count]');
  if (!els.length || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const show = (el, v) => {
    const money = el.dataset.money === '1';
    const r = Math.round(v);
    el.textContent = `${r < 0 ? '−' : ''}${money ? '৳' : ''}${Math.abs(r).toLocaleString('en-IN')}${el.dataset.suffix || ''}`;
  };
  const run = (el) => {
    const end = Number(el.dataset.count) || 0;
    if (Math.abs(end) < 2) return;
    const t0 = performance.now(); const dur = 700;
    const step = (t) => { const p = Math.min(1, (t - t0) / dur); show(el, end * (1 - Math.pow(1 - p, 3))); if (p < 1) requestAnimationFrame(step); };
    show(el, 0); requestAnimationFrame(step);
  };
  const io = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => entries.forEach((e) => { if (e.isIntersecting) { run(e.target); io.unobserve(e.target); } })) : null;
  els.forEach((el) => (io ? io.observe(el) : run(el)));
})();

// ---------- product photo: resize in the browser, send as a small JPEG ----------
document.addEventListener('change', (e) => {
  const input = e.target.closest('input[data-photo]');
  if (!input || !input.files[0]) return;
  const form = input.closest('form');
  const hidden = form.querySelector('input[name="image_data"]');
  const preview = form.querySelector('[data-photo-preview]');
  const file = input.files[0];
  if (!file.type.startsWith('image/')) { alert('Please choose an image file'); input.value = ''; return; }
  const img = new Image();
  img.onload = () => {
    const max = 800;
    const scale = Math.min(1, max / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    hidden.value = c.toDataURL('image/jpeg', 0.85);
    if (preview) preview.innerHTML = `<img src="${hidden.value}" alt="">`;
    URL.revokeObjectURL(img.src);
  };
  img.onerror = () => { alert('Could not read that image'); input.value = ''; };
  img.src = URL.createObjectURL(file);
});

// ---------- pick list: selected orders → printable picking list ----------
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-picklist]');
  if (!b) return;
  const ids = window.orderSelection ? window.orderSelection() : $$('input[type="checkbox"][name="order_id"]:checked').map((c) => c.value);
  if (!ids.length) {
    let msg = document.getElementById('picklist-msg');
    if (!msg) { msg = document.createElement('p'); msg.id = 'picklist-msg'; msg.className = 'warn'; document.querySelector('[data-bulk]')?.after(msg); }
    msg.textContent = 'Tick the orders you want to pick first, then click Pick list.';
    return;
  }
  window.open(`/orders/picklist?ids=${ids.join(',')}`, '_blank');
});
if (document.body.dataset.autoprint === '1') {
  window.addEventListener('load', () => setTimeout(() => window.print(), 300));
}

// ---------- selects that submit their form on change (sort, product log) ----------
document.addEventListener('change', (e) => { if (e.target.matches('select[data-autosubmit]')) e.target.form?.requestSubmit(); });

// ---------- users: detailed View / Edit access ----------
$$('[data-perms]').forEach((fs) => {
  const sel = fs.form?.querySelector('[data-role-select]');
  let defaults = {};
  try { defaults = JSON.parse(fs.dataset.defaults || '{}'); } catch { /* ignore */ }
  const boxes = (root = fs) => $$('input[name="perm"]', root);
  const pair = (key) => ({ view: fs.querySelector(`input[data-key="${key}"][data-lvl="view"]`), edit: fs.querySelector(`input[data-key="${key}"][data-lvl="edit"]`) });
  const count = () => $$('.pgroup', fs).forEach((g) => {
    const keys = [...new Set(boxes(g).map((b) => b.dataset.key))];
    const n = keys.filter((k) => boxes(g).some((b) => b.dataset.key === k && b.checked)).length;
    const c = g.querySelector('[data-count]');
    c.textContent = `${n}/${keys.length}`; c.className = `pcount ${n === keys.length ? 'full' : n ? 'some' : ''}`;
  });
  // Edit includes View; removing View removes Edit
  fs.addEventListener('change', (e) => {
    const cb = e.target.closest('input[name="perm"]'); if (!cb) return;
    const p = pair(cb.dataset.key);
    if (cb.dataset.lvl === 'edit' && cb.checked && p.view) p.view.checked = true;
    if (cb.dataset.lvl === 'view' && !cb.checked && p.edit) p.edit.checked = false;
    cb.closest('tr')?.classList.remove('flash-row'); void cb.offsetWidth; cb.closest('tr')?.classList.add('flash-row');
    count();
  });
  const setAll = (root, mode) => boxes(root).forEach((b) => { b.checked = mode === 'edit' || (mode === 'view' && b.dataset.lvl === 'view'); });
  const applyRole = (role) => { const on = defaults[role] || {}; boxes().forEach((b) => { const l = on[b.dataset.key]; b.checked = b.dataset.lvl === 'view' ? Boolean(l) : l === 'edit'; }); };
  fs.addEventListener('click', (e) => {
    const g = e.target.closest('[data-group-all]');
    if (g) { e.preventDefault(); setAll(g.closest('.pgroup'), g.dataset.groupAll); count(); }
    const a = e.target.closest('[data-perm-all]');
    if (a) { e.preventDefault(); if (a.dataset.permAll === 'role') applyRole(sel?.value); else setAll(fs, a.dataset.permAll); count(); }
  });
  sel?.addEventListener('change', () => { fs.disabled = sel.value === 'admin'; applyRole(sel.value); count(); });
  count();
});

// ---------- thin progress bar while the next page loads ----------
(() => {
  if (!document.querySelector('header.top')) return;
  const bar = document.createElement('div'); bar.id = 'nav-progress'; document.body.appendChild(bar);
  const go = () => { bar.classList.remove('go'); void bar.offsetWidth; bar.classList.add('go'); };
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || a.target || a.hasAttribute('download')) return;
    const href = a.getAttribute('href');
    if (!href || href.startsWith('#') || href.startsWith('javascript') || /\.csv(\?|$)/.test(href) || a.origin !== location.origin) return;
    go();
  });
  document.addEventListener('submit', (e) => { if (!e.defaultPrevented && !e.target.target) go(); });
  window.addEventListener('pageshow', () => bar.classList.remove('go'));
})();

// ---------- welcome screen: live clock ----------
(() => {
  const w = document.querySelector('.welcome[data-tz]');
  if (!w) return;
  const tzh = Number(w.dataset.tz) || 0;
  const clock = w.querySelector('[data-clock]');
  const date = w.querySelector('[data-date]');
  const tick = () => {
    const d = new Date(Date.now() + tzh * 3600e3);
    const p = (n) => String(n).padStart(2, '0');
    clock.innerHTML = `${p(d.getUTCHours())}<span class="colon">:</span>${p(d.getUTCMinutes())}`;
    date.textContent = d.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  };
  tick(); setInterval(tick, 1000);
})();

// ---------- products: slide-in add / edit panel ----------
(() => {
  const d = document.querySelector('[data-drawer]');
  if (!d) return;
  const open = () => { d.hidden = false; d.classList.remove('closing'); d.classList.add('open'); document.body.classList.add('drawer-lock'); d.querySelector('input[name="name"]')?.focus(); };
  const close = (e) => {
    if (d.querySelector('input[name="id"]') || d.querySelector('.error')) return; // edit/error: follow the link so the page resets
    e?.preventDefault();
    d.classList.add('closing'); document.body.classList.remove('drawer-lock');
    setTimeout(() => { d.hidden = true; d.classList.remove('open', 'closing'); }, 200);
  };
  if (!d.hidden) document.body.classList.add('drawer-lock');
  document.querySelector('[data-drawer-open]')?.addEventListener('click', (e) => { if (d.querySelector('input[name="id"]')) return; e.preventDefault(); open(); });
  d.querySelectorAll('[data-drawer-close]').forEach((a) => a.addEventListener('click', close));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !d.hidden) { const a = d.querySelector('[data-drawer-close]'); if (d.querySelector('input[name="id"]') || d.querySelector('.error')) location.href = a.href; else close(); } });
})();

// ---------- purchase expiry: Year / Month "Jan (1)" / Day → yyyy-mm-dd ----------
function setExpPick(row, value) {
  const box = row.querySelector('.exp-pick');
  if (!box) return;
  const [y, m, d] = String(value || '').split('-');
  const ys = box.querySelector('.exp-y');
  if (y && ![...ys.options].some((o) => o.value === y)) ys.add(new Option(y, y));
  ys.value = y || ''; box.querySelector('.exp-m').value = m || ''; box.querySelector('.exp-d').value = d || '';
  box.querySelector('[name="expiry"]').value = value || '';
}
document.addEventListener('change', (e) => {
  const box = e.target.closest?.('.exp-pick');
  if (!box) return;
  const y = box.querySelector('.exp-y').value; const m = box.querySelector('.exp-m').value; const ds = box.querySelector('.exp-d');
  const last = y && m ? new Date(Number(y), Number(m), 0).getDate() : 31;
  [...ds.options].forEach((o) => { if (o.value && o.value !== '00') o.disabled = Number(o.value) > last; }); // no 31 Feb; 0 = month only
  if (y && m && ds.value && Number(ds.value) > last) ds.value = String(last).padStart(2, '0'); // e.g. 31 → 28 for February
  box.querySelector('[name="expiry"]').value = y && m && ds.value ? `${y}-${m}-${ds.value}` : '';
});

// ---------- products / agent prices: the list follows every letter you type, without visible reloads ----------
(() => {
  const input = document.querySelector('input[data-live-search]');
  const box = document.querySelector('[data-live-results]');
  if (!input || !box) return;
  let timer; let slow; let ctrl; let last = input.value.trim();
  const cache = new Map(); // url -> { html, at }: going back to an earlier word is instant
  const get = async (url, signal) => {
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < 20000) return hit.html;
    const html = await (await fetch(url, { signal, headers: { Accept: 'text/html' }, credentials: 'same-origin' })).text();
    cache.set(url, { html, at: Date.now() });
    if (cache.size > 40) cache.delete(cache.keys().next().value);
    return html;
  };
  const urlFor = (q) => {
    const url = new URL(location.href);
    if (q) url.searchParams.set('q', q); else url.searchParams.delete('q');
    url.searchParams.delete('page');
    return url;
  };
  const swap = (html) => {
    const fresh = new DOMParser().parseFromString(html, 'text/html').querySelector('[data-live-results]');
    if (!fresh) return;
    const focused = document.activeElement === input;
    const a = input.selectionStart; const b = input.selectionEnd;
    box.classList.add('live-on'); // rows appear in place, without entrance animations
    box.style.minHeight = `${box.offsetHeight}px`; // hold the height for a frame so the page doesn't jump
    [...box.children].forEach((el) => { if (!el.contains(input)) el.remove(); });
    const frag = document.createDocumentFragment();
    [...fresh.children].forEach((el) => { if (!el.querySelector('[data-live-search]')) frag.appendChild(document.importNode(el, true)); });
    box.appendChild(frag);
    const toolbar = box.querySelector('.ptoolbar');
    if (toolbar && box.firstElementChild !== toolbar) box.prepend(toolbar);
    if (focused && document.activeElement !== input) { input.focus(); try { input.setSelectionRange(a, b); } catch { /* ignore */ } }
    requestAnimationFrame(() => { box.style.minHeight = ''; });
  };
  const run = async () => {
    const q = input.value.trim();
    if (q === last) return;
    last = q;
    const url = urlFor(q);
    ctrl?.abort(); ctrl = new AbortController();
    clearTimeout(slow); slow = setTimeout(() => box.classList.add('loading'), 400); // only a very slow answer dims the list
    try {
      swap(await get(url.href, ctrl.signal));
      history.replaceState(null, '', url);
    } catch { /* replaced by the next letter */ } finally { clearTimeout(slow); box.classList.remove('loading'); }
  };
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, cache.has(urlFor(input.value.trim()).href) ? 0 : 120); });
  input.closest('form')?.addEventListener('submit', (e) => { e.preventDefault(); clearTimeout(timer); run(); }); // Enter: no page reload
  document.addEventListener('submit', () => cache.clear(), true); // any save changes the data, so ask the server again
})();

// ---------- staff task bar: tasks roll one by one ----------
(() => {
  const roll = document.querySelector('[data-roll]');
  if (!roll) return;
  const items = [...roll.children];
  if (items.length < 2) return;
  let i = 0; let paused = false;
  roll.addEventListener('mouseenter', () => { paused = true; }); roll.addEventListener('mouseleave', () => { paused = false; });
  setInterval(() => {
    if (paused || document.hidden) return;
    items[i].classList.remove('on'); items[i].classList.add('off');
    const old = items[i]; setTimeout(() => old.classList.remove('off'), 450);
    i = (i + 1) % items.length; items[i].classList.add('on');
  }, 3800);
})();

// ---------- task form: "Pick…" shows the date / time boxes ----------
document.addEventListener('change', (e) => {
  if (e.target.name !== 'due_quick') return;
  const pick = e.target.form?.querySelector('.due-pick'); if (!pick) return;
  pick.hidden = e.target.value !== 'pick';
  const d = pick.querySelector('[name="due_date"]');
  if (!pick.hidden && d && !d.value) d.value = new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10);
});

// ---------- long logs: show 10 rows, scroll inside the box for more ----------
(() => {
  const fit = () => document.querySelectorAll('.scroll10').forEach((box) => {
    const rows = box.querySelectorAll('tbody tr');
    if (rows.length <= 10) { box.style.maxHeight = ''; return; }
    const r = rows[9];
    box.style.maxHeight = `${r.offsetTop + r.offsetHeight + 2}px`; // exactly 10 rows plus the header
  });
  fit();
  addEventListener('resize', fit);
})();

// ---------- agent prices: save without reloading the page ----------
(() => {
  const table = document.querySelector('.agent-table');
  if (!table) return;
  const card = table.closest('[data-live-results]') || document;
  card.classList.add('agent-ajax'); // on the card, so it survives the live search swapping the table
  let toastEl; let toastTimer;
  const toast = (text, type, ms = 2600) => {
    if (!toastEl) { toastEl = document.createElement('div'); toastEl.className = 'live-toast'; toastEl.setAttribute('role', 'status'); document.body.appendChild(toastEl); }
    toastEl.textContent = text; toastEl.className = `live-toast show ${type || 'ok'}`;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms);
  };
  const busy = new Set();
  const save = async (form) => {
    const tr = form.closest('tr[data-pid]');
    if (!tr || busy.has(form)) return;
    busy.add(form); tr.classList.add('saving');
    // instant feedback before the server answers
    const sw = form.querySelector('.switch'); if (sw) { sw.classList.toggle('on'); const sp = sw.querySelector('span'); if (sp) sp.textContent = sw.classList.contains('on') ? 'On' : 'Off'; }
    const so = form.querySelector('.so-btn'); if (so) { so.classList.toggle('is-out'); tr.classList.toggle('row-so', so.classList.contains('is-out')); }
    try {
      const r = await fetch(form.action, { method: 'POST', body: new URLSearchParams(new FormData(form)), headers: { Accept: 'text/html' }, credentials: 'same-origin' });
      if (r.redirected && /\/login/.test(new URL(r.url).pathname)) { location.reload(); return; }
      const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
      const fl = doc.querySelector('.flash');
      if (fl) toast(fl.textContent.trim(), fl.classList.contains('error') ? 'error' : fl.classList.contains('warn') ? 'warn' : 'ok', fl.classList.contains('warn') ? 9000 : 2600);
      const fresh = doc.querySelector(`.agent-table tr[data-pid="${tr.dataset.pid}"]`);
      if (fresh) tr.replaceWith(document.importNode(fresh, true));
      else { tr.classList.add('row-out'); setTimeout(() => tr.remove(), 250); } // no longer in this filter
      const chips = doc.querySelector('.fchips'); const mine = card.querySelector('.fchips');
      if (chips && mine) mine.replaceWith(document.importNode(chips, true));
      const foot = doc.querySelector('.pfoot .muted'); const myFoot = card.querySelector('.pfoot .muted');
      if (foot && myFoot) myFoot.innerHTML = foot.innerHTML;
    } catch {
      toast('Couldn’t save — check the connection and try again', 'error');
      tr.classList.remove('saving');
    } finally { busy.delete(form); }
  };
  // the one Discount switch for all products: refresh the list part of the card in place
  const saveAll = async (form) => {
    const sw = form.querySelector('.switch'); if (sw) { sw.classList.toggle('on'); const sp = sw.querySelector('span'); if (sp) sp.textContent = sw.classList.contains('on') ? 'On' : 'Off'; }
    card.classList.add('loading');
    try {
      const r = await fetch(form.action, { method: 'POST', body: new URLSearchParams(new FormData(form)), headers: { Accept: 'text/html' }, credentials: 'same-origin' });
      const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
      const fl = doc.querySelector('.flash');
      if (fl) toast(fl.textContent.trim(), fl.classList.contains('error') ? 'error' : fl.classList.contains('warn') ? 'warn' : 'ok', fl.classList.contains('warn') ? 9000 : 2600);
      const fresh = doc.querySelector('[data-live-results]');
      if (fresh) {
        [...card.children].forEach((el) => { if (!el.querySelector('[data-live-search]')) el.remove(); });
        [...fresh.children].forEach((el) => { if (!el.querySelector('[data-live-search]')) card.appendChild(document.importNode(el, true)); });
      }
    } catch { toast('Couldn’t save — check the connection and try again', 'error'); } finally { card.classList.remove('loading'); }
  };
  card.addEventListener('submit', (e) => {
    const form = e.target;
    if (form.matches('[data-ajax-all]')) { e.preventDefault(); saveAll(form); return; }
    if (!form.closest('.agent-table') || !form.closest('tr[data-pid]')) return;
    e.preventDefault();
    save(form);
  });
  // discount price saves by itself when you leave the box (or press Enter)
  card.addEventListener('change', (e) => {
    const inp = e.target.closest('.agent-table .disc-form input[name="discount_price"], .agent-table .note-form input[name="agent_note"], .agent-table .hl-form input[name="agent_highlight"]');
    if (inp && inp.value !== inp.defaultValue) inp.form.requestSubmit();
  });
})();

// ---------- motion graphics ----------
(() => {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!document.querySelector('header.top')) return;
  // ambient background
  const amb = document.createElement('div'); amb.className = 'ambient'; amb.setAttribute('aria-hidden', 'true');
  amb.innerHTML = '<i></i><i></i><i></i>'; document.body.prepend(amb);
  if (reduce) return;
  // sliding pill behind the active menu item (slides from the last page's item)
  const nav = document.getElementById('nav');
  const on = nav?.querySelector('a.on');
  if (nav && on && getComputedStyle(nav).display !== 'none' && on.offsetWidth) {
    const pill = document.createElement('span'); pill.className = 'nav-pill'; nav.prepend(pill); nav.classList.add('has-pill');
    const place = (el, animate) => { if (!animate) pill.style.transition = 'none'; pill.style.left = `${el.offsetLeft}px`; pill.style.width = `${el.offsetWidth}px`; if (!animate) { void pill.offsetWidth; pill.style.transition = ''; } };
    let prev = null; try { prev = JSON.parse(sessionStorage.getItem('nav-pill') || 'null'); } catch { /* ignore */ }
    if (prev) { pill.style.transition = 'none'; pill.style.left = `${prev.l}px`; pill.style.width = `${prev.w}px`; void pill.offsetWidth; pill.style.transition = ''; requestAnimationFrame(() => place(on, true)); } else place(on, false);
    nav.querySelectorAll('a').forEach((a) => { a.addEventListener('mouseenter', () => place(a, true)); });
    nav.addEventListener('mouseleave', () => place(on, true));
    window.addEventListener('beforeunload', () => { try { sessionStorage.setItem('nav-pill', JSON.stringify({ l: on.offsetLeft, w: on.offsetWidth })); } catch { /* ignore */ } });
    window.addEventListener('resize', () => place(on, false));
  }
  // reveal cards / tiles that start below the fold
  if ('IntersectionObserver' in window) {
    const els = [...document.querySelectorAll('main .card, main .kpi, main .wl-stat')].filter((el) => el.getBoundingClientRect().top > window.innerHeight);
    const io = new IntersectionObserver((entries) => entries.forEach((en) => {
      if (!en.isIntersecting) return;
      const el = en.target; io.unobserve(el);
      el.classList.add('reveal-go'); el.classList.remove('reveal-wait');
      el.addEventListener('transitionend', () => el.classList.remove('reveal-go'), { once: true }); // leave no transform behind
    }), { rootMargin: '0px 0px -40px 0px' });
    els.forEach((el) => { el.classList.add('reveal-wait'); io.observe(el); });
  }
  // ripple on buttons
  document.addEventListener('pointerdown', (e) => {
    const b = e.target.closest('.btn, .so-btn, .act-btn, .fchip');
    if (!b || b.disabled) return;
    const r = b.getBoundingClientRect(); const s = Math.max(r.width, r.height);
    const span = document.createElement('span'); span.className = 'ripple';
    span.style.cssText = `width:${s}px;height:${s}px;left:${e.clientX - r.left - s / 2}px;top:${e.clientY - r.top - s / 2}px`;
    b.appendChild(span); setTimeout(() => span.remove(), 600);
  });
  // soft fade while the next page loads
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (!a || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || a.target || a.hasAttribute('download')) return;
    const href = a.getAttribute('href');
    if (!href || href.startsWith('#') || a.origin !== location.origin || /\.csv(\?|$)/.test(href) || a.hasAttribute('data-drawer-open') || a.hasAttribute('data-drawer-close')) return;
    document.body.classList.add('leaving');
  });
  window.addEventListener('pageshow', () => document.body.classList.remove('leaving'));
})();

// ---------- 🔔 notification bell (same code in Garnish Hunt and Avenik) ----------
(() => {
  const btn = document.querySelector('[data-bell]');
  if (!btn) return;
  const pop = document.querySelector('[data-bell-pop]');
  const badge = btn.querySelector('[data-bell-n]');
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  let last = Number(badge.textContent.replace('+', '')) || 0;
  const setCount = (n, level) => {
    badge.hidden = !n; badge.textContent = n > 99 ? '99+' : String(n);
    btn.className = `bell ${n ? `has lv-${level || 'info'}` : ''}`;
    btn.setAttribute('aria-label', `Notifications${n ? `: ${n}` : ''}`);
  };
  const render = (d) => {
    if (!d.groups.length) { pop.innerHTML = '<p class="bell-empty">✅ Nothing to check right now.</p>'; return; }
    pop.innerHTML = `<div class="bell-head"><b>${d.count} to check</b></div>${d.groups.map((g) => `<section class="bell-g lv-${esc(g.level)}">
      <a class="bell-gt" href="${esc(g.href)}"><span>${esc(g.icon || '•')} ${esc(g.title)}</span><b>${g.count}</b></a>
      ${(g.items || []).map((i) => `<a class="bell-i lv-${esc(i.level)}" href="${esc(i.href)}"><i></i><span>${esc(i.text)}</span></a>`).join('')}
      ${g.count > (g.items || []).length ? `<a class="bell-more" href="${esc(g.href)}">See all ${g.count}</a>` : ''}</section>`).join('')}`;
  };
  const load = async () => {
    try {
      const r = await fetch('/notifications', { headers: { Accept: 'application/json' } });
      if (!r.ok) return null;
      const d = await r.json();
      setCount(d.count, d.level);
      return d;
    } catch { return null; }
  };
  const toast = (text) => {
    const t = document.createElement('a'); t.className = 'bell-toast'; t.href = '#'; t.textContent = text;
    t.addEventListener('click', (e) => { e.preventDefault(); t.remove(); open(); });
    document.body.append(t); requestAnimationFrame(() => t.classList.add('show'));
    setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 400); }, 6000);
  };
  const open = async () => {
    pop.hidden = false; btn.setAttribute('aria-expanded', 'true');
    const d = await load(); if (d) { render(d); last = d.count; }
  };
  const close = () => { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); };
  btn.addEventListener('click', (e) => { e.stopPropagation(); if (pop.hidden) open(); else close(); });
  document.addEventListener('click', (e) => { if (!pop.hidden && !e.target.closest('.bell-wrap')) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !pop.hidden) { close(); btn.focus(); } });
  // check every minute; pop up a note when new alerts arrive
  setInterval(async () => {
    if (document.hidden) return;
    const d = await load(); if (!d) return;
    if (d.count > last) { btn.classList.add('ring'); setTimeout(() => btn.classList.remove('ring'), 1200); toast(`🔔 ${d.count - last} new alert${d.count - last === 1 ? '' : 's'} to check`); }
    if (!pop.hidden) render(d);
    last = d.count;
  }, 60e3);
})();

// ---- invoice print: A5 landscape / 2 per A4, and shrink the text until each invoice fits its page
(() => {
  const body = document.body;
  if (!body?.classList.contains('print-invoices')) return;
  const style = document.getElementById('inv-page');
  const fit = () => {
    document.querySelectorAll('.inv-pages .sheet').forEach((sh) => {
      sh.classList.remove('tall');
      const inner = sh.querySelector('.sheet-in');
      const cs = getComputedStyle(sh);
      const room = () => sh.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      const over = () => inner.offsetHeight > room() + 1 || inner.scrollWidth > inner.clientWidth + 1;
      let fs = 9.5;
      sh.style.setProperty('--fs', `${fs}pt`);
      while (over() && fs > 6.5) { fs -= 0.25; sh.style.setProperty('--fs', `${fs}pt`); }
      if (over()) sh.classList.add('tall'); // too long even at the smallest size: let it continue on the next page, nothing is cut
    });
  };
  const setLay = (lay, save) => {
    body.classList.remove('lay-a5', 'lay-a4');
    body.classList.add(`lay-${lay}`);
    body.dataset.invLayout = lay;
    if (style) style.textContent = style.dataset[lay];
    document.querySelectorAll('[data-inv-lay]').forEach((b) => b.classList.toggle('on', b.dataset.invLay === lay));
    if (save) try { localStorage.setItem('invPaper', lay); } catch { /* storage unavailable */ }
    fit();
  };
  let saved = null;
  try { saved = localStorage.getItem('invPaper'); } catch { /* storage unavailable */ }
  const fromUrl = new URLSearchParams(location.search).get('layout');
  setLay(fromUrl === 'a4' || fromUrl === 'a5' ? fromUrl : saved === 'a5' ? 'a5' : body.dataset.invLayout || 'a4', false);
  document.addEventListener('click', (e) => { const b = e.target.closest('[data-inv-lay]'); if (b) setLay(b.dataset.invLay, true); });
  window.addEventListener('beforeprint', fit);
  if (document.fonts?.ready) document.fonts.ready.then(fit);
})();

// ---- order form: a mobile number typed in Bangla digits (০১৭…) turns into English digits (017…) as you type
document.addEventListener('input', (e) => {
  const el = e.target;
  if (!el.matches?.('#order-form [name="customer_phone"]') || !/[০-৯]/.test(el.value)) return;
  const pos = el.selectionStart;
  el.value = el.value.replace(/[০-৯]/g, (d) => String(d.charCodeAt(0) - 0x09E6));
  try { el.setSelectionRange(pos, pos); } catch { /* not a text input */ }
}, true);
// ---- customer import: read the chosen CSV file into the text box
document.addEventListener('change', (e) => {
  const f = e.target.closest?.('[data-csv-file]');
  if (!f?.files?.[0]) return;
  const r = new FileReader();
  r.onload = () => { const ta = f.closest('form').querySelector('textarea[name="csv"]'); ta.value = String(r.result || ''); };
  r.readAsText(f.files[0]);
});

// ---------- 🤖 Shop Assistant (admin only) ----------
(() => {
  const form = document.getElementById('ast-form');
  if (!form) return;
  const log = document.getElementById('ast-log'); const ta = document.getElementById('ast-text');
  const thumbs = document.getElementById('ast-thumbs'); const sendBtn = document.getElementById('ast-send');
  let pics = []; // data URLs, resized in the browser
  const escH = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const md = (s) => escH(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\n/g, '<br>');
  const scroll = () => { log.scrollTop = log.scrollHeight; window.scrollTo({ top: document.body.scrollHeight }); };
  const bubble = (cls, html) => { const d = document.createElement('div'); d.className = `am ${cls}`; d.innerHTML = html; log.append(d); scroll(); return d; };
  const resize = (file) => new Promise((ok, bad) => {
    const img = new Image(); const url = URL.createObjectURL(file);
    img.onload = () => {
      const max = 1600; const k = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); URL.revokeObjectURL(url);
      ok(c.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => bad(new Error('Not an image')); img.src = url;
  });
  const drawThumbs = () => {
    thumbs.innerHTML = pics.map((p, i) => `<span class="ast-thumb"><img src="${p}" alt=""><button type="button" data-rm="${i}" aria-label="Remove photo">×</button></span>`).join('');
  };
  document.addEventListener('change', async (e) => {
    const f = e.target.closest('[data-ast-file]');
    if (!f) return;
    for (const file of [...f.files].slice(0, 4 - pics.length)) { try { pics.push(await resize(file)); } catch { /* skip */ } }
    f.value = ''; drawThumbs(); ta.focus();
  });
  thumbs.addEventListener('click', (e) => { const b = e.target.closest('[data-rm]'); if (b) { pics.splice(Number(b.dataset.rm), 1); drawThumbs(); } });
  const send = async (text) => {
    if (!text.trim() && !pics.length) return;
    bubble('am-me', `${md(text)}${pics.length ? `<div class="am-pics">${pics.map((p) => `<img src="${p}" alt="">`).join('')}</div>` : ''}`);
    const images = pics; pics = []; drawThumbs(); ta.value = '';
    const wait = bubble('am-ai am-wait', '<span class="dots"><i></i><i></i><i></i></span>');
    sendBtn.disabled = true;
    try {
      const r = await fetch('/assistant/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, images }) });
      const d = await r.json().catch(() => ({ error: 'Server error' }));
      wait.remove();
      if (!r.ok) { bubble('am-ai am-err', `⚠ ${escH(d.error || 'Something went wrong')}`); return; }
      bubble('am-ai', md(d.reply || ''));
      for (const c of d.cards || []) log.insertAdjacentHTML('beforeend', c);
      scroll();
    } catch { wait.remove(); bubble('am-ai am-err', '⚠ Network problem — try again'); } finally { sendBtn.disabled = false; ta.focus(); }
  };
  form.addEventListener('submit', (e) => { e.preventDefault(); send(ta.value); });
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(ta.value); } });
  const CHIPS = { 'Add product': 'Add product: ', 'Update prices': 'Change price: ', 'Purchase from bill': 'Here is the supplier bill — please make the purchase.', 'Low stock': 'What is low in stock?', 'Today’s sales': 'Today’s sales?', 'Expiring in 60 days': 'Which products expire in the next 60 days?' };
  document.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-chip]');
    if (chip) {
      const t = CHIPS[chip.dataset.chip] || chip.dataset.chip;
      if (/\?$/.test(t)) return send(t);
      ta.value = t; ta.focus();
      if (chip.dataset.chip === 'Purchase from bill') form.querySelector('[data-ast-file]').click();
    }
  });
  // preview cards: Confirm / Cancel / Undo
  log.parentElement.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-ac]');
    if (!b) return;
    const card = b.closest('[data-action]'); const op = b.dataset.ac;
    const body = {};
    if (op === 'confirm' && card.querySelector('.ac-in')) {
      const items = [];
      card.querySelectorAll('.ac-in').forEach((i) => { (items[i.dataset.line] ||= {})[i.dataset.k] = i.value; });
      body.edits = { items };
    }
    if (op === 'undo' && !confirm('Undo this change?')) return;
    const go = async (extra = {}) => {
      b.disabled = true;
      const r = await fetch(`/assistant/actions/${card.dataset.action}/${op}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, ...extra }) });
      const d = await r.json().catch(() => ({ error: 'Server error' }));
      b.disabled = false;
      if (d.needSure) { if (confirm(d.message)) return go({ sure: true }); return; }
      if (d.card) { card.insertAdjacentHTML('afterend', d.card); const nc = card.nextElementSibling; card.remove(); if (d.error) nc.insertAdjacentHTML('beforeend', `<p class="ac-err">⚠ ${escH(d.error)}</p>`); }
      else if (d.error) card.insertAdjacentHTML('beforeend', `<p class="ac-err">⚠ ${escH(d.error)}</p>`);
    };
    go();
  });
  scroll();
})();

// ---------- packing: ⚡ quick pack (scan the invoice or parcel ID only → Packed) ----------
(() => {
  const qp = document.getElementById('quick-pack');
  if (!qp) return;
  const full = document.getElementById('packing'); const input = document.getElementById('quick-scan');
  const msg = document.getElementById('quick-msg'); const done = document.getElementById('quick-done');
  const tabs = $$('[data-pack-mode]');
  const setMode = (m, save) => {
    tabs.forEach((t) => t.classList.toggle('on', t.dataset.packMode === m));
    const kp = document.getElementById('keep-pack');
    qp.hidden = m !== 'quick'; full.hidden = m !== 'full'; if (kp) kp.hidden = m !== 'keep';
    if (save) try { localStorage.setItem('packMode', m); } catch { /* storage unavailable */ }
    (m === 'quick' ? input : m === 'keep' ? document.getElementById('keep-scan') : document.getElementById('scan-invoice'))?.focus();
    if (m === 'keep') window.__keepRefresh?.();
  };
  tabs.forEach((t) => t.addEventListener('click', () => setMode(t.dataset.packMode, true)));
  let saved = 'full'; try { saved = localStorage.getItem('packMode') || 'full'; } catch { /* ignore */ }
  setMode(['quick', 'keep'].includes(saved) ? saved : 'full', false);
  const beep = (ok) => { try { const a = new AudioContext(); const o = a.createOscillator(); o.frequency.value = ok ? 880 : 220; o.connect(a.destination); o.start(); o.stop(a.currentTime + (ok ? 0.08 : 0.25)); } catch { /* no sound */ } };
  input.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const code = input.value.trim(); input.value = '';
    if (!code) return;
    const r = await fetch('/packing/quick', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
    const d = await r.json().catch(() => ({ error: 'Server error' }));
    msg.hidden = false;
    if (!r.ok) { msg.className = 'scan-msg err'; msg.textContent = `✕ ${d.error}`; beep(false); return; }
    msg.className = 'scan-msg ok'; msg.textContent = `✓ ${d.order.invoice_no} packed — ${d.order.customer_name}`; beep(true);
    const li = document.createElement('li');
    li.innerHTML = `<b></b> <span></span> <small class="muted"></small>`;
    li.querySelector('b').textContent = `✓ ${d.order.invoice_no}`; li.querySelector('span').textContent = d.order.customer_name;
    li.querySelector('small').textContent = `${d.order.items} item${d.order.items === 1 ? '' : 's'} · ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    done.prepend(li);
  });
})();
// ---------- sticky product search (New order / New purchase) sits just under the top bar ----------
(() => {
  const top = document.querySelector('header.top');
  if (!top || !document.querySelector('#psearch, #pp-search')) return;
  const set = () => document.documentElement.style.setProperty('--top-h', `${top.offsetHeight}px`);
  set(); window.addEventListener('resize', set);
})();

// ---------- "Click to add products" panel (New order / New purchase): always-open list, Code/SKU + Name search, ★ favourites ----------
document.querySelectorAll('[data-qpick]').forEach((box) => {
  const kind = box.dataset.qpick;
  let cat = [];
  try { cat = JSON.parse(document.getElementById(box.dataset.catalog)?.textContent || '[]'); } catch { /* ignore */ }
  const skuIn = box.querySelector('.qp-sku'); const nameIn = box.querySelector('.qp-name'); const favBtn = box.querySelector('.qp-favbtn'); const list = box.querySelector('.qp-list');
  const escQ = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const money = (n) => `৳${Number(n || 0).toLocaleString('en-IN')}`;
  const norm = (s) => String(s || '').toLowerCase();
  let favOnly = false; let shown = [];
  const filtered = () => {
    const sku = norm(skuIn.value).trim(); const words = norm(nameIn.value).trim().split(/\s+/).filter(Boolean);
    for (const p of cat) if (p._n === undefined) { p._n = norm(p.name); p._k = norm(p.sku); } // lower-case once, not on every key
    let l = cat.filter((p) => !p.off && (!favOnly || p.fav) && (!sku || p._k.includes(sku)) && words.every((w) => p._n.includes(w)));
    l.sort((a, b) => (b.fav || 0) - (a.fav || 0) || (sku && a._k === sku ? -1 : sku && b._k === sku ? 1 : 0)
      || (words[0] ? (a._n.startsWith(words[0]) ? 0 : 1) - (b._n.startsWith(words[0]) ? 0 : 1) : 0)
      || (b.s30 || 0) - (a.s30 || 0) || (b.sold || 0) - (a.sold || 0) || a.name.localeCompare(b.name));
    return l;
  };
  // New purchase: products already added to this purchase are shown in red
  const rowsBox = kind === 'purchase' ? document.querySelector(box.dataset.tbody) : null;
  const added = () => new Set(rowsBox ? [...rowsBox.querySelectorAll('[name="product_id"]')].map((i) => i.value) : []);
  // drawn in small pieces: the first rows at once, more while scrolling the list (smooth typing with many products)
  const STEP = kind === 'purchase' ? 12 : 24;
  let all = []; let drawn = 0;
  const itemHtml = (p, inBill) => `<div class="qp-item${p.stock <= 0 ? ' out' : ''}${inBill.has(String(p.id)) ? ' qp-added' : ''}" data-qp="${p.id}" role="listitem" tabindex="0">
      <span class="qp-img">${p.img ? `<img src="${escQ(p.img)}" alt="" loading="lazy">` : '<span class="qp-noimg">No image</span>'}</span>
      <span class="qp-info"><b class="qp-nm">${p.nh || escQ(p.name)}</b><span class="qp-sk">SKU: ${escQ(p.sku || '—')}${kind === 'purchase' && p.lot ? ` <span class="qp-lot">· Last batch <b>${escQ(p.lot)}</b>${p.exp ? ` · Exp <b>${escQ(String(p.exp).replace(/-00$/, ''))}</b>` : ''}</span>` : ''}</span>
        <span class="qp-meta"><span>${kind === 'order' ? `Price: ${money(p.price)}` : `Purchase price: ${money(p.cost)}`}</span><span>Stock: ${p.stock}</span></span></span>
      <button type="button" class="qp-star${p.fav ? ' on' : ''}" data-fav="${p.id}" aria-label="${p.fav ? 'Remove from' : 'Add to'} favourites" title="Favourite">${p.fav ? '★' : '☆'}</button></div>`;
  const more = () => {
    if (drawn >= all.length) return;
    const inBill = added(); const next = all.slice(drawn, drawn + STEP); drawn += next.length;
    list.insertAdjacentHTML('beforeend', next.map((p) => itemHtml(p, inBill)).join(''));
  };
  const draw = () => {
    all = filtered(); shown = all; drawn = 0;
    if (!all.length) { list.innerHTML = `<p class="muted qp-none">${favOnly ? 'No favourites yet — tap ☆ on a product.' : 'No product matches.'}</p>`; return; }
    list.innerHTML = ''; list.scrollTop = 0; more();
  };
  list.addEventListener('scroll', () => { if (list.scrollTop + list.clientHeight > list.scrollHeight - 120) more(); }, { passive: true });
  const addIt = (id, el) => {
    const y = window.scrollY;
    window.__qpAdd?.[kind]?.(id);
    window.scrollTo({ top: y });
    el?.classList.remove('qp-hit'); void el?.offsetWidth; el?.classList.add('qp-hit');
  };
  list.addEventListener('click', async (e) => {
    const star = e.target.closest('[data-fav]');
    if (star) {
      const r = await fetch(`/products/${star.dataset.fav}/favorite`, { method: 'POST' });
      const d = await r.json().catch(() => null);
      const p = cat.find((x) => String(x.id) === star.dataset.fav);
      if (d && p) { p.fav = d.fav; draw(); }
      return;
    }
    const it = e.target.closest('[data-qp]'); if (it) addIt(it.dataset.qp, it);
  });
  list.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const it = e.target.closest('[data-qp]'); if (it) { e.preventDefault(); addIt(it.dataset.qp, it); } } });
  if (rowsBox) new MutationObserver(() => { const inBill = added(); list.querySelectorAll('[data-qp]').forEach((el) => el.classList.toggle('qp-added', inBill.has(el.dataset.qp))); }).observe(rowsBox, { childList: true });
  // a product added / changed in another tab shows up here by itself (see the live catalogue watcher)
  document.addEventListener('catalog:fresh', (e) => {
    if (e.detail.id !== box.dataset.catalog) return;
    const sig = (l) => JSON.stringify(l.map(({ _n, _k, ...p }) => p));
    if (sig(e.detail.list) === sig(cat)) return;
    const top = list.scrollTop; cat = e.detail.list.map((p) => ({ ...p })); draw();
    while (list.scrollHeight < top + list.clientHeight && drawn < all.length) more();
    list.scrollTop = top;
  });
  favBtn.addEventListener('click', () => { favOnly = !favOnly; favBtn.setAttribute('aria-pressed', String(favOnly)); favBtn.classList.toggle('on', favOnly); draw(); });
  let t = null;
  const later = () => { clearTimeout(t); t = setTimeout(draw, 90); };
  skuIn.addEventListener('input', later); nameIn.addEventListener('input', later);
  // Enter: an exact SKU (barcode scanner) or the first product in the list is added
  [skuIn, nameIn].forEach((inp) => inp.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault(); clearTimeout(t); draw();
    const exact = inp === skuIn && cat.find((p) => !p.off && norm(p.sku) === norm(skuIn.value).trim());
    const first = exact || shown[0];
    if (first) { addIt(String(first.id), list.querySelector(`[data-qp="${first.id}"]`)); inp.value = ''; draw(); inp.focus({ preventScroll: true }); }
  }));
  draw();
});

// ---------- packing: 🚫 scan the parcels NOT packed, then send every other pending order to Packed ----------
(() => {
  const box = document.getElementById('keep-pack');
  if (!box) return;
  const input = document.getElementById('keep-scan'); const msg = document.getElementById('keep-msg');
  const sum = document.getElementById('keep-sum'); const list = document.getElementById('keep-list');
  const go = document.getElementById('keep-go'); const clearBtn = document.getElementById('keep-clear');
  const needBox = document.getElementById('keep-need');
  const KEY = 'keepPackIds';
  let keep = []; try { keep = JSON.parse(sessionStorage.getItem(KEY) || '[]'); } catch { keep = []; }
  let pending = [];
  const save = () => { try { sessionStorage.setItem(KEY, JSON.stringify(keep)); } catch { /* ignore */ } };
  const beep = (ok) => { try { const a = new AudioContext(); const o = a.createOscillator(); o.frequency.value = ok ? 880 : 220; o.connect(a.destination); o.start(); o.stop(a.currentTime + (ok ? 0.08 : 0.25)); } catch { /* no sound */ } };
  const draw = () => {
    const ids = new Set(pending.map((o) => o.id));
    keep = keep.filter((k) => ids.has(k.id)); save();
    const others = pending.length - keep.length;
    sum.innerHTML = `<span>Pending to pack: <b>${pending.length}</b></span><span>Not packed (scanned): <b>${keep.length}</b></span><span class="keep-will">Will go to Packed: <b>${others}</b></span>`;
    list.innerHTML = keep.map((k, i) => `<li><b></b> <span></span> <button type="button" class="link" data-unkeep="${i}" aria-label="Remove">✕</button></li>`).join('');
    [...list.children].forEach((li, i) => { li.querySelector('b').textContent = `🚫 ${keep[i].invoice_no}`; li.querySelector('span').textContent = keep[i].customer_name; });
    // products out of stock in the system for the orders that would go to Packed: fix stock first (or scan those parcels as not packed)
    const kept = new Set(keep.map((k) => k.id)); const need = new Map();
    pending.filter((o) => !kept.has(o.id) && o.short && o.short.length).forEach((o) => o.short.forEach((x) => {
      const n = need.get(x.name) || { have: x.have, orders: [] }; n.orders.push(o.invoice_no); need.set(x.name, n);
    }));
    needBox.hidden = !need.size;
    if (need.size) {
      needBox.innerHTML = `<b>⚠ Needed products — out of stock in the system (${need.size})</b><small class="muted">Add the stock (purchase or stock count), or scan those parcels as NOT packed. Send to Packed works when this list is empty.</small><ul></ul>`;
      const ul = needBox.querySelector('ul');
      [...need].sort((a, b) => b[1].orders.length - a[1].orders.length).forEach(([name, n]) => {
        const li = document.createElement('li'); const b = document.createElement('b'); b.textContent = name;
        const sm = document.createElement('small'); sm.textContent = ` · in stock ${n.have} · needed ${n.orders.length} · ${n.orders.join(', ')}`;
        li.append(b, sm); ul.append(li);
      });
    }
    go.disabled = others <= 0 || need.size > 0;
    go.textContent = need.size ? `📦 Fix ${need.size} needed product${need.size === 1 ? '' : 's'} first` : `📦 Send ${others} other order${others === 1 ? '' : 's'} to Packed`;
  };
  const refresh = async () => { try { const r = await fetch('/packing/pending'); pending = (await r.json()).orders || []; } catch { pending = []; } draw(); };
  window.__keepRefresh = refresh;
  input.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const code = input.value.trim(); input.value = '';
    if (!code) return;
    const r = await fetch('/packing/keep', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
    const d = await r.json().catch(() => ({ error: 'Server error' }));
    msg.hidden = false;
    if (!r.ok) { msg.className = 'scan-msg err'; msg.textContent = `✕ ${d.error}`; beep(false); return; }
    if (keep.some((k) => k.id === d.order.id)) { msg.className = 'scan-msg err'; msg.textContent = `${d.order.invoice_no} is already in the list`; beep(false); return; }
    keep.unshift(d.order); save();
    msg.className = 'scan-msg ok'; msg.textContent = `🚫 ${d.order.invoice_no} stays in Pending`; beep(true);
    if (!pending.some((o) => o.id === d.order.id)) await refresh(); else draw();
  });
  list.addEventListener('click', (e) => { const b = e.target.closest('[data-unkeep]'); if (b) { keep.splice(Number(b.dataset.unkeep), 1); save(); draw(); } });
  clearBtn.addEventListener('click', () => { if (keep.length && !confirm('Clear the not-packed list?')) return; keep = []; save(); draw(); input.focus(); });
  go.addEventListener('click', async () => {
    const others = pending.length - keep.length;
    if (!confirm(`Send ${others} pending order${others === 1 ? '' : 's'} to Packed? ${keep.length} scanned order${keep.length === 1 ? '' : 's'} stay in Pending.`)) return;
    go.disabled = true;
    const r = await fetch('/packing/pack-others', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ except: keep.map((k) => k.id) }) });
    const d = await r.json().catch(() => ({ error: 'Server error' }));
    msg.hidden = false;
    if (!r.ok) { msg.className = 'scan-msg err'; msg.textContent = `✕ ${d.error || 'Could not pack'}`; go.disabled = false; return; }
    msg.className = 'scan-msg ok'; msg.textContent = `✓ ${d.packed} order${d.packed === 1 ? '' : 's'} sent to Packed${d.skipped.length ? ` · ${d.skipped.length} skipped (${d.skipped.slice(0, 3).join('; ')})` : ''}`;
    keep = []; save(); await refresh(); input.focus();
  });
  if (!box.hidden) refresh();
})();

// ---------- products list: admin clicks price / cost / stock, types, and it saves by itself ----------
document.addEventListener('click', (e) => {
  const b = e.target.closest('button.ie');
  if (!b || b.dataset.editing) return;
  e.preventDefault();
  b.dataset.editing = '1';
  const field = b.dataset.ie; const old = b.dataset.v;
  let keep = b.innerHTML; // what the cell shows when editing ends (updated after each save)
  const inp = document.createElement('input');
  inp.type = 'number'; inp.min = '0'; inp.step = '1'; inp.inputMode = 'numeric'; inp.value = old; inp.className = 'ie-in'; inp.setAttribute('aria-label', `New ${field}`);
  b.replaceWith(inp); inp.focus(); inp.select();
  let done = false; let timer = null;
  const tkf = (n) => `৳${Number(n || 0).toLocaleString('en-IN')}`;
  const finish = (html, v) => {
    if (done) return; done = true; clearTimeout(timer);
    if (v !== undefined) b.dataset.v = v;
    b.innerHTML = html; delete b.dataset.editing; inp.replaceWith(b);
  };
  const save = async (close) => {
    const v = inp.value.trim();
    if (v === '' || v === String(b.dataset.v)) { if (close) finish(keep); return; }
    inp.classList.add('saving');
    try {
      const r = await fetch(`/products/${b.dataset.id}/inline`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ field, value: Number(v) }) });
      const d = await r.json().catch(() => ({ error: 'Server error' }));
      inp.classList.remove('saving');
      if (!r.ok) { inp.classList.add('bad'); inp.title = d.error; if (close) { alert(d.error); finish(keep); } return; }
      inp.classList.add('saved'); b.dataset.v = d[field];
      const tr = inp.closest('tr');
      const m = tr?.querySelector('.c-margin'); if (m) m.innerHTML = d.margin === null ? '<span class="muted">—</span>' : `<span class="margin ${d.margin < 0 ? 'neg' : ''}">${d.margin}%</span>`;
      keep = field === 'price' ? `<b>${tkf(d.price)}</b>` : field === 'cost' ? (d.cost ? tkf(d.cost) : '<span class="muted">—</span>') : `<span class="stock-pill ${d.stock <= 0 ? 'out' : 'ok'}">${d.stock}</span>`;
      b.classList.add('ie-ok'); setTimeout(() => b.classList.remove('ie-ok'), 1200);
      if (close) finish(keep, d[field]);
    } catch { inp.classList.remove('saving'); inp.classList.add('bad'); if (close) finish(keep); }
  };
  inp.addEventListener('input', () => { inp.classList.remove('saved', 'bad'); clearTimeout(timer); timer = setTimeout(() => save(false), 900); }); // auto-save while typing (pause)
  inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); save(true); } if (ev.key === 'Escape') finish(keep); });
  inp.addEventListener('blur', () => save(true));
});

// ---------- orders list: ⋮ → Order details opens in a pop-up (the full page is one click away) ----------
(() => {
  let ov = null;
  const close = () => { if (ov) { ov.remove(); ov = null; document.body.classList.remove('od-open'); } };
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && ov) close(); });
  document.addEventListener('click', async (e) => {
    const a = e.target.closest('a[data-od-pop]');
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1) return;
    e.preventDefault();
    const dd = a.closest('details'); if (dd) dd.open = false;
    close();
    ov = document.createElement('div'); ov.className = 'od-modal'; ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true');
    ov.innerHTML = '<div class="od-box"><div class="od-head"><b class="od-t">Order details</b><span class="od-acts"><a class="btn sm ghost od-full" target="_self">Open full page ↗</a><button type="button" class="od-x" aria-label="Close">✕</button></span></div><div class="od-body"><p class="muted od-load">Loading…</p></div></div>';
    ov.querySelector('.od-full').href = a.getAttribute('href');
    ov.addEventListener('click', (ev) => { if (ev.target === ov || ev.target.closest('.od-x')) close(); });
    document.body.append(ov); document.body.classList.add('od-open');
    const mine = ov;
    try {
      const r = await fetch(a.getAttribute('href'), { headers: { Accept: 'text/html' } });
      if (r.redirected && !new URL(r.url).pathname.startsWith('/orders/')) { location.href = a.href; return; } // signed out etc.
      const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
      const main = doc.querySelector('main');
      if (mine !== ov) return;
      if (!r.ok || !main) throw new Error('load');
      main.querySelectorAll('script').forEach((sc) => sc.remove());
      const body = ov.querySelector('.od-body'); body.innerHTML = '';
      const t = main.querySelector('h1'); if (t) ov.querySelector('.od-t').textContent = t.textContent.trim().slice(0, 80);
      while (main.firstChild) body.append(main.firstChild);
      body.querySelectorAll('a[href^="/"]:not([target])').forEach((x) => { if (/^\/orders\/\d+$/.test(x.getAttribute('href'))) x.setAttribute('data-od-pop', ''); });
      ov.querySelector('.od-x').focus();
    } catch { if (mine === ov) ov.querySelector('.od-body').innerHTML = '<p class="error">Could not load the order. <a class="od-retry">Open the full page</a></p>', ov.querySelector('.od-retry').href = a.getAttribute('href'); }
  });
})();

// Reports as a home-screen app: the "📱 Add to Home Screen" button on Reports shows the steps
// (iPhone/iPad Safari has no install button) or the browser's own install prompt. Hidden once opened as the app.
(() => {
  const btn = document.querySelector('[data-reports-app]');
  if (!btn) return;
  if (matchMedia('(display-mode: standalone)').matches || navigator.standalone === true) return;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  let deferred = null;
  addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; btn.hidden = false; });
  if (ios) btn.hidden = false;
  btn.addEventListener('click', async () => {
    if (deferred) { const d = deferred; deferred = null; d.prompt(); try { await d.userChoice; } catch (e) { /* ignore */ } return; }
    const pop = document.createElement('div');
    pop.style.cssText = 'position:fixed;inset:0;z-index:60;background:rgba(10,20,14,.45);display:flex;align-items:flex-end;justify-content:center;padding:14px';
    pop.innerHTML = `<div role="dialog" aria-modal="true" aria-label="Add Reports to Home Screen" style="background:#fff;color:#18241e;border-radius:20px;max-width:420px;width:100%;padding:20px;box-shadow:0 18px 50px rgba(0,0,0,.3)">
<div style="display:flex;gap:14px;align-items:center;margin-bottom:10px"><img src="/public/app/icon-192.png" alt="" style="width:56px;height:56px;border-radius:14px"><div><b style="font-size:1.1rem">Reports app</b><br><small style="color:#7c857f">${location.host}</small></div></div>
${ios ? '<a href="/reports/app.mobileconfig" style="display:block;text-align:center;padding:13px;border-radius:12px;background:#16241c;color:#fff;font:700 1rem inherit;text-decoration:none;margin-bottom:12px">⬇ Download for iPhone</a><ol style="margin:0 0 14px;padding-left:20px;font-size:.92rem"><li>Use <b>Safari</b>, tap <b>Download</b>, then <b>Allow</b></li><li>Open <b>Settings</b> → <b>Profile Downloaded</b> (top of Settings)</li><li>Tap <b>Install</b> (it says “Not Verified”, that is normal), enter your phone passcode, <b>Install</b></li><li>The <b>Reports</b> icon is now on your Home Screen</li></ol>'
    : '<ol style="margin:0 0 14px;padding-left:20px"><li>Open the browser menu <b>⋮</b></li><li>Tap <b>Install app</b> or <b>Add to Home screen</b></li></ol>'}
<button type="button" style="width:100%;padding:13px;border-radius:12px;border:0;background:#2f7d4f;color:#fff;font:700 1rem inherit;cursor:pointer">OK</button></div>`;
    pop.addEventListener('click', (e) => { if (e.target === pop || e.target.tagName === 'BUTTON') pop.remove(); });
    document.body.appendChild(pop);
  });
})();
