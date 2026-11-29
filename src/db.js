import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const STATUSES = [
  'pending',          // new order, not yet confirmed with the customer
  'confirmed',        // customer confirmed, ready to pack
  'shipped',          // handed to Steadfast (consignment created)
  'in_transit',       // courier is working on it
  'on_hold',          // courier put it on hold
  'delivered',
  'partial_delivered',
  'returned',         // courier cancelled / returned to merchant
  'cancelled',        // cancelled by us before shipping
];

// Statuses that put stock back on the shelf.
export const RESTOCK_STATUSES = new Set(['cancelled', 'returned']);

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
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);
CREATE INDEX IF NOT EXISTS idx_orders_phone ON orders(customer_phone);
CREATE INDEX IF NOT EXISTS idx_orders_cid ON orders(consignment_id);

CREATE TABLE IF NOT EXISTS order_items (
  id         INTEGER PRIMARY KEY,
  order_id   INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id),
  name       TEXT    NOT NULL,
  price      INTEGER NOT NULL,
  qty        INTEGER NOT NULL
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
`;

export function openDb(file) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  return db;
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
export function normalizePhone(raw) {
  let p = String(raw || '').replace(/[^\d]/g, '');
  if (p.startsWith('880')) p = p.slice(2);
  else if (p.startsWith('88') && p.length === 13) p = p.slice(2);
  return /^01[3-9]\d{8}$/.test(p) ? p : null;
}

export function createRepo(db, config) {
  const q = (sql) => db.prepare(sql);

  const addEvent = (orderId, kind, message) =>
    q('INSERT INTO order_events (order_id, kind, message) VALUES (?, ?, ?)').run(orderId, kind, message);

  const repo = {
    // ---------- products ----------
    listProducts({ includeInactive = true } = {}) {
      return q(`SELECT * FROM products ${includeInactive ? '' : 'WHERE active = 1'} ORDER BY active DESC, name`).all();
    },
    getProduct(id) {
      return q('SELECT * FROM products WHERE id = ?').get(id);
    },
    saveProduct({ id, name, sku, price, stock, active }) {
      name = String(name || '').trim();
      if (!name) throw new UserError('Product name is required');
      sku = String(sku || '').trim() || null;
      price = toInt(price);
      stock = toInt(stock);
      if (price < 0) throw new UserError('Price cannot be negative');
      active = active ? 1 : 0;
      try {
        if (id) {
          q('UPDATE products SET name=?, sku=?, price=?, stock=?, active=? WHERE id=?').run(name, sku, price, stock, active, id);
          return Number(id);
        }
        return Number(q('INSERT INTO products (name, sku, price, stock, active) VALUES (?,?,?,?,?)').run(name, sku, price, stock, active).lastInsertRowid);
      } catch (e) {
        if (String(e.message).includes('UNIQUE')) throw new UserError(`SKU "${sku}" is already used by another product`);
        throw e;
      }
    },

    // ---------- orders ----------
    createOrder({ customer_name, customer_phone, customer_address, note, items, delivery_charge, discount, paid }) {
      customer_name = String(customer_name || '').trim();
      customer_address = String(customer_address || '').trim();
      const phone = normalizePhone(customer_phone);
      if (!customer_name) throw new UserError('Customer name is required');
      if (!phone) throw new UserError('Enter a valid Bangladeshi mobile number (01XXXXXXXXX)');
      if (!customer_address) throw new UserError('Delivery address is required');
      const clean = (items || []).filter((i) => i.product_id && toInt(i.qty) > 0);
      if (!clean.length) throw new UserError('Add at least one product');

      return tx(db, () => {
        let subtotal = 0;
        const lines = clean.map((i) => {
          const p = repo.getProduct(Number(i.product_id));
          if (!p) throw new UserError(`Product #${i.product_id} not found`);
          const qty = toInt(i.qty);
          if (p.stock < qty) throw new UserError(`Not enough stock for "${p.name}" (have ${p.stock}, need ${qty})`);
          subtotal += p.price * qty;
          return { p, qty };
        });
        const dc = Math.max(0, toInt(delivery_charge));
        const disc = Math.max(0, toInt(discount));
        const total = Math.max(0, subtotal + dc - disc);
        const pd = Math.min(Math.max(0, toInt(paid)), total);

        const id = Number(q(`INSERT INTO orders (customer_name, customer_phone, customer_address, note, subtotal, delivery_charge, discount, total, paid)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(customer_name, phone, customer_address, String(note || '').trim() || null, subtotal, dc, disc, total, pd).lastInsertRowid);
        const invoice = `${config.invoicePrefix}${String(id).padStart(5, '0')}`;
        q('UPDATE orders SET invoice_no = ? WHERE id = ?').run(invoice, id);

        for (const { p, qty } of lines) {
          q('INSERT INTO order_items (order_id, product_id, name, price, qty) VALUES (?,?,?,?,?)').run(id, p.id, p.name, p.price, qty);
          q('UPDATE products SET stock = stock - ? WHERE id = ?').run(qty, p.id);
        }
        addEvent(id, 'created', `Order created — total ৳${total}`);
        return id;
      });
    },

    getOrder(id) {
      const o = q('SELECT * FROM orders WHERE id = ?').get(id);
      if (!o) return null;
      o.items = q('SELECT * FROM order_items WHERE order_id = ? ORDER BY id').all(id);
      o.events = q('SELECT * FROM order_events WHERE order_id = ? ORDER BY id DESC').all(id);
      o.cod = o.total - o.paid;
      return o;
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

    listOrders({ status, search, limit = 50, offset = 0 } = {}) {
      const where = [];
      const args = [];
      if (status && STATUSES.includes(status)) { where.push('status = ?'); args.push(status); }
      if (search) {
        where.push('(customer_name LIKE ? OR customer_phone LIKE ? OR invoice_no LIKE ? OR consignment_id LIKE ?)');
        const s = `%${search}%`;
        args.push(s, s, s, s);
      }
      const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const rows = q(`SELECT * FROM orders ${w} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...args, limit, offset);
      const { n } = q(`SELECT COUNT(*) AS n FROM orders ${w}`).get(...args);
      return { rows, total: n };
    },

    setStatus(id, status, { source = 'admin', message } = {}) {
      if (!STATUSES.includes(status)) throw new UserError(`Unknown status: ${status}`);
      return tx(db, () => {
        const o = q('SELECT * FROM orders WHERE id = ?').get(id);
        if (!o) throw new UserError('Order not found');
        if (o.status === status) return false;
        q("UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, id);
        if (RESTOCK_STATUSES.has(status) && !o.stock_restored) {
          for (const it of q('SELECT * FROM order_items WHERE order_id = ?').all(id)) {
            if (it.product_id) q('UPDATE products SET stock = stock + ? WHERE id = ?').run(it.qty, it.product_id);
          }
          q('UPDATE orders SET stock_restored = 1 WHERE id = ?').run(id);
        } else if (!RESTOCK_STATUSES.has(status) && o.stock_restored) {
          // re-opened after cancel/return: take the stock out again
          for (const it of q('SELECT * FROM order_items WHERE order_id = ?').all(id)) {
            if (it.product_id) q('UPDATE products SET stock = stock - ? WHERE id = ?').run(it.qty, it.product_id);
          }
          q('UPDATE orders SET stock_restored = 0 WHERE id = ?').run(id);
        }
        addEvent(id, 'status', `${o.status} → ${status} (${source})${message ? ` — ${message}` : ''}`);
        return true;
      });
    },

    recordPayment(id, amount) {
      const o = q('SELECT * FROM orders WHERE id = ?').get(id);
      if (!o) throw new UserError('Order not found');
      const paid = Math.min(Math.max(0, toInt(amount)), o.total);
      q("UPDATE orders SET paid = ?, updated_at = datetime('now') WHERE id = ?").run(paid, id);
      addEvent(id, 'payment', `Advance/paid amount set to ৳${paid} (COD now ৳${o.total - paid})`);
    },

    setConsignment(id, { consignment_id, tracking_code, courier_status }) {
      q(`UPDATE orders SET consignment_id = ?, tracking_code = ?, courier_status = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(String(consignment_id ?? ''), tracking_code ?? null, courier_status ?? null, id);
      addEvent(id, 'courier', `Sent to Steadfast — consignment ${consignment_id}, tracking ${tracking_code ?? '-'}`);
    },

    setCourierStatus(id, courierStatus, message) {
      const o = q('SELECT courier_status, courier_message FROM orders WHERE id = ?').get(id);
      if (!o) return;
      if (o.courier_status === courierStatus && (!message || o.courier_message === message)) return;
      q(`UPDATE orders SET courier_status = ?, courier_message = COALESCE(?, courier_message), updated_at = datetime('now') WHERE id = ?`)
        .run(courierStatus, message ?? null, id);
      addEvent(id, 'courier', `Steadfast status: ${courierStatus}${message ? ` — ${message}` : ''}`);
    },

    addEvent,

    ordersToPoll() {
      return q(`SELECT id, consignment_id FROM orders WHERE consignment_id IS NOT NULL AND consignment_id != ''
        AND status IN ('shipped','in_transit','on_hold') ORDER BY updated_at LIMIT 200`).all();
    },

    dashboard() {
      const byStatus = Object.fromEntries(STATUSES.map((s) => [s, 0]));
      for (const r of q('SELECT status, COUNT(*) AS n FROM orders GROUP BY status').all()) byStatus[r.status] = r.n;
      const today = q("SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS amt FROM orders WHERE date(created_at) = date('now')").get();
      const delivered = q("SELECT COALESCE(SUM(total),0) AS amt FROM orders WHERE status = 'delivered'").get();
      const codPending = q("SELECT COALESCE(SUM(total - paid),0) AS amt FROM orders WHERE status IN ('shipped','in_transit','on_hold')").get();
      const lowStock = q('SELECT * FROM products WHERE active = 1 AND stock <= 5 ORDER BY stock LIMIT 10').all();
      const recent = q('SELECT * FROM orders ORDER BY id DESC LIMIT 10').all();
      return { byStatus, today, deliveredAmount: delivered.amt, codPending: codPending.amt, lowStock, recent };
    },

    exportOrders() {
      return q(`SELECT o.*, (SELECT GROUP_CONCAT(name || ' x' || qty, '; ') FROM order_items WHERE order_id = o.id) AS items_text
        FROM orders o ORDER BY id DESC`).all();
    },

    // ---------- settings ----------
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

    // ---------- courier lists ----------
    ordersReadyToShip() {
      return q(`SELECT * FROM orders WHERE status = 'confirmed' AND (consignment_id IS NULL OR consignment_id = '') ORDER BY id`).all();
    },
    ordersWithCourier() {
      return q(`SELECT * FROM orders WHERE consignment_id IS NOT NULL AND consignment_id != ''
        AND status IN ('shipped','in_transit','on_hold') ORDER BY updated_at DESC LIMIT 200`).all();
    },

    // ---------- sessions ----------
    createSession(token, ttlMs) {
      q('DELETE FROM sessions WHERE expires_at < ?').run(Date.now());
      q('INSERT INTO sessions (token, expires_at) VALUES (?, ?)').run(token, Date.now() + ttlMs);
    },
    validSession(token) {
      if (!token) return false;
      const s = q('SELECT expires_at FROM sessions WHERE token = ?').get(token);
      return Boolean(s && s.expires_at > Date.now());
    },
    deleteSession(token) {
      q('DELETE FROM sessions WHERE token = ?').run(token);
    },
  };
  return repo;
}

export class UserError extends Error {}

function toInt(v) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? n : 0;
}
