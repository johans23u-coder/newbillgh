// 🧾 Agent price list → order message builder (mobile first). Nothing is sent to the server or saved;
// the cart is kept on this device so the price list's refresh doesn't lose it.
(() => {
  const data = (() => { try { return JSON.parse(document.getElementById('ob-data').textContent); } catch { return null; } })();
  if (!data) return;
  const $ = (id) => document.getElementById(id);
  const box = $('ob'); const q = $('ob-q'); const res = $('ob-res'); const cartEl = $('ob-cart'); const cust = $('ob-cust');
  const dcIn = $('ob-dc'); const msg = $('ob-msg'); const totalEl = $('ob-total'); const fabN = $('ob-fab-n');
  const byId = new Map(data.cat.map((p) => [p.id, p]));
  const tk = (n) => `৳${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;
  const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const norm = (t) => String(t || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9ঀ-৿]+/g, ' ').trim();
  const KEY = 'ob-cart-v1';
  let st = { items: [], cust: '', zone: 'inside', dc: data.del.inside ?? 0, lang: 'bn' };
  try { st = { ...st, ...JSON.parse(localStorage.getItem(KEY) || '{}') }; } catch { /* fresh */ }
  st.items = (st.items || []).filter((i) => byId.has(i.id) && i.qty > 0);
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch { /* private mode */ } };
  window.obBusy = () => !box.hidden || st.items.length > 0; // the price list doesn't reload while an order is open

  const phoneOf = (t) => { const m = String(t).replace(/[\s-]/g, '').match(/(?:\+?88)?(01[3-9]\d{8})/); return m ? m[1] : ''; };
  const zoneName = { bn: { inside: 'ঢাকার ভিতরে', suburban: 'সাব-আরবান', outside: 'ঢাকার বাইরে', custom: '' }, en: { inside: 'inside Dhaka', suburban: 'sub-urban', outside: 'outside Dhaka', custom: '' } };
  const totals = () => { const sub = st.items.reduce((t, i) => t + byId.get(i.id).p * i.qty, 0); const dc = Math.max(0, Math.round(Number(st.dc) || 0)); return { sub, dc, total: sub + dc }; };

  function message() {
    if (!st.items.length) return '';
    const { sub, dc, total } = totals(); const z = zoneName[st.lang][st.zone] || '';
    const lines = st.items.map((i, n) => { const p = byId.get(i.id); return `${n + 1}) ${p.n} × ${i.qty} = ${tk(p.p * i.qty)}`; });
    const raw = String(st.cust || '');
    const ph = phoneOf(raw);
    const rest = (ph ? raw.replace(/(?:\+?\s*88[\s-]*)?0\s*1[3-9](?:[\s-]*\d){8}/, '') : raw).split('\n').map((l) => l.trim().replace(/^[,;:-]+|[,;:-]+$/g, '').trim()).filter(Boolean).join('\n');
    const who = [ph ? `${st.lang === 'en' ? 'Phone' : 'মোবাইল'}: ${ph}` : '', rest].filter(Boolean).join('\n');
    if (st.lang === 'en') {
      return [`Hello 🌿`, `Please check your order:`, '', ...lines, '', `Products: ${tk(sub)}`, `Delivery charge${z ? ` (${z})` : ''}: ${tk(dc)}`, `Total: ${tk(total)} (cash on delivery)`, ...(who ? ['', 'Delivery to:', who] : []), '', `If everything is correct, please reply "Confirm". Thank you!`, data.shop ? `— ${data.shop}` : ''].filter((x, k, a) => !(x === '' && a[k - 1] === '')).join('\n').trim();
    }
    return [`আসসালামু আলাইকুম 🌿`, `আপনার অর্ডারটি একবার মিলিয়ে নিন:`, '', ...lines, '', `পণ্যের দাম: ${tk(sub)}`, `ডেলিভারি চার্জ${z ? ` (${z})` : ''}: ${tk(dc)}`, `মোট: ${tk(total)} (ক্যাশ অন ডেলিভারি)`, ...(who ? ['', 'ডেলিভারি ঠিকানা:', who] : []), '', `সব ঠিক থাকলে "কনফার্ম" লিখে রিপ্লাই দিন। ধন্যবাদ!`, data.shop ? `— ${data.shop}` : ''].join('\n').trim();
  }

  function renderCart() {
    cartEl.innerHTML = st.items.map((i) => { const p = byId.get(i.id); return `<li data-id="${p.id}"><div class="nm">${esc(p.n)}<small>${tk(p.p)} each${p.p < p.r ? ` · was ${tk(p.r)}` : ''}</small></div>
      <div class="ob-q"><button type="button" data-d="-1" aria-label="One less">−</button><input type="number" inputmode="numeric" min="0" value="${i.qty}" aria-label="Quantity of ${esc(p.n)}"><button type="button" data-d="1" aria-label="One more">+</button></div>
      <div class="lt">${tk(p.p * i.qty)}</div></li>`; }).join('');
    $('ob-cart-empty').hidden = st.items.length > 0;
    const n = st.items.reduce((t, i) => t + i.qty, 0); fabN.hidden = !n; fabN.textContent = n;
    update();
  }
  function update() {
    const { sub, dc, total } = totals();
    totalEl.innerHTML = `<div class="row"><span>Products (${st.items.reduce((t, i) => t + i.qty, 0)} pcs)</span><b>${tk(sub)}</b></div><div class="row"><span>Delivery</span><b>${tk(dc)}</b></div><div class="row grand"><span>Total (COD)</span><span>${tk(total)}</span></div>`;
    document.querySelectorAll('#ob-zones button').forEach((b) => b.classList.toggle('on', b.dataset.z === st.zone));
    if (document.activeElement !== dcIn) dcIn.value = st.dc;
    const ph = phoneOf(st.cust); $('ob-phone').textContent = st.cust.trim() ? (ph ? `📞 ${ph}` : '⚠ No phone number found (01XXXXXXXXX)') : '';
    msg.value = message() || 'Add products to see the message.';
    document.querySelectorAll('.ob-lang button').forEach((b) => b.classList.toggle('on', b.dataset.lang === st.lang));
    save();
  }
  function search() {
    const qs = norm(q.value); const words = qs.split(' ').filter(Boolean);
    if (!words.length) { res.innerHTML = ''; return; }
    const hits = data.cat.filter((p) => { const s = norm(`${p.n} ${p.s}`); return words.every((w) => s.includes(w)); }).slice(0, 20);
    res.innerHTML = hits.map((p) => `<li><button type="button" data-add="${p.id}" ${p.o ? 'disabled' : ''}>${p.i ? `<img src="${esc(p.i)}" alt="" loading="lazy">` : `<span class="ph">${esc(p.n.slice(0, 2).toUpperCase())}</span>`}<span>${esc(p.n)}${p.s ? `<small>${esc(p.s)}</small>` : ''}</span>${p.o ? '<span class="out">Stock out</span>' : `<span class="pr">${tk(p.p)}</span>`}</button></li>`).join('') || '<li class="ob-hint">No product matches.</li>';
  }
  const add = (id) => { const it = st.items.find((i) => i.id === id); if (it) it.qty += 1; else st.items.push({ id, qty: 1 }); renderCart(); };

  // events
  const open = () => { box.hidden = false; document.body.classList.add('ob-open'); renderCart(); setTimeout(() => (st.items.length ? cust : q).focus({ preventScroll: true }), 50); };
  const close = () => { box.hidden = true; document.body.classList.remove('ob-open'); };
  $('ob-open').addEventListener('click', open); $('ob-close').addEventListener('click', close);
  box.addEventListener('click', (e) => { if (e.target === box) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !box.hidden) close(); });
  q.addEventListener('input', search);
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); const b = res.querySelector('button[data-add]:not([disabled])'); if (b) { add(Number(b.dataset.add)); q.value = ''; search(); } } });
  res.addEventListener('click', (e) => { const b = e.target.closest('button[data-add]'); if (!b || b.disabled) return; add(Number(b.dataset.add)); q.value = ''; search(); q.focus({ preventScroll: true }); });
  cartEl.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-d]'); if (!b) return;
    const it = st.items.find((i) => i.id === Number(b.closest('li').dataset.id)); if (!it) return;
    it.qty += Number(b.dataset.d); if (it.qty <= 0) st.items = st.items.filter((i) => i !== it); renderCart();
  });
  cartEl.addEventListener('change', (e) => {
    if (!e.target.matches('input')) return;
    const it = st.items.find((i) => i.id === Number(e.target.closest('li').dataset.id)); if (!it) return;
    it.qty = Math.max(0, Math.round(Number(e.target.value) || 0)); if (!it.qty) st.items = st.items.filter((i) => i !== it); renderCart();
  });
  cust.value = st.cust || '';
  cust.addEventListener('input', () => { st.cust = cust.value; update(); });
  $('ob-zones').addEventListener('click', (e) => { const b = e.target.closest('button[data-z]'); if (!b) return; st.zone = b.dataset.z; st.dc = Number(b.dataset.v) || 0; update(); });
  dcIn.addEventListener('input', () => { st.dc = Math.max(0, Math.round(Number(dcIn.value) || 0)); const z = [...document.querySelectorAll('#ob-zones button')].find((b) => Number(b.dataset.v) === st.dc); st.zone = z ? z.dataset.z : 'custom'; update(); });
  document.querySelectorAll('.ob-lang button').forEach((b) => b.addEventListener('click', () => { st.lang = b.dataset.lang; update(); }));
  $('ob-copy').addEventListener('click', async () => {
    const text = message(); if (!text) { q.focus(); return; }
    const btn = $('ob-copy');
    try { await navigator.clipboard.writeText(text); } catch { msg.removeAttribute('readonly'); msg.select(); document.execCommand('copy'); msg.setAttribute('readonly', ''); }
    btn.classList.add('done'); btn.textContent = '✓ Copied — paste it in Meta Business Suite';
    setTimeout(() => { btn.classList.remove('done'); btn.textContent = '📋 Copy message'; }, 2500);
  });
  $('ob-clear').addEventListener('click', () => { if (st.items.length && !confirm('Clear this order?')) return; st = { ...st, items: [], cust: '', zone: 'inside', dc: data.del.inside ?? 0 }; cust.value = ''; q.value = ''; search(); renderCart(); q.focus(); });
  renderCart();
})();
