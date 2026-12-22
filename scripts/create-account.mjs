// Create a login on your Supabase project. Run it once at setup for the
// shop owner; that one account (role admin) is all a one-person business needs.
//
//   node --env-file=.env.setup scripts/create-account.mjs --email you@example.com --name "You"
//
// .env.setup (keep it out of git, delete it afterwards) holds:
//   SUPABASE_URL=https://<project-ref>.supabase.co
//   SUPABASE_SERVICE_ROLE_KEY=<legacy service_role key>  (or SUPABASE_SECRET_KEY=<sb_secret_... key>)
//   ACCOUNT_PASSWORD=<optional; if missing, a random one is printed once>
//
// Optional helpers later: add --role manager (products, costs, coupons, all
// orders) or --role staff (in-person sales and stock only).
// Nothing is written to disk. To change a password later, use "Send password
// recovery" for the user in the Supabase dashboard (Authentication, Users).
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  email: { type: 'string' }, role: { type: 'string', default: 'admin' }, name: { type: 'string', default: '' },
} });
const url = process.env.SUPABASE_URL;
// Legacy service_role key, or a newer secret key (sb_secret_...): either works.
const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SECRET_KEY;
if (!url || !key || !values.email || !['admin', 'manager', 'staff'].includes(values.role)) {
  console.error('usage: node --env-file=.env.setup scripts/create-account.mjs --email E [--name N] [--role admin|manager|staff]');
  process.exit(2);
}
if (!/^https:\/\//.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(url)) {
  console.error('SUPABASE_URL must start with https:// (the server key must never travel unencrypted)');
  process.exit(2);
}
const generated = !process.env.ACCOUNT_PASSWORD;
const password = process.env.ACCOUNT_PASSWORD || randomBytes(15).toString('base64url');
const headers = { apikey: key, 'Content-Type': 'application/json', ...(key?.startsWith('eyJ') ? { Authorization: `Bearer ${key}` } : {}) };

const res = await fetch(`${url}/auth/v1/admin/users`, {
  method: 'POST', headers,
  body: JSON.stringify({ email: values.email, password, email_confirm: true }),
});
const user = await res.json();
if (!res.ok) {
  console.error('could not create the login:', user.msg || user.message || res.status);
  console.error('If the email already exists from an earlier failed run, delete that user in the dashboard and run this again.');
  process.exit(1);
}

const r2 = await fetch(`${url}/rest/v1/rpc/register_staff`, {
  method: 'POST', headers,
  body: JSON.stringify({ user_id: user.id, role: values.role, display_name: values.name }),
});
if (!r2.ok) { console.error('login created but role not set:', await r2.text()); process.exit(1); }

console.log(`Created ${values.role} ${values.email}`);
if (generated) console.log(`One-time password (shown once, not saved): ${password}`);
