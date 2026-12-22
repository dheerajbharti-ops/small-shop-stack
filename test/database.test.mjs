// The security rules live in the database, so most tests are here.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { freshDb, as, addUser } from './db.mjs';

let db, admin, manager, staff, stranger;
const one = async (role, uid, sql, params) => (await as(db, role, uid, (t) => t.query(sql, params))).rows[0];
const fails = (p, re) => assert.rejects(p, re);
const items = (arr) => JSON.stringify(arr);

before(async () => {
  db = await freshDb();
  admin = await addUser(db, 'a@shop.test', 'admin');
  manager = await addUser(db, 'm@shop.test', 'manager');
  staff = await addUser(db, 's@shop.test', 'staff');
  stranger = await addUser(db, 'x@shop.test', null); // signed up, but not staff
});

test('visitors see the catalogue but no table, cost or order data', async () => {
  const rows = (await as(db, 'anon', null, (t) => t.query('select * from public.catalogue()'))).rows;
  assert.equal(rows.length, 6);
  assert.ok(!('cost_cents' in rows[0]) && !('stock' in rows[0]));
  for (const table of ['products', 'product_costs', 'orders', 'coupons', 'staff', 'payment_events'])
    await fails(as(db, 'anon', null, (t) => t.query(`select * from public.${table}`)), /permission denied/);
  await fails(one('anon', null, `select public.staff_orders()`), /permission denied/);
  await fails(one('anon', null, `select public.start_checkout('[]', null, 'a', 'b')`), /permission denied/);
  await fails(one('anon', null, `select public.mark_order_paid('fake','e','r',1)`), /permission denied/);
});

test('catalogue hides exact stock above 10', async () => {
  const r = await one('anon', null, `select in_stock from public.catalogue() where slug = 'enamel-pin'`);
  assert.equal(r.in_stock, 10);
});

test('a signed-in user who is not staff gets nothing', async () => {
  assert.equal((await one('authenticated', stranger, `select public.staff_products() p`)).p.length, 0);
  assert.equal((await one('authenticated', stranger, `select public.staff_orders() o`)).o.length, 0);
  await fails(one('authenticated', stranger, `select public.counter_sale($1, null, 'cash')`, [items([{ product_id: 1, qty: 1 }])]), /staff only/);
});

test('quote prices from the database and checks the basket', async () => {
  const q = (await one('anon', null, `select public.quote($1, 'welcome10') q`, [items([{ product_id: 1, qty: 3, price_cents: 1 }])])).q;
  assert.deepEqual([q.subtotal_cents, q.discount_cents, q.total_cents], [4200, 420, 3780]);
  await fails(one('anon', null, `select public.quote($1)`, [items([{ product_id: 1, qty: 0 }])]), /quantity/);
  await fails(one('anon', null, `select public.quote($1)`, [items([{ product_id: 999, qty: 1 }])]), /not for sale/);
  await fails(one('anon', null, `select public.quote($1)`, [items([{ product_id: 1, qty: 1 }, { product_id: 1, qty: 1 }])]), /twice/);
  await fails(one('anon', null, `select public.quote($1, 'NOPE')`, [items([{ product_id: 1, qty: 1 }])]), /coupon/);
});

test('checkout holds stock, refuses to oversell, and releases on expiry', async () => {
  const stock = async (slug) => (await db.query('select stock from public.products where slug = $1', [slug])).rows[0].stock;
  const before = await stock('coaster-set');
  const o = (await one('service_role', null, `select public.start_checkout($1, null, 'A', 'a@example.com') o`,
    [items([{ product_id: 2, qty: 4 }])])).o;
  assert.equal(await stock('coaster-set'), before - 4);
  await fails(one('service_role', null, `select public.start_checkout($1, null, 'B', 'b@example.com')`,
    [items([{ product_id: 2, qty: 3 }])]), /not enough stock/);
  assert.equal(await stock('coaster-set'), before - 4, 'a failed checkout changes nothing');
  await db.query(`update public.orders set expires_at = now() - interval '1 minute' where id = $1`, [o.order_id]);
  const n = (await one('service_role', null, `select public.expire_pending_orders() n`)).n;
  assert.ok(n >= 1);
  assert.equal(await stock('coaster-set'), before);
  const status = (await db.query('select status from public.orders where id = $1', [o.order_id])).rows[0].status;
  assert.equal(status, 'expired');
});

