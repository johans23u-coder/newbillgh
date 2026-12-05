// 📣 Stock news for agents: each Stock out / Back in stock change shows full screen as soon as the agent opens the
// price list (and news that arrives later shows when they come back to it or tap it), one product at a time,
// until they press "Understood". Red = stock out, green = back in stock.
(() => {
  const box = document.getElementById('nw');
  let list; try { list = JSON.parse(document.getElementById('nw-data').textContent) || []; } catch (_e) { return; }
  if (!box) return;
  const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const tk = (n) => `৳${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;
  const when = (t) => { const d = new Date(`${String(t).replace(' ', 'T')}Z`); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); };
  let i = 0; let showing = false; let lastCheck = Date.now();
  window.nwBusy = () => showing || i < list.length; // the price list doesn't reload while news is waiting
  const close = () => { showing = false; box.hidden = true; box.innerHTML = ''; document.body.classList.remove('nw-open'); };
  const show = () => {
    const n = list[i]; const out = n.k === 'out';
    showing = true; box.hidden = false; document.body.classList.add('nw-open');
    box.className = `nw ${out ? 'out' : 'in'}`;
    box.innerHTML = `<div class="nw-card">
      <div class="nw-top"><div class="nw-badge" aria-hidden="true">${out ? '⛔' : '✅'}</div>
        <div class="nw-tt"><p class="nw-big">${out ? 'Stock out' : 'Back in stock'}</p><p class="nw-sub">${out ? 'স্টক শেষ — এই পণ্যের অর্ডার নেবেন না' : 'আবার স্টকে আছে — এখন অর্ডার নিতে পারবেন'}</p></div></div>
      <div class="nw-prod"><div class="nw-img">${n.i ? `<img src="${esc(n.i)}" alt="${esc(n.n)}">` : `<span class="ph">${esc(n.n.slice(0, 2).toUpperCase())}</span>`}<span class="tag">${out ? 'STOCK OUT' : 'IN STOCK'}</span>${list.length > 1 ? `<span class="nw-step">${i + 1} of ${list.length}</span>` : ''}</div>
        <div class="nw-info"><b>${esc(n.n)}</b>${n.s ? `<small>SKU ${esc(n.s)}</small>` : ''}<span class="pr">${tk(n.p)}</span></div></div>
      <span class="nw-when">${esc(when(n.t))}</span>
      <button type="button" class="nw-ok" id="nw-ok">✓ Understood · বুঝেছি</button></div>`;
    const ok = document.getElementById('nw-ok'); ok.focus();
    ok.addEventListener('click', async (e) => {
      e.stopPropagation(); ok.disabled = true;
      try { await fetch(`/prices/news/${n.id}/seen`, { method: 'POST', headers: { Accept: 'application/json' } }); } catch (_e) { /* shown again next time if it didn't save */ }
      i += 1;
      if (i < list.length) show(); else close();
    });
  };
  // ask the server for news that came after the page loaded (at most every 15 s)
  const refresh = async () => {
    if (Date.now() - lastCheck < 15e3) return;
    lastCheck = Date.now();
    try {
      const r = await fetch('/prices/news', { headers: { Accept: 'application/json' } });
      if (!r.ok) return;
      const d = await r.json();
      const known = new Set(list.map((x) => x.id));
      for (const n of d.news || []) if (!known.has(n.id)) list.push(n);
    } catch (_e) { /* offline */ }
  };
  // the news opens when the agent taps the page; that first tap only opens the news
  document.addEventListener('pointerdown', async (e) => {
    if (showing || e.target.closest('#nw')) return;
    if (i >= list.length) { await refresh(); if (i >= list.length) return; }
    e.preventDefault(); e.stopPropagation();
    const swallow = (ev) => { ev.preventDefault(); ev.stopPropagation(); };
    document.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => document.removeEventListener('click', swallow, true), 600);
    show();
  }, true);
  // coming back to the price list (app switched back, phone unlocked) also checks for news
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden || showing) return;
    lastCheck = 0; await refresh(); if (i < list.length) show();
  });
  if (list.length) show(); // opening the page shows the news straight away
})();
