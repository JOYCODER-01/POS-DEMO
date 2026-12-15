const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { db, getSettings, DB_FILE } = require('./db');

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.dirname(DB_FILE);

// ---------- JWT secret (persisted so sessions survive restarts) ----------
function loadSecret() {
  if (process.env.JWT_SECRET) return process.env.JWT_SECRET;
  const f = path.join(DATA_DIR, '.jwt_secret');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  const s = crypto.randomBytes(48).toString('hex');
  fs.writeFileSync(f, s, { mode: 0o600 });
  return s;
}
const JWT_SECRET = loadSecret();

const app = express();
app.use(express.json({ limit: '2mb' }));

// Phones only allow the camera on https. When another device opens the plain-http address,
// send it to the https one automatically (localhost is exempt: browsers treat it as secure).
const HTTPS_PORT = process.env.HTTPS_PORT || 3443;
let httpsReady = false;
app.use((req, res, next) => {
  if (!httpsReady || req.socket.encrypted || req.method !== 'GET' || req.path.startsWith('/api')) return next();
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '[::1]') return next();
  res.redirect(302, `https://${host}:${HTTPS_PORT}${req.originalUrl}`);
});

// name + logo for the sign-in screen (shown before anyone is logged in)
app.get('/api/branding', (req, res) => { const s = getSettings(); res.json({ store_name: s.store_name, store_logo: s.store_logo || '' }); });
app.get('/api/info', (req, res) => res.json({ https_port: httpsReady ? Number(HTTPS_PORT) : null }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// ---------- helpers ----------
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const ROLE_RANK = { cashier: 1, manager: 2, admin: 3 };

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => new HttpError(400, msg);

const wrap = (fn) => (req, res, next) => {
  try {
    const out = fn(req, res, next);
    if (out && typeof out.then === 'function') out.catch(next);
  } catch (e) {
    next(e);
  }
};

// ---------- menu (task bar) control ----------
// Each tab has a minimum role. The admin picks which tabs every role sees (Settings) and may override per user (Users).
const TABS = [
  { id: 'dashboard', role: 'manager' }, { id: 'register', role: 'cashier' }, { id: 'inventory', role: 'manager' },
  { id: 'sales', role: 'cashier' }, { id: 'customers', role: 'cashier' }, { id: 'shift', role: 'cashier' },
  { id: 'reports', role: 'manager' }, { id: 'users', role: 'admin' }, { id: 'settings', role: 'cashier' },
];
const TAB_IDS = TABS.map((t) => t.id);
// Extra abilities the admin can give a custom role that works like a cashier. Managers/admins already have them.
const PERMS = { refund: 'Refund sales', products: 'Add / edit products, categories & stock', reports: 'View reports & dashboard', customers_edit: 'Edit / delete customers', shift_history: 'See every cashier’s shifts' };
const TAB_PERM = { dashboard: 'reports', reports: 'reports', inventory: 'products' };
const parsePerms = (v) => {
  let a = v;
  if (typeof v === 'string') { try { a = JSON.parse(v); } catch { a = []; } }
  return Array.isArray(a) ? [...new Set(a.filter((x) => PERMS[x]))] : [];
};
const hasPerm = (user, perm) => user.role === 'admin' || ROLE_RANK[user.role] >= ROLE_RANK.manager || (!!perm && parsePerms(user.perms).includes(perm));
const parseMenu = (v) => {
  if (v === null || v === undefined || v === '') return null;
  let a = v;
  if (typeof v === 'string') { try { a = JSON.parse(v); } catch { a = v.split(','); } }
  return Array.isArray(a) ? [...new Set(a.map((x) => String(x).trim()).filter((x) => TAB_IDS.includes(x)))] : null;
};
function effectiveMenu(user) {
  if (user.role === 'admin') return TAB_IDS; // admins can never lock themselves out
  const own = parseMenu(user.menu);
  const fromRole = parseMenu(getSettings()['menu_' + user.role]);
  // tabs that come with an ability given to a custom role (e.g. "View reports" brings the Reports tab) are added to the role default
  const implied = TABS.filter((t) => TAB_PERM[t.id] && hasPerm(user, TAB_PERM[t.id])).map((t) => t.id);
  const chosen = own || (fromRole ? [...new Set([...fromRole, ...(user.role === 'cashier' ? implied : [])])] : TAB_IDS);
  return TABS.filter((t) => (ROLE_RANK[user.role] >= ROLE_RANK[t.role] || (t.role === 'manager' && hasPerm(user, TAB_PERM[t.id]))) && chosen.includes(t.id)).map((t) => t.id);
}
const withMenu = (u) => ({ id: u.id, username: u.username, full_name: u.full_name, role: u.role, role_title: u.role_title || null, perms: u.role === 'cashier' ? parsePerms(u.perms) : [], menu: effectiveMenu(u) });
// block an API area when none of the given tabs is in the user's menu (admins always pass)
const needTab = (...tabs) => (req, res, next) =>
  req.user.role === 'admin' || tabs.some((t) => effectiveMenu(req.user).includes(t)) ? next() : res.status(403).json({ error: 'That section is turned off for your account' });

function auth(minRole = 'cashier', perm = null) {
  return (req, res, next) => {
    const h = req.headers.authorization || '';
    const token = h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!token) return res.status(401).json({ error: 'Not authenticated' });
    try {
      const payload = jwt.verify(token, JWT_SECRET);
      const user = db
        .prepare('SELECT id, username, full_name, role, role_title, perms, active, menu FROM users WHERE id = ?')
        .get(payload.id);
      if (!user || !user.active) return res.status(401).json({ error: 'Account disabled or not found' });
      if (ROLE_RANK[user.role] < ROLE_RANK[minRole] && !(perm && hasPerm(user, perm))) return res.status(403).json({ error: 'Insufficient permissions' });
      req.user = user;
      next();
    } catch {
      res.status(401).json({ error: 'Session expired, please sign in again' });
    }
  };
}

const str = (v, max = 200) => (v === undefined || v === null ? '' : String(v).trim().slice(0, max));
const num = (v, def = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
};
const int = (v, def = 0) => Math.trunc(num(v, def));

// ---------- auth ----------
const loginAttempts = new Map(); // simple in-memory throttle
app.post(
  '/api/auth/login',
  wrap((req, res) => {
    const username = str(req.body.username).toLowerCase();
    const password = String(req.body.password || '');
    const key = `${req.ip}:${username}`;
    const rec = loginAttempts.get(key) || { n: 0, t: Date.now() };
    if (Date.now() - rec.t > 10 * 60 * 1000) { rec.n = 0; rec.t = Date.now(); }
    if (rec.n >= 8) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');

    const user = db.prepare('SELECT * FROM users WHERE lower(username) = ?').get(username);
    if (!user || !user.active || !bcrypt.compareSync(password, user.password_hash)) {
      rec.n++;
      loginAttempts.set(key, rec);
      throw new HttpError(401, 'Invalid username or password');
    }
    loginAttempts.delete(key);
    const token = jwt.sign({ id: user.id }, JWT_SECRET, { expiresIn: '12h' });
    res.json({
      token,
      user: withMenu(user),
    });
  })
);

app.get('/api/auth/me', auth(), (req, res) => res.json({ user: withMenu(req.user) }));

app.post(
  '/api/auth/change-password',
  auth(),
  wrap((req, res) => {
    const { current_password, new_password } = req.body;
    if (!new_password || String(new_password).length < 6) throw bad('New password must be at least 6 characters');
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!bcrypt.compareSync(String(current_password || ''), row.password_hash)) throw bad('Current password is incorrect');
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(String(new_password), 10), req.user.id);
    res.json({ ok: true });
  })
);

