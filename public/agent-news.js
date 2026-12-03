// 📣 Stock news for agents: each Stock out / Back in stock change shows full screen, one at a time,
// until the agent presses "Understood". Red = stock out, green = back in stock.
(() => {
  const box = document.getElementById('nw');
  let list; try { list = JSON.parse(document.getElementById('nw-data').textContent); } catch { return; }
  if (!box || !list || !list.length) return;
  const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const tk = (n) => `৳${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;
  const when = (t) => { const d = new Date(`${String(t).replace(' ', 'T')}Z`); return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }); };
  let i = 0;
  window.nwBusy = () => i < list.length; // the price list doesn't reload in the middle of the news
  document.body.classList.add('nw-open');
  const show = () => {
    const n = list[i]; const out = n.k === 'out';
    box.className = `nw ${out ? 'out' : 'in'}`;
    box.innerHTML = `<div class="nw-card">
      ${list.length > 1 ? `<span class="nw-step">Stock news ${i + 1} of ${list.length}</span>` : '<span class="nw-step">Stock news</span>'}
      <div class="nw-icon" aria-hidden="true">${out ? '⛔' : '✅'}</div>
      <p class="nw-big">${out ? 'Stock out' : 'Back in stock'}</p>
      <p class="nw-sub">${out ? 'স্টক শেষ — এই পণ্যের অর্ডার নেবেন না' : 'আবার স্টকে আছে — এখন অর্ডার নিতে পারবেন'}</p>
      <div class="nw-prod">${n.i ? `<img src="${esc(n.i)}" alt="">` : `<span class="ph">${esc(n.n.slice(0, 2).toUpperCase())}</span>`}<div><b>${esc(n.n)}</b>${n.s ? `<small>SKU ${esc(n.s)}</small>` : ''}<div class="pr">${tk(n.p)}</div></div></div>
      <span class="nw-when">${esc(when(n.t))}</span>
      <button type="button" class="nw-ok" id="nw-ok">✓ Understood · বুঝেছি</button></div>`;
    const ok = document.getElementById('nw-ok'); ok.focus();
    ok.addEventListener('click', async () => {
      ok.disabled = true;
      try { await fetch(`/prices/news/${n.id}/seen`, { method: 'POST', headers: { Accept: 'application/json' } }); } catch { /* shown again next time if it didn't save */ }
      i += 1;
      if (i < list.length) show(); else { box.remove(); document.body.classList.remove('nw-open'); }
    });
  };
  show();
})();
