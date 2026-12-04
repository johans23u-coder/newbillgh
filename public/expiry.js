// Expiry typed as one number box on New purchase → yyyy-mm-dd (day 00 = month only). Used in the browser and on the server.
//   0529 / 05/29 / 05/2029 → May 2029 · 15052029 / 15/05/2029 → 15 May 2029 · 20290513 / 2029-05-13 → 13 May 2029 · 2029-05 → May 2029
(function (g) {
  const pad = (n) => String(n).padStart(2, '0');
  const ok = (y, m, d) => y >= 2000 && y <= 2099 && m >= 1 && m <= 12 && (d === 0 || (d >= 1 && d <= new Date(Date.UTC(y, m, 0)).getUTCDate()));
  const out = (y, m, d) => (ok(y, m, d) ? `${y}-${pad(m)}-${pad(d)}` : '');
  const yy = (n) => (n < 100 ? 2000 + n : n);
  g.parseExpiry = function parseExpiry(raw) {
    const s = String(raw || '').trim().replace(/[০-৯]/g, (c) => String(c.charCodeAt(0) - 0x09E6));
    if (!s) return '';
    const parts = s.split(/\D+/).filter(Boolean);
    if (parts.length >= 2) {
      const n = parts.map(Number);
      if (parts[0].length === 4) return out(n[0], n[1], n[2] || 0); // 2029-05, 2029/05/13
      if (parts.length === 2) return out(yy(n[1]), n[0], 0); // 05/29, 05/2029
      return out(yy(n[2]), n[1], n[0]); // 15/05/2029, 15-05-29
    }
    const d = parts[0] || '';
    if (d.length === 4) return out(2000 + Number(d.slice(2)), Number(d.slice(0, 2)), 0); // 0529 = MMYY
    if (d.length === 6) { // 052029 = MMYYYY, else 150529 = DDMMYY
      const a = d.slice(2, 4) === '20' ? out(Number(d.slice(2)), Number(d.slice(0, 2)), 0) : '';
      return a || out(2000 + Number(d.slice(4)), Number(d.slice(2, 4)), Number(d.slice(0, 2)));
    }
    if (d.length === 8) { // 20290513 = YYYYMMDD, else 15052029 = DDMMYYYY
      return out(Number(d.slice(0, 4)), Number(d.slice(4, 6)), Number(d.slice(6))) || out(Number(d.slice(4)), Number(d.slice(2, 4)), Number(d.slice(0, 2)));
    }
    return '';
  };
  /** yyyy-mm-dd → what goes back in the box: 05/2029 (month only) or 15/05/2029 */
  g.expiryText = function expiryText(v) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || ''));
    return m ? (m[3] === '00' ? `${m[2]}/${m[1]}` : `${m[3]}/${m[2]}/${m[1]}`) : '';
  };
})(typeof window !== 'undefined' ? window : globalThis);