// ---------- settings ----------
// settings as the browser sees them: the internal counter is replaced by "the next invoice number"
function publicSettings() {
  const s = getSettings();
  s.next_invoice_no = String(int(s.receipt_counter, 0) + 1);
  delete s.receipt_counter;
  return s;
}

app.get('/api/settings', auth(), (req, res) => res.json(publicSettings()));

app.put(
  '/api/settings',
  auth('admin'),
  wrap((req, res) => {
    const BOOL_KEYS = ['tax_inclusive', 'feature_scanner', 'feature_customers', 'feature_discounts', 'feature_hold', 'feature_shifts',
      'pay_cash', 'pay_card', 'pay_ewallet', 'pay_other', 'cashier_discount', 'cashier_history'];
    const TEXT_MAX = { receipt_header_extra: 600, receipt_footer_extra: 600, store_legal_name: 120, store_tin: 40, permit_no: 80, machine_id: 80, receipt_title: 40, receipt_prefix: 12, store_address: 200 };
    const allowed = ['store_name', 'store_address', 'store_phone', 'currency_symbol', 'tax_rate', 'receipt_footer', 'cashier_max_discount',
      'store_legal_name', 'store_tin', 'tax_status', 'receipt_title', 'permit_no', 'machine_id', 'receipt_prefix', 'receipt_digits',
      'receipt_header_extra', 'receipt_footer_extra', ...BOOL_KEYS];
    const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    const tx = db.transaction(() => {
      if (req.body.store_logo !== undefined) {
        const v = String(req.body.store_logo || '');
        // only real raster images (no SVG, which can carry scripts) and a sensible size
        if (v && !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(v)) throw bad('Logo must be a PNG, JPG, WebP or GIF image');
        if (v.length > 700000) throw bad('Logo is too large (keep it under about 500 KB)');
        up.run('store_logo', v);
      }
      for (const k of allowed) {
        if (req.body[k] === undefined) continue;
        let v = str(req.body[k], TEXT_MAX[k] || 300);
        if (k === 'tax_rate') {
          const r = num(v, NaN);
          if (!(r >= 0 && r <= 100)) throw bad('Tax rate must be between 0 and 100');
          v = String(r);
        }
        if (BOOL_KEYS.includes(k)) v = v === '1' || v === 'true' ? '1' : '0';
        if (k === 'cashier_max_discount') {
          const r = num(v, NaN);
          if (!(r >= 0 && r <= 100)) throw bad('Max cashier discount must be between 0 and 100');
          v = String(r);
        }
        if (k === 'store_name' && !v) throw bad('Store name is required');
        if (k === 'tax_status' && !['', 'vat', 'nonvat'].includes(v)) throw bad('Invalid tax registration type');
        if (k === 'receipt_prefix' && !/^[A-Za-z0-9-]*$/.test(v)) throw bad('Invoice prefix can only use letters, numbers and dashes');
        if (k === 'receipt_digits') {
          const r = int(v, NaN);
          if (!(r >= 1 && r <= 10)) throw bad('Invoice number length must be between 1 and 10 digits');
          v = String(r);
        }
        up.run(k, v);
      }
      // which tabs each role sees (admin always sees all)
      for (const role of ['cashier', 'manager']) {
        const k = 'menu_' + role;
        if (req.body[k] === undefined) continue;
        const list = parseMenu(req.body[k]);
        if (!list || !list.length) throw bad(`Pick at least one tab for the ${role} role`);
        up.run(k, TAB_IDS.filter((t) => list.includes(t)).join(','));
      }
      // admin can choose the next invoice number: it may only go up, unless nothing has been sold yet
      if (req.body.next_invoice_no !== undefined && str(req.body.next_invoice_no) !== '') {
        const n = int(req.body.next_invoice_no, NaN);
        const counter = int(getSettings().receipt_counter, 0);
        if (!(n >= 1 && n <= 999999999)) throw bad('Next invoice number must be a whole number of 1 or more');
        if (n !== counter + 1) {
          if (n <= counter && db.prepare('SELECT 1 FROM sales LIMIT 1').get()) throw bad(`Invoice numbers cannot go backwards (next number is ${counter + 1}). Pick a higher number.`);
          up.run('receipt_counter', String(n - 1));
        }
      }
      const now = getSettings();
      if (!['pay_cash', 'pay_card', 'pay_ewallet', 'pay_other'].some((k) => now[k] !== '0')) throw bad('Keep at least one payment method turned on');
    });
    tx();
    res.json(publicSettings());
  })
);

