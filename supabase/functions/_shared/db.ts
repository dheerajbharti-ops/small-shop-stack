// Call a Postgres function through the Supabase REST API with the service key.
// The service key never leaves the server.
import { type Env, required, serviceKey, serviceHeaders } from './env.ts';

export async function rpc(env: Env, fetchFn: typeof fetch, name: string, args: Record<string, unknown>) {
  const url = `${required(env, 'SUPABASE_URL')}/rest/v1/rpc/${name}`;
  const res = await fetchFn(url, {
    method: 'POST',
    headers: { ...serviceHeaders(serviceKey(env)), 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const err = new Error(body?.message ?? `rpc ${name} failed (${res.status})`);
    (err as any).status = res.status;
    (err as any).code = body?.code; // P0001 = a message the SQL wrote for people to read
    throw err;
  }
  return body;
}
