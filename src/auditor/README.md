# 🛡 Inventory auditor (shared module)

This folder is **the same in both apps**:

- Garnish Hunt — `johans23u-coder/newbillgh` → `src/auditor/`
- Avenik — `johans23u-coder/avenik` → `src/auditor/`

Any change or update here must be copied to the other app in the same change, so the two folders stay identical.

| File | What it is |
|---|---|
| `index.js` | The auditor: checks, alerts, admin review, audit log, daily report, pages (`/inventory/auditor`) |
| `client.js` | Browser part: "Please check before saving" warning (served at `/auditor/client.js`) |
| `style.css` | Auditor styles (served at `/auditor/style.css`) |

What each app supplies (glue, kept outside this folder):

- `install(ctx)` in the app's module list, after `checker` if present
- hooks after saving: `ctx.auditor.purchaseSaved`, `productSaved`, `stockAdjusted`, `agentNoteSaved`
- `ctx.feature('auditor')` — optional. Avenik: the super admin turns it on per business (default off). Garnish Hunt: no `ctx.feature`, so it's always on.
- `ctx.photoHash(url)` — optional, for "same photo as another product"
- `ctx.auditorGifts({ from, to, staff, q })` — optional. Rows `{ href, invoice, seqText, gifts, date, by }` for the 🎁 Gifts tab (free products at price 0). Garnish Hunt supplies it; without it the tab is hidden.
- `ctx.auditorLink(user)` — where a "Review alert" link after saving should go: admins → `/inventory/auditor`, everyone else → `/my-checks`

Staff alerts: each alert goes to the person who made the entry (or, for mistakes found later, who last changed that product). They see only their own in the 🔔 bell and on **✋ My entries to check** (`/my-checks`) and press *I have checked*. The admin sees on every alert whether that person checked it, can filter by it, and the Staff tab shows checked / not checked / waiting for admin review.
- the 🛡 Auditor tab in `inventoryTabs`, and the two asset tags in the layout
