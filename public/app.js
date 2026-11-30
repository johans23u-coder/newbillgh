// Garnish Hunt Billing — small progressive enhancements. Everything works without JS too.
const fmt = (n) => '৳' + Math.round(n).toLocaleString('en-IN');
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ---------- order form ----------
(() => {
  const form = document.getElementById('order-form');
  if (!form) return;
  const tbody = $('#items tbody', form);
  const tpl = document.getElementById('item-row');
  const num = (name) => Number(form.elements[name]?.value) || 0;
  const dc = form.elements.delivery_charge;
  const zone = form.elements.delivery_zone;

  function recalc() {
    let subtotal = 0;
    $$('tr', tbody).forEach((tr) => {
      const opt = $('select', tr).selectedOptions[0];
      const qtyInput = tr.querySelector('[name="qty"]');
      const price = Number(opt?.dataset.price || 0);
      const qty = Number(qtyInput.value) || 0;
      const stock = opt?.dataset.stock;
      const sameQty = $$('tr', tbody).filter((r) => $('select', r).value && $('select', r).value === $('select', tr).value)
        .reduce((t, r) => t + (Number(r.querySelector('[name="qty"]').value) || 0), 0);
      tr.classList.toggle('over', stock !== undefined && sameQty > Number(stock));
      $('.line', tr).textContent = fmt(price * qty);
      subtotal += price * qty;
    });
    const warn = document.getElementById('stock-warn');
    if (warn) warn.hidden = !$$('tr.over', tbody).length;
    const total = Math.max(0, subtotal + num('delivery_charge') - num('discount'));
    $('#subtotal').textContent = fmt(subtotal);
    $('#total').textContent = fmt(total);
    $('#cod').textContent = fmt(Math.max(0, total - num('paid')));
  }

  function addRow(item) {
    tbody.appendChild(tpl.content.cloneNode(true));
    const tr = tbody.lastElementChild;
    if (item) {
      $('select', tr).value = String(item.product_id || '');
      tr.querySelector('[name="qty"]').value = item.qty || 1;
    }
    recalc();
    return tr;
  }

  let items = [];
  try { items = JSON.parse(form.dataset.items || '[]'); } catch { /* ignore */ }
  if (items.length) items.forEach(addRow); else addRow();

  $('#add-item').addEventListener('click', () => $('select', addRow()).focus());
  tbody.addEventListener('click', (e) => {
    if (e.target.classList.contains('remove')) {
      if (tbody.children.length > 1) e.target.closest('tr').remove();
      recalc();
    }
  });
  zone?.addEventListener('change', () => {
    dc.value = zone.value === 'outside' ? form.dataset.outside : form.dataset.inside;
    recalc();
  });
  form.addEventListener('input', recalc);
  form.addEventListener('change', recalc);

  // Customer lookup by phone
  const phone = form.querySelector('[data-lookup]');
  const info = $('#customer-info');
  const blockedBox = $('#allow-blocked');
  let last = '';
  async function lookup() {
    const p = phone.value.replace(/\D/g, '');
    if (p.length < 11 || p === last) return;
    last = p;
    try {
      const r = await fetch(`/customers/lookup?phone=${encodeURIComponent(phone.value)}`, { headers: { Accept: 'application/json' } });
      const d = await r.json();
      info.hidden = false;
      if (!d.valid) { info.className = 'customer-info bad'; info.textContent = 'This doesn’t look like a valid BD mobile number.'; blockedBox.hidden = true; return; }
      if (!d.found) { info.className = 'customer-info'; info.textContent = 'New customer.'; blockedBox.hidden = true; return; }
      const s = d.stats;
      info.className = `customer-info risk-${d.blocked ? 'high' : s.risk}`;
      info.textContent = `${d.blocked ? '⛔ BLOCKED · ' : ''}Returning customer — ${s.orders} orders, ${s.delivered} delivered, ${s.returned} returned (${s.returnRate}% returns)${d.note ? ` · Note: ${d.note}` : ''}`;
      blockedBox.hidden = !d.blocked;
      if (!form.elements.customer_name.value) form.elements.customer_name.value = d.name || '';
      if (!form.elements.customer_address.value) form.elements.customer_address.value = d.address || '';
    } catch { /* offline: ignore */ }
  }
  phone?.addEventListener('blur', lookup);
  phone?.addEventListener('input', () => { if (phone.value.replace(/\D/g, '').length >= 11) lookup(); });
  if (phone?.value) lookup();
})();

// ---------- bulk selection bar ----------
(() => {
  const bar = document.querySelector('[data-bulk]');
  if (!bar) return;
  const count = $('[data-selected-count]', bar);
  const update = () => {
    const n = $$('input[name="order_id"]:checked').length;
    count.textContent = `${n} selected`;
    bar.classList.toggle('active', n > 0);
  };
  document.addEventListener('change', (e) => { if (e.target.name === 'order_id' || e.target.dataset.checkAll) update(); });
  bar.addEventListener('submit', (e) => {
    const action = bar.elements.action.value;
    if (action === 'cancel' && !confirm('Cancel the selected orders? Their stock goes back.')) e.preventDefault();
    if (action === 'send' && !confirm('Send the selected orders to Steadfast now?')) e.preventDefault();
    if (action.startsWith('print')) bar.target = '_blank'; else bar.removeAttribute('target');
  });
  update();
})();

// ---------- global helpers: copy, select-all, confirm, print, mobile nav ----------
document.addEventListener('click', (e) => {
  const copy = e.target.closest('[data-copy]');
  if (copy) {
    const input = document.getElementById(copy.dataset.copy);
    input.select();
    (navigator.clipboard ? navigator.clipboard.writeText(input.value) : Promise.resolve(document.execCommand('copy')))
      .then(() => { const t = copy.textContent; copy.textContent = 'Copied ✓'; setTimeout(() => (copy.textContent = t), 1500); });
  }
  const all = e.target.closest('[data-check-all]');
  if (all) {
    $$(`input[name="${all.dataset.checkAll}"]`).forEach((c) => (c.checked = all.checked));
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
