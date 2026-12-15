/* POS frontend — vanilla JS single-page app */
'use strict';

// ======================= state & helpers =======================
const S = {
  token: localStorage.getItem('pos_token') || null,
  user: null,
  settings: {},
  categories: [],
  products: [],
  cart: [],            // [{product_id, name, price, taxable, stock, quantity}]
  discount: { type: 'percent', value: 0 },
  customer: null,      // {id, name}
  view: null,
  shift: null,
  regCategory: '',
  regQuery: '',
  regInStock: false,
};

try {
  const saved = JSON.parse(localStorage.getItem('pos_cart') || 'null');
  if (saved) { S.cart = saved.cart || []; S.discount = saved.discount || S.discount; S.customer = saved.customer || null; }
} catch {}
const saveCart = () => localStorage.setItem('pos_cart', JSON.stringify({ cart: S.cart, discount: S.discount, customer: S.customer }));

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;
const money = (n) => `${S.settings.currency_symbol || '$'}${Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtDT = (s) => (s ? s.replace('T', ' ').slice(0, 16) : '');
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const isoDate = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const ROLE_RANK = { cashier: 1, manager: 2, admin: 3 };
const can = (role) => ROLE_RANK[S.user?.role] >= ROLE_RANK[role];
// manager-level ability, or one granted individually to a custom role (S.user.perms)
const has = (perm) => can('manager') || !!S.user?.perms?.includes(perm);
const PERMS = { refund: 'Refund sales', products: 'Add / edit products, categories & stock', reports: 'View reports & dashboard', customers_edit: 'Edit / delete customers', shift_history: 'See every cashier’s shifts' };

// admin-controlled switches: `feat` = on unless switched off, `featOn` = off unless switched on
const feat = (k) => S.settings[k] !== '0';
const featOn = (k) => S.settings[k] === '1';
const canScan = () => feat('feature_scanner');
const canDiscount = () => feat('feature_discounts') && (S.user?.role !== 'cashier' || feat('cashier_discount'));

// per-device display preferences (theme + interface size)
const pref = (k, d) => { try { return localStorage.getItem(k) || d; } catch { return d; } };
const setPref = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
function applyDisplay() {
  const theme = pref('pos_theme', 'light');
  const dark = theme === 'dark' || (theme === 'auto' && window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.style.setProperty('--z', pref('pos_zoom', '1'));
  const tb = document.getElementById('theme-btn');
  if (tb) tb.textContent = dark ? '☀️' : '🌙';
}
applyDisplay();

// store logo (set by the admin): shown in the top bar, sign-in screen, receipts and the browser tab
const DEFAULT_ICON = document.querySelector('link[rel=icon]')?.href || '';
const logoSrc = (st = S.settings) => (st && st.store_logo) || '';
const DEFAULT_MARK = (n) => `<svg width="${n}" height="${n}" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0f766e"/><path d="M8 10h16l-2 9H10zM12 24h.01M20 24h.01" stroke="white" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/></svg>`;
const markHTML = (src, n) => (src ? `<img src="${esc(src)}" alt="" style="height:${n}px;max-width:${n * 3}px;width:auto;object-fit:contain;border-radius:6px" />` : DEFAULT_MARK(n));
function applyBranding(src, name) {
  const b = $('.topbar .brand'); if (b) { const sp = $('#store-name'); b.innerHTML = markHTML(src, 28); b.appendChild(sp); }
  const l = $('.login-logo'); if (l) { const old = l.firstElementChild; if (old && old.tagName !== 'DIV') old.outerHTML = markHTML(src, 40); else if (old && old.tagName === 'DIV' && src) l.insertAdjacentHTML('afterbegin', markHTML(src, 40)); }
  if (src) { const ic = document.querySelector('link[rel=icon]'); if (ic) ic.href = src; }
}

function toast(msg, type = '') {
  const t = document.createElement('div');
  t.className = `toast ${type}`;
  t.textContent = msg;
  $('#toast-root').appendChild(t);
  setTimeout(() => t.remove(), type === 'error' ? 5000 : 2600);
}

async function api(path, { method = 'GET', body, raw } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(S.token ? { Authorization: `Bearer ${S.token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw) {
    if (!res.ok) throw new Error('Download failed');
    return res;
  }
  let data = null;
  try { data = await res.json(); } catch {}
  if (res.status === 401 && S.token && !path.startsWith('/auth/login')) { logout(true); throw new Error('Session expired'); }
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
  return data;
}

async function download(path, filename) {
  try {
    const res = await api(path, { raw: true });
    const blob = await res.blob();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  } catch (e) { toast(e.message, 'error'); }
}

// ----- modal -----
function modal({ title, body, footer = '', size = '', onMount, onClose }) {
  const root = $('#modal-root');
  const ov = document.createElement('div');
  ov.className = 'overlay';
  ov.innerHTML = `<div class="modal ${size}" role="dialog" aria-modal="true">
    <div class="modal-h"><h2>${esc(title)}</h2><button class="x" data-close aria-label="Close">×</button></div>
    <div class="modal-b">${body}</div>${footer ? `<div class="modal-f">${footer}</div>` : ''}</div>`;
  root.appendChild(ov);
  const close = () => { ov.remove(); document.removeEventListener('keydown', esc_); onClose && onClose(); };
  const esc_ = (e) => { if (e.key === 'Escape' && root.lastElementChild === ov) close(); };
  document.addEventListener('keydown', esc_);
  ov.addEventListener('mousedown', (e) => { if (e.target === ov) close(); });
  $$('[data-close]', ov).forEach((b) => b.addEventListener('click', close));
  onMount && onMount(ov, close);
  const first = $('input:not([type=checkbox]):not([readonly]), select', ov);
  if (first) setTimeout(() => first.focus(), 30);
  return { el: ov, close };
}

function confirmBox(message, okLabel = 'Confirm', danger = false) {
  return new Promise((resolve) => {
    let done = false;
    modal({
      title: 'Please confirm', size: 'narrow',
      body: `<p style="margin:0">${esc(message)}</p>`,
      footer: `<button class="btn" data-close>Cancel</button><button class="btn ${danger ? 'danger' : 'primary'}" id="cf-ok">${esc(okLabel)}</button>`,
      onMount: (el, close) => $('#cf-ok', el).addEventListener('click', () => { done = true; resolve(true); close(); }),
      onClose: () => { if (!done) resolve(false); },
    });
  });
}

// ======================= camera barcode scanner =======================
let zxingPromise = null;
function loadZXing() {
  if (window.ZXing) return Promise.resolve(window.ZXing);
  if (!zxingPromise) {
    zxingPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/vendor/zxing.min.js';
      s.onload = () => resolve(window.ZXing);
      s.onerror = () => { zxingPromise = null; reject(new Error('Could not load the scanner library')); };
      document.head.appendChild(s);
    });
  }
  return zxingPromise;
}

function beep() {
  try {
    const ctx = beep.ctx || (beep.ctx = new (window.AudioContext || window.webkitAudioContext)());
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = 1000; g.gain.value = 0.08;
    o.connect(g); g.connect(ctx.destination);
    o.start(); o.stop(ctx.currentTime + 0.12);
  } catch {}
  if (navigator.vibrate) navigator.vibrate(60);
}

/**
 * Opens the camera and decodes barcodes / QR codes.
 * onCode(code, say) is called for each new code; call say(text, 'ok'|'err') to show feedback.
 * continuous=false closes the scanner after the first code.
 */
function openScanner({ title = 'Scan barcode', continuous = false, onCode }) {
  let stream = null, timer = null, stopped = false;
  let last = { code: '', t: 0 };
  modal({
    title, size: 'narrow',
    body: `<div class="scanner"><video id="sc-video" playsinline muted autoplay></video><div class="sc-guide"></div></div>
      <div id="sc-status" class="sc-status">Starting camera…</div>
      <div class="row" style="margin-top:8px"><button class="btn sm" id="sc-torch" style="display:none">🔦 Light</button></div>`,
    footer: `<button class="btn primary" data-close>Done</button>`,
    onClose: () => { stopped = true; clearInterval(timer); if (stream) stream.getTracks().forEach((t) => t.stop()); },
    onMount: async (el, close) => {
      const say = (text, cls = '', action) => {
        const s = $('#sc-status', el);
        if (!s) return;
        s.className = `sc-status ${cls}`;
        s.textContent = text;
        if (action) {
          const b = document.createElement('button');
          b.className = 'btn sm primary'; b.style.marginLeft = '8px'; b.textContent = action.label;
          b.addEventListener('click', action.fn);
          s.appendChild(b);
        }
      };
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        if (window.isSecureContext) { say('This browser cannot access the camera.', 'err'); return; }
        let port = 3443;
        try { const i = await api('/info'); if (i.https_port) port = i.https_port; } catch {}
        const url = `https://${location.hostname}:${port}${location.pathname}`;
        say('The camera needs a secure connection.', 'err', { label: 'Open secure version', fn: () => { location.href = url; } });
        const hint = document.createElement('div');
        hint.className = 'muted'; hint.style.cssText = 'font-size:12px;margin-top:8px';
        hint.textContent = `If it asks, tap Advanced → Proceed (the certificate is self-signed). Address: ${url}`;
        $('#sc-status', el).after(hint);
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      } catch (e) {
        say(e.name === 'NotAllowedError' ? 'Camera permission was denied. Allow camera access for this site in your browser settings, then try again.'
          : e.name === 'NotFoundError' ? 'No camera found on this device.' : `Could not start the camera: ${e.message}`, 'err');
        return;
      }
      if (stopped) { stream.getTracks().forEach((t) => t.stop()); return; }
      const video = $('#sc-video', el);
      video.srcObject = stream;
      try { await video.play(); } catch {}

      // torch (where supported)
      const track = stream.getVideoTracks()[0];
      const caps = (track.getCapabilities && track.getCapabilities()) || {};
      if (caps.torch) {
        const tb = $('#sc-torch', el); let on = false;
        tb.style.display = '';
        tb.addEventListener('click', async () => { on = !on; try { await track.applyConstraints({ advanced: [{ torch: on }] }); } catch {} });
      }

      // decoder: native BarcodeDetector if present, otherwise bundled ZXing
      let detect = null;
      if ('BarcodeDetector' in window) {
        try {
          const supported = await window.BarcodeDetector.getSupportedFormats();
          const formats = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'itf', 'qr_code'].filter((f) => supported.includes(f));
          if (formats.length) {
            const det = new window.BarcodeDetector({ formats });
            detect = async () => { const r = await det.detect(video); return r.length ? r[0].rawValue : null; };
          }
        } catch {}
      }
      if (!detect) {
        try {
          const ZX = await loadZXing();
          const hints = new Map();
          hints.set(ZX.DecodeHintType.TRY_HARDER, true);
          const F = ZX.BarcodeFormat;
          hints.set(ZX.DecodeHintType.POSSIBLE_FORMATS, [F.EAN_13, F.EAN_8, F.UPC_A, F.UPC_E, F.CODE_128, F.CODE_39, F.ITF, F.QR_CODE]);
          const reader = new ZX.MultiFormatReader();
          reader.setHints(hints);
          const canvas = document.createElement('canvas');
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          detect = async () => {
            if (!video.videoWidth) return null;
            const k = Math.min(1, 900 / video.videoWidth);
            canvas.width = Math.round(video.videoWidth * k); canvas.height = Math.round(video.videoHeight * k);
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const bmp = new ZX.BinaryBitmap(new ZX.HybridBinarizer(new ZX.HTMLCanvasElementLuminanceSource(canvas)));
            try { return reader.decode(bmp).getText(); } catch { return null; }
          };
        } catch (e) { say(e.message, 'err'); return; }
      }

      say(continuous ? 'Point the camera at a barcode. Keep scanning — tap Done when finished.' : 'Point the camera at a barcode');
      let busy = false;
      timer = setInterval(async () => {
        if (busy || stopped) return;
        busy = true;
        try {
          const code = await detect();
          if (code) {
            const now = Date.now();
            if (code !== last.code || now - last.t > 1800) {
              last = { code, t: now };
              beep();
              await onCode(code, say, close);
              if (!continuous) close();
            } else last.t = now; // same code still in view: ignore
          }
        } catch {}
        busy = false;
      }, 150);
    },
  });
}

// ======================= auth =======================
async function boot() {
  $('#login-form').addEventListener('submit', onLogin);
  $('#logout-btn').addEventListener('click', () => logout());
  $('#theme-btn').addEventListener('click', () => { setPref('pos_theme', document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); applyDisplay(); });
  applyDisplay();
  setInterval(() => { const c = $('#clock'); if (c) c.textContent = new Date().toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }); }, 1000);
  if (S.token) {
    try {
      const me = await api('/auth/me');
      S.user = me.user;
      await startApp();
      return;
    } catch { S.token = null; localStorage.removeItem('pos_token'); }
  }
  showLogin();
  try { const br = await (await fetch('/api/branding')).json(); S.branding = br; applyBranding(br.store_logo, br.store_name); } catch {}
}

function showLogin() {
  $('#app').classList.add('hidden');
  $('#login-screen').classList.remove('hidden');
  $('#login-password').value = '';
  $('#login-username').focus();
}

async function onLogin(e) {
  e.preventDefault();
  const err = $('#login-error');
  err.textContent = '';
  try {
    const r = await api('/auth/login', { method: 'POST', body: { username: $('#login-username').value, password: $('#login-password').value } });
    S.token = r.token; S.user = r.user;
    localStorage.setItem('pos_token', r.token);
    await startApp();
  } catch (ex) { err.textContent = ex.message; }
}

function logout(expired) {
  S.token = null; S.user = null;
  localStorage.removeItem('pos_token');
  if (expired) toast('Session expired — please sign in again', 'error');
  showLogin();
}

async function startApp() {
  $('#login-screen').classList.add('hidden');
  $('#app').classList.remove('hidden');
  await loadRefs();
  $('#user-label').innerHTML = `<b>${esc(S.user.full_name)}</b> · ${esc(S.user.role_title || S.user.role)}`;
  buildNav();
  const first = navItems();
  go(S.view && first.some((n) => n.id === S.view) ? S.view : (first.find((n) => n.id === 'dashboard' || n.id === 'register') || first[0] || { id: 'settings' }).id);
}

async function loadRefs() {
  const [settings, cats, prods] = await Promise.all([api('/settings'), api('/categories'), api('/products')]);
  S.settings = settings; S.categories = cats; S.products = prods;
  $('#store-name').textContent = settings.store_name;
  applyBranding(settings.store_logo);
  document.title = `${settings.store_name} · POS`;
}

const NAV_ALL = [
  { id: 'dashboard', label: 'Dashboard', icon: '📊', role: 'manager', perm: 'reports' },
  { id: 'register', label: 'Register', icon: '🛒', role: 'cashier' },
  { id: 'inventory', label: 'Inventory', icon: '📦', role: 'manager', perm: 'products' },
  { id: 'sales', label: 'Sales', icon: '🧾', role: 'cashier', show: () => S.user.role !== 'cashier' || feat('cashier_history') },
  { id: 'customers', label: 'Customers', icon: '👥', role: 'cashier', show: () => feat('feature_customers') },
  { id: 'shift', label: 'Shift', icon: '💵', role: 'cashier', show: () => featOn('feature_shifts') },
  { id: 'reports', label: 'Reports', icon: '📈', role: 'manager', perm: 'reports' },
  { id: 'users', label: 'Users', icon: '🔑', role: 'admin' },
  { id: 'settings', label: 'Settings', icon: '⚙️', role: 'cashier' },
];
// the admin decides which tabs each account sees (S.user.menu comes from the server; admins always see everything)
const navItems = () => NAV_ALL.filter((n) => (can(n.role) || (n.perm && has(n.perm))) && (!n.show || n.show()) && (!S.user.menu || S.user.menu.includes(n.id)));

