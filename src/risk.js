// Courier delivery-risk check by phone (new order page).
// Steadfast keeps a delivered/cancelled history per phone across all merchants. Two ways to read it:
//  1. Official API (same Api-Key / Secret-Key as parcels): GET {base}/fraud_check/score/{phone}
//     (older accounts: {base}/fraud_check/{phone}). Tried first.
//  2. Merchant panel (email + password), like a browser: GET /login (CSRF + cookies) → POST /login →
//     GET /user/frauds/check/{phone}. Used when the API gives nothing.
// The customer's own history in this app is always shown too.
import { normalizePhone } from './db.js';
import { esc } from './views.js';

const CACHE_MS = 6 * 3600e3;

export function riskLevel({ delivered = 0, cancelled = 0, ratio: given = null }) {
  const total = delivered + cancelled;
  if (!total && given === null) return { level: 'new', ratio: null };
  const ratio = total ? Math.round((delivered / total) * 100) : Math.round(given);
  return { level: ratio >= 80 ? 'low' : ratio >= 60 ? 'medium' : 'high', ratio };
}

/** Pull delivered / cancelled counts out of the many response shapes the panel has used. */
export function parseRisk(raw) {
  // keys are matched case-insensitively and may sit inside { data: {...} }
  const flat = (o) => Object.fromEntries(Object.entries(o && typeof o === 'object' && !Array.isArray(o) ? o : {}).map(([k, v]) => [k.toLowerCase(), v]));
  const d = { ...flat(raw), ...flat(raw?.data && !Array.isArray(raw.data) ? raw.data : null) };
  if (Array.isArray(raw?.data)) d.data = raw.data;
  if (Array.isArray(raw?.consignment)) d.consignment = raw.consignment;
  if (raw?.frauds !== undefined) d.frauds = raw.frauds;
  const n = (...keys) => { for (const k of keys) { const v = Number(String(d[k] ?? '').replace('%', '')); if (d[k] !== undefined && d[k] !== null && d[k] !== '' && Number.isFinite(v)) return v; } return null; };
  let delivered = n('total_delivered', 'delivered_count', 'delivered', 'success', 'total_success', 'success_parcel');
  let cancelled = n('total_cancelled', 'cancelled_count', 'cancelled', 'cancel', 'total_cancel', 'cancelled_parcel');
  const ratioGiven = n('delivery_ratio', 'success_ratio');
  if ((delivered === null || cancelled === null) && Array.isArray(d?.consignment || d?.data)) {
    const list = d.consignment || d.data;
    delivered = list.filter((c) => /deliver/i.test(c.status || c.delivery_status || '') && !/partial/i.test(c.status || '')).length;
    cancelled = list.filter((c) => /cancel|return/i.test(c.status || c.delivery_status || '')).length;
  }
  const frauds = Array.isArray(d.frauds) ? d.frauds.length : n('total_reports', 'fraud_reports') ?? (Number(d.frauds) || 0);
  if (delivered === null && cancelled === null) {
    if (ratioGiven === null) return null;
    // score-only answer: a delivery ratio (and maybe a volume band) without counts
    return { delivered: 0, cancelled: 0, frauds, ratio: ratioGiven > 0 && ratioGiven < 1 ? ratioGiven * 100 : ratioGiven, volume: String(d.volume_range || d.volume_band || '') };
  }
  return { delivered: delivered || 0, cancelled: cancelled || 0, frauds };
}

