// npm run demo  -> open the printed address in a browser.
import { startDemo } from './backend.mjs';

const port = Number(process.env.PORT ?? 8787);
const withHelpers = process.argv.includes('--with-helpers');
const d = await startDemo({ port, roles: withHelpers ? ['admin', 'manager', 'staff'] : ['admin'] });
console.log(`\nDemo shop running at ${d.url}/`);
console.log(`Counter (in-person sales): ${d.url}/counter.html   Back office: ${d.url}/admin.html\n`);
console.log(withHelpers ? 'One-time demo logins (new random passwords every start):' : 'One-time owner login (new random password every start; add --with-helpers for optional staff roles):');
for (const u of d.users) console.log(`  ${u.role.padEnd(8)} ${u.email.padEnd(20)} ${u.password}`);
console.log('\nPayments are fake: after checkout, the thank-you page has a button that plays the payment provider.');
console.log('Press Ctrl+C to stop. Everything is in memory and is gone when you stop.\n');
