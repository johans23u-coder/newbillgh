// Courier delivery-risk check by phone (new order page).
// Steadfast keeps a delivered/cancelled history per phone across all merchants. It is only reachable
// through the merchant panel (login with email + password), not the API-key API, so we log in like a
// browser: GET /login (CSRF token + cookies) → POST /login → GET /user/frauds/check/{phone}.
// The customer's own history in this app is always shown too.
import { normalizePhone } from './db.js';
import { esc } from './views.js';

const CACHE_MS = 6 * 3600e3;

export function riskLevel({ delivered = 0, cancelled = 0 }) {
  const total = delivered + cancelled;
  if (!total) return { level: 'new', ratio: null };
  const ratio = Math.round((delivered / total) * 100);
  return { level: ratio >= 80 ? 'low' : ratio >= 60 ? 'medium' : 'high', ratio };
}

/** Pull delivered / cancelled counts out of the many response shapes the panel has used. */
export function parseRisk(d) {
  const n = (...keys) => { for (const k of keys) { const v = Number(d?.[k]); if (Number.isFinite(v) && d?.[k] !== undefined && d?.[k] !== null) return v; } return null; };
  let delivered = n('total_delivered', 'delivered', 'success', 'total_success');
  let cancelled = n('total_cancelled', 'cancelled', 'cancel', 'total_cancel');
  if ((delivered === null || cancelled === null) && Array.isArray(d?.consignment || d?.data)) {
    const list = d.consignment || d.data;
    delivered = list.filter((c) => /deliver/i.test(c.status || c.delivery_status || '') && !/partial/i.test(c.status || '')).length;
    cancelled = list.filter((c) => /cancel|return/i.test(c.status || c.delivery_status || '')).length;
  }
  if (delivered === null && cancelled === null) return null;
  const frauds = Array.isArray(d?.frauds) ? d.frauds.length : Number(d?.frauds) || 0;
  return { delivered: delivered || 0, cancelled: cancelled || 0, frauds };
}

