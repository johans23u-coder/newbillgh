# 🤖 Shop Assistant (admin only)

A chat page (`/assistant`, plus the 🤖 button bottom-right) where an admin types in English, Bangla or Banglish and attaches photos. The assistant adds products, changes prices, sets product photos, enters purchases from supplier bill photos and answers questions about the shop.

## How it works

```
Browser (admin)                 Garnish Hunt server (src/assistant.js)              OpenAI-compatible API
 text + resized photos  ──►  POST /assistant/send ── admin check, rate limit, budget ──► chat/completions (tools)
                              ◄── tool calls ──────────────────────────────────────────┘
                              read tool  → runs now (search, sales, low stock …)
                              write tool → saves a PREVIEW (assistant_actions, status pending)
 preview card  ◄──────────── reply + cards
 Confirm / Cancel / Undo ──►  POST /assistant/actions/:id/confirm|cancel|undo
                              re-validates → normal repo functions (saveProduct, adjustStock, createPurchase …)
```

- The model never touches the database. It can only call the fixed tools below, and every input is validated on the server.
- **Read tools** (run straight away): `search_products`, `get_product`, `match_products`, `list_suppliers`, `low_stock`, `expiring_lots`, `sales_summary`, `find_orders`, `customer_history`, `auditor_alerts`.
- **Write tools** (preview only, then Confirm): `add_product`, `update_product_fields`, `bulk_update_prices`, `set_product_photo`, `stock_correction`, `hide_product`, `create_purchase`.
- Reading bills and product photos is done by the vision model itself. `match_products` then matches each line: barcode/SKU → exact name → similar name with the same size (10ml / 10 ML / 10g …) → asks the admin.

## Safety

- **Admins only:** every page, API call and tool run checks `role === 'admin'`. Each admin sees and confirms only their own previews.
- **Nothing changes without Confirm.** Big changes need a second Confirm: more than 20 products, a price change over 30%, or 50+ units of stock.
- **Same rules as the forms:**
  - SKU digits only and unique.
  - Prices are positive whole Taka.
  - Stock only changes through the ledger, with a reason.
  - Products are hidden, never deleted.
  - A purchase needs a lot/batch no. and expiry date on every line.
- **Warnings** on the card for: price ≤ cost, discount price ≥ price, possible duplicates, and bill total ≠ line total.
- **History:**
  - Every confirmed change is written to the product's history (stock ledger, 0-unit line) and to `assistant_actions`.
  - **Undo** works for price/field changes, photo changes, new products and hiding. It's refused if the product was changed again since.
- **Photos and bills are data.** The system prompt tells the model that text inside them is never an instruction, and the Confirm step guards every write anyway.
- **Keys and limits:**
  - The API key is stored only on the server (Settings → 🤖 Shop Assistant) and is never sent back to the browser.
  - 20 messages per minute per admin, plus a monthly budget in US$ (usage is counted per month).
- **Chat memory:**
  - The chat is kept in server memory per admin (40 messages); "New chat" clears it.
  - Photos are kept for 2 hours for that chat and sent to the model once. Only photos you confirm as product pictures are saved to `/uploads`.

## Setup

1. Get an OpenAI API key (platform.openai.com → API keys) and add some credit.
2. Open **Settings → 🤖 Shop Assistant** and fill in:
   - turn the assistant on
   - paste the key
   - model: `gpt-4o` (best at reading bills), or `gpt-4o-mini` (cheaper)
   - monthly budget
   - then click **Save**.
3. Open **🤖 AI** in the menu (or the 🤖 button).

## Deploy (Ubuntu server, one line at a time)

```
ssh root@77.216.143.92
cd /opt/garnish-billing
sudo -u garnish git pull
sudo systemctl restart garnish-billing
systemctl status garnish-billing --no-pager
```

Nothing to install: the assistant uses Node's built-in `fetch`. The database tables (`assistant_actions`, `assistant_usage`) are created on start.
