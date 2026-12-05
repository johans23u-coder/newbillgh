import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { hashPassword, sha256, newToken, ROLES, serializePerms } from './auth.js';

export const STATUSES = [
  'pending',          // new order, not yet confirmed with the customer
  'confirmed',        // customer confirmed, ready to pack
  'shipped',          // handed to Steadfast (consignment created)
  'in_transit',       // courier is working on it
  'on_hold',          // courier put it on hold
  'pending_return',   // courier cancelled / partly delivered — parcel coming back, not yet received
  'delivered',
  'partial_delivered',
  'returned',         // courier cancelled / returned to merchant
  'cancelled',        // cancelled by us before shipping
];
export const OPEN_STATUSES = ['pending', 'confirmed'];
export const COURIER_STATUSES = ['shipped', 'in_transit', 'on_hold'];
// Orders in these statuses have their products taken out of stock.
// Pending orders do NOT hold stock; confirming needs every product in stock.
export const HOLD_STATUSES = new Set(['confirmed', 'shipped', 'in_transit', 'on_hold', 'pending_return', 'delivered', 'partial_delivered']);

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS products (
  id         INTEGER PRIMARY KEY,
  name       TEXT    NOT NULL,
  sku        TEXT    UNIQUE,
  price      INTEGER NOT NULL DEFAULT 0,
  stock      INTEGER NOT NULL DEFAULT 0,
  active     INTEGER NOT NULL DEFAULT 1,
  created_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS orders (
  id               INTEGER PRIMARY KEY,
  invoice_no       TEXT    UNIQUE,
  customer_name    TEXT    NOT NULL,
  customer_phone   TEXT    NOT NULL,
  customer_address TEXT    NOT NULL,
  note             TEXT,
  subtotal         INTEGER NOT NULL DEFAULT 0,
  delivery_charge  INTEGER NOT NULL DEFAULT 0,
  discount         INTEGER NOT NULL DEFAULT 0,
  total            INTEGER NOT NULL DEFAULT 0,
  paid             INTEGER NOT NULL DEFAULT 0,
  status           TEXT    NOT NULL DEFAULT 'pending',
  stock_restored   INTEGER NOT NULL DEFAULT 0,
  consignment_id   TEXT,
  tracking_code    TEXT,
  courier_status   TEXT,
  courier_message  TEXT,
  created_at       TEXT    NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS order_items (
  id         INTEGER PRIMARY KEY,
  order_id   INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id),
  name       TEXT    NOT NULL,
  price      INTEGER NOT NULL,
  qty        INTEGER NOT NULL
);

-- New order → 📋 paste agent message: what staff did with lines that weren't understood (product spellings, labels, lines to ignore)
CREATE TABLE IF NOT EXISTS paste_learn (
  kind       TEXT    NOT NULL,
  key        TEXT    NOT NULL,
  value      TEXT    NOT NULL DEFAULT '',
  n          INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT    NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (kind, key)
);

CREATE TABLE IF NOT EXISTS order_events (
  id         INTEGER PRIMARY KEY,
  order_id   INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind       TEXT    NOT NULL,
  message    TEXT    NOT NULL,
  created_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT    PRIMARY KEY,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  name          TEXT    NOT NULL,
  username      TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT    NOT NULL,
  role          TEXT    NOT NULL DEFAULT 'staff',
  active        INTEGER NOT NULL DEFAULT 1,
  last_login_at TEXT,
  created_at    TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS customers (
  id         INTEGER PRIMARY KEY,
  phone      TEXT    NOT NULL UNIQUE,
  name       TEXT    NOT NULL,
  address    TEXT,
  note       TEXT,
  blocked    INTEGER NOT NULL DEFAULT 0,
  created_at TEXT    NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS stock_moves (
  id         INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id),
  delta      INTEGER NOT NULL,
  balance    INTEGER NOT NULL,
  reason     TEXT    NOT NULL,
  ref_type   TEXT,
  ref_id     INTEGER,
  note       TEXT,
  user_name  TEXT,
  created_at TEXT    NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_moves_product ON stock_moves(product_id, id);
-- Lots / batches: every purchase line becomes a lot (lot no. + expiry + supplier).
CREATE TABLE IF NOT EXISTS lots (
  id INTEGER PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id), lot_no TEXT, expiry TEXT,
  supplier_id INTEGER, purchase_id INTEGER, purchase_item_id INTEGER,
  qty_in INTEGER NOT NULL, qty_left INTEGER NOT NULL, cost INTEGER NOT NULL DEFAULT 0,
  received_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_lots_product ON lots(product_id, received_at, id);
-- Which order line got how many units from which lot (first in, first out).
CREATE TABLE IF NOT EXISTS lot_allocations (
  id INTEGER PRIMARY KEY, lot_id INTEGER NOT NULL REFERENCES lots(id), order_id INTEGER NOT NULL, order_item_id INTEGER NOT NULL,
  qty INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_alloc_item ON lot_allocations(order_item_id);
CREATE INDEX IF NOT EXISTS idx_alloc_lot ON lot_allocations(lot_id);
-- Returned parcels: which lot / batch the units came back from (kept forever, the allocation itself is released).
CREATE TABLE IF NOT EXISTS lot_returns (
  id INTEGER PRIMARY KEY, lot_id INTEGER, order_id INTEGER NOT NULL, order_item_id INTEGER NOT NULL, product_id INTEGER,
  qty INTEGER NOT NULL, user_name TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_lot_returns_order ON lot_returns(order_id);
CREATE INDEX IF NOT EXISTS idx_moves_created ON stock_moves(created_at);

CREATE TABLE IF NOT EXISTS sms_log (
  id         INTEGER PRIMARY KEY,
  order_id   INTEGER,
  phone      TEXT NOT NULL,
  message    TEXT NOT NULL,
  kind       TEXT NOT NULL,
  ok         INTEGER NOT NULL DEFAULT 0,
  response   TEXT,
  user_name  TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS api_keys (
  id           INTEGER PRIMARY KEY,
  name         TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  key_hint     TEXT NOT NULL,
  last_used_at TEXT,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

// Columns added after v1 — applied to existing databases automatically.
const MIGRATIONS = [
  ['products', 'cost', 'INTEGER NOT NULL DEFAULT 0'],
  ['products', 'category', 'TEXT'],
  ['orders', 'source', 'TEXT'],
  ['orders', 'delivery_zone', 'TEXT'],
  ['orders', 'internal_note', 'TEXT'],
  ['orders', 'created_by', 'TEXT'],
  ['orders', 'courier_charge', 'INTEGER'],
  ['orders', 'cod_received', 'INTEGER NOT NULL DEFAULT 0'],
  ['orders', 'cod_received_at', 'TEXT'],
  ['order_items', 'cost', 'INTEGER NOT NULL DEFAULT 0'],
  ['order_events', 'user_name', 'TEXT'],
  ['sessions', 'user_id', 'INTEGER'],
  ['orders', 'stock_held', 'INTEGER NOT NULL DEFAULT 0'],
  ['orders', 'packed_at', 'TEXT'],
  ['orders', 'packed_by', 'TEXT'],
  ['orders', 'tags', 'TEXT'],
  ['orders', 'status_tags', 'TEXT'],
  ['orders', 'printed_at', 'TEXT'],
  ['orders', 'agent_msg', 'TEXT'], // the agent message staff pasted on New order (shown on the order page)
  ['products', 'image_url', 'TEXT'],
  ['users', 'perms', 'TEXT'],
  ['users', 'phone', 'TEXT'], // staff mobile for task SMS
  ['products', 'untracked_cost', 'INTEGER'],
  ['products', 'deleted_at', 'TEXT'],
  ['orders', 'force_cancelled_at', 'TEXT'],
  ['orders', 'rider_phone', 'TEXT'], // from Steadfast tracking updates (rider assigned)
  ['orders', 'rider_at', 'TEXT'],
  ['orders', 'rider_name', 'TEXT'], // from the Steadfast merchant panel (parcel page)
  ['orders', 'shipped_at', 'TEXT'], // first time the order went to the courier (shipped or further)
  ['products', 'deleted_by', 'TEXT'],
  ['products', 'reorder_level', 'INTEGER'],
  ['order_items', 'returned_qty', 'INTEGER NOT NULL DEFAULT 0'],
  ['order_items', 'lot_key', 'TEXT'],
  ['order_items', 'gift_kind', 'TEXT'], // a ৳0 line: 'purchase' (order count gift, max 10%) or 'contest' (contest prize, no limit)
  ['products', 'checked_at', 'TEXT'], // NULL = newly added, not checked yet (Inventory → Products → New added) // batch chosen for this line ("lot no|expiry"); NULL = oldest first
  ['orders', 'cod_collected', 'INTEGER'],
  ['orders', 'return_received_at', 'TEXT'],
  ['customers', 'old_orders', 'INTEGER'], // imported history from the old system
  ['customers', 'old_amount', 'INTEGER'],
  ['customers', 'imported_at', 'TEXT'],
  ['orders', 'courier_checked_at', 'TEXT'], // last time the status was asked from Steadfast (polling goes oldest first)
  ['orders', 'ship_unscanned', 'INTEGER'], // marked shipped by hand without the packing scan
  ['orders', 'packed_method', 'TEXT'], // 'scan' = every product scanned at Packing · 'quick' = only the invoice / parcel ID scanned
  ['products', 'favorite', 'INTEGER'], // ★ shown first in the "Click to add products" list
  ['orders', 'prebook_date', 'TEXT'], // pre book: customer's date (yyyy-mm-dd)
  ['orders', 'prebook_kind', 'TEXT'], // 'dispatch' or 'receive'
  ['orders', 'prebook_confirmed_at', 'TEXT'], // customer confirmed the pre book date (staff clicked "Customer confirmed")
  ['orders', 'prebook_confirmed_by', 'TEXT'],
];

// Orders that can go through the packing station.
export const PACKABLE_STATUSES = ['pending', 'confirmed', 'shipped']; // a packed pending order shows in the Packed tab

const INDEXES = `
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders(customer_phone);
CREATE INDEX IF NOT EXISTS idx_orders_cid ON orders(consignment_id);
CREATE INDEX IF NOT EXISTS idx_orders_created ON orders(created_at);
CREATE INDEX IF NOT EXISTS idx_items_order ON order_items(order_id);
CREATE INDEX IF NOT EXISTS idx_events_order ON order_events(order_id);
`;

export const PRODUCT_SORTS = {
  price_asc: 'price ASC, name', price_desc: 'price DESC, name',
  stock_asc: 'stock ASC, name', stock_desc: 'stock DESC, name',
  cost_asc: 'cost ASC, name', cost_desc: 'cost DESC, name',
  name_asc: 'name COLLATE NOCASE ASC', name_desc: 'name COLLATE NOCASE DESC',
  disc_asc: '(discount_price IS NULL), discount_price ASC, name', disc_desc: '(discount_price IS NULL), discount_price DESC, name', // agent discount; products without one last
};

// perms: form values ['orders.list:view', 'orders.list:edit', …] → 'orders.list:edit,…' ('-' = nothing); not an array → role defaults
const cleanPerms = (perms) => (Array.isArray(perms) ? serializePerms(perms) : null);

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  const added = new Set();
  for (const [table, col, ddl] of MIGRATIONS) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    if (!cols.includes(col)) { db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`); added.add(`${table}.${col}`); }
  }
  if (added.has('orders.stock_held')) migrateStockHolding(db);
  if (added.has('products.checked_at')) db.exec("UPDATE products SET checked_at = datetime('now')"); // products from before count as checked
  db.exec(INDEXES);
  backfillLedger(db);
  db.exec('DELETE FROM sessions WHERE user_id IS NULL'); // v1 sessions had no user
  // Backfill customers from existing orders (no-op once done)
  db.exec(`INSERT OR IGNORE INTO customers (phone, name, address)
    SELECT customer_phone, customer_name, customer_address FROM orders o
    WHERE id = (SELECT MAX(id) FROM orders WHERE customer_phone = o.customer_phone)`);
  return db;
}

/**
 * One-time move to "stock is taken on confirm": older versions took stock when an order was
 * created. Mark which orders currently hold stock, then give back the stock that pending orders hold.
 */
function migrateStockHolding(db) {
  tx(db, () => {
    db.exec('UPDATE orders SET stock_held = CASE WHEN stock_restored = 0 THEN 1 ELSE 0 END');
    const pending = db.prepare("SELECT id, invoice_no FROM orders WHERE status = 'pending' AND stock_held = 1").all();
    for (const o of pending) {
      for (const it of db.prepare('SELECT product_id, qty FROM order_items WHERE order_id = ? AND product_id IS NOT NULL').all(o.id)) {
        db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(it.qty, it.product_id);
      }
      db.prepare('UPDATE orders SET stock_held = 0 WHERE id = ?').run(o.id);
      db.prepare("INSERT INTO order_events (order_id, kind, message) VALUES (?, 'stock', 'Stock released: pending orders no longer hold stock (taken when confirmed)')").run(o.id);
    }
  });
}

/**
 * One-time fix: the stock ledger was added after orders already took stock on confirm. Orders confirmed
 * before that, and stock that existed before that, have no ledger lines — so the ledger, best sellers and
 * "not moving" were wrong. Add the missing "Order confirmed" lines and an opening balance per product,
 * dated before the product's first real ledger line, so the ledger adds up to the actual stock.
 * Stock itself is never changed.
 */
export const BEFORE_LEDGER = 'Order confirmed (before stock ledger)';
export const OPENING_BEFORE = 'Opening stock (before stock ledger)';
function backfillLedger(db) {
  if (db.prepare("SELECT value FROM settings WHERE key = 'ledger_backfill_v1'").get()) return;
  tx(db, () => {
    const firstMove = db.prepare('SELECT * FROM stock_moves WHERE product_id = ? ORDER BY id LIMIT 1');
    const logged = db.prepare("SELECT COALESCE(SUM(delta),0) AS n FROM stock_moves WHERE ref_type = 'order' AND ref_id = ? AND product_id = ?");
    const ins = db.prepare('INSERT INTO stock_moves (product_id, delta, balance, reason, ref_type, ref_id, note, user_name, created_at) VALUES (?,?,?,?,?,?,?,?,?)');
    const minus1s = (t) => db.prepare("SELECT datetime(?, '-1 second') AS t").get(t).t;
    const missing = new Map(); // product_id -> [{ order, units }]
    const lines = db.prepare(`SELECT o.id, o.invoice_no, o.created_at, o.stock_held, i.product_id, SUM(i.qty - i.returned_qty) AS held
      FROM orders o JOIN order_items i ON i.order_id = o.id WHERE i.product_id IS NOT NULL
      AND (o.stock_held = 1 OR EXISTS (SELECT 1 FROM stock_moves m WHERE m.ref_type = 'order' AND m.ref_id = o.id))
      GROUP BY o.id, i.product_id ORDER BY o.created_at, o.id`).all();
    for (const l of lines) {
      const expected = l.stock_held ? -l.held : 0; // net effect this order should have had on stock
      const gap = expected - logged.get(l.id, l.product_id).n;
      if (gap < 0) { if (!missing.has(l.product_id)) missing.set(l.product_id, []); missing.get(l.product_id).push({ o: l, units: gap }); }
    }
    for (const p of db.prepare('SELECT id, stock, created_at FROM products').all()) {
      const first = firstMove.get(p.id);
      const startStock = first ? first.balance - first.delta : p.stock; // stock right before the first real line
      const gaps = missing.get(p.id) || [];
      const opening = startStock - gaps.reduce((a, g) => a + g.units, 0);
      if (!gaps.length && !opening) continue;
      const limit = first ? minus1s(first.created_at) : db.prepare("SELECT datetime('now') AS t").get().t;
      const when = (t) => (t && t < limit ? t : limit);
      let bal = opening;
      if (opening) ins.run(p.id, opening, bal, OPENING_BEFORE, 'product', p.id, null, null, minus1s(when(gaps[0]?.o.created_at || p.created_at)));
      for (const g of gaps) { bal += g.units; ins.run(p.id, g.units, bal, BEFORE_LEDGER, 'order', g.o.id, g.o.invoice_no, null, when(g.o.created_at)); }
    }
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('ledger_backfill_v1', datetime('now'))").run();
  });
}

export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Bangladeshi mobile numbers: returns 11-digit 01XXXXXXXXX or null. */
/** Small CSV parser: commas or tabs, "quoted, values" and "" inside quotes. */
export function parseCsv(text) {
  const t = text.replace(/^\uFEFF/, '');
  const first = t.split('\n')[0];
  const sep = (first.match(/\t/g) || []).length > (first.match(/,/g) || []).length ? '\t' : ',';
  const rows = []; let row = []; let cell = ''; let quoted = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (quoted) {
      if (ch === '"' && t[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === sep) { row.push(cell); cell = ''; } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && t[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// Bangla digits ০-৯ → 0-9
/** 1 → "1st", 2 → "2nd", 11 → "11th", 23 → "23rd" */
export const ordinal = (n) => { const v = n % 100; return `${n}${v >= 11 && v <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`; };
export const enDigits = (v) => String(v ?? '').replace(/[\u09E6-\u09EF]/g, (d) => String(d.charCodeAt(0) - 0x09E6));
export function normalizePhone(raw) {
  let p = enDigits(raw).replace(/[^\d]/g, '');
  if (p.startsWith('880')) p = p.slice(2);
  else if (p.startsWith('88') && p.length === 13) p = p.slice(2);
  return /^01[3-9]\d{8}$/.test(p) ? p : null;
}

export class UserError extends Error {}

const toInt = (v) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? n : 0;
};
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
/** Expiry "yyyy-mm-00" means only the month is printed: it's good until the last day of that month. */
export const expEnd = (e) => {
  const s = String(e || '');
  if (!isDate(s)) return '9999-12-31'; // typed as written on the box (e.g. 123456): not read as a date, never "expired"
  if (!/^\d{4}-\d{2}-00$/.test(s)) return s;
  const [y, m] = s.split('-').map(Number);
  return `${s.slice(0, 8)}${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};

/**
 * @param db  DatabaseSync
 * @param opts { settings: () => effective settings object, tz: '+6 hours' }
 */
const COURIER_SIDE = ['shipped', 'in_transit', 'on_hold', 'pending_return', 'delivered', 'partial_delivered', 'returned'];
export function createRepo(db, opts) {
  const q = (sql) => db.prepare(sql);
  const S = () => opts.settings();
  const tz = opts.tz || '+0 hours';

  const addEvent = (orderId, kind, message, userName = null) =>
    q('INSERT INTO order_events (order_id, kind, message, user_name) VALUES (?, ?, ?, ?)').run(orderId, kind, message, userName);

  const dateFilter = (from, to, where, args, col = 'o.created_at') => {
    if (isDate(from)) { where.push(`date(${col}, ?) >= ?`); args.push(tz, from); }
    if (isDate(to)) { where.push(`date(${col}, ?) <= ?`); args.push(tz, to); }
  };

  /**
   * Validate items [{product_id|sku, qty}]. Merges repeated products.
   * With `check`, also requires enough stock; `credit` = stock this order already holds (when editing).
   */
  /** Default selling price: the agents' discount price while discounts are switched on for agents, else the price. */
  function listPrice(p) {
    const on = q("SELECT value FROM settings WHERE key = 'agent_discount_on'").get()?.value === '1';
    return on && p.discount_price > 0 && p.discount_price < p.price ? p.discount_price : p.price;
  }
  function resolveItems(items, { check = false, credit = new Map(), prices = false } = {}) {
    const merged = new Map();
    for (const i of items || []) {
      const qty = toInt(i.qty);
      if (qty <= 0) continue;
      let p = null;
      if (i.product_id) p = repo.getProduct(Number(i.product_id));
      else if (i.sku) p = repo.getProductBySku(String(i.sku));
      else continue;
      if (!p) throw new UserError(`Product ${i.sku ? `SKU "${i.sku}"` : `#${i.product_id}`} not found`);
      if (p.deleted_at) throw new UserError(`${p.name} was deleted — restore it in Inventory → Products → Deleted to sell it again`);
      const prev = merged.get(p.id);
      const list = listPrice(p);
      const typed = prices && i.price !== undefined && i.price !== null && String(i.price).trim() !== '' ? toInt(i.price) : null; // staff may change the selling price
      if (typed !== null && typed < 0) throw new UserError(`${p.name}: price can't be negative`);
      const price = prev ? prev.price : (typed ?? list);
      merged.set(p.id, { p, qty: (prev?.qty || 0) + qty, key: prev?.key || cleanKey(i.lot_key), list, price, gift: price === 0 ? (prev?.gift === 'contest' || i.gift_kind === 'contest' ? 'contest' : 'purchase') : null });
    }
    if (!merged.size) throw new UserError('Add at least one product');
    let subtotal = 0;
    const lines = [...merged.values()];
    const short = [];
    for (const { p, qty } of lines) {
      const available = p.stock + (credit.get(p.id) || 0);
      if (check && available < qty) short.push({ name: p.name, have: Math.max(0, available), need: qty });
      subtotal += lines.find((l) => l.p === p).price * qty;
    }
    if (short.length) throw new UserError(shortageText(short));
    return { lines, subtotal };
  }

  function validateCustomer(d) {
    const customer_name = String(d.customer_name || '').trim();
    const customer_address = String(d.customer_address || '').trim();
    const phone = normalizePhone(d.customer_phone);
    if (!customer_name) throw new UserError('Customer name is required');
    if (!phone) throw new UserError('Enter a valid Bangladeshi mobile number (01XXXXXXXXX)');
    if (!customer_address) throw new UserError('Delivery address is required');
    if (customer_address.length < 10) throw new UserError('Delivery address looks too short — add area and thana');
    return { customer_name, customer_address, phone };
  }

  function money(d, subtotal) {
    const s = S();
    const zone = ['inside', 'suburban', 'outside'].includes(d.delivery_zone) ? d.delivery_zone : null;
    let dc = d.delivery_charge;
    if (dc === undefined || dc === null || dc === '') dc = zone === 'outside' ? s.deliveryOutside : zone === 'suburban' ? s.deliverySuburban : s.deliveryInside;
    dc = Math.max(0, toInt(dc));
    const disc = Math.max(0, toInt(d.discount));
    if (disc > subtotal + dc) throw new UserError('Discount is larger than the order value');
    const total = subtotal + dc - disc;
    const paid = Math.min(Math.max(0, toInt(d.paid)), total);
    return { zone, dc, disc, total, paid };
  }

  function upsertCustomer(phone, name, address) {
    q(`INSERT INTO customers (phone, name, address) VALUES (?, ?, ?)
       ON CONFLICT(phone) DO UPDATE SET name = excluded.name, address = excluded.address`).run(phone, name, address);
  }

  /** Every stock change goes through here so the stock ledger is complete. */
  // ---------------- lots (FIFO) ----------------
  // A batch is "lot no|expiry". Older stock without a lot, and lots with neither, are the "no batch" batch.
  const NO_BATCH = '|';
  const batchKey = (l) => `${l.lot_no || ''}|${l.expiry || ''}`;
  const cleanKey = (k) => { const s = String(k ?? '').trim(); return s.includes('|') && s.length <= 120 ? s : null; };
  const batchLabel = (key) => {
    const [lot, exp] = String(key || '|').split('|');
    return [lot ? `Lot ${lot}` : '', exp ? `Exp ${exp}` : ''].filter(Boolean).join(' · ') || 'No batch (older stock)';
  };
  const backText = (back, n) => {
    const lots = back.map((b) => ({ ...q('SELECT lot_no, expiry FROM lots WHERE id = ?').get(b.lot_id), n: b.n }));
    const rest = n - lots.reduce((t, x) => t + x.n, 0);
    const parts = lots.map((x) => `${batchLabel(batchKey(x))}${lots.length > 1 || rest ? ` ×${x.n}` : ''}`);
    if (rest > 0 && lots.length) parts.push(`no batch ×${rest}`);
    return parts.length ? ` (back to ${parts.join(', ')})` : '';
  };
  // Stock that came in without a lot (opening stock, older stock, manual + adjustments) is "untracked"
  // and treated as the oldest stock. untracked = product.stock − SUM(lots.qty_left).
  const lotsLeft = (productId) => q('SELECT COALESCE(SUM(qty_left),0) AS n FROM lots WHERE product_id = ?').get(productId).n;
  const fifoLots = (productId) => q('SELECT * FROM lots WHERE product_id = ? AND qty_left > 0 ORDER BY received_at, id').all(productId);
  /** Plan which lots `qty` units would come from (no writes). */
  function planLots(productId, qty, key = null, { strict = false } = {}) {
    const stock = q('SELECT stock FROM products WHERE id = ?').get(productId)?.stock ?? 0;
    let untracked = Math.max(0, stock - lotsLeft(productId));
    const plan = [];
    if (!key) { // oldest first
      let need = qty - Math.min(qty, untracked);
      for (const l of fifoLots(productId)) {
        if (need <= 0) break;
        const n = Math.min(need, l.qty_left);
        plan.push({ lot: l, n }); need -= n;
      }
      return plan;
    }
    // a chosen batch first; with strict, nothing else
    let need = qty;
    const take = (l) => { const n = Math.min(need, l.qty_left); if (n > 0) { plan.push({ lot: l, n }); need -= n; } };
    const lots = fifoLots(productId);
    if (key === NO_BATCH) { const n = Math.min(need, untracked); untracked -= n; need -= n; }
    for (const l of lots) if (need > 0 && batchKey(l) === key) take(l);
    if (need > 0 && !strict) {
      const n = Math.min(need, untracked); need -= n;
      for (const l of lots) if (need > 0 && batchKey(l) !== key) take(l);
    }
    plan.short = need;
    return plan;
  }
  /**
   * Batches (lot no. + expiry) a product has in stock, oldest first. Units an order already holds
   * count as available to that order (packing, editing). Older stock without a lot is one batch.
   */
  function batchesFor(productId, orderId = null) {
    const stock = q('SELECT stock FROM products WHERE id = ?').get(productId)?.stock ?? 0;
    const lots = q('SELECT * FROM lots WHERE product_id = ? ORDER BY received_at, id').all(productId);
    const own = new Map(); let ownUntracked = 0;
    const o = orderId ? q('SELECT stock_held FROM orders WHERE id = ?').get(orderId) : null;
    if (o?.stock_held) {
      for (const it of q('SELECT id, qty, returned_qty FROM order_items WHERE order_id = ? AND product_id = ?').all(orderId, productId)) {
        let fromLots = 0;
        for (const a of q('SELECT lot_id, SUM(qty) AS n FROM lot_allocations WHERE order_item_id = ? GROUP BY lot_id').all(it.id)) { own.set(a.lot_id, (own.get(a.lot_id) || 0) + a.n); fromLots += a.n; }
        ownUntracked += Math.max(0, it.qty - (it.returned_qty || 0) - fromLots);
      }
    }
    const today = new Date().toISOString().slice(0, 10);
    const groups = new Map();
    const add = (key, lot_no, expiry, n) => {
      if (n <= 0) return;
      const g = groups.get(key) || { key, lot_no, expiry, qty: 0, expired: Boolean(expiry && expEnd(expiry) < today) };
      g.qty += n; groups.set(key, g);
    };
    add(NO_BATCH, null, null, Math.max(0, stock - lots.reduce((t, l) => t + l.qty_left, 0)) + ownUntracked);
    for (const l of lots) add(batchKey(l), l.lot_no || null, l.expiry || null, l.qty_left + (own.get(l.id) || 0));
    return [...groups.values()];
  }
  /**
   * Re-book an order line on the batches actually packed: parts = [{ key, n }].
   * Stock doesn't change, only which lots the units came from (so returns go back to the right batch).
   */
  function rebookItem(it, parts) {
    const units = it.qty - (it.returned_qty || 0);
    if (parts.reduce((t, x) => t + x.n, 0) !== units) throw new UserError(`${it.name}: choose a batch for every unit`);
    q('UPDATE products SET stock = stock + ? WHERE id = ?').run(units, it.product_id); // as if back on the shelf
    releaseLots(it.id, units);
    for (const { key, n } of parts) {
      const plan = planLots(it.product_id, n, key, { strict: true });
      if (plan.short > 0) throw new UserError(`${it.name}: ${batchLabel(key)} has only ${n - plan.short} left, not ${n}`);
      for (const { lot, n: m } of plan) {
        q('UPDATE lots SET qty_left = qty_left - ? WHERE id = ?').run(m, lot.id);
        q('INSERT INTO lot_allocations (lot_id, order_id, order_item_id, qty) VALUES (?,?,?,?)').run(lot.id, it.order_id, it.id, m);
      }
      q('UPDATE products SET stock = stock - ? WHERE id = ?').run(n, it.product_id);
    }
    // the line keeps its average cost; only the batches change
    q('UPDATE order_items SET lot_key = ? WHERE id = ?').run(parts.length === 1 ? parts[0].key : it.lot_key, it.id);
  }
  // ---------------- cost price (weighted average) ----------------
  // Cost of stock without a lot (older stock): frozen the first time lots change the product's cost.
  const untrackedCost = (p) => (p.untracked_cost ?? p.cost ?? 0);
  /** FIFO cost price = cost of the units that will be sold next: older stock without a lot first, then the oldest lot.
   *  With no stock left it is the latest purchase cost, so a new purchase sets the cost when the shelf is empty. */
  function fifoCost(productId) {
    const p = q('SELECT stock, cost, untracked_cost FROM products WHERE id = ?').get(productId);
    if (!p) return 0;
    if (Math.max(0, p.stock) - lotsLeft(productId) > 0) return untrackedCost(p);
    const head = fifoLots(productId)[0];
    if (head) return head.cost;
    const latest = q('SELECT cost FROM lots WHERE product_id = ? ORDER BY received_at DESC, id DESC LIMIT 1').get(productId);
    return latest ? latest.cost : p.cost;
  }
  /** Cost price is a weighted average (see averageIn), so nothing to recalculate here; kept so older callers still work. */
  function refreshCost(productId) {
    const p = q('SELECT cost, untracked_cost FROM products WHERE id = ?').get(productId);
    if (!p) return;
    if (p.untracked_cost === null || p.untracked_cost === undefined) q('UPDATE products SET untracked_cost = cost WHERE id = ?').run(productId);
  }
  /** Weighted average cost: (stock on hand × old cost + new qty × new cost) ÷ (stock on hand + new qty).
   *  stockBefore = stock just before these units came in. With no stock on hand the new cost is the cost. */
  function averageIn(productId, stockBefore, qty, unitCost) {
    const p = q('SELECT cost FROM products WHERE id = ?').get(productId);
    if (!p || !(qty > 0)) return;
    const old = Math.max(0, toInt(stockBefore));
    const c = Math.max(0, Math.round((old * (p.cost || 0) + qty * (unitCost || 0)) / (old + qty)));
    q('UPDATE products SET cost = ?, untracked_cost = ? WHERE id = ?').run(c, c, productId);
  }
  /** Take the average back out when units that came in are removed again (purchase deleted). */
  function averageOut(productId, qty, unitCost) {
    const p = q('SELECT cost, stock FROM products WHERE id = ?').get(productId);
    if (!p || !(qty > 0)) return;
    const left = Math.max(0, p.stock) - qty;
    if (left <= 0) return; // shelf empty afterwards: keep the last cost
    const c = Math.max(0, Math.round((Math.max(0, p.stock) * (p.cost || 0) - qty * (unitCost || 0)) / left));
    q('UPDATE products SET cost = ?, untracked_cost = ? WHERE id = ?').run(c, c, productId);
  }
  /** Take units for an order line from lots, first in first out, and cost the line at the average cost price. Call before the stock leaves. */
  function allocateLots(orderId, itemId, productId, qty, key = null) {
    const p = q('SELECT cost FROM products WHERE id = ?').get(productId);
    for (const { lot, n } of planLots(productId, qty, key)) { // batches still go oldest first (expiry / lot no.)
      q('UPDATE lots SET qty_left = qty_left - ? WHERE id = ?').run(n, lot.id);
      q('INSERT INTO lot_allocations (lot_id, order_id, order_item_id, qty) VALUES (?,?,?,?)').run(lot.id, orderId, itemId, n);
    }
    if (qty > 0) q('UPDATE order_items SET cost = ? WHERE id = ?').run(p?.cost || 0, itemId); // costed at the average cost price
  }
  /** Units of an order line coming back (cancel, edit, return): put them back into the lots they came from, newest lot first. */
  function releaseLots(itemId, qty) {
    let left = qty;
    const back = [];
    for (const a of q('SELECT * FROM lot_allocations WHERE order_item_id = ? ORDER BY lot_id DESC, id DESC').all(itemId)) {
      if (left <= 0) break;
      const n = Math.min(left, a.qty);
      q('UPDATE lots SET qty_left = qty_left + ? WHERE id = ?').run(n, a.lot_id);
      if (n === a.qty) q('DELETE FROM lot_allocations WHERE id = ?').run(a.id); else q('UPDATE lot_allocations SET qty = qty - ? WHERE id = ?').run(n, a.id);
      back.push({ lot_id: a.lot_id, n });
      left -= n;
    }
    return back;
  }
  /** After stock goes down outside an order (damage, count correction): lots can never hold more than the stock. */
  function trimLots(productId) {
    const stock = Math.max(0, q('SELECT stock FROM products WHERE id = ?').get(productId)?.stock ?? 0);
    let excess = lotsLeft(productId) - stock;
    for (const l of excess > 0 ? fifoLots(productId) : []) {
      if (excess <= 0) break;
      const n = Math.min(excess, l.qty_left);
      q('UPDATE lots SET qty_left = qty_left - ? WHERE id = ?').run(n, l.id); excess -= n;
    }
  }
  /** Lots shown on invoice/courier for an order line: real allocations, or the FIFO plan while not yet confirmed. */
  function itemLots(it, held) {
    if (!it.product_id) return [];
    const rows = q(`SELECT l.lot_no, l.expiry, SUM(a.qty) AS qty FROM lot_allocations a JOIN lots l ON l.id = a.lot_id
      WHERE a.order_item_id = ? GROUP BY l.id ORDER BY l.received_at, l.id`).all(it.id);
    if (rows.length || held) return rows.filter((r) => r.lot_no || r.expiry);
    return planLots(it.product_id, it.qty, it.lot_key).map(({ lot, n }) => ({ lot_no: lot.lot_no, expiry: lot.expiry, qty: n })).filter((r) => r.lot_no || r.expiry);
  }

  function moveStock(productId, delta, reason, { refType = null, refId = null, note = null, user = null } = {}) {
    delta = toInt(delta);
    if (!productId || !delta) return;
    q('UPDATE products SET stock = stock + ? WHERE id = ?').run(delta, productId);
    if (delta < 0 && refType !== 'order') trimLots(productId);
    const { stock } = q('SELECT stock FROM products WHERE id = ?').get(productId) || { stock: 0 };
    q('INSERT INTO stock_moves (product_id, delta, balance, reason, ref_type, ref_id, note, user_name) VALUES (?,?,?,?,?,?,?,?)')
      .run(productId, delta, stock, reason, refType, refId, note, user?.name || (typeof user === 'string' ? user : null));
    refreshCost(productId);
  }

  /** Put back (+1) or take out (-1) the units an order holds (ordered minus already returned). */
  // Packing a pending order takes its products out of stock (like confirming). Packed products are physically there,
  // so a shortage doesn't stop packing — stock goes negative and the order history says so.
  function takeOnPack(id, user) {
    const o = q('SELECT id, status, stock_held FROM orders WHERE id = ?').get(id);
    if (!o || o.status !== 'pending' || o.stock_held) return;
    const short = shortages(id);
    restock(id, -1, 'Order packed', user);
    q('UPDATE orders SET stock_held = 1 WHERE id = ?').run(id);
    addEvent(id, 'stock', `Stock taken — order packed${short.length ? ` (stock went negative: ${shortageText(short)})` : ''}`, user?.name);
  }
  /** A pending order takes its products from stock as soon as every product has enough (on create, after an edit, when a purchase arrives).
   *  If something is short it waits (Need stock) and takes the stock later — when the purchase arrives or at packing. */
  function takeIfAvailable(id, user, why = 'Order created') {
    const o = q('SELECT id, status, stock_held FROM orders WHERE id = ?').get(id);
    if (!o || o.status !== 'pending' || o.stock_held || shortages(id).length) return false;
    if (!q('SELECT 1 FROM order_items WHERE order_id = ? AND product_id IS NOT NULL LIMIT 1').get(id)) return false;
    restock(id, -1, why, user);
    q('UPDATE orders SET stock_held = 1 WHERE id = ?').run(id);
    addEvent(id, 'stock', `Stock taken — ${why[0].toLowerCase()}${why.slice(1)}`, user?.name);
    return true;
  }
  function releaseOnUnpack(id, user, why = 'Packing undone') {
    const o = q('SELECT id, status, stock_held FROM orders WHERE id = ?').get(id);
    if (!o || o.status !== 'pending' || !o.stock_held) return;
    restock(id, +1, why, user);
    q('UPDATE orders SET stock_held = 0 WHERE id = ?').run(id);
    addEvent(id, 'stock', `Stock back — ${why.toLowerCase()}`, user?.name);
  }
  function restock(orderId, sign, reason = null, user = null) {
    const inv = q('SELECT invoice_no FROM orders WHERE id = ?').get(orderId)?.invoice_no;
    for (const it of q('SELECT * FROM order_items WHERE order_id = ?').all(orderId)) {
      const units = it.qty - (it.returned_qty || 0);
      if (it.product_id && units > 0) { if (sign < 0) allocateLots(orderId, it.id, it.product_id, units, it.lot_key); else releaseLots(it.id, units); }
      if (it.product_id && units > 0) moveStock(it.product_id, sign * units, reason || (sign > 0 ? 'Order released' : 'Order confirmed'), { refType: 'order', refId: orderId, note: inv, user });
    }
  }

  /** Products in this order that don't have enough stock right now (ignores stock the order already holds). */
  function shortages(orderId) {
    const o = q('SELECT stock_held FROM orders WHERE id = ?').get(orderId);
    if (!o || o.stock_held) return [];
    return q(`SELECT i.name, MAX(p.stock) AS have, SUM(i.qty) AS need FROM order_items i JOIN products p ON p.id = i.product_id
      WHERE i.order_id = ? GROUP BY i.product_id HAVING SUM(i.qty) > MAX(p.stock)`).all(orderId)
      .map((r) => ({ name: r.name, have: Math.max(0, r.have), need: r.need }));
  }

  const repo = {
    // ================= products =================
    listProducts({ includeInactive = true, search = '', sort = '', deleted = false } = {}) {
      const where = [];
      const args = [];
      // deleted: false = live products only (default), true = only deleted ones, 'all' = both
      if (deleted === true) where.push('deleted_at IS NOT NULL'); else if (deleted !== 'all') where.push('deleted_at IS NULL');
      if (!includeInactive) where.push('active = 1');
      if (search) { where.push('(name LIKE ? OR sku LIKE ? OR category LIKE ?)'); args.push(`%${search}%`, `%${search}%`, `%${search}%`); }
      // pending qty: one pass over the (few) pending orders instead of one search per product
      return q(`SELECT p.*, COALESCE(pq.n, 0) AS pending_qty
        FROM products p LEFT JOIN (SELECT i.product_id, SUM(i.qty) AS n FROM orders o JOIN order_items i ON i.order_id = o.id WHERE o.status = 'pending' AND o.stock_held = 0 GROUP BY i.product_id) pq ON pq.product_id = p.id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${PRODUCT_SORTS[sort] || 'active DESC, category, name'}`).all(...args);
    },
    getProduct(id) { return q('SELECT * FROM products WHERE id = ?').get(id); },
    /** Delete = hide everywhere; orders, stock ledger, lots and purchases keep their history. Can be restored. */
    deleteProduct(id, user = null) {
      return tx(db, () => {
        const p = q('SELECT * FROM products WHERE id = ?').get(id);
        if (!p) throw new UserError('Product not found');
        if (p.deleted_at) throw new UserError(`${p.name} is already deleted`);
        const open = q(`SELECT o.invoice_no FROM order_items i JOIN orders o ON o.id = i.order_id
          WHERE i.product_id = ? AND o.status IN ('pending','confirmed','shipped','in_transit','on_hold','pending_return') GROUP BY o.id ORDER BY o.id LIMIT 5`).all(id);
        if (open.length) throw new UserError(`Can’t delete ${p.name}: it’s in open orders (${open.map((o) => o.invoice_no).join(', ')}). Finish or cancel them first.`);
        q("UPDATE products SET deleted_at = datetime('now'), deleted_by = ?, active = 0 WHERE id = ?").run(user?.name || null, id);
        q('INSERT INTO stock_moves (product_id, delta, balance, reason, ref_type, ref_id, note, user_name) VALUES (?,0,?,?,?,?,?,?)')
          .run(id, p.stock, 'Product deleted', 'product', id, p.stock ? `${p.stock} still in stock` : null, user?.name || null);
        return p;
      });
    },
    /** Deactivate / activate: inactive products can't be added to new orders and don't show on the agent list. */
    setProductActive(id, active, user = null) {
      const p = q('SELECT * FROM products WHERE id = ?').get(id);
      if (!p || p.deleted_at) throw new UserError('Product not found');
      if (Boolean(p.active) === Boolean(active)) return false;
      q('UPDATE products SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
      q('INSERT INTO stock_moves (product_id, delta, balance, reason, ref_type, ref_id, note, user_name) VALUES (?,0,?,?,?,?,?,?)')
        .run(id, p.stock, active ? 'Product activated' : 'Product deactivated', 'product', id, null, user?.name || null);
      return true;
    },
    /** Make every inactive (not deleted) product active again. */
    showHiddenProducts() { return Number(q('UPDATE products SET active = 1 WHERE active = 0 AND deleted_at IS NULL').run().changes); },
    restoreProduct(id, user = null) {
      return tx(db, () => {
        const p = q('SELECT * FROM products WHERE id = ?').get(id);
        if (!p?.deleted_at) throw new UserError('Product not found in deleted products');
        q('UPDATE products SET deleted_at = NULL, deleted_by = NULL, active = 1 WHERE id = ?').run(id);
        q('INSERT INTO stock_moves (product_id, delta, balance, reason, ref_type, ref_id, note, user_name) VALUES (?,0,?,?,?,?,?,?)')
          .run(id, p.stock, 'Product restored', 'product', id, null, user?.name || null);
        return p;
      });
    },
    getProductBySku(sku) { return q('SELECT * FROM products WHERE sku = ? COLLATE NOCASE').get(sku); },
    saveProduct({ id, name, sku, price, cost, stock, category, active, image_url, reorder_level }, user = null) {
      name = String(name || '').trim();
      if (!name) throw new UserError('Product name is required');
      sku = String(sku || '').trim() || null;
      category = String(category || '').trim() || null;
      price = toInt(price); cost = toInt(cost); stock = toInt(stock);
      if (price < 0 || cost < 0) throw new UserError('Price and cost cannot be negative');
      // stock can be minus (orders taken while short): price / cost / name can still be saved — only a typed minus stock is refused
      if (stock < 0 && !(id && q('SELECT stock FROM products WHERE id = ?').get(id)?.stock === stock)) throw new UserError('Stock cannot be negative');
      active = active ? 1 : 0;
      image_url = String(image_url || '').trim() || null;
      if (image_url && !/^https:\/\/\S+$/.test(image_url) && !/^\/uploads\/[\w.-]+$/.test(image_url)) throw new UserError('Image URL must start with https://');
      if (sku) {
        const clash = q('SELECT id, name, deleted_at FROM products WHERE sku = ? COLLATE NOCASE AND id != ?').get(sku, id || 0);
        if (clash?.deleted_at) throw new UserError(`SKU ${sku} belongs to the deleted product “${clash.name}” — restore it instead (Products → Deleted)`);
        if (clash) throw new UserError(`SKU "${sku}" is already used by another product`);
      }
      try {
        const rl = reorder_level === undefined || reorder_level === null || reorder_level === '' ? null : Math.max(0, toInt(reorder_level));
        if (id) {
          const old = q('SELECT stock FROM products WHERE id = ?').get(id);
          const before = q('SELECT cost FROM products WHERE id = ?').get(id);
          q('UPDATE products SET name=?, sku=?, price=?, cost=?, category=?, active=?, image_url=?, reorder_level=? WHERE id=?').run(name, sku, price, cost, category, active, image_url, rl, id);
          if (before && before.cost !== cost) q('UPDATE products SET untracked_cost = ? WHERE id = ?').run(cost, id); // a typed cost is the cost of stock without a lot
          if (old && old.stock !== stock) moveStock(Number(id), stock - old.stock, 'Stock count corrected', { refType: 'product', refId: Number(id), user });
          return Number(id);
        }
        const nid = Number(q('INSERT INTO products (name, sku, price, cost, stock, category, active, image_url, reorder_level) VALUES (?,?,?,?,0,?,?,?,?)').run(name, sku, price, cost, category, active, image_url, rl).lastInsertRowid);
        if (stock) moveStock(nid, stock, 'Opening stock', { refType: 'product', refId: nid, user });
        return nid;
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) throw new UserError(`SKU "${sku}" is already used by another product`);
        throw e;
      }
    },
    adjustStock(id, delta, { note = null, user = null, reason = 'Manual adjustment' } = {}) {
      const p = repo.getProduct(id);
      if (!p) throw new UserError('Product not found');
      if (p.stock + toInt(delta) < 0) throw new UserError(`${p.name} has only ${p.stock} in stock — can’t remove ${-toInt(delta)}`);
      moveStock(Number(id), toInt(delta), reason, { refType: 'product', refId: Number(id), note: note ? String(note).slice(0, 200) : null, user });
    },
    productCategories() {
      return q("SELECT DISTINCT category FROM products WHERE category IS NOT NULL AND category != '' ORDER BY category").all().map((r) => r.category);
    },

    // ================= customers =================
    getCustomer(id) { return q('SELECT * FROM customers WHERE id = ?').get(id); },
    getCustomerByPhone(phone) {
      const p = normalizePhone(phone);
      return p ? q('SELECT * FROM customers WHERE phone = ?').get(p) : null;
    },
    customerStats(phone) {
      const r = q(`SELECT COUNT(*) AS orders,
        COALESCE(SUM(status = 'delivered' OR status = 'partial_delivered'), 0) AS delivered,
        COALESCE(SUM(status = 'returned'), 0) AS returned,
        COALESCE(SUM(status = 'cancelled'), 0) AS cancelled,
        COALESCE(SUM(CASE WHEN status IN ('delivered','partial_delivered') THEN total ELSE 0 END), 0) AS spent,
        MAX(created_at) AS last_order_at
        FROM orders WHERE customer_phone = ?`).get(phone);
      const finished = r.delivered + r.returned;
      r.returnRate = finished ? Math.round((r.returned / finished) * 100) : 0;
      r.risk = finished >= 2 && r.returnRate >= 50 ? 'high' : r.returned > 0 ? 'medium' : 'low';
      return r;
    },
    listCustomers({ search = '', filter = '', limit = 50, offset = 0 } = {}) {
      const where = [];
      const args = [];
      if (search) { where.push('(c.name LIKE ? OR c.phone LIKE ? OR c.address LIKE ?)'); args.push(`%${search}%`, `%${search}%`, `%${search}%`); }
      if (filter === 'blocked') where.push('c.blocked = 1');
      const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const having = filter === 'returners' ? 'HAVING returned > 0' : filter === 'repeat' ? 'HAVING orders > 1' : '';
      const base = `SELECT c.*, COUNT(o.id) AS orders,
          COALESCE(SUM(o.status IN ('delivered','partial_delivered')),0) AS delivered,
          COALESCE(SUM(o.status = 'returned'),0) AS returned,
          COALESCE(SUM(CASE WHEN o.status IN ('delivered','partial_delivered') THEN o.total ELSE 0 END),0) AS spent,
          MAX(o.created_at) AS last_order_at
        FROM customers c LEFT JOIN orders o ON o.customer_phone = c.phone ${w} GROUP BY c.id ${having}`;
      const rows = q(`${base} ORDER BY last_order_at DESC NULLS LAST, c.id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
      const { n } = q(`SELECT COUNT(*) AS n FROM (${base})`).get(...args);
      return { rows, total: n };
    },
    updateCustomer(id, { name, address, note, blocked }) {
      const c = repo.getCustomer(id);
      if (!c) throw new UserError('Customer not found');
      name = String(name ?? c.name).trim() || c.name;
      q('UPDATE customers SET name = ?, address = ?, note = ?, blocked = ? WHERE id = ?')
        .run(name, String(address ?? c.address ?? '').trim() || null, String(note ?? '').trim() || null, blocked ? 1 : 0, id);
    },
    customerOrders(phone) { return q('SELECT * FROM orders WHERE customer_phone = ? ORDER BY id DESC LIMIT 100').all(phone); },
    /** Which order of this customer: imported old orders + their orders here (not cancelled) up to this one. */
    customerSeq(phone, orderId = null) {
      const old = q('SELECT old_orders FROM customers WHERE phone = ?').get(phone)?.old_orders || 0;
      const n = orderId
        ? q("SELECT COUNT(*) AS n FROM orders WHERE customer_phone = ? AND status != 'cancelled' AND id <= ?").get(phone, orderId).n
        : q("SELECT COUNT(*) AS n FROM orders WHERE customer_phone = ? AND status != 'cancelled'").get(phone).n + 1; // the next (new) order
      return old + n;
    },
    /** Steadfast tracking text that says a rider was assigned: keep the rider's number for the order. */
    noteRider(id, message) {
      const msg = String(message || '');
      if (!/rider|delivery\s*man|deliveryman|রাইডার|ডেলিভারি\s*ম্যান/i.test(msg)) return false;
      const o = q('SELECT customer_phone FROM orders WHERE id = ?').get(id);
      if (!o) return false;
      const nums = [...msg.replace(/(\d)[\s-]+(?=\d)/g, '$1').matchAll(/(?:\+?88)?(01[3-9]\d{8})(?!\d)/g)].map((m) => m[1]).filter((n) => n !== o.customer_phone);
      q("UPDATE orders SET rider_at = COALESCE(rider_at, datetime('now')), rider_phone = COALESCE(?, rider_phone) WHERE id = ?").run(nums[0] || null, id);
      return true;
    },
    /** Rider read from the Steadfast parcel page. */
    setRider(id, { name = '', phone = '' } = {}) {
      if (!phone && !name) return;
      q("UPDATE orders SET rider_at = COALESCE(rider_at, datetime('now')), rider_phone = COALESCE(?, rider_phone), rider_name = COALESCE(?, rider_name) WHERE id = ?").run(phone || null, String(name || '').slice(0, 80) || null, id);
    },
    /** Parcels with the courier (not finished) of this number whose rider number we don't have yet. */
    ridersMissing(phone, limit = 3) {
      return q("SELECT id, consignment_id FROM orders WHERE customer_phone = ? AND consignment_id IS NOT NULL AND rider_phone IS NULL AND status IN ('shipped','in_transit','on_hold') ORDER BY id DESC LIMIT ?").all(phone, limit);
    },
    /** For agents' delivery risk check: how many orders this number has with us and where the last ones are. */
    customerTrack(phone, limit = 5) {
      // before the courier: Preparing (Pending section) / Packed (Packed section); from Shipped on: the same status as the
      // staff Orders page (Shipped, In transit, …) with the courier's own status under it, plus the rider
      const courierText = (cs) => { const t = String(cs || '').replace(/_/g, ' ').trim(); return t ? t[0].toUpperCase() + t.slice(1) : ''; };
      const tone = (st) => (['delivered', 'partial_delivered'].includes(st) ? 'ok' : ['returned', 'pending_return', 'cancelled'].includes(st) ? 'x' : 'go');
      const STAFF = { shipped: 'Shipped', in_transit: 'In transit', on_hold: 'On hold', pending_return: 'Pending return', delivered: 'Delivered', partial_delivered: 'Partial', returned: 'Returned' };
      const label = (o) => {
        if (!COURIER_SIDE.includes(o.status)) return o.status === 'cancelled' ? ['Cancelled', 'x'] : o.packed_at ? ['Packed', 'wait'] : ['Preparing', 'wait'];
        return [STAFF[o.status], tone(o.status)];
      };
      const cu = q('SELECT old_orders, old_amount FROM customers WHERE phone = ?').get(phone) || {};
      const old = cu.old_orders || 0;
      const here = q("SELECT COUNT(*) AS n FROM orders WHERE customer_phone = ? AND status != 'cancelled'").get(phone).n;
      // date: when it went to the courier once shipped (older orders: from the status history), before that the order date
      const orders = q(`SELECT id, invoice_no, status, packed_at, courier_status, rider_phone, rider_name, rider_at, total, paid,
        (SELECT e.message FROM order_events e WHERE e.order_id = orders.id AND e.kind = 'courier' AND e.message LIKE '%Rider Note:%' ORDER BY e.id DESC LIMIT 1) AS rider_note_ev,
        (SELECT e.created_at FROM order_events e WHERE e.order_id = orders.id AND e.kind = 'courier' AND e.message LIKE '%Rider Note:%' ORDER BY e.id DESC LIMIT 1) AS rider_note_at,
        date(COALESCE(shipped_at, CASE WHEN status IN ('${COURIER_SIDE.join("','")}') THEN (SELECT MIN(e.created_at) FROM order_events e WHERE e.order_id = orders.id AND e.kind = 'status'
          AND (e.message LIKE '%→ shipped%' OR e.message LIKE '%→ in_transit%' OR e.message LIKE '%→ on_hold%' OR e.message LIKE '%→ delivered%' OR e.message LIKE '%→ partial_delivered%')) END, created_at), ?) AS day,
        status IN ('${COURIER_SIDE.join("','")}') AS shipped
        FROM orders WHERE customer_phone = ? ORDER BY id DESC LIMIT ?`).all(tz, phone, limit)
        .map((o) => { const [text, tone] = label(o); return { invoice: o.invoice_no, date: o.day, shipped: !!o.shipped, cod: Math.max(0, (o.total || 0) - (o.paid || 0)), status: text, tone, courier: COURIER_SIDE.includes(o.status) ? courierText(o.courier_status) : '', rider: o.rider_at && !['delivered', 'partial_delivered', 'returned', 'cancelled'].includes(o.status) ? (o.rider_phone || '') : null, riderName: o.rider_name || '', riderNote: COURIER_SIDE.includes(o.status) && o.rider_note_ev ? o.rider_note_ev.replace(/^.*?Rider Note:\s*/, '').replace(/^"|"$/g, '').trim() : '', riderNoteAt: o.rider_note_at ? new Date(Date.parse(`${String(o.rider_note_at).replace(' ', 'T')}Z`) + (parseFloat(tz) || 0) * 3600e3).toISOString().slice(0, 16).replace('T', ' ') : '' }; });
      const h = q(`SELECT COALESCE(SUM(status IN ('delivered','partial_delivered')), 0) AS delivered, COALESCE(SUM(status = 'cancelled'), 0) AS cancelled,
        COALESCE(SUM(status = 'returned'), 0) AS returned FROM orders WHERE customer_phone = ?`).get(phone);
      return { count: old + here, old, oldAmount: cu.old_amount || 0, delivered: h.delivered, cancelled: h.cancelled, returned: h.returned, orders };
    },
    /** The open (not yet shipped) order of a number, if any — a second one can't be created. */
    pendingOrderFor(phone, exceptId = null) {
      return q("SELECT id, invoice_no FROM orders WHERE customer_phone = ? AND status IN ('pending','confirmed') AND id != ? ORDER BY id DESC LIMIT 1").get(phone, exceptId || 0) || null;
    },
    /** 🎁 Orders with free products (price ৳0) for the auditor's Gifts tab: order — customer's order count — gifted products. */
    giftLog({ from, to, staff = '', q: search = '' } = {}) {
      const w = ["o.status != 'cancelled'", 'date(o.created_at, ?) BETWEEN ? AND ?']; const args = [tz, from, to];
      if (staff) { w.push('o.created_by = ?'); args.push(staff); }
      if (search) { w.push('(o.invoice_no LIKE ? OR o.customer_phone LIKE ? OR i.name LIKE ?)'); args.push(`%${search}%`, `%${search}%`, `%${search}%`); }
      return q(`SELECT o.id, o.invoice_no, o.customer_phone, o.created_by, date(o.created_at, ?) AS day, group_concat(i.name || ' ×' || i.qty || CASE WHEN i.gift_kind = 'contest' THEN ' (🏆 contest)' ELSE '' END, ', ') AS gifts, SUM(i.cost * i.qty) AS gift_cost
        FROM orders o JOIN order_items i ON i.order_id = o.id AND i.price = 0 AND i.product_id IS NOT NULL
        WHERE ${w.join(' AND ')} GROUP BY o.id ORDER BY o.id DESC LIMIT 500`).all(tz, ...args)
        .map((r) => { const seq = repo.customerSeq(r.customer_phone, r.id); return { id: r.id, href: `/orders/${r.id}`, invoice: r.invoice_no, seq, seqText: ordinal(seq), gifts: `${r.gifts} · cost ৳${(r.gift_cost || 0).toLocaleString('en-IN')}`, date: r.day, by: r.created_by }; });
    },
    /** Last orders of a number for the New order page (newest first). */
    customerHistory(phone, limit = 10) {
      return q('SELECT id, invoice_no, status, packed_at, total, created_at FROM orders WHERE customer_phone = ? ORDER BY id DESC LIMIT ?').all(phone, limit);
    },
    /**
     * Import old customers from CSV text: Name, number, order count, total amount (a header row is optional;
     * with a header the columns can be in any order). The same number again updates the old history (not added twice).
     */
    importCustomers(text) {
      const rows = parseCsv(String(text || ''));
      if (!rows.length) throw new UserError('The file is empty');
      let col = { name: 0, phone: 1, orders: 2, amount: 3 };
      let start = 0;
      const head = rows[0].map((h) => h.trim().toLowerCase());
      if (!normalizePhone(rows[0][1]) && head.some((h) => /name|number|phone|mobile/.test(h))) {
        const find = (re, d) => { const i = head.findIndex((h) => re.test(h)); return i < 0 ? d : i; };
        col = { name: find(/name/, 0), phone: find(/number|phone|mobile/, 1), orders: find(/order|count|qty/, 2), amount: find(/amount|total|spent|taka|tk/, 3) };
        if (col.orders === col.phone) col.orders = 2;
        start = 1;
      }
      const num = (v) => { const n = Number(enDigits(v).replace(/[^\d.]/g, '')); return Number.isFinite(n) ? Math.round(n) : 0; };
      let added = 0; let updated = 0;
      const skipped = [];
      tx(db, () => {
        for (let i = start; i < rows.length; i++) {
          const r = rows[i];
          if (!r.some((x) => x.trim())) continue;
          const phone = normalizePhone(r[col.phone]);
          if (!phone) { skipped.push(i + 1); continue; }
          const name = String(r[col.name] || '').trim().slice(0, 120) || phone;
          const orders = num(r[col.orders]); const amount = num(r[col.amount]);
          const c = q('SELECT id, name FROM customers WHERE phone = ?').get(phone);
          if (c) {
            q("UPDATE customers SET old_orders = ?, old_amount = ?, imported_at = datetime('now'), name = CASE WHEN name = '' OR name = phone THEN ? ELSE name END WHERE id = ?").run(orders, amount, name, c.id);
            updated++;
          } else {
            q("INSERT INTO customers (phone, name, old_orders, old_amount, imported_at) VALUES (?,?,?,?,datetime('now'))").run(phone, name, orders, amount);
            added++;
          }
        }
      });
      return { added, updated, skipped };
    },

    // ================= orders =================
    createOrder(d, user = null) {
      const pb = prebookInput(d, daysAgo(0, tz));
      const { customer_name, customer_address, phone } = validateCustomer(d);
      const existing = q('SELECT blocked FROM customers WHERE phone = ?').get(phone);
      if (existing?.blocked && !d.allow_blocked) throw new UserError('This customer is blocked. Tick "Create anyway" to override.');
      const s = S();
      const source = String(d.source || '').trim().slice(0, 40) || null;

      return tx(db, () => {
        const { lines, subtotal } = resolveItems(d.items, { prices: Boolean(d.prices_from_form) });
        const m = money(d, subtotal);
        const id = Number(q(`INSERT INTO orders (customer_name, customer_phone, customer_address, note, internal_note, source, delivery_zone,
            subtotal, delivery_charge, discount, total, paid, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(customer_name, phone, customer_address, String(d.note || '').trim().slice(0, 200) || null, String(d.internal_note || '').trim() || null,
            source, m.zone, subtotal, m.dc, m.disc, m.total, m.paid, user?.name || d.created_by || null).lastInsertRowid);
        q('UPDATE orders SET invoice_no = ? WHERE id = ?').run(`${s.invoicePrefix}${String(id).padStart(5, '0')}`, id);
        if (pb.date) q('UPDATE orders SET prebook_date = ?, prebook_kind = ? WHERE id = ?').run(pb.date, pb.kind, id);
        for (const { p, qty, key, price, gift } of lines) {
          q('INSERT INTO order_items (order_id, product_id, name, price, cost, qty, lot_key, gift_kind) VALUES (?,?,?,?,?,?,?,?)').run(id, p.id, p.name, price, p.cost || 0, qty, key, gift);
        }
        upsertCustomer(phone, customer_name, customer_address);
        addEvent(id, 'created', `Order created${source ? ` from ${source}` : ''} — total ৳${m.total}`, user?.name);
        if (pb.date) addEvent(id, 'prebook', `Pre book: ${pb.kind} on ${pb.date}`, user?.name);
        takeIfAvailable(id, user, 'Order created'); // short → waits in Need stock and takes stock later
        return id;
      });
    },

    updateOrder(id, d, user = null) {
      const o = q('SELECT * FROM orders WHERE id = ?').get(id);
      if (!o) throw new UserError('Order not found');
      if (o.status !== 'pending' && (o.consignment_id || !OPEN_STATUSES.includes(o.status))) throw new UserError('Only pending orders, or confirmed orders not with the courier, can be edited');
      const { customer_name, customer_address, phone } = validateCustomer(d);
      const pb = prebookInput(d, o.prebook_date && o.prebook_date < daysAgo(0, tz) ? o.prebook_date : daysAgo(0, tz));
      return tx(db, () => {
        // a packed pending order holds stock: give it back for the edit, take it again below if it stays packed
        const packedHeld = o.status === 'pending' && Boolean(o.stock_held);
        if (packedHeld) { restock(id, +1, 'Order edited (packed items back)', user); q('UPDATE orders SET stock_held = 0 WHERE id = ?').run(id); }
        let held = Boolean(o.stock_held) && !packedHeld;
        const credit = new Map();
        if (held) {
          for (const it of q('SELECT * FROM order_items WHERE order_id = ?').all(id)) {
            if (it.product_id) credit.set(it.product_id, (credit.get(it.product_id) || 0) + it.qty);
          }
        }
        // not enough stock for the edited products: the bill is still saved — the order goes back to Pending and waits for stock
        let backToPending = null;
        let r;
        try { r = resolveItems(d.items, { check: held, credit, prices: Boolean(d.prices_from_form) }); } catch (e) {
          if (!held || !/^not enough stock/.test(e.message)) throw e;
          r = resolveItems(d.items, { check: false, prices: Boolean(d.prices_from_form) }); backToPending = e.message;
        }
        const { lines, subtotal } = r;
        const m = money(d, subtotal);
        if (held) restock(id, +1, 'Order edited (old items back)', user);
        if (backToPending) {
          held = false;
          q("UPDATE orders SET status = 'pending', stock_held = 0 WHERE id = ?").run(id);
          addEvent(id, 'status', `${o.status} → pending — ${backToPending}; waits for stock`, user?.name);
        }
        const itemSig = () => q('SELECT product_id, qty FROM order_items WHERE order_id = ? ORDER BY product_id, qty').all(id).map((r) => `${r.product_id}x${r.qty}`).join(',');
        const before = itemSig();
        q('DELETE FROM order_items WHERE order_id = ?').run(id);
        q('DELETE FROM lot_allocations WHERE order_id = ?').run(id); // all released above
        for (const { p, qty, key, price, gift } of lines) {
          const itemId = Number(q('INSERT INTO order_items (order_id, product_id, name, price, cost, qty, lot_key, gift_kind) VALUES (?,?,?,?,?,?,?,?)').run(id, p.id, p.name, price, p.cost || 0, qty, key, gift).lastInsertRowid);
          if (held) allocateLots(id, itemId, p.id, qty, key);
          if (held) moveStock(p.id, -qty, 'Order edited (new items out)', { refType: 'order', refId: id, note: o.invoice_no, user });
        }
        q(`UPDATE orders SET customer_name=?, customer_phone=?, customer_address=?, note=?, internal_note=?, source=?, delivery_zone=?,
            subtotal=?, delivery_charge=?, discount=?, total=?, paid=?, updated_at=datetime('now') WHERE id=?`)
          .run(customer_name, phone, customer_address, String(d.note || '').trim().slice(0, 200) || null, String(d.internal_note || '').trim() || null,
            String(d.source || '').trim().slice(0, 40) || null, m.zone, subtotal, m.dc, m.disc, m.total, m.paid, id);
        upsertCustomer(phone, customer_name, customer_address);
        const changes = o.total !== m.total ? ` — total ৳${o.total} → ৳${m.total}` : '';
        addEvent(id, 'edited', `Order edited${changes}`, user?.name);
        if (pb.date !== (o.prebook_date || null) || (pb.date && pb.kind !== o.prebook_kind)) {
          q('UPDATE orders SET prebook_date = ?, prebook_kind = ?, prebook_confirmed_at = NULL, prebook_confirmed_by = NULL WHERE id = ?').run(pb.date, pb.kind, id);
          addEvent(id, 'prebook', pb.date ? `Pre book: ${pb.kind} on ${pb.date}` : 'Pre book removed', user?.name);
        }
        if (o.packed_at && itemSig() !== before) { // products or quantities changed → the packed parcel is different, scan it again
          q('UPDATE orders SET packed_at = NULL, packed_by = NULL WHERE id = ?').run(id);
          addEvent(id, 'packing', `Packing reset — products changed, scan it again${packedHeld ? ' (stock given back)' : ''}`, user?.name);
        } else if (packedHeld && o.packed_at) takeOnPack(id, user); // still packed → stock out again
        if (o.status === 'pending' || backToPending) takeIfAvailable(id, user, 'Order edited'); // a pending order holds its stock again (or waits if short)
        return id;
      });
    },

    getOrder(id) {
      const o = q('SELECT * FROM orders WHERE id = ?').get(id);
      if (!o) return null;
      o.items = q('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(id);
      for (const it of o.items) it.lots = itemLots(it, o.stock_held);
      o.cust_seq = o.status === 'cancelled' ? null : repo.customerSeq(o.customer_phone, o.id);
      o.events = q('SELECT * FROM order_events WHERE order_id = ? ORDER BY id DESC').all(id);
      o.duplicates = DUP_STATUSES.includes(o.status) && !/cancel/i.test(o.courier_status || '')
        ? q(`SELECT id, invoice_no, status, total, created_at FROM orders WHERE customer_phone = ? AND id != ? AND ${dupOpen('orders')} ORDER BY id DESC`).all(o.customer_phone, id) : [];
      o.cod = o.total - o.paid;
      return o;
    },
    getOrders(ids) { return ids.map((id) => repo.getOrder(id)).filter(Boolean); },
    getOrderByInvoice(inv) {
      const r = q('SELECT id FROM orders WHERE invoice_no = ? COLLATE NOCASE').get(String(inv || '').trim());
      return r ? repo.getOrder(r.id) : null;
    },
    findOrderForCourier({ consignment_id, invoice }) {
      if (consignment_id) {
        const o = q('SELECT id FROM orders WHERE consignment_id = ?').get(String(consignment_id));
        if (o) return o.id;
      }
      if (invoice) {
        const o = q('SELECT id FROM orders WHERE invoice_no = ?').get(String(invoice));
        if (o) return o.id;
      }
      return null;
    },

    listOrders({ status, search, source, from, to, cod, tag, up, sort, limit = 50, offset = 0 } = {}) {
      const where = [];
      const args = [];
      const today = daysAgo(0, tz);
      if (status === 'with_courier') where.push(`o.status IN ('shipped','in_transit','on_hold')`);
      else if (status === 'prebook') where.push(`o.status = 'pending' AND ${PREBOOK_OPEN}`);
      else if (status === 'packed') where.push(`o.status = 'pending' AND o.packed_at IS NOT NULL`); // scanned at the packing station, not shipped yet
      else if (status && STATUSES.includes(status)) { where.push('o.status = ?'); args.push(status); }
      // pre book orders wait in the Pre book tab until 1 day (dispatch) / 3 days (receive) before their date
      if (status === 'pending') { where.push(`NOT (${PREBOOK_OPEN} AND ${PREBOOK_DUE} > ?) AND o.packed_at IS NULL`); args.push(today); }
      if (source) { where.push('o.source = ?'); args.push(source); }
      if (cod === 'to_pack') where.push(`o.status IN ('confirmed','shipped') AND o.packed_at IS NULL`);
      if (cod === 'short') where.push(`o.status = 'pending' AND ${SHORT_SQL}`);
      if (cod === 'due') where.push(`o.status IN ('delivered','partial_delivered') AND o.cod_received = 0 AND o.total > o.paid`);
      if (cod === 'duplicate') where.push(DUP_SQL);
      if (up === 'uploaded') where.push(`COALESCE(o.consignment_id,'') != ''`);
      if (up === 'not_uploaded') where.push(`COALESCE(o.consignment_id,'') = '' AND o.status IN ('pending','confirmed')`);
      if (up === 'printed') where.push('o.printed_at IS NOT NULL');
      if (up === 'not_printed') where.push('o.printed_at IS NULL');
      if (up === 'reprinted') where.push("((SELECT COUNT(*) FROM order_events WHERE order_id = o.id AND kind = 'print' AND message LIKE 'Invoice%') > 1 OR (SELECT COUNT(*) FROM order_events WHERE order_id = o.id AND kind = 'print' AND message LIKE 'Shipping label%') > 1)");
      if (tag) { where.push("(',' || COALESCE(o.tags,'') || ',' || COALESCE(o.status_tags,'') || ',') LIKE ?"); args.push(`%,${tag},%`); }
      if (search) {
        // also finds orders that contain a product (by product name or SKU)
        where.push(`(o.customer_name LIKE ? OR o.customer_phone LIKE ? OR o.invoice_no LIKE ? OR o.consignment_id LIKE ? OR o.tracking_code LIKE ?
          OR EXISTS (SELECT 1 FROM order_items si LEFT JOIN products sp ON sp.id = si.product_id WHERE si.order_id = o.id AND (si.name LIKE ? OR sp.name LIKE ? OR sp.sku LIKE ?)))`);
        const s = `%${search}%`;
        args.push(s, s, s, s, s, s, s, s);
      }
      dateFilter(from, to, where, args);
      const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const rows = q(`SELECT o.*, (SELECT GROUP_CONCAT(name || ' ×' || qty, ', ') FROM order_items WHERE order_id = o.id) AS items_text,
          ${SHORT_SQL} AS short_stock,
          cs.n AS cust_orders, cs.d AS cust_delivered, cs.r AS cust_returned,
          CASE WHEN ${dupOpen('o')} AND cs.a > 1 THEN cs.a ELSE 0 END AS dup_count,
          (SELECT MIN(created_at) FROM order_events WHERE order_id = o.id AND kind = 'courier' AND message LIKE 'Sent to Steadfast%') AS uploaded_at,
          (SELECT COUNT(*) FROM order_events WHERE order_id = o.id AND kind = 'print' AND message LIKE 'Invoice%') AS printed_invoice,
          (SELECT COUNT(*) FROM order_events WHERE order_id = o.id AND kind = 'print' AND message LIKE 'Shipping label%') AS printed_label,
          CASE WHEN o.prebook_date IS NOT NULL THEN ${PREBOOK_DUE} END AS prebook_due,
          ${CUST_SEQ} AS cust_seq
        FROM orders o
        LEFT JOIN (SELECT customer_phone, COUNT(*) AS n, SUM(status IN ('delivered','partial_delivered')) AS d, SUM(status = 'returned') AS r, SUM(${dupOpen('orders')}) AS a
          FROM orders GROUP BY customer_phone) cs ON cs.customer_phone = o.customer_phone
        ${w} ORDER BY ${ORDER_SORTS[sort] || (status === 'prebook' ? 'prebook_due ASC, o.id ASC' : status === 'pending' ? `(${PREBOOK_OPEN} AND o.status = 'pending') DESC, o.id DESC` : 'o.id DESC')} LIMIT ? OFFSET ?`).all(...args, limit, offset);
      const itemQ = q(`SELECT i.name, i.qty, i.price, p.sku, p.image_url FROM order_items i LEFT JOIN products p ON p.id = i.product_id WHERE i.order_id = ? ORDER BY i.id`);
      for (const r of rows) {
        r.items = itemQ.all(r.id);
        const fin = (r.cust_delivered || 0) + (r.cust_returned || 0);
        r.success_rate = fin ? Math.round(((r.cust_delivered || 0) / fin) * 100) : null;
        r.tag_list = splitTags(r.tags);
        r.status_tag_list = splitTags(r.status_tags);
        r.prebook_ready = Boolean(r.prebook_date && !r.prebook_confirmed_at && r.status === 'pending' && r.prebook_due <= today);
      }
      const agg = q(`SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS amount FROM orders o ${w}`).get(...args);
      return { rows, total: agg.n, amount: agg.amount };
    },

    orderSources() {
      return q("SELECT DISTINCT source FROM orders WHERE source IS NOT NULL AND source != '' ORDER BY source").all().map((r) => r.source);
    },

    /**
     * Change an order's status. Moving into a stock-holding status (confirmed and later) takes the
     * products out of stock and is refused if any product is short — unless `force` (used only for
     * courier updates about a parcel that has physically left). Leaving those statuses puts stock back.
     */
    setStatus(id, status, { source = 'admin', user = null, message, force = false } = {}) {
      if (!STATUSES.includes(status)) throw new UserError(`Unknown status: ${status}`);
      return tx(db, () => {
        const o = q('SELECT * FROM orders WHERE id = ?').get(id);
        if (!o) throw new UserError('Order not found');
        if (o.status === status) return false;
        const hold = HOLD_STATUSES.has(status);
        if (hold && !o.stock_held) {
          const short = shortages(id);
          if (short.length && !force) throw new UserError(`${o.invoice_no} can’t be ${status.replace(/_/g, ' ')}: ${shortageText(short)}`);
          restock(id, -1, `Order ${status.replace(/_/g, ' ')}`, user || (source !== 'admin' ? source : null));
          q('UPDATE orders SET stock_held = 1 WHERE id = ?').run(id);
          if (short.length) addEvent(id, 'stock', `Stock went negative on courier update — ${shortageText(short)}`);
        } else if (!hold && o.stock_held && status !== 'pending') { // back to pending: the order keeps its stock (pending orders hold stock)
          restock(id, +1, `Order ${status.replace(/_/g, ' ')}`, user || (source !== 'admin' ? source : null));
          q('UPDATE orders SET stock_held = 0 WHERE id = ?').run(id);
        }
        q("UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, id);
        if (status === 'pending' && !o.stock_held) takeIfAvailable(id, user, 'Back to pending'); // reopened: takes stock if there is enough, else waits
        if (COURIER_SIDE.includes(status)) q("UPDATE orders SET shipped_at = COALESCE(shipped_at, datetime('now')) WHERE id = ?").run(id);
        if (o.packed_at && ['pending', 'cancelled', 'returned'].includes(status)) {
          q('UPDATE orders SET packed_at = NULL, packed_by = NULL WHERE id = ?').run(id);
        }
        if (o.ship_unscanned && status === 'pending') q('UPDATE orders SET ship_unscanned = NULL WHERE id = ?').run(id);
        addEvent(id, 'status', `${o.status} → ${status}${source !== 'admin' ? ` (${source})` : ''}${message ? ` — ${message}` : ''}`, user?.name);
        return true;
      });
    },

    /**
     * Admin force cancel: any order, any status. Courier updates can't move it again afterwards.
     * restock = true puts the products back in stock; false = they're gone (e.g. lost or kept by the customer).
     */
    /** A cancelled order that was already uploaded to Steadfast: courier updates won't reopen it (like a force cancel). */
    lockCancelled(id) { q("UPDATE orders SET force_cancelled_at = COALESCE(force_cancelled_at, datetime('now')) WHERE id = ? AND status = 'cancelled'").run(id); },
    forceCancel(id, { reason, restock: putBack = true, user = null } = {}) {
      reason = String(reason || '').trim().slice(0, 300);
      if (!reason) throw new UserError('Write why the order is force-cancelled');
      return tx(db, () => {
        const o = q('SELECT * FROM orders WHERE id = ?').get(id);
        if (!o) throw new UserError('Order not found');
        if (o.status === 'cancelled') throw new UserError(`${o.invoice_no} is already cancelled`);
        if (o.stock_held) {
          if (putBack) restock(id, +1, 'Order force-cancelled', user); // otherwise the stock stays out (written off with the order)
          q('UPDATE orders SET stock_held = 0 WHERE id = ?').run(id);
        }
        q("UPDATE orders SET status = 'cancelled', force_cancelled_at = datetime('now'), packed_at = NULL, packed_by = NULL, updated_at = datetime('now') WHERE id = ?").run(id);
        addEvent(id, 'status', `${o.status} → cancelled (FORCE CANCEL${o.stock_held ? (putBack ? ', products back in stock' : ', products NOT returned to stock') : ''}) — ${reason}`, user?.name);
        return o;
      });
    },

    recordPayment(id, amount, user = null) {
      const o = q('SELECT * FROM orders WHERE id = ?').get(id);
      if (!o) throw new UserError('Order not found');
      if (o.consignment_id) throw new UserError('Payment can’t change after the parcel is with the courier (the COD amount is already set at Steadfast)');
      const paid = Math.min(Math.max(0, toInt(amount)), o.total);
      q("UPDATE orders SET paid = ?, updated_at = datetime('now') WHERE id = ?").run(paid, id);
      addEvent(id, 'payment', `Advance paid set to ৳${paid} (COD now ৳${o.total - paid})`, user?.name);
    },

    markCodReceived(id, received, user = null) {
      const o = q('SELECT * FROM orders WHERE id = ?').get(id);
      if (!o) throw new UserError('Order not found');
      if (received && !['delivered', 'partial_delivered'].includes(o.status)) throw new UserError(`${o.invoice_no}: only delivered orders can be marked as COD received`);
      if (Boolean(o.cod_received) === Boolean(received)) return false;
      q(`UPDATE orders SET cod_received = ?, cod_received_at = ${received ? "datetime('now')" : 'NULL'}, updated_at = datetime('now') WHERE id = ?`).run(received ? 1 : 0, id);
      addEvent(id, 'payment', received ? `COD ৳${o.total - o.paid} received from courier` : 'COD marked as not received', user?.name);
      return true;
    },

    setConsignment(id, { consignment_id, tracking_code, courier_status }, user = null) {
      q(`UPDATE orders SET consignment_id = ?, tracking_code = ?, courier_status = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(String(consignment_id ?? ''), tracking_code ?? null, courier_status ?? null, id);
      addEvent(id, 'courier', `Sent to Steadfast — consignment ${consignment_id}, tracking ${tracking_code ?? '-'}`, user?.name);
    },

    setCourierStatus(id, courierStatus, message, charge) {
      const o = q('SELECT courier_status, courier_message, courier_charge FROM orders WHERE id = ?').get(id);
      if (!o) return;
      const ch = charge === undefined || charge === null || charge === '' ? null : toInt(charge);
      if (ch !== null && ch !== o.courier_charge) q('UPDATE orders SET courier_charge = ? WHERE id = ?').run(ch, id);
      if (o.courier_status === courierStatus && (!message || o.courier_message === message)) return;
      q(`UPDATE orders SET courier_status = ?, courier_message = COALESCE(?, courier_message), updated_at = datetime('now') WHERE id = ?`)
        .run(courierStatus, message ?? null, id);
      addEvent(id, 'courier', `Steadfast status: ${String(courierStatus).replace(/_/g, ' ')}${message ? ` — ${message}` : ''}`);
    },

    addEvent,
    moveStock,

    // ================= returns =================
    /**
     * Record what physically came back from the courier. `received` = { [order_item_id]: qty }.
     * Received units go back into stock. Everything back → Returned; some back → Partial.
     */
    receiveReturn(id, received, user = null) {
      return tx(db, () => {
        const o = q('SELECT * FROM orders WHERE id = ?').get(id);
        if (!o) throw new UserError('Order not found');
        if (!['pending_return', 'shipped', 'in_transit', 'on_hold', 'partial_delivered'].includes(o.status)) throw new UserError(`${o.invoice_no} is ${o.status.replace(/_/g, ' ')} — nothing to receive`);
        if (!o.stock_held) throw new UserError(`${o.invoice_no} doesn't hold stock, so there is nothing to put back`);
        const items = q('SELECT * FROM order_items WHERE order_id = ?').all(id);
        let total = 0;
        const lines = [];
        for (const it of items) {
          const n = toInt(received?.[it.id] ?? 0);
          const open = it.qty - (it.returned_qty || 0);
          if (n < 0 || n > open) throw new UserError(`${it.name}: can receive 0–${open}, not ${n}`);
          if (n) { lines.push({ it, n }); total += n; }
        }
        if (!total) throw new UserError('Enter how many units came back');
        for (const { it, n } of lines) {
          q('UPDATE order_items SET returned_qty = returned_qty + ? WHERE id = ?').run(n, it.id);
          const back = releaseLots(it.id, n);
          it.back = backText(back, n);
          const ins = q('INSERT INTO lot_returns (lot_id, order_id, order_item_id, product_id, qty, user_name) VALUES (?,?,?,?,?,?)');
          for (const b of back) ins.run(b.lot_id, id, it.id, it.product_id, b.n, user?.name || null);
          const rest = n - back.reduce((t, b) => t + b.n, 0);
          if (rest > 0) ins.run(null, id, it.id, it.product_id, rest, user?.name || null); // older stock, no batch
          if (it.product_id) moveStock(it.product_id, n, 'Return received', { refType: 'order', refId: id, note: o.invoice_no, user });
        }
        const left = q('SELECT COALESCE(SUM(qty - returned_qty), 0) AS n FROM order_items WHERE order_id = ?').get(id).n;
        const status = left === 0 ? 'returned' : 'partial_delivered';
        q(`UPDATE orders SET status = ?, stock_held = ?, return_received_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`).run(status, left === 0 ? 0 : 1, id);
        addEvent(id, 'return', `Return received: ${lines.map(({ it, n }) => `${it.name} ×${n}${it.back}`).join(', ')} → back in stock. Order is now ${status === 'returned' ? 'Returned' : 'Partial'}`, user?.name);
        if (o.status !== status) addEvent(id, 'status', `${o.status} → ${status} (return received)`, user?.name);
        return status;
      });
    },
    setCodCollected(id, amount) {
      if (amount === undefined || amount === null || amount === '') return;
      q('UPDATE orders SET cod_collected = ? WHERE id = ?').run(Math.max(0, toInt(amount)), id);
    },

    // ================= stock ledger =================
    stockMoves({ productId, from, to, reason, limit = 200, offset = 0 } = {}) {
      const where = []; const args = [];
      if (productId) { where.push('m.product_id = ?'); args.push(productId); }
      if (reason) { where.push('m.reason = ?'); args.push(reason); }
      dateFilter(from, to, where, args, 'm.created_at');
      const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const rows = q(`SELECT m.*, p.name, p.sku FROM stock_moves m JOIN products p ON p.id = m.product_id ${w} ORDER BY m.created_at DESC, m.id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
      const { n } = q(`SELECT COUNT(*) AS n FROM stock_moves m ${w}`).get(...args);
      return { rows, total: n };
    },
    stockReasons() { return q('SELECT DISTINCT reason FROM stock_moves ORDER BY reason').all().map((r) => r.reason); },
    lowStockProducts() {
      const g = S().lowStock;
      return q(`SELECT p.*, COALESCE(p.reorder_level, ?) AS level,
          COALESCE((SELECT SUM(i.qty) FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.product_id = p.id AND o.status = 'pending' AND o.stock_held = 0), 0) AS pending_qty,
          COALESCE((SELECT -SUM(m.delta) FROM stock_moves m WHERE m.product_id = p.id AND m.delta < 0 AND m.reason LIKE 'Order%' AND m.created_at >= datetime('now', '-30 days')), 0) AS sold_30d
        FROM products p WHERE p.active = 1 AND p.stock <= COALESCE(p.reorder_level, ?) ORDER BY p.stock, p.name`).all(g, g)
        .map((p) => ({ ...p, days_left: p.sold_30d > 0 ? Math.floor(p.stock / (p.sold_30d / 30)) : null, suggest: Math.max(0, p.level * 2 + p.pending_qty - p.stock) }));
    },

    // ================= pick list & needed stock =================
    /** Products in the selected orders (or all orders in a status), one line per product, most quantity first. */
    pickList({ ids = [], status = 'pending' } = {}) {
      const orders = ids.length
        ? ids.map((i) => q('SELECT id, invoice_no, customer_name, status FROM orders WHERE id = ?').get(i)).filter(Boolean)
        : q('SELECT id, invoice_no, customer_name, status FROM orders WHERE status = ? ORDER BY id').all(status);
      const map = new Map();
      for (const o of orders) {
        for (const i of q('SELECT i.*, p.sku, p.stock, p.image_url, p.category FROM order_items i LEFT JOIN products p ON p.id = i.product_id WHERE i.order_id = ?').all(o.id)) {
          const key = i.product_id || `x${i.id}`;
          const line = map.get(key) || { name: i.name, sku: i.sku, stock: i.stock ?? 0, image_url: i.image_url, category: i.category, qty: 0, orders: [] };
          line.qty += i.qty;
          line.orders.push(i.qty > 1 ? `${o.invoice_no} (${i.qty})` : o.invoice_no);
          map.set(key, line);
        }
      }
      // biggest quantity first (then by name); stock isn't checked — it's just what the selected orders contain
      const lines = [...map.values()].sort((a, b) => b.qty - a.qty || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }));
      return { orders, lines, units: lines.reduce((t, l) => t + l.qty, 0) };
    },
    /** What pending orders need, against current stock — the shopping list for confirming them. */
    neededStock() {
      return q(`SELECT p.id, p.name, p.sku, p.stock, p.cost, SUM(i.qty) AS needed, COUNT(DISTINCT o.id) AS orders,
          GROUP_CONCAT(o.invoice_no, ', ') AS invoices
        FROM order_items i JOIN orders o ON o.id = i.order_id JOIN products p ON p.id = i.product_id
        WHERE o.status = 'pending' AND o.stock_held = 0 GROUP BY p.id ORDER BY (SUM(i.qty) - p.stock) DESC, p.name`).all() // orders still waiting for stock
        .map((r) => ({ ...r, short: Math.max(0, r.needed - Math.max(0, r.stock)) }));
    },

    // ================= packing =================
    /** Find an order by scanned invoice number (or Steadfast tracking code / consignment id). */
    findOrderByScan(code) {
      const c = String(code || '').trim();
      if (!c) return null;
      const r = q('SELECT id FROM orders WHERE invoice_no = ? COLLATE NOCASE OR tracking_code = ? COLLATE NOCASE OR consignment_id = ? ORDER BY id DESC LIMIT 1').get(c, c, c);
      return r ? repo.getOrder(r.id) : null;
    },

    /** What the packer must scan: one line per product, keyed by SKU (upper-case). */
    packingList(o) {
      const lines = new Map();
      for (const i of o.items) {
        const p = i.product_id ? repo.getProduct(i.product_id) : null;
        const sku = p?.sku ? p.sku.trim().toUpperCase() : null;
        const key = sku || `#${i.product_id || i.id}`;
        const prev = lines.get(key);
        lines.set(key, { sku, name: i.name, qty: (prev?.qty || 0) + i.qty, product_id: i.product_id });
      }
      const list = [...lines.values()];
      if (o.stock_held) { // products with more than one batch: the packer picks the batch after scanning
        for (const l of list) {
          const b = l.product_id ? batchesFor(l.product_id, o.id) : [];
          if (b.length < 2) { delete l.product_id; continue; }
          l.batches = b.map((x) => ({ key: x.key, label: batchLabel(x.key), qty: x.qty, expired: x.expired }));
          const booked = new Map();
          for (const i of o.items.filter((x) => x.product_id === l.product_id)) {
            let fromLots = 0;
            for (const a of q('SELECT l.lot_no, l.expiry, SUM(a.qty) AS n FROM lot_allocations a JOIN lots l ON l.id = a.lot_id WHERE a.order_item_id = ? GROUP BY l.id').all(i.id)) {
              const k = batchKey(a); booked.set(k, (booked.get(k) || 0) + a.n); fromLots += a.n;
            }
            const rest = i.qty - (i.returned_qty || 0) - fromLots;
            if (rest > 0) booked.set(NO_BATCH, (booked.get(NO_BATCH) || 0) + rest);
          }
          l.booked = [...booked].map(([key, n]) => ({ key, n }));
          delete l.product_id;
        }
      } else list.forEach((l) => delete l.product_id);
      return list;
    },

    /** Why this order can't be packed now, or null. */
    packingProblem(o) {
      if (o.status === 'cancelled') return `${o.invoice_no} was cancelled — don't pack it`;
      if (!PACKABLE_STATUSES.includes(o.status)) return `${o.invoice_no} is already ${o.status.replace(/_/g, ' ')} — it has left the warehouse`;
      const short = repo.packShortage(o);
      if (short) return short;
      const noSku = repo.packingList(o).filter((l) => !l.sku);
      if (noSku.length) return `Can't scan-pack: ${noSku.map((l) => l.name).join(', ')} ${noSku.length > 1 ? 'have' : 'has'} no SKU. Add one on the Products page.`;
      return null;
    },

    /** Record a pack after re-checking every scanned SKU against the order. */
    markPacked(id, scans, user = null) {
      const o = repo.getOrder(id);
      if (!o) throw new UserError('Order not found');
      const problem = repo.packingProblem(o);
      if (problem) throw new UserError(problem);
      const got = new Map();
      const picked = new Map(); // sku -> Map(batch key -> units)
      for (const raw of Array.isArray(scans) ? scans : []) {
        const sku = String((raw && typeof raw === 'object' ? raw.sku : raw) || '').trim().toUpperCase();
        if (!sku) continue;
        got.set(sku, (got.get(sku) || 0) + 1);
        const key = raw && typeof raw === 'object' ? cleanKey(raw.batch) : null;
        if (!picked.has(sku)) picked.set(sku, new Map());
        if (key) picked.get(sku).set(key, (picked.get(sku).get(key) || 0) + 1);
      }
      const errors = [];
      const plist = repo.packingList(o);
      for (const l of plist.filter((x) => x.batches)) {
        const m = picked.get(l.sku) || new Map();
        const chosen = [...m.values()].reduce((t, n) => t + n, 0);
        if (chosen !== (got.get(l.sku) || 0)) errors.push(`${l.name}: choose the batch for every unit scanned`);
        for (const [k, n] of m) {
          const b = l.batches.find((x) => x.key === k);
          if (!b) errors.push(`${l.name}: ${batchLabel(k)} is not in stock`);
          else if (n > b.qty) errors.push(`${l.name}: ${b.label} has only ${b.qty}, ${n} picked`);
        }
      }
      for (const l of plist) {
        const n = got.get(l.sku) || 0;
        if (n !== l.qty) errors.push(`${l.name}: scanned ${n} of ${l.qty}`);
        got.delete(l.sku);
      }
      for (const [sku, n] of got) errors.push(`${sku} ×${n} is not in this order`);
      if (errors.length) throw new UserError(`Pack not confirmed — ${errors.join('; ')}`);
      const count = plist.reduce((t, l) => t + l.qty, 0);
      const batchNotes = [];
      tx(db, () => {
        for (const l of plist.filter((x) => x.batches)) {
          const parts = [...picked.get(l.sku)].map(([key, n]) => ({ key, n }));
          const items = o.items.filter((i) => i.product_id && (repo.getProduct(i.product_id)?.sku || '').trim().toUpperCase() === l.sku);
          for (const it of items) { // usually one line per product; split the picked batches over the lines in order
            let need = it.qty - (it.returned_qty || 0);
            const mine = [];
            for (const x of parts) { const n = Math.min(need, x.n); if (n > 0) { mine.push({ key: x.key, n }); x.n -= n; need -= n; } }
            rebookItem(it, mine);
          }
          batchNotes.push(`${l.name}: ${[...picked.get(l.sku)].map(([k, n]) => `${batchLabel(k)} ×${n}`).join(', ')}`);
        }
      });
      if (batchNotes.length) addEvent(id, 'packing', `🏷 Batch picked at packing — ${batchNotes.join('; ')}`, user?.name);
      q("UPDATE orders SET packed_at = datetime('now'), packed_by = ?, packed_method = 'scan', ship_unscanned = NULL, updated_at = datetime('now') WHERE id = ?").run(user?.name || null, id);
      takeOnPack(id, user);
      addEvent(id, 'packing', `📦 Packed — ${count} item${count === 1 ? '' : 's'} scanned and verified${o.packed_at ? ' (re-packed)' : ''}`, user?.name);
      return repo.getOrder(id);
    },

    settings: S,

    // ================= tags =================
    /** add/remove a free tag; kind = 'tags' | 'status_tags' */
    changeTag(id, kind, tag, add, user = null) {
      if (!['tags', 'status_tags'].includes(kind)) throw new UserError('Unknown tag type');
      tag = String(tag || '').replace(/,/g, ' ').trim().slice(0, 40);
      if (!tag) throw new UserError('Enter a tag');
      const o = q(`SELECT id, ${kind} AS t FROM orders WHERE id = ?`).get(id);
      if (!o) throw new UserError('Order not found');
      if (kind === 'status_tags' && add && !S().statusTags.includes(tag)) throw new UserError(`“${tag}” is not in your status tag list (Settings)`);
      const list = splitTags(o.t);
      const has = list.some((x) => x.toLowerCase() === tag.toLowerCase());
      if (add === has) return false;
      const next = add ? [...list, tag] : list.filter((x) => x.toLowerCase() !== tag.toLowerCase());
      q(`UPDATE orders SET ${kind} = ?, updated_at = datetime('now') WHERE id = ?`).run(next.join(',') || null, id);
      addEvent(id, 'tag', `${kind === 'tags' ? 'Tag' : 'Status tag'} ${add ? 'added' : 'removed'}: ${tag}`, user?.name);
      return true;
    },
    allTags() {
      const set = new Set();
      for (const r of q("SELECT tags FROM orders WHERE tags IS NOT NULL AND tags != '' ORDER BY id DESC LIMIT 2000").all()) splitTags(r.tags).forEach((t) => set.add(t));
      return [...set].sort((a, b) => a.localeCompare(b));
    },
    markPrinted(ids, type, user = null) {
      for (const id of ids) {
        const o = q('SELECT printed_at FROM orders WHERE id = ?').get(id);
        if (!o) continue;
        if (!o.printed_at) q("UPDATE orders SET printed_at = datetime('now') WHERE id = ?").run(id);
        addEvent(id, 'print', `${type === 'label' ? 'Shipping label' : 'Invoice'} printed`, user?.name);
      }
    },

    // ================= SMS log =================
    logSms({ order_id = null, phone, message, kind, ok, response, user_name = null }) {
      q('INSERT INTO sms_log (order_id, phone, message, kind, ok, response, user_name) VALUES (?,?,?,?,?,?,?)')
        .run(order_id, phone, message, kind, ok ? 1 : 0, String(response ?? '').slice(0, 500), user_name);
    },
    smsLog(limit = 50) { return q('SELECT l.*, o.invoice_no FROM sms_log l LEFT JOIN orders o ON o.id = l.order_id ORDER BY l.id DESC LIMIT ?').all(limit); },
    orderSms(id) { return q('SELECT * FROM sms_log WHERE order_id = ? ORDER BY id DESC').all(id); },

    /** [] if the order can be confirmed (or already holds its stock), else [{name, have, need}] */
    stockShortages(id) { return shortages(id); },
    /** A pending order that would take stock on packing can't be packed while a product is out of stock. */
    packShortage(o) {
      if (o.status !== 'pending' || o.stock_held || o.packed_at) return null;
      const short = shortages(o.id);
      return short.length ? `${o.invoice_no} can’t be packed — out of stock: ${shortageText(short)}` : null;
    },
    /** Quick pack: scan only the invoice or parcel ID → a pending order goes to Packed (products are not scanned). */
    quickPack(code, user = null) {
      const o = repo.findOrderByScan(code);
      if (!o) throw new UserError(`No order found for “${String(code || '').trim().slice(0, 40)}”`);
      if (o.status !== 'pending') throw new UserError(`${o.invoice_no} is ${o.status.replace(/_/g, ' ')} — only pending orders can be quick-packed`);
      if (o.packed_at) throw new UserError(`${o.invoice_no} is already packed${o.packed_by ? ` (by ${o.packed_by})` : ''}`);
      const short = repo.packShortage(o);
      if (short) throw new UserError(short);
      tx(db, () => {
        q("UPDATE orders SET packed_at = datetime('now'), packed_by = ?, packed_method = 'quick', updated_at = datetime('now') WHERE id = ?").run(user?.name || null, o.id);
        takeOnPack(o.id, user);
      });
      addEvent(o.id, 'packing', 'Packed by quick scan — invoice / parcel ID only, products not scanned', user?.name);
      return repo.getOrder(o.id);
    },
    /** Pending tab orders that can still be packed (not packed yet; pre book orders not due yet are left out). */
    packablePending() {
      return repo.listOrders({ status: 'pending', limit: 5000 }).rows.filter((o) => !o.packed_at).map((o) => ({ id: o.id, invoice_no: o.invoice_no, customer_name: o.customer_name, consignment_id: o.consignment_id, short: shortages(o.id) }));
    },
    /** "Send others to Packed": every pending order except the scanned ones goes to Packed (products not scanned). */
    packOthers(exceptIds = [], user = null, skip = () => null) {
      const except = new Set(exceptIds.map(Number));
      let packed = 0; const skipped = [];
      for (const o of repo.packablePending()) {
        if (except.has(o.id)) continue;
        const why = skip(o.id) || (repo.packShortage(q('SELECT * FROM orders WHERE id = ?').get(o.id)) ? 'out of stock' : null);
        if (why) { skipped.push(`${o.invoice_no}: ${why}`); continue; }
        tx(db, () => {
          q("UPDATE orders SET packed_at = datetime('now'), packed_by = ?, packed_method = 'bulk', updated_at = datetime('now') WHERE id = ? AND packed_at IS NULL AND status = 'pending'").run(user?.name || null, o.id);
          takeOnPack(o.id, user);
        });
        addEvent(o.id, 'packing', 'Packed with “Send others to Packed” — not scanned (the order was not in the not-packed scan list)', user?.name);
        packed++;
      }
      return { packed, skipped, kept: except.size };
    },
    /**
     * Manual moves from the orders list: ship (packed or not — not scanned ones get a ⚠ sign), unpack (Packed → Pending),
     * back to pending (Confirmed / Shipped / In transit / On hold → Pending, stock goes back).
     */
    moveOrder(id, to, user = null) {
      const o = q('SELECT * FROM orders WHERE id = ?').get(id);
      if (!o) throw new UserError('Order not found');
      if (to === 'ship') {
        if (!['pending', 'confirmed'].includes(o.status)) throw new UserError(`${o.invoice_no} is ${o.status.replace(/_/g, ' ')}`);
        const scanned = Boolean(o.packed_at);
        repo.setStatus(id, 'shipped', { user, force: true, message: scanned ? '' : 'not scanned at packing' });
        if (!scanned) q('UPDATE orders SET ship_unscanned = 1 WHERE id = ?').run(id);
        return true;
      }
      if (to === 'unpack') {
        if (o.status !== 'pending' || !o.packed_at) throw new UserError(`${o.invoice_no} isn't packed`);
        tx(db, () => {
          q("UPDATE orders SET packed_at = NULL, packed_by = NULL, updated_at = datetime('now') WHERE id = ?").run(id); // stock stays with the order (taken when it was created)
        });
        addEvent(id, 'status', 'Packed → pending (packing undone)', user?.name);
        return true;
      }
      if (to === 'pending') {
        if (o.status === 'pending' && o.packed_at) return repo.moveOrder(id, 'unpack', user);
        if (!['confirmed', 'shipped', 'in_transit', 'on_hold'].includes(o.status)) throw new UserError(`${o.invoice_no} can’t go back to pending (${o.status.replace(/_/g, ' ')})`);
        return repo.setStatus(id, 'pending', { user, message: 'moved back by hand' });
      }
      throw new UserError('Unknown move');
    },
    prebookCount() { return q(`SELECT COUNT(*) AS n FROM orders o WHERE o.status = 'pending' AND ${PREBOOK_OPEN}`).get().n; },
    /** Staff asked the customer and they confirmed the pre book date. */
    confirmPrebook(id, user = null) {
      const o = q('SELECT * FROM orders WHERE id = ?').get(id);
      if (!o) throw new UserError('Order not found');
      if (!o.prebook_date) throw new UserError(`${o.invoice_no} is not a pre book order`);
      if (o.prebook_confirmed_at) return false;
      q("UPDATE orders SET prebook_confirmed_at = datetime('now'), prebook_confirmed_by = ?, updated_at = datetime('now') WHERE id = ?").run(user?.name || null, id);
      addEvent(id, 'prebook', `Customer confirmed the pre book (${o.prebook_kind} on ${o.prebook_date})`, user?.name);
      return true;
    },
    notUploadedCount() { return q(`SELECT COUNT(*) AS n FROM orders WHERE COALESCE(consignment_id,'') = '' AND status IN ('pending','confirmed')`).get().n; },
    /** Units sold per product (all orders except cancelled; returned units not counted) — for "best sellers" suggestions. */
    soldQtyByProduct() {
      return new Map(q(`SELECT i.product_id AS id, SUM(i.qty - i.returned_qty) AS n FROM order_items i JOIN orders o ON o.id = i.order_id
        WHERE o.status != 'cancelled' AND i.product_id IS NOT NULL GROUP BY i.product_id`).all().map((r) => [r.id, r.n]));
    },
    /** Units sold per product in the last N days (best sellers for the quick pick box). */
    soldRecent(days = 30) {
      return new Map(q(`SELECT i.product_id AS id, SUM(i.qty - i.returned_qty) AS n FROM order_items i JOIN orders o ON o.id = i.order_id
        WHERE o.status != 'cancelled' AND i.product_id IS NOT NULL AND o.created_at >= datetime('now', ?) GROUP BY i.product_id`).all(`-${Number(days) || 30} days`).map((r) => [r.id, r.n]));
    },
    duplicateCount() { return q(`SELECT COUNT(*) AS n FROM orders o WHERE ${DUP_SQL}`).get().n; },
    planLots, fifoCost, refreshCost, averageIn, averageOut, listPrice,
    /** Add a lot for stock that just came in (purchase line). */
    addLot({ product_id, lot_no, expiry, supplier_id, purchase_id, purchase_item_id, qty, cost, received_at }) {
      refreshCost(product_id); // freezes the cost of older stock before this lot counts
      const lotId = Number(q('INSERT INTO lots (product_id, lot_no, expiry, supplier_id, purchase_id, purchase_item_id, qty_in, qty_left, cost, received_at) VALUES (?,?,?,?,?,?,?,?,?,COALESCE(?, datetime(\'now\')))')
        .run(product_id, String(lot_no || '').trim().slice(0, 60) || null, String(expiry || '').trim().slice(0, 20) || null, supplier_id || null, purchase_id || null, purchase_item_id || null, qty, qty, cost || 0, received_at || null).lastInsertRowid);
      // stock was minus (orders taken while short): those units are already gone, so batches never hold more than the stock
      trimLots(product_id);
      refreshCost(product_id);
      return lotId;
    },
    lotsForProduct(productId) {
      return q(`SELECT l.*, (SELECT COALESCE(SUM(qty),0) FROM lot_allocations WHERE lot_id = l.id) AS sold FROM lots l WHERE product_id = ? ORDER BY received_at, id`).all(productId);
    },
    /** FIFO lot that the next sale of this product will come from (for the order search box). */
    nextLot(productId) { const p = planLots(productId, 1)[0]; return p ? p.lot : null; },
    /** Batches in stock for a product (an order's own held units count for that order). */
    batches: (productId, orderId = null) => batchesFor(productId, orderId),
    batchLabel: (key) => batchLabel(key),
    /** Who received units from which lot. */
    /** Where each item of an order came from: supplier, lot / batch, expiry, purchase. */
    orderTrace(orderId) {
      const hasSup = q("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'suppliers'").get();
      const rows = q(`SELECT i.id AS item_id, i.name, i.qty, i.returned_qty, a.qty AS lot_qty, l.id AS lot_id, l.lot_no, l.expiry, l.product_id,
          l.purchase_id, l.received_at, l.cost AS lot_cost, l.supplier_id, ${hasSup ? 's.name' : 'NULL'} AS supplier_name
        FROM order_items i LEFT JOIN lot_allocations a ON a.order_item_id = i.id LEFT JOIN lots l ON l.id = a.lot_id
        ${hasSup ? 'LEFT JOIN suppliers s ON s.id = l.supplier_id' : ''}
        WHERE i.order_id = ? ORDER BY i.id, l.received_at, l.id`).all(orderId);
      rows.returns = q(`SELECT r.order_item_id AS item_id, i.name, r.qty, r.created_at, r.user_name, l.id AS lot_id, l.lot_no, l.expiry, l.product_id, l.purchase_id,
          l.received_at, l.supplier_id, ${hasSup ? 's.name' : 'NULL'} AS supplier_name
        FROM lot_returns r JOIN order_items i ON i.id = r.order_item_id LEFT JOIN lots l ON l.id = r.lot_id
        ${hasSup ? 'LEFT JOIN suppliers s ON s.id = l.supplier_id' : ''}
        WHERE r.order_id = ? ORDER BY r.id`).all(orderId);
      return rows;
    },
    lotTrace({ productId, lotId } = {}) {
      const where = []; const args = [];
      if (productId) { where.push('l.product_id = ?'); args.push(productId); }
      if (lotId) { where.push('l.id = ?'); args.push(lotId); }
      return q(`SELECT a.qty, a.created_at, l.id AS lot_id, l.lot_no, l.expiry, l.supplier_id, l.purchase_id, l.product_id, o.id AS order_id, o.invoice_no, o.customer_name, o.customer_phone, o.status
        FROM lot_allocations a JOIN lots l ON l.id = a.lot_id JOIN orders o ON o.id = a.order_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY a.created_at DESC, a.id DESC LIMIT 1000`).all(...args);
    },

    // Every uploaded parcel that isn't finished: uploaded orders now stay pending (or packed) until the courier moves them,
    // so they must be polled too. Oldest-checked first, so a big list is covered over a few rounds.
    ordersToPoll(limit = 400) {
      return q(`SELECT id, consignment_id FROM orders WHERE consignment_id IS NOT NULL AND consignment_id != '' AND force_cancelled_at IS NULL AND return_received_at IS NULL
        AND status IN ('pending','confirmed','shipped','in_transit','on_hold','pending_return') ORDER BY COALESCE(courier_checked_at, '') ASC, id ASC LIMIT ?`).all(limit);
    },
    /** Pending orders packed before "packing takes stock" existed: take their stock now (runs at start, does nothing when none). */
    /** Pending orders still waiting for stock take it, oldest first, once every product has enough (e.g. a purchase arrived). */
    takeWaiting(user = { name: 'system' }, why = 'Stock arrived') {
      let n = 0;
      for (const o of q("SELECT id FROM orders WHERE status = 'pending' AND stock_held = 0 ORDER BY id").all()) if (tx(db, () => takeIfAvailable(o.id, user, why))) n++;
      return n;
    },
    takeStockForPacked() {
      const list = q("SELECT id FROM orders WHERE status = 'pending' AND packed_at IS NOT NULL AND stock_held = 0").all().filter((o) => !shortages(o.id).length); // out of stock ones are left as they are
      for (const o of list) tx(db, () => takeOnPack(o.id, { name: 'system' }));
      return list.length;
    },
    pendingReturnCount() { return q("SELECT COUNT(*) AS n FROM orders WHERE status = 'pending_return'").get().n; },
    flagUnscanned(id) { q('UPDATE orders SET ship_unscanned = 1 WHERE id = ?').run(id); },
    markCourierChecked(id) { q("UPDATE orders SET courier_checked_at = datetime('now') WHERE id = ?").run(id); },
    ordersReadyToShip() {
      return q(`SELECT * FROM orders WHERE status = 'confirmed' AND (consignment_id IS NULL OR consignment_id = '') ORDER BY id`).all();
    },
    ordersWithCourier() { // uploaded and not finished (pending/packed uploaded orders included)
      return q(`SELECT * FROM orders WHERE consignment_id IS NOT NULL AND consignment_id != ''
        AND status IN ('pending','confirmed','shipped','in_transit','on_hold') ORDER BY updated_at DESC LIMIT 300`).all();
    },

    // ================= dashboard & reports =================
    dashboard() {
      const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
      for (const r of q('SELECT status, COUNT(*) AS n FROM orders GROUP BY status').all()) byStatus[r.status] = r.n;
      const today = q("SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS amt FROM orders WHERE date(created_at, ?) = date('now', ?) AND status != 'cancelled'").get(tz, tz);
      const month = q("SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS amt FROM orders WHERE strftime('%Y-%m', created_at, ?) = strftime('%Y-%m', 'now', ?) AND status != 'cancelled'").get(tz, tz);
      const codWithCourier = q("SELECT COALESCE(SUM(total - paid),0) AS amt FROM orders WHERE status IN ('shipped','in_transit','on_hold')").get().amt;
      const codDue = q("SELECT COUNT(*) AS n, COALESCE(SUM(total - paid),0) AS amt FROM orders WHERE status IN ('delivered','partial_delivered') AND cod_received = 0 AND total > paid").get();
      const pendingReturns = q("SELECT COUNT(*) AS n FROM orders WHERE status = 'pending_return'").get().n;
      const toPack = q("SELECT COUNT(*) AS n FROM orders WHERE status IN ('confirmed','shipped') AND packed_at IS NULL").get().n;
      const shortCount = q(`SELECT COUNT(*) AS n FROM orders o WHERE o.status = 'pending' AND ${SHORT_SQL}`).get().n;
      const staleCount = q("SELECT COUNT(*) AS n FROM orders WHERE status = 'pending' AND created_at < datetime('now', '-1 day')").get().n;
      const lowStock = q('SELECT * FROM products WHERE active = 1 AND stock <= ? ORDER BY stock LIMIT 10').all(S().lowStock);
      const recent = q('SELECT * FROM orders ORDER BY id DESC LIMIT 8').all();
      const r30 = repo.report({ from: daysAgo(29, tz), to: daysAgo(0, tz) });
      return { byStatus, today, month, codWithCourier, codDue, staleCount, shortCount, toPack, pendingReturns, lowStock, recent, series: repo.dailySeries(daysAgo(13, tz), daysAgo(0, tz)), r30 };
    },

    dailySeries(from, to) {
      const rows = q(`SELECT date(created_at, ?) AS d, COUNT(*) AS n, COALESCE(SUM(total),0) AS amt FROM orders
        WHERE status != 'cancelled' AND date(created_at, ?) BETWEEN ? AND ? GROUP BY d`).all(tz, tz, from, to);
      const map = new Map(rows.map((r) => [r.d, r]));
      const out = [];
      for (let d = new Date(`${from}T00:00:00Z`); d <= new Date(`${to}T00:00:00Z`) && out.length < 400; d.setUTCDate(d.getUTCDate() + 1)) {
        const k = d.toISOString().slice(0, 10);
        out.push({ d: k, n: map.get(k)?.n || 0, amt: map.get(k)?.amt || 0 });
      }
      return out;
    },

    report({ from, to }) {
      const where = []; const args = [];
      dateFilter(from, to, where, args);
      const w = where.length ? `AND ${where.join(' AND ')}` : '';
      const t = q(`SELECT COUNT(*) AS orders,
          COALESCE(SUM(status != 'cancelled'),0) AS placed,
          COALESCE(SUM(CASE WHEN status != 'cancelled' THEN total ELSE 0 END),0) AS gross,
          COALESCE(SUM(status IN ('delivered','partial_delivered')),0) AS delivered,
          COALESCE(SUM(CASE WHEN status IN ('delivered','partial_delivered') THEN total ELSE 0 END),0) AS deliveredAmount,
          COALESCE(SUM(status = 'returned'),0) AS returned,
          COALESCE(SUM(status = 'cancelled'),0) AS cancelled,
          COALESCE(SUM(status IN ('shipped','in_transit','on_hold')),0) AS withCourier,
          COALESCE(SUM(CASE WHEN cod_received = 1 THEN total - paid ELSE 0 END),0) AS codReceived,
          COALESCE(SUM(CASE WHEN status IN ('delivered','partial_delivered') THEN COALESCE(courier_charge,0) ELSE 0 END),0) AS courierCost,
          COALESCE(SUM(CASE WHEN status IN ('delivered','partial_delivered') THEN delivery_charge ELSE 0 END),0) AS deliveryCollected,
          COALESCE(SUM(CASE WHEN status IN ('delivered','partial_delivered') THEN discount ELSE 0 END),0) AS discounts
        FROM orders o WHERE ${NOT_EARLY_CANCEL} ${w}`).get(...args);
      const finished = t.delivered + t.returned;
      t.successRate = finished ? Math.round((t.delivered / finished) * 100) : null;
      t.aov = t.placed ? Math.round(t.gross / t.placed) : 0;
      const cogs = q(`SELECT COALESCE(SUM(i.cost * (i.qty - i.returned_qty)),0) AS c, COALESCE(SUM(i.price * (i.qty - i.returned_qty)),0) AS rev FROM order_items i JOIN orders o ON o.id = i.order_id
        WHERE o.status IN ('delivered','partial_delivered') ${w}`).get(...args);
      t.productRevenue = cogs.rev;
      t.cogs = cogs.c;
      t.grossProfit = cogs.rev - cogs.c - t.discounts + t.deliveryCollected - t.courierCost;
      t.products = q(`SELECT i.name, SUM(i.qty) AS qty, SUM(i.price * i.qty) AS revenue, SUM((i.price - i.cost) * i.qty) AS margin
        FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.status NOT IN ('cancelled','returned') ${w}
        GROUP BY i.name ORDER BY revenue DESC LIMIT 15`).all(...args);
      t.sources = q(`SELECT COALESCE(NULLIF(source,''),'Unknown') AS source, COUNT(*) AS n, COALESCE(SUM(total),0) AS amount,
          COALESCE(SUM(status IN ('delivered','partial_delivered')),0) AS delivered, COALESCE(SUM(status = 'returned'),0) AS returned
        FROM orders o WHERE status != 'cancelled' ${w} GROUP BY 1 ORDER BY n DESC`).all(...args);
      t.staff = q(`SELECT COALESCE(created_by,'API / system') AS who, COUNT(*) AS n, COALESCE(SUM(total),0) AS amount
        FROM orders o WHERE status != 'cancelled' ${w} GROUP BY 1 ORDER BY n DESC`).all(...args);
      return t;
    },

    exportOrders({ from, to, status } = {}) {
      const where = []; const args = [];
      if (status && STATUSES.includes(status)) { where.push('o.status = ?'); args.push(status); }
      dateFilter(from, to, where, args);
      return q(`SELECT o.*, (SELECT GROUP_CONCAT(name || ' x' || qty, '; ') FROM order_items WHERE order_id = o.id) AS items_text
        FROM orders o ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC`).all(...args);
    },

    // ================= settings =================
    getSettings() {
      return Object.fromEntries(q('SELECT key, value FROM settings').all().map((r) => [r.key, r.value]));
    },
    setSettings(obj) {
      tx(db, () => {
        for (const [k, v] of Object.entries(obj)) {
          if (v === undefined) continue;
          if (v === null || v === '') q('DELETE FROM settings WHERE key = ?').run(k);
          else q('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));
        }
      });
    },

    // ================= users =================
    countUsers() { return q('SELECT COUNT(*) AS n FROM users').get().n; },
    listUsers() { return q('SELECT id, name, username, role, perms, active, phone, last_login_at, created_at FROM users ORDER BY active DESC, role, name').all(); },
    getUser(id) { return q('SELECT * FROM users WHERE id = ?').get(id); },
    getUserByUsername(u) { return q('SELECT * FROM users WHERE username = ?').get(String(u || '').trim()); },
    createUser({ name, username, password, role, perms }) {
      name = String(name || '').trim();
      username = String(username || '').trim().toLowerCase();
      if (!name) throw new UserError('Name is required');
      if (!/^[a-z0-9._-]{3,32}$/.test(username)) throw new UserError('Username: 3–32 letters, numbers, dot, dash or underscore');
      if (!ROLES.includes(role)) throw new UserError('Choose a role');
      checkPassword(password);
      try {
        return Number(q('INSERT INTO users (name, username, password_hash, role, perms) VALUES (?,?,?,?,?)').run(name, username, hashPassword(password), role, cleanPerms(perms)).lastInsertRowid);
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) throw new UserError(`Username "${username}" is taken`);
        throw e;
      }
    },
    updateUser(id, { name, role, active, perms }) {
      const u = repo.getUser(id);
      if (!u) throw new UserError('User not found');
      if (!ROLES.includes(role)) throw new UserError('Choose a role');
      const willBeAdmin = role === 'admin' && active;
      if (u.role === 'admin' && u.active && !willBeAdmin) {
        const { n } = q("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id != ?").get(id);
        if (!n) throw new UserError('You can’t remove the last active admin');
      }
      q('UPDATE users SET name = ?, role = ?, active = ? WHERE id = ?').run(String(name || '').trim() || u.name, role, active ? 1 : 0, id);
      if (perms !== undefined) q('UPDATE users SET perms = ? WHERE id = ?').run(cleanPerms(perms), id);
      if (!active) repo.deleteUserSessions(id);
    },
    setPassword(id, password) {
      checkPassword(password);
      q('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), id);
    },
    touchLogin(id) { q("UPDATE users SET last_login_at = datetime('now') WHERE id = ?").run(id); },

    // ================= sessions =================
    createSession(token, userId, ttlMs) {
      q('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
      q('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run(sha256(token), userId, Date.now() + ttlMs);
    },
    sessionUser(token) {
      if (!token) return null;
      return q(`SELECT u.id, u.name, u.username, u.role, u.perms FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token = ? AND s.expires_at > ? AND u.active = 1`).get(sha256(token), Date.now()) || null;
    },
    deleteSession(token) { if (token) q('DELETE FROM sessions WHERE token = ?').run(sha256(token)); },
    deleteUserSessions(userId, exceptToken) {
      q('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(userId, exceptToken ? sha256(exceptToken) : '');
    },

    // ================= API keys =================
    listApiKeys() { return q('SELECT id, name, key_hint, last_used_at, created_at FROM api_keys ORDER BY id DESC').all(); },
    createApiKey(name) {
      name = String(name || '').trim();
      if (!name) throw new UserError('Give the key a name, e.g. "Website"');
      const raw = `ghk_${newToken(24)}`;
      q('INSERT INTO api_keys (name, key_hash, key_hint) VALUES (?,?,?)').run(name, sha256(raw), raw.slice(-4));
      return raw;
    },
    deleteApiKey(id) { q('DELETE FROM api_keys WHERE id = ?').run(id); },
    apiKeyByRaw(raw) {
      if (!raw) return null;
      const k = q('SELECT id, name FROM api_keys WHERE key_hash = ?').get(sha256(raw));
      if (k) q("UPDATE api_keys SET last_used_at = datetime('now') WHERE id = ?").run(k.id);
      return k || null;
    },
  };
  repo.takeStockForPacked();
  // batches that hold more than the product's stock (stock was minus when a purchase came in): cap them to the stock
  for (const r of q('SELECT l.product_id FROM lots l JOIN products p ON p.id = l.product_id GROUP BY l.product_id, p.stock HAVING SUM(l.qty_left) > MAX(p.stock, 0)').all()) trimLots(r.product_id);
  repo.takeWaiting({ name: 'system' }, 'Stock taken for pending order'); // pending orders hold their stock (from the order, not from packing)
  // orders already with the courier before shipped_at existed: take the day they went to the courier from the status history
  q(`UPDATE orders SET shipped_at = (SELECT MIN(e.created_at) FROM order_events e WHERE e.order_id = orders.id AND e.kind = 'status'
      AND (e.message LIKE '%→ shipped%' OR e.message LIKE '%→ in_transit%' OR e.message LIKE '%→ on_hold%' OR e.message LIKE '%→ delivered%' OR e.message LIKE '%→ partial_delivered%'))
    WHERE shipped_at IS NULL AND status IN ('${COURIER_SIDE.join("','")}')`).run();
  return repo;
}

function checkPassword(pw) {
  if (String(pw || '').length < 8) throw new UserError('Password must be at least 8 characters');
}

function daysAgo(n, tz) {
  const hours = Number(String(tz).match(/[-+]?\d+(\.\d+)?/)?.[0] || 0);
  return new Date(Date.now() + hours * 3600e3 - n * 86400e3).toISOString().slice(0, 10);
}
export { daysAgo };

/** SQL expression: 1 if any product in order `o` has less stock than the order needs (for orders not holding stock). */
// Open orders for the same phone: pending, confirmed or with the courier → possible duplicate
export // Reports leave out orders cancelled before they reached the courier (never shipped / Steadfast still in review or pending)
const NOT_EARLY_CANCEL = "NOT (o.status = 'cancelled' AND COALESCE(o.courier_status,'') IN ('','in_review','pending'))";
const DUP_STATUSES = ['pending', 'confirmed', 'shipped', 'in_transit', 'on_hold'];
const DUP_IN = `(${DUP_STATUSES.map((s) => `'${s}'`).join(',')})`;
// cancelled orders never count — also parcels the courier cancelled (e.g. "cancelled_approval_pending")
const dupOpen = (t) => `(${t}.status IN ${DUP_IN} AND COALESCE(${t}.courier_status,'') NOT LIKE '%cancel%')`;
const DUP_SQL = `(${dupOpen('o')} AND (SELECT COUNT(*) FROM orders x WHERE x.customer_phone = o.customer_phone AND ${dupOpen('x')}) > 1)`;

const SHORT_SQL = `(o.stock_held = 0 AND EXISTS (SELECT 1 FROM order_items i JOIN products p ON p.id = i.product_id
  WHERE i.order_id = o.id GROUP BY i.product_id HAVING SUM(i.qty) > MAX(p.stock)))`;

// Which order of the customer this is (old imported orders + not-cancelled orders up to this one); NULL for cancelled orders
const CUST_SEQ = `CASE WHEN o.status != 'cancelled' THEN COALESCE((SELECT old_orders FROM customers WHERE phone = o.customer_phone), 0)
  + (SELECT COUNT(*) FROM orders y WHERE y.customer_phone = o.customer_phone AND y.status != 'cancelled' AND y.id <= o.id) END`;

// Pre book: not yet confirmed by the customer; shows in Pending from 1 day before a dispatch date / 3 days before a receive date.
const PREBOOK_OPEN = 'o.prebook_date IS NOT NULL AND o.prebook_confirmed_at IS NULL';
const PREBOOK_DUE = "date(o.prebook_date, CASE o.prebook_kind WHEN 'receive' THEN '-3 days' ELSE '-1 day' END)";
export const prebookDue = (date, kind) => { const d = new Date(`${date}T00:00:00Z`); d.setUTCDate(d.getUTCDate() - (kind === 'receive' ? 3 : 1)); return d.toISOString().slice(0, 10); };
function prebookInput(d, minDate) {
  if (d.prebook !== '1' && d.prebook !== true) return { date: null, kind: null };
  const date = String(d.prebook_date || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new UserError('Pre book: pick the date');
  if (date < minDate) throw new UserError('Pre book: the date can’t be in the past');
  const kind = d.prebook_kind === 'receive' ? 'receive' : d.prebook_kind === 'dispatch' ? 'dispatch' : null;
  if (!kind) throw new UserError('Pre book: choose Dispatch or Receive');
  return { date, kind };
}

/** Orders list sorting (column ▲▼ buttons). */
export const ORDER_SORTS = {
  date_asc: 'o.created_at ASC, o.id ASC', date_desc: 'o.created_at DESC, o.id DESC',
  inv_asc: 'o.invoice_no ASC', inv_desc: 'o.invoice_no DESC',
  up_asc: "COALESCE(o.consignment_id,'') = '' ASC, uploaded_at ASC, o.id ASC", up_desc: "COALESCE(o.consignment_id,'') = '' ASC, uploaded_at DESC, o.id DESC",
  print_asc: 'o.printed_at IS NULL ASC, o.printed_at ASC, o.id ASC', print_desc: 'o.printed_at IS NULL ASC, o.printed_at DESC, o.id DESC',
};

export function shortageText(short) {
  return `not enough stock for ${short.map((x) => `${x.name} (have ${x.have}, need ${x.need})`).join(', ')}`;
}

export function splitTags(v) {
  return String(v || '').split(',').map((x) => x.trim()).filter(Boolean);
}