function buildNav() {
  const nav = $('#nav');
  nav.innerHTML = navItems().map((n) => `<button data-view="${n.id}"><span class="ic">${n.icon}</span><span class="lb">${n.label}</span></button>`).join('');
  $$('button', nav).forEach((b) => {
    b.classList.toggle('active', b.dataset.view === S.view);
    b.addEventListener('click', () => go(b.dataset.view));
  });
}

function go(view) {
  if (!navItems().some((n) => n.id === view) && view !== 'settings') view = (navItems()[0] || { id: 'settings' }).id;
  S.view = view;
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  const v = $('#view');
  v.className = 'view view-' + view + (view === 'register' ? ' noscroll' : '');
  v.innerHTML = '';
  const fn = { dashboard: viewDashboard, shift: viewShift, register: viewRegister, inventory: viewInventory, sales: viewSales, customers: viewCustomers, reports: viewReports, users: viewUsers, settings: viewSettings }[view];
  Promise.resolve(fn(v)).catch((e) => { v.innerHTML = `<div class="empty">${esc(e.message)}</div>`; });
}

// ======================= REGISTER =======================
function cartTotals() {
  const taxRate = Number(S.settings.tax_rate || 0) / 100;
  const inclusive = S.settings.tax_inclusive === '1';
  const subtotal = round2(S.cart.reduce((s, l) => s + l.price * l.quantity, 0));
  let disc = 0;
  const dv = Number(S.discount.value) || 0;
  if (dv > 0) disc = S.discount.type === 'percent' ? round2(subtotal * Math.min(dv, 100) / 100) : round2(dv);
  disc = Math.min(disc, subtotal);
  const taxableGross = S.cart.filter((l) => l.taxable).reduce((s, l) => s + l.price * l.quantity, 0);
  const share = subtotal > 0 ? disc * (taxableGross / subtotal) : 0;
  const taxableNet = Math.max(0, taxableGross - share);
  let tax, total;
  if (inclusive) { tax = round2(taxableNet - taxableNet / (1 + taxRate)); total = round2(subtotal - disc); }
  else { tax = round2(taxableNet * taxRate); total = round2(subtotal - disc + tax); }
  return { subtotal, disc, tax, total, units: S.cart.reduce((s, l) => s + l.quantity, 0), inclusive, taxRate };
}

function viewRegister(root) {
  if (!canDiscount()) S.discount = { type: 'percent', value: 0 };
  if (!feat('feature_customers')) S.customer = null;
  root.innerHTML = `
  <div class="register">
    <section class="catalog">
      <div class="catalog-tools">
        <div class="search-input">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
          <input id="reg-search" type="search" placeholder="Scan barcode or search products…  (F2)" autocomplete="off" />
        </div>
        ${canScan() ? '<button class="btn" id="reg-scan" title="Scan with camera">📷 Scan</button>' : ''}
      </div>
      <div id="shift-banner"></div>
      <div id="reg-chips" class="chips"></div>
      <div id="reg-products" class="products"></div>
    </section>
    <aside class="card cart">
      <div class="cart-h"><button class="btn sm ghost cart-close" id="cart-close">← Products</button><h2>Current sale</h2><span id="cart-count" class="badge primary">0 items</span>
        ${feat('feature_hold') ? '<button class="btn sm" id="cart-hold">Hold</button><button class="btn sm" id="cart-held">Held</button>' : ''}
        <button class="btn sm ghost" id="cart-clear">Clear</button></div>
      <div id="cart-items" class="cart-items"></div>
      <div class="cart-foot">
        ${feat('feature_customers') || canDiscount() ? `<div class="cart-tools">
          ${feat('feature_customers') ? '<button class="btn sm" id="btn-customer"></button>' : ''}
          ${canDiscount() ? '<button class="btn sm" id="btn-discount"></button>' : ''}
        </div>` : ''}
        <div id="cart-totals"></div>
        <button class="btn primary lg block" id="btn-pay">Charge (F9)</button>
      </div>
    </aside>
    <button class="cart-bar" id="cart-bar"><span id="cb-count">0 items</span><span id="cb-mid">View cart ›</span><b id="cb-total"></b></button>
  </div>`;

  const search = $('#reg-search');
  search.addEventListener('input', () => { S.regQuery = search.value; renderProducts(); });
  search.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter') return;
    const q = search.value.trim();
    if (!q) return;
    const exact = S.products.find((p) => p.barcode === q || p.sku.toLowerCase() === q.toLowerCase());
    if (exact) { addToCart(exact); search.value = ''; S.regQuery = ''; renderProducts(); return; }
    const matches = filteredProducts();
    if (matches.length === 1) { addToCart(matches[0]); search.value = ''; S.regQuery = ''; renderProducts(); }
    else if (!matches.length) {
      if (has('products') && /^\d{6,}$/.test(q) && await confirmBox(`No product has barcode ${q}. Add it as a new product?`, 'Add product')) {
        search.value = ''; S.regQuery = ''; renderProducts();
        productForm(null, refreshCatalog, { barcode: q });
      } else toast('No product found', 'error');
    }
  });
  $('#reg-scan')?.addEventListener('click', () => openScanner({
    title: 'Scan items', continuous: true,
    onCode: (code, say, close) => {
      const p = S.products.find((x) => x.barcode === code || x.sku.toLowerCase() === code.toLowerCase());
      if (!p) {
        return has('products')
          ? say(`Not found: ${code}`, 'err', { label: '+ Add as new product', fn: () => { close(); productForm(null, refreshCatalog, { barcode: code }); } })
          : say(`Not found: ${code} — ask a manager to add it`, 'err');
      }
      const qty = () => (S.cart.find((l) => l.product_id === p.id) || { quantity: 0 }).quantity;
      const before = qty();
      addToCart(p);
      if (qty() > before) say(`Added: ${p.name}  (×${qty()}) · ${Math.max(0, p.stock - qty())} left`, 'ok');
      else say(`Out of stock: ${p.name}`, 'err');
    },
  }));
  $('#cart-clear').addEventListener('click', async () => { if (S.cart.length && await confirmBox('Clear the current sale?', 'Clear', true)) { resetCart(); } });
  $('#btn-pay').addEventListener('click', openPayment);
  $('#btn-customer')?.addEventListener('click', pickCustomer);
  $('#btn-discount')?.addEventListener('click', openDiscount);
  $('#cart-hold')?.addEventListener('click', holdCurrent);
  $('#cart-held')?.addEventListener('click', showHeld);
  $('#cart-bar').addEventListener('click', () => $('.cart').classList.add('open'));
  $('#cart-close').addEventListener('click', () => $('.cart').classList.remove('open'));
  refreshShift(); refreshHeldCount();

  renderChips(); renderProducts(); renderCart();
  setTimeout(() => search.focus(), 50);
}

async function refreshCatalog() {
  S.products = await api('/products');
  S.categories = await api('/categories');
  renderChips(); renderProducts(); renderCart();
}

const inCart = (pid) => (S.cart.find((l) => l.product_id === pid) || { quantity: 0 }).quantity;
const available = (p) => Math.max(0, p.stock - inCart(p.id));

function filteredProducts() {
  const q = S.regQuery.trim().toLowerCase();
  return S.products.filter((p) => (!S.regCategory || String(p.category_id) === String(S.regCategory)) && (!S.regInStock || p.stock > 0) &&
    (!q || p.name.toLowerCase().includes(q) || p.sku.toLowerCase().includes(q) || (p.barcode || '').includes(q)));
}

function renderChips() {
  const el = $('#reg-chips');
  if (!el) return;
  el.innerHTML = `<button class="chip ${S.regCategory === '' ? 'active' : ''}" data-cat="">All</button>` +
    S.categories.map((c) => `<button class="chip ${String(S.regCategory) === String(c.id) ? 'active' : ''}" data-cat="${c.id}">${esc(c.name)}</button>`).join('') +
    `<button class="chip ${S.regInStock ? 'active' : ''}" data-instock="1" title="Hide items that are out of stock">✔ In stock only</button>`;
  $$('.chip[data-cat]', el).forEach((b) => b.addEventListener('click', () => { S.regCategory = b.dataset.cat; renderChips(); renderProducts(); }));
  $('.chip[data-instock]', el).addEventListener('click', () => { S.regInStock = !S.regInStock; renderChips(); renderProducts(); });
}

function renderProducts() {
  const el = $('#reg-products');
  if (!el) return;
  const list = filteredProducts();
  if (!list.length) { el.innerHTML = '<div class="empty" style="grid-column:1/-1">No products match.</div>'; return; }
  const keep = el.scrollTop;
  el.innerHTML = list.map((p) => {
    const av = available(p), inC = inCart(p.id);
    const cls = p.stock <= 0 ? 'out' : av <= 0 ? 'out' : p.stock <= p.low_stock_threshold ? 'low' : '';
    const label = p.stock <= 0 ? 'Out of stock' : av <= 0 ? `All ${p.stock} in cart` : `${av} available${inC ? ` · ${inC} in cart` : ''}`;
    return `<button class="pcard ${cls}" data-id="${p.id}" style="--cat:${esc(p.category_color || '#9aa4af')}" ${av <= 0 ? 'disabled' : ''}>
      <span class="pname">${esc(p.name)}</span>
      <span class="pstock">${label}</span>
      <span class="pprice">${money(p.price)}</span></button>`;
  }).join('');
  el.scrollTop = keep;
  $$('.pcard', el).forEach((b) => b.addEventListener('click', () => addToCart(S.products.find((p) => p.id === Number(b.dataset.id)))));
}

function addToCart(p, qty = 1) {
  if (!p) return;
  const line = S.cart.find((l) => l.product_id === p.id);
  const cur = line ? line.quantity : 0;
  if (cur + qty > p.stock) { toast(`Only ${p.stock} of "${p.name}" in stock`, 'error'); return; }
  if (line) line.quantity += qty;
  else S.cart.push({ product_id: p.id, name: p.name, price: p.price, taxable: !!p.taxable, stock: p.stock, quantity: qty });
  saveCart(); renderCart();
}

function setQty(pid, q) {
  const line = S.cart.find((l) => l.product_id === pid);
  if (!line) return;
  const prod = S.products.find((p) => p.id === pid);
  const max = prod ? prod.stock : line.stock;
  q = Math.trunc(Number(q) || 0);
  if (q <= 0) S.cart = S.cart.filter((l) => l.product_id !== pid);
  else if (q > max) { line.quantity = max; toast(`Only ${max} in stock`, 'error'); }
  else line.quantity = q;
  saveCart(); renderCart();
}

function resetCart() {
  S.cart = []; S.discount = { type: 'percent', value: 0 }; S.customer = null;
  saveCart(); renderCart();
}

function renderCart() {
  const items = $('#cart-items');
  if (!items) return;
  // drop lines whose product vanished / refresh prices from latest product data
  S.cart = S.cart.filter((l) => S.products.some((p) => p.id === l.product_id));
  S.cart.forEach((l) => { const p = S.products.find((x) => x.id === l.product_id); l.price = p.price; l.taxable = !!p.taxable; l.name = p.name; l.stock = p.stock; if (l.quantity > p.stock) l.quantity = Math.max(p.stock, 0); });
  S.cart = S.cart.filter((l) => l.quantity > 0);

  const t = cartTotals();
  $('#cart-count').textContent = `${t.units} item${t.units === 1 ? '' : 's'}`;
  if (!S.cart.length) items.innerHTML = '<div class="cart-empty">Cart is empty.<br>Tap a product or scan a barcode.</div>';
  else {
    items.innerHTML = S.cart.map((l) => `
      <div class="cart-line">
        <div><div class="nm">${esc(l.name)}</div><div class="sub">${money(l.price)} each${l.taxable ? '' : ' · tax-free'} · <b>${Math.max(0, l.stock - l.quantity)}</b> more available</div></div>
        <div class="lt">${money(l.price * l.quantity)}</div>
        <div class="qty">
          <button data-dec="${l.product_id}" aria-label="Decrease">−</button>
          <input type="number" min="0" value="${l.quantity}" data-qty="${l.product_id}" aria-label="Quantity" />
          <button data-inc="${l.product_id}" aria-label="Increase">+</button>
        </div>
        <div style="text-align:right"><button class="rm" data-rm="${l.product_id}" title="Remove">×</button></div>
      </div>`).join('');
    $$('[data-dec]', items).forEach((b) => b.addEventListener('click', () => setQty(+b.dataset.dec, S.cart.find((l) => l.product_id === +b.dataset.dec).quantity - 1)));
    $$('[data-inc]', items).forEach((b) => b.addEventListener('click', () => setQty(+b.dataset.inc, S.cart.find((l) => l.product_id === +b.dataset.inc).quantity + 1)));
    $$('[data-rm]', items).forEach((b) => b.addEventListener('click', () => setQty(+b.dataset.rm, 0)));
    $$('[data-qty]', items).forEach((i) => i.addEventListener('change', () => setQty(+i.dataset.qty, i.value)));
  }
  $('#cart-totals').innerHTML = `
    <div class="tot-row"><span class="muted">Subtotal</span><span>${money(t.subtotal)}</span></div>
    ${t.disc > 0 ? `<div class="tot-row"><span class="muted">Discount</span><span>−${money(t.disc)}</span></div>` : ''}
    <div class="tot-row"><span class="muted">Tax (${S.settings.tax_rate}%${t.inclusive ? ' incl.' : ''})</span><span>${money(t.tax)}</span></div>
    <div class="tot-row grand"><span>Total</span><span>${money(t.total)}</span></div>`;
  $('#btn-pay').disabled = !S.cart.length;
  renderProducts();
  const cb = $('#cart-bar');
  if (cb) {
    $('#cb-count').textContent = `${t.units} item${t.units === 1 ? '' : 's'}`;
    $('#cb-total').textContent = money(t.total);
  }
  if (!S.cart.length) $('.cart')?.classList.remove('open');
  const bcu = $('#btn-customer');
  if (bcu) bcu.textContent = S.customer ? `👤 ${S.customer.name}` : '👤 Add customer';
  const bdi = $('#btn-discount');
  if (bdi) bdi.textContent = t.disc > 0 ? `🏷 Discount: ${S.discount.type === 'percent' ? S.discount.value + '%' : money(S.discount.value)}` : '🏷 Add discount';
}

async function refreshShift() {
  if (!featOn('feature_shifts')) { S.shift = null; return; }
  try { S.shift = await api('/shifts/current'); } catch { S.shift = null; }
  const b = $('#shift-banner');
  if (!b) return;
  b.innerHTML = S.shift ? '' : '<div class="banner warn">No shift is open — you must open one before selling. <button class="btn sm primary" id="sb-open">Open shift</button></div>';
  $('#sb-open')?.addEventListener('click', () => go('shift'));
}

async function refreshHeldCount() {
  const b = $('#cart-held');
  if (!b) return;
  try {
    const l = await api('/held');
    b.textContent = l.length ? `Held (${l.length})` : 'Held';
    const mid = $('#cb-mid');
    if (mid) mid.textContent = 'View cart ›' + (l.length ? ` · ${l.length} held` : '');
  } catch {}
}

