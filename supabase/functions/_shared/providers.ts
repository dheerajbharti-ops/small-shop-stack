// Payment providers. Each one does two things:
//   createCheckout: open a hosted payment page for an amount the server worked out
//   verifyWebhook:  check the provider really sent this event, then read it
// Add another provider by writing one more object with the same shape.
import { type Env, required } from './env.ts';
import { timingSafeEqual } from './http.ts';

export type Checkout = { url: string; ref: string };
export type PaidEvent = { kind: 'paid'; id: string; ref: string; amountCents: number; currency: string };
export type ExpiredEvent = { kind: 'expired'; id: string; ref: string };
export type ProviderEvent = PaidEvent | ExpiredEvent;
export type CheckoutInput = {
  orderId: string; amountCents: number; currency: string; successUrl: string; cancelUrl: string;
};

export interface Provider {
  name: string;
  createCheckout(input: CheckoutInput): Promise<Checkout>;
  // Returns a paid or expired event, null for events we ignore,
  // and throws if the signature is wrong.
  verifyWebhook(rawBody: string, headers: Headers): Promise<ProviderEvent | null>;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------------------------------------------------------------------------
// Stripe Checkout (hosted page). Docs: Checkout Sessions API and webhook signatures.
// ---------------------------------------------------------------------------
export function stripeProvider(env: Env, fetchFn: typeof fetch, now = () => Date.now()): Provider {
  return {
    name: 'stripe',
    async createCheckout(input) {
      const form = new URLSearchParams({
        mode: 'payment',
        'line_items[0][quantity]': '1',
        'line_items[0][price_data][currency]': input.currency.toLowerCase(),
        'line_items[0][price_data][unit_amount]': String(input.amountCents),
        'line_items[0][price_data][product_data][name]': `Order ${input.orderId.slice(0, 8)}`,
        client_reference_id: input.orderId,
        'metadata[order_id]': input.orderId,
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
        // Stripe's minimum is 30 minutes; 31 leaves room for clock drift.
        // The stock hold (35 minutes) outlasts the payment page.
        expires_at: String(Math.floor(now() / 1000) + 31 * 60),
      });
      const res = await fetchFn('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${required(env, 'STRIPE_SECRET_KEY')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Idempotency-Key': input.orderId,
        },
        body: form,
      });
      const body = await res.json();
      if (!res.ok) throw new Error(`stripe: ${body?.error?.message ?? res.status}`);
      return { url: body.url, ref: body.id };
    },
    async verifyWebhook(rawBody, headers) {
      const header = headers.get('stripe-signature') ?? '';
      const parts = Object.fromEntries(header.split(',').map((kv) => kv.split('=', 2) as [string, string]));
      const t = Number(parts.t);
      const sigs = header.split(',').filter((kv) => kv.startsWith('v1=')).map((kv) => kv.slice(3));
      if (!t || sigs.length === 0) throw new Error('missing signature');
      if (Math.abs(now() / 1000 - t) > 300) throw new Error('signature too old');
      const expected = await hmacHex(required(env, 'STRIPE_WEBHOOK_SECRET'), `${t}.${rawBody}`);
      if (!sigs.some((s) => timingSafeEqual(s, expected))) throw new Error('bad signature');

      const event = JSON.parse(rawBody);
      const s = event?.data?.object;
      if (event?.type === 'checkout.session.expired') return { kind: 'expired', id: event.id, ref: s?.id };
      const types = ['checkout.session.completed', 'checkout.session.async_payment_succeeded'];
      if (!types.includes(event?.type) || s?.payment_status !== 'paid') return null;
      return { kind: 'paid', id: event.id, ref: s.id, amountCents: s.amount_total, currency: String(s.currency).toUpperCase() };
    },
  };
}

// ---------------------------------------------------------------------------
// Fake provider for the local demo and tests. It refuses to run unless
// ALLOW_FAKE_PAYMENTS=true, so it cannot be left on by accident.
// ---------------------------------------------------------------------------
export function fakeProvider(env: Env): Provider {
  if (env('ALLOW_FAKE_PAYMENTS') !== 'true') {
    throw new Error('fake payments are switched off (set ALLOW_FAKE_PAYMENTS=true for local demos only)');
  }
  const host = new URL(env('SUPABASE_URL') ?? 'http://invalid').hostname;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(host)) {
    throw new Error('fake payments only run against a local database');
  }
  return {
    name: 'fake',
    async createCheckout(input) {
      const ref = `fake_${input.orderId}`;
      const url = `${input.successUrl}${input.successUrl.includes('?') ? '&' : '?'}fake_ref=${ref}`;
      return { url, ref };
    },
    async verifyWebhook(rawBody, headers) {
      const expected = await hmacHex(required(env, 'FAKE_WEBHOOK_SECRET'), rawBody);
      if (!timingSafeEqual(headers.get('x-fake-signature') ?? '', expected)) throw new Error('bad signature');
      const e = JSON.parse(rawBody);
      if (e.type === 'expired') return { kind: 'expired', id: e.id, ref: e.ref };
      if (e.type !== 'paid') return null;
      return { kind: 'paid', id: e.id, ref: e.ref, amountCents: e.amount_cents, currency: e.currency };
    },
  };
}

export async function signFakeEvent(secret: string, body: string): Promise<string> {
  return hmacHex(secret, body);
}

export function pickProvider(env: Env, fetchFn: typeof fetch): Provider {
  const name = env('PAYMENT_PROVIDER') ?? 'stripe';
  if (name === 'stripe') return stripeProvider(env, fetchFn);
  if (name === 'fake') return fakeProvider(env);
  throw new Error(`unknown PAYMENT_PROVIDER ${name}`);
}