// ---------- categories ----------
app.get('/api/categories', auth(), (req, res) => {
  res.json(
    db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM products p WHERE p.category_id = c.id AND p.active = 1) AS product_count
         FROM categories c ORDER BY c.name`
      )
      .all()
  );
});

app.post(
  '/api/categories',
  auth('manager', 'products'),
  wrap((req, res) => {
    const name = str(req.body.name, 60);
    const color = /^#[0-9a-fA-F]{6}$/.test(req.body.color || '') ? req.body.color : '#6b7280';
    if (!name) throw bad('Category name is required');
    try {
      const r = db.prepare('INSERT INTO categories (name, color) VALUES (?, ?)').run(name, color);
      res.status(201).json(db.prepare('SELECT * FROM categories WHERE id = ?').get(r.lastInsertRowid));
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) throw bad('A category with that name already exists');
      throw e;
    }
  })
);

app.put(
  '/api/categories/:id',
  auth('manager', 'products'),
  wrap((req, res) => {
    const cur = db.prepare('SELECT * FROM categories WHERE id = ?').get(req.params.id);
    if (!cur) throw new HttpError(404, 'Category not found');
    const name = str(req.body.name ?? cur.name, 60);
    const color = /^#[0-9a-fA-F]{6}$/.test(req.body.color || '') ? req.body.color : cur.color;
    if (!name) throw bad('Category name is required');
    try {
      db.prepare('UPDATE categories SET name = ?, color = ? WHERE id = ?').run(name, color, cur.id);
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) throw bad('A category with that name already exists');
      throw e;
    }
    res.json(db.prepare('SELECT * FROM categories WHERE id = ?').get(cur.id));
  })
);

app.delete(
  '/api/categories/:id',
  auth('manager', 'products'),
  wrap((req, res) => {
    const r = db.prepare('DELETE FROM categories WHERE id = ?').run(req.params.id);
    if (!r.changes) throw new HttpError(404, 'Category not found');
    res.json({ ok: true });
  })
);

// ---------- products ----------
const PRODUCT_SELECT = `
  SELECT p.*, c.name AS category_name, c.color AS category_color
  FROM products p LEFT JOIN categories c ON c.id = p.category_id`;

app.get('/api/products', auth(), (req, res) => {
  const where = [];
  const params = [];
  if (req.query.active !== 'all') where.push('p.active = 1');
  if (req.query.category) { where.push('p.category_id = ?'); params.push(int(req.query.category)); }
  if (req.query.low === '1') where.push('p.stock <= p.low_stock_threshold');
  if (req.query.q) {
    where.push('(p.name LIKE ? OR p.sku LIKE ? OR p.barcode LIKE ?)');
    const like = `%${str(req.query.q, 80)}%`;
    params.push(like, like, like);
  }
  const sql = `${PRODUCT_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY p.name`;
  res.json(db.prepare(sql).all(...params));
});

app.get(
  '/api/products/barcode/:code',
  auth(),
  wrap((req, res) => {
    const code = str(req.params.code, 80);
    const p = db.prepare(`${PRODUCT_SELECT} WHERE p.active = 1 AND (p.barcode = ? OR p.sku = ?)`).get(code, code);
    if (!p) throw new HttpError(404, 'No product with that barcode / SKU');
    res.json(p);
  })
);

function validateProduct(body, existing) {
  const out = {
    sku: str(body.sku ?? existing?.sku, 40),
    barcode: str(body.barcode ?? existing?.barcode ?? '', 40) || null,
    name: str(body.name ?? existing?.name, 120),
    category_id: body.category_id === '' || body.category_id === null ? null : int(body.category_id ?? existing?.category_id ?? null) || null,
    price: round2(num(body.price ?? existing?.price, NaN)),
    cost: round2(num(body.cost ?? existing?.cost ?? 0)),
    low_stock_threshold: int(body.low_stock_threshold ?? existing?.low_stock_threshold ?? 5),
    taxable: (body.taxable ?? existing?.taxable ?? 1) ? 1 : 0,
    active: (body.active ?? existing?.active ?? 1) ? 1 : 0,
  };
  if (!out.sku) throw bad('SKU is required');
  if (!out.name) throw bad('Product name is required');
  if (!(out.price >= 0)) throw bad('Price must be a number ≥ 0');
  if (!(out.cost >= 0)) throw bad('Cost must be a number ≥ 0');
  if (out.low_stock_threshold < 0) throw bad('Low-stock threshold must be ≥ 0');
  if (out.category_id && !db.prepare('SELECT 1 FROM categories WHERE id = ?').get(out.category_id)) throw bad('Category does not exist');
  return out;
}

function uniqueErr(e) {
  if (String(e.message).includes('UNIQUE')) {
    if (String(e.message).includes('barcode')) return bad('That barcode is already used by another product');
    if (String(e.message).includes('sku')) return bad('That SKU is already used by another product');
    return bad('Duplicate value');
  }
  return e;
}

app.post(
  '/api/products',
  auth('manager', 'products'),
  wrap((req, res) => {
    const p = validateProduct(req.body);
    const stock = int(req.body.stock, 0);
    if (stock < 0) throw bad('Stock cannot be negative');
    try {
      const tx = db.transaction(() => {
        const r = db
          .prepare(
            `INSERT INTO products (sku, barcode, name, category_id, price, cost, stock, low_stock_threshold, taxable, active)
             VALUES (@sku, @barcode, @name, @category_id, @price, @cost, @stock, @low_stock_threshold, @taxable, @active)`
          )
          .run({ ...p, stock });
        if (stock > 0)
          db.prepare('INSERT INTO stock_movements (product_id, change, reason, type, unit_cost, user_id) VALUES (?,?,?,?,?,?)').run(r.lastInsertRowid, stock, 'Initial stock', 'initial', p.cost, req.user.id);
        return r.lastInsertRowid;
      });
      const id = tx();
      res.status(201).json(db.prepare(`${PRODUCT_SELECT} WHERE p.id = ?`).get(id));
    } catch (e) {
      throw uniqueErr(e);
    }
  })
);

app.put(
  '/api/products/:id',
  auth('manager', 'products'),
  wrap((req, res) => {
    const cur = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
    if (!cur) throw new HttpError(404, 'Product not found');
    const p = validateProduct(req.body, cur);
    try {
      db.prepare(
        `UPDATE products SET sku=@sku, barcode=@barcode, name=@name, category_id=@category_id, price=@price,
         cost=@cost, low_stock_threshold=@low_stock_threshold, taxable=@taxable, active=@active WHERE id=@id`
      ).run({ ...p, id: cur.id });
    } catch (e) {
      throw uniqueErr(e);
    }
    res.json(db.prepare(`${PRODUCT_SELECT} WHERE p.id = ?`).get(cur.id));
  })
);

app.delete(
  '/api/products/:id',
  auth('manager', 'products'),
  wrap((req, res) => {
    const cur = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
    if (!cur) throw new HttpError(404, 'Product not found');
    const used = db.prepare('SELECT 1 FROM sale_items WHERE product_id = ? LIMIT 1').get(cur.id);
    if (used) {
      // keep history intact: archive instead of delete
      db.prepare('UPDATE products SET active = 0 WHERE id = ?').run(cur.id);
      return res.json({ ok: true, archived: true });
    }
    db.prepare('DELETE FROM products WHERE id = ?').run(cur.id);
    res.json({ ok: true, archived: false });
  })
);

// Categories of stock movement. sign: +1 adds stock, -1 removes stock, 0 = either (signed number).
const ADJUSTMENT_TYPES = {
  received: { label: 'Received / restock', sign: 1 },
  theft: { label: 'Theft', sign: -1 },
  damage: { label: 'Damaged / expired', sign: -1 },
  loss: { label: 'Lost / missing', sign: -1 },
  count_correction: { label: 'Stock count correction', sign: 0 },
  other: { label: 'Other', sign: 0 },
};
const SHRINK_TYPES = ['theft', 'damage', 'loss'];

app.post(
  '/api/products/:id/adjust-stock',
  auth('manager', 'products'),
  wrap((req, res) => {
    const cur = db.prepare('SELECT * FROM products WHERE id = ?').get(req.params.id);
    if (!cur) throw new HttpError(404, 'Product not found');
    const type = str(req.body.type, 30) || 'other';
    const t = ADJUSTMENT_TYPES[type];
    if (!t) throw bad('Unknown adjustment type');
    // `quantity` is a plain positive number for types that only add or only remove stock; `change` is signed
    const change = t.sign !== 0 && req.body.quantity !== undefined ? t.sign * Math.abs(int(req.body.quantity, 0)) : int(req.body.change, 0);
    if (!change) throw bad('Adjustment must be a non-zero whole number');
    if ((t.sign > 0 && change < 0) || (t.sign < 0 && change > 0)) throw bad(`${t.label} must ${t.sign > 0 ? 'add to' : 'remove from'} stock`);
    if (cur.stock + change < 0) throw bad(`Cannot reduce below zero (current stock: ${cur.stock})`);
    const note = str(req.body.note, 300);
    if (SHRINK_TYPES.includes(type) && !note) throw bad('Please write a short note about what happened (required for theft, damage and loss)');
    const reason = str(req.body.reason, 100) || t.label;
    db.transaction(() => {
      db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(change, cur.id);
      db.prepare('INSERT INTO stock_movements (product_id, change, reason, type, note, unit_cost, user_id) VALUES (?,?,?,?,?,?,?)').run(
        cur.id, change, reason, type, note || null, cur.cost, req.user.id
      );
    })();
    res.json(db.prepare(`${PRODUCT_SELECT} WHERE p.id = ?`).get(cur.id));
  })
);

const dateOk = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');

app.get('/api/stock-movements', auth('manager', 'products'), (req, res) => {
  const where = [];
  const params = [];
  if (req.query.product_id) { where.push('m.product_id = ?'); params.push(int(req.query.product_id)); }
  if (req.query.type) {
    const types = req.query.type === 'shrinkage' ? SHRINK_TYPES : String(req.query.type).split(',').filter((x) => x);
    where.push(`m.type IN (${types.map(() => '?').join(',')})`);
    params.push(...types);
  }
  if (dateOk(req.query.from)) { where.push('date(m.created_at) >= date(?)'); params.push(req.query.from); }
  if (dateOk(req.query.to)) { where.push('date(m.created_at) <= date(?)'); params.push(req.query.to); }
  const limit = Math.min(Math.max(int(req.query.limit, 200), 1), 2000);
  res.json(
    db
      .prepare(
        `SELECT m.*, p.name AS product_name, p.sku, u.full_name AS user_name,
                ABS(m.change) * COALESCE(m.unit_cost, p.cost) AS value
         FROM stock_movements m
         JOIN products p ON p.id = m.product_id
         LEFT JOIN users u ON u.id = m.user_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY m.id DESC LIMIT ${limit}`
      )
      .all(...params)
  );
});

const featureGate = (key, label) => (req, res, next) =>
  getSettings()[key] === '0' ? res.status(403).json({ error: `${label} is turned off by the administrator` }) : next();
const featureGateOn = (key, label) => (req, res, next) =>
  getSettings()[key] !== '1' ? res.status(403).json({ error: `${label} is not enabled` }) : next();

// ---------- customers ----------
app.use('/api/customers', featureGate('feature_customers', 'Customers'));
app.get('/api/customers', auth(), (req, res) => {
  const q = `%${str(req.query.q, 80)}%`;
  res.json(
    db
      .prepare(
        `SELECT c.*, (SELECT COUNT(*) FROM sales s WHERE s.customer_id = c.id AND s.status='completed') AS visits,
                (SELECT COALESCE(SUM(total),0) FROM sales s WHERE s.customer_id = c.id AND s.status='completed') AS spent
         FROM customers c WHERE c.name LIKE ? OR c.phone LIKE ? OR c.email LIKE ? ORDER BY c.name LIMIT 300`
      )
      .all(q, q, q)
  );
});

app.post(
  '/api/customers',
  auth(),
  wrap((req, res) => {
    const name = str(req.body.name, 100);
    if (!name) throw bad('Customer name is required');
    const r = db
      .prepare('INSERT INTO customers (name, phone, email, notes, tin, address) VALUES (?,?,?,?,?,?)')
      .run(name, str(req.body.phone, 40), str(req.body.email, 120), str(req.body.notes, 300), str(req.body.tin, 40), str(req.body.address, 200));
    res.status(201).json(db.prepare('SELECT * FROM customers WHERE id = ?').get(r.lastInsertRowid));
  })
);

app.put(
  '/api/customers/:id',
  auth('manager', 'customers_edit'),
  wrap((req, res) => {
    const cur = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
    if (!cur) throw new HttpError(404, 'Customer not found');
    const name = str(req.body.name ?? cur.name, 100);
    if (!name) throw bad('Customer name is required');
    db.prepare('UPDATE customers SET name=?, phone=?, email=?, notes=?, tin=?, address=? WHERE id=?').run(
      name,
      str(req.body.phone ?? cur.phone, 40),
      str(req.body.email ?? cur.email, 120),
      str(req.body.notes ?? cur.notes, 300),
      str(req.body.tin ?? cur.tin, 40),
      str(req.body.address ?? cur.address, 200),
      cur.id
    );
    res.json(db.prepare('SELECT * FROM customers WHERE id = ?').get(cur.id));
  })
);

app.delete(
  '/api/customers/:id',
  auth('manager', 'customers_edit'),
  wrap((req, res) => {
    db.prepare('UPDATE sales SET customer_id = NULL WHERE customer_id = ?').run(req.params.id);
    const r = db.prepare('DELETE FROM customers WHERE id = ?').run(req.params.id);
    if (!r.changes) throw new HttpError(404, 'Customer not found');
    res.json({ ok: true });
  })
);

// ---------- sales / checkout ----------
function nextReceiptNo() {
  const st = getSettings();
  const prefix = st.receipt_prefix ?? 'INV-';
  const digits = Math.min(10, Math.max(1, int(st.receipt_digits, 6)));
  for (;;) {
    db.prepare("UPDATE settings SET value = CAST(value AS INTEGER) + 1 WHERE key = 'receipt_counter'").run();
    const n = int(db.prepare("SELECT value FROM settings WHERE key = 'receipt_counter'").get().value);
    const no = prefix + String(n).padStart(digits, '0');
    if (!db.prepare('SELECT 1 FROM sales WHERE receipt_no = ?').get(no)) return no; // never reuse a number (e.g. after the prefix changed back)
  }
}

function loadSale(id) {
  const sale = db
    .prepare(
      `SELECT s.*, u.full_name AS cashier_name, c.name AS customer_name, c.phone AS customer_phone,
              c.tin AS customer_tin, c.address AS customer_address, ru.full_name AS refunded_by_name
       FROM sales s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN customers c ON c.id = s.customer_id
       LEFT JOIN users ru ON ru.id = s.refunded_by
       WHERE s.id = ?`
    )
    .get(id);
  if (!sale) return null;
  sale.items = db.prepare('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id').all(id);
  return sale;
}

app.post(
  '/api/sales',
  auth(),
  wrap((req, res) => {
    const { items, discount, payment_method, amount_tendered, customer_id, note } = req.body;
    if (!Array.isArray(items) || items.length === 0) throw bad('Cart is empty');
    if (items.length > 200) throw bad('Too many line items');
    if (!['cash', 'card', 'ewallet', 'other'].includes(payment_method)) throw bad('Invalid payment method');

    const settings = getSettings();
    const taxRate = num(settings.tax_rate, 0) / 100;
    const inclusive = settings.tax_inclusive === '1';

    if (settings['pay_' + payment_method] === '0') throw bad('That payment method is turned off');
    if (discount && num(discount.value) > 0) {
      if (settings.feature_discounts === '0') throw bad('Discounts are turned off');
      if (req.user.role === 'cashier' && settings.cashier_discount === '0') throw bad('Cashiers are not allowed to give discounts');
    }
    if (settings.feature_shifts === '1' && !db.prepare('SELECT 1 FROM shifts WHERE user_id = ? AND closed_at IS NULL').get(req.user.id))
      throw bad('Open your shift first (Shift tab) before making sales');
    const custId = settings.feature_customers === '0' ? null : customer_id;

    const result = db.transaction(() => {
      // merge duplicate product lines
      const qtyByProduct = new Map();
      for (const it of items) {
        const pid = int(it.product_id);
        const q = int(it.quantity);
        if (!pid || q <= 0) throw bad('Invalid cart line');
        qtyByProduct.set(pid, (qtyByProduct.get(pid) || 0) + q);
      }

      const lines = [];
      for (const [pid, qty] of qtyByProduct) {
        const p = db.prepare('SELECT * FROM products WHERE id = ?').get(pid);
        if (!p || !p.active) throw bad('A product in the cart is no longer available');
        if (p.stock < qty) throw bad(`Not enough stock for "${p.name}" (available: ${p.stock})`);
        lines.push({ p, qty, line_total: round2(p.price * qty) });
      }

      const subtotal = round2(lines.reduce((s, l) => s + l.line_total, 0));

      // discount
      let discountAmt = 0;
      if (discount && num(discount.value) > 0) {
        const v = num(discount.value);
        if (discount.type === 'percent') {
          if (v > 100) throw bad('Discount cannot exceed 100%');
          discountAmt = round2(subtotal * (v / 100));
        } else {
          discountAmt = round2(v);
        }
        if (discountAmt > subtotal) throw bad('Discount cannot exceed the subtotal');
      }

      if (req.user.role === 'cashier' && subtotal > 0 && discountAmt > 0) {
        const max = num(settings.cashier_max_discount, 100);
        if ((discountAmt / subtotal) * 100 > max + 1e-9) throw bad(`Cashiers can give at most ${max}% discount`);
      }

      // tax: distribute discount proportionally over taxable lines
      const taxableGross = lines.filter((l) => l.p.taxable).reduce((s, l) => s + l.line_total, 0);
      const discountShare = subtotal > 0 ? discountAmt * (taxableGross / subtotal) : 0;
      const taxableNet = Math.max(0, taxableGross - discountShare);
      let tax, total;
      if (inclusive) {
        tax = round2(taxableNet - taxableNet / (1 + taxRate));
        total = round2(subtotal - discountAmt);
      } else {
        tax = round2(taxableNet * taxRate);
        total = round2(subtotal - discountAmt + tax);
      }

      let tendered = round2(num(amount_tendered, 0));
      if (payment_method !== 'cash') tendered = total;
      if (tendered + 1e-9 < total) throw bad('Amount tendered is less than the total');
      const change = round2(tendered - total);

      if (custId && !db.prepare('SELECT 1 FROM customers WHERE id = ?').get(int(custId))) throw bad('Customer not found');

      const receipt = nextReceiptNo();
      const sr = db
        .prepare(
          `INSERT INTO sales (receipt_no, user_id, customer_id, subtotal, discount, tax, total, payment_method, amount_tendered, change_due, note)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`
        )
        .run(receipt, req.user.id, custId ? int(custId) : null, subtotal, discountAmt, tax, total, payment_method, tendered, change, str(note, 200));
      const saleId = sr.lastInsertRowid;

      const insItem = db.prepare(
        `INSERT INTO sale_items (sale_id, product_id, name, sku, unit_price, unit_cost, quantity, taxable, line_total)
         VALUES (?,?,?,?,?,?,?,?,?)`
      );
      const dec = db.prepare('UPDATE products SET stock = stock - ? WHERE id = ?');
      const mov = db.prepare("INSERT INTO stock_movements (product_id, change, reason, type, unit_cost, ref, user_id) VALUES (?,?,?,'sale',?,?,?)");
      for (const l of lines) {
        insItem.run(saleId, l.p.id, l.p.name, l.p.sku, l.p.price, l.p.cost, l.qty, l.p.taxable, l.line_total);
        dec.run(l.qty, l.p.id);
        mov.run(l.p.id, -l.qty, 'Sale', l.p.cost, receipt, req.user.id);
      }
      return saleId;
    })();

    res.status(201).json(loadSale(result));
  })
);

const cashierHistoryGate = (req, res, next) =>
  req.user.role === 'cashier' && getSettings().cashier_history === '0'
    ? res.status(403).json({ error: 'Sales history is turned off for cashiers' })
    : next();

app.get('/api/sales', auth(), needTab('sales', 'dashboard'), cashierHistoryGate, (req, res) => {
  const where = [];
  const params = [];
  // cashiers only see their own sales
  if (req.user.role === 'cashier') { where.push('s.user_id = ?'); params.push(req.user.id); }
  else if (req.query.user_id) { where.push('s.user_id = ?'); params.push(int(req.query.user_id)); }
  if (req.query.from) { where.push('date(s.created_at) >= date(?)'); params.push(str(req.query.from, 10)); }
  if (req.query.to) { where.push('date(s.created_at) <= date(?)'); params.push(str(req.query.to, 10)); }
  if (['completed', 'refunded'].includes(req.query.status)) { where.push('s.status = ?'); params.push(req.query.status); }
  if (req.query.q) { where.push('(s.receipt_no LIKE ? OR c.name LIKE ?)'); const l = `%${str(req.query.q, 60)}%`; params.push(l, l); }
  const limit = Math.min(int(req.query.limit, 200) || 200, 1000);
  res.json(
    db
      .prepare(
        `SELECT s.*, u.full_name AS cashier_name, c.name AS customer_name,
                (SELECT COALESCE(SUM(quantity),0) FROM sale_items i WHERE i.sale_id = s.id) AS item_count
         FROM sales s JOIN users u ON u.id = s.user_id LEFT JOIN customers c ON c.id = s.customer_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY s.id DESC LIMIT ${limit}`
      )
      .all(...params)
  );
});

app.get(
  '/api/sales/:id',
  auth(),
  needTab('sales', 'dashboard'),
  cashierHistoryGate,
  wrap((req, res) => {
    const sale = loadSale(req.params.id);
    if (!sale) throw new HttpError(404, 'Sale not found');
    if (req.user.role === 'cashier' && sale.user_id !== req.user.id) throw new HttpError(403, 'Insufficient permissions');
    res.json(sale);
  })
);

app.post(
  '/api/sales/:id/refund',
  auth('manager', 'refund'),
  wrap((req, res) => {
    const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(req.params.id);
    if (!sale) throw new HttpError(404, 'Sale not found');
    if (sale.status === 'refunded') throw bad('This sale was already refunded');
    const reason = str(req.body.reason, 200) || 'No reason given';
    db.transaction(() => {
      const items = db.prepare('SELECT * FROM sale_items WHERE sale_id = ?').all(sale.id);
      for (const it of items) {
        if (!it.product_id) continue;
        db.prepare('UPDATE products SET stock = stock + ? WHERE id = ?').run(it.quantity, it.product_id);
        db.prepare("INSERT INTO stock_movements (product_id, change, reason, type, unit_cost, ref, user_id) VALUES (?,?,?,'refund',?,?,?)").run(
          it.product_id, it.quantity, 'Refund', it.unit_cost, sale.receipt_no, req.user.id
        );
      }
      db.prepare(
        "UPDATE sales SET status='refunded', refunded_at=datetime('now','localtime'), refunded_by=?, refund_reason=? WHERE id=?"
      ).run(req.user.id, reason, sale.id);
    })();
    res.json(loadSale(sale.id));
  })
);

// ---------- held (parked) sales ----------
app.use('/api/held', featureGate('feature_hold', 'Hold sales'));

app.get('/api/held', auth(), (req, res) => {
  const rows = db
    .prepare(`SELECT h.id, h.label, h.data, h.created_at, u.full_name AS user_name
              FROM held_sales h JOIN users u ON u.id = h.user_id ORDER BY h.id DESC LIMIT 100`)
    .all();
  res.json(rows.map((r) => ({ ...r, data: JSON.parse(r.data) })));
});

app.post(
  '/api/held',
  auth(),
  wrap((req, res) => {
    const cart = Array.isArray(req.body.cart) ? req.body.cart : [];
    if (!cart.length) throw bad('Cart is empty');
    if (cart.length > 200) throw bad('Too many line items');
    const lines = cart.map((l) => ({ product_id: int(l.product_id), quantity: int(l.quantity) })).filter((l) => l.product_id > 0 && l.quantity > 0);
    if (!lines.length) throw bad('Cart is empty');
    const d = req.body.discount;
    const discount = d && num(d.value) > 0 ? { type: d.type === 'amount' ? 'amount' : 'percent', value: num(d.value) } : null;
    const c = req.body.customer;
    const customer = c && int(c.id) ? { id: int(c.id), name: str(c.name, 100) } : null;
    const label = str(req.body.label, 60) || 'Held sale';
    const r = db.prepare('INSERT INTO held_sales (user_id, label, data) VALUES (?,?,?)').run(req.user.id, label, JSON.stringify({ cart: lines, discount, customer }));
    res.status(201).json({ id: r.lastInsertRowid });
  })
);

app.delete(
  '/api/held/:id',
  auth(),
  wrap((req, res) => {
    const r = db.prepare('DELETE FROM held_sales WHERE id = ?').run(req.params.id);
    if (!r.changes) throw new HttpError(404, 'Held sale not found');
    res.json({ ok: true });
  })
);

// ---------- shifts / cash drawer ----------
app.use('/api/shifts', featureGateOn('feature_shifts', 'Shifts'));

function withShiftStats(shift) {
  // sales are matched to a shift by id range (exact), not by timestamp
  const rows = db
    .prepare(`SELECT payment_method, COUNT(*) AS n, COALESCE(SUM(total),0) AS t FROM sales
              WHERE user_id = ? AND status = 'completed' AND id > ? AND (? IS NULL OR id <= ?) GROUP BY payment_method`)
    .all(shift.user_id, shift.start_sale_id, shift.end_sale_id, shift.end_sale_id);
  const by_method = {};
  let sales_count = 0, total_sales = 0;
  for (const r of rows) { by_method[r.payment_method] = { count: r.n, total: round2(r.t) }; sales_count += r.n; total_sales += r.t; }
  const cash_sales = by_method.cash ? by_method.cash.total : 0;
  return {
    ...shift, by_method, sales_count, total_sales: round2(total_sales), cash_sales,
    expected_cash: shift.closed_at ? shift.expected_cash : round2(shift.opening_cash + cash_sales),
  };
}

app.get('/api/shifts/current', auth(), (req, res) => {
  const s = db.prepare('SELECT * FROM shifts WHERE user_id = ? AND closed_at IS NULL').get(req.user.id);
  res.json(s ? withShiftStats(s) : null);
});

app.post(
  '/api/shifts/open',
  auth(),
  wrap((req, res) => {
    if (db.prepare('SELECT 1 FROM shifts WHERE user_id = ? AND closed_at IS NULL').get(req.user.id)) throw bad('You already have an open shift');
    const cash = round2(num(req.body.opening_cash, NaN));
    if (!(cash >= 0)) throw bad('Opening cash must be a number ≥ 0');
    const r = db.prepare('INSERT INTO shifts (user_id, opening_cash, start_sale_id) VALUES (?, ?, (SELECT COALESCE(MAX(id),0) FROM sales))').run(req.user.id, cash);
    res.status(201).json(withShiftStats(db.prepare('SELECT * FROM shifts WHERE id = ?').get(r.lastInsertRowid)));
  })
);

app.post(
  '/api/shifts/close',
  auth(),
  wrap((req, res) => {
    const cur = db.prepare('SELECT * FROM shifts WHERE user_id = ? AND closed_at IS NULL').get(req.user.id);
    if (!cur) throw bad('You have no open shift');
    const counted = round2(num(req.body.counted_cash, NaN));
    if (!(counted >= 0)) throw bad('Counted cash must be a number ≥ 0');
    const stats = withShiftStats(cur);
    const closed = db.transaction(() => {
      db.prepare("UPDATE shifts SET closed_at = datetime('now','localtime'), end_sale_id = (SELECT COALESCE(MAX(id),0) FROM sales), counted_cash = ?, expected_cash = ?, difference = ?, note = ? WHERE id = ?")
        .run(counted, stats.expected_cash, round2(counted - stats.expected_cash), str(req.body.note, 200), cur.id);
      return db.prepare('SELECT * FROM shifts WHERE id = ?').get(cur.id);
    })();
    res.json(withShiftStats(closed));
  })
);

app.get('/api/shifts', auth('manager', 'shift_history'), (req, res) => {
  const rows = db
    .prepare('SELECT s.*, u.full_name AS user_name FROM shifts s JOIN users u ON u.id = s.user_id ORDER BY s.id DESC LIMIT 100')
    .all();
  res.json(rows.map((r) => ({ ...withShiftStats(r), user_name: r.user_name })));
});

// ---------- database backup (admin) ----------
app.get(
  '/api/admin/backup',
  auth('admin'),
  wrap(async (req, res) => {
    const tmp = path.join(DATA_DIR, `backup-${Date.now()}.db`);
    await db.backup(tmp);
    res.download(tmp, `pos-backup-${new Date().toISOString().slice(0, 10)}.db`, () => fs.unlink(tmp, () => {}));
  })
);

// ---------- reports ----------
function range(req) {
  const today = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const dflt = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  const ok = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
  const from = ok(req.query.from) ? req.query.from : dflt;
  const to = ok(req.query.to) ? req.query.to : dflt;
  return { from, to };
}

app.get('/api/reports/summary', auth('manager', 'reports'), needTab('reports', 'dashboard'), (req, res) => {
  const { from, to } = range(req);
  const base = `FROM sales s WHERE s.status='completed' AND date(s.created_at) BETWEEN date(?) AND date(?)`;
  const p = [from, to];

  const totals = db
    .prepare(
      `SELECT COUNT(*) AS sales_count, COALESCE(SUM(total),0) AS revenue, COALESCE(SUM(tax),0) AS tax,
              COALESCE(SUM(discount),0) AS discounts, COALESCE(AVG(total),0) AS avg_sale ${base}`
    )
    .get(...p);

  const cogs = db
    .prepare(
      `SELECT COALESCE(SUM(i.unit_cost * i.quantity),0) AS cogs, COALESCE(SUM(i.quantity),0) AS units
       FROM sale_items i JOIN sales s ON s.id = i.sale_id
       WHERE s.status='completed' AND date(s.created_at) BETWEEN date(?) AND date(?)`
    )
    .get(...p);

  const refunds = db
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(SUM(total),0) AS amount FROM sales
       WHERE status='refunded' AND date(created_at) BETWEEN date(?) AND date(?)`
    )
    .get(...p);

  const byPayment = db.prepare(`SELECT payment_method, COUNT(*) AS count, SUM(total) AS total ${base} GROUP BY payment_method ORDER BY total DESC`).all(...p);

  const daily = db.prepare(`SELECT date(s.created_at) AS day, COUNT(*) AS count, SUM(total) AS total ${base} GROUP BY day ORDER BY day`).all(...p);

  const hourly = db
    .prepare(`SELECT CAST(strftime('%H', s.created_at) AS INTEGER) AS hour, COUNT(*) AS count, SUM(total) AS total ${base} GROUP BY hour ORDER BY hour`)
    .all(...p);

  const topProducts = db
    .prepare(
      `SELECT i.name, i.sku, SUM(i.quantity) AS qty, SUM(i.line_total) AS revenue,
              SUM((i.unit_price - i.unit_cost) * i.quantity) AS profit
       FROM sale_items i JOIN sales s ON s.id = i.sale_id
       WHERE s.status='completed' AND date(s.created_at) BETWEEN date(?) AND date(?)
       GROUP BY i.sku, i.name ORDER BY revenue DESC LIMIT 10`
    )
    .all(...p);

  const byCategory = db
    .prepare(
      `SELECT COALESCE(c.name,'Uncategorized') AS category, SUM(i.quantity) AS qty, SUM(i.line_total) AS revenue
       FROM sale_items i JOIN sales s ON s.id = i.sale_id
       LEFT JOIN products pr ON pr.id = i.product_id LEFT JOIN categories c ON c.id = pr.category_id
       WHERE s.status='completed' AND date(s.created_at) BETWEEN date(?) AND date(?)
       GROUP BY category ORDER BY revenue DESC`
    )
    .all(...p);

  const byCashier = db
    .prepare(
      `SELECT u.full_name AS cashier, COUNT(*) AS count, SUM(s.total) AS total
       FROM sales s JOIN users u ON u.id = s.user_id
       WHERE s.status='completed' AND date(s.created_at) BETWEEN date(?) AND date(?)
       GROUP BY u.id ORDER BY total DESC`
    )
    .all(...p);

  const inv = db
    .prepare(
      `SELECT COUNT(*) AS products, COALESCE(SUM(stock * cost),0) AS cost_value, COALESCE(SUM(stock * price),0) AS retail_value,
              SUM(CASE WHEN stock <= low_stock_threshold THEN 1 ELSE 0 END) AS low_stock,
              SUM(CASE WHEN stock = 0 THEN 1 ELSE 0 END) AS out_of_stock
       FROM products WHERE active = 1`
    )
    .get();

  res.json({
    from, to,
    totals: { ...totals, cogs: cogs.cogs, units: cogs.units, gross_profit: totals.revenue - totals.tax - cogs.cogs },
    refunds, byPayment, daily, hourly, topProducts, byCategory, byCashier, inventory: inv,
  });
});