function holdCurrent() {
  if (!S.cart.length) return toast('The cart is empty', 'error');
  modal({
    title: 'Hold this sale', size: 'narrow',
    body: `<p class="muted" style="margin-top:0">Park the sale so you can serve someone else. Anyone can recall it from <b>Held</b>.</p>
      <label>Name / note<input id="hd-label" maxlength="60" value="${esc(S.customer?.name || '')}" placeholder="e.g. Table 4, Maria" /></label><div class="form-error" id="hd-err"></div>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="hd-ok">Hold sale</button>`,
    onMount: (el, close) => {
      const go_ = async () => {
        try {
          await api('/held', { method: 'POST', body: { label: $('#hd-label', el).value, cart: S.cart.map((l) => ({ product_id: l.product_id, quantity: l.quantity })), discount: S.discount.value > 0 ? S.discount : null, customer: S.customer } });
          close(); resetCart(); toast('Sale held', 'ok'); refreshHeldCount();
        } catch (e) { $('#hd-err', el).textContent = e.message; }
      };
      $('#hd-ok', el).addEventListener('click', go_);
      $('#hd-label', el).addEventListener('keydown', (e) => { if (e.key === 'Enter') go_(); });
    },
  });
}

async function showHeld() {
  let list = [];
  try { list = await api('/held'); } catch (e) { return toast(e.message, 'error'); }
  modal({
    title: 'Held sales',
    body: `<div id="hl" style="margin:-18px -20px"></div>`,
    onMount: (el, close) => {
      const draw = () => {
        $('#hl', el).innerHTML = list.length ? list.map((h) => {
          const units = h.data.cart.reduce((a, l) => a + l.quantity, 0);
          return `<div class="list-row"><div class="grow"><div class="t">${esc(h.label)}</div><div class="s">${units} item${units === 1 ? '' : 's'} · ${esc(fmtDT(h.created_at))} · ${esc(h.user_name)}</div></div>
            <button class="btn sm primary" data-recall="${h.id}">Recall</button><button class="btn sm ghost" data-drop="${h.id}" title="Delete">🗑</button></div>`;
        }).join('') : '<div class="empty">No held sales.</div>';
        $$('[data-recall]', el).forEach((b) => b.addEventListener('click', async () => {
          const h = list.find((x) => x.id === +b.dataset.recall);
          if (S.cart.length && !(await confirmBox('Replace the current cart with this held sale?', 'Replace'))) return;
          const missing = [];
          S.cart = [];
          for (const l of h.data.cart) {
            const p = S.products.find((x) => x.id === l.product_id);
            if (!p || p.stock <= 0) { missing.push(p ? p.name : 'an item'); continue; }
            const q = Math.min(l.quantity, p.stock);
            if (q < l.quantity) missing.push(`${p.name} (only ${p.stock} left)`);
            S.cart.push({ product_id: p.id, name: p.name, price: p.price, taxable: !!p.taxable, stock: p.stock, quantity: q });
          }
          S.discount = canDiscount() && h.data.discount ? h.data.discount : { type: 'percent', value: 0 };
          S.customer = feat('feature_customers') ? h.data.customer : null;
          saveCart(); renderCart();
          try { await api(`/held/${h.id}`, { method: 'DELETE' }); } catch {}
          close(); refreshHeldCount();
          if (missing.length) toast(`Recalled, but adjusted: ${missing.join(', ')}`, 'error'); else toast('Sale recalled', 'ok');
        }));
        $$('[data-drop]', el).forEach((b) => b.addEventListener('click', async () => {
          if (!(await confirmBox('Delete this held sale?', 'Delete', true))) return;
          try { await api(`/held/${b.dataset.drop}`, { method: 'DELETE' }); list = list.filter((x) => x.id !== +b.dataset.drop); draw(); refreshHeldCount(); } catch (e) { toast(e.message, 'error'); }
        }));
      };
      draw();
    },
  });
}

function openDiscount() {
  modal({
    title: 'Discount', size: 'narrow',
    body: `<div class="stack">
      <div class="pay-methods" style="grid-template-columns:1fr 1fr" id="dsc-type">
        <button data-t="percent" class="${S.discount.type === 'percent' ? 'active' : ''}">Percent %</button>
        <button data-t="amount" class="${S.discount.type === 'amount' ? 'active' : ''}">Amount ${esc(S.settings.currency_symbol)}</button>
      </div>
      <label>Value<input id="dsc-val" type="number" min="0" step="0.01" value="${S.discount.value || ''}" /></label>
    </div>`,
    footer: `<button class="btn" id="dsc-clear">Remove</button><button class="btn primary" id="dsc-ok">Apply</button>`,
    onMount: (el, close) => {
      let type = S.discount.type;
      $$('#dsc-type button', el).forEach((b) => b.addEventListener('click', () => { type = b.dataset.t; $$('#dsc-type button', el).forEach((x) => x.classList.toggle('active', x === b)); }));
      $('#dsc-clear', el).addEventListener('click', () => { S.discount = { type: 'percent', value: 0 }; saveCart(); renderCart(); close(); });
      $('#dsc-ok', el).addEventListener('click', () => {
        const v = Number($('#dsc-val', el).value) || 0;
        if (v < 0) return toast('Discount must be positive', 'error');
        if (type === 'percent' && v > 100) return toast('Max 100%', 'error');
        if (type === 'amount' && v > cartTotals().subtotal) return toast('Discount exceeds subtotal', 'error');
        S.discount = { type, value: v }; saveCart(); renderCart(); close();
      });
    },
  });
}

async function pickCustomer() {
  let customers = [];
  try { customers = await api('/customers'); } catch (e) { return toast(e.message, 'error'); }
  const m = modal({
    title: 'Select customer',
    body: `<div class="stack">
      <input id="cu-q" type="search" placeholder="Search name, phone, email…" />
      <div id="cu-list" style="max-height:260px;overflow:auto;border:1px solid var(--border);border-radius:8px"></div>
      <details><summary style="cursor:pointer;font-weight:600">+ New customer</summary>
        <div class="stack" style="margin-top:10px">
          <label>Name<input id="cu-name" /></label>
          <div class="grid2"><label>Phone<input id="cu-phone" /></label><label>Email<input id="cu-email" type="email" /></label></div>
          <button class="btn primary" id="cu-add">Save &amp; select</button>
        </div></details>
    </div>`,
    footer: `<button class="btn" id="cu-none">No customer</button><button class="btn" data-close>Cancel</button>`,
    onMount: (el, close) => {
      const draw = () => {
        const q = $('#cu-q', el).value.toLowerCase();
        const list = customers.filter((c) => !q || [c.name, c.phone, c.email].some((x) => (x || '').toLowerCase().includes(q)));
        $('#cu-list', el).innerHTML = list.length ? list.map((c) => `<div class="cart-line clickable" style="cursor:pointer" data-id="${c.id}"><div><div class="nm">${esc(c.name)}</div><div class="sub">${esc(c.phone || c.email || '')}</div></div><div class="sub">${c.visits} visits</div></div>`).join('') : '<div class="empty">No customers found</div>';
        $$('[data-id]', el).forEach((r) => r.addEventListener('click', () => { const c = customers.find((x) => x.id === +r.dataset.id); S.customer = { id: c.id, name: c.name }; saveCart(); renderCart(); close(); }));
      };
      draw();
      $('#cu-q', el).addEventListener('input', draw);
      $('#cu-none', el).addEventListener('click', () => { S.customer = null; saveCart(); renderCart(); close(); });
      $('#cu-add', el).addEventListener('click', async () => {
        try {
          const c = await api('/customers', { method: 'POST', body: { name: $('#cu-name', el).value, phone: $('#cu-phone', el).value, email: $('#cu-email', el).value } });
          S.customer = { id: c.id, name: c.name }; saveCart(); renderCart(); close();
        } catch (e) { toast(e.message, 'error'); }
      });
    },
  });
}

function openPayment() {
  if (!S.cart.length) return;
  if (featOn('feature_shifts') && !S.shift) { toast('Open your shift first', 'error'); go('shift'); return; }
  const t = cartTotals();
  const methods = [['cash', 'Cash'], ['card', 'Card'], ['ewallet', 'E-wallet'], ['other', 'Other']].filter(([k]) => feat('pay_' + k));
  if (!methods.length) return toast('No payment methods are enabled — ask an admin', 'error');
  let method = methods[0][0];
  const m = modal({
    title: 'Payment',
    body: `<div class="stack">
      <div class="big-total"><div class="lbl">Amount due</div><div class="amt">${money(t.total)}</div></div>
      <div class="pay-methods" id="pm">
        ${methods.map(([k, l], i) => `<button data-m="${k}" class="${i === 0 ? 'active' : ''}">${l}</button>`).join('')}
      </div>
      <div id="cash-box" class="stack ${method === 'cash' ? '' : 'hidden'}">
        <label>Cash received<input id="tender" type="number" min="0" step="0.01" /></label>
        <div class="quick" id="quick"></div>
        <div id="change" class="change-box short"><span>Change</span><span>${money(0)}</span></div>
      </div>
      <label>Note (optional)<input id="sale-note" maxlength="200" /></label>
      <div class="form-error" id="pay-err"></div>
    </div>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn primary lg" id="pay-ok">Complete sale</button>`,
    onMount: (el, close) => {
      const tender = $('#tender', el);
      const quicks = [...new Set([t.total, Math.ceil(t.total), Math.ceil(t.total / 5) * 5, Math.ceil(t.total / 10) * 10, Math.ceil(t.total / 50) * 50, Math.ceil(t.total / 100) * 100])].filter((v) => v >= t.total).slice(0, 5);
      $('#quick', el).innerHTML = quicks.map((v, i) => `<button class="btn sm" data-v="${v}">${i === 0 ? 'Exact' : money(v)}</button>`).join('');
      const upd = () => {
        const given = Number(tender.value) || 0;
        const ch = round2(given - t.total);
        const box = $('#change', el);
        box.className = 'change-box' + (ch < 0 ? ' short' : '');
        box.innerHTML = ch < 0 ? `<span>Short by</span><span>${money(-ch)}</span>` : `<span>Change</span><span>${money(ch)}</span>`;
      };
      tender.addEventListener('input', upd);
      $$('#quick button', el).forEach((b) => b.addEventListener('click', () => { tender.value = Number(b.dataset.v).toFixed(2); upd(); }));
      $$('#pm button', el).forEach((b) => b.addEventListener('click', () => {
        method = b.dataset.m;
        $$('#pm button', el).forEach((x) => x.classList.toggle('active', x === b));
        $('#cash-box', el).classList.toggle('hidden', method !== 'cash');
      }));
      tender.value = t.total.toFixed(2); upd();
      tender.select();
      const submit = async () => {
        const btn = $('#pay-ok', el);
        $('#pay-err', el).textContent = '';
        if (method === 'cash' && (Number(tender.value) || 0) + 1e-9 < t.total) { $('#pay-err', el).textContent = 'Cash received is less than the total.'; return; }
        btn.disabled = true; btn.textContent = 'Processing…';
        try {
          const sale = await api('/sales', { method: 'POST', body: {
            items: S.cart.map((l) => ({ product_id: l.product_id, quantity: l.quantity })),
            discount: S.discount.value > 0 ? S.discount : undefined,
            payment_method: method, amount_tendered: Number(tender.value) || 0,
            customer_id: S.customer?.id, note: $('#sale-note', el).value,
          } });
          close();
          resetCart();
          $('.cart')?.classList.remove('open');
          S.products = await api('/products');
          renderProducts(); renderCart();
          showReceipt(sale, true);
        } catch (e) {
          $('#pay-err', el).textContent = e.message;
          btn.disabled = false; btn.textContent = 'Complete sale';
          // refresh stock in case it changed elsewhere
          api('/products').then((p) => { S.products = p; renderProducts(); renderCart(); }).catch(() => {});
        }
      };
      $('#pay-ok', el).addEventListener('click', submit);
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName !== 'BUTTON') { e.preventDefault(); submit(); } });
    },
  });
}

function receiptHTML(s, st = S.settings) {
  const pm = { cash: 'Cash', card: 'Card', ewallet: 'E-wallet', other: 'Other' }[s.payment_method];
  const lines = (t) => esc(t).replace(/\n/g, '<br>');
  const vat = st.tax_status === 'vat';
  // VAT breakdown (VATable / VAT-exempt / VAT) worked out from the sale lines and the discount
  let vatBlock = '';
  if (vat) {
    const ratio = s.subtotal > 0 ? s.discount / s.subtotal : 0;
    const gross = (taxable) => s.items.filter((i) => !!i.taxable === taxable).reduce((a, i) => a + i.line_total, 0) * (1 - ratio);
    const exempt = gross(false);
    const vatable = gross(true) - (st.tax_inclusive === '1' ? s.tax : 0);
    vatBlock = `<hr><div class="r"><span>VATable Sales</span><span>${money(vatable)}</span></div>
      <div class="r"><span>VAT-Exempt Sales</span><span>${money(exempt)}</span></div>
      <div class="r"><span>Zero-Rated Sales</span><span>${money(0)}</span></div>
      <div class="r"><span>VAT (${esc(st.tax_rate)}%)</span><span>${money(s.tax)}</span></div>`;
  }
  const regLine = st.store_tin ? `<div class="c">${st.tax_status === 'vat' ? 'VAT REG ' : st.tax_status === 'nonvat' ? 'NON-VAT REG ' : ''}TIN: ${esc(st.store_tin)}</div>` : (st.tax_status === 'nonvat' ? '<div class="c">NON-VAT REGISTERED</div>' : st.tax_status === 'vat' ? '<div class="c">VAT REGISTERED</div>' : '');
  return `<div class="receipt" id="receipt">
    ${st.store_logo ? `<div class="c"><img class="rc-logo" src="${esc(st.store_logo)}" alt="" /></div>` : ''}
    <h3>${esc(st.store_name)}</h3>
    ${st.store_legal_name && st.store_legal_name !== st.store_name ? `<div class="c">${esc(st.store_legal_name)}</div>` : ''}
    <div class="c">${esc(st.store_address)}${st.store_phone ? `<br>${esc(st.store_phone)}` : ''}</div>
    ${regLine}
    ${st.permit_no ? `<div class="c">Permit No: ${esc(st.permit_no)}</div>` : ''}
    ${st.machine_id ? `<div class="c">POS / Machine ID: ${esc(st.machine_id)}</div>` : ''}
    ${st.receipt_header_extra ? `<div class="c" style="margin-top:4px">${lines(st.receipt_header_extra)}</div>` : ''}
    <hr>
    ${st.receipt_title ? `<div class="c b">${esc(st.receipt_title)}</div>` : ''}
    <div class="r"><span>Invoice No.</span><span>${esc(s.receipt_no)}</span></div>
    <div class="r"><span>Date</span><span>${esc(fmtDT(s.created_at))}</span></div>
    <div class="r"><span>Cashier</span><span>${esc(s.cashier_name)}</span></div>
    ${s.customer_name ? `<div class="r"><span>Sold to</span><span>${esc(s.customer_name)}</span></div>` : ''}
    ${s.customer_name && s.customer_tin ? `<div class="r"><span>Customer TIN</span><span>${esc(s.customer_tin)}</span></div>` : ''}
    ${s.customer_name && s.customer_address ? `<div class="r"><span>Address</span><span style="text-align:right">${esc(s.customer_address)}</span></div>` : ''}
    <hr>
    ${s.items.map((i) => `<div class="it"><div>${esc(i.name)}</div><div class="r l2"><span>${i.quantity} × ${money(i.unit_price)}</span><span>${money(i.line_total)}</span></div></div>`).join('')}
    <hr>
    <div class="r"><span>Subtotal</span><span>${money(s.subtotal)}</span></div>
    ${s.discount > 0 ? `<div class="r"><span>Discount</span><span>−${money(s.discount)}</span></div>` : ''}
    ${vat ? '' : `<div class="r"><span>Tax${st.tax_inclusive === '1' ? ' (incl.)' : ''}</span><span>${money(s.tax)}</span></div>`}
    <div class="r b"><span>TOTAL</span><span>${money(s.total)}</span></div>
    ${vatBlock}
    <hr>
    <div class="r"><span>${pm}</span><span>${money(s.amount_tendered)}</span></div>
    ${s.payment_method === 'cash' ? `<div class="r"><span>Change</span><span>${money(s.change_due)}</span></div>` : ''}
    ${s.status === 'refunded' ? `<div class="stamp">REFUNDED</div>` : ''}
    ${s.note ? `<div>Note: ${esc(s.note)}</div>` : ''}
    <hr>
    <div class="c">${esc(st.receipt_footer)}</div>
    ${st.receipt_footer_extra ? `<div class="c" style="margin-top:6px">${lines(st.receipt_footer_extra)}</div>` : ''}
  </div>`;
}

