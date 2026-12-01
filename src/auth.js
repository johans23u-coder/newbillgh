import { scryptSync, randomBytes, timingSafeEqual, createHash } from 'node:crypto';

export const ROLES = ['admin', 'manager', 'staff'];

export const ROLE_INFO = {
  admin: 'Everything, including settings, users, HRM, courier keys, API keys and backups',
  manager: 'Orders, inventory, purchases & suppliers, customers, courier, reports and exports',
  staff: 'Create, edit and confirm orders, send to courier, view customers',
};

// ---------------------------------------------------------------- detailed permissions
// Every area has sub-options; each sub-option can be given View and/or Edit (Edit includes View).
// Stored per user as "key:level,key:level" (e.g. "orders.list:edit,reports.pl:view"); "-" = nothing.
// Users never edited (perms NULL) follow their role. Admins always have everything.
export const PERM_GROUPS = [
  { key: 'dashboard', label: 'Dashboard', items: [['dashboard', 'Dashboard', 'sales tiles, charts and alerts — without it the user sees a welcome screen', ['view']]] },
  { key: 'orders', label: 'Orders', items: [
    ['orders.list', 'Order list & details', 'view orders; edit = notes, tags, status tags', ['view', 'edit']],
    ['orders.create', 'Create & duplicate orders', 'new order page', ['edit']],
    ['orders.edit', 'Edit orders', 'items, customer, delivery, advance payment', ['edit']],
    ['orders.status', 'Change status', 'confirm, hold, cancel, delivered (single and bulk)', ['edit']],
    ['orders.print', 'Print', 'invoices, labels, pick list, products needed', ['view']],
    ['orders.packing', 'Packing station', 'view = open it; edit = scan and mark packed', ['view', 'edit']],
    ['orders.returns', 'Receive returns', 'put returned products back in stock', ['edit']],
    ['orders.sms', 'Send SMS', 'send a message to the customer', ['edit']],
    ['orders.risk', 'Courier risk check', 'delivery history on new order', ['view']],
  ] },
  { key: 'courier', label: 'Courier', items: [
    ['courier.page', 'Courier & parcels', 'view = courier page; edit = send to Steadfast, sync, refresh', ['view', 'edit']],
    ['courier.cod', 'COD money', 'view = COD due list; edit = mark COD received', ['view', 'edit']],
  ] },
  { key: 'customers', label: 'Customers', items: [['customers', 'Customers', 'view = list and history; edit = edit, block, notes', ['view', 'edit']]] },
  { key: 'inventory', label: 'Inventory', items: [
    ['inventory.dashboard', 'Inventory dashboard', 'stock value, movement, top sellers', ['view']],
    ['inventory.products', 'Products & stock', 'view = product list; edit = add, edit, adjust stock, import', ['view', 'edit']],
    ['inventory.barcodes', 'SKU barcodes', 'print barcode labels', ['view']],
    ['inventory.ledger', 'Stock ledger', 'every stock movement', ['view']],
    ['inventory.lots', 'Lots & expiry', 'lots, expiry, product log', ['view']],
    ['inventory.low', 'Low stock', 'reorder list', ['view']],
  ] },
  { key: 'purchases', label: 'Purchases', items: [
    ['purchases.dashboard', 'Purchase dashboard', 'spend, dues, top suppliers', ['view']],
    ['purchases.purchases', 'Purchases', 'view = list and details; edit = new purchase', ['view', 'edit']],
    ['purchases.suppliers', 'Suppliers', 'view = list and ledger; edit = add, edit, activate', ['view', 'edit']],
    ['purchases.payments', 'Pay suppliers', 'record payments to suppliers', ['edit']],
    ['purchases.expenses', 'Expenses', 'view = list; edit = add expenses', ['view', 'edit']],
    ['purchases.delete', 'Delete purchases & expenses', 'removes stock and payments again', ['edit']],
  ] },
  { key: 'reports', label: 'Reports', items: [
    ['reports.sales', 'Sales report', '', ['view']], ['reports.pl', 'Profit & loss', '', ['view']],
    ['reports.orders', 'Order report', '', ['view']], ['reports.courier', 'Courier report', '', ['view']],
    ['reports.products', 'Product report', '', ['view']], ['reports.customers', 'Customer report', '', ['view']],
    ['reports.business', 'Business report', '', ['view']], ['reports.areas', 'Area map', '', ['view']],
  ] },
  { key: 'export', label: 'Export', items: [['export', 'Download CSV', 'for pages the user can view', ['view']]] },
  { key: 'hrm', label: 'HRM', items: [['hrm', 'Staff working time', 'view = timesheets; edit = HRM settings', ['view', 'edit']]] },
];
export const PERM_ITEMS = PERM_GROUPS.flatMap((g) => g.items.map(([key, label, hint, levels]) => ({ key, label, hint, levels, group: g.key })));
const ITEM = new Map(PERM_ITEMS.map((i) => [i.key, i]));
const maxLevel = (key) => (ITEM.get(key).levels.includes('edit') ? 'edit' : 'view');
const allOf = (prefix) => PERM_ITEMS.filter((i) => i.key === prefix || i.key.startsWith(`${prefix}.`)).map((i) => [i.key, maxLevel(i.key)]);

