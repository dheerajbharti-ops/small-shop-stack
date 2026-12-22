// Send a short text alert to whatever the shop uses for alerts.
// NOTIFY_WEBHOOK_URL can be any endpoint that accepts a JSON POST
// (a chat app's incoming webhook, ntfy, a push service, ...).
// Leave it unset and alerts are skipped. Alerts never block a payment.
import { type Env } from './env.ts';

export async function notify(env: Env, fetchFn: typeof fetch, text: string): Promise<void> {
  const url = env('NOTIFY_WEBHOOK_URL');
  if (!url) return;
  try {
    await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, content: text }),
    });
  } catch (_e) {
    // best effort only
  }
}