// ---------- inventory movement report ----------
// Per product: opening stock, units received / returned / sold, theft, damage, loss, other adjustments, closing stock.
// Closing stock is worked back from today's stock, so it stays correct even for products that existed before the log did.
function inventoryReport(from, to, categoryId, hideIdle) {
  const R = 'date(m.created_at) BETWEEN date(@from) AND date(@to)';
  const sum = (cond, expr = 'm.change') => `COALESCE(SUM(CASE WHEN ${R} AND ${cond} THEN ${expr} END),0)`;
  const rows = db
    .prepare(
      `SELECT p.id, p.sku, p.name, p.stock, p.cost, p.active, COALESCE(c.name,'Uncategorized') AS category,
        COALESCE(SUM(CASE WHEN date(m.created_at) > date(@to) THEN m.change END),0) AS after_to,
        ${sum('1=1')} AS net,
        ${sum("m.type IN ('received','initial')")} AS received,
        ${sum("m.type = 'refund'")} AS returned,
        -${sum("m.type = 'sale'")} AS sold,
        -${sum("m.type = 'theft'")} AS theft,
        -${sum("m.type = 'damage'")} AS damage,
        -${sum("m.type = 'loss'")} AS loss,
        ${sum("m.type IN ('theft','damage','loss')", 'ABS(m.change) * COALESCE(m.unit_cost, p.cost)')} AS shrink_value
       FROM products p
       LEFT JOIN categories c ON c.id = p.category_id
       LEFT JOIN stock_movements m ON m.product_id = p.id
       WHERE (@cat IS NULL OR p.category_id = @cat)
       GROUP BY p.id ORDER BY p.name`
    )
    .all({ from, to, cat: categoryId || null });

  const out = [];
  for (const r of rows) {
    const closing = r.stock - r.after_to;
    const opening = closing - r.net;
    // anything that is not a receipt, return, sale, theft, damage or loss (counts, corrections, "other") lands here, so columns always add up
    const adjusted = r.net - r.received - r.returned + r.sold + r.theft + r.damage + r.loss;
    const idle = !r.received && !r.returned && !r.sold && !r.theft && !r.damage && !r.loss && !adjusted;
    if (!r.active && idle && closing === 0 && opening === 0) continue;
    if (hideIdle && idle) continue;
    out.push({
      product_id: r.id, sku: r.sku, name: r.name, category: r.category, cost: r.cost,
      opening, received: r.received, returned: r.returned, sold: r.sold, theft: r.theft, damage: r.damage, loss: r.loss, adjusted, closing,
      closing_value: round2(closing * r.cost), shrink_value: round2(r.shrink_value),
    });
  }
  const totals = out.reduce((t, r) => {
    for (const k of ['opening', 'received', 'returned', 'sold', 'theft', 'damage', 'loss', 'adjusted', 'closing', 'closing_value', 'shrink_value']) t[k] = (t[k] || 0) + r[k];
    return t;
  }, {});
  totals.closing_value = round2(totals.closing_value || 0);
  totals.shrink_value = round2(totals.shrink_value || 0);
  return { rows: out, totals };
}

