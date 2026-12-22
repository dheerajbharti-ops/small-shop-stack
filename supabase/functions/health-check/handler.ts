// Run once a day from any scheduler:
//   curl -fsS -X POST -H "x-cron-secret: $CRON_SECRET" https://<project>.supabase.co/functions/v1/health-check
// It releases stock from unpaid orders and sends a short summary.
import { type Env, required } from '../_shared/env.ts';
import { json, timingSafeEqual } from '../_shared/http.ts';
import { rpc } from '../_shared/db.ts';
import { notify } from '../_shared/notify.ts';

export function makeHandler(env: Env, fetchFn: typeof fetch) {
  return async (req: Request): Promise<Response> => {
    if (req.method !== 'POST') return json(405, { error: 'POST only' });
    const secret = required(env, 'CRON_SECRET');
    if (secret.length < 32) return json(500, { error: 'CRON_SECRET must be at least 32 characters' });
    if (!timingSafeEqual(req.headers.get('x-cron-secret') ?? '', secret)) {
      return json(401, { error: 'unauthorised' });
    }
    const expired = await rpc(env, fetchFn, 'expire_pending_orders', {});
    const r = await rpc(env, fetchFn, 'health_report', {});
    const cur = env('SHOP_CURRENCY') ?? '';
    const low = r.low_stock.map((p: any) => `${p.slug} (${p.stock})`).join(', ') || 'none';
    const text = [
      `Shop check: ${r.paid_last_24h} paid orders in 24 h, ${(r.takings_last_24h_cents / 100).toFixed(2)} ${cur}.`,
      `Web orders to send: ${r.unfulfilled_web_orders}. Needs attention: ${r.needs_attention}.`,
      `Unpaid holds released: ${expired}. Low stock: ${low}.`,
    ].join('\n');
    await notify(env, fetchFn, text);
    return json(200, { expired, report: r });
  };
}
