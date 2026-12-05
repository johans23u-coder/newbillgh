// Read an order message (the one agents copy from 🧾 Create order, or anything close to it) into order details.
// Every line is classified so New order can show what was understood (green), what is a guess (yellow → staff ticks
// "Fixed"), and what wasn't understood (red underline). What staff do with lines that weren't understood is learned
// (learnFromOrder) and used next time: product aliases, name / address labels, lines to ignore.

const HEAD = 'আপনার অর্ডারটি একবার মিলিয়ে নিন';
const BOILER = [/^আপনার অর্ডারটি/, /^ডেলিভারি ঠিকানা\s*[:：]?$/, /^কোনো ভুল থাকলে/, /^পার্সেল কুরিয়ারে হস্তান্তরের/, /^(আস[-\s]?সালামু|assalamu|asalamu|salam|সালাম|hi|hello|dear|ধন্যবাদ|thanks?|thank you|ok|okay)\b.{0,25}$/i, /^[-=_*•.~]{3,}$/];
const ITEM = /^(?:\d+\s*[).\-:]\s*)?(.+?)\s*(?:[xX×✕*]|qty|পিস|pcs)\s*[:=]?\s*(\d+)\s*(?:pcs|পিস|টি|ta)?\s*(?:[=:]\s*(?:৳|tk|টাকা)?\s*([\d,]+)\s*(?:৳|tk|টাকা|\/-)?)?\s*$/i;
const MONEY = (re) => new RegExp(`(?:${re})[^\\d]{0,12}?([\\d,]+)`, 'i');
const ADV = MONEY('advance|অগ্রিম|অ্যাডভান্স|এডভান্স|paid');
const BILL = MONEY('bill\\s*amount|bill|বিল|cod\\s*amount|কন্ডিশন');
const DC = MONEY('ডেলিভারি\\s*চার্জ|delivery\\s*charge|delivery\\s*fee|শিপিং\\s*চার্জ|shipping\\s*(?:charge|fee)|courier\\s*charge');
const TOTAL = MONEY('total\\s*amount|grand\\s*total|total|মোট|সর্বমোট');
const PHONE = /(?:\+?88)?(01[3-9]\d{8})/;
const NAME_LABEL = /^(?:customer\s*name|name|নাম|কাস্টমারের\s*নাম|গ্রাহকের\s*নাম|প্রাপকের\s*নাম)\s*[:：\-–=]\s*(.+)$/i;
const ADDR_LABEL = /^(?:delivery\s*address|address|addr|ডেলিভারি\s*ঠিকানা|ঠিকানা|পূর্ণ\s*ঠিকানা|full\s*address)\s*[:：\-–=]\s*(.+)$/i;
const PHONE_LABEL = /(?:mobile|phone|number|contact|মোবাইল|ফোন|নাম্বার|নম্বর)\s*(?:no\.?|নং)?\s*[:：\-–=]?/gi;
const ADDR_WORDS = /\b(road|rd|house|flat|holding|block|sector|lane|village|vill|post|thana|district|zila|upazila|union|bazar|bazaar|market|sadar|city|dhaka|chattogram|chittagong|sylhet|rajshahi|khulna|barishal|rangpur|mymensingh|cumilla|gazipur|narayanganj|mirpur|uttara|dhanmondi|mohammadpur|area|near|opposite|beside|para|tola|nagar|pur|ganj|more|mor)\b|রোড|বাসা|বাড়ি|বাড়ী|হোল্ডিং|ব্লক|সেক্টর|গ্রাম|পোস্ট|থানা|জেলা|উপজেলা|ইউনিয়ন|বাজার|সদর|মোড়|পাড়া|নগর|পুর|গঞ্জ|এলাকা|কাছে|পাশে|সামনে|ঢাকা|চট্টগ্রাম|সিলেট|রাজশাহী|খুলনা|বরিশাল|রংপুর|ময়মনসিংহ|কুমিল্লা|গাজীপুর/i;

const money = (t) => Number(String(t).replace(/,/g, ''));
const bnDigits = (t) => String(t).replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
export const normLine = (t) => bnDigits(String(t || '')).toLowerCase().replace(/[​-‍﻿]/g, '').replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
const words = (t) => normLine(t).split(' ').filter((w) => w.length > 1);
const fail = (error, lines = []) => ({ ok: false, error, lines });

/** How alike two product names are (0..1): shared words, both ways. */
function likeness(a, b) {
  const A = new Set(words(a)); const B = new Set(words(b));
  if (!A.size || !B.size) return 0;
  let n = 0; for (const w of A) if (B.has(w)) n++;
  return (2 * n) / (A.size + B.size);
}