// What the old one-tick features meant, so existing users keep exactly the same access
const LEGACY = {
  orders: allOf('orders'), courier: [['courier.page', 'edit']], cod: [['courier.cod', 'edit']], customers: [['customers', 'edit']],
  products: allOf('inventory'), purchases: allOf('purchases').filter(([k]) => k !== 'purchases.delete'),
  reports: allOf('reports'), export: [['export', 'view']], hrm: allOf('hrm'),
};
const ROLE_DEFAULT = {
  manager: ['dashboard', 'orders', 'courier', 'products', 'customers', 'reports', 'export', 'cod', 'purchases'],
  staff: ['dashboard', 'orders', 'courier', 'customers'],
};
const expand = (keys) => new Map(keys.flatMap((k) => (k === 'dashboard' ? [['dashboard', 'view']] : LEGACY[k] || [])));

/** Map of key → 'view' | 'edit' for a stored perms string (null = not customised). */
export function parsePerms(s) {
  if (s == null || s === '') return null;
  if (s === '-') return new Map();
  const out = new Map();
  for (const part of String(s).split(',')) {
    const [k, lvl] = part.split(':');
    if (lvl) { if (ITEM.has(k)) out.set(k, lvl === 'edit' && ITEM.get(k).levels.includes('edit') ? 'edit' : 'view'); }
    else for (const [lk, ll] of expand([k])) out.set(lk, ll); // old "orders,products" format
  }
  return out;
}
export const rolePerms = (role) => (role === 'admin' ? new Map(PERM_ITEMS.map((i) => [i.key, maxLevel(i.key)])) : expand(ROLE_DEFAULT[role] || []));
export const userPerms = (user) => (user?.role === 'admin' ? rolePerms('admin') : parsePerms(user?.perms) || rolePerms(user?.role));
/** Form values (["orders.list:view","orders.list:edit",…]) → stored string. */
export function serializePerms(values) {
  const out = new Map();
  for (const v of values || []) {
    const [k, lvl] = String(v).split(':');
    if (!ITEM.has(k) || !['view', 'edit'].includes(lvl) || !ITEM.get(k).levels.includes(lvl)) continue;
    if (lvl === 'edit' || !out.has(k)) out.set(k, lvl);
  }
  return out.size ? [...out].map(([k, l]) => `${k}:${l}`).join(',') : '-';
}

// Old one-word checks still used by a few pages (menus, links): what they mean now
const COARSE = {
  orders: 'orders.list:view', courier: 'courier.page:edit', cod: 'courier.cod:edit', customers: 'customers:view',
  products: 'inventory.products:edit', reports: 'reports.*', export: 'export:view', purchases: 'purchases.*', hrm: 'hrm:view',
};

/**
 * can(user, 'orders.status:edit') — exact sub-option and level.
 * 'reports.*' = any sub-option of that area; 'a&b' = both; old one-word keys map through COARSE.
 */
export function can(user, perm) {
  if (!user || !ROLES.includes(user.role)) return false;
  if (user.role === 'admin') return true;
  if (perm === 'admin') return false;
  if (perm.includes('&')) return perm.split('&').every((p) => can(user, p));
  const g = userPerms(user);
  if (perm.endsWith('.*')) { const pre = perm.slice(0, -2); return [...g.keys()].some((k) => k === pre || k.startsWith(`${pre}.`)); }
  if (!perm.includes(':')) return COARSE[perm] ? can(user, COARSE[perm]) : false;
  const [key, lvl] = perm.split(':');
  const have = g.get(key);
  return Boolean(have && (lvl === 'view' || have === 'edit'));
}

export function hashPassword(pw) {
  const salt = randomBytes(16);
  const hash = scryptSync(String(pw), salt, 64);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(pw, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, s, h] = stored.split('$');
  const expected = Buffer.from(h, 'base64');
  const actual = scryptSync(String(pw), Buffer.from(s, 'base64'), expected.length);
  return timingSafeEqual(actual, expected);
}

export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');

export function safeEqual(a, b) {
  const x = createHash('sha256').update(String(a)).digest();
  const y = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(x, y);
}

export const newToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