app.get('/api/reports/inventory', auth('manager', 'products'), (req, res) => {
  const { from, to } = range(req);
  res.json({ from, to, ...inventoryReport(from, to, int(req.query.category) || null, req.query.hide_idle === '1') });
});

const csvCell = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

app.get('/api/reports/export/sales.csv', auth('manager', 'reports'), (req, res) => {
  const { from, to } = range(req);
  const rows = db
    .prepare(
      `SELECT s.receipt_no, s.created_at, u.full_name AS cashier, COALESCE(c.name,'') AS customer, s.payment_method,
              s.subtotal, s.discount, s.tax, s.total, s.status
       FROM sales s JOIN users u ON u.id = s.user_id LEFT JOIN customers c ON c.id = s.customer_id
       WHERE date(s.created_at) BETWEEN date(?) AND date(?) ORDER BY s.id`
    )
    .all(from, to);
  const head = ['receipt_no', 'date_time', 'cashier', 'customer', 'payment', 'subtotal', 'discount', 'tax', 'total', 'status'];
  const lines = [head.join(',')].concat(
    rows.map((r) => [r.receipt_no, r.created_at, r.cashier, r.customer, r.payment_method, r.subtotal, r.discount, r.tax, r.total, r.status].map(csvCell).join(','))
  );
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="sales_${from}_to_${to}.csv"`);
  res.send(lines.join('\n'));
});

app.get('/api/reports/export/inventory-movement.csv', auth('manager', 'products'), (req, res) => {
  const { from, to } = range(req);
  const r = inventoryReport(from, to, int(req.query.category) || null, req.query.hide_idle === '1');
  const head = ['sku', 'name', 'category', 'opening', 'received', 'returned', 'sold', 'theft', 'damaged', 'lost', 'other_adjustments', 'closing', 'closing_value_at_cost', 'theft_damage_loss_value'];
  const lines = [head.join(',')]
    .concat(r.rows.map((x) => [x.sku, x.name, x.category, x.opening, x.received, x.returned, x.sold, x.theft, x.damage, x.loss, x.adjusted, x.closing, x.closing_value, x.shrink_value].map(csvCell).join(',')))
    .concat([['TOTAL', '', '', r.totals.opening, r.totals.received, r.totals.returned, r.totals.sold, r.totals.theft, r.totals.damage, r.totals.loss, r.totals.adjusted, r.totals.closing, r.totals.closing_value, r.totals.shrink_value].map(csvCell).join(',')]);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="inventory-movement_${from}_to_${to}.csv"`);
  res.send(lines.join('\n'));
});

