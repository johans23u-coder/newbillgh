// Product sizes in names (10ml, 10 ML, 30g, 1.5 L, 60 pcs …): shown a little bigger and bold, and when the same
// product comes in two or more sizes, each size gets its own colour (smallest red, next blue, …) so they're not mixed up.
const UNIT = { ml: 'ml', g: 'g', gm: 'g', gms: 'g', gram: 'g', grams: 'g', gr: 'g', kg: 'kg', l: 'l', ltr: 'l', litre: 'l', liter: 'l', oz: 'oz', mg: 'mg', pcs: 'pcs', pc: 'pcs', pieces: 'pcs', piece: 'pcs', tab: 'tab', tabs: 'tab', tablets: 'tab', caps: 'cap', capsules: 'cap', sheets: 'sheet', sheet: 'sheet', pads: 'pad', pad: 'pad' };
const SIZE_RE = /(\d+(?:[.,]\d+)?)\s?(ml|mg|gms|gm|grams|gram|gr|g|kg|ltr|litre|liter|l|oz|pcs|pieces|piece|pc|tablets|tabs|tab|capsules|caps|sheets|sheet|pads|pad)(?![a-z])/gi;
const ML = { l: 1000, kg: 1000, g: 1, ml: 1, mg: 0.001, oz: 28.35 };
export const COLORS = ['red', 'blue', 'purple', 'orange', 'teal'];

/** Sizes found in a name: [{ text, key, value, index }] */
export function sizesIn(name) {
  const out = []; const s = String(name || ''); let m;
  SIZE_RE.lastIndex = 0;
  while ((m = SIZE_RE.exec(s))) {
    const unit = UNIT[m[2].toLowerCase()]; const num = Number(m[1].replace(',', '.'));
    out.push({ text: m[0], key: `${num}${unit}`, value: num * (ML[unit] || 1), index: m.index });
  }
  return out;
}
/** Name without its sizes, for grouping the same product (case, spaces and dashes ignored). */
const baseOf = (name) => String(name || '').replace(SIZE_RE, ' ').toLowerCase().replace(/[^a-z0-9ঀ-৿]+/g, ' ').trim();

/** For a list of products: product id → colour name (only when the same product has 2+ sizes). */
export function sizeColors(products) {
  const groups = new Map();
  for (const p of products) {
    const sz = sizesIn(p.name); if (!sz.length) continue;
    const base = baseOf(p.name); if (!base) continue;
    if (!groups.has(base)) groups.set(base, new Map());
    const g = groups.get(base); const key = sz.map((x) => x.key).join('+');
    const e = g.get(key) || { value: sz[0].value, ids: [] }; e.ids.push(p.id); g.set(key, e);
  }
  const color = new Map();
  for (const sizes of groups.values()) {
    if (sizes.size < 2) continue;
    [...sizes.values()].sort((a, b) => a.value - b.value).forEach((x, i) => { for (const id of x.ids) color.set(id, COLORS[i % COLORS.length]); });
  }
  return color;
}

/** Escaped name with each size wrapped: <b class="sz sz-red">10ml</b>. esc = HTML escaper. */
export function markSizes(name, esc, colorName = null) {
  const s = String(name || ''); const sz = sizesIn(s);
  if (!sz.length) return esc(s);
  let out = ''; let at = 0;
  for (const x of sz) { out += esc(s.slice(at, x.index)) + `<b class="sz${colorName ? ` sz-${colorName}` : ''}">${esc(x.text)}</b>`; at = x.index + x.text.length; }
  return out + esc(s.slice(at));
}
