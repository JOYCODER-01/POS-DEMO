# POS System

A complete point-of-sale application: **Express + SQLite backend** and a **no-build browser frontend** (vanilla JS). Works offline on a local network — no external services or CDNs.

## Quick start

```bash
npm install
npm start
```

Open http://localhost:3000 (or `http://<this-computer-ip>:3000` from a tablet on the same network).

| Role    | Username | Password    |
|---------|----------|-------------|
| Admin   | admin    | admin123    |
| Manager | manager  | manager123  |
| Cashier | cashier  | cashier123  |

**Change these in Settings → My account (or Users) before real use.**

Run the test suite with `npm test`.

## Scanning barcodes with a phone camera

1. Start the server on the computer (`npm start`). It prints an **https** address, e.g. `https://192.168.1.20:3443`.
2. On the phone (same Wi-Fi), open that address. The browser warns the certificate is self-signed — tap **Advanced → Proceed**. (Phones only allow camera access on HTTPS; this is a browser rule, not a POS limit.)
3. Sign in, open **Register**, tap **📷 Scan**, allow camera access, and point at a barcode. Each scan adds the item to the cart and beeps; tap **Done** when finished.
4. In **Inventory → product form**, the 📷 button next to *Barcode* fills in the barcode from a scan.

Supports EAN-13/8, UPC-A/E, Code 128, Code 39, ITF and QR codes. Uses the phone's built-in detector when available, otherwise a bundled decoder (works on iPhone too, fully offline). The sample products have valid EAN-13 barcodes you can print or show on screen to try it. Set `HTTPS=0` to disable the HTTPS server; `HTTPS_PORT` changes its port (default 3443). If the computer's IP changes, the certificate regenerates automatically on next start.

### Phone can't scan / "camera needs a secure connection"

- Open the POS on the phone with the **https** address printed in the server window (`https://<computer-ip>:3443`). Opening the plain `http://` address now redirects there automatically, and the scanner shows an **Open secure version** button if it ever lands on http.
- Accept the certificate warning once (**Advanced → Proceed**).
- Phone can't reach the PC at all? Right-click `allow-phone-access.bat` → **Run as administrator** (opens ports 3000 and 3443 in Windows Firewall). Use `start-pos.bat` to start the server.

## Admin controls (Settings → Features & permissions)

Admins can switch these on/off at any time; menus and buttons update immediately and the server enforces them:

- **Camera scanner** buttons, **Customers**, **Discounts**, **Hold / recall sales**, **Shifts & cash drawer**
- **Payment methods** accepted (cash / card / e-wallet / other — at least one must stay on)
- **Cashier permissions**: may give discounts, the highest discount % they may give, may see their own sales history
- **Menu tabs per role**: choose which tabs Cashiers and Managers see (default cashier: Register, Sales, Customers, Shift, Settings). Admins always see every tab.
- **Menu tabs per user**: Users → Edit → *Choose tabs just for this user* overrides the role default for one person.
- **Custom role names**: in Users → New user, choose **Other…** in Role, type any name (e.g. Supervisor) and pick which built-in role it works like.
- **Custom abilities**: set *Works like* to **Other (choose abilities)** to give a cashier-level person only the extras you tick: refund sales, add/edit products & stock, view reports, edit customers, see all shifts. Tabs that go with an ability (Inventory, Reports) appear automatically.
- **Store logo**: Settings → Store & receipt → *Choose image*. It appears in the top bar, on the sign-in screen, on receipts and as the browser tab icon. *Remove* puts the default icon back.
- **Backup**: one-click download of the whole database

Each phone/computer can also choose its own **interface size** (Small → Extra large) and **Light / Dark** theme under Settings → This device (or the 🌙 button in the top bar).

## Features

