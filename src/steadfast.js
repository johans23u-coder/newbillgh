import { shortageText } from './db.js';

// Steadfast Courier API client + status sync.
// API docs: Steadfast merchant portal -> API. Base URL: https://portal.packzy.com/api/v1

/** "Herb Pack ×2 (Lot B12, Exp 2027-03-01); Edible Flowers ×1" — sent as the parcel's item description. */
export const ITEM_DESC_MAX = 250; // Steadfast item_description limit (characters)
export function itemDescription(order) {
  const text = (order.items || []).map((i) => {
    const lots = (i.lots || []).map((l) => [l.lot_no ? `Lot ${l.lot_no}` : '', l.expiry ? `Exp ${l.expiry}` : ''].filter(Boolean).join(', ')).filter(Boolean);
    return `${i.name} ×${i.qty}${lots.length ? ` (${lots.join('; ')})` : ''}`;
  }).join('; ');
  if (text.length <= ITEM_DESC_MAX) return text;
  const cut = text.slice(0, ITEM_DESC_MAX - 1);
  const sp = cut.lastIndexOf(' ');
  return `${(sp > ITEM_DESC_MAX * 0.6 ? cut.slice(0, sp) : cut).replace(/[\s;,(]+$/, '')}…`; // never more than 250, cut at a word
}

export function steadfastClient({ baseUrl, apiKey, secretKey }, fetchImpl = globalThis.fetch) {
  async function call(method, path, body) {
    const res = await fetchImpl(baseUrl + path, {
      method,
      headers: {
        'Api-Key': apiKey,
        'Secret-Key': secretKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    if (!res.ok || (data.status && Number(data.status) >= 400)) {
      const detail = data.errors ? JSON.stringify(data.errors) : data.message || text.slice(0, 200);
      throw new Error(`Steadfast error (${res.status}): ${detail}`);
    }
    return data;
  }

  return {
    get configured() { return Boolean(apiKey && secretKey); },

    /** Create a consignment for one order. */
    async createOrder(order) {
      const data = await call('POST', '/create_order', {
        invoice: order.invoice_no,
        recipient_name: order.customer_name,
        recipient_phone: order.customer_phone,
        recipient_address: order.customer_address.slice(0, 250),
        cod_amount: order.total - order.paid,
        note: order.note || '',
        item_description: itemDescription(order),
      });
      const c = data.consignment;
      if (!c || !c.consignment_id) throw new Error(`Steadfast did not return a consignment: ${data.message || JSON.stringify(data).slice(0, 200)}`);
      return c; // { consignment_id, invoice, tracking_code, status, ... }
    },

    async statusByCid(cid) {
      const data = await call('GET', `/status_by_cid/${encodeURIComponent(cid)}`);
      return data.delivery_status;
    },

    async balance() {
      const data = await call('GET', '/get_balance');
      return data.current_balance;
    },
  };
}

/** Map Steadfast delivery_status -> our order status (null = don't change). */
export function mapCourierStatus(s) {
  switch (String(s || '').toLowerCase()) {
    case 'delivered': return 'delivered';
    // Parcel is coming back (fully or the undelivered part): wait until we physically receive it.
    case 'partial_delivered': return 'pending_return';
    case 'cancelled': return 'pending_return';
    case 'hold':
    case 'exceptional': // lost / damaged / off the normal path — needs a look, like a hold
      return 'on_hold';
    case 'in_review': return null; // just booked, Steadfast hasn't accepted it yet → the order stays where it is
    case 'pending': return 'shipped'; // with Steadfast → Shipped
    case 'delivered_approval_pending':
    case 'partial_delivered_approval_pending':
    case 'cancelled_approval_pending':
    case 'unknown_approval_pending':
      return 'in_transit';
    default: return null;
  }
}

/** Apply a courier status to an order: record it, and move the order status if it maps. */
export function applyCourierStatus(repo, orderId, courierStatus, message, charge, codAmount) {
  repo.setCourierStatus(orderId, courierStatus, message, charge);
  const st = String(courierStatus || '').toLowerCase();
  if (['delivered', 'partial_delivered'].includes(st)) repo.setCodCollected(orderId, codAmount ?? (st === 'delivered' ? (() => { const o = repo.getOrder(orderId); return o ? o.total - o.paid : null; })() : null));
  // Once we've received the return ourselves, courier updates no longer move the order.
  const o = repo.getOrder(orderId);
  if (o?.return_received_at || o?.force_cancelled_at) return; // admin force-cancelled: courier can't reopen it
  const mapped = mapCourierStatus(courierStatus);
  // The parcel is physically with the courier, so its status is recorded even if stock records disagree.
  if (!mapped) return;
  // pending at Steadfast = Shipped; the rider's "approval pending" steps keep it in Shipped / In transit
  if (mapped === 'in_transit' && ['shipped', 'in_transit'].includes(o.status)) return;
  if (mapped === 'shipped' && ['in_transit', 'on_hold'].includes(o.status)) return; // already further along
  const unscanned = o.status === 'pending' && !o.packed_at && ['shipped', 'in_transit'].includes(mapped);
  repo.setStatus(orderId, mapped, { source: 'steadfast', force: true });
  if (unscanned) repo.flagUnscanned?.(orderId); // went to the courier without the packing scan → ⚠ not scanned
}

/** Push one order to Steadfast. */
export async function sendOrder(repo, client, orderId, user = null) {
  const o = repo.getOrder(orderId);
  if (!o) throw new Error('Order not found');
  if (o.consignment_id) throw new Error(`Already sent (consignment ${o.consignment_id})`);
  if (['cancelled', 'returned', 'delivered'].includes(o.status)) throw new Error(`Cannot send a ${o.status} order`);
  if (!client.configured) throw new Error('Steadfast is not connected — add the API keys on the Courier page');
  if (repo.settings?.().requirePacking && !o.packed_at) throw new Error(`${o.invoice_no} isn't packed yet — scan it at the Packing station first`);
  // A pending order can go to the courier even without stock (stock may go negative).
  const pending = o.status === 'pending';
  const short = pending ? [] : repo.stockShortages(orderId);
  if (short.length) throw new Error(`${o.invoice_no}: ${shortageText(short)}. Add stock before sending.`);
  const c = await client.createOrder(o);
  repo.setConsignment(orderId, { consignment_id: c.consignment_id, tracking_code: c.tracking_code, courier_status: c.status }, user);
  if (!pending) repo.setStatus(orderId, 'shipped', { source: 'steadfast', user }); // a pending order stays pending after upload
  return c;
}

export async function refreshOrder(repo, client, orderId) {
  const o = repo.getOrder(orderId);
  if (!o?.consignment_id) throw new Error('Order has not been sent to Steadfast');
  const s = await client.statusByCid(o.consignment_id);
  if (s) applyCourierStatus(repo, orderId, s);
  return s;
}

/** Poll all in-flight consignments. Returns number of orders checked. */
export async function pollAll(repo, client, log = console) {
  if (!client.configured) return 0;
  const list = repo.ordersToPoll();
  for (const o of list) {
    try {
      const s = await client.statusByCid(o.consignment_id);
      repo.markCourierChecked?.(o.id);
      if (s) applyCourierStatus(repo, o.id, s);
    } catch (e) {
      log.error(`[steadfast poll] order ${o.id}: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, 250)); // be gentle with the API
  }
  return list.length;
}