/** Learned data → quick lookups. rows: [{ kind, key, value }] */
export function learnedIndex(rows = []) {
  const L = { ignore: new Set(), alias: new Map(), name: new Set(), address: new Set() };
  for (const r of rows) {
    if (r.kind === 'ignore') L.ignore.add(r.key);
    else if (r.kind === 'alias') L.alias.set(r.key, Number(r.value));
    else if (r.kind === 'name_label') L.name.add(r.key);
    else if (r.kind === 'addr_label') L.address.add(r.key);
  }
  return L;
}
const labelled = (line, labels) => { // "<learned label>: value"
  const m = line.match(/^(.{1,30}?)\s*[:：\-–=]\s*(.+)$/);
  return m && labels.has(normLine(m[1])) ? m[2].trim() : null;
};

/**
 * @param {string} text  pasted message
 * @param {Array} products [{ id, name, price, deleted_at }]
 * @param {{deliveryInside:number, deliverySuburban:number, deliveryOutside:number}} st
 * @param {ReturnType<typeof learnedIndex>} L  learned from staff
 */
export function parseAgentMessage(text, products, st = {}, L = learnedIndex()) {
  const raw = String(text || '').replace(/\r/g, '').split('\n');
  const lines = raw.map((t) => ({ text: t.replace(/[​-‍﻿]/g, '').trim(), kind: 'skip', field: '', warn: '' }));
  const live = products.filter((p) => !p.deleted_at);
  const byName = new Map(); for (const p of live) { const k = normLine(p.name); if (!byName.has(k)) byName.set(k, p); }
  const byId = new Map(live.map((p) => [p.id, p]));
  const findProduct = (name) => {
    const k = normLine(name);
    if (byName.has(k)) return { p: byName.get(k), sure: true };
    if (L.alias.has(k) && byId.has(L.alias.get(k))) return { p: byId.get(L.alias.get(k)), sure: true, learned: true };
    let best = null; let score = 0;
    for (const p of live) { const s = likeness(name, p.name); if (s > score) { score = s; best = p; } }
    return score >= 0.5 ? { p: best, sure: false, score } : null;
  };

  let phone = ''; let name = ''; let nameSure = false; const address = [];
  const items = []; let dc = null; let total = null; let paid = null; let bill = null;
  let headAt = -1; let firstItem = -1;

  lines.forEach((l, i) => {
    const t = bnDigits(l.text);
    if (!t) return;
    if (t.startsWith(HEAD)) headAt = i;
    if (BOILER.some((re) => re.test(t))) return;
    if (L.ignore.has(normLine(t))) { l.kind = 'ignored'; l.field = 'ignored (learned)'; return; }
    // money lines
    for (const [re, k] of [[ADV, 'adv'], [BILL, 'bill'], [DC, 'dc'], [TOTAL, 'total']]) {
      const m = t.match(re);
      if (m && !PHONE.test(t.replace(/[\s-]/g, ''))) {
        const v = money(m[1]);
        if (k === 'adv') paid = v; else if (k === 'bill') bill = v; else if (k === 'dc') dc = v; else total = v;
        l.kind = k; l.field = { adv: 'advance', bill: 'bill', dc: 'delivery charge', total: 'total' }[k]; return;
      }
    }
    // products
    const im = t.match(ITEM);
    if (im && !PHONE.test(t.replace(/[\s-]/g, ''))) {
      const f = findProduct(im[1]);
      if (f) {
        const qty = Number(im[2]); const amt = im[3] ? money(im[3]) : null;
        const price = amt !== null && qty > 0 ? Math.round(amt / qty) : (f.p.price || 0);
        items.push({ product_id: f.p.id, name: f.p.name, qty, price, line: amt !== null ? amt : price * qty, at: i });
        if (firstItem < 0) firstItem = i;
        l.kind = 'item'; l.field = `product: ${f.p.name} × ${qty}`;
        if (!f.sure) l.warn = `Product guessed: “${im[1].trim()}” → ${f.p.name} — check it`;
        else if (amt !== null && price * qty !== amt) l.warn = `৳${amt} doesn’t split into a whole price for ${qty} pcs — check the price`;
        if (!(qty > 0)) l.warn = 'Quantity must be more than 0';
        l.text_name = im[1].trim();
        return;
      }
      l.kind = 'unknown'; l.field = 'product not found'; l.item_name = im[1].trim(); l.qty = Number(im[2]); return;
    }
    // a product name alone (no quantity) → 1 pc
    const alone = byName.get(normLine(t)) || (L.alias.has(normLine(t)) ? byId.get(L.alias.get(normLine(t))) : null);
    if (alone) {
      items.push({ product_id: alone.id, name: alone.name, qty: 1, price: alone.price || 0, line: alone.price || 0, at: i });
      if (firstItem < 0) firstItem = i;
      l.kind = 'item'; l.field = `product: ${alone.name} × 1`; l.warn = 'No quantity in the message — 1 pc taken, check it'; return;
    }
    // phone
    const flat = t.replace(/[\s\-–.()]/g, '');
    const pm = flat.match(PHONE);
    if (pm) {
      if (!phone) { phone = pm[1]; l.kind = 'phone'; l.field = 'mobile'; } else if (pm[1] !== phone) { l.kind = 'phone'; l.field = 'second number'; l.warn = `Another number ${pm[1]} — the first one (${phone}) is used; check which is right`; } else { l.kind = 'phone'; l.field = 'mobile (again)'; }
      const rest = t.replace(/(?:\+?\s*8\s*8[\s-]*)?0\s*1\s*[3-9](?:[\s\-–.]*\d){8}/, ' ').replace(PHONE_LABEL, ' ').replace(/^[\s,;:/|\-–]+|[\s,;:/|\-–]+$/g, '').trim();
      if (rest) l.rest = rest;
      return;
    }
    // labelled name / address (built-in or learned)
    const nm = t.match(NAME_LABEL); const ln = nm ? nm[1].trim() : labelled(t, L.name);
    if (ln) { if (!name) { name = ln; nameSure = true; } l.kind = 'name'; l.field = nm ? 'name' : 'name (learned label)'; return; }
    const am = t.match(ADDR_LABEL); const la = am ? am[1].trim() : labelled(t, L.address);
    if (la) { address.push(la); l.kind = 'address'; l.field = am ? 'address' : 'address (learned label)'; return; }
    l.kind = 'text';
  });

  // where the delivery-address block is: after the heading (or the top) up to the first product / money line
  const end = firstItem >= 0 ? firstItem : lines.findIndex((l) => ['dc', 'total', 'adv', 'bill'].includes(l.kind));
  const blockEnd = end < 0 ? lines.length : end;
  const phoneAt = lines.findIndex((l) => l.kind === 'phone');
  // text left on the phone line ("01712… Rahima") is a name or address too
  if (phoneAt >= 0 && lines[phoneAt].rest) {
    const r = lines[phoneAt].rest;
    if (!name && !/\d/.test(r) && !ADDR_WORDS.test(r) && r.split(/\s+/).length <= 4) { name = r; lines[phoneAt].field += ' + name'; lines[phoneAt].warn ||= `Name taken from the number line: “${r}” — check it`; } else { address.unshift(r); lines[phoneAt].field += ' + address'; }
  }
  const texts = lines.map((l, i) => ({ l, i })).filter(({ l }) => l.kind === 'text');
  for (const { l, i } of texts) {
    const t = l.text;
    const short = !/\d/.test(t) && t.length <= 32 && t.split(/\s+/).length <= 4 && !ADDR_WORDS.test(t);
    const inBlock = i < blockEnd && (headAt < 0 || i > headAt);
    if (!name && short && inBlock) {
      name = t; l.kind = 'name'; l.field = 'name';
      const next = lines.slice(phoneAt + 1).find((x) => x.text) === l; // agent format: the line right after the number
      if (!(next && headAt >= 0)) l.warn = `Name guessed: “${t}” — check it`;
      continue;
    }
    const addrLike = /\d/.test(t) || ADDR_WORDS.test(t);
    if ((inBlock && (addrLike || headAt >= 0)) || addrLike) { address.push(t); l.kind = 'address'; l.field = 'address'; if (!inBlock) l.warn = 'Looks like address (found outside the address part) — check it'; continue; }
    l.kind = 'unknown'; l.field = 'not understood';
  }
  if (!phone && !items.length) return fail('Couldn’t find a mobile number or any product in the message — nothing filled.', lines);

  // numbers
  const sub = items.reduce((t, x) => t + x.line, 0);
  const warns = [];
  const lineOf = (k) => lines.find((l) => l.kind === k);
  if (dc === null && total !== null && items.length) { dc = total - sub; warns.push(`Delivery charge not in the message — ৳${dc} worked out from the total`); }
  if (dc === null) { dc = st.deliveryInside || 0; warns.push(`Delivery charge not in the message — ৳${dc} (inside Dhaka) used, check the zone`); }
  if (total === null) total = sub + dc;
  else if (sub + dc !== total && lineOf('total')) lineOf('total').warn ||= `Numbers don’t add up: products ৳${sub} + delivery ৳${dc} = ৳${sub + dc}, not ৳${total}`;
  if (paid === null) paid = bill !== null ? Math.max(0, total - bill) : 0;
  if (bill === null) bill = total - paid;
  else if (total - paid !== bill && lineOf('bill')) lineOf('bill').warn ||= `Numbers don’t add up: total ৳${total} − advance ৳${paid} = ৳${total - paid}, not ৳${bill}`;
  if (!phone) warns.push('No mobile number found — type it');
  if (!name) warns.push('No customer name found — type it');
  if (!address.length) warns.push('No address found — type it');
  if (!items.length) warns.push('No products found — add them');

  const zone = dc === st.deliveryInside ? 'inside' : dc === st.deliverySuburban ? 'suburban' : dc === st.deliveryOutside ? 'outside' : '';
  return {
    ok: true, phone, name, name_sure: nameSure, address: address.join(', '),
    items: items.map(({ line, at, ...x }) => x), delivery_charge: dc, zone, paid, total, bill, pcs: items.reduce((t, x) => t + x.qty, 0),
    warnings: warns,
    lines: lines.map(({ text: tx, kind, field, warn }) => ({ text: tx, kind, field, warn })),
    exact: headAt >= 0 && !lines.some((l) => l.warn || l.kind === 'unknown'),
  };
}

