// 🛡 Inventory auditor agent: watches every inventory entry (purchases, product cost/price edits, stock adjustments)
// and raises an alert when a number looks mistyped — wrong cost, wrong stock, an extra or missing zero, or numbers
// exchanged between products. It never changes anything by itself: an admin reviews each alert and decides.
// Rules + statistics only (median / last / supplier price of verified history). Corrections are logged, purchase
// records are never overwritten.
//
// SHARED MODULE: this folder (src/auditor/) is the same in Garnish Hunt and Avenik. Change both together — see README.md.
import { readFileSync } from 'node:fs';
import { tx } from '../db.js';
import { runChecks, FEATURES } from './checks.js';

const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const off = (a, b) => (a > 0 && b > 0 ? Math.abs(Math.log(a / b)) : Infinity); // 0 = same, ln 3 ≈ 3× apart
const FAR = Math.log(3); const ODD = Math.log(1.6); const NEAR = 0.35; const SAME = 0.06;
const po = (id) => `PO-${String(id).padStart(4, '0')}`;
const money = (n) => `৳${Math.round(Number(n) || 0).toLocaleString('en-IN')}`;
const times = (r) => (r >= 1.95 ? `${Math.round(r)} times` : `${Math.round((r - 1) * 100)}%`);
const clamp = (n) => Math.max(0, Math.min(100, Math.round(n)));

export const CATEGORIES = {
  exchange: 'Possible Number Exchange',
  wrong_cost: 'Wrong Cost Price',
  wrong_stock: 'Wrong Stock Quantity',
  extra_zero: 'Extra Zero Mistake',
  price_change: 'Unusual Price Change',
  stock_adjust: 'Suspicious Stock Adjustment',
  wrong_sku: 'SKU / Barcode Problem',
  wrong_picture: 'Picture Problem',
  agent_note: 'Price in Agent Note',
  record_check: 'Record Check',
  high_discount: 'Higher Discount Bill',
};
export { FEATURES };
export const riskLevel = (r) => (r >= 80 ? 'critical' : r >= 50 ? 'high' : r >= 20 ? 'warning' : 'info'); // 80–100 critical · 50–79 high · 20–49 warning · 0–19 info
const STATUS = { pending: 'Pending review', fixed: 'Fix approved', corrected: 'Corrected manually', restored: 'Previous value restored', rejected: 'Rejected (kept as entered)', false_positive: 'False alarm', gone: 'No longer found' };
const CONFIRMED = ['fixed', 'corrected', 'restored'];

/** a ≈ b × 10ⁿ (extra zero) or a ≈ b ÷ 10ⁿ (missing zero / decimal point)? */
function zeroSlip(a, b) {
  if (!(a > 0 && b > 0)) return null;
  const l = Math.log(a / b);
  for (const k of [10, 100, 1000]) {
    if (Math.abs(l - Math.log(k)) < 0.12) return { k, up: true, exact: Math.abs(l - Math.log(k)) < 0.02 };
    if (Math.abs(l + Math.log(k)) < 0.12) return { k, up: false, exact: Math.abs(l + Math.log(k)) < 0.02 };
  }
  return null;
}
const sortedDigits = (n) => String(Math.round(n)).split('').sort().join('');
const digitsSwapped = (a, b) => a !== b && a >= 10 && String(Math.round(a)).length === String(Math.round(b)).length && sortedDigits(a) === sortedDigits(b);

