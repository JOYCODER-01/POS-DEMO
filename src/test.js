// End-to-end API test. Run with:  npm test
const os = require('os');
const path = require('path');
const fs = require('fs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pos-test-'));
process.env.DATA_DIR = dir;

const app = require('./server');
const assert = require('assert');

let passed = 0;
const test = async (name, fn) => {
  try { await fn(); passed++; console.log('  ✓', name); }
  catch (e) { console.error('  ✗', name, '\n   ', e.message); process.exitCode = 1; }
};

(async () => {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const call = async (p, { method = 'GET', body, token } = {}) => {
    const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const ct = r.headers.get('content-type') || '';
    return { status: r.status, data: ct.includes('json') ? await r.json() : await r.text() };
  };
  const login = async (u, p) => (await call('/auth/login', { method: 'POST', body: { username: u, password: p } })).data.token;

  console.log('\nPOS API tests');
  const admin = await login('admin', 'admin123');
  const manager = await login('manager', 'manager123');
  const cashier = await login('cashier', 'cashier123');
  const prods = (await call('/products', { token: admin })).data;
  const P = (sku) => prods.find((p) => p.sku === sku);

  await test('rejects bad login and unauthenticated access', async () => {
    assert.strictEqual((await call('/auth/login', { method: 'POST', body: { username: 'admin', password: 'nope' } })).status, 401);
    assert.strictEqual((await call('/products')).status, 401);
  });

  await test('seed data present', () => { assert.ok(prods.length >= 20); });

  await test('barcode lookup', async () => {
    const r = await call(`/products/barcode/${P('BEV-001').barcode}`, { token: cashier });
    assert.strictEqual(r.data.sku, 'BEV-001');
    assert.strictEqual((await call('/products/barcode/000', { token: cashier })).status, 404);
  });

  let sale1;
  await test('checkout: taxed + untaxed items, cash change, stock decrement', async () => {
    const water = P('BEV-001'), bread = P('BAK-002');
    const r = await call('/sales', { method: 'POST', token: cashier, body: { items: [{ product_id: water.id, quantity: 2 }, { product_id: bread.id, quantity: 1 }], payment_method: 'cash', amount_tendered: 20 } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.data));
    sale1 = r.data;
    assert.strictEqual(sale1.subtotal, 6.5);       // 2*1.00 + 4.50
    assert.strictEqual(sale1.tax, 0.16);            // 8% of 2.00 only (bread is tax-free)
    assert.strictEqual(sale1.total, 6.66);
    assert.strictEqual(sale1.change_due, 13.34);
    assert.match(sale1.receipt_no, /^INV-\d{6}$/);
    const after = (await call(`/products/barcode/${water.barcode}`, { token: cashier })).data;
    assert.strictEqual(after.stock, water.stock - 2);
  });

  await test('percent discount reduces tax proportionally', async () => {
    const chips = P('SNK-001'); // 2.50 taxable
    const r = await call('/sales', { method: 'POST', token: cashier, body: { items: [{ product_id: chips.id, quantity: 4 }], discount: { type: 'percent', value: 10 }, payment_method: 'card' } });
    assert.strictEqual(r.data.subtotal, 10);
    assert.strictEqual(r.data.discount, 1);
    assert.strictEqual(r.data.tax, 0.72);           // 9.00 * 8%
    assert.strictEqual(r.data.total, 9.72);
    assert.strictEqual(r.data.amount_tendered, 9.72);
  });

  await test('validation: empty cart, short tender, over-stock, bad discount', async () => {
    const lo = P('HOU-003'); // stock 3
    assert.strictEqual((await call('/sales', { method: 'POST', token: cashier, body: { items: [], payment_method: 'cash' } })).status, 400);
    assert.strictEqual((await call('/sales', { method: 'POST', token: cashier, body: { items: [{ product_id: lo.id, quantity: 1 }], payment_method: 'cash', amount_tendered: 1 } })).status, 400);
    const over = await call('/sales', { method: 'POST', token: cashier, body: { items: [{ product_id: lo.id, quantity: 99 }], payment_method: 'card' } });
    assert.strictEqual(over.status, 400); assert.match(over.data.error, /Not enough stock/);
    assert.strictEqual((await call('/sales', { method: 'POST', token: cashier, body: { items: [{ product_id: lo.id, quantity: 1 }], discount: { type: 'amount', value: 9999 }, payment_method: 'card' } })).status, 400);
    // failed sales must not change stock
    assert.strictEqual((await call(`/products/barcode/${lo.barcode}`, { token: cashier })).data.stock, 3);
  });

  await test('client cannot tamper with price', async () => {
    const water = P('BEV-001');
    const r = await call('/sales', { method: 'POST', token: cashier, body: { items: [{ product_id: water.id, quantity: 1, price: 0.01 }], payment_method: 'card' } });
    assert.strictEqual(r.data.subtotal, 1);
  });

  await test('cashier cannot refund / manage inventory / see users; sees only own sales', async () => {
    assert.strictEqual((await call(`/sales/${sale1.id}/refund`, { method: 'POST', token: cashier, body: {} })).status, 403);
    assert.strictEqual((await call('/products', { method: 'POST', token: cashier, body: { sku: 'X', name: 'X', price: 1 } })).status, 403);
    assert.strictEqual((await call('/users', { token: cashier })).status, 403);
    assert.strictEqual((await call('/reports/summary', { token: cashier })).status, 403);
    const mine = (await call('/sales', { token: cashier })).data;
    assert.ok(mine.every((s) => s.cashier_name === 'Front Cashier'));
  });

  await test('refund restores stock and cannot be repeated', async () => {
    const water = P('BEV-001');
    const before = (await call(`/products/barcode/${water.barcode}`, { token: manager })).data.stock;
    const r = await call(`/sales/${sale1.id}/refund`, { method: 'POST', token: manager, body: { reason: 'test' } });
    assert.strictEqual(r.status, 200); assert.strictEqual(r.data.status, 'refunded');
    const after = (await call(`/products/barcode/${water.barcode}`, { token: manager })).data.stock;
    assert.strictEqual(after, before + 2);
    assert.strictEqual((await call(`/sales/${sale1.id}/refund`, { method: 'POST', token: manager, body: {} })).status, 400);
  });

  await test('product CRUD, duplicate SKU, stock adjustment, archive-on-delete', async () => {
    const c = await call('/products', { method: 'POST', token: manager, body: { sku: 'T-1', barcode: '999', name: 'Test item', price: 5, cost: 2, stock: 10 } });
    assert.strictEqual(c.status, 201); assert.strictEqual(c.data.stock, 10);
    assert.strictEqual((await call('/products', { method: 'POST', token: manager, body: { sku: 'T-1', name: 'Dup', price: 1 } })).status, 400);
    const adj = await call(`/products/${c.data.id}/adjust-stock`, { method: 'POST', token: manager, body: { change: -4, reason: 'Damaged' } });
    assert.strictEqual(adj.data.stock, 6);
    assert.strictEqual((await call(`/products/${c.data.id}/adjust-stock`, { method: 'POST', token: manager, body: { change: -50 } })).status, 400);
    const upd = await call(`/products/${c.data.id}`, { method: 'PUT', token: manager, body: { price: 6.5 } });
    assert.strictEqual(upd.data.price, 6.5); assert.strictEqual(upd.data.name, 'Test item');
    // sell it, then delete → archived, not removed
    await call('/sales', { method: 'POST', token: cashier, body: { items: [{ product_id: c.data.id, quantity: 1 }], payment_method: 'card' } });
    const del = await call(`/products/${c.data.id}`, { method: 'DELETE', token: manager });
    assert.strictEqual(del.data.archived, true);
    const active = (await call('/products', { token: manager })).data;
    assert.ok(!active.some((p) => p.id === c.data.id));
  });

  await test('tax-inclusive pricing', async () => {
    await call('/settings', { method: 'PUT', token: admin, body: { tax_inclusive: '1', tax_rate: '10' } });
    const juice = P('BEV-003'); // 3.25 taxable
    const r = await call('/sales', { method: 'POST', token: cashier, body: { items: [{ product_id: juice.id, quantity: 2 }], payment_method: 'card' } });
    assert.strictEqual(r.data.total, 6.5);              // price already includes tax
    assert.strictEqual(r.data.tax, 0.59);               // 6.50 - 6.50/1.10
    await call('/settings', { method: 'PUT', token: admin, body: { tax_inclusive: '0', tax_rate: '8' } });
  });

  await test('reports summary and CSV export', async () => {
    const r = (await call('/reports/summary', { token: manager })).data;
    assert.ok(r.totals.sales_count >= 3);
    assert.strictEqual(r.refunds.count, 1);
    assert.ok(r.topProducts.length > 0 && r.byPayment.length > 0);
    const csv = await call('/reports/export/sales.csv', { token: manager });
    assert.strictEqual(csv.status, 200); assert.match(csv.data, /^receipt_no,/);
  });

  await test('users: create, login, protect last admin, disable', async () => {
    const c = await call('/users', { method: 'POST', token: admin, body: { username: 'sam', full_name: 'Sam', role: 'cashier', password: 'secret1' } });
    assert.strictEqual(c.status, 201);
    assert.ok(await login('sam', 'secret1'));
    assert.strictEqual((await call('/users', { method: 'POST', token: admin, body: { username: 'sam', full_name: 'Dup', role: 'cashier', password: 'secret1' } })).status, 400);
    const me = (await call('/auth/me', { token: admin })).data.user;
    assert.strictEqual((await call(`/users/${me.id}`, { method: 'PUT', token: admin, body: { role: 'cashier' } })).status, 400);
    await call(`/users/${c.data.id}`, { method: 'PUT', token: admin, body: { active: false } });
    assert.strictEqual((await call('/auth/login', { method: 'POST', body: { username: 'sam', password: 'secret1' } })).status, 401);
  });

  await test('change password', async () => {
    const t = await login('manager', 'manager123');
    assert.strictEqual((await call('/auth/change-password', { method: 'POST', token: t, body: { current_password: 'wrong', new_password: 'newpass1' } })).status, 400);
    assert.strictEqual((await call('/auth/change-password', { method: 'POST', token: t, body: { current_password: 'manager123', new_password: 'newpass1' } })).status, 200);
    assert.ok(await login('manager', 'newpass1'));
  });

  await test('concurrent last-unit sales: only one succeeds, stock never negative', async () => {
    const x = (await call('/products', { method: 'POST', token: admin, body: { sku: 'LAST', name: 'Last one', price: 1, stock: 1 } })).data;
    const rs = await Promise.all([1, 2, 3, 4].map(() => call('/sales', { method: 'POST', token: cashier, body: { items: [{ product_id: x.id, quantity: 1 }], payment_method: 'card' } })));
    assert.strictEqual(rs.filter((r) => r.status === 201).length, 1);
    assert.strictEqual((await call(`/products/barcode/LAST`, { token: admin })).data.stock, 0);
  });

  await test('admin switches: payment methods, discounts, cashier limits are enforced by the server', async () => {
    const item = P('SNK-002'); // chocolate bar
    const sell = (extra = {}) => call('/sales', { method: 'POST', token: cashier, body: { items: [{ product_id: item.id, quantity: 2 }], payment_method: 'card', ...extra } });
    // cashier discount cap
    await call('/settings', { method: 'PUT', token: admin, body: { cashier_max_discount: '10' } });
    assert.strictEqual((await sell({ discount: { type: 'percent', value: 25 } })).status, 400);
    assert.strictEqual((await sell({ discount: { type: 'percent', value: 10 } })).status, 201);
    // managers are not capped
    const m = await call('/sales', { method: 'POST', token: manager, body: { items: [{ product_id: item.id, quantity: 2 }], payment_method: 'card', discount: { type: 'percent', value: 50 } } });
    assert.strictEqual(m.status, 201);
    // cashiers blocked from discounts entirely
    await call('/settings', { method: 'PUT', token: admin, body: { cashier_discount: '0' } });
    assert.strictEqual((await sell({ discount: { type: 'percent', value: 1 } })).status, 400);
    // all discounts off
    await call('/settings', { method: 'PUT', token: admin, body: { cashier_discount: '1', cashier_max_discount: '100', feature_discounts: '0' } });
    assert.strictEqual((await call('/sales', { method: 'POST', token: manager, body: { items: [{ product_id: item.id, quantity: 1 }], payment_method: 'card', discount: { type: 'percent', value: 5 } } })).status, 400);
    await call('/settings', { method: 'PUT', token: admin, body: { feature_discounts: '1' } });
    // payment method off
    await call('/settings', { method: 'PUT', token: admin, body: { pay_ewallet: '0' } });
    assert.strictEqual((await sell({ payment_method: 'ewallet' })).status, 400);
    // cannot turn off every method
    const all = await call('/settings', { method: 'PUT', token: admin, body: { pay_cash: '0', pay_card: '0', pay_other: '0' } });
    assert.strictEqual(all.status, 400);
    assert.strictEqual((await sell({ payment_method: 'card' })).status, 201); // rolled back, card still works
    await call('/settings', { method: 'PUT', token: admin, body: { pay_ewallet: '1' } });
    // only admins can change settings
    assert.strictEqual((await call('/settings', { method: 'PUT', token: manager, body: { feature_scanner: '0' } })).status, 403);
  });

  await test('feature switches: customers off blocks the API, sales history off for cashiers', async () => {
    await call('/settings', { method: 'PUT', token: admin, body: { feature_customers: '0', cashier_history: '0' } });
    assert.strictEqual((await call('/customers', { token: cashier })).status, 403);
    assert.strictEqual((await call('/sales', { token: cashier })).status, 403);
    assert.strictEqual((await call('/sales', { token: manager })).status, 200); // managers unaffected
    const s = (await call('/settings', { token: cashier })).data;
    assert.strictEqual(s.feature_customers, '0');
    await call('/settings', { method: 'PUT', token: admin, body: { feature_customers: '1', cashier_history: '1' } });
    assert.strictEqual((await call('/customers', { token: cashier })).status, 200);
  });

  await test('hold sales: park, list from another user, delete, switch off', async () => {
    const item = P('SNK-003');
    const h = await call('/held', { method: 'POST', token: cashier, body: { label: 'Table 4', cart: [{ product_id: item.id, quantity: 3 }], discount: { type: 'percent', value: 5 }, customer: null } });
    assert.strictEqual(h.status, 201);
    const list = (await call('/held', { token: manager })).data;
    assert.ok(list.some((x) => x.label === 'Table 4' && x.data.cart[0].quantity === 3));
    assert.strictEqual((await call('/held', { method: 'POST', token: cashier, body: { cart: [] } })).status, 400);
    assert.strictEqual((await call(`/held/${h.data.id}`, { method: 'DELETE', token: manager })).status, 200);
    assert.strictEqual((await call(`/held/${h.data.id}`, { method: 'DELETE', token: manager })).status, 404);
    await call('/settings', { method: 'PUT', token: admin, body: { feature_hold: '0' } });
    assert.strictEqual((await call('/held', { token: cashier })).status, 403);
    await call('/settings', { method: 'PUT', token: admin, body: { feature_hold: '1' } });
  });

  await test('shifts: disabled by default, then required for sales, cash reconciliation', async () => {
    assert.strictEqual((await call('/shifts/current', { token: cashier })).status, 403);
    await call('/settings', { method: 'PUT', token: admin, body: { feature_shifts: '1' } });
    const item = P('SNK-002');
    const sellCash = () => call('/sales', { method: 'POST', token: cashier, body: { items: [{ product_id: item.id, quantity: 1 }], payment_method: 'cash', amount_tendered: 50 } });
    const blocked = await sellCash();
    assert.strictEqual(blocked.status, 400); assert.match(blocked.data.error, /Open your shift/);
    assert.strictEqual((await call('/shifts/open', { method: 'POST', token: cashier, body: { opening_cash: -5 } })).status, 400);
    const o = await call('/shifts/open', { method: 'POST', token: cashier, body: { opening_cash: 100 } });
    assert.strictEqual(o.status, 201);
    assert.strictEqual((await call('/shifts/open', { method: 'POST', token: cashier, body: { opening_cash: 1 } })).status, 400);
    const sale = await sellCash(); assert.strictEqual(sale.status, 201);
    const cur = (await call('/shifts/current', { token: cashier })).data;
    assert.strictEqual(cur.sales_count, 1);
    assert.strictEqual(cur.cash_sales, sale.data.total);
    assert.strictEqual(cur.expected_cash, Math.round((100 + sale.data.total) * 100) / 100);
    const closed = await call('/shifts/close', { method: 'POST', token: cashier, body: { counted_cash: cur.expected_cash - 2, note: 'short' } });
    assert.strictEqual(closed.status, 200);
    assert.strictEqual(closed.data.difference, -2);
    assert.ok(closed.data.closed_at);
    assert.strictEqual((await call('/shifts/current', { token: cashier })).data, null);
    assert.strictEqual((await call('/shifts', { token: cashier })).status, 403);
    assert.ok((await call('/shifts', { token: manager })).data.some((x) => x.id === o.data.id && x.difference === -2));
    await call('/settings', { method: 'PUT', token: admin, body: { feature_shifts: '0' } });
  });

  await test('theft / damage / loss adjustments: note required, correct sign, logged by type', async () => {
    const c = await call('/products', { method: 'POST', token: manager, body: { sku: 'SH-1', name: 'Shrink item', price: 10, cost: 4, stock: 20 } });
    const id = c.data.id, adj = (body) => call(`/products/${id}/adjust-stock`, { method: 'POST', token: manager, body });
    assert.strictEqual((await adj({ type: 'theft', quantity: 2 })).status, 400);                 // note is required
    const th = await adj({ type: 'theft', quantity: 2, note: 'shoplifting on camera' });
    assert.strictEqual(th.status, 200); assert.strictEqual(th.data.stock, 18);
    assert.strictEqual((await adj({ type: 'damage', change: -3, note: 'dropped' })).data.stock, 15);
    assert.strictEqual((await adj({ type: 'loss', quantity: 1, note: 'missing at count' })).data.stock, 14);
    assert.strictEqual((await adj({ type: 'received', quantity: 6 })).data.stock, 20);
    assert.strictEqual((await adj({ type: 'received', change: -1 })).status, 400);               // wrong direction
    assert.strictEqual((await adj({ type: 'theft', change: 5, note: 'x' })).status, 400);        // wrong direction
    assert.strictEqual((await adj({ type: 'bogus', change: 1 })).status, 400);
    assert.strictEqual((await adj({ type: 'theft', quantity: 99, note: 'x' })).status, 400);     // cannot go below zero
    assert.strictEqual((await adj({ type: 'count_correction', change: -1, note: 'recount' })).data.stock, 19);
    assert.strictEqual((await call(`/products/${id}/adjust-stock`, { method: 'POST', token: cashier, body: { type: 'theft', quantity: 1, note: 'x' } })).status, 403);

    const mv = (await call(`/stock-movements?product_id=${id}`, { token: manager })).data;
    const theft = mv.find((m) => m.type === 'theft');
    assert.strictEqual(theft.change, -2); assert.strictEqual(theft.note, 'shoplifting on camera'); assert.strictEqual(theft.value, 8); // 2 x cost 4
    const shr = (await call('/stock-movements?type=shrinkage&limit=1000', { token: manager })).data;
    assert.ok(shr.length >= 3 && shr.every((m) => ['theft', 'damage', 'loss'].includes(m.type)));
    assert.strictEqual((await call('/stock-movements?type=sale', { token: manager })).data.every((m) => m.type === 'sale'), true);
  });

  await test('inventory report: opening + in - out = closing, shrinkage valued at cost, CSV export', async () => {
    const c = await call('/products', { method: 'POST', token: manager, body: { sku: 'RP-1', name: 'Report item', price: 10, cost: 3, stock: 50 } });
    const id = c.data.id, adj = (body) => call(`/products/${id}/adjust-stock`, { method: 'POST', token: manager, body });
    await call('/sales', { method: 'POST', token: cashier, body: { items: [{ product_id: id, quantity: 5 }], payment_method: 'card' } });
    await adj({ type: 'theft', quantity: 2, note: 'a' }); await adj({ type: 'damage', quantity: 3, note: 'b' }); await adj({ type: 'loss', quantity: 1, note: 'c' });
    await adj({ type: 'received', quantity: 10 }); await adj({ type: 'count_correction', change: 2, note: 'found 2' });
    const d = new Date(), pad = (n) => String(n).padStart(2, '0'), day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const r = (await call(`/reports/inventory?from=${day}&to=${day}`, { token: manager })).data;
    const row = r.rows.find((x) => x.sku === 'RP-1');
    assert.strictEqual(row.opening, 0);                                // created today: nothing before the period
    assert.strictEqual(row.received, 60);                              // 50 opening stock + 10 received
    assert.strictEqual(row.sold, 5); assert.strictEqual(row.theft, 2); assert.strictEqual(row.damage, 3); assert.strictEqual(row.loss, 1);
    assert.strictEqual(row.adjusted, 2);
    assert.strictEqual(row.closing, 50 + 10 - 5 - 2 - 3 - 1 + 2);
    assert.strictEqual(row.opening + row.received + row.returned - row.sold - row.theft - row.damage - row.loss + row.adjusted, row.closing);
    assert.strictEqual(row.shrink_value, 18);                          // (2+3+1) x cost 3
    const live = (await call(`/products/barcode/RP-1`, { token: manager })).data;
    assert.strictEqual(row.closing, live.stock);
    assert.strictEqual(r.totals.closing, r.rows.reduce((s, x) => s + x.closing, 0));
    // a period in the past sees none of today's movement; stock is worked back to what it was then
    const past = (await call('/reports/inventory?from=2000-01-01&to=2000-01-31', { token: manager })).data;
    assert.ok(!past.rows.some((x) => x.sku === 'RP-1') || past.rows.find((x) => x.sku === 'RP-1').closing === 0);
    assert.strictEqual((await call('/reports/inventory', { token: cashier })).status, 403);
    const csv = await call(`/reports/export/inventory-movement.csv?from=${day}&to=${day}`, { token: manager });
    assert.strictEqual(csv.status, 200); assert.match(csv.data, /^sku,name,category,opening,received/); assert.match(csv.data, /RP-1,Report item/);
  });

  await test('receipt details: TIN, tax status, extra text boxes, invoice numbering, customer TIN', async () => {
    const put = (body, token = admin) => call('/settings', { method: 'PUT', token, body });
    const r = await put({ store_tin: '123-456-789-000', tax_status: 'vat', store_legal_name: 'My Store Trading Inc.', permit_no: 'PTU-001', machine_id: 'POS-7',
      receipt_title: 'SALES INVOICE', receipt_header_extra: 'Branch: Main\nTel 123', receipt_footer_extra: 'THIS SERVES AS YOUR SALES INVOICE', receipt_prefix: 'SI-', receipt_digits: '8' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.store_tin, '123-456-789-000'); assert.strictEqual(r.data.receipt_header_extra, 'Branch: Main\nTel 123');
    assert.strictEqual((await call('/settings', { token: cashier })).data.tax_status, 'vat');        // cashier's register needs these to print
    assert.strictEqual((await put({ store_tin: 'x' }, manager)).status, 403);                         // admin only
    assert.strictEqual((await put({ tax_status: 'weird' })).status, 400);
    assert.strictEqual((await put({ receipt_prefix: 'bad prefix!' })).status, 400);
    assert.strictEqual((await put({ receipt_digits: '0' })).status, 400);
    const cust = (await call('/customers', { method: 'POST', token: cashier, body: { name: 'Acme Corp', tin: '999-888-777-000', address: '1 Business Rd' } })).data;
    assert.strictEqual(cust.tin, '999-888-777-000');
    const water = (await call('/products', { token: admin })).data.find((p) => p.sku === 'BEV-002');
    const next = Number((await call('/settings', { token: admin })).data.next_invoice_no);
    const sale = (await call('/sales', { method: 'POST', token: cashier, body: { items: [{ product_id: water.id, quantity: 1 }], payment_method: 'card', customer_id: cust.id } })).data;
    assert.strictEqual(sale.receipt_no, 'SI-' + String(next).padStart(8, '0'));
    assert.strictEqual(sale.customer_tin, '999-888-777-000'); assert.strictEqual(sale.customer_address, '1 Business Rd');
    assert.strictEqual((await call('/settings', { token: admin })).data.next_invoice_no, String(next + 1));
    // the next number may be raised but never lowered once sales exist
    assert.strictEqual((await put({ next_invoice_no: '5000' })).data.next_invoice_no, '5000');
    assert.strictEqual((await put({ next_invoice_no: '10' })).status, 400);
    const s2 = (await call('/sales', { method: 'POST', token: cashier, body: { items: [{ product_id: water.id, quantity: 1 }], payment_method: 'card' } })).data;
    assert.strictEqual(s2.receipt_no, 'SI-00005000');
    await put({ receipt_prefix: 'INV-', receipt_digits: '6', tax_status: '', next_invoice_no: '5001' });
  });

  await test('backup download is admin-only and is a valid SQLite file', async () => {
    assert.strictEqual((await fetch(base + '/admin/backup', { headers: { Authorization: 'Bearer ' + manager } })).status, 403);
    const r = await fetch(base + '/admin/backup', { headers: { Authorization: 'Bearer ' + admin } });
    assert.strictEqual(r.status, 200);
    const buf = Buffer.from(await r.arrayBuffer());
    assert.strictEqual(buf.slice(0, 15).toString(), 'SQLite format 3');
  });

  await test('admin controls which menu tabs each account sees', async () => {
    const me = async (tok) => (await call('/auth/me', { token: tok })).data.user.menu;
    const put = (b) => call('/settings', { method: 'PUT', token: admin, body: b });
    // defaults: cashier sees register, sales, customers, shift, settings only
    assert.deepStrictEqual(await me(cashier), ['register', 'sales', 'customers', 'shift', 'settings']);
    assert.strictEqual((await me(admin)).length, 9);
    // role default changed by the admin
    assert.strictEqual((await put({ menu_cashier: ['register', 'settings'] })).status, 200);
    assert.deepStrictEqual(await me(cashier), ['register', 'settings']);
    // hidden Sales tab is also blocked on the server for that cashier
    assert.strictEqual((await call('/sales', { token: cashier })).status, 403);
    // at least one tab required; non-admin cannot change it
    assert.strictEqual((await put({ menu_cashier: [] })).status, 400);
    assert.strictEqual((await call('/settings', { method: 'PUT', token: cashier, body: { menu_cashier: ['register'] } })).status, 403);
    // a cashier can never be given a manager-only tab
    await put({ menu_cashier: ['register', 'reports', 'users'] });
    assert.deepStrictEqual(await me(cashier), ['register']);
    // per-user override beats the role default; null goes back to it
    const cu = (await call('/users', { token: admin })).data.find((u) => u.username === 'cashier');
    const r = await call(`/users/${cu.id}`, { method: 'PUT', token: admin, body: { menu: ['register', 'sales', 'settings'] } });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.deepStrictEqual(await me(cashier), ['register', 'sales', 'settings']);
    await call(`/users/${cu.id}`, { method: 'PUT', token: admin, body: { menu: null } });
    assert.deepStrictEqual(await me(cashier), ['register']);
    await put({ menu_cashier: ['register', 'sales', 'customers', 'shift', 'settings'] });
    assert.strictEqual((await call('/sales', { token: cashier })).status, 200);
  });

  await test('custom role name ("Other") keeps permissions of its base role', async () => {
    const r = await call('/users', { method: 'POST', token: admin, body: { username: 'sup1', full_name: 'Sam Supervisor', role: 'manager', role_title: 'Supervisor', password: 'secret1' } });
    assert.strictEqual(r.status, 201, JSON.stringify(r.data));
    assert.strictEqual(r.data.role_title, 'Supervisor');
    const tok = await login('sup1', 'secret1');
    const me = (await call('/auth/me', { token: tok })).data.user;
    assert.strictEqual(me.role_title, 'Supervisor'); assert.strictEqual(me.role, 'manager');
    assert.strictEqual((await call('/reports/summary', { token: tok })).status, 200);
    assert.strictEqual((await call('/users', { token: tok })).status, 403);
    const back = await call(`/users/${r.data.id}`, { method: 'PUT', token: admin, body: { role_title: '' } });
    assert.strictEqual(back.data.role_title, null);
  });

  await test('custom abilities: a cashier-level user can be given only the extras chosen', async () => {
    const mk = await call('/users', { method: 'POST', token: admin, body: { username: 'clerk1', full_name: 'Stock Clerk', role: 'cashier', role_title: 'Stock clerk', perms: ['products', 'bogus'], password: 'secret1' } });
    assert.strictEqual(mk.status, 201, JSON.stringify(mk.data));
    assert.deepStrictEqual(mk.data.perms, ['products']);
    const tok = await login('clerk1', 'secret1');
    const me = (await call('/auth/me', { token: tok })).data.user;
    assert.ok(me.menu.includes('inventory') && !me.menu.includes('reports') && !me.menu.includes('users'), me.menu.join());
    const prod = (await call('/products', { token: tok })).data[0];
    assert.strictEqual((await call(`/products/${prod.id}/adjust-stock`, { method: 'POST', token: tok, body: { type: 'received', quantity: 1 } })).status, 200);
    assert.strictEqual((await call('/reports/summary', { token: tok })).status, 403);   // not granted
    assert.strictEqual((await call('/sales/1/refund', { method: 'POST', token: tok, body: {} })).status, 403); // not granted
    assert.strictEqual((await call('/users', { token: tok })).status, 403);
    // switching the person to manager clears the extras
    const r = await call(`/users/${mk.data.id}`, { method: 'PUT', token: admin, body: { role: 'manager' } });
    assert.deepStrictEqual(r.data.perms, []);
  });

  await test('store logo: admin-only, images only, shown on the sign-in screen, removable', async () => {
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const put = (t, b) => call('/settings', { method: 'PUT', token: t, body: b });
    assert.strictEqual((await put(cashier, { store_logo: png })).status, 403);
    assert.strictEqual((await put(admin, { store_logo: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' })).status, 400);
    assert.strictEqual((await put(admin, { store_logo: 'javascript:alert(1)' })).status, 400);
    assert.strictEqual((await put(admin, { store_logo: png })).data.store_logo, png);
    assert.strictEqual((await call('/branding')).data.store_logo, png);          // no login needed
    assert.strictEqual((await put(admin, { store_name: 'Renamed' })).data.store_logo, png); // other saves keep it
    assert.strictEqual((await put(admin, { store_logo: '' })).data.store_logo, '');
    await put(admin, { store_name: 'My Store' });
  });

  server.close();
  console.log(`\n${passed} tests passed${process.exitCode ? ' (with failures)' : ''}\n`);
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(process.exitCode || 0);
})();