test('webhook marking is idempotent and checks the amount', async () => {
  const o = (await one('service_role', null, `select public.start_checkout($1, null, 'C', 'c@example.com') o`,
    [items([{ product_id: 3, qty: 2 }])])).o;
  await one('service_role', null, `select public.attach_provider_ref($1, 'fake', $2)`, [o.order_id, `ref_${o.order_id}`]);
  const pay = (ev, amount) => one('service_role', null, `select public.mark_order_paid('fake', $1, $2, $3) r`, [ev, `ref_${o.order_id}`, amount]);
  assert.equal((await pay('ev1', o.total_cents - 1)).r, 'amount_mismatch');
  assert.equal((await pay('ev1', o.total_cents)).r, 'duplicate_event');
  assert.equal((await pay('ev2', o.total_cents)).r, 'paid');
  assert.equal((await pay('ev3', o.total_cents)).r, 'already_paid');
  assert.equal((await one('service_role', null, `select public.mark_order_paid('fake', 'ev4', 'nope', 1) r`)).r, 'unknown_order');
});

test('money paid after the hold expired is kept and flagged if stock is gone', async () => {
  const o = (await one('service_role', null, `select public.start_checkout($1, null, 'D', 'd@example.com', hold_minutes => 0) o`,
    [items([{ product_id: 4, qty: 2 }])])).o; // takes both candles
  await one('service_role', null, `select public.attach_provider_ref($1, 'fake', $2)`, [o.order_id, `late_${o.order_id}`]);
  await one('service_role', null, `select public.expire_pending_orders()`);
  await one('authenticated', staff, `select public.counter_sale($1, null, 'cash')`, [items([{ product_id: 4, qty: 2 }])]);
  const r = (await one('service_role', null, `select public.mark_order_paid('fake', 'late1', $1, $2) r`, [`late_${o.order_id}`, o.total_cents])).r;
  assert.equal(r, 'paid');
  const row = (await db.query('select status, needs_attention from public.orders where id = $1', [o.order_id])).rows[0];
  assert.equal(row.status, 'paid');
  assert.match(row.needs_attention, /refund or restock/);
});

test('single-use coupons run out, including while web checkouts are still unpaid', async () => {
  await db.query(`insert into public.coupons (code, percent_off, max_uses) values ('ONCE-ONLY', 20, 1), ('WEB-ONCE', 20, 1)`);
  await one('authenticated', staff, `select public.counter_sale($1, 'once-only', 'cash')`, [items([{ product_id: 5, qty: 1 }])]);
  await fails(one('authenticated', staff, `select public.counter_sale($1, 'once-only', 'cash')`, [items([{ product_id: 5, qty: 1 }])]), /coupon not valid/);
  const o = (await one('service_role', null, `select public.start_checkout($1, 'web-once', 'E', 'e@example.com') o`, [items([{ product_id: 5, qty: 1 }])])).o;
  await fails(one('service_role', null, `select public.start_checkout($1, 'web-once', 'F', 'f@example.com')`, [items([{ product_id: 5, qty: 1 }])]), /coupon not valid/);
  await one('service_role', null, `select public.cancel_pending_order($1)`, [o.order_id]);
  assert.equal((await db.query(`select uses from public.coupons where code = 'WEB-ONCE'`)).rows[0].uses, 0, 'use given back');
});