/** Rider on a Steadfast parcel page (merchant panel): the newest "Assigned to rider." step → { name, phone }. */
export function parseRider(html) {
  const i = String(html || '').indexOf('Assigned to rider');
  if (i < 0) return null;
  const text = html.slice(i, i + 2500).replace(/<svg[^]*?<\/svg>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
  const m = /Assigned to rider\.?\s*(.*?)\s*[·•|-]\s*(?:\+?88)?(01[3-9]\d{8})/.exec(text);
  if (m && m[1].length <= 80) return { name: m[1].trim(), phone: m[2] };
  const p = /(01[3-9]\d{8})/.exec(text.slice(0, 300));
  return p ? { name: '', phone: p[1] } : null;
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
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/137.0.0.0 Safari/537.36';
  const call = (url, opts = {}) => fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(15000), ...opts, headers: { 'User-Agent': UA, 'Accept-Language': 'en-US,en;q=0.9', ...(opts.headers || {}) } });

  /** Official API with the parcel API keys. Returns null when the API gives no usable answer. */
  async function apiRisk(phone) {
    const sf = ctx.sfConfig?.();
    if (!sf?.apiKey || !sf?.secretKey) return null;
    let lastErr = null;
    for (const path of [`/fraud_check/score/${phone}`, `/fraud_check/${phone}`]) {
      try {
        const r = await fetchImpl(sf.baseUrl + path, { headers: { 'Api-Key': sf.apiKey, 'Secret-Key': sf.secretKey, Accept: 'application/json', 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(15000) });
        const text = await r.text();
        if (!r.ok) { lastErr = `API ${r.status}`; continue; }
        let d; try { d = JSON.parse(text); } catch { lastErr = 'API sent non-JSON'; continue; }
        if (d && d.status !== undefined && Number(d.status) !== 200 && d.status !== 'success' && d.status !== true) { lastErr = `API: ${d.message || d.status}`; continue; }
        const p = parseRisk(d);
        if (p && (p.delivered + p.cancelled > 0 || p.ratio != null || p.frauds)) return p;
        lastErr = lastErr || 'API returned no history';
        if (p) return p; // a real "no parcels yet" answer
      } catch (e) { lastErr = `API ${e.name === 'TimeoutError' ? 'timed out' : 'unreachable'}`; }
    }
    if (lastErr) apiRisk.lastErr = lastErr;
    return null;
  }

  async function login(c) {
    const jar = new Map();
    const r1 = await call(`${c.host}/login`, { headers: { Accept: 'text/html' } });
    setCookies(jar, r1);
    const html = await r1.text();
    if (r1.status === 403 || r1.status === 503) throw new Error(`Steadfast blocked the login page (${r1.status}) — your server may be blocked by their firewall`);
    const token = (/name="_token"\s+value="([^"]+)"/.exec(html) || /value="([^"]+)"\s+name="_token"/.exec(html) || /<meta name="csrf-token" content="([^"]+)"/.exec(html) || [])[1] || '';
    if (!token) throw new Error('Steadfast login page changed (no login form found)');
    const body = new URLSearchParams({ _token: token, email: c.email, password: c.password });
    const r2 = await call(`${c.host}/login`, { method: 'POST', body, headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookieHeader(jar), Accept: 'text/html,application/xhtml+xml', Referer: `${c.host}/login`, Origin: c.host } });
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
        headers: { Accept: 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest', Referer: `${c.host}/user/frauds/check`, Cookie: cookieHeader(s.jar), ...(xsrf ? { 'X-XSRF-TOKEN': xsrf } : {}) },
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

  /** Rider name + number of a parcel, read from its page in the merchant panel (needs the merchant login on the Courier page). */
  const riderMiss = new Map(); // consignment -> time of a check that found no rider (checked again after 15 min)
  async function panelRider(cid) {
    const c = cfg();
    if (!c.email || !c.password || !cid) return null;
    if (Date.now() - (riderMiss.get(String(cid)) || 0) < 15 * 60e3) return null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const s = session && Date.now() - session.at < 12 * 3600e3 ? session : await login(c);
      const r = await call(`${c.host}/user/consignment/${encodeURIComponent(cid)}`, { headers: { Accept: 'text/html,application/xhtml+xml', Cookie: cookieHeader(s.jar), Referer: `${c.host}/user/consignment` } });
      const html = await r.text();
      if (r.status === 401 || r.status === 419 || (r.status >= 300 && r.status < 400) || /name="password"/.test(html)) { session = null; continue; } // logged out → log in again
      if (!r.ok) return null;
      const rider = parseRider(html);
      if (!rider) riderMiss.set(String(cid), Date.now());
      return rider;
    }
    return null;
  }
  ctx.panelRider = panelRider;

  const isConfigured = () => cfg().on && Boolean((ctx.sfConfig?.().apiKey && ctx.sfConfig?.().secretKey) || (cfg().email && cfg().password));
  /** API first, then merchant panel. */
  async function courierRisk(phone) {
    if (!cfg().on) return { courier: null, via: null, error: 'risk check is turned off' };
    apiRisk.lastErr = null;
    const errors = [];
    try { const a = await apiRisk(phone); if (a) return { courier: a, via: 'api' }; } catch (e) { errors.push(e.message); }
    if (apiRisk.lastErr) errors.push(apiRisk.lastErr);
    try { const p = await steadfastRisk(phone); if (p) return { courier: p, via: 'panel' }; if (!cfg().email || !cfg().password) errors.push('merchant login not set'); } catch (e) { errors.push(e.message); }
    return { courier: null, via: null, error: errors.join(' · ') || 'no answer' };
  }

  async function check(phone, { fresh = false } = {}) {
    const hit = cache.get(phone);
    if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return { ...hit.data, cached: true };
    const st = repo.customerStats(phone);
    const local = { orders: st.orders, delivered: st.delivered, returned: st.returned };
    const { courier, via, error } = await courierRisk(phone);
    const data = { phone, configured: isConfigured(), via, courier: courier ? { ...courier, ...riskLevel(courier), total: courier.delivered + courier.cancelled } : null, local, error, checked_at: new Date().toISOString() };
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
      session = null; cache.clear();
      const { courier: r, via, error } = await courierRisk(phone);
      if (!r) throw new Error(error);
      const { ratio } = riskLevel(r);
      redirect(res, '/courier', { type: 'ok', text: `Risk check works ✓ (via ${via === 'api' ? 'Steadfast API keys' : 'merchant panel login'}) — ${phone}: ${r.delivered + r.cancelled ? `${r.delivered} delivered, ${r.cancelled} cancelled` : 'no parcel counts'}${ratio === null ? '' : ` (${ratio}% success)`}` });
    } catch (e) {
      redirect(res, '/courier', { type: 'error', text: `Risk check failed: ${e.message}` });
    }
  }, { perm: 'admin' });

  ctx.riskCard = () => {
    const c = cfg();
    return `<section class="card" id="risk">
  <div class="row"><h2>Delivery risk check</h2><span class="badge ${!c.on ? 's-cancelled' : 's-delivered'}">${!c.on ? 'Off' : c.email && c.password ? '● API keys + merchant login' : '● Uses API keys'}</span></div>
  <p class="muted">When you type a customer number on <b>New order</b>, the app shows their Steadfast delivery history (delivered vs cancelled, across all merchants). It first asks Steadfast with the <b>API keys above</b>. If that gives nothing, it logs in to the merchant panel with the email and password below (optional, separate from the API keys).</p>
  <form method="post" action="/courier/risk">
    <label class="check"><input type="checkbox" name="risk_on" value="1" ${c.on ? 'checked' : ''}> Check delivery risk on new orders</label>
    <div class="grid2"><label>Merchant login email <small class="muted">(optional)</small><input name="merchant_email" type="email" value="${esc(c.email)}" autocomplete="off"></label>
    <label>Password ${c.password ? '<small class="muted">saved</small>' : '<small class="error-text">not set</small>'}<input name="merchant_password" type="password" placeholder="${c.password ? '•••••••• (leave blank to keep)' : 'Merchant panel password'}" autocomplete="new-password"></label></div>
    <details><summary class="muted">Advanced</summary><label>Merchant panel address <input name="merchant_host" value="${esc(c.host)}"></label></details>
    <button class="btn">Save</button>
  </form>
  <form method="post" action="/courier/risk/test" class="inline-form mt"><label>Test with a number <input name="phone" placeholder="01XXXXXXXXX" inputmode="tel"></label><button class="btn ghost">Test risk check</button></form>
</section>`;
  };
}
