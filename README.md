# Garnish Hunt Billing

Self-hosted order management and billing for **Garnish Hunt**, built by [etechs](https://etechs.net). Works like EcomDrive, but runs on your own server and talks straight to **Steadfast Courier**.

## Features

- **Orders**: customer, BD mobile validation (01XXXXXXXXX, +880 accepted), multiple items, delivery charge, discount, advance payment, auto COD amount
- **Invoices**: numbered (`GH00001`…), printable in A4 from the browser
- **Products & stock**: stock comes off when an order is placed and goes back on cancel or return
- **Steadfast**:
  - one-click "Send to Steadfast" (creates the consignment, saves the consignment ID and tracking code)
  - automatic status updates through the **webhook**, plus a **poll** every 30 min as a backup
  - Steadfast statuses map onto order statuses (`delivered`, `partial_delivered`, `cancelled → returned`, `hold → on_hold`, everything in progress → `in_transit`)
- **Dashboard**: today's orders, pending / to ship / with courier, COD still to collect, delivered value, low stock
- **Search & filter** by name, phone, invoice or consignment, plus **CSV export** that opens in Excel
- **Courier management page**: Steadfast keys, connection test, webhook URL and token, bulk send, sync now
- Full history log per order
- Admin login (rate-limited), session cookies, cross-site request protection

**No npm dependencies.** It uses Node's built-in SQLite and HTTP, so there's nothing to `npm install`.

## Requirements

- Node.js **22.5 or newer** (`node --version`)

## Run locally

```bash
cp .env.example .env      # then set ADMIN_PASSWORD
npm start                 # http://127.0.0.1:3000
npm test                  # runs the test suite against a mock Steadfast
```

## Deploy on the Contabo VPS

```bash
# 1. Node 22
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs

# 2. App
sudo useradd -r -s /usr/sbin/nologin garnish
sudo git clone https://github.com/johans23u-coder/newbillgh /opt/garnish-billing
cd /opt/garnish-billing
sudo cp .env.example .env && sudo nano .env       # set password, shop details, Steadfast keys, COOKIE_SECURE=1
sudo mkdir -p data && sudo chown -R garnish:garnish /opt/garnish-billing
sudo chmod 600 .env

# 3. Service
sudo cp deploy/garnish-billing.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now garnish-billing
sudo journalctl -u garnish-billing -f              # logs

# 4. nginx + HTTPS
sudo cp deploy/nginx.conf /etc/nginx/sites-available/garnish-billing   # edit server_name
sudo ln -s /etc/nginx/sites-available/garnish-billing /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d billing.yourdomain.com
```

**Update later:** `cd /opt/garnish-billing && sudo -u garnish git pull && sudo systemctl restart garnish-billing`

**Backup:** copy `data/billing.db` (for example, a nightly cron job with `sqlite3 data/billing.db ".backup backup-$(date +%F).db"`).

## Steadfast setup (Courier page)

Everything is done from **Courier** in the top menu. You don't need to edit `.env` for this.

1. Steadfast merchant panel → **API** → copy the **API Key** and **Secret Key**.
2. In the app's **Courier** page, paste both and click **Save settings**, then **Test connection**. You should see *Connected to Steadfast ✓* with your balance.
3. Click **Generate token**. Copy the **Callback URL** and **Auth token** shown there into Steadfast's webhook settings. The callback URL must be `https://`, so set up the domain and certificate first.
4. Pick the auto-sync interval (default 30 min). This is the backup if a webhook is missed.

The Courier page also lets you:
- **Send selected to Steadfast**: send every confirmed, unsent order in one click
- **Sync statuses now**: check all parcels with the courier immediately
- see every parcel with the courier: consignment, tracking link, Steadfast status, COD

Keys saved on the page override any `STEADFAST_*` values in `.env`. **Remove saved keys** falls back to `.env`. Keys are stored in `data/billing.db`, so keep that file private and backed up.

> Built against Steadfast's v1 API (`portal.packzy.com/api/v1`: `create_order`, `status_by_cid`, webhook `delivery_status` / `tracking_update`). Before going live, send one real test parcel and confirm it shows up correctly in the Steadfast panel.

## Order flow

`pending` → (call the customer) → `confirmed` → **Send to Steadfast** → `shipped` → `in_transit` → `delivered` / `partial_delivered` / `returned`
Cancel any time before shipping and the stock goes back automatically.

## Project layout

```
src/server.js      entry point
src/app.js         HTTP routes, auth, webhook
src/db.js          SQLite schema + data functions
src/steadfast.js   Steadfast API client, status mapping, poller
src/views.js       HTML pages
public/            CSS + order-form script
test/              node:test suite (mock Steadfast)
deploy/            systemd + nginx configs
```