test('checkout limits: a new checkout replaces the visitor\'s open one, five tries per 10 minutes, 10 of a product', async () => {
  const stock = async () => (await db.query(`select stock from public.products where id = 5`)).rows[0].stock;
  const start = (key) => one('service_role', null, `select public.start_checkout($1, null, 'R', 'r@example.com', $2) o`, [items([{ product_id: 5, qty: 1 }]), key]);
  const before = await stock();
  const o = (await start('visitor-1')).o;
  await start('visitor-1'); // the shopper came back from the payment page and pressed Pay again
  const old = (await db.query(`select status from public.orders where id = $1`, [o.order_id])).rows[0].status;
  assert.equal(old, 'cancelled', 'the first checkout was replaced');
  assert.equal(await stock(), before - 1, 'only one checkout holds stock');
  await db.query(`update public.orders set provider = 'fake', provider_ref = 'ref-old' where id = $1`, [o.order_id]);
  assert.equal((await one('service_role', null, `select public.mark_order_paid('fake', 'evt-replaced', 'ref-old', $1) r`, [o.total_cents])).r, 'paid');
  const flag = (await db.query(`select needs_attention from public.orders where id = $1`, [o.order_id])).rows[0].needs_attention;
  assert.match(flag, /replaced by a newer one/, 'a payment on a replaced page is flagged');
  for (let i = 0; i < 3; i++) await start('visitor-1'); // tries 3-5
  await fails(start('visitor-1'), /too many checkouts/, 'sixth try in 10 minutes');
  await fails(one('service_role', null, `select public.start_checkout($1, null, 'R', 'r@example.com', 'visitor-2')`, [items([{ product_id: 5, qty: 11 }])]), /quantity must be 1 to 10/);
  const big = (await one('authenticated', staff, `select public.counter_sale($1, null, 'cash') o`, [items([{ product_id: 5, qty: 12 }])])).o;
  assert.equal(big.total_cents, 6000, 'counter sales may sell more than 10');
});

test('every checkout first releases holds that have run out', async () => {
  const stock = async () => (await db.query(`select stock from public.products where slug = 'ceramic-mug'`)).rows[0].stock;
  const before = await stock();
  await one('service_role', null, `select public.start_checkout($1, null, 'H', 'h@example.com', hold_minutes => 0)`, [items([{ product_id: 1, qty: 2 }])]);
  assert.equal(await stock(), before - 2);
  await one('service_role', null, `select public.start_checkout($1, null, 'I', 'i@example.com')`, [items([{ product_id: 3, qty: 1 }])]);
  assert.equal(await stock(), before, 'the expired hold was released by the next checkout');
});

test('the provider can release an unused payment page at once', async () => {
  const o = (await one('service_role', null, `select public.start_checkout($1, null, 'J', 'j@example.com') o`, [items([{ product_id: 1, qty: 1 }])])).o;
  await one('service_role', null, `select public.attach_provider_ref($1, 'fake', $2)`, [o.order_id, `exp_${o.order_id}`]);
  await one('service_role', null, `select public.release_by_provider_ref('fake', $1)`, [`exp_${o.order_id}`]);
  assert.equal((await db.query('select status from public.orders where id = $1', [o.order_id])).rows[0].status, 'expired');
  await fails(one('service_role', null, `select public.attach_provider_ref($1, 'fake', 'late')`, [o.order_id]), /no longer open/);
});

test('a wrong-currency payment is flagged, not counted', async () => {
  const o = (await one('service_role', null, `select public.start_checkout($1, null, 'K', 'k@example.com') o`, [items([{ product_id: 1, qty: 1 }])])).o;
  await one('service_role', null, `select public.attach_provider_ref($1, 'fake', $2)`, [o.order_id, `cur_${o.order_id}`]);
  const r = (await one('service_role', null, `select public.mark_order_paid('fake', 'cur1', $1, $2, false) r`, [`cur_${o.order_id}`, o.total_cents])).r;
  assert.equal(r, 'wrong_currency');
  const row = (await db.query('select status, needs_attention from public.orders where id = $1', [o.order_id])).rows[0];
  assert.equal(row.status, 'pending');
  assert.match(row.needs_attention, /wrong currency/);
  await one('authenticated', manager, `select public.clear_attention($1)`, [o.order_id]);
  await fails(one('authenticated', staff, `select public.clear_attention($1)`, [o.order_id]), /managers only/);
});

test('managers cannot edit stock or coupon counts directly', async () => {
  await fails(as(db, 'authenticated', manager, (t) => t.query('update public.products set stock = 0')), /permission denied/);
  await fails(as(db, 'authenticated', manager, (t) => t.query('update public.coupons set uses = 0')), /permission denied/);
  await as(db, 'authenticated', manager, (t) => t.query(`update public.products set name = name || '' where id = 1`));
});

