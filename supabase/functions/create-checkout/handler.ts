// POST { items: [{product_id, qty}], coupon?, customer: {name, contact}, quote_only? }
// Prices come from the database. Anything else in the request is ignored.
import { type Env, required, serviceKey } from '../_shared/env.ts';
import { cors, json } from '../_shared/http.ts';
import { rpc } from '../_shared/db.ts';
import { pickProvider } from '../_shared/providers.ts';

type Item = { product_id: number; qty: number };

// Only messages the SQL wrote for shoppers (SQLSTATE P0001) are shown; anything
// else is logged and replaced with a plain message.
function shopperMessage(e: unknown, fallback: string): string {
  const err = e as any;
  if (err?.code === 'P0001') return err.message;
  console.error(fallback, err?.message);
  return fallback;
}

// A keyed hash of the visitor's address, for the rate limit. The address itself is not stored.
// The caller can write anything at the start of X-Forwarded-For, so use the
// address the platform adds: cf-connecting-ip if present, else the last entry.
async function clientKey(req: Request, secret: string): Promise<string | null> {
  const xff = (req.headers.get('x-forwarded-for') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const ip = req.headers.get('cf-connecting-ip')?.trim() || xff[xff.length - 1] || '';
  if (!ip) return null;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ip));
  return [...new Uint8Array(sig)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

function readBody(b: any): { items: Item[]; coupon: string | null; name: string; contact: string; quoteOnly: boolean } {
  if (!b || !Array.isArray(b.items) || b.items.length < 1 || b.items.length > 20) throw new Error('basket must have 1 to 20 lines');
  const items = b.items.map((i: any) => {
    const product_id = Number(i?.product_id);
    const qty = Number(i?.qty);
    if (!Number.isInteger(product_id) || product_id < 1) throw new Error('bad product');
    if (!Number.isInteger(qty) || qty < 1 || qty > 10) throw new Error('quantity must be 1 to 10');
    return { product_id, qty };
  });
  const coupon = typeof b.coupon === 'string' && b.coupon.trim() ? b.coupon.trim().slice(0, 40) : null;
  const name = String(b.customer?.name ?? '').trim().slice(0, 120);
  const contact = String(b.customer?.contact ?? '').trim().slice(0, 200);
  const quoteOnly = b.quote_only === true;
  if (!quoteOnly && (!name || !contact)) throw new Error('name and contact are required');
  return { items, coupon, name, contact, quoteOnly };
}

export function makeHandler(env: Env, fetchFn: typeof fetch) {
  return async (req: Request): Promise<Response> => {
    const h = cors(env);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    if (req.method !== 'POST') return json(405, { error: 'POST only' }, h);

    let input;
    try {
      input = readBody(await req.json());
    } catch (e) {
      return json(400, { error: (e as Error).message }, h);
    }

    if (input.quoteOnly) {
      try {
        const q = await rpc(env, fetchFn, 'quote', { items: input.items, coupon: input.coupon });
        return json(200, q, h);
      } catch (e) {
        return json(400, { error: shopperMessage(e, 'could not price this basket') }, h);
      }
    }

    let order;
    try {
      order = await rpc(env, fetchFn, 'start_checkout', {
        items: input.items, coupon: input.coupon,
        customer_name: input.name, customer_contact: input.contact,
        client_key: await clientKey(req, serviceKey(env)),
      });
    } catch (e) {
      // Out of stock, bad coupon, too many tries: tell the shopper.
      return json(409, { error: shopperMessage(e, 'checkout is not available right now, please try again') }, h);
    }

    try {
      const provider = pickProvider(env, fetchFn);
      const site = required(env, 'SITE_URL').replace(/\/$/, '');
      const checkout = await provider.createCheckout({
        orderId: order.order_id,
        amountCents: order.total_cents,
        currency: required(env, 'SHOP_CURRENCY'),
        successUrl: `${site}/thanks.html?order=${order.order_id}`,
        cancelUrl: `${site}/?cancelled=1`,
      });
      await rpc(env, fetchFn, 'attach_provider_ref', {
        order_id: order.order_id, provider: provider.name, provider_ref: checkout.ref,
      });
      return json(200, {
        order_id: order.order_id, total_cents: order.total_cents,
        discount_cents: order.discount_cents, checkout_url: checkout.url,
      }, h);
    } catch (e) {
      await rpc(env, fetchFn, 'cancel_pending_order', { order_id: order.order_id }).catch(() => {});
      console.error('checkout failed', (e as Error).message);
      return json(502, { error: 'payment page could not be opened, please try again' }, h);
    }
  };
}
