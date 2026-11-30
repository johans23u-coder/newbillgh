// SMS sending through any HTTP SMS gateway (Bangladeshi providers work this way).
// The admin fills in the API URL / body with placeholders; presets fill common providers.

/**
 * Presets are starting points — always check the exact URL/parameters in your provider's dashboard.
 * Placeholders: {api_key} {sender_id} {to} {message}
 */
export const SMS_PRESETS = {
  bulksmsbd: {
    label: 'BulkSMSBD',
    method: 'GET',
    url: 'http://bulksmsbd.net/api/smsapi?api_key={api_key}&type=text&number={to}&senderid={sender_id}&message={message}',
    body: '', contentType: 'form', phoneFormat: '880', success: '202',
  },
  smsnetbd: {
    label: 'Alpha SMS (sms.net.bd)',
    method: 'GET',
    url: 'https://api.sms.net.bd/sendsms?api_key={api_key}&msg={message}&to={to}&sender_id={sender_id}',
    body: '', contentType: 'form', phoneFormat: '880', success: '"error":0',
  },
  greenweb: {
    label: 'Greenweb',
    method: 'POST',
    url: 'https://api.greenweb.com.bd/api.php',
    body: 'token={api_key}&to={to}&message={message}', contentType: 'form', phoneFormat: '01', success: 'Ok',
  },
  custom: {
    label: 'Custom / other provider',
    method: 'GET', url: '', body: '', contentType: 'form', phoneFormat: '880', success: '',
  },
};

export const DEFAULT_TEMPLATE = 'প্রিয় {customer_name}, {shop_name}-এ আপনার অর্ডার {invoice} গ্রহণ করা হয়েছে। মোট: {cod} টাকা। ধন্যবাদ!';

export const TEMPLATE_FIELDS = {
  customer_name: 'Customer name',
  invoice: 'Invoice number',
  total: 'Order total',
  cod: 'Cash to collect',
  paid: 'Advance paid',
  delivery_charge: 'Delivery charge',
  items: 'Products (name ×qty)',
  shop_name: 'Shop name',
  shop_phone: 'Shop phone',
  tracking_link: 'Customer tracking page link',
};

/** Fill {placeholders}; unknown ones are left as-is so mistakes are visible in the test. */
export function renderTemplate(tpl, vars) {
  return String(tpl || '').replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
}

export function orderVars(order, { shop, trackingBase }) {
  return {
    customer_name: order.customer_name,
    invoice: order.invoice_no,
    total: order.total,
    cod: order.total - order.paid,
    paid: order.paid,
    delivery_charge: order.delivery_charge,
    items: (order.items || []).map((i) => `${i.name} ×${i.qty}`).join(', '),
    shop_name: shop.name,
    shop_phone: shop.phone,
    tracking_link: trackingBase ? `${trackingBase}/track?invoice=${encodeURIComponent(order.invoice_no)}` : '',
  };
}

/** SMS segment count: Bangla (Unicode) is 70 chars per SMS (67 when split), English 160 (153). */
export function smsParts(text) {
  const s = String(text || '');
  const unicode = /[^\x00-\x7F]/.test(s);
  const len = [...s].length;
  const [single, multi] = unicode ? [70, 67] : [160, 153];
  return { length: len, unicode, parts: len === 0 ? 0 : len <= single ? 1 : Math.ceil(len / multi) };
}

export function formatPhone(phone, format) {
  const p = String(phone || '').replace(/\D/g, '').replace(/^880/, '0').replace(/^88(?=01)/, '');
  return format === '880' ? `88${p}` : p;
}

/**
 * Send one SMS. cfg: { method, url, body, contentType, apiKey, senderId, phoneFormat, success }
 * Returns { ok, status, response } — never throws for provider errors.
 */
export async function sendSms(cfg, phone, message, fetchImpl = globalThis.fetch) {
  if (!cfg.url) return { ok: false, status: 0, response: 'SMS API URL is not set (Settings → SMS)' };
  const to = formatPhone(phone, cfg.phoneFormat);
  const enc = encodeURIComponent;
  const jsonStr = (v) => JSON.stringify(String(v)).slice(1, -1);
  const vals = { api_key: cfg.apiKey || '', sender_id: cfg.senderId || '', to, message };
  const fill = (tpl, escape) => String(tpl || '').replace(/\{(api_key|sender_id|to|message)\}/g, (_, k) => escape(vals[k]));

  let url;
  try { url = new URL(fill(cfg.url, enc)).toString(); } catch { return { ok: false, status: 0, response: 'SMS API URL is not a valid address' }; }
  const method = cfg.method === 'POST' ? 'POST' : 'GET';
  const init = { method, headers: { Accept: 'application/json, text/plain, */*' }, signal: AbortSignal.timeout(15000) };
  if (method === 'POST' && cfg.body) {
    if (cfg.contentType === 'json') {
      init.headers['Content-Type'] = 'application/json';
      init.body = fill(cfg.body, jsonStr);
    } else {
      init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
      init.body = fill(cfg.body, enc);
    }
  }
  try {
    const res = await fetchImpl(url, init);
    const text = (await res.text()).slice(0, 500);
    const matches = cfg.success ? text.toLowerCase().includes(String(cfg.success).toLowerCase()) : true;
    return { ok: res.ok && matches, status: res.status, response: text || `HTTP ${res.status}` };
  } catch (e) {
    return { ok: false, status: 0, response: e.name === 'TimeoutError' ? 'SMS provider did not answer within 15 seconds' : `Could not reach SMS provider: ${e.message}` };
  }
}
