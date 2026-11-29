// New-order form: dynamic item rows + live totals.
(() => {
  const form = document.getElementById('order-form');
  if (!form) return;
  const tbody = form.querySelector('#items tbody');
  const tpl = document.getElementById('item-row');
  const fmt = (n) => '৳' + Math.round(n).toLocaleString('en-IN');
  const num = (name) => Number(form.querySelector(`[name="${name}"]`).value) || 0;

  function recalc() {
    let subtotal = 0;
    tbody.querySelectorAll('tr').forEach((tr) => {
      const opt = tr.querySelector('select').selectedOptions[0];
      const qtyInput = tr.querySelector('[name="qty"]');
      const price = Number(opt?.dataset.price || 0);
      const stock = Number(opt?.dataset.stock ?? Infinity);
      const qty = Number(qtyInput.value) || 0;
      qtyInput.max = Number.isFinite(stock) ? stock : '';
      tr.querySelector('.line').textContent = fmt(price * qty);
      subtotal += price * qty;
    });
    const total = Math.max(0, subtotal + num('delivery_charge') - num('discount'));
    const cod = Math.max(0, total - num('paid'));
    form.querySelector('#subtotal').textContent = fmt(subtotal);
    form.querySelector('#total').textContent = fmt(total);
    form.querySelector('#cod').textContent = fmt(cod);
  }

  function addRow() {
    tbody.appendChild(tpl.content.cloneNode(true));
    recalc();
  }

  form.querySelector('#add-item').addEventListener('click', addRow);
  tbody.addEventListener('click', (e) => {
    if (e.target.classList.contains('remove')) {
      if (tbody.children.length > 1) e.target.closest('tr').remove();
      recalc();
    }
  });
  form.addEventListener('input', recalc);
  form.addEventListener('change', recalc);
  addRow();
})();