/**
 * Learn from what staff did with the lines that weren't understood (or were guessed), once the order is saved.
 * Returns learned rows [{ kind, key, value }] to store (count goes up each time it's seen again).
 */
export function learnFromOrder(text, order, products, st, L = learnedIndex()) {
  const d = parseAgentMessage(text, products, st, L);
  if (!d.lines) return [];
  const out = [];
  const finalIds = new Set((order.items || []).map((x) => Number(x.product_id)));
  const named = new Set(d.ok ? d.items.map((x) => x.product_id) : []);
  const leftover = [...finalIds].filter((id) => !named.has(id));
  const byId = new Map(products.map((p) => [p.id, p]));
  const nameN = normLine(order.customer_name); const addrN = normLine(order.customer_address); const phone = String(order.customer_phone || '');
  const raw = String(text || '').replace(/\r/g, '').split('\n').map((t) => t.trim());
  d.lines.forEach((l, i) => {
    const t = raw[i] || l.text; const n = normLine(t);
    if (!n || l.kind !== 'unknown') {
      // a guessed product the staff kept → remember the spelling
      if (l.kind === 'item' && /Product guessed/.test(l.warn || '')) {
        const m = bnDigits(t).match(ITEM); const k = m ? normLine(m[1]) : '';
        const guessed = d.items.find((x) => x.name && l.field.includes(x.name));
        if (k && guessed && finalIds.has(guessed.product_id)) out.push({ kind: 'alias', key: k, value: String(guessed.product_id) });
        else if (k && leftover.length === 1) out.push({ kind: 'alias', key: k, value: String(leftover.pop()) });
      }
      return;
    }
    const m = bnDigits(t).match(ITEM); const itemName = m ? normLine(m[1]) : n;
    // a product line we couldn't match → the product staff added that the message didn't name
    const close = leftover.map((id) => ({ id, s: likeness(itemName, byId.get(id)?.name || '') })).sort((a, b) => b.s - a.s);
    if (close[0] && ((m && leftover.length === 1) || close[0].s >= 0.3)) {
      out.push({ kind: 'alias', key: itemName, value: String(close[0].id) });
      leftover.splice(leftover.indexOf(close[0].id), 1); // each added product explains one line
      return;
    }
    // "<label>: <customer name>" / "<label>: <address>"
    const lm = t.match(/^(.{1,30}?)\s*[:：\-–=]\s*(.+)$/);
    if (lm && nameN && normLine(lm[2]) === nameN) { out.push({ kind: 'name_label', key: normLine(lm[1]), value: '' }); return; }
    if (lm && addrN && addrN.includes(normLine(lm[2]))) { out.push({ kind: 'addr_label', key: normLine(lm[1]), value: '' }); return; }
    if ((nameN && n === nameN) || (addrN && addrN.includes(n)) || (phone && bnDigits(t).replace(/\D/g, '').includes(phone))) return; // used as typed: nothing new to learn
    out.push({ kind: 'ignore', key: n, value: '' }); // staff left it out → ignore it next time
  });
  return out;
}
