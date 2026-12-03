// 🛡 Inventory auditor — browser part (shared by Garnish Hunt and Avenik; served at /auditor/client.js)
(() => {
  const ask = (warnings) => new Promise((resolve) => {
    const box = document.createElement('div');
    box.className = 'aud-modal';
    box.innerHTML = `<div class="aud-dialog" role="alertdialog" aria-modal="true" aria-labelledby="aud-t"><h2 id="aud-t">Please check before saving</h2><ul></ul><p class="muted">Are you sure these numbers are right?</p><div class="aud-dbtns"><button type="button" class="btn" data-a="back">Go back and check</button><button type="button" class="btn ghost" data-a="save">Save anyway</button></div></div>`;
    const ul = box.querySelector('ul');
    for (const w of warnings) { const li = document.createElement('li'); li.textContent = w; ul.append(li); }
    const done = (v) => { box.remove(); document.removeEventListener('keydown', key, true); resolve(v); };
    const key = (e) => { if (e.key === 'Escape') { e.preventDefault(); done(false); } };
    box.addEventListener('click', (e) => { const b = e.target.closest('[data-a]'); if (b) done(b.dataset.a === 'save'); else if (e.target === box) done(false); });
    document.addEventListener('keydown', key, true);
    document.body.append(box);
    box.querySelector('[data-a="back"]').focus();
  });
  const guard = (form, payload) => {
    form.addEventListener('submit', async (e) => {
      if (e.defaultPrevented || form.dataset.auditOk) return;
      e.preventDefault();
      const submitter = e.submitter;
      let warnings = [];
      try {
        const r = await fetch('/inventory/auditor/precheck', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload(form)) });
        if (r.ok) warnings = (await r.json()).warnings || [];
      } catch { /* offline check failed: just save */ }
      if (warnings.length && !(await ask(warnings))) return;
      if (warnings.length) { let ack = form.querySelector('input[name="audit_ack"]'); if (!ack) { ack = document.createElement('input'); ack.type = 'hidden'; ack.name = 'audit_ack'; form.append(ack); } ack.value = '1'; }
      form.dataset.auditOk = '1';
      form.requestSubmit(submitter && submitter.form === form ? submitter : undefined);
    });
  };
  const val = (form, name) => form.querySelector(`[name="${name}"]`)?.value || '';
  const pf = document.getElementById('purchase-form');
  if (pf) guard(pf, (f) => ({ kind: 'purchase', supplier_id: val(f, 'supplier_id'), items: [...f.querySelectorAll('[name="product_id"]')].map((p) => { const tr = p.closest('tr') || f; return { product_id: p.value, qty: tr.querySelector('[name="qty"]')?.value, cost: tr.querySelector('[name="cost"]')?.value }; }) }));
  for (const f of document.querySelectorAll('form[action="/products"].drawer-form, form[action="/inventory/add"]')) {
    if (f.querySelector('[name="cost"]')) guard(f, (x) => ({ kind: 'product', id: val(x, 'id'), name: val(x, 'name'), cost: val(x, 'cost'), price: val(x, 'price'), sku: val(x, 'sku') }));
  }
})();
