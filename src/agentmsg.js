// Read the order message an agent copies from the price list (🧾 Create order → Copy) back into order details.
// The text must be in that exact format (public/agent-order.js → message()); anything else is refused, nothing is guessed.

const HEAD = 'আপনার অর্ডারটি একবার মিলিয়ে নিন:';
const ADDR = 'ডেলিভারি ঠিকানা:';
const MOBILE = /^মোবাইল:\s*(01[3-9]\d{8})$/;
const ITEM = /^(\d+)\)\s+(.+?)\s+X\s+(\d+)\s+=\s+৳\s*([\d,]+)$/;
const DC = /^ডেলিভারি চার্জ:\s*৳\s*([\d,]+)$/;
const TOTAL = /^Total amount:\s*৳\s*([\d,]+)$/;
const ADV = /^💵\s*Advance\s*:\s*৳\s*([\d,]+)$/;
const BILL = /^✅\s*Bill Amount:\s*৳\s*([\d,]+)$/;
const FOOT = ['কোনো ভুল থাকলে অনুগ্রহ করে জানাবেন।', 'পার্সেল কুরিয়ারে হস্তান্তরের পর আর পরিবর্তনের সুযোগ নেই।'];

const money = (t) => Number(String(t).replace(/,/g, ''));
const bnDigits = (t) => String(t).replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
const norm = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
const fail = (error) => ({ ok: false, error });

/**
 * @param {string} text   pasted message
 * @param {Array} products  [{ id, name, deleted_at }]
 * @param {{deliveryInside:number, deliverySuburban:number, deliveryOutside:number}} st
 */
export function parseAgentMessage(text, products, st = {}) {
  const lines = bnDigits(String(text || '').replace(/\r/g, '')).split('\n').map((l) => l.replace(/[​-‍﻿]/g, '').trim());
  const at = (pred, from = 0) => { for (let i = from; i < lines.length; i++) if (pred(lines[i])) return i; return -1; };
  const head = at((l) => l === HEAD);
  if (head < 0 || at((l) => l !== '') !== head) return fail('This isn’t an agent order message (it must start with “আপনার অর্ডারটি একবার মিলিয়ে নিন:”).');
  if (lines[at((l) => l !== '', head + 1)] !== ADDR) return fail('Agent message format: “ডেলিভারি ঠিকানা:” is missing after the first line.');
  const addrAt = at((l) => l === ADDR);
  const first = at((l) => ITEM.test(l), addrAt + 1);
  if (first < 0) return fail('Agent message format: no product lines like “1) Product X 2 = ৳1,000”.');

  // delivery address block: "মোবাইল: 01…" + whatever the agent typed (name, address)
  let phone = '';
  const rest = [];
  for (const l of lines.slice(addrAt + 1, first)) {
    if (!l) continue;
    const m = l.match(MOBILE);
    if (m && !phone) phone = m[1]; else rest.push(l);
  }
  if (!phone) return fail('Agent message format: “মোবাইল: 01XXXXXXXXX” is missing in the delivery address.');

  // products: 1), 2), 3)… one after another
  const byName = new Map();
  for (const p of products) if (!p.deleted_at) { const k = norm(p.name); if (!byName.has(k)) byName.set(k, p); }
  const items = [];
  let i = first;
  for (; i < lines.length && ITEM.test(lines[i]); i++) {
    const [, n, name, qty, amt] = lines[i].match(ITEM);
    if (Number(n) !== items.length + 1) return fail(`Agent message format: product line ${items.length + 1} is missing or out of order.`);
    const p = byName.get(norm(name));
    if (!p) return fail(`Product “${name}” in the message isn’t in the product list. Nothing was filled.`);
    const q = Number(qty); const line = money(amt);
    if (!(q > 0)) return fail(`Quantity of “${name}” must be more than 0.`);
    items.push({ product_id: p.id, name: p.name, qty: q, price: Math.round(line / q), line });
  }
  const after = lines.slice(i).filter(Boolean);
  const take = (re) => { const l = after.shift(); const m = l && l.match(re); return m ? money(m[1]) : null; };
  const dc = take(DC);
  if (dc === null) return fail('Agent message format: “ডেলিভারি চার্জ: ৳…” must follow the products.');
  const total = take(TOTAL);
  if (total === null) return fail('Agent message format: “Total amount: ৳…” must follow the delivery charge.');
  let paid = 0; let bill = total;
  if (after[0] && ADV.test(after[0])) {
    paid = take(ADV);
    bill = take(BILL);
    if (bill === null) return fail('Agent message format: “✅Bill Amount: ৳…” must follow the advance.');
  }
  if (after.some((l) => !FOOT.includes(l))) return fail(`Agent message format: unexpected line “${after.find((l) => !FOOT.includes(l))}”.`);

  const sub = items.reduce((t, x) => t + x.line, 0);
  if (sub + dc !== total) return fail(`The numbers don’t add up: products ৳${sub} + delivery ৳${dc} isn’t the total ৳${total}.`);
  if (total - paid !== bill) return fail(`The numbers don’t add up: total ৳${total} − advance ৳${paid} isn’t the bill ৳${bill}.`);
  if (items.some((x) => x.price * x.qty !== x.line)) return fail('A product amount can’t be split into a whole price per piece — please check the message.');

  // a short first line without digits is the customer's name; the rest is the address
  let name = '';
  if (rest.length > 1 && !/\d/.test(rest[0]) && rest[0].length <= 40 && rest[0].split(/\s+/).length <= 5) name = rest.shift();
  const zone = dc === st.deliveryInside ? 'inside' : dc === st.deliverySuburban ? 'suburban' : dc === st.deliveryOutside ? 'outside' : '';
  return { ok: true, phone, name, address: rest.join(', '), items: items.map(({ line, ...x }) => x), delivery_charge: dc, zone, paid, total, bill,
    pcs: items.reduce((t, x) => t + x.qty, 0) };
}
