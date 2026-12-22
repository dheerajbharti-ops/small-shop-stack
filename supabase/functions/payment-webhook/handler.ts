// The payment provider calls this when money arrives. It is the only place
// that turns a pending order into a paid one.
import { type Env, required } from '../_shared/env.ts';
import { json } from '../_shared/http.ts';
import { rpc } from '../_shared/db.ts';
import { notify } from '../_shared/notify.ts';
import { pickProvider } from '../_shared/providers.ts';

export function makeHandler(env: Env, fetchFn: typeof fetch) {
  return async (req: Request): Promise<Response> => {
    if (req.method !== 'POST') return json(405, { error: 'POST only' });
    const raw = await req.text();
    const provider = pickProvider(env, fetchFn);

    let paid;
    try {
      paid = await provider.verifyWebhook(raw, req.headers);
    } catch (_e) {
      return json(400, { error: 'signature check failed' });
    }
    if (!paid) return json(200, { ignored: true });

    if (paid.kind === 'expired') {
      // The payment page timed out unused: put the stock back now.
      try {
        await rpc(env, fetchFn, 'release_by_provider_ref', { provider: provider.name, provider_ref: paid.ref });
      } catch (e) {
        console.error('release failed', (e as Error).message);
        return json(500, { error: 'try again' });
      }
      return json(200, { outcome: 'released' });
    }

    // A payment in the wrong currency must not count as paid; the order is flagged.
    const currencyOk = paid.currency === required(env, 'SHOP_CURRENCY').toUpperCase();
    let outcome: string;
    try {
      outcome = await rpc(env, fetchFn, 'mark_order_paid', {
        provider: provider.name, event_id: paid.id, provider_ref: paid.ref,
        amount_cents: paid.amountCents, currency_ok: currencyOk,
      });
    } catch (e) {
      console.error('mark_order_paid failed', (e as Error).message);
      return json(500, { error: 'try again' }); // the provider will retry
    }

    if (outcome === 'paid') {
      await notify(env, fetchFn, `New paid web order: ${(paid.amountCents / 100).toFixed(2)} ${paid.currency}`);
    } else if (['amount_mismatch', 'wrong_currency', 'unknown_order'].includes(outcome)) {
      await notify(env, fetchFn, `Payment needs a look (${outcome}), provider ref ${paid.ref}`);
    }
    return json(200, { outcome });
  };
}