export function install(ctx) {
  const { on, db, repo, page, redirect, json, formBody, can, V, log, UserError } = ctx;
  const esc = V.esc;
  const q = (sql) => db.prepare(sql);
  const tz = ctx.tz || '+6 hours';
  db.exec(`
CREATE TABLE IF NOT EXISTS inv_audit_log (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL DEFAULT (datetime('now')), user_id INTEGER, user_name TEXT,
  product_id INTEGER, field TEXT NOT NULL, old_value INTEGER, new_value INTEGER,
  entry_type TEXT NOT NULL, ref_type TEXT, ref_id INTEGER, txn TEXT, note TEXT
);
CREATE INDEX IF NOT EXISTS idx_ial_at ON inv_audit_log(at);
CREATE INDEX IF NOT EXISTS idx_ial_user ON inv_audit_log(user_name, at);
CREATE INDEX IF NOT EXISTS idx_ial_product ON inv_audit_log(product_id, id);
CREATE TABLE IF NOT EXISTS inv_alerts (
  id INTEGER PRIMARY KEY, created_at TEXT NOT NULL DEFAULT (datetime('now')), dedupe TEXT NOT NULL UNIQUE,
  category TEXT NOT NULL, risk INTEGER NOT NULL, field TEXT, product_id INTEGER, related TEXT NOT NULL DEFAULT '[]',
  old_cost INTEGER, new_cost INTEGER, old_qty INTEGER, new_qty INTEGER,
  user_id INTEGER, user_name TEXT, entry_type TEXT, ref_type TEXT, ref_id INTEGER, txn TEXT,
  reason TEXT NOT NULL, evidence TEXT NOT NULL DEFAULT '[]', suggestion TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending', resolved_by TEXT, resolved_at TEXT, note TEXT, notified INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ia_status ON inv_alerts(status, created_at);
CREATE INDEX IF NOT EXISTS idx_ia_product ON inv_alerts(product_id);
-- purchase lines the auditor has an opinion on: suspect = left out of "normal price" history until reviewed
CREATE TABLE IF NOT EXISTS inv_line_state (line_id INTEGER PRIMARY KEY, state TEXT NOT NULL, cost INTEGER, qty INTEGER);
`);
  for (const c of ['old_text', 'new_text']) if (!q('PRAGMA table_info(inv_audit_log)').all().some((x) => x.name === c)) db.exec(`ALTER TABLE inv_audit_log ADD COLUMN ${c} TEXT`); // SKU, photo, note values (kept exactly, leading zeros too)
  if (!q('PRAGMA table_info(inv_alerts)').all().some((c) => c.name === 'new_text')) db.exec('ALTER TABLE inv_alerts ADD COLUMN new_text TEXT'); // SKU / photo alerts
  for (const [c, ddl] of [['feature', 'TEXT'], ['money', 'INTEGER'], ['records', "TEXT NOT NULL DEFAULT '[]'"], ['last_seen', 'TEXT'], ['staff_seen_at', 'TEXT'], ['staff_note', 'TEXT']]) {
    if (!q('PRAGMA table_info(inv_alerts)').all().some((x) => x.name === c)) {
      db.exec(`ALTER TABLE inv_alerts ADD COLUMN ${c} ${ddl}`);
      if (c === 'feature') db.exec(`UPDATE inv_alerts SET feature = CASE WHEN category = 'agent_note' THEN 'agent' WHEN category IN ('wrong_sku','wrong_picture') THEN 'products'
        WHEN entry_type = 'purchase' THEN 'purchases' WHEN field IN ('stock','qty') OR category = 'stock_adjust' THEN 'stock' ELSE 'products' END`);
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS inv_scans (id INTEGER PRIMARY KEY, at TEXT NOT NULL DEFAULT (datetime('now')), kind TEXT, scanned TEXT NOT NULL DEFAULT '{}', summary TEXT NOT NULL DEFAULT '{}', keys TEXT NOT NULL DEFAULT '[]')`);
  // Each business can have the auditor switched on or off (Avenik: by the super admin). Garnish Hunt: always on.
  const enabled = () => (typeof ctx.feature === 'function' ? Boolean(ctx.feature('auditor')) : true);
  const isAdmin = (u) => can(u, 'admin');
  // browser files live in this folder too, so both apps get the same ones
  const here = new URL('.', import.meta.url);
  const asset = (name) => { try { return readFileSync(new URL(name, here), 'utf8'); } catch { return ''; } };
  const CLIENT = asset('client.js'); const CSS = asset('style.css');
  on('GET', '/auditor/client.js', (req, res) => ctx.send(res, 200, CLIENT, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }), { auth: false });
  on('GET', '/auditor/style.css', (req, res) => ctx.send(res, 200, CSS, { 'Content-Type': 'text/css; charset=utf-8', 'Cache-Control': 'public, max-age=3600' }), { auth: false });
  const settings = () => { const s = repo.getSettings(); return { smsCritical: s.auditor_sms_critical !== '0', daily: s.auditor_daily !== '0', dailyAt: /^\d\d:\d\d$/.test(s.auditor_daily_at || '') ? s.auditor_daily_at : '21:00' }; };

  // ---------------- audit log ----------------
  const TEXT_FIELDS = ['sku', 'image', 'agent_note'];
  const logEntry = (e) => {
    const t = TEXT_FIELDS.includes(e.field);
    return q('INSERT INTO inv_audit_log (user_id, user_name, product_id, field, old_value, new_value, old_text, new_text, entry_type, ref_type, ref_id, txn, note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(e.user?.id ?? null, e.user?.name ?? (typeof e.user === 'string' ? e.user : null), e.product_id ?? null, e.field, t ? null : e.old ?? null, t ? null : e.new ?? null, t ? e.old ?? null : null, t ? e.new ?? null : null, e.type, e.ref_type ?? null, e.ref_id ?? null, e.txn ?? null, e.note ?? null);
  };

  // ---------------- verified history ----------------
  /** Purchase history of a product that counts as "normal": lines with an open or rejected alert are left out,
   *  admin-corrected lines count with their corrected numbers. Only purchases before `before` (for re-scans). */
  function history(productId, { exceptPurchase = 0, supplierId = null, before = null } = {}) {
    const rows = q(`SELECT i.id, i.purchase_id, i.qty, i.cost, p.date, p.supplier_id, s.state, s.cost AS fcost, s.qty AS fqty
      FROM purchase_items i JOIN purchases p ON p.id = i.purchase_id LEFT JOIN inv_line_state s ON s.line_id = i.id
      WHERE i.product_id = ? AND i.purchase_id != ? ${before ? 'AND (p.date < ? OR (p.date = ? AND p.id < ?))' : ''}
      ORDER BY p.date DESC, i.id DESC LIMIT 40`).all(productId, exceptPurchase, ...(before ? [before.date, before.date, before.id] : []));
    const ok = rows.filter((r) => r.state !== 'suspect').map((r) => (r.state === 'fixed' ? { ...r, cost: r.fcost ?? r.cost, qty: r.fqty ?? r.qty } : r));
    const costs = ok.map((r) => r.cost).filter((c) => c > 0);
    const qtys = ok.map((r) => r.qty).filter((x) => x > 0);
    const sup = supplierId ? ok.filter((r) => r.supplier_id === supplierId && r.cost > 0).map((r) => r.cost) : [];
    return { n: costs.length, med: median(costs), last: costs[0] || 0, sup: median(sup), supN: sup.length, medQ: median(qtys), maxQ: qtys.length ? Math.max(...qtys) : 0, nQ: qtys.length };
  }
  /** Closest "normal" cost for c and how far c is from it. */
  function costRef(c, h) {
    if (!h.n) return { ref: 0, dev: null };
    const cands = [h.last, h.med, ...(h.supN ? [h.sup] : [])].filter((x) => x > 0);
    let best = cands[0];
    for (const x of cands) if (off(c, x) < off(c, best)) best = x;
    return { ref: best, dev: off(c, best) };
  }
  const prevText = (h) => (h.last && h.med && off(h.last, h.med) > 0.1 ? `previous purchase ${money(h.last)}, usual ${money(h.med)}` : `previous purchase price ${money(h.last || h.med)}`);

  // ---------------- one purchase line ----------------
  function analyzeLine(L, h, product) {
    const out = [];
    const rel = (extra = {}) => [{ pid: product.id, name: product.name, sku: product.sku, line_id: L.id || null, cost: { entered: L.cost, usual: Math.round(h.med || h.last || 0) }, qty: { entered: L.qty, usual: Math.round(h.medQ || 0) }, ...extra }];
    const base = { product_id: product.id, new_cost: L.cost, old_cost: h.last || null, new_qty: L.qty, old_qty: h.nQ ? Math.round(h.medQ) : null };
    const { ref, dev } = costRef(L.cost, h);
    let costDone = false;
    const lineFix = (field, to) => ({ kind: `line_${field}`, line_id: L.id, product_id: product.id, to: Math.round(to) });
    // qty ↔ cost typed into each other's box
    if (L.cost > 0 && L.qty > 0) {
      const swapped = h.n
        ? dev > FAR && off(L.qty, ref) < NEAR && (!h.medQ || off(L.cost, h.medQ) < 1.1)
        : product.price > 0 && L.cost > product.price * 1.2 && L.qty < product.price && off(L.qty, product.price * 0.6) < 1;
      if (swapped) {
        out.push({ ...base, category: 'exchange', field: 'cost', risk: h.n ? 86 : 70,
          reason: `Qty and cost look exchanged: ${L.qty} pcs at ${money(L.cost)} each. ${h.n ? `This product's ${prevText(h)}` : `It sells for ${money(product.price)}`}, so it was probably ${L.cost} pcs at ${money(L.qty)}.`,
          evidence: [`Entered cost ${money(L.cost)} is ${times(L.cost / (ref || product.price))} the ${h.n ? 'normal cost' : 'selling price'}`, `Entered qty ${L.qty} matches the normal cost ${money(ref || product.price)}`],
          related: rel({ cost: { entered: L.cost, usual: Math.round(ref), fix: L.qty }, qty: { entered: L.qty, usual: Math.round(h.medQ || 0), fix: L.cost } }),
          fixes: [lineFix('cost', L.qty), lineFix('qty', L.cost)], suggest: `Cost ${money(L.qty)} and qty ${L.cost}` });
        return out;
      }
    }
    if (L.cost <= 0) {
      out.push({ ...base, category: 'wrong_cost', field: 'cost', risk: 70, reason: `Cost was entered as ${money(L.cost)}.${h.n ? ` The ${prevText(h)}.` : ''}`,
        evidence: ['A purchase cost of zero makes profit wrong'], related: rel({ cost: { entered: L.cost, usual: Math.round(h.last || 0), fix: h.last || undefined } }),
        fixes: h.last ? [lineFix('cost', h.last)] : [], suggest: h.last ? `Cost ${money(h.last)}` : 'Enter the real cost' });
      costDone = true;
    } else if (h.n) {
      const z = zeroSlip(L.cost, ref);
      if (z) {
        const fix = z.up ? L.cost / z.k : L.cost * z.k;
        out.push({ ...base, category: 'extra_zero', field: 'cost', risk: z.exact ? 88 : 80,
          reason: `Cost ${money(L.cost)} is ${z.up ? `${z.k} times higher` : `${z.k} times lower`} than the ${prevText(h)}. ${z.up ? (z.k === 100 ? 'The decimal point may be missing' : 'An extra zero may have been typed') : 'A zero may be missing'}.`,
          evidence: [`${money(L.cost)} ${z.up ? '÷' : '×'} ${z.k} = ${money(fix)}, close to ${money(ref)}`, `${h.n} earlier purchase${h.n > 1 ? 's' : ''} checked`],
          related: rel({ cost: { entered: L.cost, usual: Math.round(ref), fix: Math.round(fix) } }), fixes: [lineFix('cost', fix)], suggest: `Cost ${money(fix)}` });
        costDone = true;
      } else if (digitsSwapped(L.cost, ref) && dev > 0.15) {
        out.push({ ...base, category: 'wrong_cost', field: 'cost', risk: 62, reason: `Cost ${money(L.cost)} has the same digits as the usual ${money(ref)} in a different order. Two digits may have been swapped.`,
          evidence: [`${h.n} earlier purchase${h.n > 1 ? 's' : ''} checked`], related: rel({ cost: { entered: L.cost, usual: Math.round(ref), fix: Math.round(ref) } }), fixes: [lineFix('cost', ref)], suggest: `Cost ${money(ref)}` });
        costDone = true;
      } else if (dev > FAR) {
        out.push({ ...base, category: 'wrong_cost', field: 'cost', risk: 60 + Math.min(15, (dev - FAR) * 10), reason: `Cost ${money(L.cost)} is ${L.cost > ref ? `${times(L.cost / ref)} higher` : `${times(ref / L.cost)} lower`} than the ${prevText(h)}.`,
          evidence: [`${h.n} earlier purchase${h.n > 1 ? 's' : ''} checked${h.supN ? `, ${h.supN} from this supplier (${money(h.sup)})` : ''}`], related: rel({ cost: { entered: L.cost, usual: Math.round(ref), fix: Math.round(ref) } }), fixes: [lineFix('cost', ref)], suggest: `Check the bill. Usual cost ${money(ref)}` });
        costDone = true;
      } else if (dev > ODD) {
        out.push({ ...base, category: 'price_change', field: 'cost', risk: Math.max(30, 30 + ((dev - ODD) / (FAR - ODD)) * 25 - (h.n < 2 ? 5 : 0)),
          reason: `Cost changed ${L.cost > ref ? 'up' : 'down'} ${times(L.cost > ref ? L.cost / ref : ref / L.cost)} from the ${prevText(h)}. Fine if the supplier changed the price.`,
          evidence: [`${h.n} earlier purchase${h.n > 1 ? 's' : ''} checked`], related: rel({ cost: { entered: L.cost, usual: Math.round(ref) } }), fixes: [], suggest: 'Check the supplier bill' });
        costDone = true;
      }
    }
    if (!costDone && product.price > 0 && L.cost > product.price * 1.05) {
      const z = zeroSlip(L.cost, product.price * 0.6);
      out.push({ ...base, category: z && z.up ? 'extra_zero' : 'wrong_cost', field: 'cost', risk: z && z.up ? 78 : 65,
        reason: `Cost ${money(L.cost)} is higher than the selling price ${money(product.price)}${z && z.up ? '. An extra zero may have been typed' : ''}.`,
        evidence: ['Every sale of these units would lose money'], related: rel(), fixes: z && z.up ? [lineFix('cost', L.cost / z.k)] : [], suggest: z && z.up ? `Cost ${money(L.cost / z.k)}` : 'Check the cost or the selling price' });
    }
    // quantity
    if (L.qty > 0 && h.nQ >= 2) {
      const z = zeroSlip(L.qty, h.medQ);
      if (z && z.up && L.qty >= 50 && L.qty > h.maxQ) {
        out.push({ ...base, category: 'extra_zero', field: 'qty', risk: z.exact ? 75 : 68, reason: `Qty ${L.qty} is ${z.k} times the usual ${Math.round(h.medQ)} for this product. An extra zero may have been typed.`,
          evidence: [`Largest earlier purchase: ${h.maxQ} pcs`], related: rel({ qty: { entered: L.qty, usual: Math.round(h.medQ), fix: Math.round(L.qty / z.k) } }), fixes: [lineFix('qty', L.qty / z.k)], suggest: `Qty ${Math.round(L.qty / z.k)}` });
      } else if (L.qty > 10 * Math.max(h.maxQ, 1)) {
        out.push({ ...base, category: 'wrong_stock', field: 'qty', risk: 55, reason: `Qty ${L.qty} is far more than ever bought before (largest was ${h.maxQ}).`,
          evidence: [`${h.nQ} earlier purchases checked`], related: rel(), fixes: [], suggest: 'Check the qty on the bill' });
      }
    }
    return out;
  }

  /** Numbers moved between lines of the same purchase: pairs, 3-way rotations, and a whole column shifted by one row. */
  function exchanges(lines, field) {
    const val = (L) => (field === 'cost' ? L.cost : L.qty);
    const refOf = (L) => (field === 'cost' ? (L.h.n ? (L.h.last && off(val(L), L.h.last) < off(val(L), L.h.med) ? L.h.last : L.h.med) : 0) : (L.h.nQ >= 2 ? L.h.medQ : 0));
    const minDev = field === 'cost' ? 0.5 : FAR; const close = field === 'cost' ? NEAR : 0.3;
    const xs = lines.map((L) => ({ L, v: val(L), r: refOf(L) })).map((x) => ({ ...x, dev: x.r ? off(x.v, x.r) : 0 }));
    const found = []; const used = new Set();
    // whole column shifted by one row (3+ lines)
    for (const s of [1, -1]) {
      const hit = [];
      for (let i = 0; i < xs.length; i++) {
        const j = i + s; if (j < 0 || j >= xs.length) continue;
        if (xs[i].r && xs[j].r && xs[i].dev > minDev && off(xs[i].v, xs[j].r) < close) hit.push([i, j]);
      }
      if (hit.length >= 3) {
        found.push({ kind: 'shift', moves: hit.map(([i, j]) => ({ from: xs[i].L, to: xs[j].L, v: xs[i].v })), e: 0 });
        for (const [i, j] of hit) { used.add(i); used.add(j); }
        break;
      }
    }
    const S = xs.map((x, i) => i).filter((i) => !used.has(i) && xs[i].r && xs[i].dev > minDev).slice(0, 12);
    const pairs = [];
    for (let a = 0; a < S.length; a++) for (let b = a + 1; b < S.length; b++) {
      const i = S[a]; const j = S[b];
      const e = Math.max(off(xs[i].v, xs[j].r), off(xs[j].v, xs[i].r));
      if (e < close && xs[i].L.product_id !== xs[j].L.product_id) pairs.push({ i, j, e });
    }
    pairs.sort((x, y) => x.e - y.e);
    for (const p of pairs) {
      if (used.has(p.i) || used.has(p.j)) continue;
      used.add(p.i); used.add(p.j);
      found.push({ kind: 'pair', e: p.e, moves: [{ from: xs[p.i].L, to: xs[p.j].L, v: xs[p.i].v }, { from: xs[p.j].L, to: xs[p.i].L, v: xs[p.j].v }] });
    }
    const R = S.filter((i) => !used.has(i));
    for (const i of R) for (const j of R) for (const k of R) {
      if (i === j || j === k || i === k || used.has(i) || used.has(j) || used.has(k)) continue;
      const e = Math.max(off(xs[i].v, xs[j].r), off(xs[j].v, xs[k].r), off(xs[k].v, xs[i].r));
      if (e < close) {
        [i, j, k].forEach((x) => used.add(x));
        found.push({ kind: 'cycle', e, moves: [{ from: xs[i].L, to: xs[j].L, v: xs[i].v }, { from: xs[j].L, to: xs[k].L, v: xs[j].v }, { from: xs[k].L, to: xs[i].L, v: xs[k].v }] });
      }
    }
    return found.map((x) => {
      const word = field === 'cost' ? 'cost' : 'qty';
      const show = (v) => (field === 'cost' ? money(v) : `${v} pcs`);
      const rels = new Map();
      for (const m of x.moves) {
        for (const L of [m.from, m.to]) if (!rels.has(L.id ?? L.idx)) rels.set(L.id ?? L.idx, { pid: L.product_id, name: L.product.name, sku: L.product.sku, line_id: L.id || null, [word]: { entered: val(L), usual: Math.round(refOf(L)) } });
        rels.get(m.to.id ?? m.to.idx)[word].fix = m.v;
      }
      const related = [...rels.values()];
      const txt = x.kind === 'shift'
        ? `The ${word} column looks shifted by one row: ${x.moves.length} products have the ${word} that belongs to the product ${x.moves[0].to === lines[lines.indexOf(x.moves[0].from) + 1] ? 'below' : 'above'} them.`
        : x.moves.map((m) => `${show(m.v)} entered for ${m.from.product.name} looks like ${m.to.product.name}'s ${word}`).join('; ') + '.';
      return {
        category: 'exchange', field, risk: clamp((x.kind === 'shift' ? 94 : 88) + (x.e < 0.1 ? 6 : 0)),
        product_id: related[0].pid, kind: x.kind,
        new_cost: field === 'cost' ? related[0].cost.entered : null, old_cost: field === 'cost' ? related[0].cost.usual : null,
        new_qty: field === 'qty' ? related[0].qty.entered : null, old_qty: field === 'qty' ? related[0].qty.usual : null,
        reason: `Possible number exchange between ${related.length} products in the same purchase. ${txt}`,
        evidence: related.map((r) => `${r.name}: entered ${show(r[word].entered)}, normally ${show(r[word].usual)}`),
        related, lineIds: related.map((r) => r.line_id).filter(Boolean),
        fixes: x.moves.filter((m) => m.to.id).map((m) => ({ kind: `line_${word}`, line_id: m.to.id, product_id: m.to.product_id, to: m.v })),
        suggest: related.map((r) => `${r.name} ${show(r[word].fix)}`).join(', '),
      };
    });
  }

  /** Every check for one purchase (saved or about to be saved). lines: [{id?, product_id, qty, cost, product}] */
  function analyzePurchaseLines(lines, { exceptPurchase = 0, supplierId = null, before = null } = {}) {
    for (const L of lines) L.h = history(L.product_id, { exceptPurchase, supplierId, before });
    const ex = [...exchanges(lines, 'cost'), ...exchanges(lines, 'qty')];
    const inEx = { cost: new Set(), qty: new Set() };
    for (const e of ex) for (const r of e.related) inEx[e.field].add(r.line_id ?? r.pid);
    const out = [...ex];
    for (const L of lines) {
      for (const f of analyzeLine(L, L.h, L.product)) {
        if (inEx[f.field === 'qty' ? 'qty' : 'cost'].has(L.id ?? L.product_id)) continue; // explained by the exchange
        if (f.category === 'exchange' && (inEx.cost.has(L.id ?? L.product_id) || inEx.qty.has(L.id ?? L.product_id))) continue;
        out.push({ ...f, lineIds: L.id ? [L.id] : [] });
      }
    }
    return out;
  }

  // ---------------- product edits ----------------
  function analyzeProduct(before, after, user) {
    return [...analyzeNumbers(before, after, user), ...analyzeIdentity(before, after, user)];
  }
  function analyzeNumbers(before, after, user) {
    const out = [];
    const h = history(after.id);
    const rel = (f, extra = {}) => [{ pid: after.id, name: after.name, sku: after.sku, [f]: { entered: after[f], usual: before ? before[f] : null, ...extra } }];
    const restore = (f) => (before ? [{ kind: `product_${f}`, product_id: after.id, to: before[f] }] : []);
    const fixTo = (f, to) => [{ kind: `product_${f}`, product_id: after.id, to: Math.round(to) }];
    const base = (f) => ({ product_id: after.id, field: f, old_cost: f === 'cost' ? before?.cost ?? null : before?.price ?? null, new_cost: after[f], restore: restore(f) });
    if (!before) {
      if (after.price > 0 && after.cost > after.price * 1.05) {
        const z = zeroSlip(after.cost, after.price * 0.6);
        out.push({ ...base('cost'), category: z?.up ? 'extra_zero' : 'wrong_cost', risk: z?.up ? 78 : 65, reason: `New product: cost ${money(after.cost)} is higher than its selling price ${money(after.price)}${z?.up ? '. An extra zero may have been typed' : ''}.`,
          evidence: ['Every sale would lose money'], related: rel('cost'), fixes: z?.up ? fixTo('cost', after.cost / z.k) : [], suggest: z?.up ? `Cost ${money(after.cost / z.k)}` : 'Check the cost and the selling price' });
      }
      return out;
    }
    // cost and price typed into each other's box
    if (before.cost !== after.cost && before.price !== after.price && before.cost > 0 && off(after.cost, before.price) < SAME && off(after.price, before.cost) < SAME) {
      out.push({ ...base('cost'), category: 'exchange', risk: 90, reason: `Cost and selling price look exchanged: cost ${money(before.cost)} → ${money(after.cost)} and price ${money(before.price)} → ${money(after.price)}.`,
        evidence: ['The new cost is the old selling price and the new price is the old cost'], related: [{ pid: after.id, name: after.name, sku: after.sku, cost: { entered: after.cost, usual: before.cost, fix: before.cost }, price: { entered: after.price, usual: before.price, fix: before.price } }],
        fixes: [...restore('cost'), ...restore('price')], restore: [...restore('cost'), ...restore('price')], suggest: `Cost ${money(before.cost)}, price ${money(before.price)}` });
      return out;
    }
    for (const f of ['cost', 'price']) {
      const a0 = before[f]; const a1 = after[f];
      if (a0 === a1) continue;
      const word = f === 'cost' ? 'Cost price' : 'Selling price';
      // exchanged with another product edited by the same person a few minutes ago
      const recent = user?.name ? q(`SELECT l.*, p.name, p.sku FROM inv_audit_log l JOIN products p ON p.id = l.product_id WHERE l.entry_type = 'product_edit' AND l.field = ? AND l.user_name = ? AND l.product_id != ? AND l.at >= datetime('now', '-15 minutes') ORDER BY l.id DESC LIMIT 20`).all(f, user.name, after.id) : [];
      const mate = recent.find((r) => a0 > 0 && r.old_value > 0 && off(a1, r.old_value) < SAME && off(r.new_value, a0) < SAME && off(a0, r.old_value) > 0.2);
      if (mate) {
        out.push({ ...base(f), category: 'exchange', risk: 92, reason: `Possible number exchange: ${word.toLowerCase()} of ${after.name} changed ${money(a0)} → ${money(a1)}, and ${mate.name} changed ${money(mate.old_value)} → ${money(mate.new_value)} a few minutes earlier by the same person. The two values look swapped.`,
          evidence: [`${after.name}: new ${money(a1)} = ${mate.name}'s old value`, `${mate.name}: new ${money(mate.new_value)} = ${after.name}'s old value`],
          related: [{ pid: after.id, name: after.name, sku: after.sku, [f]: { entered: a1, usual: a0, fix: a0 } }, { pid: mate.product_id, name: mate.name, sku: mate.sku, [f]: { entered: mate.new_value, usual: mate.old_value, fix: mate.old_value } }],
          fixes: [...restore(f), { kind: `product_${f}`, product_id: mate.product_id, to: mate.old_value }], restore: [...restore(f), { kind: `product_${f}`, product_id: mate.product_id, to: mate.old_value }],
          suggest: `${after.name} ${money(a0)}, ${mate.name} ${money(mate.old_value)}`, pairKey: [after.id, mate.product_id].sort().join('-') });
        continue;
      }
      if (f === 'cost' && h.n && a0 > 0 && off(a1, h.med) < off(a0, h.med) - 0.2) continue; // moving back towards what was paid = a correction
      const revert = q(`SELECT id FROM inv_audit_log WHERE product_id = ? AND field = ? AND entry_type IN ('product_edit','auditor_fix') AND old_value = ? AND new_value = ? AND at >= datetime('now', '-7 days') LIMIT 1`).get(after.id, f, a1, a0);
      if (revert) { out.push({ revertOf: f, from: a0, to: a1 }); continue; } // typed back to the earlier value = fixing a slip
      if (a1 <= 0 && a0 > 0) {
        out.push({ ...base(f), category: f === 'cost' ? 'wrong_cost' : 'price_change', risk: 60, reason: `${word} changed from ${money(a0)} to ${money(a1)}.`, evidence: ['A zero value makes profit wrong'], related: rel(f), fixes: restore(f), suggest: `Restore ${money(a0)}` });
        continue;
      }
      const z = zeroSlip(a1, a0);
      if (z) {
        out.push({ ...base(f), category: 'extra_zero', risk: z.exact ? 86 : 80, reason: `${word} changed from ${money(a0)} to ${money(a1)}: ${z.k} times ${z.up ? 'higher' : 'lower'}. ${z.up ? 'An extra zero may have been typed' : 'A zero may be missing'}.`,
          evidence: [`${money(a1)} ${z.up ? '÷' : '×'} ${z.k} = ${money(z.up ? a1 / z.k : a1 * z.k)}`], related: rel(f, { fix: Math.round(z.up ? a1 / z.k : a1 * z.k) }), fixes: fixTo(f, z.up ? a1 / z.k : a1 * z.k), suggest: `${word} ${money(z.up ? a1 / z.k : a1 * z.k)}` });
        continue;
      }
      const dev = f === 'cost' && h.n ? Math.min(off(a1, a0), off(a1, h.med), off(a1, h.last)) : off(a1, a0);
      if (dev > FAR) {
        out.push({ ...base(f), category: f === 'cost' ? 'wrong_cost' : 'price_change', risk: f === 'cost' ? 62 + Math.min(13, (dev - FAR) * 10) : 58, reason: `${word} changed from ${money(a0)} to ${money(a1)} (${a1 > a0 ? `${times(a1 / a0)} higher` : `${times(a0 / a1)} lower`})${f === 'cost' && h.n ? `; purchases cost about ${money(h.med)}` : ''}.`,
          evidence: [f === 'cost' && h.n ? `${h.n} purchases checked` : 'Compared with the value before the edit'], related: rel(f), fixes: restore(f), suggest: `Restore ${money(a0)} if this was not intended` });
      } else if (dev > ODD) {
        out.push({ ...base(f), category: 'price_change', risk: 30 + Math.round(((dev - ODD) / (FAR - ODD)) * 20), reason: `${word} changed ${a1 > a0 ? 'up' : 'down'} from ${money(a0)} to ${money(a1)}. Fine if this was planned.`,
          evidence: ['Compared with the value before the edit'], related: rel(f), fixes: [], suggest: 'Confirm the new price' });
      }
    }
    if (!out.some((x) => x.field === 'cost') && after.price > 0 && after.cost > after.price * 1.05 && (before.cost !== after.cost || before.price !== after.price)) {
      out.push({ ...base('cost'), category: 'wrong_cost', risk: 65, reason: `Cost ${money(after.cost)} is now higher than the selling price ${money(after.price)}.`, evidence: ['Every sale would lose money'], related: rel('cost'), fixes: [], suggest: 'Check the cost and the selling price' });
    }
    return out;
  }

  // ---------------- SKU / barcode and picture ----------------
  /** EAN-13 / UPC-A / EAN-8 check digit. */
  const barcodeOk = (s) => {
    if (!/^\d+$/.test(s) || ![8, 12, 13].includes(s.length)) return null;
    const d = s.split('').map(Number); const check = d.pop();
    const sum = d.reverse().reduce((t, x, i) => t + x * (i % 2 ? 1 : 3), 0);
    return (10 - (sum % 10)) % 10 === check;
  };
  const oneOff = (a, b) => { // one typing slip apart: one wrong, missing or extra character, or two neighbours swapped
    if (a === b) return false;
    if (a.length === b.length) {
      const diff = [...a].map((c, i) => (c !== b[i] ? i : -1)).filter((i) => i >= 0);
      return diff.length === 1 || (diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]]);
    }
    if (Math.abs(a.length - b.length) !== 1) return false;
    const [s, l] = a.length < b.length ? [a, b] : [b, a];
    for (let i = 0; i < l.length; i++) if (l.slice(0, i) + l.slice(i + 1) === s) return true;
    return false;
  };
  /** SKU rule: numbers only. Suggests the same SKU with only its digits when that number is free. */
  function skuLetters(p, sku, oldNumeric) {
    const digits = sku.replace(/\D/g, '');
    const free = digits.length >= 4 && !q('SELECT 1 FROM products WHERE sku = ? AND id != ?').get(digits, p.id || 0);
    const fix = free ? digits : oldNumeric;
    return [{ product_id: p.id, field: 'sku', new_text: sku, restore: oldNumeric ? [{ kind: 'product_sku', product_id: p.id, to: oldNumeric }] : [],
      category: 'wrong_sku', risk: 60, reason: `SKU ${sku} has ${/[a-z]/i.test(sku) ? 'letters' : 'spaces or symbols'} in it. SKUs must be numbers only.`,
      evidence: [`Not a number: ${[...new Set(sku.replace(/\d/g, '').split(''))].map((c) => (c === ' ' ? 'space' : `“${c}”`)).join(', ')}`],
      related: [{ pid: p.id, name: p.name, sku, skuv: { entered: sku, usual: oldNumeric ?? null, ...(fix ? { fix } : {}) } }],
      fixes: fix ? [{ kind: 'product_sku', product_id: p.id, to: fix }] : [], suggest: free ? `SKU ${digits}` : oldNumeric ? `Restore SKU ${oldNumeric}` : 'Use the barcode number as the SKU' }];
  }
  /** Finds every product whose SKU isn't numbers only and raises its alert (once per SKU value). Cheap: one query. */
  let lastSweep = 0;
  function skuSweep({ force = false } = {}) {
    if (!enabled() || (!force && Date.now() - lastSweep < 60e3)) return [];
    lastSweep = Date.now();
    const bad = q("SELECT id, name, sku FROM products WHERE deleted_at IS NULL AND sku IS NOT NULL AND TRIM(sku) != '' AND sku GLOB '*[^0-9]*'").all();
    const made = [];
    for (const p of bad) made.push(...saveAll(skuLetters(p, String(p.sku).trim(), null), { user: null, entry_type: 'data_check', ref_type: 'product', ref_id: p.id }, { quiet: true }));
    return made;
  }
  function analyzeIdentity(before, after, user) {
    const out = [];
    const sku0 = before?.sku || ''; const sku1 = String(after.sku || '').trim();
    const img0 = before?.image_url || ''; const img1 = after.image_url || '';
    const hasSold = after.id ? q("SELECT 1 FROM order_items WHERE product_id = ? LIMIT 1").get(after.id) : null;
    const relS = (extra = {}) => [{ pid: after.id, name: after.name, sku: sku1, skuv: { entered: sku1 || '', usual: before ? sku0 : null, ...extra } }];
    const restoreS = before ? [{ kind: 'product_sku', product_id: after.id, to: sku0 }] : [];
    const baseS = { product_id: after.id, field: 'sku', new_text: sku1, restore: restoreS };
    const recent = (field) => (user?.name && after.id ? q(`SELECT l.id, l.product_id, l.old_text AS old_value, l.new_text AS new_value, p.name, p.sku AS cur_sku, p.image_url AS cur_img FROM inv_audit_log l JOIN products p ON p.id = l.product_id WHERE l.entry_type = 'product_edit' AND l.field = ? AND l.user_name = ? AND l.product_id != ? AND l.at >= datetime('now', '-15 minutes') ORDER BY l.id DESC LIMIT 20`).all(field, user.name, after.id) : []);
    if (sku1 === sku0 && sku1 && !/^\d+$/.test(sku1)) { // SKU rule: numbers only — also when the SKU itself wasn't changed
      out.push(...skuLetters(after, sku1, null));
    }
    if (sku1 !== sku0) {
      const mate = sku1 ? recent('sku').find((r) => r.old_value === sku1) : null; // this SKU was taken off another product a moment ago
      if (mate) {
        const swap = sku0 && mate.new_value === sku0;
        out.push({ ...baseS, category: 'exchange', risk: swap ? 90 : 82,
          reason: swap ? `Possible SKU exchange: ${after.name} and ${mate.name} swapped SKUs (${sku0} ⇄ ${sku1}) within a few minutes. Printed barcodes would now scan as the wrong product.`
            : `SKU ${sku1} was moved from ${mate.name} to ${after.name} a few minutes ago by the same person. Scanning it now gives ${after.name}.`,
          evidence: [`${mate.name}: ${mate.old_value} → ${mate.new_value || '(no SKU)'}`, `${after.name}: ${sku0 || '(no SKU)'} → ${sku1}`],
          related: [{ pid: after.id, name: after.name, sku: sku1, skuv: { entered: sku1, usual: sku0, fix: sku0 } }, { pid: mate.product_id, name: mate.name, sku: mate.cur_sku, skuv: { entered: mate.new_value || '', usual: mate.old_value, fix: mate.old_value } }],
          fixes: [{ kind: 'product_sku', product_id: after.id, to: sku0 }, { kind: 'product_sku', product_id: mate.product_id, to: mate.old_value }], restore: [], suggest: `${after.name} ${sku0 || '(no SKU)'}, ${mate.name} ${mate.old_value}`, pairKey: [after.id, mate.product_id].sort().join('-') });
      } else if (sku1 && !/^\d+$/.test(sku1)) { // SKU rule: numbers only
        out.push(...skuLetters(after, sku1, before && /^\d+$/.test(sku0) ? sku0 : null));
      } else if (before && sku0 && !sku1) {
        out.push({ ...baseS, category: 'wrong_sku', risk: 55, reason: `SKU ${sku0} was removed from ${after.name}. It can't be scanned at packing any more.`, evidence: ['Packing and barcode search need the SKU'], related: relS({ fix: sku0 }), fixes: restoreS, suggest: `SKU ${sku0}` });
      } else if (sku1) {
        const check = barcodeOk(sku1);
        const others = q("SELECT id, name, sku FROM products WHERE deleted_at IS NULL AND sku IS NOT NULL AND id != ?").all(after.id || 0);
        const sameLenNum = others.filter((o) => /^\d+$/.test(o.sku));
        const near = others.find((o) => oneOff(o.sku.toUpperCase(), sku1.toUpperCase()));
        const lenCount = {}; for (const o of sameLenNum) lenCount[o.sku.length] = (lenCount[o.sku.length] || 0) + 1;
        const [topLen, topN] = Object.entries(lenCount).sort((a, b) => b[1] - a[1])[0] || [0, 0];
        if (check === false) {
          out.push({ ...baseS, category: 'wrong_sku', risk: 70, reason: `Barcode ${sku1} has a wrong check digit — one digit was probably mistyped.`, evidence: [`The last digit of a ${sku1.length}-digit barcode must match the others; it doesn't`], related: relS(before ? { fix: sku0 } : {}), fixes: [], suggest: 'Scan the barcode instead of typing it' });
        } else if (/^\d+$/.test(sku1) && topN >= 3 && topN >= sameLenNum.length * 0.6 && Math.abs(sku1.length - Number(topLen)) === 1) {
          out.push({ ...baseS, category: 'wrong_sku', risk: 60, reason: `SKU ${sku1} has ${sku1.length} digits, but most barcodes here have ${topLen}. A digit may be ${sku1.length < Number(topLen) ? 'missing' : 'extra'}.`, evidence: [`${topN} products have ${topLen}-digit barcodes`], related: relS(), fixes: [], suggest: 'Scan the barcode to check' });
        } else if (near) {
          out.push({ ...baseS, category: 'wrong_sku', risk: 45, reason: `SKU ${sku1} is one character away from ${near.name}'s SKU ${near.sku}. It may be a typing slip, and the two are easy to mix up.`, evidence: [`${near.name}: ${near.sku}`], related: [...relS(), { pid: near.id, name: near.name, sku: near.sku, skuv: { entered: near.sku, usual: near.sku } }], fixes: [], suggest: 'Check both labels' });
        } else if (/^\d{1,5}$/.test(sku1) && [after.price, after.cost].includes(Number(sku1))) {
          out.push({ ...baseS, category: 'wrong_sku', risk: 60, reason: `SKU ${sku1} is the same as the ${Number(sku1) === after.price ? 'selling price' : 'cost'}. The price may have been typed in the SKU box.`, evidence: ['SKUs are usually barcodes or product codes'], related: relS(before ? { fix: sku0 } : {}), fixes: [], suggest: 'Enter the product code or barcode' });
        } else if (before && sku0) {
          const used = hasSold || after.stock > 0;
          out.push({ ...baseS, category: 'wrong_sku', risk: used ? 50 : 30, reason: `SKU changed from ${sku0} to ${sku1}.${used ? ' Labels already printed or stuck on stock will no longer scan.' : ''}`, evidence: [used ? `${after.stock} in stock${hasSold ? ', sold before' : ''}` : 'Nothing in stock or sold yet'], related: relS({ fix: sku0 }), fixes: [], suggest: 'Reprint the labels, or restore the old SKU' });
        }
      }
    }
    if (img1 !== img0) {
      const relI = (extra = {}) => [{ pid: after.id, name: after.name, sku: sku1, image: { entered: img1, usual: before ? img0 : null, ...extra } }];
      const restoreI = before && img0 ? [{ kind: 'product_image', product_id: after.id, to: img0 }] : [];
      const baseI = { product_id: after.id, field: 'image', new_text: img1, restore: restoreI };
      const mate = img1 ? recent('image').find((r) => r.old_value === img1 && img0 && r.new_value === img0) : null;
      const fp = img1 && ctx.photoHash ? ctx.photoHash(img1) : null;
      const twin = fp ? q("SELECT id, name, sku, image_url FROM products WHERE deleted_at IS NULL AND image_url IS NOT NULL AND id != ?").all(after.id || 0).find((o) => ctx.photoHash(o.image_url) === fp) : null;
      if (mate) {
        out.push({ ...baseI, category: 'exchange', risk: 85, reason: `Possible picture exchange: ${after.name} and ${mate.name} swapped photos within a few minutes.`, evidence: ['Each product now has the photo the other one had'],
          related: [{ pid: after.id, name: after.name, sku: sku1, image: { entered: img1, usual: img0, fix: img0 } }, { pid: mate.product_id, name: mate.name, sku: mate.cur_sku, image: { entered: mate.new_value, usual: mate.old_value, fix: mate.old_value } }],
          fixes: [{ kind: 'product_image', product_id: after.id, to: img0 }, { kind: 'product_image', product_id: mate.product_id, to: mate.old_value }], restore: [], suggest: 'Put each photo back on its own product', pairKey: [after.id, mate.product_id].sort().join('-') });
      } else if (twin) {
        out.push({ ...baseI, category: 'wrong_picture', risk: 62, reason: `${after.name} now has the same photo as ${twin.name}. It may be the wrong picture.`, evidence: ['The two picture files are identical'],
          related: [...relI(restoreI.length ? { fix: img0 } : {}), { pid: twin.id, name: twin.name, sku: twin.sku, image: { entered: twin.image_url, usual: twin.image_url } }], fixes: restoreI, suggest: restoreI.length ? 'Restore the previous photo' : 'Upload the right photo' });
      } else if (before && img0 && !img1) {
        out.push({ ...baseI, category: 'wrong_picture', risk: 40, reason: `The photo of ${after.name} was removed.`, evidence: ['Staff and agents see the photo when picking and ordering'], related: relI({ fix: img0 }), fixes: restoreI, suggest: 'Restore the previous photo' });
      }
    }
    return out;
  }

  // ---------------- agent price notes ----------------
  /** A price or discount typed into the note agents see, instead of the Discount price box. */
  function analyzeAgentNote(p, note0, note1) {
    const out = [];
    if (!note1 || note1 === note0) return out;
    const text = note1.replace(/[০-৯]/g, (d) => String('০১২৩৪৫৬৭৮৯'.indexOf(d)));
    const kw = /(disc|discount|offer|sale|price|rate|less|off|only|now|ছাড়|দাম|অফার|মূল্য|টাকা)/i.test(text);
    const name = String(p.name || '').toLowerCase();
    const found = [];
    const re = /(৳|tk\.?|taka|bdt)?\s*(\d[\d,]*(?:\.\d+)?)\s*(%|৳|tk\b|taka|bdt|\/-|টাকা|ml|g\b|gm|kg|ltr|l\b|pcs?|pieces?|days?|hours?|am|pm|x\b|টা|পিস)?/gi;
    let m;
    while ((m = re.exec(text))) {
      const n = Number(m[2].replace(/,/g, ''));
      const unit = (m[3] || '').toLowerCase();
      const money = Boolean(m[1]) || ['৳', 'tk', 'taka', 'bdt', '/-', 'টাকা'].includes(unit);
      if (!n || (unit && !money && unit !== '%')) continue; // 30ml, 2 pcs, 10 days …
      if (name.includes(m[2])) continue; // part of the product name
      found.push({ n, pct: unit === '%', money, token: m[0].trim() });
    }
    const price = p.price || 0; const cost = p.cost || 0; const disc = p.discount_price > 0 && p.discount_price < price ? p.discount_price : 0;
    const strip = (tok) => {
      const at = text.indexOf(tok);
      const head = text.slice(0, at).replace(/((discount|disc|offer|sale|special)\s*(price|rate)?|price|rate|only|now|দাম|অফার|মূল্য)\s*[:=-]?\s*$/i, '');
      const left = `${head} ${text.slice(at + tok.length)}`.replace(/\s+/g, ' ').trim();
      return /[a-zঀ-৿]{3,}/i.test(left.replace(/\b(discount|disc|offer|sale|price|rate|only|now|off|tk|taka)\b/gi, '')) ? left : '';
    };
    const base = { product_id: p.id, field: 'agent_note', new_text: note1, restore: [{ kind: 'agent_note', product_id: p.id, to: note0 || '' }] };
    const rel = (fix) => [{ pid: p.id, name: p.name, sku: p.sku, notev: { entered: note1, usual: note0 || '', ...(fix != null ? { fix } : {}) } }];
    for (const f of found) {
      if (f.pct) {
        if (f.n < 1 || f.n >= 90) continue;
        const want = Math.round(price * (1 - f.n / 100));
        out.push({ ...base, category: 'agent_note', risk: want < cost ? 78 : 58, reason: `The note for agents says ${f.n}% — that looks like a discount written in the note${disc ? `, while the discount price is ${money(disc)}` : ''}. Agents may see two different prices.`,
          evidence: [`${f.n}% off ${money(price)} = ${money(want)}`, ...(want < cost ? [`That is below the cost price ${money(cost)}`] : [])],
          related: rel(strip(f.token)), fixes: price ? [{ kind: 'agent_discount', product_id: p.id, to: want, note: strip(f.token) }] : [], suggest: `Discount price ${money(want)} and take it out of the note` });
        break;
      }
      const looksPrice = f.money || kw || (price && f.n >= price * 0.3 && f.n <= price * 1.2);
      if (!looksPrice || f.n < 10) continue;
      if (disc && f.n === disc) {
        out.push({ ...base, category: 'agent_note', risk: 40, reason: `The discount price ${money(disc)} is also written in the note. If the discount changes later, the note will show the old price.`, evidence: ['Agents already see the discount price next to the product'], related: rel(strip(f.token)), fixes: [{ kind: 'agent_discount', product_id: p.id, to: disc, note: strip(f.token) }], suggest: 'Take the price out of the note' });
      } else if (price && f.n < price) {
        const below = cost && f.n < cost;
        out.push({ ...base, category: 'agent_note', risk: below ? 82 : 65, reason: `The note for agents has ${money(f.n)}, lower than the price ${money(price)}. It looks like a discount price typed in the note instead of the Discount price box.${below ? ` It is also below the cost price ${money(cost)}.` : ''}`,
          evidence: [`Selling price ${money(price)}${disc ? `, discount price ${money(disc)}` : ', no discount price set'}`, ...(below ? ['Agents could sell at a loss'] : [])],
          related: rel(strip(f.token)), fixes: [{ kind: 'agent_discount', product_id: p.id, to: f.n, note: strip(f.token) }], suggest: `Discount price ${money(f.n)} and take it out of the note` });
      } else if (price && f.n !== price) {
        out.push({ ...base, category: 'agent_note', risk: 45, reason: `The note for agents has ${money(f.n)}, but the price is ${money(price)}. Agents may quote the wrong price.`, evidence: ['Prices belong in the price boxes, not the note'], related: rel(strip(f.token)), fixes: [], suggest: 'Check the price and the note' });
      } else continue;
      break;
    }
    return out;
  }

  // ---------------- stock adjustments ----------------
  function analyzeStock(p, delta, user) {
    const out = [];
    const old = p.stock; const nw = old + delta;
    const rel = (fix) => [{ pid: p.id, name: p.name, sku: p.sku, qty: { entered: nw, usual: old, ...(fix != null ? { fix } : {}) } }];
    const base = { product_id: p.id, field: 'stock', old_qty: old, new_qty: nw, restore: [{ kind: 'stock_set', product_id: p.id, to: old }] };
    const recent = user?.name ? q(`SELECT l.*, x.name, x.sku FROM inv_audit_log l JOIN products x ON x.id = l.product_id WHERE l.entry_type = 'stock_adjust' AND l.user_name = ? AND l.product_id != ? AND l.at >= datetime('now', '-15 minutes') ORDER BY l.id DESC LIMIT 20`).all(user.name, p.id) : [];
    const mate = recent.find((r) => old !== r.old_value && off(nw, r.old_value) < SAME && off(r.new_value, old) < SAME);
    if (mate) {
      out.push({ ...base, category: 'exchange', risk: 90, reason: `Possible number exchange: stock of ${p.name} set ${old} → ${nw}, and ${mate.name} ${mate.old_value} → ${mate.new_value} a few minutes earlier. The two stock numbers look swapped.`,
        evidence: [`${p.name}: new ${nw} = ${mate.name}'s old stock`, `${mate.name}: new ${mate.new_value} = ${p.name}'s old stock`],
        related: [{ pid: p.id, name: p.name, sku: p.sku, qty: { entered: nw, usual: old, fix: old } }, { pid: mate.product_id, name: mate.name, sku: mate.sku, qty: { entered: mate.new_value, usual: mate.old_value, fix: mate.old_value } }],
        fixes: [{ kind: 'stock_set', product_id: p.id, to: old }, { kind: 'stock_set', product_id: mate.product_id, to: mate.old_value }], suggest: `${p.name} ${old}, ${mate.name} ${mate.old_value}`, pairKey: [p.id, mate.product_id].sort().join('-') });
      return out;
    }
    const h = history(p.id);
    const z = old > 0 && nw > 0 ? zeroSlip(nw, old) : null;
    if (z && z.up) {
      out.push({ ...base, category: 'extra_zero', risk: z.exact ? 84 : 78, reason: `Stock changed from ${old} to ${nw}: ${z.k} times more. An extra zero may have been typed.`,
        evidence: [`Change of ${delta > 0 ? '+' : ''}${delta} pcs`], related: rel(old), fixes: [{ kind: 'stock_set', product_id: p.id, to: old }], suggest: `Keep stock at ${old}` });
    } else if (delta >= 100 && h.nQ >= 2 && zeroSlip(delta, h.medQ)?.up) {
      const k = zeroSlip(delta, h.medQ).k; const want = old + Math.round(delta / k);
      out.push({ ...base, category: 'extra_zero', risk: 70, reason: `Added ${delta} pcs, ${k} times the usual purchase of ${Math.round(h.medQ)}. An extra zero may have been typed.`,
        evidence: [`Stock ${old} → ${nw}`], related: rel(want), fixes: [{ kind: 'stock_set', product_id: p.id, to: want }], suggest: `Stock ${want} (added ${Math.round(delta / k)})` });
    } else if (Math.abs(delta) > Math.max(50, 5 * Math.max(old, h.maxQ))) {
      out.push({ ...base, category: 'wrong_stock', risk: 58, reason: `Stock changed by ${delta > 0 ? '+' : ''}${delta} (${old} → ${nw}), much bigger than normal for this product.`,
        evidence: [h.maxQ ? `Largest purchase: ${h.maxQ} pcs` : 'No purchase history to compare'], related: rel(), fixes: [], suggest: 'Count the shelf and check' });
    } else if (delta < 0 && -delta >= 20 && -delta > old * 0.5) {
      out.push({ ...base, category: 'stock_adjust', risk: 40, reason: `More than half of the stock was removed by hand (${old} → ${nw}).`, evidence: [`Change of ${delta} pcs`], related: rel(), fixes: [], suggest: 'Make sure the note explains why' });
    }
    const n = user?.name ? q(`SELECT COUNT(*) AS n FROM inv_audit_log WHERE entry_type = 'stock_adjust' AND user_name = ? AND product_id = ? AND at >= datetime('now', '-1 day')`).get(user.name, p.id).n : 0;
    if (n >= 3 && !out.length) {
      out.push({ ...base, category: 'stock_adjust', risk: 45, reason: `Stock of ${p.name} was adjusted by hand ${n} times in 24 hours.`, evidence: ['Repeated hand adjustments can hide a counting problem'], related: rel(), fixes: [], suggest: 'Count the shelf once and set the right number', dayKey: true });
    }
    return out;
  }

  // ---------------- saving alerts ----------------
  function insertAlert(a, ctxInfo) {
    const pids = (a.related || []).map((r) => r.pid);
    // learning: the same value was already marked a false alarm for this product
    const text = a.new_text !== undefined;
    const fps = a.dedupe ? [] : q(`SELECT new_cost, new_qty, new_text, created_at FROM inv_alerts WHERE status = 'false_positive' AND category = ? AND product_id = ? AND field IS ? AND created_at >= datetime('now', '-180 days')`).all(a.category, a.product_id, a.field ?? null);
    const val = text ? a.new_text : a.field === 'qty' || a.field === 'stock' ? a.new_qty : a.new_cost;
    if (fps.some((f) => (text ? f.new_text === val : off(val, a.field === 'qty' || a.field === 'stock' ? f.new_qty : f.new_cost) < 0.1))) return null;
    let risk = a.risk;
    const evidence = [...(a.evidence || [])];
    if (fps.length) { risk -= 15; evidence.push('Similar alerts for this product were marked as false alarms before'); }
    const who0 = ctxInfo.user?.name || null;
    if (who0) {
      const c = q(`SELECT COUNT(*) AS n FROM inv_alerts WHERE user_name = ? AND status IN ('fixed','corrected','restored') AND created_at >= datetime('now', '-30 days')`).get(who0).n;
      if (c >= 3) { risk += 5; evidence.push(`${c} confirmed corrections on entries by the same person in the last 30 days`); }
    }
    if (ctxInfo.warned) evidence.push('Saved after the before-save warning was shown');
    // found later (saved-data check, SKU sweep): the alert goes to the person who last changed this product
    let user = ctxInfo.user || null;
    if (!user?.name && a.product_id) {
      const fl = ['qty', 'stock'].includes(a.field) ? ['stock', 'qty'] : a.field ? [a.field] : null;
      const last = q(`SELECT user_id, user_name, at FROM inv_audit_log WHERE product_id = ? AND user_name IS NOT NULL AND entry_type != 'auditor_fix'${fl ? ` AND field IN (${fl.map(() => '?').join(',')})` : ''} ORDER BY id DESC LIMIT 1`).get(a.product_id, ...(fl || []));
      if (last) { user = { id: last.user_id, name: last.user_name }; evidence.push(`Last changed by ${last.user_name} on ${String(last.at).slice(0, 16)}`); }
    }
    risk = clamp(risk);
    const ids = a.lineIds?.length ? a.lineIds.join(',') : pids.join(',');
    const dedupe = a.dedupe || [a.category, a.field, ctxInfo.ref_type, a.pairKey || ctxInfo.ref_id || '', ids, a.dayKey ? new Date().toISOString().slice(0, 10) : (ctxInfo.ref_type === 'product' ? `${val}` : '')].join('|');
    const feature = a.feature || (a.category === 'agent_note' ? 'agent' : ['wrong_sku', 'wrong_picture'].includes(a.category) ? 'products' : ctxInfo.entry_type === 'purchase' ? 'purchases' : ['stock', 'qty'].includes(a.field) || a.category === 'stock_adjust' ? 'stock' : 'products');
    const r = q(`INSERT OR IGNORE INTO inv_alerts (dedupe, category, risk, field, product_id, related, old_cost, new_cost, old_qty, new_qty, new_text, user_id, user_name, entry_type, ref_type, ref_id, txn, reason, evidence, suggestion, feature, money, records, last_seen)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`).run(dedupe, a.category, risk, a.field ?? null, a.product_id ?? null, JSON.stringify(a.related || []), text ? null : a.old_cost ?? null, text ? null : a.new_cost ?? null, a.old_qty ?? null, a.new_qty ?? null, text ? a.new_text : null,
      user?.id ?? null, user?.name || null, ctxInfo.entry_type, ctxInfo.ref_type ?? null, ctxInfo.ref_id ?? null, ctxInfo.txn ?? null, a.reason, JSON.stringify(evidence), JSON.stringify({ text: a.suggest || '', fixes: a.fixes || [], restore: a.restore || [] }),
      feature, a.money != null ? Math.round(a.money) : null, JSON.stringify(a.records || []));
    if (!r.changes) return null;
    for (const id of a.lineIds || []) q("INSERT INTO inv_line_state (line_id, state) VALUES (?, 'suspect') ON CONFLICT(line_id) DO UPDATE SET state = CASE WHEN state = 'fixed' THEN state ELSE 'suspect' END").run(id);
    return { id: Number(r.lastInsertRowid), risk, category: a.category, reason: a.reason, product_id: a.product_id };
  }
  function saveAll(list, info, { quiet = false } = {}) {
    const made = list.map((a) => insertAlert(a, info)).filter(Boolean);
    const crit = made.filter((a) => a.risk >= 80);
    if (!quiet && crit.length && settings().smsCritical && ctx.notify?.sendToOwners) {
      const text = `${ctx.S?.().shop?.name || 'Inventory'} check: ${crit.length} critical possible mistake${crit.length > 1 ? 's' : ''}. ${crit[0].reason}`.slice(0, 300);
      for (const a of crit) q('UPDATE inv_alerts SET notified = 1 WHERE id = ?').run(a.id);
      ctx.notify.sendToOwners(text, 'owner_auditor').catch((e) => log.error(e));
    }
    return made;
  }

  // ---------------- entry points (called after each save) ----------------
  const safe = (fn) => (...args) => { if (!enabled()) return []; try { return fn(...args); } catch (e) { log.error(e); return []; } }; // the auditor must never break a save
  const purchaseLines = (purchaseId) => q(`SELECT i.id, i.purchase_id, i.product_id, i.qty, i.cost, i.name FROM purchase_items i WHERE i.purchase_id = ? AND i.product_id IS NOT NULL ORDER BY i.id`).all(purchaseId)
    .map((L) => ({ ...L, product: repo.getProduct(L.product_id) || { id: L.product_id, name: L.name, price: 0 } }));
  const purchaseSaved = safe((purchaseId, user, { warned = false, quiet = false, scan = false } = {}) => {
    const P = q('SELECT id, date, supplier_id, created_by FROM purchases WHERE id = ?').get(purchaseId);
    if (!P) return [];
    const lines = purchaseLines(purchaseId);
    const txn = po(purchaseId);
    const findings = analyzePurchaseLines(lines, { exceptPurchase: purchaseId, supplierId: P.supplier_id, before: scan ? P : null });
    if (!scan) {
      for (const L of lines) {
        logEntry({ user, product_id: L.product_id, field: 'cost', old: L.h.last || null, new: L.cost, type: 'purchase', ref_type: 'purchase', ref_id: purchaseId, txn });
        logEntry({ user, product_id: L.product_id, field: 'qty', old: null, new: L.qty, type: 'purchase', ref_type: 'purchase', ref_id: purchaseId, txn });
      }
    }
    return saveAll(findings, { user: user || (P.created_by ? { name: P.created_by } : null), entry_type: 'purchase', ref_type: 'purchase', ref_id: purchaseId, txn, warned }, { quiet });
  });
  const productSaved = safe((before, afterId, user, { warned = false } = {}) => {
    const after = repo.getProduct(afterId);
    if (!after) return [];
    const type = before ? 'product_edit' : 'product_create';
    const all = analyzeProduct(before, after, user);
    const findings = all.filter((x) => !x.revertOf);
    for (const r of all.filter((x) => x.revertOf)) { // tell the admin on the open alert, but leave the decision to them
      for (const a of q("SELECT id, note FROM inv_alerts WHERE status = 'pending' AND product_id = ? AND field = ?").all(after.id, r.revertOf)) {
        q('UPDATE inv_alerts SET note = ? WHERE id = ?').run([a.note, `${user?.name || 'Someone'} changed the ${r.revertOf} back from ${money(r.from)} to ${money(r.to)}.`].filter(Boolean).join('\n'), a.id);
      }
    }
    for (const f of ['cost', 'price']) if (!before || before[f] !== after[f]) logEntry({ user, product_id: after.id, field: f, old: before ? before[f] : null, new: after[f], type, ref_type: 'product', ref_id: after.id });
    for (const [f, col] of [['sku', 'sku'], ['image', 'image_url']]) if ((before?.[col] || null) !== (after[col] || null)) logEntry({ user, product_id: after.id, field: f, old: before?.[col] || null, new: after[col] || null, type, ref_type: 'product', ref_id: after.id });
    return saveAll(findings, { user, entry_type: type, ref_type: 'product', ref_id: after.id, warned });
  });
  const stockAdjusted = safe((before, delta, user, note) => {
    if (!delta) return [];
    const findings = analyzeStock(before, delta, user);
    logEntry({ user, product_id: before.id, field: 'stock', old: before.stock, new: before.stock + delta, type: 'stock_adjust', ref_type: 'product', ref_id: before.id, note: note || null });
    return saveAll(findings, { user, entry_type: 'stock_adjust', ref_type: 'product', ref_id: before.id });
  });

  const agentNoteSaved = safe((before, user) => {
    const p = repo.getProduct(before.id);
    if (!p) return [];
    const n0 = String(before.agent_note || '').trim(); const n1 = String(p.agent_note || '').trim();
    if (n0 === n1) return [];
    logEntry({ user, product_id: p.id, field: 'agent_note', old: n0 || null, new: n1 || null, type: 'agent_note', ref_type: 'product', ref_id: p.id });
    return saveAll(analyzeAgentNote(p, n0, n1), { user, entry_type: 'agent_note', ref_type: 'product', ref_id: p.id });
  });

  // ---------------- checking data already saved (works like the checker) ----------------
  /** Looks through every product as it is now — cost, price, stock, stock history, batches, SKU, photo, agent note —
   *  and old purchases, and raises alerts for mistakes made before (or outside) the auditor's live checks. */
  function checkData({ days = 0, quiet = true } = {}) {
    if (!enabled()) return { purchases: 0, products: 0, alerts: [] };
    const made = [];
    const since = days ? daysAgo(days) : '0000-00-00';
    const pids = q('SELECT id FROM purchases WHERE date >= ? ORDER BY date, id').all(since).map((r) => r.id);
    for (const id of pids) made.push(...purchaseSaved(id, null, { quiet: true, scan: true }));
    const products = q('SELECT * FROM products WHERE deleted_at IS NULL').all();
    const ledger = new Map(q('SELECT product_id, balance FROM stock_moves WHERE id IN (SELECT MAX(id) FROM stock_moves GROUP BY product_id)').all().map((r) => [r.product_id, r.balance]));
    const lotsLeft = new Map(q('SELECT product_id, SUM(qty_left) AS n FROM lots GROUP BY product_id').all().map((r) => [r.product_id, r.n]));
    const photoOwner = new Map();
    const info = (p) => ({ user: null, entry_type: 'data_check', ref_type: 'product', ref_id: p.id });
    for (const p of products) {
      const out = [];
      const h = history(p.id);
      const rel = (extra) => [{ pid: p.id, name: p.name, sku: p.sku, ...extra }];
      const cur = { product_id: p.id };
      // cost price and stock exchanged
      if (h.n && p.stock > 0 && p.cost > 0 && off(p.stock, h.med) < NEAR && off(p.cost, h.med) > FAR) {
        out.push({ ...cur, category: 'exchange', field: 'cost', new_cost: p.cost, old_cost: Math.round(h.med), risk: 86, reason: `Cost price and stock look exchanged: cost is ${money(p.cost)} and stock is ${p.stock}, but this product is bought for about ${money(h.med)}. The stock number looks like the cost price.`,
          evidence: [`${h.n} purchase${h.n > 1 ? 's' : ''} checked`, `Stock ${p.stock} ≈ usual cost ${money(h.med)}`], related: rel({ cost: { entered: p.cost, usual: Math.round(h.med), fix: Math.round(h.med) }, qty: { entered: p.stock, usual: ledger.get(p.id) ?? null } }),
          fixes: [{ kind: 'product_cost', product_id: p.id, to: Math.round(h.med) }], suggest: `Cost ${money(h.med)}, then count the stock` });
      } else if (h.n && p.cost > 0 && off(p.cost, h.med) > FAR) {
        const z = zeroSlip(p.cost, h.med);
        out.push({ ...cur, category: z ? 'extra_zero' : 'wrong_cost', field: 'cost', new_cost: p.cost, old_cost: Math.round(h.med), risk: z ? 80 : 62, reason: `Cost price ${money(p.cost)} doesn't match the purchases: this product is bought for about ${money(h.med)}${z ? ` — ${z.k} times ${z.up ? 'more' : 'less'}` : ''}.`,
          evidence: [`${h.n} purchase${h.n > 1 ? 's' : ''} checked`], related: rel({ cost: { entered: p.cost, usual: Math.round(h.med), fix: Math.round(h.med) } }), fixes: [{ kind: 'product_cost', product_id: p.id, to: Math.round(h.med) }], suggest: `Cost ${money(h.med)}` });
      } else if (p.price > 0 && p.cost > p.price) {
        out.push({ ...cur, category: 'wrong_cost', field: 'cost', new_cost: p.cost, old_cost: p.price, risk: 65, reason: `Cost price ${money(p.cost)} is higher than the selling price ${money(p.price)}. Every sale loses money, or the two numbers are swapped.`,
          evidence: ['Found in saved product data'], related: rel({ cost: { entered: p.cost, usual: null }, price: { entered: p.price, usual: null } }), fixes: [], suggest: 'Check the cost and the selling price' });
      } else if (p.stock > 0 && !p.cost) {
        out.push({ ...cur, category: 'wrong_cost', field: 'cost', new_cost: 0, risk: 25, reason: `${p.stock} in stock but no cost price, so profit can't be counted.`, evidence: ['Found in saved product data'], related: rel({ cost: { entered: 0, usual: h.n ? Math.round(h.med) : null, ...(h.n ? { fix: Math.round(h.med) } : {}) } }),
          fixes: h.n ? [{ kind: 'product_cost', product_id: p.id, to: Math.round(h.med) }] : [], suggest: h.n ? `Cost ${money(h.med)}` : 'Enter the cost price' });
      }
      // stock
      if (p.stock < 0) {
        out.push({ ...cur, category: 'wrong_stock', field: 'stock', new_qty: p.stock, risk: 70, reason: `Stock is below zero (${p.stock}). More was sold than bought — a purchase may be missing.`, evidence: ['Found in saved product data'], related: rel({ qty: { entered: p.stock, usual: null } }), fixes: [], suggest: 'Add the missing purchase or count the shelf' });
      } else if (ledger.has(p.id) && ledger.get(p.id) !== p.stock) {
        const lb = ledger.get(p.id);
        out.push({ ...cur, category: 'wrong_stock', field: 'stock', new_qty: p.stock, old_qty: lb, risk: 68, reason: `Stock shows ${p.stock}, but the stock history ends at ${lb}. The number was changed without a record.`,
          evidence: ['Every stock change should be in the stock ledger'], related: rel({ qty: { entered: p.stock, usual: lb, ...(lb >= 0 ? { fix: lb } : {}) } }), fixes: lb >= 0 ? [{ kind: 'stock_ledger', product_id: p.id, to: lb }] : [], suggest: lb >= 0 ? `Stock ${lb} (as in the history), or count the shelf` : 'Count the shelf' });
      }
      if ((lotsLeft.get(p.id) || 0) > Math.max(0, p.stock)) {
        out.push({ ...cur, category: 'wrong_stock', field: 'stock', new_qty: p.stock, old_qty: lotsLeft.get(p.id), risk: 45, reason: `Batches still hold ${lotsLeft.get(p.id)}, but stock is ${p.stock}.`, evidence: ['Batch quantities and stock should match'], related: rel({ qty: { entered: p.stock, usual: lotsLeft.get(p.id) } }), fixes: [], suggest: 'Count the shelf and check the batches' });
      }
      // SKU, photo, agent note
      if (p.sku) out.push(...analyzeIdentity({ ...p, sku: '' }, p, null).filter((a) => a.category === 'wrong_sku' && a.risk >= 60)); // letters, bad check digit, wrong length
      const fp = p.image_url && ctx.photoHash ? ctx.photoHash(p.image_url) : null;
      if (fp) {
        const twin = photoOwner.get(fp);
        if (twin) {
          out.push({ ...cur, category: 'wrong_picture', field: 'image', new_text: p.image_url, risk: 55, reason: `${p.name} has the same photo as ${twin.name}. One of them may have the wrong picture.`, evidence: ['The two picture files are identical'],
            related: [...rel({ image: { entered: p.image_url, usual: null } }), { pid: twin.id, name: twin.name, sku: twin.sku, image: { entered: twin.image_url, usual: null } }], fixes: [], suggest: 'Upload the right photo' });
        } else photoOwner.set(fp, p);
      }
      if (p.agent_note) out.push(...analyzeAgentNote(p, '', String(p.agent_note).trim()));
      made.push(...saveAll(out, info(p), { quiet }));
    }
    // every other feature: orders, stock ledger, returns, lots, courier, packing, purchases, expenses, agent prices, SMS, staff, security
    const rc = recordChecks({ quiet });
    made.push(...rc.made);
    const scan = saveScan(days ? `${days} days` : 'all time', { ...rc.scanned, products: products.length, purchases: (rc.scanned.purchases || 0) }, rc.keys);
    return { purchases: pids.length, products: products.length, alerts: made, scan };
  }

  const checkEnv = (extra = {}) => ({
    q, money, po, tz, log, today: localNow().slice(0, 10), S: () => (ctx.S ? ctx.S() : {}),
    has: (t, c) => { try { const cols = q(`PRAGMA table_info(${t})`).all(); return c ? cols.some((x) => x.name === c) : cols.length > 0; } catch { return false; } },
    lotsOn: typeof ctx.feature === 'function' ? Boolean(ctx.feature('lots')) : true,
    packingOn: typeof ctx.feature === 'function' ? Boolean(ctx.feature('packing')) : true,
    agentDiscountOn: () => repo.getSettings().agent_discount_on === '1',
    ...extra,
  });
  const toAlert = (f) => ({ category: 'record_check', dedupe: `chk|${f.rule}|${f.key}`, feature: f.feature, risk: clamp(f.risk), product_id: f.product_id ?? null, field: null, related: [], records: f.records || [],
    reason: f.reason, evidence: f.evidence || [], suggest: f.suggest || '', fixes: f.fixes || [], money: f.money ?? null });
  /** Runs the record checks. Full run: alerts no longer found are closed as "No longer found"; a critical problem
   *  marked as a false alarm over 30 days ago is opened again if it is still there (never hidden for good). */
  function recordChecks({ quiet = true, onlyOrder = null, user = null } = {}) {
    if (!enabled()) return { made: [], scanned: {}, keys: [] };
    const { findings, scanned } = runChecks(checkEnv({ onlyOrder }));
    const made = []; const keys = [];
    for (const f of findings) {
      const a = toAlert(f);
      keys.push(a.dedupe);
      const old = q('SELECT id, status, risk, resolved_at, note FROM inv_alerts WHERE dedupe = ?').get(a.dedupe);
      if (old) {
        q("UPDATE inv_alerts SET last_seen = datetime('now') WHERE id = ?").run(old.id);
        if (old.status === 'gone') q("UPDATE inv_alerts SET status = 'pending', resolved_by = NULL, resolved_at = NULL, note = ? WHERE id = ?").run([old.note, `Auditor: found again on ${localNow().slice(0, 16)}.`].filter(Boolean).join('\n'), old.id);
        if (old.status === 'false_positive' && a.risk >= 80 && old.resolved_at && old.resolved_at < new Date(Date.now() - 30 * 864e5).toISOString().replace('T', ' ').slice(0, 19)) {
          q("UPDATE inv_alerts SET status = 'pending', resolved_by = NULL, resolved_at = NULL, note = ? WHERE id = ?").run([old.note, `Auditor: raised again — this critical problem is still there (marked false alarm on ${String(old.resolved_at).slice(0, 10)}).`].filter(Boolean).join('\n'), old.id);
        }
        continue;
      }
      made.push(...saveAll([a], { user: onlyOrder ? user : null, entry_type: onlyOrder ? 'order_save' : 'data_check', ref_type: f.records?.[0]?.type || null, ref_id: Number(f.records?.[0]?.id) || null }, { quiet }));
    }
    if (!onlyOrder) {
      const present = new Set(keys);
      for (const r of q("SELECT id, dedupe, note FROM inv_alerts WHERE status = 'pending' AND dedupe LIKE 'chk|%'").all()) {
        if (present.has(r.dedupe)) continue;
        q("UPDATE inv_alerts SET status = 'gone', resolved_by = 'Auditor', resolved_at = datetime('now'), note = ? WHERE id = ?").run([r.note, `Auditor: no longer found on the check of ${localNow().slice(0, 16)}.`].filter(Boolean).join('\n'), r.id);
      }
    }
    return { made, scanned, keys };
  }
  function saveScan(kind, scanned, keys) {
    const open = q("SELECT risk, feature, COALESCE(money, 0) AS money FROM inv_alerts WHERE status = 'pending'").all();
    const sev = { critical: 0, high: 0, warning: 0, info: 0 }; const byF = {};
    for (const a of open) { sev[riskLevel(a.risk)] += 1; byF[a.feature || 'products'] = byF[a.feature || 'products'] || { critical: 0, high: 0, warning: 0, info: 0, money: 0 }; byF[a.feature || 'products'][riskLevel(a.risk)] += 1; byF[a.feature || 'products'].money += a.money; }
    const id = Number(q('INSERT INTO inv_scans (kind, scanned, summary, keys) VALUES (?,?,?,?)').run(kind, JSON.stringify(scanned), JSON.stringify({ sev, byF, money: open.reduce((t, a) => t + a.money, 0) }), JSON.stringify(keys)).lastInsertRowid);
    q('DELETE FROM inv_scans WHERE id < ?').run(id - 60); // keep the last 60 checks
    return id;
  }
  // live: check each saved order (never blocks — runs after the save)
  for (const ev of ['orderCreated', 'orderEdited']) {
    if (ctx.hooks?.[ev]) ctx.hooks[ev].push((orderId, user) => { if (enabled()) { try { recordChecks({ onlyOrder: Number(orderId), quiet: false, user: user || null }); } catch (e) { log.error(e); } } });
  }

  // ---------------- before-save warning ----------------
  function precheck(body) {
    const msgs = [];
    if (body.kind === 'purchase') {
      const lines = (Array.isArray(body.items) ? body.items : []).slice(0, 200).map((it, idx) => ({ idx: idx + 1, product_id: Number(it.product_id), qty: Math.round(Number(it.qty) || 0), cost: Math.round(Number(it.cost) || 0) }))
        .filter((L) => L.product_id).map((L) => ({ ...L, product: repo.getProduct(L.product_id) })).filter((L) => L.product);
      for (const f of analyzePurchaseLines(lines, { supplierId: Number(body.supplier_id) || null })) if (f.risk >= 55) msgs.push({ risk: f.risk, text: `${f.category === 'exchange' ? '' : `${(f.related?.[0]?.name) || ''}: `}${f.reason}` });
    } else if (body.kind === 'product') {
      const before = body.id ? repo.getProduct(Number(body.id)) : null;
      const after = { ...(before || {}), id: before?.id || 0, name: body.name || before?.name || 'This product', cost: Math.round(Number(body.cost) || 0), price: Math.round(Number(body.price) || 0), ...(body.sku !== undefined ? { sku: String(body.sku).trim() } : {}) };
      for (const f of analyzeProduct(before, after, null)) if (!f.revertOf && f.risk >= 55) msgs.push({ risk: f.risk, text: f.reason });
    }
    return msgs.sort((a, b) => b.risk - a.risk).slice(0, 5).map((m) => m.text);
  }

  // ---------------- admin decisions ----------------
  function effectiveLine(lineId) {
    const it = q('SELECT * FROM purchase_items WHERE id = ?').get(lineId);
    if (!it) throw new UserError('Purchase line not found');
    const st = q('SELECT * FROM inv_line_state WHERE line_id = ?').get(lineId) || {};
    const lot = q('SELECT * FROM lots WHERE purchase_item_id = ? ORDER BY id LIMIT 1').get(lineId);
    return { it, lot, cost: st.cost ?? it.cost, qty: st.qty ?? it.qty };
  }
  function applyFix(f, alert, user) {
    const note = `Inventory alert #${alert.id}`;
    const L = (o) => logEntry({ user, type: 'auditor_fix', ref_type: 'alert', ref_id: alert.id, note, ...o });
    if (f.kind === 'agent_discount' || f.kind === 'agent_note') {
      const p = repo.getProduct(f.product_id);
      if (!p) throw new UserError('Product not found');
      if (f.kind === 'agent_discount') {
        const to = Math.round(Number(f.to));
        if (!(to > 0 && to < p.price)) throw new UserError(`Discount price must be less than the price ${money(p.price)}`);
        if (p.discount_price !== to) { q('UPDATE products SET discount_price = ? WHERE id = ?').run(to, p.id); L({ product_id: p.id, field: 'discount_price', old: p.discount_price ?? null, new: to }); }
      }
      if (f.note !== undefined || f.kind === 'agent_note') {
        const v = String((f.kind === 'agent_note' ? f.to : f.note) ?? '').trim() || null;
        if ((p.agent_note || null) !== v) { q('UPDATE products SET agent_note = ? WHERE id = ?').run(v, p.id); L({ product_id: p.id, field: 'agent_note', old: p.agent_note || null, new: v }); }
      }
      return;
    }
    if (f.kind === 'product_sku' || f.kind === 'product_image') {
      const p = repo.getProduct(f.product_id);
      if (!p) throw new UserError('Product not found');
      const v = String(f.to ?? '').trim() || null;
      if (f.kind === 'product_sku') {
        if ((p.sku || null) === v) return;
        const clash = v && q('SELECT id, name FROM products WHERE sku = ? COLLATE NOCASE AND id != ?').get(v, p.id);
        if (clash && !(f.group || []).includes(clash.id)) throw new UserError(`SKU ${v} is already used by ${clash.name}`);
        if (clash) q('UPDATE products SET sku = NULL WHERE id = ?').run(clash.id); // swapping SKUs back: its own fix gives it the right one next
        q('UPDATE products SET sku = ? WHERE id = ?').run(v, p.id);
        L({ product_id: p.id, field: 'sku', old: f.old !== undefined ? f.old : p.sku, new: v });
      } else {
        if ((p.image_url || null) === v) return;
        if (v && !/^https:\/\/\S+$/.test(v) && !/^\/uploads\/[\w.-]+$/.test(v)) throw new UserError('Bad photo address');
        q('UPDATE products SET image_url = ? WHERE id = ?').run(v, p.id);
        L({ product_id: p.id, field: 'image', old: p.image_url, new: v });
      }
      return;
    }
    const to = Math.round(Number(f.to));
    if (!Number.isFinite(to)) throw new UserError('Enter a number');
    if (f.kind === 'line_cost' || f.kind === 'line_qty') {
      const e = effectiveLine(f.line_id);
      if (f.kind === 'line_cost') {
        if (to < 0) throw new UserError('Cost cannot be negative');
        if (to === e.cost) return;
        const P = q('SELECT subtotal, total FROM purchases WHERE id = ?').get(e.it.purchase_id);
        const factor = P && P.subtotal ? P.total / P.subtotal : 1; // same landed-cost factor the purchase used
        if (e.lot) q('UPDATE lots SET cost = ? WHERE id = ?').run(Math.round(to * factor), e.lot.id);
        q("INSERT INTO inv_line_state (line_id, state, cost) VALUES (?, 'fixed', ?) ON CONFLICT(line_id) DO UPDATE SET state = 'fixed', cost = excluded.cost").run(f.line_id, to);
        repo.refreshCost(e.it.product_id);
        L({ product_id: e.it.product_id, field: 'cost', old: e.cost, new: to, txn: po(e.it.purchase_id) });
      } else {
        if (to <= 0) throw new UserError('Qty must be more than 0');
        const d = to - e.qty;
        if (!d) return;
        const prod = repo.getProduct(e.it.product_id);
        if (e.lot && e.lot.qty_left + d < 0) throw new UserError(`${prod.name}: ${e.lot.qty_in - e.lot.qty_left} pcs of this batch are already sold — can't lower the qty to ${to}`);
        if (prod.stock + d < 0) throw new UserError(`${prod.name} has only ${prod.stock} in stock — can't remove ${-d}`);
        if (e.lot) q('UPDATE lots SET qty_in = qty_in + ?, qty_left = qty_left + ? WHERE id = ?').run(d, d, e.lot.id);
        q("INSERT INTO inv_line_state (line_id, state, qty) VALUES (?, 'fixed', ?) ON CONFLICT(line_id) DO UPDATE SET state = 'fixed', qty = excluded.qty").run(f.line_id, to);
        repo.moveStock(e.it.product_id, d, 'Auditor correction', { refType: 'purchase', refId: e.it.purchase_id, note: `${po(e.it.purchase_id)} qty ${e.qty} → ${to} (${note})`, user });
        L({ product_id: e.it.product_id, field: 'qty', old: e.qty, new: to, txn: po(e.it.purchase_id) });
      }
      return;
    }
    const p = repo.getProduct(f.product_id);
    if (!p) throw new UserError('Product not found');
    if (f.kind === 'product_cost') {
      if (to < 0) throw new UserError('Cost cannot be negative');
      if (p.cost === to) return;
      q('UPDATE products SET cost = ?, untracked_cost = ? WHERE id = ?').run(to, to, p.id); // same as a typed cost on the product
      L({ product_id: p.id, field: 'cost', old: p.cost, new: to });
    } else if (f.kind === 'product_price') {
      if (to < 0) throw new UserError('Price cannot be negative');
      if (p.price === to) return;
      q('UPDATE products SET price = ? WHERE id = ?').run(to, p.id);
      L({ product_id: p.id, field: 'price', old: p.price, new: to });
    } else if (f.kind === 'stock_ledger') { // stock was changed outside the stock history: put it back to the history's balance
      if (to < 0) throw new UserError('Stock cannot be negative');
      if (p.stock === to) return;
      q('UPDATE products SET stock = ? WHERE id = ?').run(to, p.id);
      q('INSERT INTO stock_moves (product_id, delta, balance, reason, ref_type, ref_id, note, user_name) VALUES (?, 0, ?, ?, ?, ?, ?, ?)').run(p.id, to, 'Auditor correction', 'product', p.id, `Stock set back to the stock history (was ${p.stock}) — ${note}`, user?.name || null);
      repo.refreshCost?.(p.id);
      L({ product_id: p.id, field: 'stock', old: p.stock, new: to });
    } else if (f.kind === 'stock_set') {
      if (to < 0) throw new UserError('Stock cannot be negative');
      if (p.stock === to) return;
      repo.adjustStock(p.id, to - p.stock, { user, note, reason: 'Auditor correction' });
      L({ product_id: p.id, field: 'stock', old: p.stock, new: to });
    } else throw new UserError('Unknown correction');
  }
  const getAlert = (id) => { const a = q('SELECT * FROM inv_alerts WHERE id = ?').get(id); if (!a) return null; return { ...a, related: JSON.parse(a.related || '[]'), records: JSON.parse(a.records || '[]'), evidence: JSON.parse(a.evidence || '[]'), suggestion: JSON.parse(a.suggestion || '{}') }; };
  /** Manual correction form → list of fixes (only the numbers that changed). */
  function manualFixes(a, b) {
    const fixes = [];
    a.related.forEach((r, i) => {
      for (const f of ['skuv', 'notev']) {
        if (!r[f] || !b.has(`m${i}_${f}`)) continue;
        const v = String(b.get(`m${i}_${f}`) || '').trim();
        if (v === String(r[f].entered || '')) continue;
        fixes.push(f === 'skuv' ? { kind: 'product_sku', product_id: r.pid, to: v } : { kind: 'agent_note', product_id: r.pid, to: v });
      }
      for (const f of ['cost', 'qty', 'price']) {
        if (!r[f] || (f === 'price' && a.field === 'agent_note')) continue;
        const raw = b.get(`m${i}_${f}`);
        if (raw == null || String(raw).trim() === '') continue;
        const to = Math.round(Number(raw));
        if (!Number.isFinite(to)) throw new UserError('Enter numbers only');
        if (to === r[f].entered) continue;
        if (r.line_id) fixes.push({ kind: `line_${f === 'price' ? 'cost' : f}`, line_id: r.line_id, product_id: r.pid, to });
        else if (a.field === 'stock' || f === 'qty') fixes.push({ kind: 'stock_set', product_id: r.pid, to });
        else fixes.push({ kind: `product_${f}`, product_id: r.pid, to });
      }
    });
    return fixes;
  }
  function decide(id, action, b, user) {
    return tx(db, () => {
      const a = getAlert(id);
      if (!a) throw new UserError('Alert not found');
      const note = String(b.get('note') || '').trim().slice(0, 500);
      const addNote = (txt) => (txt ? [a.note, `${user.name}: ${txt}`].filter(Boolean).join('\n') : a.note);
      if (action === 'note') {
        if (!note) throw new UserError('Write a note first');
        q('UPDATE inv_alerts SET note = ? WHERE id = ?').run(addNote(note), id);
        return 'Note added';
      }
      if (a.status !== 'pending') throw new UserError('This alert was already reviewed');
      let status; let fixes = [];
      if (action === 'fix') { status = 'fixed'; fixes = a.suggestion.fixes || []; if (!fixes.length) throw new UserError('This alert has no ready fix — use Correct manually'); }
      else if (action === 'restore') { status = 'restored'; fixes = a.suggestion.restore || []; if (!fixes.length) throw new UserError('There is no previous value to restore for a purchase — use Correct manually'); }
      else if (action === 'manual') { status = 'corrected'; fixes = manualFixes(a, b); if (!fixes.length) throw new UserError('Change at least one number to correct it'); }
      else if (action === 'reject') status = 'rejected';
      else if (action === 'false_positive') status = 'false_positive';
      else throw new UserError('Unknown action');
      const skuIds = fixes.filter((f) => f.kind === 'product_sku').map((f) => f.product_id);
      for (const f of fixes) if (f.kind === 'product_sku') { f.group = skuIds; f.old = repo.getProduct(f.product_id)?.sku ?? null; }
      for (const f of fixes) applyFix(f, a, user);
      const lineIds = a.related.map((r) => r.line_id).filter(Boolean);
      if (CONFIRMED.includes(status)) for (const l of lineIds) q("INSERT INTO inv_line_state (line_id, state) VALUES (?, 'fixed') ON CONFLICT(line_id) DO UPDATE SET state = 'fixed'").run(l);
      if (status === 'false_positive') for (const l of lineIds) q("UPDATE inv_line_state SET state = 'ok' WHERE line_id = ? AND state = 'suspect' AND NOT EXISTS (SELECT 1 FROM inv_alerts x WHERE x.id != ? AND x.status = 'pending' AND x.related LIKE '%\"line_id\":' || ? || ',%')").run(l, id, l);
      q("UPDATE inv_alerts SET status = ?, resolved_by = ?, resolved_at = datetime('now'), note = ? WHERE id = ?").run(status, user.name, addNote(note), id);
      return { fixed: 'Fix applied — values corrected', restored: 'Previous values restored', corrected: 'Corrected', rejected: 'Rejected — values kept as entered', false_positive: 'Marked as a false alarm — the auditor learns from it' }[status];
    });
  }

  // ---------------- daily report ----------------
  const localNow = () => new Date(Date.now() + (Number(String(tz).match(/-?\d+(\.\d+)?/)?.[0]) || 0) * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
  function dayReport(day) {
    const rows = q(`SELECT a.*, p.name FROM inv_alerts a LEFT JOIN products p ON p.id = a.product_id WHERE date(a.created_at, ?) = ? ORDER BY a.risk DESC`).all(tz, day);
    const by = {}; for (const r of rows) by[r.category] = (by[r.category] || 0) + 1;
    const pending = q("SELECT COUNT(*) AS n FROM inv_alerts WHERE status = 'pending'").get().n;
    const staff = {}; for (const r of rows) if (r.user_name) staff[r.user_name] = (staff[r.user_name] || 0) + 1;
    const cod = q("SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(cod_collected, total - paid)), 0) AS amt FROM orders WHERE status IN ('delivered','partial_delivered') AND NOT cod_received AND total - paid > 0").get();
    const lotsOn = typeof ctx.feature === 'function' ? Boolean(ctx.feature('lots')) : true;
    const expiring = lotsOn ? q("SELECT COUNT(*) AS n FROM lots WHERE qty_left > 0 AND expiry IS NOT NULL AND expiry <= date(?, '+30 days')").get(day).n : 0;
    let priceUps = 0; try { priceUps = supplierPrices({ from: day, to: day }).increases.length; } catch { /* no purchases */ }
    const topRisky = q("SELECT a.reason, a.risk FROM inv_alerts a WHERE a.status = 'pending' ORDER BY a.risk DESC, a.id DESC LIMIT 5").all();
    return { day, rows, by, pending, staff, critical: rows.filter((r) => r.risk >= 80).length, cod, expiring, priceUps, topRisky };
  }
  const reportText = (r) => `Inventory check ${r.day}: ${r.rows.length} possible mistake${r.rows.length === 1 ? '' : 's'}${r.critical ? ` (${r.critical} critical)` : ''}. ${Object.entries(r.by).map(([k, n]) => `${CATEGORIES[k]} ${n}`).join(', ')}. Waiting for review: ${r.pending}.${r.cod?.n ? ` COD not received: ${r.cod.n} (${money(r.cod.amt)}).` : ''}${r.expiring ? ` Expiring in 30 days: ${r.expiring} batches.` : ''}${r.priceUps ? ` Supplier price up: ${r.priceUps}.` : ''}${r.rows[0] ? ` Top: ${r.rows[0].name || ''} - ${r.rows[0].reason}` : ''}`.slice(0, 480);
  async function runDaily(now = localNow()) {
    const s = settings();
    if (!enabled() || !s.daily || now.slice(11, 16) < s.dailyAt) return null;
    const day = now.slice(0, 10);
    if (repo.getSettings().auditor_daily_last === day) return null;
    repo.setSettings({ auditor_daily_last: day }); // mark first so a slow SMS can't send twice
    try { checkData({ days: 0 }); } catch (e) { log.error(e); } // full stored-data check every night, so the report includes it
    const r = dayReport(day);
    if (!r.rows.length || !ctx.notify?.sendToOwners) return null;
    return ctx.notify.sendToOwners(reportText(r), 'owner_auditor_daily');
  }
  let timer;
  ctx.hooks.start.push(() => { try { skuSweep({ force: true }); } catch (e) { log.error(e); } });
  ctx.hooks.start.push(() => { timer = setInterval(() => runDaily().catch((e) => log.error(e)), 60e3); timer.unref?.(); });
  ctx.hooks.stop.push(() => clearInterval(timer));

  // ---------------- supplier price memory ----------------
  /** Every verified purchase price by supplier: who is cheapest now for each product, and which prices went up.
   *  Lines with an open or rejected alert are left out; admin-corrected lines count with the corrected cost. */
  function supplierPrices({ from, to, search = '' } = {}) {
    const rows = q(`SELECT i.id, i.product_id, i.qty, i.cost, p.date, p.id AS purchase_id, p.supplier_id, s.name AS supplier, x.name, x.sku, st.state, st.cost AS fcost
      FROM purchase_items i JOIN purchases p ON p.id = i.purchase_id JOIN products x ON x.id = i.product_id
      LEFT JOIN suppliers s ON s.id = p.supplier_id LEFT JOIN inv_line_state st ON st.line_id = i.id
      WHERE x.deleted_at IS NULL ORDER BY p.date, p.id, i.id`).all()
      .filter((r) => r.state !== 'suspect').map((r) => ({ ...r, cost: r.state === 'fixed' && r.fcost != null ? r.fcost : r.cost })).filter((r) => r.cost > 0);
    const s0 = search.toLowerCase();
    const byP = new Map();
    for (const r of rows) {
      if (s0 && !`${r.name} ${r.sku || ''} ${r.supplier || ''}`.toLowerCase().includes(s0)) continue;
      if (!byP.has(r.product_id)) byP.set(r.product_id, []);
      byP.get(r.product_id).push(r);
    }
    const increases = []; const cheapest = []; const sup = new Map();
    const supRow = (r) => { if (!sup.has(r.supplier_id)) sup.set(r.supplier_id, { id: r.supplier_id, name: r.supplier || 'Unknown supplier', products: new Set(), lines: 0, cheapest: 0, dearest: 0, diffs: [] }); return sup.get(r.supplier_id); };
    for (const lines of byP.values()) {
      for (const r of lines) { const x = supRow(r); x.products.add(r.product_id); x.lines += 1; }
      // latest price increase in the period (compared with the purchase before it)
      for (let i = lines.length - 1; i > 0; i--) {
        const r = lines[i]; const prev = lines[i - 1];
        if ((from && r.date < from) || (to && r.date > to)) continue;
        if (r.cost > prev.cost * 1.005) {
          const prevSame = [...lines.slice(0, i)].reverse().find((x) => x.supplier_id === r.supplier_id);
          const others = lines.slice(0, i + 1).filter((x) => x.supplier_id !== r.supplier_id);
          const cheaperElse = others.length ? others.reduce((m, x) => (x.cost < m.cost ? x : m)) : null;
          increases.push({ ...r, prev, prevSame, pct: Math.round(((r.cost - prev.cost) / prev.cost) * 1000) / 10, cheaperElse: cheaperElse && cheaperElse.cost < r.cost ? cheaperElse : null });
          break;
        }
        if (r.cost < prev.cost) break; // price came down since — nothing to report
      }
      // each supplier's latest price for this product
      const latest = new Map(); for (const r of lines) latest.set(r.supplier_id, r);
      const offers = [...latest.values()].sort((a, b) => a.cost - b.cost || b.date.localeCompare(a.date));
      const last = lines[lines.length - 1];
      cheapest.push({ product_id: last.product_id, name: last.name, sku: last.sku, offers, best: offers[0], last, saving: offers.length > 1 ? last.cost - offers[0].cost : 0 });
      if (offers.length > 1) {
        const med = median(offers.map((o) => o.cost));
        supRow(offers[0]).cheapest += 1; supRow(offers[offers.length - 1]).dearest += offers[offers.length - 1].cost > offers[0].cost ? 1 : 0;
        for (const o of offers) supRow(o).diffs.push((o.cost - med) / med);
      }
    }
    increases.sort((a, b) => b.pct - a.pct);
    cheapest.sort((a, b) => b.saving - a.saving || b.offers.length - a.offers.length || a.name.localeCompare(b.name));
    const suppliers = [...sup.values()].map((x) => ({ ...x, products: x.products.size, vsAvg: x.diffs.length ? Math.round((x.diffs.reduce((t, d) => t + d, 0) / x.diffs.length) * 1000) / 10 : null }))
      .sort((a, b) => (a.vsAvg ?? 99) - (b.vsAvg ?? 99) || b.cheapest - a.cheapest);
    return { increases, cheapest, suppliers };
  }

  // ---------------- shared helpers for other modules ----------------
  const pendingCounts = () => q("SELECT COUNT(*) AS n, COALESCE(SUM(risk >= 80), 0) AS crit FROM inv_alerts WHERE status = 'pending'").get();
  /** Raise one finding from another part of the app (e.g. a bill sold far below the usual prices). */
  function raise(f, info = {}) {
    if (!enabled()) return [];
    return saveAll([{ category: f.category || 'record_check', dedupe: f.dedupe, feature: f.feature || 'orders', risk: clamp(f.risk), product_id: f.product_id ?? null, field: null, related: [], records: f.records || [],
      reason: f.reason, evidence: f.evidence || [], suggest: f.suggest || '', fixes: [], money: f.money ?? null }], { user: info.user || null, entry_type: info.entry_type || 'order_save', ref_type: f.records?.[0]?.type || null, ref_id: Number(f.records?.[0]?.id) || null }, { quiet: true });
  }
  ctx.auditor = { raise, recordChecks, skuSweep, checkData, supplierPrices, purchaseSaved, productSaved, stockAdjusted, agentNoteSaved, analyzeAgentNote, precheck, analyzePurchaseLines, analyzeProduct, analyzeStock, decide, runDaily, dayReport, reportText, history };
  ctx.auditorBanner = (user) => {
    if (!enabled() || !isAdmin(user)) return '';
    try { skuSweep(); } catch (e) { log.error(e); }
    const c = pendingCounts(); if (!c.n) return '';
    return `<a class="aud-banner ${c.crit ? 'crit' : ''}" href="/inventory/auditor">🛡 <b>Inventory auditor: ${c.n} alert${c.n === 1 ? '' : 's'} waiting for review</b>${c.crit ? ` · ${c.crit} critical` : ''} <span>Review</span></a>`;
  };
  // 🔔 bell in the top bar (when the app has one): alerts waiting for review, most serious first
  if (Array.isArray(ctx.notifications)) ctx.notifications.push((user) => {
    if (!enabled() || !isAdmin(user)) return null;
    try { skuSweep(); } catch (e) { log.error(e); }
    const c = pendingCounts(); if (!c.n) return null;
    const top = q("SELECT id, reason, risk FROM inv_alerts WHERE status = 'pending' ORDER BY risk DESC, id DESC LIMIT 8").all();
    return { key: 'auditor', title: 'Inventory auditor', icon: '🛡', count: c.n, level: riskLevel(top[0]?.risk ?? 0), href: '/inventory/auditor', tab: '/inventory/auditor',
      items: top.map((a) => ({ text: a.reason.length > 140 ? `${a.reason.slice(0, 137)}…` : a.reason, href: `/inventory/auditor?status=open#a${a.id}`, level: riskLevel(a.risk) })) };
  });
  // ✋ staff: each person is told only about their own entries; the admin sees everyone's and whether they checked it
  const MINE = '(a.user_id = ? OR (a.user_id IS NULL AND a.user_name = ?))';
  const mineArgs = (u) => [u.id ?? -1, u.name ?? ''];
  const myOpen = (u) => q(`SELECT COUNT(*) AS n, COALESCE(MAX(a.risk), 0) AS top FROM inv_alerts a WHERE ${MINE} AND a.status = 'pending' AND a.staff_seen_at IS NULL`).get(...mineArgs(u));
  ctx.auditorLink = (user) => (isAdmin(user) ? '/inventory/auditor' : '/my-checks');
  if (Array.isArray(ctx.notifications)) ctx.notifications.push((user) => {
    if (!enabled() || !user || isAdmin(user)) return null;
    const c = myOpen(user); if (!c.n) return null;
    const top = q(`SELECT a.id, a.reason, a.risk FROM inv_alerts a WHERE ${MINE} AND a.status = 'pending' AND a.staff_seen_at IS NULL ORDER BY a.risk DESC, a.id DESC LIMIT 8`).all(...mineArgs(user));
    return { key: 'my_checks', title: 'My entries to check', icon: '✋', count: c.n, level: riskLevel(c.top), href: '/my-checks', tab: '/my-checks',
      items: top.map((a) => ({ text: a.reason.length > 140 ? `${a.reason.slice(0, 137)}…` : a.reason, href: `/my-checks#m${a.id}`, level: riskLevel(a.risk) })) };
  });
  ctx.auditorAlertLine = (user) => {
    if (enabled() && user && !isAdmin(user)) {
      const c = myOpen(user);
      return c.n ? `✋ The auditor found <b>${c.n}</b> possible mistake${c.n === 1 ? '' : 's'} in your entries — <a href="/my-checks">please check</a>.` : null;
    }
    if (!enabled() || !isAdmin(user)) return null;
    try { skuSweep(); } catch (e) { log.error(e); }
    const c = pendingCounts(); if (!c.n) return null;
    return `🛡 <b>${c.n}</b> inventory alert${c.n === 1 ? '' : 's'} waiting for review${c.crit ? ` (<b>${c.crit}</b> critical)` : ''} — <a href="/inventory/auditor">open the auditor</a>.`;
  };

  // ---------------- pages ----------------
  const notOn = (req, res) => (req.method === 'GET' ? page(req, res, 'Not available', '<section class="card empty"><p>The inventory auditor is not turned on for this business.</p></section>', { status: 404 }) : json(res, 404, { error: 'The inventory auditor is not turned on' }));
  const onA = (method, path, handler, opts) => on(method, path, (req, res, params) => (enabled() ? handler(req, res, params) : notOn(req, res)), opts);
  const fmt = V.fmtDate;
  const pill = (r) => `<span class="risk risk-${riskLevel(r)}" title="Risk ${r} of 100"><b>${r}</b> ${riskLevel(r)}</span>`;
  const sel = (name, cur, opts, all) => `<select name="${name}" data-autosubmit><option value="">${all}</option>${opts.map(([v, l]) => `<option value="${esc(v)}" ${String(v) === String(cur) ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`;
  const daysAgo = (n) => localNow().slice(0, 10) === '' ? '' : new Date(Date.parse(`${localNow().slice(0, 10)}T00:00:00Z`) - n * 864e5).toISOString().slice(0, 10);
  function filtersFrom(sp) {
    const f = { from: sp.get('from') || daysAgo(29), to: sp.get('to') || daysAgo(0), staff: sp.get('staff') || '', q: (sp.get('q') || '').trim().slice(0, 80), cat: sp.get('cat') || '', risk: sp.get('risk') || '', feature: sp.get('feature') || '', status: sp.get('status') ?? 'open', seen: ['no', 'yes'].includes(sp.get('seen')) ? sp.get('seen') : '', view: sp.get('view') || 'alerts' };
    if (f.view === 'discount') f.cat = 'high_discount'; // 💸 Higher discount bills = alerts of that kind
    if (!/^\d{4}-\d\d-\d\d$/.test(f.from)) f.from = daysAgo(29);
    if (!/^\d{4}-\d\d-\d\d$/.test(f.to)) f.to = daysAgo(0);
    return f;
  }
  function alertWhere(f, { withStatus = true } = {}) {
    const w = ['date(a.created_at, ?) BETWEEN ? AND ?']; const args = [tz, f.from, f.to];
    if (f.staff) { w.push('a.user_name = ?'); args.push(f.staff); }
    if (f.cat && CATEGORIES[f.cat]) { w.push('a.category = ?'); args.push(f.cat); }
    if (f.risk) { const [lo, hi] = { critical: [80, 100], high: [50, 79], warning: [20, 49], info: [0, 19] }[f.risk] || [0, 100]; w.push('a.risk BETWEEN ? AND ?'); args.push(lo, hi); }
    if (f.feature && FEATURES[f.feature]) { w.push('a.feature = ?'); args.push(f.feature); }
    if (f.q) { w.push('(a.related LIKE ? OR p.name LIKE ? OR p.sku LIKE ?)'); args.push(`%${f.q}%`, `%${f.q}%`, `%${f.q}%`); }
    if (f.seen === 'no') w.push('a.user_name IS NOT NULL AND a.staff_seen_at IS NULL');
    else if (f.seen === 'yes') w.push('a.staff_seen_at IS NOT NULL');
    if (withStatus && f.status === 'open') w.push("a.status = 'pending'");
    else if (withStatus && f.status === 'resolved') w.push("a.status != 'pending'");
    else if (withStatus && STATUS[f.status]) { w.push('a.status = ?'); args.push(f.status); }
    return { where: w.join(' AND '), args };
  }
  const valCell = (o, kind) => {
    if (!o) return '<td class="muted">—</td>';
    const show = (v) => (v == null || v === '' ? '—' : kind === 'qty' ? esc(v) : kind === 'image' ? `<img class="aud-img" src="${esc(v)}" alt="">` : kind === 'skuv' ? `<code>${esc(v)}</code>` : kind === 'notev' ? `<span class="aud-txt">“${esc(v)}”</span>` : money(v));
    return `<td><span class="was">${show(o.usual)}</span> → <b class="${o.fix != null && o.fix !== o.entered ? 'bad' : ''}">${show(o.entered)}</b>${o.fix != null && o.fix !== o.entered ? `<br><small class="sug">suggested ${show(o.fix)}</small>` : ''}</td>`;
  };
  function alertCard(a) {
    const fields = ['cost', 'price', 'qty', 'skuv', 'image', 'notev'].filter((f) => a.related.some((r) => r[f]) && !(f === 'price' && a.field === 'agent_note' && false));
    const fieldName = { skuv: 'SKU (before → after)', image: 'Photo (before → after)', notev: 'Note for agents (before → after)', cost: a.entry_type === 'purchase' ? 'Cost (usual → entered)' : 'Cost (before → after)', price: 'Price (before → after)', qty: a.field === 'stock' ? 'Stock (before → after)' : 'Qty (usual → entered)' };
    const ref = a.category === 'record_check' ? (a.entry_type === 'order_save' ? 'Order saved' : 'Saved data check') : a.ref_type === 'purchase' ? `<a href="/purchases/${a.ref_id}">${po(a.ref_id)}</a>` : a.entry_type === 'stock_adjust' ? `<a href="/inventory/ledger?product=${a.product_id}">Stock adjustment</a>` : a.entry_type === 'agent_note' ? '<a href="/inventory/agent">Agent prices</a>' : a.entry_type === 'data_check' ? 'Saved data check' : a.entry_type === 'product_create' ? 'New product' : 'Product edit';
    const open = a.status === 'pending';
    const s = a.suggestion;
    const manual = `<details class="aud-manual"><summary class="btn ghost sm">✎ Correct manually</summary><form method="post" action="/inventory/auditor/${a.id}" class="aud-mform"><input type="hidden" name="action" value="manual">
      ${a.related.map((r, i) => `<div class="aud-mrow"><b>${esc(r.name)}</b>${fields.filter((f) => r[f] && f !== 'image' && !(f === 'price' && a.field === 'agent_note')).map((f) => (f === 'skuv' || f === 'notev'
        ? `<label>${f === 'skuv' ? 'SKU' : 'Note'} <input class="wide" name="m${i}_${f}" maxlength="300" value="${esc(r[f].fix ?? r[f].entered ?? '')}"></label>`
        : `<label>${f === 'qty' && a.field === 'stock' ? 'Stock' : f[0].toUpperCase() + f.slice(1)} <input type="number" name="m${i}_${f}" min="0" step="1" value="${esc(r[f].fix ?? r[f].entered ?? '')}"></label>`)).join('')}</div>`).join('')}
      <label class="grow">Note <input name="note" placeholder="Why (optional)"></label><button class="btn sm" data-confirm="Save these corrected numbers? Stock, batches and cost price are updated; the original entry is kept in the history.">Save correction</button></form></details>`;
    return `<article class="aud-alert lv-${riskLevel(a.risk)} ${open ? '' : 'done'}" id="a${a.id}">
  <header>${pill(a.risk)}<span class="aud-cat">${esc(a.category === 'record_check' ? (FEATURES[a.feature] || 'Record check') : CATEGORIES[a.category] || a.category)}</span><span class="aud-feat">${esc(FEATURES[a.feature] || '')}</span><span class="muted">#${a.id} · ${ref} · ${fmt(a.created_at)}${a.user_name ? ` · entered by ${esc(a.user_name)}` : ''}</span>${open ? '' : `<span class="badge st-${a.status}">${esc(STATUS[a.status] || a.status)}${a.resolved_by ? ` · ${esc(a.resolved_by)}` : ''}</span>`}</header>
  <p class="aud-reason">${esc(a.reason)}</p>
  ${a.user_name ? `<p class="aud-staff ${a.staff_seen_at ? 'seen' : 'unseen'}">${a.staff_seen_at ? `👁 <b>${esc(a.user_name)}</b> checked it on ${fmt(a.staff_seen_at)}${a.staff_note ? ` — “${esc(a.staff_note)}”` : ''}` : `✋ Sent to <b>${esc(a.user_name)}</b> — not checked by them yet`}</p>` : ''}
  ${a.related.length ? `<div class="tablewrap"><table class="aud-vals"><thead><tr><th>Product</th><th>SKU</th>${fields.map((f) => `<th>${fieldName[f]}</th>`).join('')}</tr></thead><tbody>
  ${a.related.map((r) => `<tr><td><a href="/products?edit=${r.pid}">${esc(r.name)}</a></td><td>${r.sku ? `<code>${esc(r.sku)}</code>` : '—'}</td>${fields.map((f) => valCell(r[f], f)).join('')}</tr>`).join('')}</tbody></table></div>` : ''}
  ${a.records?.length ? `<div class="tablewrap"><table class="aud-vals"><thead><tr><th>Record</th><th>Details</th></tr></thead><tbody>
  ${a.records.slice(0, 50).map((r) => `<tr><td>${r.href && String(r.href).startsWith('/') ? `<a href="${esc(r.href)}">${esc(r.label)}</a>` : esc(r.label)}</td><td>${(r.facts || []).map(([k, v]) => `<span class="aud-fact">${esc(k)}: <b>${esc(v)}</b></span>`).join(' ') || '<span class="muted">—</span>'}</td></tr>`).join('')}</tbody></table></div>${a.records.length > 50 ? `<p class="muted">…and ${a.records.length - 50} more</p>` : ''}` : ''}
  ${a.money ? `<p class="aud-money">Money at risk: <b>${money(a.money)}</b></p>` : ''}
  ${a.evidence.length ? `<ul class="aud-ev">${a.evidence.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
  ${s.text ? `<p class="aud-sug">Suggested correction: <b>${esc(s.text)}</b></p>` : ''}
  ${a.note ? `<p class="aud-note">${esc(a.note).replace(/\n/g, '<br>')}</p>` : ''}
  <div class="aud-acts">${open ? `
    ${s.fixes?.length ? `<form method="post" action="/inventory/auditor/${a.id}" class="inline"><input type="hidden" name="action" value="fix"><button class="btn sm" data-confirm="Apply the suggested correction (${esc(s.text)})? Stock, batches and cost price are updated; the original entry stays in the history.">✓ Approve fix</button></form>` : ''}
    ${s.restore?.length ? `<form method="post" action="/inventory/auditor/${a.id}" class="inline"><input type="hidden" name="action" value="restore"><button class="btn ghost sm" data-confirm="Put the previous values back?">↺ Restore previous</button></form>` : ''}
    ${fields.length ? manual : ''}
    <form method="post" action="/inventory/auditor/${a.id}" class="inline"><input type="hidden" name="action" value="reject"><button class="btn ghost sm" title="Close without changing anything">Reject</button></form>
    <details class="aud-fp"><summary class="btn ghost sm" title="The entry is correct — don't warn about this again">False alarm</summary><form method="post" action="/inventory/auditor/${a.id}" class="inline"><input type="hidden" name="action" value="false_positive"><input name="note" placeholder="Why is it correct? (helps the auditor learn)" maxlength="300"><button class="btn ghost sm">Mark false alarm</button></form></details>` : ''}
    <form method="post" action="/inventory/auditor/${a.id}" class="aud-noteform"><input type="hidden" name="action" value="note"><input name="note" placeholder="Add a note" maxlength="500" required><button class="btn ghost sm">Add note</button></form>
  </div></article>`;
  }

  /** Stored Data Check report: summary, health score per feature, findings by severity, stock reconciliation,
   *  money checks, top risks, and what changed since the previous check. */
  function healthReport(keep) {
    const scans = q('SELECT * FROM inv_scans ORDER BY id DESC LIMIT 2').all();
    const last = scans[0]; const prev = scans[1];
    if (!last) return `<section class="card empty"><p>No full check has run yet. Open <b>⚙ Alerts & scan</b> and press <b>Check now</b> — it also runs by itself every night.</p></section>`;
    const scanned = JSON.parse(last.scanned || '{}');
    const open = q("SELECT a.*, p.name AS pname FROM inv_alerts a LEFT JOIN products p ON p.id = a.product_id WHERE a.status = 'pending'").all();
    const W = { critical: 20, high: 8, warning: 3, info: 1 };
    const feats = Object.keys(FEATURES).map((k) => {
      const mine = open.filter((a) => (a.feature || 'products') === k);
      const sev = { critical: 0, high: 0, warning: 0, info: 0 }; for (const a of mine) sev[riskLevel(a.risk)] += 1;
      const records = scanned[k] || 0; const pen = Object.entries(sev).reduce((t, [l, n]) => t + W[l] * n, 0);
      const score = records || mine.length ? Math.max(0, Math.round(100 - (pen * 100) / Math.max(records + pen, 20))) : null;
      return { k, label: FEATURES[k], records, sev, money: mine.reduce((t, a) => t + (a.money || 0), 0), score, n: mine.length };
    });
    const rated = feats.filter((x) => x.score != null);
    const overall = rated.length ? Math.round(rated.reduce((t, x) => t + x.score * Math.max(1, x.records), 0) / rated.reduce((t, x) => t + Math.max(1, x.records), 0)) : 100;
    const sevAll = { critical: 0, high: 0, warning: 0, info: 0 }; for (const a of open) sevAll[riskLevel(a.risk)] += 1;
    const moneyAll = open.reduce((t, a) => t + (a.money || 0), 0);
    const scoreCls = (x) => (x >= 90 ? 'good' : x >= 70 ? 'ok' : 'bad');
    // stock reconciliation
    const ledger = new Map(q('SELECT product_id, balance FROM stock_moves WHERE id IN (SELECT MAX(id) FROM stock_moves GROUP BY product_id)').all().map((r) => [r.product_id, r.balance]));
    const lotsT = new Map(q('SELECT product_id, SUM(qty_left) AS n FROM lots GROUP BY product_id').all().map((r) => [r.product_id, r.n]));
    const recon = q('SELECT id, name, sku, stock FROM products WHERE deleted_at IS NULL').all()
      .map((p) => ({ ...p, led: ledger.has(p.id) ? ledger.get(p.id) : null, lots: lotsT.get(p.id) ?? null }))
      .filter((p) => (p.led != null && p.led !== p.stock) || (p.lots != null && p.lots > Math.max(0, p.stock)) || p.stock < 0);
    // money checks
    const cod = q(`SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(cod_collected, total - paid)), 0) AS amt, COALESCE(SUM(CASE WHEN cod_received THEN COALESCE(cod_collected, total - paid) ELSE 0 END), 0) AS got,
      COALESCE(SUM(CASE WHEN cod_received THEN 0 ELSE 1 END), 0) AS due_n FROM orders WHERE status IN ('delivered','partial_delivered')`).get();
    const sups = q(`SELECT s.id, s.name, s.opening_balance + COALESCE((SELECT SUM(total) FROM purchases WHERE supplier_id = s.id), 0) - COALESCE((SELECT SUM(amount) FROM supplier_payments WHERE supplier_id = s.id), 0) AS bal FROM suppliers s`).all();
    // top risks
    const top = (keyFn, labelFn) => { const m = new Map(); for (const a of open) { const k = keyFn(a); if (k == null) continue; const x = m.get(k) || { k, label: labelFn(a), risk: 0, n: 0 }; x.risk += a.risk; x.n += 1; m.set(k, x); } return [...m.values()].sort((a, b) => b.risk - a.risk).slice(0, 10); };
    const topP = top((a) => a.product_id, (a) => a.pname || `#${a.product_id}`);
    const topO = top((a) => { const r = JSON.parse(a.records || '[]').find((x) => x.type === 'order'); return r ? r.id : null; }, (a) => JSON.parse(a.records || '[]').find((x) => x.type === 'order')?.label);
    const topS = top((a) => a.user_name || null, (a) => a.user_name);
    // compared with the previous check
    const nowK = new Set(JSON.parse(last.keys || '[]')); const prevK = new Set(prev ? JSON.parse(prev.keys || '[]') : []);
    const newN = [...nowK].filter((k) => !prevK.has(k)).length; const fixedN = [...prevK].filter((k) => !nowK.has(k)).length; const stillN = [...nowK].filter((k) => prevK.has(k)).length;
    const recurring = q("SELECT COUNT(*) AS n FROM inv_alerts WHERE status = 'pending' AND note LIKE '%raised again%'").get().n;
    const sp2 = supplierPrices({ from: daysAgo(30), to: daysAgo(0) });
    const list = (rows, cols) => (rows.length ? `<div class="tablewrap"><table><thead><tr>${cols.map(([h, , r]) => `<th class="${r ? 'r' : ''}">${h}</th>`).join('')}</tr></thead><tbody>${rows.map((x) => `<tr>${cols.map(([, fn, r]) => `<td class="${r ? 'r' : ''}">${fn(x)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : '<p class="muted">Nothing here.</p>');
    return `<section class="card aud-health"><div class="aud-score ${scoreCls(overall)}"><b>${overall}</b><span>Data health</span></div><div>
      <h2>Data check report <small class="muted">${fmt(last.at)} · ${esc(last.kind || '')}</small></h2>
      <p>Open problems: <b>${sevAll.critical}</b> critical · <b>${sevAll.high}</b> high · <b>${sevAll.warning}</b> warning · <b>${sevAll.info}</b> info. Money at risk: <b>${money(moneyAll)}</b>. Waiting for approval: <b>${open.length}</b>${recurring ? ` · recurring critical: <b>${recurring}</b>` : ''}.</p>
      <p class="muted">Since the previous check: <b>${newN}</b> new · <b>${fixedN}</b> fixed or gone · <b>${stillN}</b> still open.</p></div></section>
    <section class="card"><h2>By feature</h2>${list(feats.filter((x) => x.records || x.n), [['Feature', (x) => `<a href="${esc(keep({ view: 'alerts', feature: x.k, status: 'open', cat: '', risk: '' }))}">${esc(x.label)}</a>`], ['Records checked', (x) => x.records, 1], ['Critical', (x) => x.sev.critical || '·', 1], ['High', (x) => x.sev.high || '·', 1], ['Warning', (x) => x.sev.warning || '·', 1], ['Info', (x) => x.sev.info || '·', 1], ['Money at risk', (x) => (x.money ? money(x.money) : '·'), 1], ['Health', (x) => (x.score == null ? '—' : `<span class="aud-pill ${scoreCls(x.score)}">${x.score}</span>`), 1]])}</section>
    <section class="card"><h2>Stock reconciliation <small class="muted">products where the numbers don't agree</small></h2>${list(recon, [['Product', (p) => `<a href="/products?edit=${p.id}">${esc(p.name)}</a>${p.sku ? ` <code>${esc(p.sku)}</code>` : ''}`], ['System stock', (p) => p.stock, 1], ['Stock ledger', (p) => (p.led ?? '—'), 1], ['Batches', (p) => (p.lots ?? '—'), 1], ['Difference', (p) => `<b class="sp-up">${p.led != null && p.led !== p.stock ? (p.stock - p.led > 0 ? '+' : '') + (p.stock - p.led) : p.lots != null && p.lots > p.stock ? `${p.lots - p.stock} in batches` : p.stock}</b>`, 1]])}</section>
    <section class="card"><h2>Money checks</h2>
      <p>COD on delivered orders: expected <b>${money(cod.amt)}</b> · received <b>${money(cod.got)}</b> · not received yet <b>${money(cod.amt - cod.got)}</b> (${cod.due_n} order${cod.due_n === 1 ? '' : 's'}).</p>
      <p>Suppliers: you owe <b>${money(sups.filter((x) => x.bal > 0).reduce((t, x) => t + x.bal, 0))}</b> to ${sups.filter((x) => x.bal > 0).length} supplier${sups.filter((x) => x.bal > 0).length === 1 ? '' : 's'}${sups.some((x) => x.bal < 0) ? `; ${sups.filter((x) => x.bal < 0).length} hold your credit (${money(-sups.filter((x) => x.bal < 0).reduce((t, x) => t + x.bal, 0))})` : ''}.</p>
      <p class="muted">Reports and P&amp;L are calculated from these same orders, purchases and expenses, so the record checks above cover them.</p></section>
    <section class="card aud-tops"><div><h3>Riskiest products</h3>${list(topP, [['Product', (x) => `<a href="/products?edit=${x.k}">${esc(x.label)}</a>`], ['Alerts', (x) => x.n, 1], ['Risk', (x) => x.risk, 1]])}</div>
      <div><h3>Riskiest orders</h3>${list(topO, [['Order', (x) => `<a href="/orders/${x.k}">${esc(x.label)}</a>`], ['Alerts', (x) => x.n, 1], ['Risk', (x) => x.risk, 1]])}</div>
      <div><h3>Mistake sources</h3>${list(topS, [['Entered by', (x) => esc(x.label)], ['Alerts', (x) => x.n, 1], ['Risk', (x) => x.risk, 1]])}</div></section>
    <section class="card"><h2>Admin: suppliers <small class="muted">last 30 days</small></h2>
      <p>${sp2.increases.length} purchase price${sp2.increases.length === 1 ? '' : 's'} went up · ${sp2.cheapest.filter((c) => c.saving > 0).length} product${sp2.cheapest.filter((c) => c.saving > 0).length === 1 ? ' is' : 's are'} cheaper from another supplier. <a href="${esc(keep({ view: 'suppliers' }))}">Open supplier prices</a></p>
      ${list(sp2.increases.slice(0, 5), [['Product', (r) => esc(r.name)], ['Supplier', (r) => esc(r.supplier || '')], ['Before', (r) => money(r.prev.cost), 1], ['Now', (r) => money(r.cost), 1], ['Change', (r) => `<span class="sp-up">+${r.pct}%</span>`, 1]])}</section>`;
  }

  onA('GET', '/inventory/auditor', (req, res) => {
    try { skuSweep({ force: true }); } catch (e) { log.error(e); } // SKU rule is checked on every product, not only edited ones
    const sp = new URL(req.url, 'http://x').searchParams;
    const f = filtersFrom(sp);
    const { where, args } = alertWhere(f, { withStatus: false });
    const all = q(`SELECT a.category, a.risk, a.status, a.field, a.feature, COALESCE(a.money, 0) AS money FROM inv_alerts a LEFT JOIN products p ON p.id = a.product_id WHERE ${where}`).all(...args);
    const checked = q(`SELECT COUNT(*) AS n FROM inv_audit_log WHERE entry_type != 'auditor_fix' AND date(at, ?) BETWEEN ? AND ? ${f.staff ? 'AND user_name = ?' : ''}`).get(tz, f.from, f.to, ...(f.staff ? [f.staff] : [])).n;
    const cnt = (fn) => all.filter(fn).length;
    const staffNames = q("SELECT DISTINCT user_name FROM inv_audit_log WHERE user_name IS NOT NULL UNION SELECT DISTINCT user_name FROM inv_alerts WHERE user_name IS NOT NULL ORDER BY 1").all().map((r) => r.user_name);
    const keep = (extra) => { const u = new URLSearchParams(); for (const [k, v] of Object.entries({ ...f, ...extra })) if (v !== '' && v != null) u.set(k, v); return `/inventory/auditor?${u}`; };
    const tile = (label, n, extra, cls = '', sub = '') => `<a class="tile ${cls}" href="${esc(keep({ view: 'alerts', ...extra }))}"><span>${label}</span><strong>${n}</strong>${sub ? `<small>${sub}</small>` : ''}</a>`;
    const s = settings();
    let main = '';
    if (f.view === 'staff') {
      const rows = q(`SELECT user_name, COUNT(*) AS checked FROM inv_audit_log WHERE entry_type != 'auditor_fix' AND user_name IS NOT NULL AND date(at, ?) BETWEEN ? AND ? GROUP BY user_name`).all(tz, f.from, f.to);
      const al = q(`SELECT user_name, COUNT(*) AS possible, COALESCE(SUM(status IN ('fixed','corrected','restored')),0) AS confirmed, COALESCE(SUM(status = 'false_positive'),0) AS fp, COALESCE(SUM(status = 'pending'),0) AS pending, COALESCE(SUM(staff_seen_at IS NOT NULL),0) AS seen, COALESCE(SUM(staff_seen_at IS NULL),0) AS unseen,
        COALESCE(SUM(category = 'exchange'),0) AS ex, COALESCE(SUM(category IN ('wrong_cost','extra_zero','price_change') AND field IN ('cost','price')),0) AS cost, COALESCE(SUM(field IN ('qty','stock')),0) AS stock
        FROM inv_alerts WHERE user_name IS NOT NULL AND date(created_at, ?) BETWEEN ? AND ? GROUP BY user_name`).all(tz, f.from, f.to);
      const by = new Map(); for (const r of rows) by.set(r.user_name, { ...r }); for (const r of al) by.set(r.user_name, { ...(by.get(r.user_name) || { user_name: r.user_name, checked: 0 }), ...r });
      const list = [...by.values()].sort((a, b) => (b.confirmed || 0) - (a.confirmed || 0) || (b.possible || 0) - (a.possible || 0));
      main = `<section class="card"><h2>Staff entries</h2><p class="muted">Possible mistakes are only flags — nothing is confirmed until an admin approves a fix. Use this to help people, not to blame them.</p>
      <div class="tablewrap"><table><thead><tr><th>Entered by</th><th class="r">Values entered</th><th class="r">Possible mistakes</th><th class="r">Confirmed mistakes</th><th class="r">False alarms</th><th class="r">Checked by staff</th><th class="r">Not checked by staff</th><th class="r">Waiting for admin review</th><th class="r">Exchanges</th><th class="r">Cost</th><th class="r">Stock / qty</th><th class="r">Accuracy</th></tr></thead><tbody>
      ${list.map((r) => `<tr><td><a href="${esc(keep({ view: 'alerts', staff: r.user_name, status: 'all' }))}">${esc(r.user_name)}</a></td><td class="r">${r.checked || 0}</td><td class="r">${r.possible || 0}</td><td class="r"><b>${r.confirmed || 0}</b></td><td class="r">${r.fp || 0}</td><td class="r">${r.seen || 0}</td><td class="r">${r.unseen ? `<a href="${esc(keep({ view: 'alerts', staff: r.user_name, status: 'all', seen: 'no' }))}"><b>${r.unseen}</b></a>` : 0}</td><td class="r">${r.pending || 0}</td><td class="r">${r.ex || 0}</td><td class="r">${r.cost || 0}</td><td class="r">${r.stock || 0}</td><td class="r">${r.checked ? `${Math.max(0, Math.round(100 - ((r.confirmed || 0) / r.checked) * 100))}%` : '—'}</td></tr>`).join('') || '<tr><td colspan="12" class="muted">No entries in this period.</td></tr>'}
      </tbody></table></div></section>`;
    } else if (f.view === 'log') {
      const w = ['date(l.at, ?) BETWEEN ? AND ?']; const a2 = [tz, f.from, f.to];
      if (f.staff) { w.push('l.user_name = ?'); a2.push(f.staff); }
      if (f.q) { w.push('(p.name LIKE ? OR p.sku LIKE ?)'); a2.push(`%${f.q}%`, `%${f.q}%`); }
      const pg = Math.max(1, Number(sp.get('page')) || 1);
      const rows = q(`SELECT l.*, p.name, p.sku FROM inv_audit_log l LEFT JOIN products p ON p.id = l.product_id WHERE ${w.join(' AND ')} ORDER BY l.id DESC LIMIT 101 OFFSET ?`).all(...a2, (pg - 1) * 100);
      const typeName = { agent_note: 'Agent note', purchase: 'Purchase', product_edit: 'Product edit', product_create: 'New product', stock_adjust: 'Stock adjustment', auditor_fix: 'Admin correction' };
      const showV = (r, v) => (v == null ? '—' : r.field === 'qty' || r.field === 'stock' ? esc(v) : r.field === 'image' ? `<img class="aud-img" src="${esc(v)}" alt="">` : ['sku', 'agent_note'].includes(r.field) ? esc(v) : money(v));
      main = `<section class="card flush"><div class="tablewrap"><table><thead><tr><th>Time</th><th>Entered by</th><th>Product</th><th>Entry</th><th>Field</th><th class="r">Old</th><th class="r">New</th><th>Transaction</th><th>Note</th></tr></thead><tbody>
      ${rows.slice(0, 100).map((r) => (TEXT_FIELDS.includes(r.field) ? { ...r, old_value: r.old_text, new_value: r.new_text } : r)).map((r) => `<tr><td class="nowrap">${fmt(r.at)}</td><td>${esc(r.user_name || '—')}</td><td>${r.product_id ? `<a href="/products?edit=${r.product_id}">${esc(r.name || `#${r.product_id}`)}</a>${r.sku ? ` <code>${esc(r.sku)}</code>` : ''}` : '—'}</td><td>${esc(typeName[r.entry_type] || r.entry_type)}</td><td>${esc(r.field)}</td><td class="r">${showV(r, r.old_value)}</td><td class="r"><b>${showV(r, r.new_value)}</b></td><td>${r.ref_type === 'purchase' ? `<a href="/purchases/${r.ref_id}">${po(r.ref_id)}</a>` : r.ref_type === 'alert' ? `<a href="${esc(keep({ view: 'alerts', status: 'all' }))}#a${r.ref_id}">Alert #${r.ref_id}</a>` : '—'}</td><td><small>${esc(r.note || '')}</small></td></tr>`).join('') || '<tr><td colspan="9" class="muted">No entries in this period.</td></tr>'}
      </tbody></table></div>${rows.length > 100 || pg > 1 ? `<div class="pager">${pg > 1 ? `<a class="btn ghost sm" href="${esc(keep({ view: 'log', page: pg - 1 }))}">← Newer</a>` : ''}${rows.length > 100 ? `<a class="btn ghost sm" href="${esc(keep({ view: 'log', page: pg + 1 }))}">Older →</a>` : ''}</div>` : ''}</section>`;
    } else if (f.view === 'health') {
      main = healthReport(keep);
    } else if (f.view === 'suppliers') {
      const sp2 = supplierPrices({ from: f.from, to: f.to, search: f.q });
      const supA = (id, name) => (id ? `<a href="/purchases/suppliers/${id}">${esc(name)}</a>` : esc(name || '—'));
      const pct = (v) => `${v > 0 ? '+' : ''}${v}%`;
      main = `<section class="card"><h2>📈 Purchase prices that went up <small class="muted">${esc(f.from)} – ${esc(f.to)}</small></h2>
      <p class="muted">The latest purchase price of each product compared with the purchase before it. Only checked prices count — entries with an open alert are left out.</p>
      ${sp2.increases.length ? `<div class="tablewrap"><table><thead><tr><th>Product</th><th>Supplier</th><th class="r">Before</th><th class="r">Now</th><th class="r">Change</th><th>Cheaper elsewhere</th></tr></thead><tbody>
      ${sp2.increases.map((r) => `<tr><td><a href="/products?edit=${r.product_id}">${esc(r.name)}</a>${r.sku ? ` <code>${esc(r.sku)}</code>` : ''}</td><td>${supA(r.supplier_id, r.supplier)}<br><small class="muted">${esc(r.date)} · <a href="/purchases/${r.purchase_id}">${po(r.purchase_id)}</a></small></td>
        <td class="r">${money(r.prev.cost)}<br><small class="muted">${r.prev.supplier_id === r.supplier_id ? 'same supplier' : supA(r.prev.supplier_id, r.prev.supplier)} · ${esc(r.prev.date)}</small></td><td class="r"><b>${money(r.cost)}</b></td><td class="r"><span class="sp-up">${pct(r.pct)}</span></td>
        <td>${r.cheaperElse ? `${supA(r.cheaperElse.supplier_id, r.cheaperElse.supplier)} ${money(r.cheaperElse.cost)} <small class="muted">(${esc(r.cheaperElse.date)})</small>` : '<span class="muted">—</span>'}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="muted">No purchase price went up in this period.</p>'}</section>
      <section class="card"><h2>🏷 Lowest price by supplier</h2><p class="muted">Each supplier's latest price for every product. The lowest is marked; “Save” is how much less you'd pay than the last purchase.</p>
      ${sp2.cheapest.length ? `<div class="tablewrap"><table><thead><tr><th>Product</th><th>Lowest</th><th class="r">Last bought</th><th class="r">Save / unit</th><th>All suppliers (latest price)</th></tr></thead><tbody>
      ${sp2.cheapest.map((c) => `<tr><td><a href="/products?edit=${c.product_id}">${esc(c.name)}</a>${c.sku ? ` <code>${esc(c.sku)}</code>` : ''}</td><td><b>${supA(c.best.supplier_id, c.best.supplier)}</b> ${money(c.best.cost)}</td>
        <td class="r">${money(c.last.cost)}<br><small class="muted">${esc(c.last.supplier || '')} · ${esc(c.last.date)}</small></td><td class="r">${c.saving > 0 ? `<b class="sp-save">${money(c.saving)}</b>` : '<span class="muted">—</span>'}</td>
        <td class="sp-offers">${c.offers.map((o, i) => `<span class="${i === 0 && c.offers.length > 1 ? 'best' : ''}">${esc(o.supplier || '—')} ${money(o.cost)} <small>${esc(o.date)}</small></span>`).join('')}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="muted">No purchases yet.</p>'}</section>
      <section class="card"><h2>🤝 Suppliers compared</h2><p class="muted">“vs average” compares each supplier's latest prices with the average of all suppliers for the same products (products bought from 2+ suppliers).</p>
      ${sp2.suppliers.length ? `<div class="tablewrap"><table><thead><tr><th>Supplier</th><th class="r">Products</th><th class="r">Purchase lines</th><th class="r">Lowest for</th><th class="r">Highest for</th><th class="r">vs average</th></tr></thead><tbody>
      ${sp2.suppliers.map((x) => `<tr><td>${supA(x.id, x.name)}</td><td class="r">${x.products}</td><td class="r">${x.lines}</td><td class="r">${x.cheapest}</td><td class="r">${x.dearest}</td><td class="r">${x.vsAvg == null ? '<span class="muted">—</span>' : `<span class="${x.vsAvg > 0 ? 'sp-up' : x.vsAvg < 0 ? 'sp-save' : ''}">${pct(x.vsAvg)}</span>`}</td></tr>`).join('')}</tbody></table></div>`
        : '<p class="muted">No suppliers yet.</p>'}</section>`;
    } else if (f.view === 'gifts' && ctx.auditorGifts) {
      const rows = ctx.auditorGifts({ from: f.from, to: f.to, staff: f.staff, q: f.q });
      main = `<section class="card"><h2>🎁 Gifts <small class="muted">${esc(f.from)} – ${esc(f.to)}</small></h2>
      <p class="muted">Products given free (price ৳0) in orders: order — which order of this customer — gifted products. No SMS is sent for gifts.</p>
      ${rows.length ? `<ul class="aud-gifts">${rows.map((r) => `<li><a href="${esc(r.href)}"><b>${esc(r.invoice)}</b></a> - <b>${esc(r.seqText)} order</b> - ${esc(r.gifts)} <small class="muted">${esc(r.date || '')}${r.by ? ` · ${esc(r.by)}` : ''}</small></li>`).join('')}</ul>`
        : '<p class="muted">No gifts in this period.</p>'}</section>`;
    } else if (f.view === 'report') {
      const day = /^\d{4}-\d\d-\d\d$/.test(sp.get('day') || '') ? sp.get('day') : daysAgo(0);
      const r = dayReport(day);
      main = `<section class="card"><form method="get" class="filters"><input type="hidden" name="view" value="report"><label>Day <input type="date" name="day" value="${esc(day)}" data-autosubmit></label></form>
      <h2>Mistake report for ${esc(day)}</h2>
      <p><b>${r.rows.length}</b> possible mistake${r.rows.length === 1 ? '' : 's'}${r.critical ? `, <b>${r.critical}</b> critical` : ''}. Waiting for review overall: <b>${r.pending}</b>.</p>
      ${Object.keys(r.by).length ? `<ul>${Object.entries(r.by).map(([k, n]) => `<li>${esc(CATEGORIES[k])}: ${n}</li>`).join('')}</ul>` : ''}
      ${Object.keys(r.staff).length ? `<p class="muted">Entries flagged by person: ${Object.entries(r.staff).map(([k, n]) => `${esc(k)} ${n}`).join(', ')}</p>` : ''}
      <p>COD not received: <b>${r.cod.n}</b> order${r.cod.n === 1 ? '' : 's'} (${money(r.cod.amt)}) · batches expiring within 30 days: <b>${r.expiring}</b></p>
      ${r.topRisky.length ? `<h3>Top unresolved</h3><ul>${r.topRisky.map((x) => `<li>${pill(x.risk)} ${esc(x.reason)}</li>`).join('')}</ul>` : ''}
      <h3>Admin: supplier prices</h3><p>${r.priceUps} purchase price${r.priceUps === 1 ? '' : 's'} went up today. <a href="/inventory/auditor?view=suppliers">Supplier prices</a></p>
      <p class="muted">SMS text sent to owners${s.daily ? ` at ${esc(s.dailyAt)} when there is something to report` : ' (daily report is off)'}:</p><pre class="aud-sms">${esc(reportText(r))}</pre></section>`;
    } else {
      const { where: w2, args: a2 } = alertWhere(f);
      const list = q(`SELECT a.id FROM inv_alerts a LEFT JOIN products p ON p.id = a.product_id WHERE ${w2} ORDER BY (a.status = 'pending') DESC, a.risk DESC, a.id DESC LIMIT 200`).all(...a2).map((r) => getAlert(r.id));
      main = list.length ? `<div class="aud-list">${list.map(alertCard).join('')}</div>`
        : `<section class="card empty"><p>${f.status === 'open' ? '✅ No alerts waiting for review. Every entry checked so far looks normal.' : 'No alerts match these filters.'}</p></section>`;
    }
    const pc = q("SELECT COUNT(*) AS n, COALESCE(MAX(risk), 0) AS top, COALESCE(SUM(risk >= 50), 0) AS serious FROM inv_alerts WHERE status = 'pending'").get();
    const todayN = q("SELECT COUNT(*) AS n FROM inv_alerts WHERE date(created_at, ?) = ?").get(tz, daysAgo(0)).n;
    let ups = 0; try { ups = supplierPrices({ from: daysAgo(6), to: daysAgo(0) }).increases.length; } catch { /* none */ }
    const hd = q("SELECT COUNT(*) AS n FROM inv_alerts WHERE status = 'pending' AND category = 'high_discount'").get().n;
    const subBadge = { discount: hd ? { n: hd, level: 'high' } : null, alerts: pc.n ? { n: pc.n, level: riskLevel(pc.top) } : null, health: pc.serious ? { n: pc.serious, level: pc.top >= 80 ? 'critical' : 'high' } : null, report: todayN ? { n: todayN, level: 'info' } : null, suppliers: ups ? { n: ups, level: 'warning' } : null };
    const body = `${V.inventoryTabs('auditor')}
<section class="card aud-head"><div><h2>🛡 Inventory auditor</h2><p class="muted">Checks every purchase, cost or price edit and stock adjustment as it is saved. It flags numbers that look mistyped — extra zeros, swapped values, costs far from what you usually pay — and never changes anything until you approve.</p></div>
<details class="aud-settings"><summary class="btn ghost sm">⚙ Alerts & scan</summary><div class="pop">
<form method="post" action="/inventory/auditor/settings"><label class="chk"><input type="checkbox" name="sms_critical" value="1" ${s.smsCritical ? 'checked' : ''}> SMS owners about critical alerts</label>
<label class="chk"><input type="checkbox" name="daily" value="1" ${s.daily ? 'checked' : ''}> Daily mistake report by SMS at <input type="time" name="daily_at" value="${esc(s.dailyAt)}"></label><button class="btn sm">Save</button><small class="muted">Uses the owner numbers in Settings → Alerts.</small></form>
<form method="post" action="/inventory/auditor/scan" class="aud-scan"><b>Check saved data for old mistakes</b><small class="muted">Every product's cost, price, stock, stock history, batches, SKU, photo and agent note, plus purchases from:</small>
<span><select name="days"><option value="90">last 90 days</option><option value="365">last year</option><option value="all">all time</option></select> <button class="btn ghost sm" data-confirm="Check saved data now? Alerts you already reviewed are not repeated.">Check now</button></span><small class="muted">Also runs by itself every day before the daily report.</small></form></div></details></section>
<div class="tiles aud-tiles">
${tile('Values checked', checked, { status: 'all' }, '', 'entries in this period')}
${tile('Suspicious', all.length, { status: 'all', cat: '', risk: '' })}
${tile('Critical', cnt((a) => a.risk >= 80), { risk: 'critical', status: 'all' }, cnt((a) => a.risk >= 80) ? 'bad' : '')}
${tile('Number exchanges', cnt((a) => a.category === 'exchange'), { cat: 'exchange', status: 'all' })}
${tile('Wrong cost', cnt((a) => ['wrong_cost', 'extra_zero', 'price_change'].includes(a.category) && ['cost', 'price'].includes(a.field)), { cat: 'wrong_cost', status: 'all' })}
${tile('Wrong stock', cnt((a) => ['qty', 'stock'].includes(a.field) && a.category !== 'exchange'), { cat: 'wrong_stock', status: 'all' })}
${tile('SKU, photo & notes', cnt((a) => ['sku', 'image', 'agent_note'].includes(a.field)), { status: 'all', cat: '' }, '', 'barcodes, pictures, agent notes')}
${tile('Resolved', cnt((a) => a.status !== 'pending'), { status: 'resolved' }, 'good')}
${tile('Pending', cnt((a) => a.status === 'pending'), { status: 'open' }, cnt((a) => a.status === 'pending') ? 'hot' : '')}
${tile('Money at risk', money(all.filter((a) => a.status === 'pending').reduce((t, a) => t + a.money, 0)), { status: 'open' }, '', 'open alerts')}
</div>
<nav class="tabs sub">${[['alerts', 'Alerts', subBadge.alerts], ['discount', '💸 Higher discount bills', subBadge.discount], ...(ctx.auditorGifts ? [['gifts', '🎁 Gifts']] : []), ['health', 'Data check report', subBadge.health], ['staff', 'Staff'], ['suppliers', 'Supplier prices', subBadge.suppliers], ['log', 'Audit log'], ['report', 'Daily report', subBadge.report]].map(([k, t, n]) => `<a href="${esc(keep({ view: k, page: '' }))}" class="${f.view === k ? 'on' : ''}">${t}${n ? `<span class="tab-badge lv-${n.level}">${n.n}</span>` : ''}</a>`).join('')}</nav>
${['report', 'health'].includes(f.view) ? '' : `<form method="get" class="filters aud-filters"><input type="hidden" name="view" value="${esc(f.view)}">
<label>From <input type="date" name="from" value="${esc(f.from)}" data-autosubmit></label><label>To <input type="date" name="to" value="${esc(f.to)}" data-autosubmit></label>
${f.view === 'suppliers' ? '' : sel('staff', f.staff, staffNames.map((n) => [n, n]), 'All staff')}
<input type="search" name="q" value="${esc(f.q)}" placeholder="${f.view === 'suppliers' ? 'Product, SKU or supplier' : f.view === 'gifts' ? 'Order, number or product' : 'Product or SKU'}">
${f.view === 'alerts' ? `${sel('cat', f.cat, Object.entries(CATEGORIES), 'All categories')}${sel('feature', f.feature, Object.entries(FEATURES), 'All features')}${sel('risk', f.risk, [['critical', 'Critical (80–100)'], ['high', 'High (50–79)'], ['warning', 'Warning (20–49)'], ['info', 'Info (0–19)']], 'Any risk')}
<select name="status" data-autosubmit>${[['open', 'Unresolved'], ['resolved', 'Resolved'], ['all', 'All']].map(([v, l]) => `<option value="${v}" ${f.status === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
${sel('seen', f.seen, [['no', 'Not checked by staff'], ['yes', 'Checked by staff']], 'Staff: any')}` : ''}
<button class="btn ghost sm">Filter</button></form>`}
${main}`;
    page(req, res, 'Inventory auditor', body, { active: 'products' });
  }, { perm: 'admin' });

  onA('GET', '/my-checks', (req, res) => {
    const u = req.user;
    const sp = new URL(req.url, 'http://x').searchParams;
    const show = ['open', 'checked', 'all'].includes(sp.get('show')) ? sp.get('show') : 'open';
    const w = { open: "AND a.status = 'pending' AND a.staff_seen_at IS NULL", checked: 'AND a.staff_seen_at IS NOT NULL', all: '' }[show];
    const list = q(`SELECT a.* FROM inv_alerts a WHERE ${MINE} AND a.created_at >= datetime('now', '-90 days') ${w} ORDER BY (a.staff_seen_at IS NULL AND a.status = 'pending') DESC, a.risk DESC, a.id DESC LIMIT 200`).all(...mineArgs(u))
      .map((a) => ({ ...a, records: JSON.parse(a.records || '[]'), suggestion: JSON.parse(a.suggestion || '{}') }));
    const n = myOpen(u).n;
    const card = (a) => `<article class="aud-alert lv-${riskLevel(a.risk)} ${a.staff_seen_at || a.status !== 'pending' ? 'done' : ''}" id="m${a.id}">
  <header>${pill(a.risk)}<span class="aud-cat">${esc(a.category === 'record_check' ? (FEATURES[a.feature] || 'Record check') : CATEGORIES[a.category] || a.category)}</span><span class="muted">#${a.id} · ${fmt(a.created_at)}</span></header>
  <p class="aud-reason">${esc(a.reason)}</p>
  ${a.suggestion.text ? `<p class="aud-sug">Suggested correction: <b>${esc(a.suggestion.text)}</b></p>` : ''}
  ${a.records.length ? `<p>${a.records.slice(0, 10).filter((r) => r.href && String(r.href).startsWith('/')).map((r) => `<a class="btn ghost sm" href="${esc(r.href)}">${esc(r.label)}</a>`).join(' ')}</p>` : ''}
  <p class="aud-staff">${a.staff_seen_at ? `👁 You checked it on ${fmt(a.staff_seen_at)}${a.staff_note ? ` — “${esc(a.staff_note)}”` : ''}` : '✋ Waiting for you to check'} · Admin: <b>${esc(a.status === 'pending' ? 'not reviewed yet' : STATUS[a.status] || a.status)}</b></p>
  ${a.staff_seen_at ? '' : `<form method="post" action="/my-checks/${a.id}" class="aud-noteform"><input name="note" maxlength="300" placeholder="What did you find? (optional, e.g. fixed it / the number is right)"><button class="btn sm">✓ I have checked</button></form>`}
</article>`;
    const tabs = [['open', `Waiting for me${n ? ` (${n})` : ''}`], ['checked', 'Checked by me'], ['all', 'All (90 days)']].map(([k, t]) => `<a href="/my-checks?show=${k}" class="${show === k ? 'on' : ''}">${t}</a>`).join('');
    const body = `<section class="card aud-head"><div><h2>✋ My entries to check</h2><p class="muted">The auditor found these possible mistakes in entries you made — wrong SKU, wrong product, cost, price or quantity, and similar. Please check each one. If it is wrong, fix it or tell your admin. Then press <b>I have checked</b>. Only you and the admin see this list, and the admin sees when you checked it.</p></div></section>
<nav class="tabs sub">${tabs}</nav>
${list.length ? `<div class="aud-list">${list.map(card).join('')}</div>` : `<section class="card empty"><p>${show === 'open' ? '✅ Nothing to check. Your entries look right.' : 'Nothing here yet.'}</p></section>`}`;
    page(req, res, 'My entries to check', body, { active: 'dash' });
  });
  onA('POST', '/my-checks/:id', async (req, res, params) => {
    const b = await formBody(req);
    const id = Number(params.id);
    const a = q(`SELECT a.id FROM inv_alerts a WHERE a.id = ? AND ${MINE}`).get(id, ...mineArgs(req.user));
    if (!a) return redirect(res, '/my-checks', { type: 'error', text: 'Alert not found' });
    q("UPDATE inv_alerts SET staff_seen_at = COALESCE(staff_seen_at, datetime('now')), staff_note = ? WHERE id = ?").run(String(b.get('note') || '').trim().slice(0, 300) || null, id);
    ctx.bellRefresh?.(req.user);
    redirect(res, `/my-checks#m${id}`, { type: 'ok', text: 'Marked as checked — your admin can see it' });
  });

  onA('POST', '/inventory/auditor/settings', async (req, res) => {
    const b = await formBody(req);
    const at = String(b.get('daily_at') || '21:00');
    repo.setSettings({ auditor_sms_critical: b.get('sms_critical') ? '1' : '0', auditor_daily: b.get('daily') ? '1' : '0', auditor_daily_at: /^\d\d:\d\d$/.test(at) ? at : '21:00' });
    redirect(res, '/inventory/auditor', { type: 'ok', text: 'Auditor alerts saved' });
  }, { perm: 'admin' });
  onA('POST', '/inventory/auditor/scan', async (req, res) => {
    const b = await formBody(req);
    const days = { 90: 90, 365: 365, all: 0 }[String(b.get('days') || '90')] ?? 90;
    const r = checkData({ days });
    const n = r.alerts.length;
    redirect(res, '/inventory/auditor', { type: n ? 'warn' : 'ok', text: `Checked ${r.purchases} purchase${r.purchases === 1 ? '' : 's'} (${days ? `last ${days} days` : 'all time'}) and ${r.products} product${r.products === 1 ? '' : 's'} — ${n ? `${n} new alert${n === 1 ? '' : 's'}` : 'nothing new found'}` });
  }, { perm: 'admin' });
  onA('POST', '/inventory/auditor/precheck', async (req, res) => {
    let body = {};
    try { body = JSON.parse((await ctx.rawBody(req)).toString() || '{}'); } catch { return json(res, 400, { error: 'Bad request' }); }
    const ok = body.kind === 'purchase' ? can(req.user, 'purchases.purchases:edit') : can(req.user, 'inventory.products:edit');
    if (!ok) return json(res, 403, { error: 'Not allowed' });
    json(res, 200, { warnings: precheck(body) });
  });
  onA('POST', '/inventory/auditor/:id', async (req, res, params) => {
    const b = await formBody(req);
    const id = Number(params.id);
    const action = String(b.get('action') || '');
    try {
      const text = decide(id, action, b, req.user);
      redirect(res, `${ctx.back(req, '/inventory/auditor')}`.replace(/#.*$/, '') + `#a${id}`, { type: 'ok', text });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      redirect(res, `${ctx.back(req, '/inventory/auditor')}`.replace(/#.*$/, '') + `#a${id}`, { type: 'error', text: e.message });
    }
  }, { perm: 'admin' });
}