app.get('/api/reports/export/inventory.csv', auth('manager', 'products'), (req, res) => {
  const rows = db.prepare(`${PRODUCT_SELECT} ORDER BY p.name`).all();
  const head = ['sku', 'barcode', 'name', 'category', 'price', 'cost', 'stock', 'low_stock_threshold', 'taxable', 'active'];
  const lines = [head.join(',')].concat(
    rows.map((r) => [r.sku, r.barcode, r.name, r.category_name, r.price, r.cost, r.stock, r.low_stock_threshold, r.taxable, r.active].map(csvCell).join(','))
  );
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="inventory.csv"');
  res.send(lines.join('\n'));
});

// ---------- users ----------
const userOut = (u) => ({ ...u, perms: u.role === 'cashier' ? parsePerms(u.perms) : [], menu: parseMenu(u.menu), effective_menu: effectiveMenu(u) });
app.get('/api/users', auth('admin'), (req, res) => {
  res.json(db.prepare('SELECT id, username, full_name, role, role_title, perms, active, created_at, menu FROM users ORDER BY id').all().map(userOut));
});

// per-user menu: array = custom tabs, null / missing = follow the role's default
function menuIn(v) {
  if (v === undefined || v === null) return null;
  const list = parseMenu(v);
  if (!list || !list.length) throw bad('Pick at least one tab, or use the role default');
  return JSON.stringify(list);
}

