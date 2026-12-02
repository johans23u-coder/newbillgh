import { existsSync } from 'node:fs';

// Load .env if present (Node >= 21.7 has process.loadEnvFile).
if (existsSync('.env') && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile('.env');
}

const env = process.env;
const int = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

export function loadConfig(overrides = {}) {
  return {
    port: int(env.PORT, 3000),
    host: env.HOST || '127.0.0.1',
    dbFile: env.DB_FILE || './data/billing.db',
    adminUser: env.ADMIN_USER || 'admin',
    adminPassword: env.ADMIN_PASSWORD || '',
    cookieSecure: env.COOKIE_SECURE === '1',
    shop: {
      name: env.SHOP_NAME || 'Garnish Hunt',
      phone: env.SHOP_PHONE || '',
      address: env.SHOP_ADDRESS || '',
      email: env.SHOP_EMAIL || '',
    },
    invoicePrefix: env.INVOICE_PREFIX || 'GH',
    defaultDeliveryCharge: int(env.DEFAULT_DELIVERY_CHARGE, 60),
    deliveryOutside: int(env.DELIVERY_OUTSIDE_DHAKA, 120),
    deliverySuburban: int(env.DELIVERY_SUBURBAN, 100),
    tzOffsetHours: int(env.TZ_OFFSET_HOURS, 6), // Asia/Dhaka
    steadfast: {
      baseUrl: (env.STEADFAST_BASE_URL || 'https://portal.packzy.com/api/v1').replace(/\/+$/, ''),
      apiKey: env.STEADFAST_API_KEY || '',
      secretKey: env.STEADFAST_SECRET_KEY || '',
      webhookToken: env.STEADFAST_WEBHOOK_TOKEN || '',
      pollMinutes: int(env.STEADFAST_POLL_MINUTES, 30),
    },
    ...overrides,
  };
}
