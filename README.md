# Garnish Hunt OMS

Self-hosted order management for **Garnish Hunt**, built by [etechs](https://etechs.net). It works like EcomDrive, runs on your own server, and talks straight to **Steadfast Courier**.

**No npm packages.** It uses only Node.js's built-in SQLite and HTTP, so there's nothing to `npm install`. Requires **Node.js 22.13 or newer**.

## What's inside

| Area | Pages |
|---|---|
| **Orders** | New Order (customer history and block-list warning), Order List (status tabs, bulk actions), **Web Orders**, **POS shop sale**, Preorders, Super Edit, Scan To Update (barcode scanner), Courier Invoice Upload, Order Block List, invoices, WhatsApp copy, call log |
| **Steadfast** | Send one or many orders; automatic status updates through the signed webhook; backup status check; real delivery charge saved on each order; delivery-risk check; balance; keys and webhook token set from the app |
| **Inventory** | Dashboard, products (cost, price, warranty, barcode), stock per branch, stock ledger, transfers, adjustments, warranty claims, low stock |
| **Purchase** | Dashboard, quotation requests, purchase orders, receiving stock, suppliers, supplier payments and ledger |
| **Task & Follow-up** | Task board, follow-up call lists, My Work with check-in |
| **Ads & Marketing** | Ad spend by platform and campaign, ads dashboard (cost per order, return on ad spend), profit per campaign, **SMS marketing** and **automatic status SMS** |
| **Customers** | Customer list with delivery success %, **CSV bulk upload** |
| **HRM** | Dashboard, staff, attendance, monthly report, shifts, payroll with advances and payslips, **Departments & SOP** |
| **Finance** | Dashboard, accounts (cash, bank, bKash, Nagad) with live balances, transfers, income and expenses, cash flow, assets |
| **Reports** | Profit & Loss, **12-month business report**, product report, employee report, **activity log** |
| **Team** | A login per person; roles: Admin, Manager, Moderator, Warehouse, Accountant. Live updates for everyone. |

## Run it on your computer

```bash
cp .env.example .env      # set ADMIN_PASSWORD
npm start                 # http://127.0.0.1:3000
npm test                  # 11 end-to-end tests against a fake Steadfast and SMS gateway
```

## Install on the Contabo VPS

**One command** (new install or upgrade). Run it on the VPS:

```bash
curl -fsSL https://raw.githubusercontent.com/johans23u-coder/newbillgh/oms-v2/deploy/install.sh | sudo bash
```

It asks for the web address, an email for the HTTPS certificate and the admin password. It then sets up Node 22, the service, nginx, HTTPS and nightly backups. On an existing first-version install it backs up the database and copies the orders over. Run it again any time to update.

The manual steps below do the same thing.

```bash
# 1. Node 22 and nginx
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs nginx
node -v                                             # v22.13 or newer

# 2. App
sudo useradd -r -s /usr/sbin/nologin garnish
sudo git clone https://github.com/johans23u-coder/newbillgh /opt/garnish-billing
cd /opt/garnish-billing
sudo cp .env.example .env && sudo nano .env        # PUBLIC_URL, ADMIN_PASSWORD, shop details
sudo mkdir -p data && sudo chown -R garnish:garnish /opt/garnish-billing && sudo chmod 600 .env

# 3. Service
sudo cp deploy/garnish-billing.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now garnish-billing
sudo journalctl -u garnish-billing -f              # logs

# 4. nginx and HTTPS
sudo cp deploy/nginx.conf /etc/nginx/sites-available/garnish-billing   # change server_name
sudo ln -s /etc/nginx/sites-available/garnish-billing /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo certbot --nginx -d billing.yourdomain.com
```

Sign in with `ADMIN_USER` and `ADMIN_PASSWORD`, then:

1. **Settings → Business settings:** phone, address, delivery charges.
2. **Settings → Logins & roles:** one login per staff member.
3. **HRM → Staff & Roles:** add staff and link each one to their login.
4. **Finance → Accounts & Bank:** bKash, Nagad and bank accounts with their current balances.
5. **Customers → Bulk Upload:** import products and customers from Excel (saved as CSV).

## Upgrading from the first version

The app folder, service name, user and database folder stay the same. Your old `.env` still works, because the old `ADMIN_PASSWORD`, `STEADFAST_*` and `SHOP_*` names are understood.

```bash
cd /opt/garnish-billing
sudo systemctl stop garnish-billing
sudo cp data/billing.db data/billing-before-v2.db                       # safety copy
sudo -u garnish git pull
sudo cp deploy/garnish-billing.service /etc/systemd/system/ && sudo systemctl daemon-reload
sudo cp deploy/nginx.conf /etc/nginx/sites-available/garnish-billing    # then put your server_name back
sudo nginx -t && sudo systemctl reload nginx
sudo systemctl start garnish-billing && sleep 2 && sudo systemctl stop garnish-billing   # creates data/oms.db
sudo -u garnish node scripts/migrate-v1.js                               # copies orders, products and Steadfast keys
sudo systemctl start garnish-billing
```

The migration can run more than once; orders that are already there are skipped. The old version had no cost prices, so add those in **Products** to get correct profit figures.

## Steadfast

Everything is in **Courier → Steadfast**:

1. **API key and secret key:** from Steadfast → Tools → API. Click **Save keys**, then **Test connection**.
2. **Webhook:** click **Create token**. In Steadfast → Tools → Webhook, paste the **Callback URL** (`https://your-domain/api/sf/webhook`) and the **Auth token**.
3. **Backup status check:** every 30 minutes by default.

Every webhook is checked against Steadfast's `X-Signature` (HMAC-SHA256 with your token), and repeats are skipped using `Idempotency-Key`. Steadfast's `delivery_charge` is saved as the order's courier cost.

| Steadfast | Order status |
|---|---|
| in_review | RTS |
| pending | Shipped |
| hold | Hold |
| delivered | Delivered |
| partial_delivered | Partial (amount collected is saved) |
| cancelled | Pending Return |
| cancelled + return received | Returned (stock goes back) |

## Website / app orders

**Orders → Web Orders → Create API key.** Orders sent to this API appear as **Pending**, with stock taken out, the block list checked and an automatic SMS sent if one is set.

```http
POST /api/public/orders
X-Api-Key: gh_xxxxxxxx
Content-Type: application/json

{"name":"Rahim","phone":"01711111111","address":"House 1, Dhanmondi, Dhaka",
 "items":[{"sku":"GB-S","qty":1}],"delivery_charge":70,"advance":0,"external_id":"APP-1001"}
```

- `GET /api/public/orders/{invoice}`: status and Steadfast tracking link, for showing customers on your site.
- `GET /api/public/products`: names, prices and stock.
- Phone numbers can be `01…`, `8801…` or `+8801…`.
- Items are matched by `sku`.
- `external_id` stops the same order being saved twice.

**WooCommerce:** Settings → Advanced → Webhooks → Topic *Order created*. Set the delivery URL to `https://your-domain/api/public/woocommerce?key=YOUR_KEY`, and set the secret to the same key.

## SMS

In **Ads & Marketing → SMS Marketing → Gateway & auto SMS**, paste your provider's "send SMS" link, for example BulkSMSBD, SSL Wireless, Alpha SMS or MiMSMS:

```
http://bulksmsbd.net/api/smsapi?api_key=KEY&type=text&senderid=ID&number={number}&message={message}
```

- `{number}` is sent as `8801…`. Use `{number11}` if your provider wants `01…`.
- Write a message for each status (Pending, Shipped, Delivered…). They're sent automatically, including when Steadfast changes a status.
- Campaigns can go to all customers, customers who received an order, customers inactive for 60+ days, or numbers you paste.
- Every SMS is logged.

## Backups

```bash
sudo crontab -u garnish -e
0 3 * * * cd /opt/garnish-billing && /usr/bin/node scripts/backup.js >> data/backup.log 2>&1
```

This keeps the last 14 nightly copies in `data/backups/`. Copy them off the server now and then. **Settings → Download full backup** gives a JSON copy any time.

Forgot a password? `sudo -u garnish node scripts/reset-password.js admin NewPassword123`

## Troubleshooting

| Problem | Fix |
|---|---|
| `node:sqlite` error in the logs | Node is older than 22.13. Reinstall Node 22. |
| "Steadfast replied 401" | Wrong API or secret key. After 10 wrong tries Steadfast locks them for an hour. |
| Webhook health shows 401 in Steadfast | The Auth token doesn't match the one in Courier → Steadfast. |
| Webhook health shows 503 | No webhook token yet. Click **Create token**. |
| Live updates are slow | Add the `/api/events` block from `deploy/nginx.conf` to your nginx file. |
| SMS shows "Failed" | Open the SMS log to see the gateway's reply. Check the link and your SMS balance. |

## Project layout

```
server.js            server: logins, data sync, Steadfast, webhook, web orders, SMS, activity log
public/              the app: index.html, core.js, orders.js, stock.js, work.js, money.js, extra.js
scripts/             backup.js, reset-password.js, migrate-v1.js
test/                oms.test.js (end-to-end), mock-services.js (fake Steadfast and SMS)
deploy/              systemd service and nginx config
data/                database (created on first start, not in git)
```