test('stock is adjusted by a number of units and every change is audited', async () => {
  const n = (await one('authenticated', manager, `select public.adjust_stock(3, 5) n`)).n;
  await fails(one('authenticated', manager, `select public.adjust_stock(3, -1000)`), /below zero/);
  await fails(one('authenticated', staff, `select public.adjust_stock(3, 5)`), /managers only/);
  await one('authenticated', manager, `select public.save_product($1)`, [JSON.stringify({ id: 3, price_cents: 950 })]);
  const log = (await db.query(`select action, actor from public.audit_log order by id desc limit 2`)).rows;
  assert.deepEqual(log.map((r) => r.action), ['update products', 'adjust_stock']);
  assert.ok(log.every((r) => r.actor === manager));
  assert.ok(n > 0);
});

test('tables and functions added later stay closed to visitors', async () => {
  await db.exec(`create table public.later_table (x int); create function public.later_fn() returns int language sql as 'select 1'`);
  await fails(as(db, 'anon', null, (t) => t.query('select * from public.later_table')), /permission denied/);
  await fails(as(db, 'anon', null, (t) => t.query('select public.later_fn()')), /permission denied/);
  await db.exec(`drop table public.later_table; drop function public.later_fn()`);
});

test('roles: staff sell and read; managers see costs and all orders; admins manage people', async () => {
  const sp = (await one('authenticated', staff, 'select public.staff_products() p')).p;
  assert.ok(sp.length > 0 && sp.every((p) => p.cost_cents === null));
  const mp = (await one('authenticated', manager, 'select public.staff_products() p')).p;
  assert.ok(mp.every((p) => Number.isInteger(p.cost_cents)));
  const costRows = await as(db, 'authenticated', staff, (t) => t.query('select * from public.product_costs'));
  assert.equal(costRows.rows.length, 0, 'staff get no cost rows even reading the table directly');

  await fails(one('authenticated', staff, `select public.save_product($1)`, [JSON.stringify({ id: 1, price_cents: 1 })]), /not found or not allowed/);
  await fails(one('authenticated', staff, `select public.save_coupon('FREE-STUFF', 90, null, null, true)`), /row-level security/);
  await fails(as(db, 'authenticated', manager, (t) => t.query('delete from public.products where id = 1')), /permission denied/);
  const id = (await one('authenticated', manager, `select public.save_product($1) id`,
    [JSON.stringify({ slug: 'new-thing', name: 'New thing', price_cents: 700, stock: 3, cost_cents: 300 })])).id;
  assert.ok(id > 0);

  const so = (await one('authenticated', staff, 'select public.staff_orders() o')).o;
  assert.ok(so.length > 0 && so.every((o) => o.channel === 'counter'));
  const mo = (await one('authenticated', manager, 'select public.staff_orders() o')).o;
  assert.ok(mo.some((o) => o.channel === 'web'));

  await fails(one('authenticated', manager, `select public.set_staff($1, 'admin', true)`, [staff]), /admins only/);
  await fails(one('authenticated', admin, `select public.set_staff($1, 'staff', true)`, [admin]), /own role/);
  await fails(as(db, 'authenticated', admin, (t) => t.query(`update public.staff set role = 'staff' where user_id = $1`, [admin])), /permission denied/);
  assert.equal((await db.query('select role from public.staff where user_id = $1', [admin])).rows[0].role, 'admin', 'no direct self-demotion');
  await one('authenticated', admin, `select public.set_staff($1, 'manager', true)`, [staff]);
  assert.equal((await db.query('select role from public.staff where user_id = $1', [staff])).rows[0].role, 'manager');
  await one('authenticated', admin, `select public.set_staff($1, 'staff', false)`, [staff]);
  await fails(one('authenticated', staff, `select public.counter_sale($1, null, 'cash')`, [items([{ product_id: 3, qty: 1 }])]), /staff only/);
  await one('authenticated', admin, `select public.set_staff($1, 'staff', true)`, [staff]);
});

test('staff cannot change prices or roles by writing to tables directly', async () => {
  await as(db, 'authenticated', staff, (t) => t.query('update public.products set price_cents = 1'));
  assert.ok((await db.query('select min(price_cents) m from public.products')).rows[0].m > 1);
  await fails(as(db, 'authenticated', staff, (t) => t.query(`update public.staff set role = 'admin' where user_id = $1`, [staff])), /permission denied/);
  assert.equal((await db.query('select role from public.staff where user_id = $1', [staff])).rows[0].role, 'staff');
  await fails(as(db, 'authenticated', manager, (t) => t.query(`update public.orders set status = 'paid'`)), /permission denied/);
});
