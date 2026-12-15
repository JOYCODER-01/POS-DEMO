const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_FILE = process.env.DB_FILE || path.join(DATA_DIR, 'pos.db');

const db = new Database(DB_FILE);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','manager','cashier')),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  color TEXT NOT NULL DEFAULT '#6b7280'
);

CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sku TEXT NOT NULL UNIQUE,
  barcode TEXT UNIQUE,
  name TEXT NOT NULL,
  category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  price REAL NOT NULL CHECK (price >= 0),
  cost REAL NOT NULL DEFAULT 0 CHECK (cost >= 0),
  stock INTEGER NOT NULL DEFAULT 0,
  low_stock_threshold INTEGER NOT NULL DEFAULT 5,
  taxable INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  receipt_no TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  customer_id INTEGER REFERENCES customers(id),
  subtotal REAL NOT NULL,
  discount REAL NOT NULL DEFAULT 0,
  tax REAL NOT NULL,
  total REAL NOT NULL,
  payment_method TEXT NOT NULL CHECK (payment_method IN ('cash','card','ewallet','other')),
  amount_tendered REAL NOT NULL DEFAULT 0,
  change_due REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','refunded')),
  note TEXT,
  refunded_at TEXT,
  refunded_by INTEGER REFERENCES users(id),
  refund_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS sale_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  product_id INTEGER REFERENCES products(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  sku TEXT NOT NULL,
  unit_price REAL NOT NULL,
  unit_cost REAL NOT NULL DEFAULT 0,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  taxable INTEGER NOT NULL DEFAULT 1,
  line_total REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS stock_movements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  change INTEGER NOT NULL,
  reason TEXT NOT NULL,
  ref TEXT,
  user_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sales_created ON sales(created_at);
CREATE INDEX IF NOT EXISTS idx_sale_items_sale ON sale_items(sale_id);
CREATE INDEX IF NOT EXISTS idx_products_name ON products(name);
CREATE INDEX IF NOT EXISTS idx_movements_product ON stock_movements(product_id);

CREATE TABLE IF NOT EXISTS held_sales (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  label TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS shifts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  opened_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  opening_cash REAL NOT NULL DEFAULT 0,
  closed_at TEXT,
  start_sale_id INTEGER NOT NULL DEFAULT 0,
  end_sale_id INTEGER,
  counted_cash REAL,
  expected_cash REAL,
  difference REAL,
  note TEXT
);
`);

// ---------- migration: stock movement categories (theft / damage / loss / ...) ----------
// Safe to run on an existing database: adds columns only if missing and back-fills old rows once.
function addColumn(table, col, def) {
  const cols = db.pragma(`table_info(${table})`).map((c) => c.name);
  if (cols.includes(col)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  return true;
}
const addedType = addColumn('stock_movements', 'type', "TEXT NOT NULL DEFAULT 'other'");
addColumn('stock_movements', 'note', 'TEXT');
addColumn('stock_movements', 'unit_cost', 'REAL'); // product cost at the time, so losses keep their value
addColumn('customers', 'tin', 'TEXT');             // customer TIN and address, printed on invoices when filled in
addColumn('customers', 'address', 'TEXT');
addColumn('users', 'perms', 'TEXT');               // extra abilities (JSON array) for a custom role that works like a cashier
addColumn('users', 'role_title', 'TEXT');          // custom role name typed by the admin (e.g. Supervisor); permissions still follow `role`
addColumn('users', 'menu', 'TEXT');                // per-user menu override (JSON array of tab ids); NULL = use the role's default
if (addedType) {
  db.exec(`UPDATE stock_movements SET type = CASE reason
    WHEN 'Sale' THEN 'sale' WHEN 'Refund' THEN 'refund' WHEN 'Initial stock' THEN 'initial'
    WHEN 'Restock / delivery' THEN 'received' WHEN 'Stock count correction' THEN 'count_correction'
    WHEN 'Damaged / expired' THEN 'damage' WHEN 'Theft / loss' THEN 'loss' ELSE 'other' END`);
}
db.exec(`CREATE INDEX IF NOT EXISTS idx_movements_created ON stock_movements(created_at);
         CREATE INDEX IF NOT EXISTS idx_movements_type ON stock_movements(type);`);

// valid EAN-13 (so the sample barcodes can be printed/scanned): keep first 12 digits, compute check digit
function ean13(code) {
  const d = String(code).slice(0, 12).split('').map(Number);
  const sum = d.reduce((a, n, i) => a + n * (i % 2 ? 3 : 1), 0);
  return d.join('') + ((10 - (sum % 10)) % 10);
}

const DEFAULT_SETTINGS = {
  store_name: 'My Store',
  store_logo: '', // image as a data: URL, uploaded by the admin in Settings
  store_address: '123 Main Street',
  store_phone: '',
  currency_symbol: '$',
  tax_rate: '8',
  tax_inclusive: '0',
  receipt_footer: 'Thank you for shopping with us!',
  receipt_counter: '0',
  // invoice / receipt details (all editable by the admin in Settings)
  store_legal_name: '',
  store_tin: '',
  tax_status: '', // '' = just show "Tax", 'vat' = VAT registered (shows VAT breakdown), 'nonvat' = NON-VAT registered
  receipt_title: 'SALES INVOICE',
  permit_no: '',
  machine_id: '',
  receipt_prefix: 'INV-',
  receipt_digits: '6',
  receipt_header_extra: '',
  receipt_footer_extra: '',
  // admin-controlled features (1 = on, 0 = off)
  feature_scanner: '1',
  feature_customers: '1',
  feature_discounts: '1',
  feature_hold: '1',
  feature_shifts: '0',
  pay_cash: '1',
  pay_card: '1',
  pay_ewallet: '1',
  pay_other: '1',
  // what cashiers may do
  cashier_discount: '1',
  cashier_max_discount: '100',
  cashier_history: '1',
  // which menu tabs each role sees (comma-separated tab ids; admin always sees everything)
  menu_cashier: 'register,sales,customers,shift,settings',
  menu_manager: 'dashboard,register,inventory,sales,customers,shift,reports,settings',
};

function seed() {
  const insSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insSetting.run(k, v);

  const userCount = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  if (userCount === 0) {
    const ins = db.prepare('INSERT INTO users (username, full_name, password_hash, role) VALUES (?,?,?,?)');
    ins.run('admin', 'Administrator', bcrypt.hashSync('admin123', 10), 'admin');
    ins.run('manager', 'Store Manager', bcrypt.hashSync('manager123', 10), 'manager');
    ins.run('cashier', 'Front Cashier', bcrypt.hashSync('cashier123', 10), 'cashier');
  }

  const catCount = db.prepare('SELECT COUNT(*) c FROM categories').get().c;
  if (catCount === 0) {
    const insCat = db.prepare('INSERT INTO categories (name, color) VALUES (?, ?)');
    const cats = [
      ['Beverages', '#2563eb'],
      ['Snacks', '#d97706'],
      ['Bakery', '#b45309'],
      ['Grocery', '#16a34a'],
      ['Household', '#7c3aed'],
      ['Personal Care', '#db2777'],
    ];
    const ids = {};
    for (const [n, c] of cats) ids[n] = insCat.run(n, c).lastInsertRowid;

    const insProd = db.prepare(
      `INSERT INTO products (sku, barcode, name, category_id, price, cost, stock, low_stock_threshold, taxable)
       VALUES (?,?,?,?,?,?,?,?,?)`
    );
    const prods = [
      ['BEV-001', '4800000000011', 'Bottled Water 500ml', 'Beverages', 1.0, 0.4, 120, 20, 1],
      ['BEV-002', '4800000000028', 'Cola 330ml Can', 'Beverages', 1.5, 0.7, 96, 24, 1],
      ['BEV-003', '4800000000035', 'Orange Juice 1L', 'Beverages', 3.25, 1.8, 40, 10, 1],
      ['BEV-004', '4800000000042', 'Iced Coffee', 'Beverages', 2.75, 1.1, 48, 10, 1],
      ['SNK-001', '4800000000059', 'Potato Chips 150g', 'Snacks', 2.5, 1.2, 60, 12, 1],
      ['SNK-002', '4800000000066', 'Chocolate Bar', 'Snacks', 1.75, 0.8, 80, 15, 1],
      ['SNK-003', '4800000000073', 'Salted Peanuts 200g', 'Snacks', 2.2, 1.0, 35, 10, 1],
      ['BAK-001', '4800000000080', 'Butter Croissant', 'Bakery', 2.0, 0.9, 25, 8, 1],
      ['BAK-002', '4800000000097', 'Sourdough Loaf', 'Bakery', 4.5, 2.2, 14, 5, 0],
      ['BAK-003', '4800000000103', 'Blueberry Muffin', 'Bakery', 2.4, 1.0, 18, 6, 1],
      ['GRO-001', '4800000000110', 'Eggs (dozen)', 'Grocery', 3.8, 2.6, 30, 8, 0],
      ['GRO-002', '4800000000127', 'Whole Milk 1L', 'Grocery', 1.9, 1.2, 45, 12, 0],
      ['GRO-003', '4800000000134', 'Basmati Rice 1kg', 'Grocery', 3.1, 1.9, 50, 10, 0],
      ['GRO-004', '4800000000141', 'Spaghetti 500g', 'Grocery', 1.6, 0.8, 65, 12, 0],
      ['HOU-001', '4800000000158', 'Dish Soap 500ml', 'Household', 2.9, 1.4, 28, 6, 1],
      ['HOU-002', '4800000000165', 'Paper Towels 2pk', 'Household', 4.2, 2.3, 22, 6, 1],
      ['HOU-003', '4800000000172', 'Laundry Detergent 1L', 'Household', 7.5, 4.1, 3, 5, 1],
      ['PER-001', '4800000000189', 'Shampoo 250ml', 'Personal Care', 5.6, 3.0, 20, 5, 1],
      ['PER-002', '4800000000196', 'Toothpaste 100g', 'Personal Care', 3.4, 1.6, 36, 8, 1],
      ['PER-003', '4800000000202', 'Hand Soap Bar', 'Personal Care', 1.2, 0.5, 70, 15, 1],
    ];
    for (const p of prods) {
      insProd.run(p[0], ean13(p[1]), p[2], ids[p[3]], p[4], p[5], p[6], p[7], p[8]);
    }
  }
}

seed();

function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const out = {};
  for (const r of rows) out[r.key] = r.value;
  return out;
}

module.exports = { db, getSettings, DB_FILE };
