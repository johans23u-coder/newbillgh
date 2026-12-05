// 🧾 Agent price list → order message builder (mobile first). "Copy message" saves the order for the shop
// (totals per agent, advance to verify); the order in progress is kept on this device so the refresh doesn't lose it.
(() => {
  const data = (() => { try { return JSON.parse(document.getElementById('ob-data').textContent); } catch (_e) { return null; } })();
  if (!data) return;
  const $ = (id) => document.getElementById(id);
  const box = $('ob'); const q = $('ob-q'); const res = $('ob-res'); const cartEl = $('ob-cart'); const cust = $('ob-cust');
  const dcIn = $('ob-dc'); const msg = $('ob-msg'); const totalEl = $('ob-total'); const fabN = $('ob-fab-n');
  const byId = new Map(data.cat.map((p) => [p.id, p]));
  const tk = (n) => `৳${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;
  const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const norm = (t) => String(t || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9ঀ-৿]+/g, ' ').trim();
  const KEY = 'ob-cart-v1';
  const newKey = () => `ob${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  let st = { items: [], cust: '', zone: 'inside', dc: (data.del.inside == null ? 0 : data.del.inside), adv: 0, advNo: '', key: newKey() };
  try { st = { ...st, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch (_e) { /* fresh */ }
  // an order saved on this device that doesn't fit any more (old version, broken data) must never block Create order
  if (!Array.isArray(st.items)) st.items = [];
  st.items = st.items.filter((i) => i && byId.has(i.id) && Number(i.qty) > 0).map((i) => ({ ...i, qty: Math.round(Number(i.qty)) }));
  if (typeof st.cust !== 'string') st.cust = '';
  if (typeof st.advNo !== 'string') st.advNo = '';
  if (!Number.isFinite(Number(st.dc))) st.dc = data.del.inside == null ? 0 : data.del.inside;
  if (!st.key) st.key = newKey();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch (_e) { /* private mode */ } };
  window.obBusy = () => !box.hidden || st.items.length > 0; // the price list doesn't reload while an order is open

  const phoneOf = (t) => { const m = String(t).replace(/[\s-]/g, '').match(/(?:\+?88)?(01[3-9]\d{8})/); return m ? m[1] : ''; };
  const zoneName = { bn: { inside: 'ঢাকার ভিতরে', suburban: 'সাব-আরবান', outside: 'ঢাকার বাইরে', custom: '' }, en: { inside: 'inside Dhaka', suburban: 'sub-urban', outside: 'outside Dhaka', custom: '' } };
  const priceOf = (i) => (i.price !== undefined && i.price !== null && i.price !== '' ? Math.max(0, Math.round(Number(i.price) || 0)) : byId.get(i.id).p);
  const totals = () => { const sub = st.items.reduce((t, i) => t + priceOf(i) * i.qty, 0); const dc = Math.max(0, Math.round(Number(st.dc) || 0)); const total = sub + dc; const adv = Math.min(total, Math.max(0, Math.round(Number(st.adv) || 0))); return { sub, dc, total, adv, bill: total - adv }; };

  function message() {
    if (!st.items.length) return '';
    const { dc, total, adv, bill } = totals();
    const lines = st.items.map((i, n) => { const p = byId.get(i.id); return `${n + 1}) ${p.n} X ${i.qty} = ${tk(priceOf(i) * i.qty)}`; });
    const raw = String(st.cust || '');
    const ph = phoneOf(raw);
    const rest = (ph ? raw.replace(/(?:\+?\s*88[\s-]*)?0\s*1[3-9](?:[\s-]*\d){8}/, '') : raw).split('\n').map((l) => l.trim().replace(/^[,;:-]+|[,;:-]+$/g, '').trim()).filter(Boolean).join('\n');
    const addr = [ph ? `মোবাইল: ${ph}` : '', rest].filter(Boolean).join('\n');
    return [
      'আপনার অর্ডারটি একবার মিলিয়ে নিন:',
      'ডেলিভারি ঠিকানা:', ...(addr ? [addr] : []), '',
      ...lines, '',
      `ডেলিভারি চার্জ: ${tk(dc)}`,
      `Total amount: ${tk(total)}`,
      ...(adv ? [`💵Advance : ${tk(adv)}`, '', `✅Bill Amount: ${tk(bill)}`] : []), '',
      'কোনো ভুল থাকলে অনুগ্রহ করে জানাবেন।',
      'পার্সেল কুরিয়ারে হস্তান্তরের পর আর পরিবর্তনের সুযোগ নেই।',
    ].join('\n');
  }

  function renderCart() {
    cartEl.innerHTML = st.items.map((i) => { const p = byId.get(i.id); const pr = priceOf(i); const cut = p.p ? Math.round(((p.p - pr) / p.p) * 100) : 0; return `<li data-id="${p.id}"><div class="nm">${p.nh || esc(p.n)}${p.h ? ` <span class="ag-hl">${esc(p.h)}</span>` : ''}
      <label class="ob-pr">৳ <input type="number" inputmode="numeric" min="0" step="1" value="${pr}" data-price aria-label="Price of ${esc(p.n)}"> each</label><small class="${cut > 0 ? 'ob-cut' : ''}">${cut > 0 ? `${cut}% less than ${tk(p.p)}` : cut < 0 ? `more than ${tk(p.p)}` : (p.p < p.r ? `was ${tk(p.r)}` : '')}</small></div>
      <div class="ob-q"><button type="button" data-d="-1" aria-label="One less">−</button><input type="number" inputmode="numeric" min="0" value="${i.qty}" aria-label="Quantity of ${esc(p.n)}"><button type="button" data-d="1" aria-label="One more">+</button></div>
      <div class="lt">${tk(pr * i.qty)}</div></li>`; }).join('');
    $('ob-cart-empty').hidden = st.items.length > 0;
    const n = st.items.reduce((t, i) => t + i.qty, 0); fabN.hidden = !n; fabN.textContent = n;
    update();
  }
  function update() {
    const { sub, dc, total, adv, bill } = totals();
    totalEl.innerHTML = `<div class="row"><span>Products (${st.items.reduce((t, i) => t + i.qty, 0)} pcs)</span><b>${tk(sub)}</b></div><div class="row"><span>Delivery</span><b>${tk(dc)}</b></div>${adv ? `<div class="row"><span>Total amount</span><b>${tk(total)}</b></div><div class="row adv"><span>💵 Advance</span><b>− ${tk(adv)}</b></div>` : ''}<div class="row grand"><span>${adv ? '✅ Bill amount' : 'Total (COD)'}</span><span>${tk(adv ? bill : total)}</span></div>`;
    document.querySelectorAll('#ob-zones button').forEach((b) => b.classList.toggle('on', b.dataset.z === st.zone));
    if (document.activeElement !== dcIn) dcIn.value = st.dc;
    const ph = phoneOf(st.cust); $('ob-phone').textContent = st.cust.trim() ? (ph ? `📞 ${ph}` : '⚠ No phone number found (01XXXXXXXXX)') : '';
    riskFor(ph);
    msg.value = message() || 'Add products to see the message.';
    save();
  }
  // delivery risk check + history with us for the number typed in step 2, in 1–2 small lines (checked once per number)
  const riskBox = $('ob-risk'); const riskCache = new Map(); let riskNow = '';
  const md = (t) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t || ''); return m ? `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m[2] - 1]} ${Number(m[3])}` : ''; };
  const showRisk = (d) => {
    if (!riskBox) return;
    if (!d || !d.valid) { riskBox.className = 'ob-risk'; riskBox.textContent = d && d.error ? `Risk check: ${d.error}` : ''; return; }
    const c = d.courier; const sh = d.shop;
    const lab = c ? { low: '✓ Low risk', medium: '⚠ Medium risk', high: '⛔ High risk', new: 'New to courier' }[c.level] || '' : '';
    const l1 = c ? `<span class="lv">${lab}</span>${c.total ? ` · <b>${c.total}</b> parcels · <b class="ok">${c.delivered}</b> delivered · <b class="x">${c.cancelled}</b> cancelled${c.ratio != null ? ` · <b>${c.ratio}%</b>` : ''}${c.frauds ? ` · <b class="x">${c.frauds} fraud</b>` : ''}` : ''}` : `Courier: ${esc(d.error || 'no answer')}`;
    const last = sh && sh.orders && sh.orders[0];
    const l2 = sh ? `🛍 <b>${sh.count}</b> with us${sh.old ? ` (${sh.old} old)` : ''} · <b class="ok">${sh.delivered}</b> delivered · <b class="x">${sh.cancelled}</b> cancelled${last ? ` · last ${esc(last.invoice)} ${esc(md(last.date))}: <b>${esc(last.status)}</b>${last.rider ? ` · 🛵 ${esc(last.rider)}` : ''}` : ''}` : '';
    riskBox.className = `ob-risk ${c ? c.level : ''}`; riskBox.innerHTML = `<div>${l1}</div>${l2 ? `<div>${l2}</div>` : ''}`;
  };
  async function riskFor(ph) {
    if (!riskBox) return;
    if (!ph) { riskNow = ''; riskBox.textContent = ''; riskBox.className = 'ob-risk'; return; }
    if (ph === riskNow) return; riskNow = ph;
    if (riskCache.has(ph)) return showRisk(riskCache.get(ph));
    riskBox.className = 'ob-risk'; riskBox.textContent = 'Checking delivery risk…';
    try {
      const r = await fetch('/prices/risk', { method: 'POST', headers: { Accept: 'application/json' }, body: new URLSearchParams({ phone: ph }) });
      const d = await r.json(); if (r.ok) riskCache.set(ph, d);
      if (riskNow === ph) showRisk(r.ok ? d : { valid: false, error: d.error || 'try again' });
    } catch (_e) { if (riskNow === ph) showRisk({ valid: false, error: 'couldn’t check' }); }
  }
  function search() {
    const qs = norm(q.value); const words = qs.split(' ').filter(Boolean);
    if (!words.length) { res.innerHTML = ''; return; }
    const hits = data.cat.filter((p) => { const s = norm(`${p.n} ${p.s}`); return words.every((w) => s.includes(w)); }).slice(0, 20);
    // a product already in the order shows light green: ✓ Already selected; tapping it again adds one more
    const inOrder = new Map(st.items.map((i) => [i.id, i.qty]));
    res.innerHTML = hits.map((p) => { const n = inOrder.get(p.id); return `<li><button type="button" data-add="${p.id}" ${p.o && !n ? 'disabled' : ''} class="${n ? 'sel' : ''}" aria-pressed="${n ? 'true' : 'false'}">${p.i ? `<img src="${esc(p.i)}" alt="" loading="lazy">` : `<span class="ph">${esc(p.n.slice(0, 2).toUpperCase())}</span>`}<span>${p.nh || esc(p.n)}${p.s ? `<small>${esc(p.s)}</small>` : ''}${p.h ? `<span class="ag-hl">${esc(p.h)}</span>` : ''}</span>${n ? `<span class="in">✓ Already selected${n > 1 ? ` ×${n}` : ''}</span>` : p.o ? '<span class="out">Stock out</span>' : `<span class="pr">${tk(p.p)}</span>`}</button></li>`; }).join('') || '<li class="ob-hint">No product matches.</li>';
  }
  const add = (id) => { const it = st.items.find((i) => i.id === id); if (it) it.qty += 1; else st.items.push({ id, qty: 1 }); renderCart(); search(); };

  // events
  const open = () => {
    box.hidden = false; document.body.classList.add('ob-open');
    try { renderCart(); } catch (_e) { st = { items: [], cust: '', zone: 'inside', dc: data.del.inside == null ? 0 : data.del.inside, adv: 0, advNo: '', key: newKey() }; save(); renderCart(); } // broken saved order → start fresh
    setTimeout(() => { try { (st.items.length ? cust : q).focus({ preventScroll: true }); } catch (_e) { (st.items.length ? cust : q).focus(); } }, 50);
  };
  const close = () => { box.hidden = true; document.body.classList.remove('ob-open'); };
  $('ob-open').addEventListener('click', open); $('ob-close').addEventListener('click', close);
  box.addEventListener('click', (e) => { if (e.target === box) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !box.hidden) close(); });
  q.addEventListener('input', search);
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); const b = res.querySelector('button[data-add]:not([disabled])'); if (b) add(Number(b.dataset.add)); } });
  res.addEventListener('click', (e) => { const b = e.target.closest('button[data-add]'); if (!b || b.disabled) return; add(Number(b.dataset.add)); q.focus({ preventScroll: true }); }); // the list stays, the product shows as selected
  cartEl.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-d]'); if (!b) return;
    const it = st.items.find((i) => i.id === Number(b.closest('li').dataset.id)); if (!it) return;
    it.qty += Number(b.dataset.d); if (it.qty <= 0) st.items = st.items.filter((i) => i !== it); renderCart(); search();
  });
  cartEl.addEventListener('change', (e) => {
    if (e.target.matches('[data-price]')) { const it = st.items.find((i) => i.id === Number(e.target.closest('li').dataset.id)); if (it) { const p = byId.get(it.id); const v = Math.max(0, Math.round(Number(e.target.value) || 0)); it.price = v === p.p ? undefined : v; renderCart(); } return; }
    if (!e.target.matches('input')) return;
    const it = st.items.find((i) => i.id === Number(e.target.closest('li').dataset.id)); if (!it) return;
    it.qty = Math.max(0, Math.round(Number(e.target.value) || 0)); if (!it.qty) st.items = st.items.filter((i) => i !== it); renderCart(); search();
  });
  cust.value = st.cust || '';
  cust.addEventListener('input', () => { st.cust = cust.value; update(); });
  $('ob-zones').addEventListener('click', (e) => { const b = e.target.closest('button[data-z]'); if (!b) return; st.zone = b.dataset.z; st.dc = Number(b.dataset.v) || 0; update(); });
  dcIn.addEventListener('input', () => { st.dc = Math.max(0, Math.round(Number(dcIn.value) || 0)); const z = [...document.querySelectorAll('#ob-zones button')].find((b) => Number(b.dataset.v) === st.dc); st.zone = z ? z.dataset.z : 'custom'; update(); });
  const advIn = $('ob-adv'); const advNoIn = $('ob-advno');
  advIn.value = st.adv || ''; advNoIn.value = st.advNo || '';
  advIn.addEventListener('input', () => { st.adv = Math.max(0, Math.round(Number(advIn.value) || 0)); update(); });
  advNoIn.addEventListener('input', () => { st.advNo = advNoIn.value; save(); });
  const saved = $('ob-saved');
  const say = (text, cls) => { saved.textContent = text; saved.className = `ob-hint ${cls || ''}`; };
  async function saveOrder() {
    const { adv } = totals();
    if (adv && !String(st.advNo || '').trim()) { advNoIn.focus(); say('Enter the advance number (bKash / Nagad number or TrxID).', 'bad'); return false; }
    try {
      const r = await fetch('/prices/orders', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ key: st.key, items: st.items, cust: st.cust, zone: st.zone, dc: st.dc, advance: adv, advance_no: st.advNo }) });
      if (r.status === 401) { say('Signed out — sign in again to save.', 'bad'); return true; }
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { say(d.error || 'Couldn’t save the order.', 'bad'); return !d.error; }
      say(`✓ Saved for the shop as order #${d.id}${d.verified ? ' · advance already verified' : ''}`, 'ok');
    } catch (_e) { say('Offline — the message is copied, but the order isn’t saved yet. Copy again when online.', 'bad'); }
    return true;
  }
  $('ob-copy').addEventListener('click', async () => {
    const text = message(); if (!text) { q.focus(); return; }
    const btn = $('ob-copy');
    if (!(await saveOrder())) return;
    try { await navigator.clipboard.writeText(text); } catch (_e) { msg.removeAttribute('readonly'); msg.select(); document.execCommand('copy'); msg.setAttribute('readonly', ''); }
    btn.classList.add('done'); btn.textContent = '✓ Copied — paste it in Meta Business Suite';
    setTimeout(() => { btn.classList.remove('done'); btn.textContent = '📋 Copy message'; }, 2500);
  });
  $('ob-clear').addEventListener('click', () => { if (st.items.length && !confirm('Clear this order?')) return; st = { ...st, items: [], cust: '', zone: 'inside', dc: (data.del.inside == null ? 0 : data.del.inside), adv: 0, advNo: '', key: newKey() }; cust.value = ''; advIn.value = ''; advNoIn.value = ''; say('Copying saves the order for the shop. Paste the message in Meta Business Suite and send it to the customer to check.'); q.value = ''; search(); renderCart(); q.focus(); });
  try { renderCart(); } catch (_e) { st.items = []; save(); }
})();
