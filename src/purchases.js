// Purchases: dashboard, new purchase (stock in + average cost), suppliers with due/credit,
// supplier payments & ledger, expenses.
import { esc, tk, fmtDate, ago, qs } from './views.js';
import * as C from './charts.js';
import { tx } from './db.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT, address TEXT, note TEXT,
  opening_balance INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS purchases (
  id INTEGER PRIMARY KEY, ref_no TEXT, supplier_id INTEGER NOT NULL REFERENCES suppliers(id), date TEXT NOT NULL,
  note TEXT, subtotal INTEGER NOT NULL DEFAULT 0, discount INTEGER NOT NULL DEFAULT 0, shipping INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0, created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS purchase_items (
  id INTEGER PRIMARY KEY, purchase_id INTEGER NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id), name TEXT NOT NULL, qty INTEGER NOT NULL, cost INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS supplier_payments (
  id INTEGER PRIMARY KEY, supplier_id INTEGER NOT NULL REFERENCES suppliers(id), purchase_id INTEGER REFERENCES purchases(id) ON DELETE SET NULL,
  amount INTEGER NOT NULL, method TEXT, note TEXT, date TEXT NOT NULL, created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY, date TEXT NOT NULL, category TEXT NOT NULL, amount INTEGER NOT NULL, method TEXT, note TEXT,
  created_by TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_purch_supplier ON purchases(supplier_id);
CREATE INDEX IF NOT EXISTS idx_purch_date ON purchases(date);
CREATE INDEX IF NOT EXISTS idx_pay_supplier ON supplier_payments(supplier_id);
CREATE INDEX IF NOT EXISTS idx_exp_date ON expenses(date);
`;

export const METHODS = ['Cash', 'bKash', 'Nagad', 'Rocket', 'Bank', 'Card', 'Other'];
export const EXPENSE_CATEGORIES = ['Packaging', 'Delivery / courier', 'Ads & marketing', 'Rent', 'Salary', 'Utilities', 'Internet & software', 'Transport', 'Office', 'Other'];

const int = (v) => { const n = Math.round(Number(v)); return Number.isFinite(n) ? n : 0; };
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));

export function install(ctx) {
  const { on, db, repo, page, send, redirect, formBody, attempt, back, UserError, tz } = ctx;
  db.exec(SCHEMA);
  const q = (sql) => db.prepare(sql);
  for (const [col, ddl] of [['lot_no', 'TEXT'], ['expiry', 'TEXT']]) {
    if (!q('PRAGMA table_info(purchase_items)').all().some((c) => c.name === col)) db.exec(`ALTER TABLE purchase_items ADD COLUMN ${col} ${ddl}`);
  }
  const today = () => new Date(Date.now() + Number(tz.match(/-?\d+/)[0]) * 3600e3).toISOString().slice(0, 10);
  const monthStart = () => `${today().slice(0, 8)}01`;

  // ------------------------------------------------------------ data
  const P = {
    suppliers({ withBalance = true, includeInactive = false } = {}) {
      return q(`SELECT s.*,
          s.opening_balance + COALESCE((SELECT SUM(total) FROM purchases WHERE supplier_id = s.id),0) - COALESCE((SELECT SUM(amount) FROM supplier_payments WHERE supplier_id = s.id),0) AS balance,
          COALESCE((SELECT SUM(total) FROM purchases WHERE supplier_id = s.id),0) AS purchased,
          (SELECT MAX(date) FROM purchases WHERE supplier_id = s.id) AS last_purchase
        FROM suppliers s ${includeInactive ? '' : 'WHERE s.active = 1'} ORDER BY s.name`).all();
    },
    supplier(id) {
      return q(`SELECT s.*, s.opening_balance + COALESCE((SELECT SUM(total) FROM purchases WHERE supplier_id = s.id),0) - COALESCE((SELECT SUM(amount) FROM supplier_payments WHERE supplier_id = s.id),0) AS balance
        FROM suppliers s WHERE id = ?`).get(id);
    },
    saveSupplier({ id, name, phone, address, note, opening_balance, active = true }) {
      name = String(name || '').trim();
      if (!name) throw new UserError('Supplier name is required');
      const vals = [name, String(phone || '').trim() || null, String(address || '').trim() || null, String(note || '').trim() || null, int(opening_balance), active ? 1 : 0];
      if (id) { q('UPDATE suppliers SET name=?, phone=?, address=?, note=?, opening_balance=?, active=? WHERE id=?').run(...vals, id); return Number(id); }
      return Number(q('INSERT INTO suppliers (name, phone, address, note, opening_balance, active) VALUES (?,?,?,?,?,?)').run(...vals).lastInsertRowid);
    },
    createPurchase(d, user) {
      const pid = tx(db, () => {
        let supplierId = Number(d.supplier_id) || null;
        if (!supplierId && String(d.new_supplier || '').trim()) supplierId = P.saveSupplier({ name: d.new_supplier, phone: d.new_supplier_phone });
        if (!supplierId || !P.supplier(supplierId)) throw new UserError('Choose a supplier (or type a new supplier name)');
        if (!P.supplier(supplierId).active) throw new UserError(`${P.supplier(supplierId).name} is inactive — activate the supplier first`);
        const date = isDate(d.date) ? d.date : today();
        const lines = [];
        for (const it of d.items || []) {
          const qty = int(it.qty); const cost = int(it.cost);
          if (!it.product_id && !qty) continue;
          const p = repo.getProduct(Number(it.product_id));
          if (!p) throw new UserError('Choose a product on every line');
          if (qty <= 0) throw new UserError(`${p.name}: quantity must be at least 1`);
          if (cost < 0) throw new UserError(`${p.name}: cost can't be negative`);
          const expiry = String(it.expiry || '').trim().slice(0, 20); // saved exactly as typed (e.g. 123456)
          const lotNo = String(it.lot_no || '').trim().toUpperCase().slice(0, 60); // lot / batch always in capitals
          if (!lotNo) throw new UserError(`${p.name}: enter the lot / batch no.`);
          if (!expiry) throw new UserError(`${p.name}: enter the expiry date`);
          lines.push({ p, qty, cost, lot_no: lotNo, expiry });
        }
        if (!lines.length) throw new UserError('Add at least one product');
        const subtotal = lines.reduce((t, l) => t + l.qty * l.cost, 0);
        const discount = Math.max(0, int(d.discount)); const shipping = Math.max(0, int(d.shipping));
        if (discount > subtotal + shipping) throw new UserError('Discount is larger than the purchase');
        const total = subtotal - discount + shipping;
        const paid = Math.max(0, int(d.paid));
        const id = Number(q('INSERT INTO purchases (ref_no, supplier_id, date, note, subtotal, discount, shipping, total, created_by) VALUES (?,?,?,?,?,?,?,?,?)')
          .run(String(d.ref_no || '').trim() || null, supplierId, date, String(d.note || '').trim() || null, subtotal, discount, shipping, total, user?.name || null).lastInsertRowid);
        const ref = `PO-${String(id).padStart(4, '0')}`;
        // landed cost: spread shipping minus discount over the units by value
        const factor = subtotal ? (subtotal - discount + shipping) / subtotal : 1;
        const at = `${date} ${new Date().toISOString().slice(11, 19)}`;
        for (const { p, qty, cost, lot_no, expiry } of lines) {
          const itemId = Number(q('INSERT INTO purchase_items (purchase_id, product_id, name, qty, cost, lot_no, expiry) VALUES (?,?,?,?,?,?,?)').run(id, p.id, p.name, qty, cost, lot_no || null, expiry || null).lastInsertRowid);
          const landed = Math.round(cost * factor);
          const stockBefore = repo.getProduct(p.id)?.stock ?? 0; // re-read: the same product can be on two lines
          repo.moveStock(p.id, qty, 'Purchase received', { refType: 'purchase', refId: id, note: lot_no ? `${ref} · Lot ${lot_no}` : ref, user });
          repo.addLot({ product_id: p.id, lot_no, expiry, supplier_id: supplierId, purchase_id: id, purchase_item_id: itemId, qty, cost: landed, received_at: at });
          repo.averageIn(p.id, stockBefore, qty, landed); // cost price = weighted average of stock on hand and this purchase
        }
        if (paid) P.addPayment({ supplier_id: supplierId, purchase_id: id, amount: paid, method: d.method, date, note: `Paid with ${ref}` }, user);
        return id;
      });
      repo.takeWaiting(user, `Stock arrived (PO-${String(pid).padStart(4, '0')})`); // pending orders that were waiting for this stock take it now
      return pid;
    },
    /** Purchase lines of a product, newest first, with how many of that bill's units are sold / still on the shelf. */
    linesForProduct(productId) {
      return q(`SELECT pi.*, pu.date, pu.subtotal, pu.total, pu.supplier_id, s.name AS supplier, l.id AS lot_id, l.lot_no, l.expiry, l.cost AS landed, l.qty_left,
          COALESCE((SELECT SUM(a.qty) FROM lot_allocations a WHERE a.lot_id = l.id), 0) AS sold
        FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id JOIN suppliers s ON s.id = pu.supplier_id LEFT JOIN lots l ON l.purchase_item_id = pi.id
        WHERE pi.product_id = ? ORDER BY pu.date DESC, pi.id DESC LIMIT 100`).all(productId);
    },
    /**
     * Purchase correction: a wrong unit cost on a bill. Changes the bill (total → supplier balance), the batch's cost,
     * the cost of every order line that already sold units of this batch (so profit reports change) and the product's
     * average cost for the units still on the shelf. Stock doesn't change. Logged in the stock ledger.
     */
    correctCost(itemId, newCost, user) {
      newCost = Math.round(Number(newCost));
      if (!Number.isFinite(newCost) || newCost < 0) throw new UserError('Enter the correct unit cost (৳0 or more)');
      return tx(db, () => {
        const it = q('SELECT * FROM purchase_items WHERE id = ?').get(itemId);
        if (!it) throw new UserError('Purchase line not found');
        const pu = q('SELECT * FROM purchases WHERE id = ?').get(it.purchase_id);
        const ref = `PO-${String(pu.id).padStart(4, '0')}`;
        if (it.cost === newCost) { // same cost: still put the average cost right (it may have been changed by hand)
          const avg = it.product_id ? P.recostShelf(it.product_id) : null;
          return { ref, changed: 0, orders: 0, sold: 0, left: 0, avg };
        }
        const subtotal = pu.subtotal + (newCost - it.cost) * it.qty;
        const total = Math.max(0, subtotal - pu.discount + pu.shipping);
        q('UPDATE purchase_items SET cost = ? WHERE id = ?').run(newCost, it.id);
        q('UPDATE purchases SET subtotal = ?, total = ? WHERE id = ?').run(subtotal, total, pu.id);
        const lot = q('SELECT * FROM lots WHERE purchase_item_id = ?').get(it.id);
        let orders = 0; let sold = 0; let left = 0;
        if (lot) {
          const landed = Math.round(newCost * (subtotal ? total / subtotal : 1)); // shipping / discount spread as when it was bought
          const d = landed - lot.cost;
          q('UPDATE lots SET cost = ? WHERE id = ?').run(landed, lot.id);
          // units of this batch already sold: their order lines get the corrected cost (reports follow)
          ({ orders, sold } = P.recostSold({ id: lot.id }, landed, ref, it.name, user));
          // units still on the shelf: the product's average cost is worked out again from what's on the shelf
          const pr = repo.getProduct(it.product_id);
          left = Math.min(lot.qty_left, Math.max(0, pr?.stock || 0));
        }
        const avg = it.product_id ? P.recostShelf(it.product_id) : null;
        const st = it.product_id ? (repo.getProduct(it.product_id)?.stock ?? 0) : 0;
        if (it.product_id) q('INSERT INTO stock_moves (product_id, delta, balance, reason, ref_type, ref_id, note, user_name) VALUES (?,?,?,?,?,?,?,?)')
          .run(it.product_id, 0, st, 'Purchase cost corrected', 'purchase', pu.id, `${ref}: ৳${it.cost} → ৳${newCost} × ${it.qty}`, user?.name || null);
        return { ref, changed: 1, orders, sold, left, old: it.cost, now: newCost, qty: it.qty, avg };
      });
    },
    /**
     * Average cost of what's on the shelf, from the batches still holding units (their real bought cost); units with no
     * batch keep the current cost. Used after a correction so a hand-changed or wrong cost can't stack up.
     * Returns { before, after } or null when nothing is on the shelf.
     */
    recostShelf(productId) {
      const pr = repo.getProduct(productId);
      if (!pr || pr.stock <= 0) return null;
      const lots = q('SELECT qty_left, cost FROM lots WHERE product_id = ? AND qty_left > 0').all(productId);
      const inLots = lots.reduce((t, l) => t + l.qty_left, 0);
      if (!inLots) return null;
      const free = Math.max(0, pr.stock - inLots);
      const c = Math.max(0, Math.round((lots.reduce((t, l) => t + l.qty_left * l.cost, 0) + free * (pr.cost || 0)) / (inLots + free)));
      if (c !== pr.cost) q('UPDATE products SET cost = ?, untracked_cost = ? WHERE id = ?').run(c, c, productId);
      return { before: pr.cost, after: c };
    },
    /**
     * Units of a batch already sold: their order lines get the batch's real cost (so profit reports are right).
     * A line that took units from other batches too moves only for its share. Returns { orders, sold }.
     */
    recostSold(lot, landed, ref, name, user) {
      let orders = 0; let sold = 0;
      for (const a of q('SELECT a.order_item_id, SUM(a.qty) AS n, i.qty AS line_qty, i.cost, i.order_id FROM lot_allocations a JOIN order_items i ON i.id = a.order_item_id WHERE a.lot_id = ? GROUP BY a.order_item_id').all(lot.id)) {
        const c = Math.max(0, Math.round(a.cost + ((landed - a.cost) * a.n) / Math.max(1, a.line_qty)));
        sold += a.n;
        if (c === a.cost) continue;
        q('UPDATE order_items SET cost = ? WHERE id = ?').run(c, a.order_item_id);
        repo.addEvent(a.order_id, 'stock', `Cost corrected from ${ref} (${name}): ৳${a.cost} → ৳${c} per unit`, user?.name);
        orders++;
      }
      return { orders, sold };
    },
    /**
     * Purchase correction: a wrong quantity on a bill. The bill total (→ supplier balance) follows. The bill's batch is
     * set to hold (new quantity − already sold); stock moves only by what the batch really changes, so a stock that was
     * already counted right stays as it is. Sold units of the bill get its real cost (reports). Logged in the stock ledger.
     */
    correctQty(itemId, newQty, user) {
      newQty = Math.round(Number(newQty));
      if (!Number.isFinite(newQty) || newQty < 1) throw new UserError('Enter the correct quantity (1 or more)');
      const r = tx(db, () => {
        const it = q('SELECT * FROM purchase_items WHERE id = ?').get(itemId);
        if (!it) throw new UserError('Purchase line not found');
        const pu = q('SELECT * FROM purchases WHERE id = ?').get(it.purchase_id);
        const ref = `PO-${String(pu.id).padStart(4, '0')}`;
        const delta = newQty - it.qty;
        if (!delta) return { ref, changed: 0 };
        const lot = q('SELECT * FROM lots WHERE purchase_item_id = ?').get(it.id);
        const sold = lot ? q('SELECT COALESCE(SUM(qty),0) AS n FROM lot_allocations WHERE lot_id = ?').get(lot.id).n : 0;
        if (newQty < sold) throw new UserError(`${sold} of this bill's ${it.name} are already sold — the quantity can't be less than ${sold}`);
        const pr = it.product_id ? repo.getProduct(it.product_id) : null;
        const subtotal = pu.subtotal + delta * it.cost;
        const total = Math.max(0, subtotal - pu.discount + pu.shipping);
        q('UPDATE purchase_items SET qty = ? WHERE id = ?').run(newQty, it.id);
        q('UPDATE purchases SET subtotal = ?, total = ? WHERE id = ?').run(subtotal, total, pu.id);
        const note = `${ref}: quantity ${it.qty} → ${newQty}`;
        const before = pr ? pr.stock : 0;
        let move = 0; let re = { orders: 0, sold: 0 };
        if (pr) {
          // how much the stock really changes: the batch now holds (quantity − sold); without a batch, the difference (never below 0)
          move = lot ? (newQty - sold) - lot.qty_left : delta;
          if (move < 0) move = -Math.min(-move, Math.max(0, pr.stock));
          if (lot) q('UPDATE lots SET qty_in = ?, qty_left = ? WHERE id = ?').run(newQty, Math.max(0, lot.qty_left + move), lot.id);
          if (move) repo.moveStock(pr.id, move, 'Purchase quantity corrected', { refType: 'purchase', refId: pu.id, note, user });
          else q('INSERT INTO stock_moves (product_id, delta, balance, reason, ref_type, ref_id, note, user_name) VALUES (?,?,?,?,?,?,?,?)')
            .run(pr.id, 0, pr.stock, 'Purchase quantity corrected (stock already right)', 'purchase', pu.id, note, user?.name || null);
          if (lot) re = P.recostSold(lot, lot.cost, ref, it.name, user);
          P.recostShelf(pr.id);
        }
        const after = pr ? repo.getProduct(pr.id).stock : 0;
        return { ref, changed: 1, old: it.qty, now: newQty, before, after, total, oldTotal: pu.total, ...re };
      });
      if (r.changed && r.after > r.before) repo.takeWaiting(user, `Stock arrived (${r.ref} corrected)`);
      return r;
    },
    deletePurchase(id, user) {
      return tx(db, () => {
        const p = q('SELECT * FROM purchases WHERE id = ?').get(id);
        if (!p) throw new UserError('Purchase not found');
        const ref = `PO-${String(id).padStart(4, '0')}`;
        for (const it of q('SELECT * FROM purchase_items WHERE purchase_id = ?').all(id)) {
          const prod = it.product_id && repo.getProduct(it.product_id);
          if (prod && prod.stock < it.qty) throw new UserError(`Can't delete: only ${prod.stock} × ${prod.name} left in stock (purchase added ${it.qty})`);
        }
        const used = q('SELECT COUNT(*) AS n FROM lot_allocations a JOIN lots l ON l.id = a.lot_id WHERE l.purchase_id = ?').get(id).n;
        if (used) throw new UserError(`Can't delete: units from this purchase's lots are already in customer orders`);
        q('DELETE FROM lots WHERE purchase_id = ?').run(id);
        const factor = p.subtotal ? p.total / p.subtotal : 1;
        for (const it of q('SELECT * FROM purchase_items WHERE purchase_id = ?').all(id)) {
          if (it.product_id) repo.averageOut(it.product_id, it.qty, Math.round(it.cost * factor));
          if (it.product_id) repo.moveStock(it.product_id, -it.qty, 'Purchase deleted', { refType: 'purchase', refId: id, note: ref, user });
        }
        q('DELETE FROM supplier_payments WHERE purchase_id = ?').run(id);
        q('DELETE FROM purchases WHERE id = ?').run(id);
      });
    },
    addPayment({ supplier_id, purchase_id = null, amount, method, date, note }, user) {
      const amt = int(amount);
      if (amt <= 0) throw new UserError('Payment amount must be more than 0');
      if (!P.supplier(Number(supplier_id))) throw new UserError('Supplier not found');
      q('INSERT INTO supplier_payments (supplier_id, purchase_id, amount, method, note, date, created_by) VALUES (?,?,?,?,?,?,?)')
        .run(Number(supplier_id), purchase_id ? Number(purchase_id) : null, amt, METHODS.includes(method) ? method : 'Cash', String(note || '').trim() || null, isDate(date) ? date : today(), user?.name || null);
    },
    purchase(id) {
      const p = q('SELECT p.*, s.name AS supplier FROM purchases p JOIN suppliers s ON s.id = p.supplier_id WHERE p.id = ?').get(id);
      if (!p) return null;
      p.items = q('SELECT * FROM purchase_items WHERE purchase_id = ?').all(id);
      p.payments = q('SELECT * FROM supplier_payments WHERE purchase_id = ? ORDER BY date, id').all(id);
      p.paid = p.payments.reduce((t, x) => t + x.amount, 0);
      p.ref = `PO-${String(id).padStart(4, '0')}`;
      return p;
    },
    purchases({ supplierId, from, to, limit = 100 } = {}) {
      const where = []; const args = [];
      if (supplierId) { where.push('p.supplier_id = ?'); args.push(supplierId); }
      if (isDate(from)) { where.push('p.date >= ?'); args.push(from); }
      if (isDate(to)) { where.push('p.date <= ?'); args.push(to); }
      return q(`SELECT p.*, s.name AS supplier, COALESCE((SELECT SUM(amount) FROM supplier_payments WHERE purchase_id = p.id),0) AS paid,
          (SELECT COUNT(*) FROM purchase_items WHERE purchase_id = p.id) AS lines, (SELECT SUM(qty) FROM purchase_items WHERE purchase_id = p.id) AS units
        FROM purchases p JOIN suppliers s ON s.id = p.supplier_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY p.date DESC, p.id DESC LIMIT ?`).all(...args, limit);
    },
    /** Every product bought, one row per purchase line, newest first (all purchases in one list). */
    history({ search = '', supplierId, from, to, limit = 50, offset = 0 } = {}) {
      const where = []; const args = [];
      if (supplierId) { where.push('p.supplier_id = ?'); args.push(supplierId); }
      if (isDate(from)) { where.push('p.date >= ?'); args.push(from); }
      if (isDate(to)) { where.push('p.date <= ?'); args.push(to); }
      for (const w of String(search).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5)) {
        where.push("LOWER(i.name || ' ' || COALESCE(pr.sku, '') || ' ' || COALESCE(i.lot_no, '')) LIKE ?"); args.push(`%${w}%`);
      }
      const from_ = `FROM purchase_items i JOIN purchases p ON p.id = i.purchase_id JOIN suppliers s ON s.id = p.supplier_id LEFT JOIN products pr ON pr.id = i.product_id
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`;
      const sum = q(`SELECT COUNT(*) AS lines, COALESCE(SUM(i.qty), 0) AS units, COALESCE(SUM(i.qty * i.cost), 0) AS amount, COUNT(DISTINCT p.id) AS purchases ${from_}`).get(...args);
      const rows = q(`SELECT i.*, p.date, p.id AS purchase_id, s.name AS supplier, p.supplier_id, pr.sku ${from_} ORDER BY p.date DESC, p.id DESC, i.id LIMIT ? OFFSET ?`).all(...args, limit, offset);
      return { rows, ...sum };
    },
    ledger(supplierId) {
      const s = P.supplier(supplierId);
      const rows = [
        ...q('SELECT id, date, total AS debit, 0 AS credit, ref_no, created_at FROM purchases WHERE supplier_id = ?').all(supplierId).map((r) => ({ ...r, type: 'Purchase', ref: `PO-${String(r.id).padStart(4, '0')}`, link: `/purchases/${r.id}` })),
        ...q('SELECT id, date, 0 AS debit, amount AS credit, method, note, purchase_id, created_at FROM supplier_payments WHERE supplier_id = ?').all(supplierId).map((r) => ({ ...r, type: `Payment (${r.method || 'Cash'})`, ref: r.purchase_id ? `PO-${String(r.purchase_id).padStart(4, '0')}` : '', link: r.purchase_id ? `/purchases/${r.purchase_id}` : null })),
      ].sort((a, b) => a.date.localeCompare(b.date) || a.created_at.localeCompare(b.created_at));
      let bal = s.opening_balance;
      for (const r of rows) { bal += r.debit - r.credit; r.balance = bal; }
      return rows;
    },
    addExpense({ date, category, amount, method, note }, user) {
      const amt = int(amount);
      if (amt <= 0) throw new UserError('Amount must be more than 0');
      const cat = String(category || '').trim().slice(0, 40);
      if (!cat) throw new UserError('Choose a category');
      q('INSERT INTO expenses (date, category, amount, method, note, created_by) VALUES (?,?,?,?,?,?)')
        .run(isDate(date) ? date : today(), cat, amt, METHODS.includes(method) ? method : 'Cash', String(note || '').trim() || null, user?.name || null);
    },
    expenses({ from, to } = {}) {
      return q(`SELECT * FROM expenses WHERE date >= ? AND date <= ? ORDER BY date DESC, id DESC`).all(isDate(from) ? from : '0000-01-01', isDate(to) ? to : '9999-12-31');
    },
    expenseTotals({ from, to } = {}) {
      return q(`SELECT category AS label, SUM(amount) AS value FROM expenses WHERE date >= ? AND date <= ? GROUP BY category ORDER BY value DESC`).all(isDate(from) ? from : '0000-01-01', isDate(to) ? to : '9999-12-31');
    },
    purchaseTotal({ from, to } = {}) {
      return q('SELECT COALESCE(SUM(total),0) AS t, COUNT(*) AS n FROM purchases WHERE date >= ? AND date <= ?').get(from, to);
    },
  };
  ctx.purchases = P;

  // ------------------------------------------------------------ views
  const tabs = (on) => `<div class="row"><h1>Purchases</h1><div class="actions"><a class="btn ghost" href="/purchases/expenses">+ Expense</a><a class="btn" href="/purchases/new">+ New purchase</a></div></div>
<nav class="tabs">${[['dash', '/purchases', 'Dashboard'], ['new', '/purchases/new', 'New purchase'], ['list', '/purchases/list', 'All purchases'], ['history', '/purchases/history', 'Purchase history'], ['correct', '/purchases/correction', '✏️ Correction'], ['suppliers', '/purchases/suppliers', 'Suppliers'], ['expenses', '/purchases/expenses', 'Expenses']]
  .map(([k, href, t]) => `<a href="${href}" class="${k === on ? 'on' : ''}">${t}</a>`).join('')}</nav>`;
  const balanceCell = (b) => (b > 0 ? `<b class="error-text">${tk(b)} due</b>` : b < 0 ? `<b class="ok-text">${tk(-b)} credit</b>` : '<span class="muted">settled</span>');
  const payState = (p) => (p.paid >= p.total ? '<span class="badge s-delivered">paid</span>' : p.paid > 0 ? '<span class="badge s-on_hold">partly paid</span>' : '<span class="badge s-cancelled">unpaid</span>');
  const activeToggle = (s) => `<form method="post" action="/purchases/suppliers/${s.id}/active" class="inline toggle-form"><input type="hidden" name="active" value="${s.active ? '0' : '1'}">
    <button class="switch ${s.active ? 'on' : ''}" title="${s.active ? 'Click to deactivate' : 'Click to activate'}" aria-label="${s.active ? 'Deactivate' : 'Activate'} ${esc(s.name)}"><i></i><span>${s.active ? 'Active' : 'Inactive'}</span></button></form>`;
  const methodOpts = (sel) => METHODS.map((m) => `<option ${m === sel ? 'selected' : ''}>${m}</option>`).join('');
  const purchaseTable = (rows) => (rows.length ? `<table><thead><tr><th>Ref</th><th>Date</th><th>Supplier</th><th class="r">Items</th><th class="r">Total</th><th class="r">Paid</th><th>Status</th></tr></thead><tbody>
    ${rows.map((p) => `<tr><td><a href="/purchases/${p.id}"><b>PO-${String(p.id).padStart(4, '0')}</b></a>${p.ref_no ? `<br><small class="muted">${esc(p.ref_no)}</small>` : ''}</td><td>${esc(p.date)}</td>
      <td><a href="/purchases/suppliers/${p.supplier_id}">${esc(p.supplier)}</a></td><td class="r">${p.units || 0}</td><td class="r">${tk(p.total)}</td><td class="r">${tk(p.paid)}</td><td>${payState(p)}</td></tr>`).join('')}</tbody></table>`
    : '<p class="muted empty">No purchases yet.</p>');

  on('GET', '/purchases', (req, res) => {
    const ms = monthStart(); const t = today();
    const month = P.purchaseTotal({ from: ms, to: t });
    const sups = P.suppliers();
    const due = sups.filter((s) => s.balance > 0).reduce((a, s) => a + s.balance, 0);
    const credit = sups.filter((s) => s.balance < 0).reduce((a, s) => a - s.balance, 0);
    const exp = P.expenseTotals({ from: ms, to: t });
    const months = [];
    for (let k = 5; k >= 0; k--) {
      const d = new Date(`${ms}T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() - k);
      const from = d.toISOString().slice(0, 10); const e = new Date(d); e.setUTCMonth(e.getUTCMonth() + 1); e.setUTCDate(0);
      months.push({ label: d.toLocaleString('en', { month: 'short', timeZone: 'UTC' }), value: P.purchaseTotal({ from, to: e.toISOString().slice(0, 10) }).t });
    }
    const body = `${tabs('dash')}
${C.kpis([
  { label: 'Purchases this month', value: month.t, money: true, sub: `${month.n} purchase${month.n === 1 ? '' : 's'}` },
  { label: 'You owe suppliers', value: due, money: true, href: '/purchases/suppliers', cls: due ? 'hot' : '' },
  { label: 'Supplier credit', value: credit, money: true, sub: 'advance paid', href: '/purchases/suppliers' },
  { label: 'Expenses this month', value: exp.reduce((a, x) => a + x.value, 0), money: true, href: '/purchases/expenses' },
  { label: 'Suppliers', value: sups.length, href: '/purchases/suppliers' },
])}
<div class="grid2 wide-left">
  <section class="card"><h2>Purchases · last 6 months</h2>${C.bars(months)}</section>
  <section class="card"><h2>Biggest dues</h2>${C.hbars(sups.filter((s) => s.balance > 0).sort((a, b) => b.balance - a.balance).slice(0, 6).map((s) => ({ label: s.name, value: s.balance, color: '#d9644a' })), { money: true })}</section>
</div>
<div class="grid2 wide-left">
  <section class="card flush"><div class="row pad"><h2>Recent purchases</h2><a href="/purchases/list">All →</a></div>${purchaseTable(P.purchases({ limit: 8 }))}</section>
  <section class="card"><h2>Expenses this month</h2>${C.donut(exp, { center: tk(exp.reduce((a, x) => a + x.value, 0)), money: true })}</section>
</div>`;
    page(req, res, 'Purchases', body, { active: 'purchases' });
  }, { perm: 'purchases.dashboard:view' });

  const newView = (req, res, extra = {}, status = 200) => {
    const prods = repo.listProducts({ includeInactive: false });
    // previous purchase price of each product (unit cost on its latest purchase line)
    const lastCost = new Map(q('SELECT pi.product_id, pi.cost FROM purchase_items pi WHERE pi.id IN (SELECT MAX(id) FROM purchase_items WHERE product_id IS NOT NULL GROUP BY product_id)').all().map((r) => [r.product_id, r.cost]));
    // batch (lot no.) and expiry of each product's latest purchase line — shown in the search list and offered as "same as last batch"
    const lastLot = new Map(q("SELECT pi.product_id, pi.lot_no, pi.expiry FROM purchase_items pi WHERE pi.id IN (SELECT MAX(id) FROM purchase_items WHERE product_id IS NOT NULL AND COALESCE(lot_no, '') != '' GROUP BY product_id)").all().map((r) => [r.product_id, { lot: r.lot_no, exp: r.expiry || '' }]));
    const sp = req.url_.searchParams;
    const preset = extra.values?.items || sp.getAll('pick').map((x) => { const [id, qty] = x.split(':'); const p = repo.getProduct(Number(id)); return p ? { product_id: p.id, qty: Number(qty) || 1, cost: lastCost.get(p.id) ?? p.cost } : null; }).filter(Boolean);
    const v = extra.values || {};
    // catalogue for the product search box (any part of name / SKU); best sellers suggested before typing
    const sold = repo.soldQtyByProduct();
    const low = ctx.S().lowStock;
    const s30 = repo.soldRecent(30);
    const catalog = prods.map((p) => ({ id: p.id, name: p.name, sku: p.sku || '', cost: lastCost.get(p.id) ?? (p.cost || 0), stock: p.stock, img: p.image_url || '', cat: p.category || '', sold: sold.get(p.id) || 0, s30: s30.get(p.id) || 0, fav: p.favorite ? 1 : 0, low: p.stock <= (p.reorder_level ?? low) ? 1 : 0, ...(lastLot.has(p.id) ? { lot: lastLot.get(p.id).lot, exp: lastLot.get(p.id).exp } : {}) }));
    page(req, res, 'New purchase', `${tabs('new')}
${extra.error ? `<p class="error">${esc(extra.error)}</p>` : ''}
<form method="post" action="/purchases" id="purchase-form" data-items='${esc(JSON.stringify(preset))}'>
<div class="grid2 wide-left"><div>
<section class="card"><h2>Supplier</h2>
  <div class="grid2"><label>Supplier <select name="supplier_id"><option value="">— new supplier —</option>${P.suppliers().map((s) => `<option value="${s.id}" ${String(s.id) === String(v.supplier_id || sp.get('supplier') || '') ? 'selected' : ''}>${esc(s.name)}${s.balance ? ` · ${s.balance > 0 ? `${tk(s.balance)} due` : `${tk(-s.balance)} credit`}` : ''}</option>`).join('')}</select></label>
  <label>Date <input type="date" name="date" value="${esc(v.date || today())}"></label></div>
  <div class="grid2 new-sup"><label>New supplier name <input name="new_supplier" value="${esc(v.new_supplier)}"></label><label>Phone <input name="new_supplier_phone" value="${esc(v.new_supplier_phone)}"></label></div>
  <label>Supplier invoice / memo no. <input name="ref_no" value="${esc(v.ref_no)}"></label>
</section>
<section class="card"><h2>Products received</h2>
  <div class="qpick" data-qpick="purchase" data-catalog="p-catalog" data-tbody="#p-items tbody">
      <div class="qp-top"><b>Click to add products</b><small class="muted">★ = favourite</small></div>
      <div class="qp-filters">
        <label>Code / SKU <input type="search" class="qp-sku" placeholder="Type or scan…" autocomplete="off" inputmode="numeric"></label>
        <label>Name <input type="search" class="qp-name" placeholder="Type to search…" autocomplete="off"></label>
        <button type="button" class="qp-favbtn" aria-pressed="false" title="Show favourites only">★</button>
      </div>
      <div class="qp-list" role="list"></div>
    </div>
  <div class="psearch" id="pp-search" hidden>
    <span class="psearch-ic" aria-hidden="true">⌕</span>
    <input type="search" id="pp-search-input" placeholder="Search product — type any part of the name or SKU" autocomplete="off" role="combobox" aria-expanded="false" aria-controls="pp-search-list" aria-label="Search product">
    <kbd>↑↓ Enter</kbd>
    <ul class="psearch-list" id="pp-search-list" role="listbox" hidden></ul>
  </div>
  <script type="application/json" id="p-catalog">${JSON.stringify(catalog).replace(/</g, '\\u003c')}</script>
  <table class="items" id="p-items"><thead><tr><th>Product</th><th class="w-lot">Lot / batch no. <span class="req">*</span></th><th class="w-exp">Expiry <span class="req">*</span></th><th class="w-qty">Qty</th><th class="w-amt">Unit cost</th><th class="r w-amt">Amount</th><th class="w1"></th></tr></thead><tbody></tbody></table>
  <p class="muted items-empty" id="p-items-empty">No products yet — search above and press Enter to add.</p>
  <template id="p-row"><tr><td class="it-prod"><input type="hidden" name="product_id"><span class="it-img"></span><span><b class="it-name"></b><small class="muted it-meta"></small></span></td>
    <td><input name="lot_no" class="in-lot" placeholder="e.g. B2412" autocapitalize="characters" spellcheck="false" maxlength="60" autocomplete="off" required aria-label="Lot / batch no. (required)"><label class="same-lot" hidden><input type="checkbox" class="use-last"> <span>Old batch <b class="sl-txt"></b></span></label></td><td><input name="expiry" class="exp-in" inputmode="numeric" maxlength="20" autocomplete="off" required aria-label="Expiry (as written on the box)"></td>
    <td><input type="number" name="qty" min="1" value="1" class="in-qty" aria-label="Quantity"></td>
    <td><span class="money"><input type="number" name="cost" min="0" value="0" class="in-cost" aria-label="Unit cost (৳)"></span></td><td class="r line">৳0</td><td><button type="button" class="link remove" aria-label="Remove">✕</button></td></tr></template>
  <p class="muted">Stock goes up as soon as you save. Cost price is the weighted average: (stock on hand × old cost + new qty × new cost) ÷ (stock on hand + new qty), with shipping and discount spread over the new cost. Each line becomes a lot; orders take the oldest lot first (first in, first out) and the lot no. and expiry print on the customer invoice.</p>
</section></div>
<div><section class="card sticky"><h2>Payment</h2>
  <div class="grid2"><label>Discount <input type="number" name="discount" min="0" value="${esc(v.discount ?? 0)}"></label><label>Shipping / carriage <input type="number" name="shipping" min="0" value="${esc(v.shipping ?? 0)}"></label></div>
  <dl class="summary"><dt>Total products</dt><dd id="p-lines">0</dd><dt>Total quantity</dt><dd id="p-units">0</dd><dt>Subtotal</dt><dd id="p-sub">৳0</dd><dt>Total</dt><dd id="p-total" class="big">৳0</dd></dl>
  <div class="grid2"><label>Paid now <input type="number" name="paid" min="0" value="${esc(v.paid ?? 0)}"></label><label>Method <select name="method">${methodOpts(v.method)}</select></label></div>
  <p class="muted" id="p-due"></p>
  <label>Note <textarea name="note" rows="2">${esc(v.note)}</textarea></label>
  <button class="btn block">Save purchase &amp; add stock</button>
</section></div></div></form>`, { status, active: 'purchases' });
  };
  on('GET', '/purchases/new', (req, res) => newView(req, res), { perm: 'purchases.purchases:edit' });
  on('POST', '/purchases', async (req, res) => {
    const b = await formBody(req);
    const values = Object.fromEntries(b);
    const pids = b.getAll('product_id'); const qtys = b.getAll('qty'); const costs = b.getAll('cost'); const lotNos = b.getAll('lot_no'); const exps = b.getAll('expiry');
    values.items = pids.map((p, i) => ({ product_id: p, qty: qtys[i], cost: costs[i], lot_no: lotNos[i] || '', expiry: exps[i] || '' }));
    try {
      const id = P.createPurchase(values, req.user);
      const flagged = ctx.auditor ? ctx.auditor.purchaseSaved(id, req.user, { warned: values.audit_ack === '1' }) : [];
      const warn = ctx.checkPurchase ? ctx.checkPurchase(id) : [];
      const admin = ctx.can(req.user, 'admin');
      const aud = admin && flagged.length ? `🛡 Auditor raised ${flagged.length} alert${flagged.length === 1 ? '' : 's'}${flagged.some((a) => a.risk >= 80) ? ' (critical)' : ''}: ${flagged[0].reason}` : '';
      redirect(res, `/purchases/${id}`, warn.length
        ? { type: 'warn', text: `Purchase saved — stock added. 🤖 Please check: ${warn.slice(0, 2).map((f) => `${f.product.name}: ${f.detail}`).join(' · ')}${aud ? ` · ${aud}` : ''}`, link: aud ? { href: ctx.auditorLink ? ctx.auditorLink(req.user) : '/inventory/auditor', label: 'Review alerts' } : { href: '/inventory/checker', label: 'Open checker' } }
        : aud ? { type: 'warn', text: `Purchase saved — stock added. ${aud}`, link: { href: ctx.auditorLink ? ctx.auditorLink(req.user) : '/inventory/auditor', label: 'Review alerts' } }
          : { type: 'ok', text: `Purchase saved — stock added` });
    } catch (e) {
      if (!(e instanceof UserError)) throw e;
      newView(req, res, { error: e.message, values }, 400);
    }
  }, { perm: 'purchases.purchases:edit' });

  on('GET', '/purchases/list', (req, res) => {
    const sp = req.url_.searchParams;
    const f = { supplier: Number(sp.get('supplier')) || '', from: sp.get('from') || '', to: sp.get('to') || '' };
    const rows = P.purchases({ supplierId: f.supplier, from: f.from, to: f.to, limit: 500 });
    page(req, res, 'All purchases', `${tabs('list')}
<form class="filters" method="get"><select name="supplier"><option value="">All suppliers</option>${P.suppliers({ includeInactive: true }).map((s) => `<option value="${s.id}" ${s.id === f.supplier ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
<input type="date" name="from" value="${esc(f.from)}"><input type="date" name="to" value="${esc(f.to)}"><button class="btn ghost">Filter</button></form>
<p class="muted">${rows.length} purchases · ${tk(rows.reduce((a, p) => a + p.total, 0))} · paid ${tk(rows.reduce((a, p) => a + p.paid, 0))}</p>
<div class="card flush">${purchaseTable(rows)}</div>`, { active: 'purchases' });
  }, { perm: 'purchases.purchases:view' });

  on('GET', '/purchases/history', (req, res) => {
    const sp = req.url_.searchParams;
    const f = { q: String(sp.get('q') || '').trim().slice(0, 80), supplier: Number(sp.get('supplier')) || '', from: sp.get('from') || '', to: sp.get('to') || '' };
    const per = [50, 100, 200].includes(Number(sp.get('per'))) ? Number(sp.get('per')) : 50;
    const csv = sp.get('format') === 'csv';
    const pg = Math.max(1, Number(sp.get('page')) || 1);
    const h = P.history({ search: f.q, supplierId: f.supplier, from: f.from, to: f.to, limit: csv ? 100000 : per, offset: csv ? 0 : (pg - 1) * per });
    const ref = (id) => `PO-${String(id).padStart(4, '0')}`;
    if (csv) {
      const cell = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
      const lines = [['Date', 'Purchase', 'Supplier', 'Product', 'SKU', 'Lot / batch', 'Expiry', 'Qty', 'Unit cost', 'Amount'].join(',')]
        .concat(h.rows.map((r) => [r.date, ref(r.purchase_id), r.supplier, r.name, r.sku || '', r.lot_no || '', r.expiry || '', r.qty, r.cost, r.qty * r.cost].map(cell).join(',')));
      res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="purchase-history.csv"' });
      return res.end(`﻿${lines.join('\n')}`);
    }
    const qs = (extra) => { const u = new URLSearchParams(); for (const [k, v] of Object.entries({ q: f.q, supplier: f.supplier, from: f.from, to: f.to, per: per === 50 ? '' : per, ...extra })) if (v) u.set(k, v); const s = u.toString(); return s ? `?${s}` : ''; };
    const pages = Math.max(1, Math.ceil(h.lines / per));
    page(req, res, 'Purchase history', `${tabs('history')}
<p class="muted">Every product you bought, from all purchases in one list. Search a product to see each time you bought it, its batch, expiry and price.</p>
<section class="card flush ptable-card" data-live-results>
<form class="ptoolbar hist-tools" method="get">
  <div class="psearch-box"><span aria-hidden="true">⌕</span><input name="q" type="search" placeholder="Search product, SKU or lot no." value="${esc(f.q)}" autocomplete="off" data-live-search></div>
  <select name="supplier" aria-label="Supplier" data-autosubmit><option value="">All suppliers</option>${P.suppliers({ includeInactive: true }).map((s) => `<option value="${s.id}" ${s.id === f.supplier ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
  <span class="hist-dates"><input type="date" name="from" value="${esc(f.from)}" aria-label="From date" data-autosubmit><span class="muted">to</span><input type="date" name="to" value="${esc(f.to)}" aria-label="To date" data-autosubmit></span>
  <label class="per">Show <select name="per" data-autosubmit>${[50, 100, 200].map((n) => `<option ${n === per ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
</form>
<div class="hist-sum pad"><span><b>${h.lines}</b> product lines</span><span><b>${h.units}</b> units</span><span><b>${tk(h.amount)}</b> total cost</span><span>from <b>${h.purchases}</b> purchase${h.purchases === 1 ? '' : 's'}</span>
  ${h.lines ? `<a class="btn ghost sm" href="/purchases/history${qs({ format: 'csv' })}">Download CSV</a>` : ''}</div>
<div class="table-wrap">${h.rows.length ? `<table><thead><tr><th>Date</th><th>Purchase</th><th>Supplier</th><th>Product</th><th>Lot / batch</th><th>Expiry</th><th class="r">Qty</th><th class="r">Unit cost</th><th class="r">Amount</th></tr></thead><tbody>
${h.rows.map((r) => `<tr><td>${esc(r.date)}</td><td><a href="/purchases/${r.purchase_id}">${ref(r.purchase_id)}</a></td><td><a href="/purchases/suppliers/${r.supplier_id}">${esc(r.supplier)}</a></td>
<td>${r.product_id ? `<a href="/inventory/ledger?product=${r.product_id}">${esc(r.name)}</a>` : esc(r.name)}${r.sku ? `<br><small class="muted">${esc(r.sku)}</small>` : ''}</td>
<td>${r.lot_no ? esc(r.lot_no) : '<span class="muted">—</span>'}</td><td>${r.expiry ? esc(r.expiry) : '<span class="muted">—</span>'}</td>
<td class="r">${r.qty}</td><td class="r">${tk(r.cost)}</td><td class="r">${tk(r.qty * r.cost)}</td></tr>`).join('')}
</tbody></table>` : `<p class="empty pad">${f.q || f.supplier || f.from || f.to ? 'No purchased product matches these filters.' : 'No purchases yet. <a href="/purchases/new">Add your first purchase</a>.'}</p>`}</div>
${pages > 1 ? `<div class="pfoot pad"><span class="muted">Page ${pg} of ${pages}</span><span class="pager">${pg > 1 ? `<a class="btn ghost sm" href="/purchases/history${qs({ page: pg - 1 })}">‹ Previous</a>` : ''}${pg < pages ? `<a class="btn ghost sm" href="/purchases/history${qs({ page: pg + 1 })}">Next ›</a>` : ''}</span></div>` : ''}
</section>`, { active: 'purchases' });
  }, { perm: 'purchases.purchases:view' });

  // ------------------------------------------------------------ purchase correction (wrong unit cost on a bill)
  on('GET', '/purchases/correction', (req, res) => {
    const sp = req.url_.searchParams;
    const search = String(sp.get('q') || '').trim();
    const pid = Number(sp.get('product')) || 0;
    const prod = pid ? repo.getProduct(pid) : null;
    const found = search && !prod ? repo.listProducts({ search }).slice(0, 30) : [];
    const lines = prod ? P.linesForProduct(prod.id) : [];
    page(req, res, 'Purchase correction', `${tabs('correct')}
<section class="card"><h2>✏️ Purchase correction <small class="muted">a wrong quantity or unit cost on a bill</small></h2>
<p class="muted">Find the product, then fix the quantity or unit cost on the bill. A new quantity changes the bill total and supplier balance; the bill's batch then holds (quantity − already sold), so the stock moves only by what really changes — a stock already counted right stays. Units of the bill already sold get its real cost, so profit reports are right. It can't go below what's already sold. The bill total and supplier balance change, the units of that bill already sold get the corrected cost (so profit reports change), and the average cost of the units still in stock follows. Every correction is logged in the stock ledger.</p>
<form method="get" action="/purchases/correction" class="filters"><input type="search" name="q" value="${esc(prod ? '' : search)}" placeholder="Search product name or SKU…" class="grow" autofocus><button class="btn sm">Search</button></form>
${found.length ? `<ul class="corr-found">${found.map((p) => `<li><a href="/purchases/correction?product=${p.id}"><b>${esc(p.name)}</b> <small class="muted">${esc(p.sku || '')} · cost ${tk(p.cost)} · stock ${p.stock}</small></a></li>`).join('')}</ul>` : search && !prod ? '<p class="muted">No product matches.</p>' : ''}
</section>
${prod ? `<section class="card flush"><h2 style="padding:14px 16px 0">${esc(prod.name)} <small class="muted">${esc(prod.sku || '')} · average cost now ${tk(prod.cost)} · stock ${prod.stock}</small></h2>
${lines.length ? `<table class="corr"><thead><tr><th>Bill</th><th>Date</th><th>Supplier</th><th>Batch</th><th class="r">Qty</th><th class="r">Sold / left</th><th class="r">Unit cost</th><th>Correct quantity / unit cost</th></tr></thead><tbody>
${lines.map((l) => `<tr id="line-${l.id}"><td><a href="/purchases/${l.purchase_id}">PO-${String(l.purchase_id).padStart(4, '0')}</a></td><td>${esc(l.date)}</td><td>${esc(l.supplier)}</td><td>${esc(l.lot_no || '—')}${l.expiry ? ` <small class="muted">${esc(l.expiry)}</small>` : ''}</td><td class="r">${l.qty}</td>
  <td class="r">${l.lot_id ? `${l.sold} / ${l.qty_left}` : '<span class="muted">—</span>'}</td><td class="r"><b>${tk(l.cost)}</b></td>
  <td>${ctx.can(req.user, 'purchases.purchases:edit') ? `<form method="post" action="/purchases/correction/${l.id}" class="inline corr-form"><label class="cf-f"><small>Qty</small><input type="number" name="qty" min="${Math.max(1, l.sold || 0)}" value="${l.qty}" required aria-label="Correct quantity" class="cf-qty"></label><label class="cf-f"><small>Unit cost</small><input type="number" name="cost" min="0" value="${l.cost}" required aria-label="Correct unit cost"></label><button class="btn sm" data-confirm="Correct PO-${String(l.purchase_id).padStart(4, '0')} for ${esc(prod.name)}? The bill and supplier balance change; a new cost re-costs sold orders (reports); a new quantity changes the stock only by what's really left from this bill.">Save</button></form>` : ''}</td></tr>`).join('')}
</tbody></table>` : '<p class="muted" style="padding:0 16px 16px">No purchases of this product yet.</p>'}</section>` : ''}`, { active: 'purchases' });
  }, { perm: 'purchases.purchases:view' });

  on('POST', '/purchases/correction/:itemId', async (req, res, { itemId }) => {
    const b = await formBody(req);
    const it = q('SELECT product_id FROM purchase_items WHERE id = ?').get(itemId);
    const back = `/purchases/correction?product=${it?.product_id || ''}#line-${itemId}`;
    await attempt(res, back, () => {
      const said = []; let bill = false;
      if (b.has('qty')) { // quantity first, then the cost on the corrected quantity
        const r = P.correctQty(Number(itemId), b.get('qty'), req.user);
        if (r.changed) bill = true;
        if (r.changed) said.push(`quantity ${r.old} → ${r.now}; bill ৳${r.oldTotal.toLocaleString('en-IN')} → ৳${r.total.toLocaleString('en-IN')}; ${r.before === r.after ? `stock stays ${r.after} (already right)` : `stock ${r.before} → ${r.after}`}${r.orders ? `; ${r.sold} sold unit${r.sold > 1 ? 's' : ''} in ${r.orders} order${r.orders > 1 ? 's' : ''} re-costed — reports changed` : ''}`);
      }
      const r = P.correctCost(Number(itemId), b.get('cost'), req.user);
      if (r.changed) bill = true;
      if (r.changed) said.push(`unit cost ৳${r.old} → ৳${r.now} (× ${r.qty})${r.orders ? `; ${r.sold} sold unit${r.sold > 1 ? 's' : ''} in ${r.orders} order${r.orders > 1 ? 's' : ''} re-costed — reports changed` : ''}`);
      if (r.avg && r.avg.before !== r.avg.after) said.push(`average cost ৳${r.avg.before.toLocaleString('en-IN')} → ৳${r.avg.after.toLocaleString('en-IN')}`);
      const ref = `PO-${String(q('SELECT purchase_id FROM purchase_items WHERE id = ?').get(itemId)?.purchase_id || 0).padStart(4, '0')}`;
      redirect(res, back, said.length ? { type: 'ok', text: `${ref}: ${said.join(' · ')}.${bill ? ' Bill and supplier balance updated.' : ''}` } : { type: 'ok', text: 'Same quantity and cost — nothing changed' });
    });
  }, { perm: 'purchases.purchases:edit' });

  on('GET', '/purchases/:id', (req, res, { id }) => {
    const p = P.purchase(id);
    if (!p) return page(req, res, 'Not found', '<div class="card empty-state"><h1>Not found</h1></div>', { status: 404 });
    const due = p.total - p.paid;
    page(req, res, p.ref, `${tabs('list')}
<div class="row"><h2>${p.ref} ${payState(p)}</h2><small class="muted">${esc(p.date)} · by ${esc(p.created_by || '—')}</small></div>
<div class="grid2 wide-left">
<section class="card flush"><table><thead><tr><th>Product</th><th>Lot / batch</th><th>Expiry</th><th class="r">Qty</th><th class="r">Unit cost</th><th class="r">Amount</th></tr></thead><tbody>
${p.items.map((i) => `<tr><td>${i.product_id ? `<a href="/inventory/ledger?product=${i.product_id}">${esc(i.name)}</a>` : esc(i.name)}</td><td>${i.lot_no ? `<a href="/inventory/lots?product=${i.product_id}">${esc(i.lot_no)}</a>` : '<span class="muted">—</span>'}</td><td>${i.expiry ? esc(i.expiry) : '<span class="muted">—</span>'}</td><td class="r">${i.qty}</td><td class="r">${tk(i.cost)}${i.product_id && ctx.can(req.user, 'purchases.purchases:edit') ? ` <a class="muted" href="/purchases/correction?product=${i.product_id}#line-${i.id}" title="Wrong quantity or price? Correct it">✏️</a>` : ''}</td><td class="r">${tk(i.qty * i.cost)}</td></tr>`).join('')}
</tbody><tfoot><tr><td colspan="5" class="r">Subtotal</td><td class="r">${tk(p.subtotal)}</td></tr>
${p.discount ? `<tr><td colspan="5" class="r">Discount</td><td class="r">−${tk(p.discount)}</td></tr>` : ''}${p.shipping ? `<tr><td colspan="5" class="r">Shipping</td><td class="r">${tk(p.shipping)}</td></tr>` : ''}
<tr class="due"><td colspan="5" class="r"><b>Total</b></td><td class="r"><b>${tk(p.total)}</b></td></tr>
<tr><td colspan="5" class="r">Paid</td><td class="r">${tk(p.paid)}</td></tr><tr><td colspan="5" class="r"><b>Due</b></td><td class="r"><b class="${due > 0 ? 'error-text' : 'ok-text'}">${tk(Math.max(0, due))}</b></td></tr></tfoot></table></section>
<div>
<section class="card"><h2>Supplier</h2><p><a href="/purchases/suppliers/${p.supplier_id}"><b>${esc(p.supplier)}</b></a>${p.ref_no ? `<br><small class="muted">Memo ${esc(p.ref_no)}</small>` : ''}</p>${p.note ? `<p class="note">${esc(p.note)}</p>` : ''}</section>
<section class="card"><h2>Payments</h2>${p.payments.length ? `<ul class="events">${p.payments.map((x) => `<li><time>${esc(x.date)}</time> <b>${tk(x.amount)}</b> ${esc(x.method || '')}${x.note ? ` <small class="muted">${esc(x.note)}</small>` : ''}</li>`).join('')}</ul>` : '<p class="muted">No payments yet.</p>'}
${due > 0 ? `<form method="post" action="/purchases/suppliers/${p.supplier_id}/pay" class="inline-form"><input type="hidden" name="purchase_id" value="${p.id}">
  <label>Amount <input type="number" name="amount" min="1" value="${due}"></label><label>Method <select name="method">${methodOpts()}</select></label><button class="btn sm">Record payment</button></form>` : ''}</section>
${ctx.can(req.user, 'purchases.delete:edit') ? `<form method="post" action="/purchases/${p.id}/delete"><button class="btn danger sm" data-confirm="Delete this purchase? Its stock is removed again and its payments deleted.">Delete purchase</button></form>` : ''}
</div></div>`, { active: 'purchases' });
  }, { perm: 'purchases.purchases:view' });

  on('POST', '/purchases/:id/delete', async (req, res, { id }) => {
    await attempt(res, `/purchases/${id}`, () => { P.deletePurchase(id, req.user); redirect(res, '/purchases/list', { type: 'ok', text: 'Purchase deleted and its stock removed' }); });
  }, { perm: 'purchases.delete:edit' });

  // ------------------------------------------------------------ suppliers
  on('GET', '/purchases/suppliers', (req, res) => {
    const sups = P.suppliers({ includeInactive: true });
    page(req, res, 'Suppliers', `${tabs('suppliers')}
<div class="grid2 wide-left">
<section class="card flush">${sups.length ? `<table><thead><tr><th>Supplier</th><th>Phone</th><th class="r">Purchased</th><th class="r">Balance</th><th>Last purchase</th><th>Status</th></tr></thead><tbody>
${sups.map((s) => `<tr class="${s.active ? '' : 'muted'}"><td><a href="/purchases/suppliers/${s.id}"><b>${esc(s.name)}</b></a></td><td>${esc(s.phone || '')}</td><td class="r">${tk(s.purchased)}</td><td class="r">${balanceCell(s.balance)}</td><td><small>${esc(s.last_purchase || '—')}</small></td>
<td>${activeToggle(s)}</td></tr>`).join('')}
</tbody><tfoot><tr><td colspan="3" class="r"><b>Total due</b></td><td class="r">${balanceCell(sups.reduce((a, s) => a + Math.max(0, s.balance), 0))}</td><td colspan="2"></td></tr></tfoot></table>
<p class="muted pad">Inactive suppliers are hidden when you make a new purchase. Their history and dues stay.</p>` : '<p class="muted empty">No suppliers yet.</p>'}</section>
<section class="card"><h2>Add supplier</h2><form method="post" action="/purchases/suppliers">
  <label>Name <input name="name" required></label><label>Phone <input name="phone"></label><label>Address <input name="address"></label>
  <label>Opening balance <small class="muted">(what you already owe them; negative = they owe you / advance)</small><input type="number" name="opening_balance" value="0"></label>
  <label>Note <input name="note"></label><button class="btn">Add supplier</button></form></section></div>`, { active: 'purchases' });
  }, { perm: 'purchases.suppliers:view' });

  on('POST', '/purchases/suppliers', async (req, res) => {
    const b = await formBody(req);
    await attempt(res, '/purchases/suppliers', () => { const id = P.saveSupplier(Object.fromEntries(b)); redirect(res, `/purchases/suppliers/${id}`, { type: 'ok', text: 'Supplier added' }); });
  }, { perm: 'purchases.suppliers:edit' });

  on('GET', '/purchases/suppliers/:id', (req, res, { id }) => {
    const s = P.supplier(id);
    if (!s) return page(req, res, 'Not found', '<div class="card empty-state"><h1>Not found</h1></div>', { status: 404 });
    const rows = P.ledger(id);
    page(req, res, s.name, `${tabs('suppliers')}
<div class="row"><h2>${esc(s.name)} ${s.active ? '' : '<span class="badge">inactive</span>'}</h2><div class="actions">${activeToggle(s)}${s.active ? `<a class="btn" href="/purchases/new?supplier=${s.id}">+ New purchase</a>` : ''}</div></div>
${C.kpis([{ label: 'Balance', html: balanceCell(s.balance) }, { label: 'Total purchased', value: rows.reduce((a, r) => a + r.debit, 0), money: true }, { label: 'Total paid', value: rows.reduce((a, r) => a + r.credit, 0), money: true }])}
<div class="grid2 wide-left">
<section class="card flush"><h2 class="pad">Supplier ledger</h2><table><thead><tr><th>Date</th><th>Type</th><th>Ref</th><th class="r">Purchase</th><th class="r">Paid</th><th class="r">Balance</th></tr></thead><tbody>
<tr class="muted"><td colspan="5">Opening balance</td><td class="r">${tk(s.opening_balance)}</td></tr>
${rows.map((r) => `<tr><td>${esc(r.date)}</td><td>${esc(r.type)}${r.note ? `<br><small class="muted">${esc(r.note)}</small>` : ''}</td><td>${r.link ? `<a href="${r.link}">${esc(r.ref)}</a>` : esc(r.ref)}</td>
<td class="r">${r.debit ? tk(r.debit) : ''}</td><td class="r">${r.credit ? tk(r.credit) : ''}</td><td class="r">${balanceCell(r.balance)}</td></tr>`).join('')}
</tbody></table></section>
<div>
<section class="card"><h2>Record a payment</h2><form method="post" action="/purchases/suppliers/${s.id}/pay">
  <div class="grid2"><label>Amount <input type="number" name="amount" min="1" required value="${s.balance > 0 ? s.balance : ''}"></label><label>Date <input type="date" name="date" value="${today()}"></label></div>
  <label>Method <select name="method">${methodOpts()}</select></label><label>Note <input name="note"></label>
  <button class="btn">Save payment</button><p class="muted">Paying more than you owe leaves a credit (advance) with this supplier.</p></form></section>
<section class="card"><h2>Details</h2><form method="post" action="/purchases/suppliers/${s.id}">
  <label>Name <input name="name" value="${esc(s.name)}" required></label><label>Phone <input name="phone" value="${esc(s.phone)}"></label><label>Address <input name="address" value="${esc(s.address)}"></label>
  <label>Opening balance <input type="number" name="opening_balance" value="${s.opening_balance}"></label><label>Note <input name="note" value="${esc(s.note)}"></label>
  <label class="check"><input type="checkbox" name="active" value="1" ${s.active ? 'checked' : ''}> Active</label><button class="btn ghost">Save</button></form></section>
</div></div>`, { active: 'purchases' });
  }, { perm: 'purchases.suppliers:view' });

  on('POST', '/purchases/suppliers/:id', async (req, res, { id }) => {
    const b = await formBody(req);
    await attempt(res, `/purchases/suppliers/${id}`, () => { P.saveSupplier({ ...Object.fromEntries(b), id, active: b.get('active') === '1' }); redirect(res, `/purchases/suppliers/${id}`, { type: 'ok', text: 'Saved' }); });
  }, { perm: 'purchases.suppliers:edit' });

  on('POST', '/purchases/suppliers/:id/active', async (req, res, { id }) => {
    const b = await formBody(req);
    const s = P.supplier(id);
    if (!s) return redirect(res, '/purchases/suppliers', { type: 'error', text: 'Supplier not found' });
    const active = b.get('active') === '1';
    q('UPDATE suppliers SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
    redirect(res, back(req, '/purchases/suppliers'), { type: 'ok', text: `${s.name} ${active ? 'activated' : 'deactivated'}` });
  }, { perm: 'purchases.suppliers:edit' });

  on('POST', '/purchases/suppliers/:id/pay', async (req, res, { id }) => {
    const b = await formBody(req);
    const to = back(req, `/purchases/suppliers/${id}`);
    await attempt(res, to, () => { P.addPayment({ supplier_id: id, purchase_id: b.get('purchase_id'), amount: b.get('amount'), method: b.get('method'), date: b.get('date'), note: b.get('note') }, req.user); redirect(res, to, { type: 'ok', text: `Payment of ${tk(b.get('amount'))} saved` }); });
  }, { perm: 'purchases.payments:edit' });

  // ------------------------------------------------------------ expenses
  on('GET', '/purchases/expenses', (req, res) => {
    const sp = req.url_.searchParams;
    const from = isDate(sp.get('from')) ? sp.get('from') : monthStart(); const to = isDate(sp.get('to')) ? sp.get('to') : today();
    const rows = P.expenses({ from, to }); const totals = P.expenseTotals({ from, to });
    const cats = [...new Set([...EXPENSE_CATEGORIES, ...q('SELECT DISTINCT category FROM expenses').all().map((r) => r.category)])];
    page(req, res, 'Expenses', `${tabs('expenses')}
<div class="grid2 wide-left"><div>
<form class="filters" method="get"><input type="date" name="from" value="${from}"><input type="date" name="to" value="${to}"><button class="btn ghost">Show</button></form>
<section class="card flush">${rows.length ? `<table><thead><tr><th>Date</th><th>Category</th><th>Note</th><th>Method</th><th class="r">Amount</th>${ctx.can(req.user, 'purchases.delete:edit') ? '<th></th>' : ''}</tr></thead><tbody>
${rows.map((x) => `<tr><td>${esc(x.date)}</td><td>${esc(x.category)}</td><td><small>${esc(x.note || '')}</small></td><td><small>${esc(x.method || '')}</small></td><td class="r">${tk(x.amount)}</td>
${ctx.can(req.user, 'purchases.delete:edit') ? `<td><form method="post" action="/purchases/expenses/${x.id}/delete"><button class="link danger-text" data-confirm="Delete this expense?">✕</button></form></td>` : ''}</tr>`).join('')}
</tbody><tfoot><tr><td colspan="4" class="r"><b>Total</b></td><td class="r"><b>${tk(rows.reduce((a, x) => a + x.amount, 0))}</b></td></tr></tfoot></table>` : '<p class="muted empty">No expenses in this period.</p>'}</section></div>
<div><section class="card"><h2>Add expense</h2><form method="post" action="/purchases/expenses">
  <div class="grid2"><label>Date <input type="date" name="date" value="${today()}"></label><label>Amount (৳) <input type="number" name="amount" min="1" required></label></div>
  <label>Category <input name="category" list="exp-cats" required placeholder="Packaging, Ads…"></label><datalist id="exp-cats">${cats.map((c) => `<option value="${esc(c)}">`).join('')}</datalist>
  <div class="grid2"><label>Method <select name="method">${methodOpts()}</select></label><label>Note <input name="note"></label></div>
  <button class="btn">Add expense</button></form></section>
<section class="card"><h2>By category</h2>${C.donut(totals, { center: tk(totals.reduce((a, x) => a + x.value, 0)), money: true })}</section></div></div>`, { active: 'purchases' });
  }, { perm: 'purchases.expenses:view' });

  on('POST', '/purchases/expenses', async (req, res) => {
    const b = await formBody(req);
    await attempt(res, '/purchases/expenses', () => { P.addExpense(Object.fromEntries(b), req.user); redirect(res, back(req, '/purchases/expenses'), { type: 'ok', text: 'Expense added' }); });
  }, { perm: 'purchases.expenses:edit' });

  on('POST', '/purchases/expenses/:id/delete', (req, res, { id }) => {
    q('DELETE FROM expenses WHERE id = ?').run(id);
    redirect(res, back(req, '/purchases/expenses'), { type: 'ok', text: 'Expense deleted' });
  }, { perm: 'purchases.delete:edit' });
}
