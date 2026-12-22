// Edge Function code, run in Node with fetch mocked out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { stripeProvider, fakeProvider, signFakeEvent } from '../supabase/functions/_shared/providers.ts';
import { makeHandler as checkout } from '../supabase/functions/create-checkout/handler.ts';
import { makeHandler as webhook } from '../supabase/functions/payment-webhook/handler.ts';
import { makeHandler as health } from '../supabase/functions/health-check/handler.ts';

const settings = {
  SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'service-test', SITE_URL: 'https://shop.invalid',
  SITE_ORIGIN: 'https://shop.invalid', SHOP_CURRENCY: 'USD', PAYMENT_PROVIDER: 'stripe',
  STRIPE_SECRET_KEY: 'test-only-not-a-key', STRIPE_WEBHOOK_SECRET: 'whsec_test_only', CRON_SECRET: 'cron-test-secret-0123456789abcdef',
};
const envOf = (over = {}) => (n) => ({ ...settings, ...over })[n];

// Records every outgoing call and answers RPCs from a table of canned replies.
function fakeFetch(replies) {
  const calls = [];
  const f = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const u = String(url);
    for (const [match, reply] of Object.entries(replies)) {
      if (u.includes(match)) {
        const r = typeof reply === 'function' ? reply(init) : reply;
        return new Response(JSON.stringify(r.body ?? r), { status: r.status ?? 200 });
      }
    }
    return new Response('{}', { status: 404 });
  };
  f.calls = calls;
  return f;
}

