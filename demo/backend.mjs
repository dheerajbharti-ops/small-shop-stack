// Local demo: the real migration and the real Edge Function handlers, with
// PGlite standing in for Postgres and a tiny HTTP server standing in for the
// parts of Supabase the site uses (RPC calls, password sign-in, functions).
// Payments use the fake provider. Nothing leaves your machine.
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, dirname, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDb, as, addUser } from '../test/db.mjs';
import { makeHandler as checkoutHandler } from '../supabase/functions/create-checkout/handler.ts';
import { makeHandler as webhookHandler } from '../supabase/functions/payment-webhook/handler.ts';
import { makeHandler as healthHandler } from '../supabase/functions/health-check/handler.ts';
import { signFakeEvent } from '../supabase/functions/_shared/providers.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const siteDir = join(root, 'site');
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const secret = (n = 18) => randomBytes(n).toString('base64url');

// By default the demo has one login, the shop owner (role admin), as a real
// one-person business would. Pass roles to add optional helpers (manager, staff).
export async function startDemo({ port = 0, currency = 'USD', roles = ['admin'] } = {}) {
  const db = await freshDb();
  const keys = { service: secret(), fakeWebhook: secret(), cron: secret(32) };
  const tokens = new Map(); // access token -> user id

  // One-time random passwords, printed at start. Nothing is stored on disk.
  const users = [];
  for (const role of roles) {
    const email = role === 'admin' ? 'owner@demo.test' : `${role}@demo.test`;
    users.push({ email, role, password: secret(), id: await addUser(db, email, role) });
  }

  let baseUrl = '';
  const env = (name) => ({
    SUPABASE_URL: baseUrl,
    SUPABASE_SERVICE_ROLE_KEY: keys.service,
    SITE_URL: baseUrl,
    SITE_ORIGIN: baseUrl,
    SHOP_CURRENCY: currency,
    PAYMENT_PROVIDER: 'fake',
    ALLOW_FAKE_PAYMENTS: 'true',
    FAKE_WEBHOOK_SECRET: keys.fakeWebhook,
    CRON_SECRET: keys.cron,
  })[name];
  const fns = {
    'create-checkout': checkoutHandler(env, fetch),
    'payment-webhook': webhookHandler(env, fetch),
    'health-check': healthHandler(env, fetch),
  };

  async function callRpc(name, args, bearer) {
    if (!/^[a-z_]+$/.test(name)) throw new Error('bad function name');
    let role = 'anon', uid = null;
    if (bearer === keys.service) role = 'service_role';
    else if (tokens.has(bearer)) { role = 'authenticated'; uid = tokens.get(bearer); }
    const names = Object.keys(args);
    names.forEach((n) => { if (!/^[a-z_]+$/.test(n)) throw new Error('bad argument name'); });
    const params = names.map((n) => {
      const v = args[n];
      return v !== null && typeof v === 'object' ? JSON.stringify(v) : v;
    });
    const sql = `select * from public.${name}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')})`;
    const res = await as(db, role, uid, (tx) => tx.query(sql, params));
    const cols = res.fields.map((f) => f.name);
    return cols.length === 1 && cols[0] === name ? res.rows[0]?.[name] ?? null : res.rows;
  }

  const readJson = async (req) => {
    let s = '';
    for await (const c of req) s += c;
    return s;
  };
  const send = (res, status, body, type = 'application/json') => {
    res.writeHead(status, { 'Content-Type': type });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, baseUrl);
    // Like Supabase: a user token in Authorization, or the server key in apikey.
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer /, '') || (req.headers.apikey === keys.service ? keys.service : '');
    try {
      if (req.method === 'POST' && url.pathname.startsWith('/rest/v1/rpc/')) {
        const raw = await readJson(req);
        const out = await callRpc(url.pathname.slice(13), raw ? JSON.parse(raw) : {}, bearer);
        return send(res, 200, out);
      }
      if (req.method === 'POST' && url.pathname === '/auth/v1/token') {
        const { email, password } = JSON.parse(await readJson(req));
        const u = users.find((x) => x.email === email && x.password === password);
        if (!u) return send(res, 400, { error_description: 'Invalid login credentials' });
        const token = randomUUID();
        tokens.set(token, u.id);
        return send(res, 200, { access_token: token, expires_in: 3600, user: { id: u.id, email: u.email } });
      }
      if (url.pathname.startsWith('/functions/v1/')) {
        const fn = fns[url.pathname.slice(14)];
        if (!fn) return send(res, 404, { error: 'no such function' });
        const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readJson(req);
        const r = await fn(new Request(url, { method: req.method, headers: req.headers, body }));
        res.writeHead(r.status, Object.fromEntries(r.headers));
        return res.end(await r.text());
      }
      // Demo only: play the payment provider and confirm a fake payment.
      if (req.method === 'POST' && url.pathname === '/demo/pay') {
        const { ref } = JSON.parse(await readJson(req));
        return send(res, 200, await payFake(ref));
      }
      if (req.method === 'GET' && url.pathname === '/config.js') {
        const cfg = { supabaseUrl: '', anonKey: 'demo-anon-key', currency, shopName: 'Demo Corner Shop',
          chatOrderUrl: 'mailto:orders@example.com?subject=Order&body={text}', demo: true };
        return send(res, 200, `window.SHOP_CONFIG = ${JSON.stringify(cfg)};\n`, 'text/javascript');
      }
      if (req.method === 'GET') {
        const p = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
        const file = join(siteDir, p.endsWith('/') ? p + 'index.html' : p);
        if (!file.startsWith(siteDir)) return send(res, 403, 'no', 'text/plain');
        const body = await readFile(file).catch(() => null);
        if (!body) return send(res, 404, 'not found', 'text/plain');
        res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream' });
        return res.end(body);
      }
      send(res, 404, { error: 'not found' });
    } catch (e) {
      send(res, 400, { message: e.message, code: e.code });
    }
  });

  async function payFake(ref) {
    const { rows } = await db.query('select id, total_cents from public.orders where provider_ref = $1', [ref]);
    if (!rows[0]) return { outcome: 'unknown_order' };
    const body = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'paid', ref, amount_cents: rows[0].total_cents, currency });
    const r = await fetch(`${baseUrl}/functions/v1/payment-webhook`, {
      method: 'POST', body,
      headers: { 'content-type': 'application/json', 'x-fake-signature': await signFakeEvent(keys.fakeWebhook, body) },
    });
    return r.json();
  }

  await new Promise((ok) => server.listen(port, '127.0.0.1', ok));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    url: baseUrl, users, db, keys, payFake,
    close: async () => { await new Promise((ok) => server.close(ok)); await db.close(); },
  };
}