export function install(ctx) {
  const { on, repo, json, redirect, formBody, S, page } = ctx;
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const cache = new Map(); // phone -> { at, data }
  let session = null; // { cookies: Map, xsrf, at }

  const cfg = () => {
    const st = repo.getSettings();
    return {
      email: st.sf_merchant_email || '',
      password: st.sf_merchant_password || '',
      host: (st.sf_merchant_host || 'https://steadfast.com.bd').replace(/\/+$/, ''),
      path: st.sf_risk_path || '/user/frauds/check/{phone}',
      on: st.sf_risk_on !== '0',
    };
  };

  const setCookies = (jar, res) => {
    const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : String(res.headers.get('set-cookie') || '').split(/,(?=\s*[\w-]+=)/);
    for (const c of list) { const m = /^\s*([^=;\s]+)=([^;]*)/.exec(c); if (m) jar.set(m[1], m[2]); }
  };
  const cookieHeader = (jar) => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  const call = (url, opts = {}) => fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(15000), ...opts });

  async function login(c) {
    const jar = new Map();
    const r1 = await call(`${c.host}/login`, { headers: { Accept: 'text/html' } });
    setCookies(jar, r1);
    const html = await r1.text();
    const token = (/name="_token"\s+value="([^"]+)"/.exec(html) || /<meta name="csrf-token" content="([^"]+)"/.exec(html) || [])[1] || '';
    const body = new URLSearchParams({ _token: token, email: c.email, password: c.password });
    const r2 = await call(`${c.host}/login`, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(jar), Accept: 'text/html' } });
    setCookies(jar, r2);
    await r2.text().catch(() => '');
    const loc = r2.headers.get('location') || '';
    if (r2.status >= 400 || /\/login\b/.test(loc)) throw new Error('Steadfast merchant login failed — check the email and password');
    session = { jar, at: Date.now() };
    return session;
  }

  async function steadfastRisk(phone) {
    const c = cfg();
    if (!c.on || !c.email || !c.password) return null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const s = session && Date.now() - session.at < 12 * 3600e3 ? session : await login(c);
      const xsrf = decodeURIComponent(s.jar.get('XSRF-TOKEN') || '');
      const r = await call(c.host + c.path.replace('{phone}', encodeURIComponent(phone)), {
        headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest', Cookie: cookieHeader(s.jar), ...(xsrf ? { 'X-XSRF-TOKEN': xsrf } : {}) },
      });
      const text = await r.text();
      if (r.status === 401 || r.status === 419 || (r.status >= 300 && r.status < 400) || /^\s*</.test(text)) { session = null; continue; } // session expired → log in again
      if (!r.ok) throw new Error(`Steadfast risk check error (${r.status})`);
      let d; try { d = JSON.parse(text); } catch { throw new Error('Steadfast returned something unexpected'); }
      const parsed = parseRisk(d);
      if (!parsed) throw new Error('Steadfast did not return delivery counts for this number');
      return parsed;
    }
    throw new Error('Could not stay logged in to the Steadfast merchant panel');
  }

  async function check(phone, { fresh = false } = {}) {
    const hit = cache.get(phone);
    if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return { ...hit.data, cached: true };
    const st = repo.customerStats(phone);
    const local = { orders: st.orders, delivered: st.delivered, returned: st.returned };
    let courier = null; let error = null;
    try { courier = await steadfastRisk(phone); } catch (e) { error = e.message; }
    const data = { phone, configured: Boolean(cfg().email && cfg().password && cfg().on), courier: courier ? { ...courier, ...riskLevel(courier), total: courier.delivered + courier.cancelled } : null, local, error, checked_at: new Date().toISOString() };
    if (courier) cache.set(phone, { at: Date.now(), data });
    return data;
  }
  ctx.riskCheck = check;

  on('GET', '/orders/risk', async (req, res) => {
    const phone = normalizePhone(req.url_.searchParams.get('phone'));
    if (!phone) return json(res, 200, { valid: false });
    json(res, 200, { valid: true, ...(await check(phone, { fresh: req.url_.searchParams.get('fresh') === '1' })) });
  }, { perm: 'orders.risk:view' });

  on('POST', '/courier/risk', async (req, res) => {
    const b = await formBody(req);
    const host = (b.get('merchant_host') || '').trim();
    if (host && !/^https?:\/\/[^\s/]+/.test(host)) return redirect(res, '/courier', { type: 'error', text: 'Merchant panel address must start with https://' });
    repo.setSettings({
      sf_merchant_email: b.has('merchant_email') ? (b.get('merchant_email') || '').trim() : undefined,
      sf_merchant_password: (b.get('merchant_password') || '') || undefined,
      sf_merchant_host: b.has('merchant_host') ? host : undefined,
      sf_risk_on: b.get('risk_on') === '1' ? '1' : '0',
    });
    session = null; cache.clear();
    redirect(res, '/courier', { type: 'ok', text: 'Risk check settings saved' });
  }, { perm: 'admin' });

  on('POST', '/courier/risk/test', async (req, res) => {
    const b = await formBody(req);
    const phone = normalizePhone(b.get('phone'));
    try {
      if (!phone) throw new Error('Enter a valid mobile number to test');
      session = null;
      const r = await steadfastRisk(phone);
      if (!r) throw new Error('Enter the merchant email and password and turn the check on first');
      const { ratio } = riskLevel(r);
      redirect(res, '/courier', { type: 'ok', text: `Risk check works ✓ — ${phone}: ${r.delivered} delivered, ${r.cancelled} cancelled${ratio === null ? '' : ` (${ratio}% success)`}` });
    } catch (e) {
      redirect(res, '/courier', { type: 'error', text: `Risk check failed: ${e.message}` });
    }
  }, { perm: 'admin' });

  ctx.riskCard = () => {
    const c = cfg();
    return `<section class="card" id="risk">
  <div class="row"><h2>Delivery risk check</h2><span class="badge ${c.on && c.email && c.password ? 's-delivered' : 's-cancelled'}">${c.on && c.email && c.password ? '● Merchant login set' : 'Merchant login not set'}</span></div>
  <p class="muted"><b>This is separate from the API keys above.</b> When you type a customer number on <b>New order</b>, the app shows their Steadfast delivery history (delivered vs cancelled, across all merchants). Steadfast only shares this through the merchant panel, so enter the email and password you use to log in at steadfast.com.bd.</p>
  <form method="post" action="/courier/risk">
    <label class="check"><input type="checkbox" name="risk_on" value="1" ${c.on ? 'checked' : ''}> Check delivery risk on new orders</label>
    <div class="grid2"><label>Merchant login email <input name="merchant_email" type="email" value="${esc(c.email)}" autocomplete="off"></label>
    <label>Password ${c.password ? '<small class="muted">saved</small>' : '<small class="error-text">not set</small>'}<input name="merchant_password" type="password" placeholder="${c.password ? '•••••••• (leave blank to keep)' : 'Merchant panel password'}" autocomplete="new-password"></label></div>
    <details><summary class="muted">Advanced</summary><label>Merchant panel address <input name="merchant_host" value="${esc(c.host)}"></label></details>
    <button class="btn">Save</button>
  </form>
  <form method="post" action="/courier/risk/test" class="inline-form mt"><label>Test with a number <input name="phone" placeholder="01XXXXXXXXX" inputmode="tel"></label><button class="btn ghost">Test risk check</button></form>
</section>`;
  };
}
