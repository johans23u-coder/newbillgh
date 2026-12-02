# Garnish Hunt Billing

Self-hosted order management, billing and courier operations for **Garnish Hunt**, built by [etechs](https://etechs.net).
It's an EcomDrive-style back office that runs on your own server and connects directly to **Steadfast Courier**.

## Features

### Orders
- Fast order entry: type the phone number and returning customers fill in automatically, with their order history and return rate shown
- Inside/outside Dhaka delivery pricing, discounts, advance payment (bKash/Nagad), live COD total
- Order sources (Facebook, Instagram, Website, WhatsApp…), courier note, internal staff note
- Edit orders until they're handed to the courier, with stock adjusted automatically
- Duplicate an order, add notes to its history, full audit trail showing who did what
- Status tabs, search (name, phone, invoice, tracking), source and date filters
- **Bulk actions:** confirm, send to Steadfast, print invoices, print shipping labels, mark COD received, cancel

### Orders list (EcomDrive-style)
One row per order with everything at a glance:
- **Date** with "updated X ago" · **Invoice** with a ⋮ menu (details, edit, print invoice/label, pack, confirm, send to Steadfast, send to pending, SMS, duplicate, cancel). The menu opens upward near the bottom of the screen
- **Customer:** name and phone with copy buttons, WhatsApp, address, and a **delivery success %** from their past orders (green / amber / red, "new" for first-timers)
- **Note** (internal and courier notes) · **Products** with status, picture (optional image URL on the product), SKU and quantity
- **Tags:** free tags with **+** to add and × to remove. **Repeat Customer** and **Return risk** are added automatically
- **Status tags:** picked from your own list (Settings → General), e.g. *Employee Discount Order*
- **Print** ✓ once an invoice or label is printed · **Total** with COD state
- **Upload:** the Steadfast **parcel ID**, **Public Tracking** link and **Panel Link** (your merchant panel; the link pattern is editable on the Courier page). Confirmed orders show an **Upload** button
- **User** who created the order · **Source**
- Filter by tag, source, date and status; bulk actions as before

### SMS to customers
- **Settings → SMS:** write your own message with fields you click to insert: `{customer_name}` `{invoice}` `{total}` `{cod}` `{paid}` `{delivery_charge}` `{items}` `{shop_name}` `{shop_phone}` `{tracking_link}`. A live preview shows the character and SMS count (Bangla is 70 characters per SMS)
- **On/off switch:** send this SMS automatically when an order is created (by staff or through the website API). The order is never held up or blocked by the SMS
- **Any SMS provider:** presets for BulkSMSBD, Alpha SMS (sms.net.bd) and Greenweb, or a custom API (GET or POST, form or JSON, placeholders `{api_key}` `{sender_id}` `{to}` `{message}`, phone format 01… or 8801…, and a "success text" to recognise a sent message)
- **Send test** to any number shows exactly what the provider answered
- Send or re-send an SMS from any order (⋮ menu, or a free-text box on the order page)
- Every SMS is logged with its result (Settings → SMS log and the order's history)

### Returns (Pending return → Received)
- Steadfast **cancelled** or **partially delivered** parcels move automatically to **Pending return**. Stock is *not* put back until the parcel physically arrives
- **Receive return:** open the order, enter how many of each item came back. Received units go straight back into stock (logged in the stock ledger)
  - everything back → **Returned**
  - some back → **Partial** (the rest counts as delivered or lost)
- **Delivered**, **Paid partial** (the COD Steadfast actually collected) and courier fees are recorded automatically. A late courier update can't undo a return you've received
- Orders list tabs: **Pending return** and **Partial**; dashboard reminder when parcels are coming back

### Pick list & products needed
- **📋 Pick list:** all products to pick for pending or confirmed orders (or the orders you select → *Print pick list*), grouped by product with quantity, stock and order numbers. Printable with tick boxes
- **🛒 Products needed:** what pending orders need against current stock, how many are short and the estimated cost. Printable shopping list

### Inventory
- **Dashboard:** products, units, stock value at cost/retail, low and out of stock, stock in vs out (30 days), value by category, best sellers, items not moving
- **Products**, **Add products** (single form or CSV/Excel paste import), **Stock ledger** (every stock change with reason, reference, balance and who did it; filter and export), **Low stock** (per-product alert level, waiting quantity, sold in 30 days, days of stock left, suggested reorder → one click to a purchase)

### Purchases, suppliers & expenses
- **Dashboard:** purchases this month, what you owe suppliers, supplier credit, expenses, 6-month trend, biggest dues
- **New purchase:** stock goes up on save. Product cost becomes the weighted average, including shipping and discount (landed cost). Pay now or later (cash/bKash/Nagad/bank…)
- **Suppliers:** balance as **due** or **credit**, payments, full **supplier ledger** with running balance, opening balance
- **Expenses** by category (ads, packaging, rent, salary…), used in Profit & loss

### HRM: staff time
- Working time is tracked from **real activity** (clicks, typing, page actions), not just logging in
- **Today:** who is working now, when each person **started**, last active, time worked and active, a day timeline, and orders created, confirmed and packed
- **Timesheet** for any date range with totals per staff (CSV export). The idle limit (default 10 minutes) is adjustable

### Reports
- **Profit & loss:** product sales − discounts + delivery income = revenue; − product cost − courier fees = gross profit; − expenses = **net profit**. Compared with the previous period, plus a cash view (COD still with the courier)
- **Orders:** per day, status, source, staff, busiest hours, confirm and cancel rates
- **Courier:** parcels sent, delivery success, COD expected, collected and received, fees, average days to deliver, return reasons, highest-return areas
- **Products:** sold product list for any date range (sold, returned, revenue, profit, margin), CSV export
- **Customers:** new vs returning, top customers, customers with returns
- **Business:** 12-month table and chart (orders, revenue, gross and net profit, expenses, purchases, success rate)
- **Areas:** orders by **division (tile map)** and district. Districts are recognised from the address in English or Bangla, including Dhaka areas like Mirpur or Uttara

### Owner SMS alerts (Settings → Owner alerts)
- Several owner numbers
- **Daily** (today), **weekly** (7 days ending on the last day of your week; choose the start day) and **monthly** (from the 1st, sent on the last day) sales reports at a time you choose. Each has a preview and a **Send now** button
- **Big discount alert:** when an order's discount is more than X% (default 10%) of the product price, owners get the invoice number, discount, customer number and who made it
- Messages use "Tk" so English reports fit in one 160-character SMS

### Printing
- A4 invoices with logo and custom footer, several invoices per print job (one per page). Once a parcel is booked, the invoice and label show a **large parcel-ID barcode** with the ID written underneath, and the invoice barcode at half that size
- Shipping labels, two per row, showing the COD amount in large print

### Packing station (barcode scanner)
- **Invoices and shipping labels print with a barcode** of the invoice number (Code 128, readable by any standard scanner)
- **Products → Print all SKU barcodes** prints sticker sheets (name, SKU barcode, price), with a "Barcode" link per product for its stock quantity
- **Packing page:** scan the invoice or label (or the Steadfast tracking code) and the order's products appear. Scan each product's SKU as it goes into the box:
  - correct items turn **green** and count up, with a progress bar
  - a product **not in the order**, or **one too many**, turns **red** and **Confirm pack stays locked**. Staff remove the red line (✕, or Backspace) and scan the right product
  - when every item is scanned exactly, press **Enter** or **Confirm pack**. The server re-checks every scan before recording "packed by <name>" with the time
- Beeps for good and wrong scans, so staff don't have to watch the screen. The cursor always returns to the scan box
- Only confirmed (or already-sent) orders can be packed. Pending orders must be confirmed first. Products without a SKU are flagged
- Packed status shows in the orders list (📦), the order page, the Courier page and the dashboard ("To pack"). Editing an order or moving it back to pending clears its pack
- Optional setting: **orders must be scan-packed before they can be sent to Steadfast**

**Scanner setup:** any USB or Bluetooth scanner that works as a keyboard and sends Enter after each scan (the factory default on almost all of them). Plug it in, open **Packing**, and scan. No drivers needed.

### Courier (Steadfast)
- Connect from the **Courier** page: API keys, connection test, webhook URL and token with copy buttons
- Send one order or many at once. Statuses update automatically through the webhook, with polling as a backup
- Steadfast's delivery fee is recorded per parcel for accurate profit
- **COD reconciliation:** see delivered orders whose cash hasn't arrived from Steadfast yet and mark them received

### Customers
- A profile for every phone number: orders, delivered, returned, total spent, return-risk badge
- Notes, plus **blocking** of fake or repeat-refusal customers (new orders need an explicit override)
- Filters for repeat buyers, customers with returns, and blocked customers

### Products & stock
- SKU, category, selling price, cost price, margin %, stock value
- Quick stock adjust (+10 / −2), low-stock warnings on the dashboard. Stock can never go below zero by hand

### Stock rules
- **An order can only be confirmed when every product is in stock.** Stock is taken out at that moment
- Pending orders **don't** take stock, so unconfirmed or fake orders never tie it up. You can still take an order for an item that's out of stock: it stays pending, and the form warns you
- Every route to "confirmed or later" is checked: the Confirm button, the status menu, bulk confirm, reopening a cancelled order, and **Send to Steadfast** (checked *before* a parcel is booked)
- If stock is short, the order page lists exactly what's missing (e.g. "need 3, only 2 in stock") and Confirm is disabled
- The orders list has a **Need stock** tab, and the Products page has a **Waiting** column with the quantity pending orders need, so you know what to restock
- Moving an order back to pending, cancelling it, or a returned parcel puts the stock back
- Editing a confirmed order re-checks stock. Editing a pending order doesn't need stock
- Steadfast status updates are always recorded (the parcel has physically left)

### Reports
- Date presets or a custom range: orders, gross sales, average order value, delivered, returned, **delivery success rate**
- Daily sales chart, top products with margin, performance by source and by staff
- **Gross profit:** product sales − cost − discounts + delivery charged − Steadfast fees
- CSV export that opens in Excel, protected against formula injection

### Team & security
- Staff accounts with roles: **admin** (everything), **manager** (orders, products, reports, COD), **staff** (orders and courier only)
- Hashed passwords (scrypt), login rate limiting, sessions you can revoke, cross-site request protection
- Disabling a user signs them out instantly. The last admin can't be removed

### For customers
- Public **order tracking page** (`/track`): the customer enters their invoice number and phone number to see a progress timeline and the Steadfast tracking link. Internal details stay hidden

### Integrations
- **Website/app API** with API keys: create orders by SKU, list products, check order status
- Database **backup download** from Settings

### Tech
- Node.js 22+, built-in SQLite, **zero npm dependencies**
- Existing databases upgrade automatically on start
- 35 automated tests covering every module

## Requirements

Node.js **22.5 or newer** (`node --version`).

## Run locally

```bash
cp .env.example .env
npm start            # http://127.0.0.1:3000 → create your admin on the setup screen
npm test
```

## Deploy on the Contabo VPS

```bash
# 1. Node 22, nginx, certbot
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs nginx certbot python3-certbot-nginx

# 2. App
sudo useradd -r -s /usr/sbin/nologin garnish
sudo git clone https://github.com/johans23u-coder/newbillgh /opt/garnish-billing
cd /opt/garnish-billing
sudo cp .env.example .env && sudo nano .env     # set COOKIE_SECURE=1 (shop details can be set later in Settings)
sudo mkdir -p data && sudo chown -R garnish:garnish /opt/garnish-billing && sudo chmod 600 .env

# 3. Service
sudo cp deploy/garnish-billing.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now garnish-billing

# 4. nginx + HTTPS
sudo cp deploy/nginx.conf /etc/nginx/sites-available/garnish-billing   # edit server_name
sudo ln -s /etc/nginx/sites-available/garnish-billing /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d billing.yourdomain.com
```

Then open `https://billing.yourdomain.com` **straight away** and create the admin account on the setup screen. Alternatively, set `ADMIN_PASSWORD` in `.env` before starting.

**Update:** `cd /opt/garnish-billing && sudo -u garnish git pull && sudo systemctl restart garnish-billing`. The database upgrades itself.
When upgrading from an older version, pending orders give back the stock they were holding (it's now taken on confirm). This happens once and is noted in each order's history.

**Logs:** `sudo journalctl -u garnish-billing -f`

### Switching a server that ran OMS v2

This app uses `data/billing.db`, and OMS v2 used `data/oms.db`. Your original v1 `billing.db` is still there and upgrades automatically. Anything entered **only** in OMS v2 isn't carried over, so check before switching if OMS v2 was used for real orders.

```bash
cd /opt/garnish-billing
sudo systemctl stop garnish-billing
sudo cp -a data data-backup-$(date +%F)                                   # safety copy of both databases
sudo -u garnish git pull
sudo cp deploy/garnish-billing.service /etc/systemd/system/ && sudo systemctl daemon-reload   # starts src/server.js again
sudo systemctl start garnish-billing
```

**Backups:** Settings → *Download backup*, or a nightly cron job: `sqlite3 /opt/garnish-billing/data/billing.db ".backup /root/backups/billing-$(date +%F).db"`

## First-time setup checklist

1. **Settings → General:** shop name, phone, address, logo, invoice footer, delivery charges, order sources
2. **Settings → Users:** add your team with the right roles
3. **Products:** add products with SKU, price, cost and stock
4. **Courier:** paste the Steadfast API key and secret key, click **Test connection**, then **Generate token** and copy the callback URL and token into Steadfast's webhook settings
5. Create a test order and send it to Steadfast to check it end to end

## Daily workflow

1. New orders come in (staff enter them, or the website sends them through the API) and arrive as **pending**
2. Call the customer, then **Mark confirmed**. The dashboard flags pending orders older than 24 hours
3. **Orders → Print invoices / shipping labels** (they carry the barcode)
4. **Packing:** scan each invoice, then scan the products into the box and confirm
5. **Courier → Send selected to Steadfast**
6. Steadfast updates the status automatically: in transit → delivered / returned
7. When Steadfast pays out, go to **Orders → COD due**, select the orders and **Mark COD received**

## Website API

Create a key in **Settings → Website API**. Send it as `X-API-Key: ghk_…` (or `Authorization: Bearer ghk_…`).

```http
POST /api/v1/orders
Content-Type: application/json

{
  "customer_name": "Rahim",
  "customer_phone": "01712345678",
  "customer_address": "House 5, Road 2, Mirpur 10, Dhaka",
  "delivery_zone": "inside",          // "inside", "suburban" or "outside"; sets the delivery charge from Settings
  "items": [{ "sku": "GH-001", "qty": 2 }],
  "paid": 0,                          // advance paid, optional
  "discount": 0,                      // optional
  "note": "Call first",               // shown to the courier, optional
  "source": "Website"                 // optional, defaults to the key name
}
```

Response `201`: `{ "order": { "invoice_no": "GH00042", "total": 1360, "cod_amount": 1360, "status": "pending", … } }`
Orders come in as **pending**, even if an item is out of stock: it just can't be confirmed until stock arrives.
Validation problems (phone, address, unknown SKU, blocked customer) return `422 { "error": "…" }`.

- `GET /api/v1/products` lists active products with SKU, price and stock
- `GET /api/v1/orders/{invoice_no}` returns status, totals and tracking code

Limit: 120 requests per minute per key.

## Steadfast notes

Built against Steadfast's v1 API (`portal.packzy.com/api/v1`: `create_order`, `status_by_cid`, `get_balance`, webhook `delivery_status` / `tracking_update`).
Status mapping: `delivered` → delivered, `partial_delivered` → partial delivered, `cancelled` → returned (stock goes back), `hold` → on hold, everything else in progress → in transit.
Before going live, send one real test parcel and confirm it appears correctly in the Steadfast panel.

## Project layout

```
src/server.js      entry point
src/app.js         routes, permissions, webhook, API
src/db.js          SQLite schema, migrations, data functions, reports
src/auth.js        roles, password hashing
src/barcode.js     Code 128 barcode generator (SVG)
src/sms.js         SMS gateway client, templates, presets
src/inventory.js   inventory dashboard, import, stock ledger, low stock
src/purchases.js   purchases, suppliers, payments, expenses
src/hrm.js         staff activity tracking and timesheets
src/reports.js     P&L, orders, courier, products, customers, business, areas
src/notify.js      owner SMS reports and discount alerts
src/charts.js      minimal animated charts (HTML/SVG)
src/geo.js         Bangladesh districts and divisions
src/steadfast.js   Steadfast client, status mapping, poller
src/views.js       HTML pages
src/config.js      .env loading
public/            CSS and browser script
test/              node:test suite (mock Steadfast)
deploy/            systemd and nginx configs
```