- **Dashboard** (manager+) – today's sales, 7-day trend, low-stock list with quick restock, recent sales, top products.
- **Hold / recall** – park a sale and serve the next customer; any till can recall it.
- **Shifts** – cashiers open a shift with opening cash and close it by counting the drawer; shows expected vs counted cash and a printable shift report.
- **Stock available** – product tiles show what's left *after* what's already in the cart; cart lines show "N more available"; "In stock only" filter.
- **Phone-friendly** – bottom tab bar, slide-up cart, bottom-sheet dialogs.
- **Register** – camera barcode scanning, product grid, category filters, barcode/SKU scan (type or scan then Enter), live cart, quantity controls, discounts (% or amount), optional customer, cash/card/e-wallet/other payment, quick cash buttons, change calculation, printable receipt. Shortcuts: `F2` search, `F9` charge. The cart survives a page reload.
- **Inventory** (manager+) – add/edit/archive products, categories with colours, stock adjustments with reasons, low-stock alerts, full stock movement log, CSV export.
- **Sales** – searchable history by date/status/receipt, reprint receipts, refunds (manager+) that restock items automatically. Cashiers only see their own sales.
- **Customers** – quick add at checkout, purchase count and lifetime spend.
- **Reports** (manager+) – revenue, gross profit, tax, discounts, refunds, daily trend, busy hours, top products, category/payment/cashier breakdown, inventory value, CSV export.
- **Users & roles** (admin) – cashier / manager / admin, disable accounts, reset passwords. The last active admin can't be removed.
- **Settings** (admin) – store name/address, currency symbol, tax rate, tax-inclusive pricing, receipt footer.
- **Stock adjustments** – every change is filed under a type: Received, **Theft**, **Damaged / expired**, **Lost / missing**, Stock count correction or Other. Theft, damage and loss need a note and are valued at the product's cost.
- **Inventory report** (Inventory → *Inventory report*) – per product and date range: opening stock, received, returned, sold, theft, damaged, lost, other adjustments and closing stock, with the value lost and a list of every missing-stock record. Exports to CSV. The *Stock log* can be filtered by type and date.
- **Receipt / invoice details** (admin, Settings) – registered business name, TIN, VAT / NON-VAT status (VAT shows VATable, VAT-exempt and VAT lines), permit no., machine ID, document title, invoice prefix / length / next number, plus two free-text boxes for extra details at the top and bottom of every receipt. Customers can have a TIN and address that print as "Sold to". *Preview receipt* shows the result before saving.

## Architecture

```
src/db.js       SQLite schema + seed data (better-sqlite3, WAL mode)
src/server.js   REST API, JWT auth, role checks, checkout transaction logic
src/test.js     End-to-end API tests (20 cases)
public/         index.html, styles.css, app.js (the frontend)
data/           created on first run: pos.db and a generated JWT secret
```

Security/integrity notes:
- Prices, tax and totals are **always recomputed on the server** from the database; the client can't tamper with them.
- Checkout, refunds and stock changes run inside SQLite transactions, so stock can't go negative even with simultaneous sales.
- Passwords are bcrypt-hashed; sessions are 12-hour JWTs; login attempts are throttled.
- Products with sales history are archived rather than deleted so receipts stay intact.

## Configuration

Environment variables: `PORT` (default 3000), `DATA_DIR` (default `./data`), `JWT_SECRET` (default: auto-generated and stored in `data/`).

**Backups:** copy `data/pos.db` (stop the server first, or also copy the `-wal` file).

## API overview

All routes are under `/api` and need `Authorization: Bearer <token>` except login.

`POST /auth/login` · `GET /auth/me` · `POST /auth/change-password` · `GET|PUT /settings` ·
`/categories` · `/products` (+ `/barcode/:code`, `/:id/adjust-stock`) · `/stock-movements` · `/customers` ·
`POST /sales` · `GET /sales` · `GET /sales/:id` · `POST /sales/:id/refund` ·
`GET /reports/summary` · `GET /reports/export/sales.csv` · `GET /reports/export/inventory.csv` · `/users`

## Notes / limits

This is a single-store system with whole-sale refunds (no partial returns), no hardware drivers (a USB barcode scanner works as a keyboard; receipts print via the browser's print dialog), and HTTP only — put it behind HTTPS (e.g. a reverse proxy) if it's exposed beyond your local network.
