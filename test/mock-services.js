// Fake Steadfast API + fake SMS gateway for the tests. Run: node test/mock-services.js <port>
'use strict';
const http = require('node:http');
const parcels = {}; let cid = 5000; const sms = [];
http.createServer((req, res) => {
  let b = ''; req.on('data', c => (b += c)); req.on('end', () => {
    const j = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/sms') { sms.push({ to: u.searchParams.get('to'), msg: u.searchParams.get('msg') }); return j(200, { response_code: 202, success_message: 'SMS Submitted' }); }
    if (u.pathname === '/_sms') return j(200, sms);
    if (u.pathname === '/_set') { const d = JSON.parse(b); Object.assign(parcels[d.cid], d); return j(200, { ok: 1 }); }
    if (req.headers['api-key'] !== 'K' || req.headers['secret-key'] !== 'S') return j(401, { message: 'Unauthorized' });
    if (u.pathname === '/api/v1/create_order' && req.method === 'POST') {
      const d = JSON.parse(b); if (!d.invoice || !/^01\d{9}$/.test(d.recipient_phone)) return j(422, { status: 400, errors: { recipient_phone: ['invalid'] } });
      const c = { consignment_id: ++cid, invoice: d.invoice, tracking_code: 'SF' + cid, cod_amount: d.cod_amount, status: 'in_review', updated_at: '2026-11-30 10:00:00' };
      parcels[cid] = { ...c, sent: d }; return j(200, { status: 200, message: 'Consignment has been created successfully.', consignment: c });
    }
    const m = u.pathname.match(/status_(with_return_status_)?by_cid\/(\d+)/);
    if (m) { const c = parcels[m[2]]; return j(200, { status: 200, delivery_status: c ? c.status : 'unknown', ...(m[1] ? { return_status: c && c.ret } : {}) }); }
    if (u.pathname.endsWith('/get_balance')) return j(200, { status: 200, current_balance: 1234 });
    if (u.pathname.includes('/fraud_check/score/')) return j(200, { status: 200, data: { total_parcels: 5, total_delivered: 4 } });
    j(404, { message: 'not found' });
  });
}).listen(+process.argv[2] || 4500, '127.0.0.1', () => process.stdout.write('ready\n'));