app.post(
  '/api/users',
  auth('admin'),
  wrap((req, res) => {
    const username = str(req.body.username, 40).toLowerCase();
    const full_name = str(req.body.full_name, 80);
    const role = req.body.role;
    const password = String(req.body.password || '');
    if (!/^[a-z0-9._-]{3,40}$/.test(username)) throw bad('Username must be 3–40 characters: letters, numbers, . _ -');
    if (!full_name) throw bad('Full name is required');
    if (!ROLE_RANK[role]) throw bad('Invalid role');
    if (password.length < 6) throw bad('Password must be at least 6 characters');
    try {
      const r = db
        .prepare('INSERT INTO users (username, full_name, password_hash, role, menu, role_title, perms) VALUES (?,?,?,?,?,?,?)')
        .run(username, full_name, bcrypt.hashSync(password, 10), role, menuIn(req.body.menu), str(req.body.role_title, 40) || null, role === 'cashier' ? JSON.stringify(parsePerms(req.body.perms)) : null);
      res.status(201).json(userOut(db.prepare('SELECT id, username, full_name, role, role_title, perms, active, created_at, menu FROM users WHERE id = ?').get(r.lastInsertRowid)));
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) throw bad('That username is taken');
      throw e;
    }
  })
);

app.put(
  '/api/users/:id',
  auth('admin'),
  wrap((req, res) => {
    const cur = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    if (!cur) throw new HttpError(404, 'User not found');
    const full_name = str(req.body.full_name ?? cur.full_name, 80);
    const role = req.body.role ?? cur.role;
    const active = (req.body.active ?? cur.active) ? 1 : 0;
    if (!full_name) throw bad('Full name is required');
    if (!ROLE_RANK[role]) throw bad('Invalid role');
    if (cur.id === req.user.id && (role !== 'admin' || !active)) throw bad("You can't demote or disable your own account");
    // never leave the system without an active admin
    if (cur.role === 'admin' && (role !== 'admin' || !active)) {
      const admins = db.prepare("SELECT COUNT(*) c FROM users WHERE role='admin' AND active=1 AND id != ?").get(cur.id).c;
      if (admins === 0) throw bad('At least one active admin is required');
    }
    const menu = req.body.menu === undefined ? cur.menu : menuIn(req.body.menu);
    const role_title = req.body.role_title === undefined ? cur.role_title : str(req.body.role_title, 40) || null;
    const perms = role !== 'cashier' ? null : req.body.perms === undefined ? cur.perms : JSON.stringify(parsePerms(req.body.perms));
    db.prepare('UPDATE users SET full_name=?, role=?, active=?, menu=?, role_title=?, perms=? WHERE id=?').run(full_name, role, active, menu, role_title, perms, cur.id);
    if (req.body.password) {
      if (String(req.body.password).length < 6) throw bad('Password must be at least 6 characters');
      db.prepare('UPDATE users SET password_hash=? WHERE id=?').run(bcrypt.hashSync(String(req.body.password), 10), cur.id);
    }
    res.json(userOut(db.prepare('SELECT id, username, full_name, role, role_title, perms, active, created_at, menu FROM users WHERE id = ?').get(cur.id)));
  })
);