function showReceipt(sale, justPaid = false, onChange) {
  modal({
    title: justPaid ? '✓ Sale complete' : `Receipt ${sale.receipt_no}`,
    size: '',
    body: `${receiptHTML(sale)}${sale.status === 'refunded' ? `<p class="muted center no-print" style="margin-top:10px">Refunded ${esc(fmtDT(sale.refunded_at))} by ${esc(sale.refunded_by_name || '')} — ${esc(sale.refund_reason || '')}</p>` : ''}`,
    footer: `${!justPaid && has('refund') && sale.status === 'completed' ? '<button class="btn danger" id="rc-refund">Refund sale</button><span class="spacer"></span>' : ''}
             <button class="btn" data-close>${justPaid ? 'New sale' : 'Close'}</button><button class="btn primary" id="rc-print">Print</button>`,
    onMount: (el, close) => {
      $('#rc-print', el).addEventListener('click', () => window.print());
      const rf = $('#rc-refund', el);
      if (rf) rf.addEventListener('click', () => {
        modal({
          title: `Refund ${sale.receipt_no}`, size: 'narrow',
          body: `<p style="margin-top:0">This returns <b>${money(sale.total)}</b> to the customer and restocks all items.</p><label>Reason<input id="rf-reason" placeholder="e.g. Damaged item" /></label>`,
          footer: `<button class="btn" data-close>Cancel</button><button class="btn danger" id="rf-ok">Refund</button>`,
          onMount: (el2, close2) => $('#rf-ok', el2).addEventListener('click', async () => {
            try {
              await api(`/sales/${sale.id}/refund`, { method: 'POST', body: { reason: $('#rf-reason', el2).value } });
              toast('Sale refunded and stock restored', 'ok');
              close2(); close();
              S.products = await api('/products');
              onChange && onChange();
            } catch (e) { toast(e.message, 'error'); }
          }),
        });
      });
    },
  });
}

// ======================= INVENTORY =======================
async function viewInventory(root) {
  let filter = { q: '', cat: '', low: false, inactive: false };
  root.innerHTML = `
    <div class="page-h"><h1>Inventory</h1><span class="spacer"></span>
      <button class="btn" id="inv-cats">Categories</button>
<button class="btn" id="inv-moves">Stock log</button>
      <button class="btn" id="inv-export">Export CSV</button>
      ${canScan() ? '<button class="btn" id="inv-scan">📷 Scan to add</button>' : ''}
      <button class="btn primary" id="inv-new">+ New product</button></div>
    <div class="row" style="margin-bottom:12px;justify-content:flex-start">
      <button class="btn primary" id="tab-products">📦 Products</button>
      <button class="btn" id="tab-report">📊 Missing / sold / stock report</button></div>
    <div id="inv-reportpane" class="hidden"></div>
    <div class="card" id="inv-productspane">
      <div class="toolbar">
        <input id="inv-q" class="grow" type="search" placeholder="Search name, SKU, barcode…" />
        <select id="inv-cat"></select>
        <label class="check"><input type="checkbox" id="inv-low" /> Low stock only</label>
        <label class="check"><input type="checkbox" id="inv-inactive" /> Show archived</label>
      </div>
      <div class="table-wrap"><table><thead><tr>
        <th>Product</th><th>SKU</th><th>Category</th><th class="num">Price</th><th class="num">Cost</th><th class="num">Stock</th><th>Status</th><th></th>
      </tr></thead><tbody id="inv-body"></tbody></table></div>
    </div>`;

  const fill = () => {
    $('#inv-cat').innerHTML = '<option value="">All categories</option>' + S.categories.map((c) => `<option value="${c.id}" ${String(filter.cat) === String(c.id) ? 'selected' : ''}>${esc(c.name)}</option>`).join('');
  };
  fill();

  const load = async () => {
    const qs = new URLSearchParams({ active: filter.inactive ? 'all' : '1' });
    if (filter.q) qs.set('q', filter.q);
    if (filter.cat) qs.set('category', filter.cat);
    if (filter.low) qs.set('low', '1');
    const list = await api(`/products?${qs}`);
    $('#inv-body').innerHTML = list.length ? list.map((p) => {
      const stockBadge = p.stock <= 0 ? '<span class="badge danger">Out</span>' : p.stock <= p.low_stock_threshold ? '<span class="badge warn">Low</span>' : '<span class="badge ok">OK</span>';
      return `<tr>
        <td><b>${esc(p.name)}</b>${p.barcode ? `<div class="muted" style="font-size:12px">${esc(p.barcode)}</div>` : ''}</td>
        <td>${esc(p.sku)}</td>
        <td>${p.category_name ? `<span class="dot" style="background:${esc(p.category_color)}"></span>${esc(p.category_name)}` : '<span class="muted">—</span>'}</td>
        <td class="num">${money(p.price)}</td><td class="num">${money(p.cost)}</td>
        <td class="num"><b style="color:${p.stock <= 0 ? 'var(--danger)' : p.stock <= p.low_stock_threshold ? 'var(--warn)' : 'inherit'}">${p.stock}</b></td>
        <td>${p.active ? stockBadge : '<span class="badge">Archived</span>'}</td>
        <td class="right" style="white-space:nowrap">
          <button class="btn sm" data-adj="${p.id}">Stock</button>
          <button class="btn sm" data-edit="${p.id}">Edit</button>
          <button class="btn sm ghost" data-del="${p.id}" title="Delete">🗑</button></td></tr>`;
    }).join('') : '<tr><td colspan="8" class="empty">No products found.</td></tr>';
    const byId = Object.fromEntries(list.map((p) => [p.id, p]));
    $$('[data-edit]').forEach((b) => b.addEventListener('click', () => productForm(byId[b.dataset.edit], reload)));
    $$('[data-adj]').forEach((b) => b.addEventListener('click', () => adjustStock(byId[b.dataset.adj], reload)));
    $$('[data-del]').forEach((b) => b.addEventListener('click', async () => {
      const p = byId[b.dataset.del];
      if (!(await confirmBox(`Delete "${p.name}"? Products with sales history are archived instead.`, 'Delete', true))) return;
      try { const r = await api(`/products/${p.id}`, { method: 'DELETE' }); toast(r.archived ? 'Product archived (has sales history)' : 'Product deleted', 'ok'); reload(); } catch (e) { toast(e.message, 'error'); }
    }));
  };
  const reload = async () => { S.products = await api('/products'); S.categories = await api('/categories'); fill(); await load(); };
  await load();

  let t;
  $('#inv-q').addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => { filter.q = e.target.value; load(); }, 200); });
  $('#inv-cat').addEventListener('change', (e) => { filter.cat = e.target.value; load(); });
  $('#inv-low').addEventListener('change', (e) => { filter.low = e.target.checked; load(); });
  $('#inv-inactive').addEventListener('change', (e) => { filter.inactive = e.target.checked; load(); });
  $('#inv-new').addEventListener('click', () => productForm(null, reload));

  // find by exact barcode/SKU: existing -> receive stock, unknown -> new product form with the barcode filled in
  const scanToAdd = async (code, say) => {
    const list = await api(`/products?active=all&q=${encodeURIComponent(code)}`);
    const hit = list.find((x) => x.barcode === code || x.sku.toLowerCase() === code.toLowerCase());
    if (hit) { toast(`"${hit.name}" already exists — add stock below`, 'ok'); adjustStock(hit, reload); }
    else productForm(null, reload, { barcode: code });
  };
  $('#inv-scan')?.addEventListener('click', () => openScanner({ title: 'Scan item to add', onCode: (code) => scanToAdd(code) }));
  $('#inv-q').addEventListener('keydown', (e) => {
    const v = e.target.value.trim();
    if (e.key === 'Enter' && /^\d{6,}$/.test(v)) {
      clearTimeout(t);
      api(`/products?active=all&q=${encodeURIComponent(v)}`).then((list) => { if (!list.some((x) => x.barcode === v)) scanToAdd(v); }).catch(() => {});
    }
  });
  $('#inv-cats').addEventListener('click', () => categoriesModal(reload));
  $('#inv-moves').addEventListener('click', stockLog);
  let reportLoaded = false;
  const showTab = (name) => {
    const rep = name === 'report';
    $('#inv-productspane').classList.toggle('hidden', rep);
    $('#inv-reportpane').classList.toggle('hidden', !rep);
    $('#tab-products').classList.toggle('primary', !rep);
    $('#tab-report').classList.toggle('primary', rep);
    if (rep && !reportLoaded) { reportLoaded = true; inventoryReportInto($('#inv-reportpane')); }
  };
  $('#tab-products').addEventListener('click', () => showTab('products'));
  $('#tab-report').addEventListener('click', () => showTab('report'));
  $('#inv-export').addEventListener('click', () => download('/reports/export/inventory.csv', 'inventory.csv'));
}