const stripeSig = (secret, body, t = Math.floor(Date.now() / 1000)) =>
  `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
const paidEvent = (over = {}) => JSON.stringify({
  id: 'evt_1', type: 'checkout.session.completed',
  data: { object: { id: 'cs_1', payment_status: 'paid', amount_total: 2520, currency: 'usd', ...over } },
});

test('stripe webhook signature: good, tampered, stale, missing', async () => {
  const p = stripeProvider(envOf(), fetch);
  const body = paidEvent();
  const ok = await p.verifyWebhook(body, new Headers({ 'stripe-signature': stripeSig('whsec_test_only', body) }));
  assert.deepEqual(ok, { kind: 'paid', id: 'evt_1', ref: 'cs_1', amountCents: 2520, currency: 'USD' });
  const exp = JSON.stringify({ id: 'evt_2', type: 'checkout.session.expired', data: { object: { id: 'cs_1' } } });
  assert.deepEqual(await p.verifyWebhook(exp, new Headers({ 'stripe-signature': stripeSig('whsec_test_only', exp) })), { kind: 'expired', id: 'evt_2', ref: 'cs_1' });
  await assert.rejects(p.verifyWebhook(body.replace('2520', '1'), new Headers({ 'stripe-signature': stripeSig('whsec_test_only', body) })), /bad signature/);
  await assert.rejects(p.verifyWebhook(body, new Headers({ 'stripe-signature': stripeSig('wrong', body) })), /bad signature/);
  await assert.rejects(p.verifyWebhook(body, new Headers({ 'stripe-signature': stripeSig('whsec_test_only', body, 1000) })), /too old/);
  await assert.rejects(p.verifyWebhook(body, new Headers()), /missing/);
  const unpaid = paidEvent({ payment_status: 'unpaid' });
  assert.equal(await p.verifyWebhook(unpaid, new Headers({ 'stripe-signature': stripeSig('whsec_test_only', unpaid) })), null);
});

test('stripe checkout sends the server amount and an idempotency key', async () => {
  const f = fakeFetch({ 'api.stripe.com': { id: 'cs_9', url: 'https://pay.invalid/cs_9' } });
  const r = await stripeProvider(envOf(), f).createCheckout({ orderId: 'order-123', amountCents: 999, currency: 'USD', successUrl: 's', cancelUrl: 'c' });
  assert.deepEqual(r, { url: 'https://pay.invalid/cs_9', ref: 'cs_9' });
  const sent = new URLSearchParams(String(f.calls[0].init.body));
  assert.equal(sent.get('line_items[0][price_data][unit_amount]'), '999');
  assert.equal(f.calls[0].init.headers['Idempotency-Key'], 'order-123');
});

test('server key: legacy key first, else the default new secret key, sent as apikey only', async () => {
  const { serviceKey, serviceHeaders } = await import('../supabase/functions/_shared/env.ts');
  assert.equal(serviceKey(envOf()), 'service-test');
  const newOnly = (n) => ({ SUPABASE_SECRET_KEYS: JSON.stringify({ default: 'sb_secret_example' }) })[n];
  assert.equal(serviceKey(newOnly), 'sb_secret_example');
  assert.deepEqual(serviceHeaders('sb_secret_example'), { apikey: 'sb_secret_example' });
  assert.equal(serviceHeaders('eyJabc').Authorization, 'Bearer eyJabc');
  assert.throws(() => serviceKey(() => undefined), /missing setting/);
});

test('fake provider refuses to run unless switched on and local', () => {
  assert.throws(() => fakeProvider(envOf()), /switched off/);
  assert.throws(() => fakeProvider(envOf({ ALLOW_FAKE_PAYMENTS: 'true' })), /local database/);
  assert.ok(fakeProvider(envOf({ ALLOW_FAKE_PAYMENTS: 'true', SUPABASE_URL: 'http://127.0.0.1:54321' })));
});

test('checkout ignores prices from the browser and uses the database total', async () => {
  const f = fakeFetch({
    'rpc/start_checkout': (init) => {
      const args = JSON.parse(init.body);
      assert.deepEqual(args.items, [{ product_id: 1, qty: 2 }], 'only id and qty are passed on');
      return { order_id: 'o-1', total_cents: 2800, discount_cents: 0 };
    },
    'api.stripe.com': (init) => {
      assert.equal(new URLSearchParams(String(init.body)).get('line_items[0][price_data][unit_amount]'), '2800');
      return { id: 'cs_1', url: 'https://pay.invalid/cs_1' };
    },
    'rpc/attach_provider_ref': {},
  });
  const res = await checkout(envOf(), f)(new Request('https://x/', { method: 'POST', body: JSON.stringify({
    items: [{ product_id: 1, qty: 2, price_cents: 1 }], total_cents: 1, customer: { name: 'A', contact: 'a@example.com' } }) }));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).checkout_url, 'https://pay.invalid/cs_1');
});

test('the rate-limit key ignores a forged start of X-Forwarded-For', async () => {
  const keys = [];
  const f = fakeFetch({ 'rpc/start_checkout': (init) => { keys.push(JSON.parse(init.body).client_key); return { status: 400, body: { message: 'stop', code: 'P0001' } }; } });
  const h = checkout(envOf(), f);
  const post = (xff) => h(new Request('https://x/', { method: 'POST', headers: { 'x-forwarded-for': xff },
    body: JSON.stringify({ items: [{ product_id: 1, qty: 1 }], customer: { name: 'A', contact: 'a' } }) }));
  await post('1.1.1.1, 203.0.113.7');
  await post('9.9.9.9, 203.0.113.7');
  assert.equal(keys[0], keys[1]);
  assert.ok(keys[0]);
});

test('checkout rejects bad input before touching the database', async () => {
  const f = fakeFetch({});
  const h = checkout(envOf(), f);
  const post = (b) => h(new Request('https://x/', { method: 'POST', body: JSON.stringify(b) }));
  assert.equal((await post({ items: [] })).status, 400);
  assert.equal((await post({ items: [{ product_id: 1, qty: 11 }], customer: { name: 'a', contact: 'b' } })).status, 400);
  assert.equal((await post({ items: [{ product_id: 'x', qty: 1 }], customer: { name: 'a', contact: 'b' } })).status, 400);
  assert.equal((await post({ items: [{ product_id: 1, qty: 1 }] })).status, 400, 'name and contact needed');
  assert.equal(f.calls.length, 0);
});

test('checkout gives the stock back when the payment page cannot be opened', async () => {
  const f = fakeFetch({
    'rpc/start_checkout': { order_id: 'o-2', total_cents: 100, discount_cents: 0 },
    'api.stripe.com': { status: 500, body: { error: { message: 'down' } } },
    'rpc/cancel_pending_order': {},
  });
  const res = await checkout(envOf(), f)(new Request('https://x/', { method: 'POST', body: JSON.stringify({
    items: [{ product_id: 1, qty: 1 }], customer: { name: 'A', contact: 'a' } }) }));
  assert.equal(res.status, 502);
  assert.ok(f.calls.some((c) => c.url.endsWith('rpc/cancel_pending_order')));
});

test('webhook: bad signature is refused, good one marks paid, wrong currency is flagged', async () => {
  const f = fakeFetch({ 'rpc/mark_order_paid': (init) => (JSON.parse(init.body).currency_ok ? 'paid' : 'wrong_currency') });
  const h = webhook(envOf(), f);
  const body = paidEvent();
  const bad = await h(new Request('https://x/', { method: 'POST', body, headers: { 'stripe-signature': stripeSig('nope', body) } }));
  assert.equal(bad.status, 400);
  assert.equal(f.calls.length, 0);
  const good = await h(new Request('https://x/', { method: 'POST', body, headers: { 'stripe-signature': stripeSig('whsec_test_only', body) } }));
  assert.deepEqual(await good.json(), { outcome: 'paid' });
  const eur = paidEvent({ currency: 'eur' });
  const r = await h(new Request('https://x/', { method: 'POST', body: eur, headers: { 'stripe-signature': stripeSig('whsec_test_only', eur) } }));
  assert.deepEqual(await r.json(), { outcome: 'wrong_currency' });
});

test('fake webhook needs its own signature', async () => {
  const env = envOf({ PAYMENT_PROVIDER: 'fake', ALLOW_FAKE_PAYMENTS: 'true', FAKE_WEBHOOK_SECRET: 'fws', SUPABASE_URL: 'http://localhost:54321' });
  const f = fakeFetch({ 'rpc/mark_order_paid': 'paid' });
  const body = JSON.stringify({ id: 'e', type: 'paid', ref: 'r', amount_cents: 1, currency: 'USD' });
  const h = webhook(env, f);
  assert.equal((await h(new Request('https://x/', { method: 'POST', body, headers: { 'x-fake-signature': 'x' } }))).status, 400);
  const ok = await h(new Request('https://x/', { method: 'POST', body, headers: { 'x-fake-signature': await signFakeEvent('fws', body) } }));
  assert.equal(ok.status, 200);
});

test('health check needs the cron secret', async () => {
  const f = fakeFetch({ 'rpc/expire_pending_orders': 0, 'rpc/health_report': { paid_last_24h: 1, takings_last_24h_cents: 100, unfulfilled_web_orders: 0, needs_attention: 0, low_stock: [] } });
  const h = health(envOf(), f);
  assert.equal((await h(new Request('https://x/', { method: 'POST', headers: { 'x-cron-secret': 'wrong' } }))).status, 401);
  assert.equal((await h(new Request('https://x/', { method: 'POST', headers: { 'x-cron-secret': 'cron-test-secret-0123456789abcdef' } }))).status, 200);
  const weak = health(envOf({ CRON_SECRET: 'short' }), f);
  assert.equal((await weak(new Request('https://x/', { method: 'POST', headers: { 'x-cron-secret': 'short' } }))).status, 500);
});

test('shoppers see SQL messages meant for them, never internal errors', async () => {
  const post = (h) => h(new Request('https://x/', { method: 'POST', body: JSON.stringify({ items: [{ product_id: 1, qty: 1 }], customer: { name: 'A', contact: 'a' } }) }));
  const mine = fakeFetch({ 'rpc/start_checkout': { status: 400, body: { message: 'not enough stock for product 1', code: 'P0001' } } });
  assert.equal((await (await post(checkout(envOf(), mine))).json()).error, 'not enough stock for product 1');
  const internal = fakeFetch({ 'rpc/start_checkout': { status: 400, body: { message: 'relation "x" does not exist', code: '42P01' } } });
  const err = (await (await post(checkout(envOf(), internal))).json()).error;
  assert.ok(!err.includes('relation'));
});

test('an expired payment page releases the stock', async () => {
  const f = fakeFetch({ 'rpc/release_by_provider_ref': {} });
  const body = JSON.stringify({ id: 'evt_9', type: 'checkout.session.expired', data: { object: { id: 'cs_9' } } });
  const r = await webhook(envOf(), f)(new Request('https://x/', { method: 'POST', body, headers: { 'stripe-signature': stripeSig('whsec_test_only', body) } }));
  assert.deepEqual(await r.json(), { outcome: 'released' });
  assert.ok(f.calls[0].url.endsWith('rpc/release_by_provider_ref'));
});
