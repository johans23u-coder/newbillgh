import { scryptSync, randomBytes, timingSafeEqual, createHash } from 'node:crypto';

export const ROLES = ['admin', 'manager', 'staff'];

export const ROLE_INFO = {
  admin: 'Everything, including settings, users, HRM, courier keys, API keys and backups',
  manager: 'Orders, inventory, purchases & suppliers, customers, courier, reports and exports',
  staff: 'Create, edit and confirm orders, send to courier, view customers',
};

const PERMS = {
  admin: new Set(['*']),
  manager: new Set(['orders', 'courier', 'products', 'customers', 'reports', 'export', 'cod', 'purchases']),
  staff: new Set(['orders', 'courier', 'customers']),
};

// Feature access an admin can tick per user. Unticked users (perms NULL) follow their role.
export const FEATURES = [
  ['orders', 'Orders', 'create, edit, confirm, packing, pick list'],
  ['courier', 'Courier', 'send parcels, sync status, risk check'],
  ['cod', 'COD money', 'mark COD received'],
  ['customers', 'Customers', 'customer list and history'],
  ['products', 'Inventory', 'products, stock, lots and ledger'],
  ['purchases', 'Purchases', 'suppliers, purchases, expenses'],
  ['reports', 'Reports', 'all reports and dashboards'],
  ['export', 'Export', 'download CSV'],
  ['hrm', 'HRM', 'staff working time'],
];
const FEATURE_KEYS = new Set(FEATURES.map((f) => f[0]));
export const parsePerms = (s) => (s == null || s === '' ? null : String(s).split(',').filter((k) => FEATURE_KEYS.has(k)));
export const rolePerms = (role) => (role === 'admin' ? FEATURES.map((f) => f[0]) : FEATURES.map((f) => f[0]).filter((k) => PERMS[role]?.has(k)));

export function can(user, perm) {
  if (!user) return false;
  const p = PERMS[user.role];
  if (!p) return false;
  if (p.has('*')) return true;
  const custom = parsePerms(user.perms);
  if (custom) return custom.includes(perm);
  return p.has(perm);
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