function productForm(p, done, prefill = {}) {
  const isNew = !p;
  modal({
    title: isNew ? 'New product' : `Edit ${p.name}`, size: 'wide',
    body: `<form id="pf" class="stack">
      <div class="grid2"><label>Name *<input name="name" required value="${esc(p?.name)}" /></label>
        <label>Category<select name="category_id"><option value="">— None —</option>${S.categories.map((c) => `<option value="${c.id}" ${p?.category_id === c.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></label></div>
      <div class="grid2"><label>SKU *<input name="sku" required value="${esc(p?.sku)}" /></label>
        <label>Barcode<div class="row"><input name="barcode" value="${esc(p ? p.barcode : prefill.barcode)}" />${canScan() ? '<button type="button" class="btn" id="pf-scan" title="Scan with camera">📷</button>' : ''}</div></label></div>
      <div class="grid3"><label>Price *<input name="price" type="number" min="0" step="0.01" required value="${p?.price ?? ''}" /></label>
        <label>Cost<input name="cost" type="number" min="0" step="0.01" value="${p?.cost ?? 0}" /></label>
        <label>Low-stock alert at<input name="low_stock_threshold" type="number" min="0" value="${p?.low_stock_threshold ?? 5}" /></label></div>
      ${isNew ? `<label>Opening stock<input name="stock" type="number" min="0" step="1" value="0" /></label>` : ''}
      <div class="row wrap"><label class="check"><input type="checkbox" name="taxable" ${p ? (p.taxable ? 'checked' : '') : 'checked'} /> Taxable</label>
        ${isNew ? '' : `<label class="check"><input type="checkbox" name="active" ${p.active ? 'checked' : ''} /> Active (sellable)</label>`}</div>
      <div class="form-error" id="pf-err"></div>
    </form>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="pf-save">${isNew ? 'Create product' : 'Save changes'}</button>`,
    onMount: (el, close) => {
      const save = async () => {
        const f = $('#pf', el);
        if (!f.reportValidity()) return;
        const d = Object.fromEntries(new FormData(f));
        const body = { ...d, taxable: f.taxable.checked, ...(f.active ? { active: f.active.checked } : {}) };
        try {
          await api(isNew ? '/products' : `/products/${p.id}`, { method: isNew ? 'POST' : 'PUT', body });
          toast(isNew ? 'Product created' : 'Product updated', 'ok');
          close(); done();
        } catch (e) { $('#pf-err', el).textContent = e.message; }
      };
      // USB scanners end with Enter: don't submit the form, move on to the name field
      $('#pf', el).barcode.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); $('#pf', el).name.focus(); } });
      if (isNew && prefill.barcode) setTimeout(() => $('#pf', el).name.focus(), 60);
      $('#pf-scan', el)?.addEventListener('click', () => openScanner({
        title: 'Scan product barcode',
        onCode: (code) => { $('#pf', el).barcode.value = code; },
      }));
      $('#pf-save', el).addEventListener('click', save);
      $('#pf', el).addEventListener('submit', (e) => { e.preventDefault(); save(); });
    },
  });
}

// kinds of stock change. mode: 'add' / 'remove' = type a plain positive quantity, 'count' = type what is on the shelf, 'signed' = + or -
const ADJ_TYPES = [
  { id: 'received', label: 'Received / restock', mode: 'add', badge: 'ok' },
  { id: 'theft', label: 'Theft', mode: 'remove', badge: 'danger', note: true },
  { id: 'damage', label: 'Damaged / expired', mode: 'remove', badge: 'warn', note: true },
  { id: 'loss', label: 'Lost / missing', mode: 'remove', badge: 'danger', note: true },
  { id: 'count_correction', label: 'Stock count correction', mode: 'count', badge: 'primary' },
  { id: 'other', label: 'Other (+ or −)', mode: 'signed', badge: '' },
];
const MOVE_LABEL = { sale: ['Sold', 'primary'], refund: ['Refund returned', 'ok'], initial: ['Opening stock', 'ok'], received: ['Received', 'ok'], theft: ['Theft', 'danger'], damage: ['Damaged', 'warn'], loss: ['Lost / missing', 'danger'], count_correction: ['Count correction', 'primary'], other: ['Other', ''] };
const moveBadge = (t) => { const m = MOVE_LABEL[t] || [t, '']; return `<span class="badge ${m[1]}">${esc(m[0])}</span>`; };

function adjustStock(p, done, startType = 'received') {
  modal({
    title: `Adjust stock — ${p.name}`, size: 'narrow',
    body: `<div class="stack"><div>Current stock: <b>${p.stock}</b></div>
      <label>What happened?<select id="ad-t">${ADJ_TYPES.map((t) => `<option value="${t.id}" ${t.id === startType ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}</select></label>
      <label><span id="ad-nl">Quantity</span><input id="ad-n" type="number" step="1" /></label>
      <div class="muted" id="ad-prev" style="margin-top:-6px"></div>
      <label><span id="ad-notel">Note</span><textarea id="ad-note" rows="2" maxlength="300"></textarea></label>
      <div class="form-error" id="ad-err"></div></div>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="ad-ok">Apply</button>`,
    onMount: (el, close) => {
      const type = () => ADJ_TYPES.find((t) => t.id === $('#ad-t', el).value);
      // turn what the person typed into the signed change the server expects
      const change = () => {
        const t = type(), v = Number($('#ad-n', el).value);
        if (!Number.isFinite(v) || $('#ad-n', el).value === '') return 0;
        if (t.mode === 'add') return Math.abs(v);
        if (t.mode === 'remove') return -Math.abs(v);
        if (t.mode === 'count') return v - p.stock;
        return v;
      };
      const refresh = () => {
        const t = type(), n = $('#ad-n', el);
        $('#ad-nl', el).textContent = { add: 'Quantity received', remove: 'Quantity ' + (t.id === 'theft' ? 'stolen' : t.id === 'damage' ? 'damaged / expired' : 'lost'), count: 'Counted on the shelf', signed: 'Change (use − to remove)' }[t.mode];
        n.min = t.mode === 'signed' ? '' : '0';
        n.placeholder = t.mode === 'count' ? String(p.stock) : t.mode === 'signed' ? 'e.g. 12 or -3' : 'e.g. 3';
        $('#ad-notel', el).textContent = t.note ? 'Note (required: what happened?)' : 'Note (optional)';
        $('#ad-note', el).placeholder = t.id === 'theft' ? 'e.g. shoplifting seen on camera, reported to manager' : t.id === 'damage' ? 'e.g. dropped carton, expired 12/10' : t.id === 'loss' ? 'e.g. missing at stock count, cause unknown' : '';
        const c = change();
        $('#ad-prev', el).innerHTML = c ? `Stock will go from <b>${p.stock}</b> to <b style="color:${p.stock + c < 0 ? 'var(--danger)' : 'inherit'}">${p.stock + c}</b> (${c > 0 ? '+' : ''}${c})` : '';
      };
      $('#ad-t', el).addEventListener('change', () => { $('#ad-n', el).value = ''; refresh(); });
      $('#ad-n', el).addEventListener('input', refresh);
      refresh();
      $('#ad-ok', el).addEventListener('click', async () => {
        const t = type(), c = change();
        if (!c) { $('#ad-err', el).textContent = t.mode === 'count' ? 'Counted quantity matches the system: nothing to change' : 'Enter a quantity'; return; }
        try {
          await api(`/products/${p.id}/adjust-stock`, { method: 'POST', body: { type: t.id, change: c, note: $('#ad-note', el).value } });
          toast('Stock updated', 'ok'); close(); done();
        } catch (e) { $('#ad-err', el).textContent = e.message; }
      });
    },
  });
}

async function stockLog() {
  const f = { type: '', from: '', to: '' };
  modal({
    title: 'Stock log', size: 'xwide',
    body: `<div class="toolbar" style="padding:0 0 12px;border:0">
        <select id="sl-type"><option value="">All movements</option><option value="shrinkage">Theft + damage + loss</option>
          ${Object.entries(MOVE_LABEL).map(([k, v]) => `<option value="${k}">${esc(v[0])}</option>`).join('')}</select>
        <label class="check">From <input type="date" id="sl-from" /></label><label class="check">To <input type="date" id="sl-to" /></label>
        <span class="muted" id="sl-count"></span></div>
      <div class="table-wrap" style="max-height:60vh"><table><thead><tr><th>When</th><th>Product</th><th>Type</th><th class="num">Change</th><th class="num">Value</th><th>Note / ref</th><th>By</th></tr></thead><tbody id="sl-body"></tbody></table></div>`,
    onMount: (el) => {
      const load = async () => {
        const qs = new URLSearchParams({ limit: '500' });
        for (const k of ['type', 'from', 'to']) if (f[k]) qs.set(k, f[k]);
        let rows = [];
        try { rows = await api(`/stock-movements?${qs}`); } catch (e) { return toast(e.message, 'error'); }
        $('#sl-count', el).textContent = `${rows.length}${rows.length === 500 ? '+' : ''} shown`;
        $('#sl-body', el).innerHTML = rows.map((r) => `<tr><td>${esc(fmtDT(r.created_at))}</td><td>${esc(r.product_name)}<div class="muted" style="font-size:12px">${esc(r.sku)}</div></td><td>${moveBadge(r.type)}</td>
          <td class="num"><b style="color:${r.change < 0 ? 'var(--danger)' : 'var(--ok)'}">${r.change > 0 ? '+' : ''}${r.change}</b></td>
          <td class="num">${['theft', 'damage', 'loss'].includes(r.type) ? money(r.value) : ''}</td>
          <td>${esc(r.note || r.ref || (r.type === 'other' ? r.reason : ''))}</td><td>${esc(r.user_name || '')}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">Nothing found.</td></tr>';
      };
      $('#sl-type', el).addEventListener('change', (e) => { f.type = e.target.value; load(); });
      $('#sl-from', el).addEventListener('change', (e) => { f.from = e.target.value; load(); });
      $('#sl-to', el).addEventListener('change', (e) => { f.to = e.target.value; load(); });
      load();
    },
  });
}

// Full inventory report (shown inside the Inventory page): what came in, what went out (sold) and what went missing, per product.
function inventoryReportInto(host) {
  const f = { from: isoDate(new Date(new Date().getFullYear(), new Date().getMonth(), 1)), to: today(), category: '', hideIdle: true, missingOnly: false };
  host.innerHTML = `<div class="card"><div class="toolbar">
      <span class="presets" style="display:flex;gap:6px;flex-wrap:wrap">${[['today', 'Today'], ['7d', 'Last 7 days'], ['month', 'This month'], ['year', 'This year'], ['all', 'All time']].map(([k, l]) => `<button class="btn sm" data-pre="${k}">${l}</button>`).join('')}</span>
      <label class="check">From <input type="date" id="ir-from" value="${f.from}" /></label>
      <label class="check">To <input type="date" id="ir-to" value="${f.to}" /></label>
      <select id="ir-cat"><option value="">All categories</option>${S.categories.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>
      <label class="check"><input type="checkbox" id="ir-idle" checked /> Hide items with no movement</label>
      <label class="check"><input type="checkbox" id="ir-miss" /> Only items with theft / damage / loss</label>
      <span class="spacer"></span><button class="btn" id="ir-csv">Export CSV</button></div>
    <div class="card-b"><div id="ir-err" class="form-error"></div><div id="ir-kpis" class="kpis"></div>
      <div class="table-wrap"><table><thead><tr><th>Product</th><th>Category</th><th class="num">Opening</th><th class="num">Received</th><th class="num">Returned</th><th class="num">Sold</th>
        <th class="num">Theft</th><th class="num">Damaged</th><th class="num">Lost / missing</th><th class="num">Other adj.</th><th class="num">Closing</th><th class="num">Loss value</th></tr></thead>
        <tbody id="ir-body"><tr><td colspan="12" class="empty">Loading…</td></tr></tbody><tfoot id="ir-foot"></tfoot></table></div>
      <p class="muted" style="font-size:12px;margin:10px 0 0">Opening + received + returned − sold − theft − damaged − lost ± other adjustments = closing. Loss value uses the product cost when it was recorded.</p></div></div>
    <div class="card" style="margin-top:14px"><div class="card-h"><h2>Missing-stock records (theft, damage, loss)</h2></div>
      <div class="table-wrap"><table><thead><tr><th>When</th><th>Product</th><th>Type</th><th class="num">Qty</th><th class="num">Value</th><th>Note</th><th>Recorded by</th></tr></thead><tbody id="ir-inc"></tbody></table></div></div>`;
  const qs = () => { const q = new URLSearchParams({ from: f.from, to: f.to }); if (f.category) q.set('category', f.category); if (f.hideIdle) q.set('hide_idle', '1'); return q; };
  const n = (v) => (v ? v : '<span class="muted">·</span>');
  const load = async () => {
    $('#ir-err', host).textContent = '';
    let r, inc;
    try {
      [r, inc] = await Promise.all([api(`/reports/inventory?${qs()}`), api(`/stock-movements?${new URLSearchParams({ type: 'shrinkage', from: f.from, to: f.to, limit: '500' })}`)]);
    } catch (e) {
      $('#ir-err', host).textContent = `Could not load the report: ${e.message}. If you just updated the files, restart the POS server and reload this page (Ctrl+F5).`;
      $('#ir-body', host).innerHTML = '<tr><td colspan="12" class="empty">Report unavailable.</td></tr>';
      return;
    }
    const rows = r.rows.filter((x) => !f.missingOnly || x.theft + x.damage + x.loss > 0);
    const t = rows.reduce((a, x) => { for (const k of ['opening', 'received', 'returned', 'sold', 'theft', 'damage', 'loss', 'adjusted', 'closing', 'closing_value', 'shrink_value']) a[k] = (a[k] || 0) + x[k]; return a; }, {});
    const missing = (t.theft || 0) + (t.damage || 0) + (t.loss || 0);
    $('#ir-kpis', host).innerHTML = `
      <div class="card kpi"><div class="k">Units sold</div><div class="v">${t.sold || 0}</div><div class="s">${t.received || 0} received · ${t.returned || 0} returned</div></div>
      <div class="card kpi"><div class="k">Missing units</div><div class="v" style="color:${missing ? 'var(--danger)' : 'inherit'}">${missing}</div><div class="s">theft ${t.theft || 0} · damaged ${t.damage || 0} · lost ${t.loss || 0}</div></div>
      <div class="card kpi"><div class="k">Loss value (cost)</div><div class="v" style="color:${t.shrink_value ? 'var(--danger)' : 'inherit'}">${money(t.shrink_value)}</div><div class="s">theft + damage + loss</div></div>
      <div class="card kpi"><div class="k">Stock on hand</div><div class="v">${t.closing || 0}</div><div class="s">${money(t.closing_value)} at cost</div></div>`;
    $('#ir-body', host).innerHTML = rows.map((x) => `<tr><td><b>${esc(x.name)}</b><div class="muted" style="font-size:12px">${esc(x.sku)}</div></td><td>${esc(x.category)}</td>
      <td class="num">${x.opening}</td><td class="num">${n(x.received)}</td><td class="num">${n(x.returned)}</td><td class="num">${n(x.sold)}</td>
      <td class="num" style="color:var(--danger)">${n(x.theft)}</td><td class="num" style="color:var(--warn)">${n(x.damage)}</td><td class="num" style="color:var(--danger)">${n(x.loss)}</td>
      <td class="num">${x.adjusted ? (x.adjusted > 0 ? '+' : '') + x.adjusted : '<span class="muted">·</span>'}</td><td class="num"><b>${x.closing}</b></td><td class="num">${x.shrink_value ? money(x.shrink_value) : '<span class="muted">·</span>'}</td></tr>`).join('')
      || '<tr><td colspan="12" class="empty">No stock movement in this period. Try “All time”, or untick “Hide items with no movement”.</td></tr>';
    $('#ir-foot', host).innerHTML = rows.length ? `<tr style="font-weight:800;background:var(--surface-2)"><td colspan="2">Total</td><td class="num">${t.opening}</td><td class="num">${t.received}</td><td class="num">${t.returned}</td><td class="num">${t.sold}</td>
      <td class="num">${t.theft}</td><td class="num">${t.damage}</td><td class="num">${t.loss}</td><td class="num">${t.adjusted > 0 ? '+' : ''}${t.adjusted}</td><td class="num">${t.closing}</td><td class="num">${money(t.shrink_value)}</td></tr>` : '';
    $('#ir-inc', host).innerHTML = inc.map((x) => `<tr><td>${esc(fmtDT(x.created_at))}</td><td>${esc(x.product_name)}</td><td>${moveBadge(x.type)}</td><td class="num">${Math.abs(x.change)}</td><td class="num">${money(x.value)}</td><td>${esc(x.note || x.reason)}</td><td>${esc(x.user_name || '')}</td></tr>`).join('')
      || '<tr><td colspan="7" class="empty">No theft, damage or loss recorded in this period.</td></tr>';
  };
  const setRange = (from, to) => { f.from = from; f.to = to; $('#ir-from', host).value = from; $('#ir-to', host).value = to; load(); };
  $$('[data-pre]', host).forEach((b) => b.addEventListener('click', () => {
    const d = new Date(), k = b.dataset.pre;
    if (k === 'today') setRange(today(), today());
    else if (k === '7d') setRange(isoDate(new Date(d.getFullYear(), d.getMonth(), d.getDate() - 6)), today());
    else if (k === 'month') setRange(isoDate(new Date(d.getFullYear(), d.getMonth(), 1)), today());
    else if (k === 'year') setRange(isoDate(new Date(d.getFullYear(), 0, 1)), today());
    else setRange('2000-01-01', today());
  }));
  $('#ir-from', host).addEventListener('change', (e) => { f.from = e.target.value || f.from; load(); });
  $('#ir-to', host).addEventListener('change', (e) => { f.to = e.target.value || f.to; load(); });
  $('#ir-cat', host).addEventListener('change', (e) => { f.category = e.target.value; load(); });
  $('#ir-idle', host).addEventListener('change', (e) => { f.hideIdle = e.target.checked; load(); });
  $('#ir-miss', host).addEventListener('change', (e) => { f.missingOnly = e.target.checked; load(); });
  $('#ir-csv', host).addEventListener('click', () => download(`/reports/export/inventory-movement.csv?${qs()}`, `inventory-movement_${f.from}_to_${f.to}.csv`));
  load();
}

function categoriesModal(done) {
  const m = modal({
    title: 'Categories', size: '',
    body: `<div id="cat-list" class="stack" style="gap:8px"></div>
      <hr style="border:0;border-top:1px solid var(--border);margin:14px 0">
      <div class="row"><input id="cat-name" placeholder="New category name" /><input id="cat-color" type="color" value="#0f766e" style="width:50px;padding:2px" /><button class="btn primary" id="cat-add">Add</button></div>`,
    onClose: done,
    onMount: (el) => {
      const draw = async () => {
        S.categories = await api('/categories');
        $('#cat-list', el).innerHTML = S.categories.map((c) => `<div class="row" data-id="${c.id}">
          <input type="color" value="${esc(c.color)}" data-color style="width:44px;padding:2px" />
          <input value="${esc(c.name)}" data-name /><span class="muted" style="white-space:nowrap">${c.product_count} items</span>
          <button class="btn sm" data-save>Save</button><button class="btn sm ghost" data-del>🗑</button></div>`).join('') || '<div class="empty">No categories</div>';
        $$('[data-id]', el).forEach((r) => {
          const id = r.dataset.id;
          $('[data-save]', r).addEventListener('click', async () => { try { await api(`/categories/${id}`, { method: 'PUT', body: { name: $('[data-name]', r).value, color: $('[data-color]', r).value } }); toast('Saved', 'ok'); draw(); } catch (e) { toast(e.message, 'error'); } });
          $('[data-del]', r).addEventListener('click', async () => { if (await confirmBox('Delete this category? Its products become uncategorized.', 'Delete', true)) { try { await api(`/categories/${id}`, { method: 'DELETE' }); draw(); } catch (e) { toast(e.message, 'error'); } } });
        });
      };
      draw();
      $('#cat-add', el).addEventListener('click', async () => {
        try { await api('/categories', { method: 'POST', body: { name: $('#cat-name', el).value, color: $('#cat-color', el).value } }); $('#cat-name', el).value = ''; draw(); } catch (e) { toast(e.message, 'error'); }
      });
    },
  });
}

// ======================= SALES =======================
async function viewSales(root) {
  const f = { from: today(), to: today(), status: '', q: '' };
  root.innerHTML = `
    <div class="page-h"><h1>Sales history</h1><span class="spacer"></span>${has('reports') ? '<button class="btn" id="sl-export">Export CSV</button>' : ''}</div>
    <div class="card">
      <div class="toolbar">
        <label class="row" style="gap:6px">From <input type="date" id="sl-from" value="${f.from}" /></label>
        <label class="row" style="gap:6px">To <input type="date" id="sl-to" value="${f.to}" /></label>
        <select id="sl-status"><option value="">All statuses</option><option value="completed">Completed</option><option value="refunded">Refunded</option></select>
        <input id="sl-q" class="grow" type="search" placeholder="Receipt # or customer…" />
        <span id="sl-sum" class="muted"></span>
      </div>
      <div class="table-wrap"><table><thead><tr><th>Receipt</th><th>Date</th><th>Cashier</th><th>Customer</th><th class="num">Items</th><th>Payment</th><th class="num">Total</th><th>Status</th></tr></thead><tbody id="sl-body"></tbody></table></div>
    </div>`;
  const load = async () => {
    const qs = new URLSearchParams();
    for (const k of ['from', 'to', 'status', 'q']) if (f[k]) qs.set(k, f[k]);
    const list = await api(`/sales?${qs}`);
    const rev = list.filter((s) => s.status === 'completed').reduce((a, s) => a + s.total, 0);
    $('#sl-sum').textContent = `${list.length} sales · ${money(rev)} net`;
    $('#sl-body').innerHTML = list.length ? list.map((s) => `<tr class="clickable" data-id="${s.id}">
      <td><b>${esc(s.receipt_no)}</b></td><td>${esc(fmtDT(s.created_at))}</td><td>${esc(s.cashier_name)}</td><td>${esc(s.customer_name || '—')}</td>
      <td class="num">${s.item_count}</td><td>${esc(s.payment_method)}</td><td class="num"><b>${money(s.total)}</b></td>
      <td>${s.status === 'refunded' ? '<span class="badge danger">Refunded</span>' : '<span class="badge ok">Completed</span>'}</td></tr>`).join('')
      : '<tr><td colspan="8" class="empty">No sales in this period.</td></tr>';
    $$('#sl-body tr[data-id]').forEach((r) => r.addEventListener('click', async () => {
      try { const sale = await api(`/sales/${r.dataset.id}`); showReceipt(sale, false, load); } catch (e) { toast(e.message, 'error'); }
    }));
  };
  $('#sl-from').addEventListener('change', (e) => { f.from = e.target.value; load(); });
  $('#sl-to').addEventListener('change', (e) => { f.to = e.target.value; load(); });
  $('#sl-status').addEventListener('change', (e) => { f.status = e.target.value; load(); });
  let t; $('#sl-q').addEventListener('input', (e) => { clearTimeout(t); t = setTimeout(() => { f.q = e.target.value; load(); }, 250); });
  const ex = $('#sl-export'); if (ex) ex.addEventListener('click', () => download(`/reports/export/sales.csv?from=${f.from}&to=${f.to}`, `sales_${f.from}_to_${f.to}.csv`));
  await load();
}

// ======================= CUSTOMERS =======================
async function viewCustomers(root) {
  root.innerHTML = `
    <div class="page-h"><h1>Customers</h1><span class="spacer"></span><button class="btn primary" id="cu-new">+ New customer</button></div>
    <div class="card"><div class="toolbar"><input id="cu-search" class="grow" type="search" placeholder="Search customers…" /></div>
    <div class="table-wrap"><table><thead><tr><th>Name</th><th>Phone</th><th>Email</th><th class="num">Visits</th><th class="num">Total spent</th><th></th></tr></thead><tbody id="cu-body"></tbody></table></div></div>`;
  const load = async () => {
    const list = await api(`/customers?q=${encodeURIComponent($('#cu-search').value)}`);
    $('#cu-body').innerHTML = list.length ? list.map((c) => `<tr><td><b>${esc(c.name)}</b>${c.notes ? `<div class="muted" style="font-size:12px">${esc(c.notes)}</div>` : ''}</td><td>${esc(c.phone)}</td><td>${esc(c.email)}</td><td class="num">${c.visits}</td><td class="num">${money(c.spent)}</td>
      <td class="right">${has('customers_edit') ? `<button class="btn sm" data-edit="${c.id}">Edit</button> <button class="btn sm ghost" data-del="${c.id}">🗑</button>` : ''}</td></tr>`).join('') : '<tr><td colspan="6" class="empty">No customers yet.</td></tr>';
    const by = Object.fromEntries(list.map((c) => [c.id, c]));
    $$('[data-edit]').forEach((b) => b.addEventListener('click', () => customerForm(by[b.dataset.edit], load)));
    $$('[data-del]').forEach((b) => b.addEventListener('click', async () => { if (await confirmBox(`Delete ${by[b.dataset.del].name}? Past sales are kept.`, 'Delete', true)) { try { await api(`/customers/${b.dataset.del}`, { method: 'DELETE' }); load(); } catch (e) { toast(e.message, 'error'); } } }));
  };
  let t; $('#cu-search').addEventListener('input', () => { clearTimeout(t); t = setTimeout(load, 200); });
  $('#cu-new').addEventListener('click', () => customerForm(null, load));
  await load();
}

function customerForm(c, done) {
  modal({
    title: c ? 'Edit customer' : 'New customer',
    body: `<div class="stack"><label>Name *<input id="cf-name" value="${esc(c?.name)}" /></label>
      <div class="grid2"><label>Phone<input id="cf-phone" value="${esc(c?.phone)}" /></label><label>Email<input id="cf-email" type="email" value="${esc(c?.email)}" /></label></div>
      <div class="grid2"><label>TIN (for invoices)<input id="cf-tin" value="${esc(c?.tin)}" /></label><label>Address<input id="cf-addr" value="${esc(c?.address)}" /></label></div>
      <label>Notes<textarea id="cf-notes" rows="2">${esc(c?.notes)}</textarea></label><div class="form-error" id="cf-err"></div></div>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="cf-ok">Save</button>`,
    onMount: (el, close) => $('#cf-ok', el).addEventListener('click', async () => {
      try {
        await api(c ? `/customers/${c.id}` : '/customers', { method: c ? 'PUT' : 'POST', body: { name: $('#cf-name', el).value, phone: $('#cf-phone', el).value, email: $('#cf-email', el).value, tin: $('#cf-tin', el).value, address: $('#cf-addr', el).value, notes: $('#cf-notes', el).value } });
        toast('Saved', 'ok'); close(); done();
      } catch (e) { $('#cf-err', el).textContent = e.message; }
    }),
  });
}

// ======================= REPORTS =======================
async function viewReports(root) {
  const range = { from: today(), to: today() };
  const presets = () => {
    const d = new Date(); const y = new Date(); y.setDate(d.getDate() - 1);
    const w = new Date(); w.setDate(d.getDate() - 6); const m = new Date(d.getFullYear(), d.getMonth(), 1);
    return { today: [today(), today()], yesterday: [isoDate(y), isoDate(y)], '7d': [isoDate(w), today()], month: [isoDate(m), today()] };
  };
  root.innerHTML = `
    <div class="page-h"><h1>Reports</h1><span class="spacer"></span>
      <div class="row wrap">
        <button class="btn sm" data-p="today">Today</button><button class="btn sm" data-p="yesterday">Yesterday</button>
        <button class="btn sm" data-p="7d">Last 7 days</button><button class="btn sm" data-p="month">This month</button>
        <input type="date" id="rp-from" style="width:auto" value="${range.from}" /><span class="muted">to</span><input type="date" id="rp-to" style="width:auto" value="${range.to}" />
        <button class="btn sm" id="rp-csv">Export sales CSV</button></div></div>
    <div id="rp-body"><div class="empty">Loading…</div></div>`;

  const load = async () => {
    const r = await api(`/reports/summary?from=${range.from}&to=${range.to}`);
    const t = r.totals;
    const maxD = Math.max(1, ...r.daily.map((d) => d.total));
    const maxH = Math.max(1, ...r.hourly.map((d) => d.total));
    const maxP = Math.max(1, ...r.topProducts.map((d) => d.revenue));
    const maxC = Math.max(1, ...r.byCategory.map((d) => d.revenue));
    const hbars = (rows, nameKey, valKey, max, fmt = money) => rows.length ? rows.map((x) => `<div class="hbar"><span class="nm" title="${esc(x[nameKey])}">${esc(x[nameKey])}</span><div class="track"><div class="fill" style="width:${(x[valKey] / max) * 100}%"></div></div><span class="val">${fmt(x[valKey])}</span></div>`).join('') : '<div class="empty">No data</div>';
    $('#rp-body').innerHTML = `
      <div class="kpis">
        <div class="card kpi"><div class="k">Revenue</div><div class="v">${money(t.revenue)}</div><div class="s">${t.sales_count} sales · avg ${money(t.avg_sale)}</div></div>
        <div class="card kpi"><div class="k">Gross profit</div><div class="v">${money(t.gross_profit)}</div><div class="s">after tax &amp; cost of goods</div></div>
        <div class="card kpi"><div class="k">Units sold</div><div class="v">${t.units}</div><div class="s">${money(t.discounts)} in discounts</div></div>
        <div class="card kpi"><div class="k">Tax collected</div><div class="v">${money(t.tax)}</div><div class="s">&nbsp;</div></div>
        <div class="card kpi"><div class="k">Refunds</div><div class="v">${money(r.refunds.amount)}</div><div class="s">${r.refunds.count} refunded sales</div></div>
        <div class="card kpi"><div class="k">Low / out of stock</div><div class="v">${r.inventory.low_stock || 0} / ${r.inventory.out_of_stock || 0}</div><div class="s">stock value ${money(r.inventory.cost_value)}</div></div>
      </div>
      <div class="rep-grid">
        <div class="card full"><div class="card-h"><h2>Sales by day</h2></div><div class="card-b">${r.daily.length ? `<div class="bars">${r.daily.map((d) => `<div class="bar-col" title="${d.day}: ${money(d.total)} (${d.count} sales)"><span class="bv">${money(d.total).replace(/\.00$/, '')}</span><div class="bar" style="height:${(d.total / maxD) * 140}px"></div><span class="bl">${d.day.slice(5)}</span></div>`).join('')}</div>` : '<div class="empty">No sales in range</div>'}</div></div>
        <div class="card"><div class="card-h"><h2>Top products</h2></div><div class="card-b">${hbars(r.topProducts, 'name', 'revenue', maxP)}</div></div>
        <div class="card"><div class="card-h"><h2>By category</h2></div><div class="card-b">${hbars(r.byCategory, 'category', 'revenue', maxC)}</div></div>
        <div class="card"><div class="card-h"><h2>Payment methods</h2></div><div class="card-b">${r.byPayment.length ? `<table><tbody>${r.byPayment.map((p) => `<tr><td style="text-transform:capitalize">${esc(p.payment_method)}</td><td class="num">${p.count} sales</td><td class="num"><b>${money(p.total)}</b></td></tr>`).join('')}</tbody></table>` : '<div class="empty">No data</div>'}</div></div>
        <div class="card"><div class="card-h"><h2>Cashiers</h2></div><div class="card-b">${r.byCashier.length ? `<table><tbody>${r.byCashier.map((p) => `<tr><td>${esc(p.cashier)}</td><td class="num">${p.count} sales</td><td class="num"><b>${money(p.total)}</b></td></tr>`).join('')}</tbody></table>` : '<div class="empty">No data</div>'}</div></div>
        <div class="card full"><div class="card-h"><h2>Busy hours</h2></div><div class="card-b">${r.hourly.length ? `<div class="bars" style="height:150px">${r.hourly.map((h) => `<div class="bar-col" title="${h.hour}:00 — ${money(h.total)} (${h.count} sales)"><div class="bar" style="height:${(h.total / maxH) * 100}px"></div><span class="bl">${String(h.hour).padStart(2, '0')}h</span></div>`).join('')}</div>` : '<div class="empty">No data</div>'}</div></div>
        <div class="card full"><div class="card-h"><h2>Top products — detail</h2></div><div class="table-wrap"><table><thead><tr><th>Product</th><th>SKU</th><th class="num">Qty</th><th class="num">Revenue</th><th class="num">Profit</th></tr></thead><tbody>${r.topProducts.map((p) => `<tr><td>${esc(p.name)}</td><td>${esc(p.sku)}</td><td class="num">${p.qty}</td><td class="num">${money(p.revenue)}</td><td class="num">${money(p.profit)}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">No data</td></tr>'}</tbody></table></div></div>
      </div>`;
  };
  $$('[data-p]').forEach((b) => b.addEventListener('click', () => { const [a, z] = presets()[b.dataset.p]; range.from = a; range.to = z; $('#rp-from').value = a; $('#rp-to').value = z; load().catch((e) => toast(e.message, 'error')); }));
  $('#rp-from').addEventListener('change', (e) => { range.from = e.target.value; load().catch((x) => toast(x.message, 'error')); });
  $('#rp-to').addEventListener('change', (e) => { range.to = e.target.value; load().catch((x) => toast(x.message, 'error')); });
  $('#rp-csv').addEventListener('click', () => download(`/reports/export/sales.csv?from=${range.from}&to=${range.to}`, `sales_${range.from}_to_${range.to}.csv`));
  await load();
}

// ======================= MENU PICKER (admin chooses which tabs show) =======================
const menuTabs = (role, perms = []) => NAV_ALL.filter((n) => (ROLE_RANK[role] >= ROLE_RANK[n.role] || (n.perm && perms.includes(n.perm))) && n.id !== 'users');
const menuBoxes = (role, chosen, name = 'tab', perms = []) => menuTabs(role, perms).map((n) =>
  `<label class="check"><input type="checkbox" name="${name}" value="${n.id}" ${chosen.includes(n.id) ? 'checked' : ''} /> ${n.icon} ${n.label}</label>`).join('');
const pickedTabs = (root, name = 'tab') => $$(`input[name=${name}]:checked`, root).map((i) => i.value);

// ======================= USERS =======================
async function viewUsers(root) {
  root.innerHTML = `<div class="page-h"><h1>Users</h1><span class="spacer"></span><button class="btn primary" id="us-new">+ New user</button></div>
    <div class="card"><div class="table-wrap"><table><thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Menu</th><th>Status</th><th>Created</th><th></th></tr></thead><tbody id="us-body"></tbody></table></div></div>`;
  const load = async () => {
    const list = await api('/users');
    $('#us-body').innerHTML = list.map((u) => `<tr><td><b>${esc(u.full_name)}</b></td><td>${esc(u.username)}</td>
      <td><span class="badge ${u.role === 'admin' ? 'primary' : ''}">${esc(u.role_title || u.role)}</span>${u.role_title ? `<div class="muted" style="font-size:11px">works like ${esc(u.role)}</div>` : ''}</td>
      <td class="muted" style="font-size:12px">${u.role === 'admin' ? 'All tabs' : `${u.menu ? 'Custom: ' : ''}${esc(u.effective_menu.join(', '))}`}</td>
      <td>${u.active ? '<span class="badge ok">Active</span>' : '<span class="badge danger">Disabled</span>'}</td><td>${esc(fmtDT(u.created_at))}</td>
      <td class="right"><button class="btn sm" data-edit="${u.id}">Edit</button></td></tr>`).join('');
    const by = Object.fromEntries(list.map((u) => [u.id, u]));
    $$('[data-edit]').forEach((b) => b.addEventListener('click', () => userForm(by[b.dataset.edit], load)));
  };
  $('#us-new').addEventListener('click', () => userForm(null, load));
  await load();
}

function userForm(u, done) {
  const isNew = !u;
  modal({
    title: isNew ? 'New user' : `Edit ${u.username}`,
    body: `<div class="stack">
      <div class="grid2"><label>Full name *<input id="uf-name" value="${esc(u?.full_name)}" /></label>
        <label>Username *<input id="uf-user" value="${esc(u?.username)}" ${isNew ? '' : 'readonly'} /></label></div>
      <div class="grid2"><label>Role<select id="uf-role">${['cashier', 'manager', 'admin'].map((r) => `<option value="${r}" ${u?.role === r && !u?.role_title ? 'selected' : ''}>${r}</option>`).join('')}<option value="other" ${u?.role_title ? 'selected' : ''}>Other…</option></select></label>
        <label>${isNew ? 'Password *' : 'New password (leave blank to keep)'}<input id="uf-pass" type="password" autocomplete="new-password" /></label></div>
      <div class="grid2" id="uf-other" style="${u?.role_title ? '' : 'display:none'}"><label>Role name *<input id="uf-title" maxlength="40" placeholder="e.g. Supervisor, Stock clerk" value="${esc(u?.role_title)}" /></label>
        <label>Works like<select id="uf-base">${['cashier', 'manager', 'admin'].map((r) => `<option value="${r}" ${u?.role === r && !u?.perms?.length ? 'selected' : ''}>${r}</option>`).join('')}<option value="custom" ${u?.role === 'cashier' && u?.perms?.length ? 'selected' : ''}>Other (choose abilities)…</option></select></label></div>
      <div id="uf-perms" style="${u?.role === 'cashier' && u?.perms?.length ? '' : 'display:none'}"><div class="sec-t">What this person can do <span class="muted">(besides making sales)</span></div>
        <div class="menu-grid">${Object.entries(PERMS).map(([k, l]) => `<label class="check"><input type="checkbox" name="perm" value="${k}" ${u?.perms?.includes(k) ? 'checked' : ''} /> ${esc(l)}</label>`).join('')}</div></div>
      <div id="uf-menu-box"></div>
      ${isNew ? '' : `<label class="check"><input type="checkbox" id="uf-active" ${u.active ? 'checked' : ''} /> Account active</label>`}
      <p class="muted" style="margin:0;font-size:12px"><b>Cashier</b>: register &amp; own sales · <b>Manager</b>: + inventory, refunds, reports · <b>Admin</b>: + users &amp; settings</p>
      <div class="form-error" id="uf-err"></div></div>`,
    footer: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="uf-ok">Save</button>`,
    onMount: (el, close) => {
      // menu section: follow the role's default, or pick tabs just for this person
      const isCustom = () => $('#uf-role', el).value === 'other' && $('#uf-base', el).value === 'custom';
      const effRole = () => ($('#uf-role', el).value === 'other' ? (isCustom() ? 'cashier' : $('#uf-base', el).value) : $('#uf-role', el).value);
      const curPerms = () => (isCustom() ? pickedTabs(el, 'perm') : []);
      const implied = (perms) => NAV_ALL.filter((n) => n.perm && perms.includes(n.perm)).map((n) => n.id);
      const roleDefault = (role) => [...new Set([...(S.settings['menu_' + role] || '').split(',').filter(Boolean), ...implied(curPerms())])];
      const drawMenu = () => {
        const role = effRole(), box = $('#uf-menu-box', el);
        if (role === 'admin') { box.innerHTML = '<p class="muted" style="margin:0;font-size:12px">Admins always see every tab.</p>'; return; }
        const custom = box.dataset.custom === '1' || (box.dataset.custom === undefined && !!u?.menu);
        const chosen = box.dataset.custom === undefined && u?.menu ? u.menu : (pickedTabs(box).length && box.dataset.custom === '1' ? pickedTabs(box) : roleDefault(role));
        box.dataset.custom = custom ? '1' : '0';
        box.innerHTML = `<div class="sec-t">Menu tabs for this user</div>
          <label class="check"><input type="checkbox" id="uf-custom" ${custom ? 'checked' : ''} /> Choose tabs just for this user <span class="muted">(otherwise they get the ${esc(role)} default)</span></label>
          <div class="menu-grid" style="${custom ? '' : 'opacity:.5;pointer-events:none'}">${menuBoxes(role, custom ? chosen : roleDefault(role), 'tab', curPerms())}</div>`;
        $('#uf-custom', box).addEventListener('change', (e) => { box.dataset.custom = e.target.checked ? '1' : '0'; drawMenu(); });
      };
      drawMenu();
      const roleChanged = () => {
        $('#uf-other', el).style.display = $('#uf-role', el).value === 'other' ? '' : 'none';
        $('#uf-perms', el).style.display = isCustom() ? '' : 'none';
        $('#uf-menu-box', el).dataset.custom = '0'; drawMenu();
      };
      $$('input[name=perm]', el).forEach((i) => i.addEventListener('change', () => { const b = $('#uf-menu-box', el); if (b.dataset.custom !== '1') drawMenu(); else { const keep = pickedTabs(b); drawMenu(); } }));
      $('#uf-role', el).addEventListener('change', roleChanged);
      $('#uf-base', el).addEventListener('change', roleChanged);
      $('#uf-ok', el).addEventListener('click', async () => {
      const other = $('#uf-role', el).value === 'other';
      if (other && !$('#uf-title', el).value.trim()) { $('#uf-err', el).textContent = 'Type a name for the role'; return; }
      const body = { full_name: $('#uf-name', el).value, role: effRole(), role_title: other ? $('#uf-title', el).value.trim() : '', perms: curPerms(), password: $('#uf-pass', el).value || undefined };
      body.menu = body.role !== 'admin' && $('#uf-menu-box', el).dataset.custom === '1' ? pickedTabs($('#uf-menu-box', el)) : null;
      if (isNew) body.username = $('#uf-user', el).value; else body.active = $('#uf-active', el).checked;
      try { await api(isNew ? '/users' : `/users/${u.id}`, { method: isNew ? 'POST' : 'PUT', body }); toast('User saved', 'ok'); close(); done(); }
      catch (e) { $('#uf-err', el).textContent = e.message; }
      });
    },
  });
}

// ======================= DASHBOARD =======================
async function viewDashboard(root) {
  const t = today();
  const d7 = new Date(); d7.setDate(d7.getDate() - 6);
  const [day, week, low, recent] = await Promise.all([
    api(`/reports/summary?from=${t}&to=${t}`),
    api(`/reports/summary?from=${isoDate(d7)}&to=${t}`),
    api('/products?low=1'),
    api('/sales?limit=8'),
  ]);
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const k = isoDate(d), f = week.daily.find((x) => x.day === k);
    days.push({ k, total: f ? f.total : 0, count: f ? f.count : 0, label: d.toLocaleDateString([], { weekday: 'short' }) });
  }
  const maxD = Math.max(1, ...days.map((d) => d.total));
  const maxP = Math.max(1, ...week.topProducts.map((p) => p.revenue));
  const lowList = low.sort((a, b) => a.stock - b.stock).slice(0, 8);
  const hr = new Date().getHours();
  const greet = hr < 12 ? 'Good morning' : hr < 18 ? 'Good afternoon' : 'Good evening';
  const tt = day.totals;
  root.innerHTML = `
    <div class="page-h"><div><h1>${greet}, ${esc(S.user.full_name.split(' ')[0])}</h1><div class="muted">${new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })}</div></div>
      <span class="spacer"></span><button class="btn primary" id="db-sale">🛒 New sale</button><button class="btn" id="db-add">+ Add product</button></div>
    <div class="kpis">
      <div class="card kpi"><div class="k">Today's sales</div><div class="v">${money(tt.revenue)}</div><div class="s">${tt.sales_count} transaction${tt.sales_count === 1 ? '' : 's'}</div></div>
      <div class="card kpi"><div class="k">Average sale</div><div class="v">${money(tt.avg_sale)}</div><div class="s">${tt.units} units today</div></div>
      <div class="card kpi"><div class="k">Gross profit today</div><div class="v">${money(tt.gross_profit)}</div><div class="s">after tax &amp; cost</div></div>
      <div class="card kpi"><div class="k">Last 7 days</div><div class="v">${money(week.totals.revenue)}</div><div class="s">${week.totals.sales_count} sales</div></div>
      <div class="card kpi"><div class="k">Need restocking</div><div class="v" style="color:${low.length ? 'var(--warn)' : 'inherit'}">${low.length}</div><div class="s">${day.inventory.out_of_stock || 0} out of stock</div></div>
    </div>
    <div class="rep-grid">
      <div class="card"><div class="card-h"><h2>Last 7 days</h2></div><div class="card-b"><div class="bars">${days.map((d) => `<div class="bar-col" title="${d.k}: ${money(d.total)} (${d.count} sales)"><span class="bv">${d.total ? money(d.total).replace(/\.00$/, '') : ''}</span><div class="bar" style="height:${(d.total / maxD) * 130}px"></div><span class="bl">${d.label}</span></div>`).join('')}</div></div></div>
      <div class="card"><div class="card-h"><h2>Low &amp; out of stock</h2><span class="spacer"></span><button class="btn sm" id="db-inv">Inventory</button></div>
        ${lowList.length ? lowList.map((p) => `<div class="list-row"><div class="grow"><div class="t">${esc(p.name)}</div><div class="s">alert at ${p.low_stock_threshold}</div></div>
          <span class="badge ${p.stock <= 0 ? 'danger' : 'warn'}">${p.stock <= 0 ? 'Out' : p.stock + ' left'}</span><button class="btn sm" data-restock="${p.id}">+ Stock</button></div>`).join('') : '<div class="empty">Everything is well stocked 🎉</div>'}</div>
      <div class="card"><div class="card-h"><h2>Recent sales</h2><span class="spacer"></span><button class="btn sm" id="db-sales">All sales</button></div>
        ${recent.length ? recent.map((s) => `<div class="list-row clickable" style="cursor:pointer" data-sale="${s.id}"><div class="grow"><div class="t">${esc(s.receipt_no)} ${s.status === 'refunded' ? '<span class="badge danger">Refunded</span>' : ''}</div><div class="s">${esc(fmtDT(s.created_at))} · ${esc(s.cashier_name)} · ${esc(s.payment_method)}</div></div><b class="mono">${money(s.total)}</b></div>`).join('') : '<div class="empty">No sales yet.</div>'}</div>
      <div class="card"><div class="card-h"><h2>Top products this week</h2></div><div class="card-b">${week.topProducts.length ? week.topProducts.slice(0, 6).map((x) => `<div class="hbar"><span class="nm" title="${esc(x.name)}">${esc(x.name)}</span><div class="track"><div class="fill" style="width:${(x.revenue / maxP) * 100}%"></div></div><span class="val">${money(x.revenue)}</span></div>`).join('') : '<div class="empty">No sales this week.</div>'}</div></div>
    </div>`;
  $('#db-sale').addEventListener('click', () => go('register'));
  $('#db-add').addEventListener('click', () => productForm(null, async () => { S.products = await api('/products'); S.categories = await api('/categories'); go('dashboard'); }));
  $('#db-inv').addEventListener('click', () => go('inventory'));
  $('#db-sales').addEventListener('click', () => go('sales'));
  const byId = Object.fromEntries(lowList.map((p) => [p.id, p]));
  $$('[data-restock]').forEach((b) => b.addEventListener('click', () => adjustStock(byId[b.dataset.restock], async () => { S.products = await api('/products'); go('dashboard'); })));
  $$('[data-sale]').forEach((r) => r.addEventListener('click', async () => {
    try { showReceipt(await api(`/sales/${r.dataset.sale}`), false, () => go('dashboard')); } catch (e) { toast(e.message, 'error'); }
  }));
}

// ======================= SHIFT / CASH DRAWER =======================
function showShiftReport(sh) {
  const st = S.settings;
  const rows = Object.entries(sh.by_method || {}).map(([k, v]) => `<div class="r"><span style="text-transform:capitalize">${esc(k)} (${v.count})</span><span>${money(v.total)}</span></div>`).join('') || '<div class="c">No sales</div>';
  const diff = sh.difference;
  modal({
    title: 'Shift report',
    body: `<div class="receipt"><h3>${esc(st.store_name)}</h3><div class="c"><b>SHIFT REPORT</b></div><hr>
      <div class="r"><span>Cashier</span><span>${esc(sh.user_name || S.user.full_name)}</span></div>
      <div class="r"><span>Opened</span><span>${esc(fmtDT(sh.opened_at))}</span></div>
      <div class="r"><span>Closed</span><span>${sh.closed_at ? esc(fmtDT(sh.closed_at)) : 'still open'}</span></div><hr>
      ${rows}
      <div class="r b"><span>Total sales (${sh.sales_count})</span><span>${money(sh.total_sales)}</span></div><hr>
      <div class="r"><span>Opening cash</span><span>${money(sh.opening_cash)}</span></div>
      <div class="r"><span>+ Cash sales</span><span>${money(sh.cash_sales)}</span></div>
      <div class="r"><span>Expected in drawer</span><span>${money(sh.expected_cash)}</span></div>
      ${sh.closed_at ? `<div class="r"><span>Counted</span><span>${money(sh.counted_cash)}</span></div>
      <div class="r b"><span>${diff < 0 ? 'SHORT' : diff > 0 ? 'OVER' : 'BALANCED'}</span><span>${diff === 0 ? '' : money(Math.abs(diff))}</span></div>` : ''}
      ${sh.note ? `<hr><div>Note: ${esc(sh.note)}</div>` : ''}</div>`,
    footer: `<button class="btn" data-close>Close</button><button class="btn primary" id="sr-print">Print</button>`,
    onMount: (el) => $('#sr-print', el).addEventListener('click', () => window.print()),
  });
}

async function viewShift(root) {
  const cur = await api('/shifts/current');
  S.shift = cur;
  const history = has('shift_history') ? await api('/shifts') : [];
  const mrows = (m) => Object.entries(m || {}).map(([k, v]) => `<tr><td style="text-transform:capitalize">${esc(k)}</td><td class="num">${v.count}</td><td class="num"><b>${money(v.total)}</b></td></tr>`).join('') || '<tr><td colspan="3" class="muted">No sales yet in this shift.</td></tr>';
  root.innerHTML = `<div class="page-h"><h1>Shift &amp; cash drawer</h1></div>
    <div class="rep-grid">
    ${!cur ? `<div class="card"><div class="card-h"><h2>Open your shift</h2></div><div class="card-b stack">
        <p class="muted" style="margin:0">Count the cash in your drawer and enter it. Sales are tracked against this shift until you close it.</p>
        <label>Opening cash in drawer<input id="sh-open-cash" type="number" min="0" step="0.01" value="0" /></label>
        <div class="form-error" id="sh-err"></div>
        <button class="btn primary lg" id="sh-open">Open shift</button></div></div>`
    : `<div class="card"><div class="card-h"><h2>Shift in progress</h2><span class="badge ok">Open</span></div><div class="card-b stack">
        <div class="shift-grid">
          <div class="kpi"><div class="k">Opened</div><div class="v" style="font-size:16px">${esc(fmtDT(cur.opened_at))}</div></div>
          <div class="kpi"><div class="k">Opening cash</div><div class="v">${money(cur.opening_cash)}</div></div>
          <div class="kpi"><div class="k">Sales</div><div class="v">${cur.sales_count}</div><div class="s">${money(cur.total_sales)}</div></div>
          <div class="kpi"><div class="k">Cash sales</div><div class="v">${money(cur.cash_sales)}</div></div>
          <div class="kpi"><div class="k">Expected in drawer</div><div class="v">${money(cur.expected_cash)}</div></div>
        </div>
        <table><thead><tr><th>Payment</th><th class="num">Sales</th><th class="num">Total</th></tr></thead><tbody>${mrows(cur.by_method)}</tbody></table>
      </div></div>
      <div class="card"><div class="card-h"><h2>Close shift</h2></div><div class="card-b stack">
        <label>Cash counted in drawer<input id="sh-counted" type="number" min="0" step="0.01" value="${cur.expected_cash.toFixed(2)}" /></label>
        <div id="sh-diff" class="change-box"><span>Difference</span><span>${money(0)}</span></div>
        <label>Note (optional)<input id="sh-note" maxlength="200" placeholder="e.g. paid supplier 20 from till" /></label>
        <div class="form-error" id="sh-err"></div>
        <button class="btn danger lg" id="sh-close">Close shift &amp; print report</button></div></div>`}
    ${has('shift_history') ? `<div class="card" style="grid-column:1/-1"><div class="card-h"><h2>Shift history</h2></div><div class="table-wrap"><table><thead><tr><th>Cashier</th><th>Opened</th><th>Closed</th><th class="num">Sales</th><th class="num">Expected</th><th class="num">Counted</th><th class="num">Difference</th><th></th></tr></thead><tbody>
      ${history.map((h) => `<tr><td>${esc(h.user_name)}</td><td>${esc(fmtDT(h.opened_at))}</td><td>${h.closed_at ? esc(fmtDT(h.closed_at)) : '<span class="badge ok">Open</span>'}</td>
        <td class="num">${money(h.total_sales)}</td><td class="num">${money(h.expected_cash)}</td><td class="num">${h.closed_at ? money(h.counted_cash) : '—'}</td>
        <td class="num">${h.closed_at ? `<b style="color:${h.difference < 0 ? 'var(--danger)' : h.difference > 0 ? 'var(--warn)' : 'var(--ok)'}">${h.difference > 0 ? '+' : ''}${money(h.difference)}</b>` : '—'}</td>
        <td class="right"><button class="btn sm" data-rep="${h.id}">Report</button></td></tr>`).join('') || '<tr><td colspan="8" class="empty">No shifts yet.</td></tr>'}</tbody></table></div></div>` : ''}
    </div>`;

  $('#sh-open')?.addEventListener('click', async () => {
    try { S.shift = await api('/shifts/open', { method: 'POST', body: { opening_cash: Number($('#sh-open-cash').value) } }); toast('Shift opened', 'ok'); viewShift(root); }
    catch (e) { $('#sh-err').textContent = e.message; }
  });
  const counted = $('#sh-counted');
  if (counted) {
    const upd = () => {
      const d = round2((Number(counted.value) || 0) - cur.expected_cash);
      const box = $('#sh-diff');
      box.className = 'change-box' + (d < 0 ? ' short' : '');
      box.innerHTML = `<span>${d < 0 ? 'Short by' : d > 0 ? 'Over by' : 'Balanced'}</span><span>${d === 0 ? '✓' : money(Math.abs(d))}</span>`;
    };
    counted.addEventListener('input', upd); upd();
    $('#sh-close').addEventListener('click', async () => {
      if (!(await confirmBox('Close your shift now? You will need to open a new one to keep selling.', 'Close shift', true))) return;
      try {
        const closed = await api('/shifts/close', { method: 'POST', body: { counted_cash: Number(counted.value), note: $('#sh-note').value } });
        closed.user_name = S.user.full_name; S.shift = null;
        toast('Shift closed', 'ok'); showShiftReport(closed); viewShift(root);
      } catch (e) { $('#sh-err').textContent = e.message; }
    });
  }
  $$('[data-rep]').forEach((b) => b.addEventListener('click', () => showShiftReport(history.find((h) => h.id === +b.dataset.rep))));
}

// ======================= SETTINGS =======================
async function viewSettings(root) {
  const s = S.settings;
  const sw = (key, title, desc, on = feat(key)) => `<label class="sw"><span><b>${title}</b><small>${desc}</small></span><input type="checkbox" name="${key}" ${on ? 'checked' : ''} /></label>`;
  const zoom = pref('pos_zoom', '1'), theme = pref('pos_theme', 'light');
  root.innerHTML = `<div class="page-h"><h1>Settings</h1></div>
    <div class="rep-grid">
      ${can('admin') ? `
      <div class="card"><div class="card-h"><h2>Features &amp; permissions</h2></div><div class="card-b"><form id="ft-form">
        <div class="sec-t">Buttons &amp; modules</div>
        ${sw('feature_scanner', '📷 Camera barcode scanner', 'Show the Scan buttons in Register and Inventory. USB scanners keep working.')}
        ${sw('feature_customers', '👥 Customers', 'Customers page and “Add customer” at checkout.')}
        ${sw('feature_discounts', '🏷 Discounts', 'Allow discounts at checkout.')}
        ${sw('feature_hold', '🕒 Hold / recall sales', 'Park a sale and serve the next customer.')}
        ${sw('feature_shifts', '💵 Shifts &amp; cash drawer', 'Cashiers must open a shift (opening cash) before selling, and count the drawer when closing.', featOn('feature_shifts'))}
        <div class="sec-t">Payment methods accepted</div>
        ${sw('pay_cash', 'Cash', 'With change calculation.')}
        ${sw('pay_card', 'Card', '')}
        ${sw('pay_ewallet', 'E-wallet', 'GCash, Maya, etc.')}
        ${sw('pay_other', 'Other', 'Cheque, voucher, bank transfer…')}
        <div class="sec-t">What cashiers can do</div>
        ${sw('cashier_discount', 'Give discounts', 'Needs Discounts above to be on.')}
        <label style="margin:8px 0">Highest discount a cashier may give (%)<input name="cashier_max_discount" type="number" min="0" max="100" step="1" value="${esc(s.cashier_max_discount ?? '100')}" /></label>
        ${sw('cashier_history', 'See their own sales history', 'Managers and admins always see everything.')}
        <div class="sec-t">Menu tabs each role can see</div>
        <p class="muted" style="margin:0 0 6px;font-size:12px">Choose what shows in the top / bottom bar. Admins always see everything. You can also pick tabs for one person under Users → Edit.</p>
        <div class="menu-role"><b>Cashier</b><div class="menu-grid">${menuBoxes('cashier', (s.menu_cashier || '').split(','), 'menu_cashier')}</div></div>
        <div class="menu-role"><b>Manager</b><div class="menu-grid">${menuBoxes('manager', (s.menu_manager || '').split(','), 'menu_manager')}</div></div>
        <div class="form-error" id="ft-err"></div>
        <button class="btn primary block" type="submit" style="margin-top:8px">Save features</button>
      </form></div></div>

      <div class="card"><div class="card-h"><h2>Store &amp; receipt</h2></div><div class="card-b"><form id="st-form" class="stack">
        <div class="logo-box"><div id="lg-prev" class="logo-prev">${s.store_logo ? `<img src="${esc(s.store_logo)}" alt="Logo" />` : '<span class="muted">No logo</span>'}</div>
          <div class="stack" style="gap:6px"><b>Store logo</b><span class="muted" style="font-size:12px">PNG, JPG or WebP. Shown in the top bar, sign-in screen and on receipts. A square or wide image works best.</span>
            <div class="row"><label class="btn" style="margin:0">Choose image<input type="file" id="lg-file" accept="image/png,image/jpeg,image/webp,image/gif" hidden /></label>
              <button type="button" class="btn ghost" id="lg-remove" ${s.store_logo ? '' : 'style="display:none"'}>Remove</button></div></div></div>
        <label>Store name<input name="store_name" value="${esc(s.store_name)}" required /></label>
        <label>Address<input name="store_address" value="${esc(s.store_address)}" /></label>
        <label>Phone<input name="store_phone" value="${esc(s.store_phone)}" /></label>
        <div class="grid2"><label>Currency symbol<input name="currency_symbol" maxlength="4" value="${esc(s.currency_symbol)}" /></label>
          <label>Tax rate (%)<input name="tax_rate" type="number" min="0" max="100" step="0.01" value="${esc(s.tax_rate)}" /></label></div>
        <label class="check"><input type="checkbox" name="tax_inclusive" ${s.tax_inclusive === '1' ? 'checked' : ''} /> Prices already include tax</label>
        <label>Receipt footer<input name="receipt_footer" value="${esc(s.receipt_footer)}" /></label>
        <div class="sec-t">Invoice / receipt details</div>
        <label>Registered business name<input name="store_legal_name" value="${esc(s.store_legal_name)}" placeholder="As registered, if different from the store name" /></label>
        <div class="grid2"><label>TIN<input name="store_tin" value="${esc(s.store_tin)}" placeholder="000-000-000-000" /></label>
          <label>Tax registration<select name="tax_status">${[['', 'Not shown'], ['vat', 'VAT registered (shows VAT breakdown)'], ['nonvat', 'NON-VAT registered']].map(([v, l]) => `<option value="${v}" ${(s.tax_status || '') === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label></div>
        <div class="grid2"><label>Permit / Authority to Print no.<input name="permit_no" value="${esc(s.permit_no)}" /></label>
          <label>POS / machine ID or serial no.<input name="machine_id" value="${esc(s.machine_id)}" /></label></div>
        <label>Document title<input name="receipt_title" value="${esc(s.receipt_title)}" placeholder="SALES INVOICE" /></label>
        <div class="grid3"><label>Invoice prefix<input name="receipt_prefix" maxlength="12" value="${esc(s.receipt_prefix ?? 'INV-')}" /></label>
          <label>Number length<input name="receipt_digits" type="number" min="1" max="10" value="${esc(s.receipt_digits || '6')}" /></label>
          <label>Next invoice no.<input name="next_invoice_no" type="number" min="1" step="1" value="${esc(s.next_invoice_no || '1')}" /></label></div>
        <label>Extra details at the top of the receipt<textarea name="receipt_header_extra" rows="2" maxlength="600" placeholder="e.g. Branch name, website, hotline">${esc(s.receipt_header_extra)}</textarea></label>
        <label>Extra details at the bottom of the receipt<textarea name="receipt_footer_extra" rows="3" maxlength="600" placeholder="e.g. THIS SERVES AS YOUR SALES INVOICE. Return policy, social media…">${esc(s.receipt_footer_extra)}</textarea></label>
        <div class="form-error" id="st-err"></div>
        <div class="row"><button class="btn" type="button" id="st-preview">Preview receipt</button><button class="btn primary grow" type="submit">Save store settings</button></div></form></div></div>` : ''}

      <div class="card"><div class="card-h"><h2>This device</h2></div><div class="card-b stack">
        <p class="muted" style="margin:0">These only change how the POS looks on <b>this</b> phone or computer.</p>
        <label>Interface size<select id="dv-zoom">
          ${[['0.85', 'Small'], ['1', 'Normal'], ['1.15', 'Large'], ['1.3', 'Extra large']].map(([v, l]) => `<option value="${v}" ${zoom === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
        <label>Theme<select id="dv-theme">
          ${[['light', 'Light'], ['dark', 'Dark'], ['auto', 'Match this device']].map(([v, l]) => `<option value="${v}" ${theme === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
      </div></div>

      <div class="card"><div class="card-h"><h2>My account</h2></div><div class="card-b"><form id="pw-form" class="stack">
        <div>Signed in as <b>${esc(S.user.full_name)}</b> (${esc(S.user.username)}, ${esc(S.user.role_title || S.user.role)})</div>
        <label>Current password<input name="current" type="password" autocomplete="current-password" required /></label>
        <label>New password (min 6 chars)<input name="next" type="password" autocomplete="new-password" required minlength="6" /></label>
        <div class="form-error" id="pw-err"></div>
        <button class="btn primary" type="submit">Change password</button></form></div></div>

      ${can('admin') ? `<div class="card"><div class="card-h"><h2>Backup</h2></div><div class="card-b stack">
        <p class="muted" style="margin:0">Download a complete copy of your data (products, sales, users, settings). Keep copies somewhere safe, like a USB drive or cloud storage. To restore, stop the server and replace <code>data/pos.db</code> with the backup file.</p>
        <button class="btn primary" id="bk-btn">⬇ Download backup</button></div></div>` : ''}
    </div>`;

  $('#dv-zoom').addEventListener('change', (e) => { setPref('pos_zoom', e.target.value); applyDisplay(); });
  $('#dv-theme').addEventListener('change', (e) => { setPref('pos_theme', e.target.value); applyDisplay(); });
  $('#bk-btn')?.addEventListener('click', () => download('/admin/backup', `pos-backup-${today()}.db`));

  const ft = $('#ft-form');
  if (ft) ft.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = {};
    $$('input[type=checkbox]', ft).forEach((i) => { if (!i.name.startsWith('menu_')) body[i.name] = i.checked ? '1' : '0'; });
    body.menu_cashier = pickedTabs(ft, 'menu_cashier');
    body.menu_manager = pickedTabs(ft, 'menu_manager');
    body.cashier_max_discount = ft.cashier_max_discount.value;
    try {
      S.settings = await api('/settings', { method: 'PUT', body });
      $('#ft-err').textContent = '';
      buildNav();
      toast('Features saved — buttons and menus updated', 'ok');
    } catch (ex) { $('#ft-err').textContent = ex.message; }
  });
  const sf = $('#st-form');
  if (sf) sf.addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = Object.fromEntries(new FormData(sf));
    d.tax_inclusive = sf.tax_inclusive.checked ? '1' : '0';
    try { S.settings = await api('/settings', { method: 'PUT', body: d }); $('#store-name').textContent = S.settings.store_name; toast('Store settings saved', 'ok'); $('#st-err').textContent = ''; }
    catch (ex) { $('#st-err').textContent = ex.message; }
  });
  $('#st-preview')?.addEventListener('click', () => {
    const f = $('#st-form'), d = Object.fromEntries(new FormData(f));
    const st = { ...S.settings, ...d, tax_inclusive: f.tax_inclusive.checked ? '1' : '0' };
    const pre = (st.receipt_prefix ?? 'INV-') + String(Number(d.next_invoice_no) || 1).padStart(Number(d.receipt_digits) || 6, '0');
    const items = [{ name: 'Sample item', quantity: 2, unit_price: 50, line_total: 100, taxable: 1 }, { name: 'Tax-free item', quantity: 1, unit_price: 40, line_total: 40, taxable: 0 }];
    const rate = Number(st.tax_rate) / 100, incl = st.tax_inclusive === '1';
    const tax = round2(incl ? 100 - 100 / (1 + rate) : 100 * rate), total = round2(140 + (incl ? 0 : tax));
    modal({ title: 'Receipt preview (sample sale)', size: 'narrow', body: receiptHTML({ receipt_no: pre, created_at: today() + ' ' + new Date().toTimeString().slice(0, 5), cashier_name: S.user.full_name, payment_method: 'cash', items, subtotal: 140, discount: 0, tax, total, amount_tendered: 200, change_due: round2(200 - total), status: 'completed', customer_name: '' }, st) });
  });
  // logo: shrink in the browser (max 400px, keeps transparency), then save straight away
  const saveLogo = async (data) => {
    try {
      S.settings = await api('/settings', { method: 'PUT', body: { store_logo: data } });
      applyBranding(S.settings.store_logo || '');
      if (!data) { const ic = document.querySelector('link[rel=icon]'); if (ic) ic.href = DEFAULT_ICON; }
      $('#lg-prev').innerHTML = data ? `<img src="${esc(data)}" alt="Logo" />` : '<span class="muted">No logo</span>';
      $('#lg-remove').style.display = data ? '' : 'none';
      toast(data ? 'Logo saved' : 'Logo removed', 'ok');
    } catch (ex) { toast(ex.message, 'error'); }
  };
  $('#lg-file')?.addEventListener('change', (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f) return;
    if (!/^image\/(png|jpeg|webp|gif)$/.test(f.type)) return toast('Please choose a PNG, JPG or WebP image', 'error');
    const url = URL.createObjectURL(f), img = new Image();
    img.onload = () => {
      const k = Math.min(1, 400 / Math.max(img.width, img.height)), c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.width * k)); c.height = Math.max(1, Math.round(img.height * k));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      saveLogo(c.toDataURL('image/png'));
    };
    img.onerror = () => { URL.revokeObjectURL(url); toast('Could not read that image', 'error'); };
    img.src = url;
  });
  $('#lg-remove')?.addEventListener('click', () => saveLogo(''));
  $('#pw-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    try { await api('/auth/change-password', { method: 'POST', body: { current_password: f.current.value, new_password: f.next.value } }); toast('Password changed', 'ok'); f.reset(); $('#pw-err').textContent = ''; }
    catch (ex) { $('#pw-err').textContent = ex.message; }
  });
}

// ======================= global shortcuts =======================
document.addEventListener('keydown', (e) => {
  if (!S.user || S.view !== 'register' || $('#modal-root').children.length) return;
  if (e.key === 'F2') { e.preventDefault(); const i = $('#reg-search'); i && i.focus(); }
  if (e.key === 'F9') { e.preventDefault(); openPayment(); }
});

boot();