// ---------- errors / fallbacks ----------
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

app.use((err, req, res, next) => {
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON body' });
  console.error(err);
  res.status(500).json({ error: 'Internal server error' });
});

// ---------- HTTPS (needed for phone camera access over the network) ----------
function lanIPs() {
  const out = [];
  for (const list of Object.values(require('os').networkInterfaces()))
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  return out;
}

async function getCert() {
  const keyF = path.join(DATA_DIR, 'https-key.pem');
  const certF = path.join(DATA_DIR, 'https-cert.pem');
  const ipsF = path.join(DATA_DIR, 'https-ips.txt');
  const ips = lanIPs();
  // regenerate if missing, or if this computer's IP addresses changed
  if (fs.existsSync(keyF) && fs.existsSync(certF) && fs.existsSync(ipsF) && fs.readFileSync(ipsF, 'utf8') === ips.join(',')) {
    return { key: fs.readFileSync(keyF), cert: fs.readFileSync(certF) };
  }
  const selfsigned = require('selfsigned');
  const altNames = [{ type: 2, value: 'localhost' }, { type: 7, ip: '127.0.0.1' }, ...ips.map((ip) => ({ type: 7, ip }))];
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'POS System' }], {
    days: 3650, keySize: 2048, algorithm: 'sha256',
    extensions: [{ name: 'basicConstraints', cA: false }, { name: 'subjectAltName', altNames }],
  });
  fs.writeFileSync(keyF, pems.private, { mode: 0o600 });
  fs.writeFileSync(certF, pems.cert);
  fs.writeFileSync(ipsF, ips.join(','));
  return { key: pems.private, cert: pems.cert };
}

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`\n  POS system running → http://localhost:${PORT}`);
    console.log('  Default logins:  admin/admin123   manager/manager123   cashier/cashier123');
    console.log('  Change these passwords after first sign-in.');
  });
  if (process.env.HTTPS !== '0') {
    getCert()
      .then((creds) => {
        const hs = require('https').createServer(creds, app);
        hs.on('error', (e) => console.error(`  (HTTPS could not start on port ${HTTPS_PORT}: ${e.message} — phone camera will not work)`));
        hs.listen(HTTPS_PORT, () => {
          httpsReady = true;
          console.log('\n  Phone camera scanning needs HTTPS. On your phone (same Wi-Fi) open:');
          const ips = lanIPs();
          (ips.length ? ips : ['<this-computer-ip>']).forEach((ip) => console.log(`    https://${ip}:${HTTPS_PORT}`));
          console.log('  The browser will warn the certificate is self-signed: tap Advanced → Proceed.');
          console.log('  (Opening the plain http:// address on a phone now redirects to https:// automatically.)\n');
        });
      })
      .catch((e) => console.error('  (HTTPS could not start:', e.message + ' — phone camera will not work)'));
  }
}

module.exports = app;
