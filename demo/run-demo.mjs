// npm run demo:script -> walks through a day at the shop in the terminal,
// using the same HTTP calls the browser pages make.
import { pathToFileURL } from 'node:url';
import { startDemo } from './backend.mjs';

export async function runDemo({ log = console.log } = {}) {
  // The owner account is the default; a manager and a staff helper are added
  // here only to show the optional roles.
  const d = await startDemo({ roles: ['admin', 'manager', 'staff'] });
  const post = async (path, body, token, anon = 'demo-anon-key') => {
    const r = await fetch(d.url + path, {
      method: 'POST',
      headers: { apikey: anon, 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body ?? {}),
    });
    const data = await r.json();
    return { status: r.status, data };
  };
  const result = {};
  try {
    const cat = (await post('/rest/v1/rpc/catalogue')).data;
    log(`1. A visitor opens the shop and sees ${cat.length} products.`);
    const mug = cat.find((p) => p.slug === 'ceramic-mug');
    const candle = cat.find((p) => p.slug === 'soy-candle');

    const tampered = await post('/functions/v1/create-checkout', {
      items: [{ product_id: mug.id, qty: 2, price_cents: 1 }], total_cents: 1, coupon: 'welcome10',
      customer: { name: 'Sam Example', contact: 'sam@example.com' },
    });
    result.webTotal = tampered.data.total_cents;
    log(`2. They check out 2 mugs with a coupon and try to send their own price. Server total: ${tampered.data.total_cents} cents (2 x 1400 less 10%).`);
    const ref = new URL(tampered.data.checkout_url).searchParams.get('fake_ref');

    result.firstPay = (await d.payFake(ref)).outcome;
    result.secondPay = (await d.payFake(ref)).outcome;
    log(`3. The payment provider confirms: "${result.firstPay}". A second confirmation for the same order: "${result.secondPay}".`);

    const oversell = await post('/functions/v1/create-checkout', {
      items: [{ product_id: candle.id, qty: 3 }], customer: { name: 'Alex', contact: 'alex@example.com' },
    });
    result.oversellStatus = oversell.status;
    log(`4. Someone tries to buy 3 candles when 2 are left: ${oversell.status} "${oversell.data.error}".`);

    const login = async (role) => {
      const u = d.users.find((x) => x.role === role);
      return (await post('/auth/v1/token?grant_type=password', { email: u.email, password: u.password })).data.access_token;
    };
    const staff = await login('staff');
    const sale = await post('/rest/v1/rpc/counter_sale', {
      items: [{ product_id: candle.id, qty: 2 }], coupon: null, payment_method: 'cash', customer_name: '', customer_contact: '',
    }, staff);
    result.counterTotal = sale.data.total_cents;
    log(`5. In person, a helper sells the last 2 candles for cash: ${sale.data.total_cents} cents recorded.`);

    const staffView = (await post('/rest/v1/rpc/staff_products', {}, staff)).data;
    result.staffSeesCost = staffView.some((p) => p.cost_cents != null);
    const manager = await login('manager');
    const mgrView = (await post('/rest/v1/rpc/staff_products', {}, manager)).data;
    result.managerSeesCost = mgrView.some((p) => p.cost_cents != null);
    log(`6. Optional roles: a staff helper sees cost prices: ${result.staffSeesCost}. A manager sees them: ${result.managerSeesCost}.`);

    const visitorOrders = await post('/rest/v1/rpc/staff_orders', { max_rows: 10 });
    result.visitorOrdersStatus = visitorOrders.status;
    log(`7. A visitor asks for the order list directly: ${visitorOrders.status} "${visitorOrders.data.message}".`);

    const orders = (await post('/rest/v1/rpc/staff_orders', { max_rows: 10 }, manager)).data;
    const web = orders.find((o) => o.channel === 'web');
    await post('/rest/v1/rpc/mark_fulfilled', { order_id: web.id }, manager);
    result.orders = orders.length;
    log(`8. The manager sees ${orders.length} orders and marks the web order as sent.`);

    const health = await fetch(`${d.url}/functions/v1/health-check`, { method: 'POST', headers: { 'x-cron-secret': d.keys.cron } }).then((r) => r.json());
    result.health = health.report;
    log(`9. The nightly check: ${health.report.paid_last_24h} paid orders, ${health.report.takings_last_24h_cents} cents taken, low stock: ${health.report.low_stock.map((p) => p.slug).join(', ')}.`);
  } finally {
    await d.close();
  }
  return result;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runDemo();
}
