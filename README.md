# One-Person E-Commerce Stack: right-sized online selling for a one-person business

An online store for a small business, built from a static website and one Supabase project (Postgres, Auth, Edge Functions). It covers a storefront with card payments, in-person sales from the same stock, a back office, order by message, a daily health check and encrypted backups. Plain HTML and JavaScript, no framework, no build step. A local demo and the tests run with no accounts.

## Who it is for, and the six jobs it does

It is for a shop run by one person, or a few people, with a few dozen products, selling online and sometimes face to face. That shop does not need a platform. It needs six jobs done every day:

1. People can see what is for sale and pay for it.
2. Stock is right, whether the sale happened on the website or in person.
3. Card details never pass through the shop's own pages.
4. The owner can add products, change prices and see what to send.
5. Someone hears about it when something goes wrong.
6. The data survives a mistake or a lost account.

Each part of this repo does one of those jobs and nothing more, and setup creates **one owner account**. Extra logins for helpers are optional and can be added later.

## Online store features

- **Storefront**: product list, basket, guest checkout, optional "order by message" link.
- **Payments**: Stripe Checkout (hosted page) with signed webhooks. Prices are always worked out on the server.
- **In-person sales**: a counter page for a phone or tablet. It sells from the same stock as the website.
- **Back office**: orders to send, products, prices, cost prices, stock, coupons.
- **One owner login by default**: optional helper roles (manager, staff) are enforced by the database.
- **Alerts and monitoring**: a daily summary, and a note on each paid order, to any webhook (a chat app, ntfy).
- **Backups**: nightly encrypted `pg_dump` with a tamper-evident ledger.
- **Tests and demo**: 31 Node tests and 5 Python tests run the real migration and function code locally.

## Architecture

```text
   CUSTOMER                                            OWNER (and optional helpers)
      |                                                            |
      v                                                            v
+-------------------------------+               +-----------------------------------+
| Static site (any static host) |               | counter.html: in-person sales     |
| index.html: catalogue, basket |               | admin.html: orders, stock, prices |
+-------------------------------+               +-----------------------------------+
   |        |        |                                             |
   |        |        +--> order by message: chat app or email,     |
   |        |             basket prefilled                         |
   |        | Pay                                                  |
   |        v                                                      |
   |  +-------------------+  opens  +-----------------------+      |
   |  | create-checkout   |-------->| Stripe payment page   |      |
   |  | price on server,  |         | customer pays by card |      |
   |  | hold stock 35 min |         +-----------------------+      |
   |  +-------------------+                     |                  |
   |        |                                   | signed webhook   |
   |        |                                   v                  |
   |        |                        +-----------------------+     |
   |        |                        | payment-webhook       |     |
   |        |                        | checks signature,     |     |
   |        |                        | amount and currency;  |     |
   |        |                        | marks paid once;      |     |
   |        |                        | alerts on each sale   |     |
   |        |                        +-----------------------+     |
   |        |                                   |                  |
   v        v                                   v                  v
+------------------------------------------------------------------------+
| Supabase Postgres: products, stock, orders, coupons, roles, audit log  |
| Row Level Security on every table; stock and money move only inside    |
| locked database functions                                              |
+------------------------------------------------------------------------+
       ^
       | releases old holds, reads the day's totals
+------------------------+
| health-check           |-----> alerts to a webhook (chat app, ntfy)
| (daily, any scheduler) |
+------------------------+

backup.py (nightly, on a machine you control)
   --> encrypted pg_dump + ledger --> second copy somewhere else
```

**The order flow, from customer to fulfilment:**

1. The customer adds items and presses Pay. `create-checkout` prices the basket from the database, ignores any price the browser sent, holds the stock for 35 minutes and opens a Stripe payment page.
2. The customer pays on Stripe's page. Card details never touch the shop.
3. Stripe calls `payment-webhook`. It checks the signature, the amount and the currency, then marks the order paid exactly once, even if Stripe retries.
4. The owner sees the paid order in the back office, sends it, and presses "Mark sent".
5. If the customer gives up, the hold is released when Stripe reports the page expired, on the next checkout, or by the daily check, whichever comes first.
6. In person, the owner taps items on the counter page, takes cash or a card-terminal payment, and records the sale. Stock goes down at once.

### What is in each folder

- `supabase/migrations/` holds the whole database in one file: tables, Row Level Security, and the functions the pages call.
- `supabase/functions/` holds the three Edge Functions: `create-checkout`, `payment-webhook` and `health-check`.
- `site/` is the storefront, the thank-you page, the counter page and the back office.
- `scripts/` creates logins and takes backups.
- `demo/` runs everything locally: the real migration in PGlite (Postgres compiled to WebAssembly), the real function code, and a small server standing in for Supabase.

## Why each piece is here (right-sizing)

| Need | What this repo uses | Why this and not something bigger |
|---|---|---|
| Show products and take orders | Static pages on any static host | Nothing to patch or keep running. Under 500 lines of HTML and JavaScript that one person can read. |
| Stock that stays right everywhere | One Postgres database; stock is taken inside a single transaction | The website and the counter cannot sell the same last item twice. No sync job between two systems. |
| Card payments | A hosted checkout page and a signed webhook | Card numbers never reach your pages or database. Swapping providers means writing one small adapter. |
| Selling in person | `counter.html` | Same stock and same reports as the website. No separate till subscription. |
| One person runs it | One owner login; roles exist but are optional | No user management to do on day one. If a helper joins later, give them a role that never sees cost prices. |
| Customers who would rather message | A link with the basket filled in | Works with any app that takes a prefilled message link. Nothing extra to run. |
| Knowing when something is wrong | One Edge Function, run daily by any scheduler | One short message a day: sales, orders to send, low stock, anything flagged. |
| Not losing the data | `pg_dump`, gzip, gpg and a hash-chained ledger | Standard tools, no backup service. The schema comes from the migration, so a restore cannot loosen permissions. |

### Left out on purpose

Customer accounts (guest checkout only), shipping-rate rules, tax calculation, product variants such as size or colour, image upload, email sending, analytics and a content editor. Each is worth adding when a shop needs it, and none is needed to start selling.

## Security model

Visitors have no table access at all. They can only call `catalogue()` and `quote()`, which return public columns. Signed-in users read and edit through functions that run with their own rights, so Row Level Security decides what each role gets back. Anything that moves money or stock runs as one locked transaction inside the database. Checkout and marking an order paid can only be called with the server key, from the Edge Functions; a counter sale, a stock adjustment and a role change check the caller's role themselves. The webhook counts a payment only when the signature is valid, the amount matches the order and the currency is the shop's. Each provider event is recorded once. Limited coupons are counted when the order is placed, so they cannot be used twice at the same moment. Price, cost, stock, coupon, fulfilment and role changes go to an audit log; stock and coupon counts cannot be edited directly, only through sales and the stock adjuster. Tables and functions added later are closed to visitors until you grant them (this covers objects created by the `postgres` role, which is what migrations and the SQL editor use; check anything you create another way).

## Quick start: local demo (no accounts needed)

Needs Node.js 22.18 or newer. The tests also need Python 3.9+ and gpg (macOS or Linux shell).

```bash
npm install
```

```bash
npm run demo
```

Open the address it prints (http://127.0.0.1:8787). Add items, check out with any name, then press "Simulate payment" on the thank-you page to play the payment provider. The terminal prints a one-time owner login with a new random password on every start. Use it on `/admin.html` and `/counter.html`. Run `npm run demo -- --with-helpers` to also get manager and staff logins and see the optional roles. Everything is in memory and is gone when you stop.

To watch a day at the shop in the terminal instead:

```bash
npm run demo:script
```

It walks through:
- a web order with a coupon and a tampered price;
- a second payment confirmation for the same order;
- an attempt to oversell;
- a cash sale in person;
- what each optional role can see;
- the daily check.

## Tests

```bash
npm test
```

- `test/database.test.mjs` applies the real migration to a throwaway Postgres and checks the rules:
  - visitors cannot read tables, call staff functions or reach tables added later;
  - helpers never get cost prices and cannot change prices or roles, even by writing to tables directly;
  - nobody can remove their own admin role;
  - prices come only from the database, and stock cannot be oversold;
  - unpaid holds are released, and checkouts are rate limited;
  - limited coupons cannot be overused;
  - the payment function is idempotent and flags wrong amounts and currencies;
  - stock changes are audited.
- `test/functions.test.mjs` runs the Edge Function code with the network mocked:
  - webhook signatures: good, tampered, stale and missing;
  - expired payment pages;
  - shoppers never see internal errors;
  - stock is released when the payment page cannot be opened;
  - the cron secret.
- `test/demo.test.mjs` runs the full demo end to end over HTTP.
- `test/test_backup.py` checks that backups are encrypted and that the ledger catches edited lines, changed files and deleted files. It also checks that the database password never goes on a command line.

## Deploy: Supabase, Stripe and a static host

You need a Supabase project, a static host and a Stripe account for card payments. Install the [Supabase CLI](https://supabase.com/docs/guides/cli). These steps are for Supabase's hosted service.

1. **Log in and link the project, then create the database:**

   ```bash
   supabase login
   ```

   ```bash
   supabase link --project-ref <your-project-ref>
   ```

   ```bash
   supabase db push
   ```

   `supabase/seed.sql` is demo data for local use. Add your real products in the back office.

2. **Turn off public sign-up.** In the dashboard go to Authentication, then switch off "Allow new users to sign up". `supabase/config.toml` does the same for local runs. A stranger who did sign up would get nothing, but there is no reason to allow it.

3. **Create your owner account.** Put `SUPABASE_URL` and the server key in a file called `.env.setup`, which git ignores. The key is either `SUPABASE_SERVICE_ROLE_KEY` (legacy) or `SUPABASE_SECRET_KEY` (a newer `sb_secret_` key); find both in the dashboard under Settings, API Keys. Then run:

   ```bash
   node --env-file=.env.setup scripts/create-account.mjs --email you@example.com --name "Owner"
   ```

   It prints a random password once, or uses `ACCOUNT_PASSWORD` from the file. Delete `.env.setup` afterwards. The service key must never go into `site/`. If a helper joins later, run it again with `--role manager` or `--role staff`.

4. **Payment and function settings.** Copy the example and fill it in:

   ```bash
   cp supabase/functions/.env.example supabase/functions/.env
   ```

   - `SITE_URL` is the full address of your shop (it may include a path).
   - `SITE_ORIGIN` is only the scheme and host, with no path and no trailing slash, for example `https://you.github.io`. If it is wrong, the browser blocks checkout.
   - `SHOP_CURRENCY` must match `currency` in `site/config.js`.
   - `CRON_SECRET` must be at least 32 random characters.
   - `NOTIFY_WEBHOOK_URL` (optional) is any endpoint that accepts a JSON POST: alerts go there.

   In Stripe, add a webhook endpoint at `https://<your-project-ref>.supabase.co/functions/v1/payment-webhook` for the events `checkout.session.completed`, `checkout.session.async_payment_succeeded` and `checkout.session.expired`. Put its signing secret in `STRIPE_WEBHOOK_SECRET`. Delete the lines you do not use, then send the settings and deploy:

   ```bash
   supabase secrets set --env-file ./supabase/functions/.env
   ```

   ```bash
   supabase functions deploy create-checkout payment-webhook health-check
   ```

   Supabase gives Edge Functions `SUPABASE_URL` and the server key on its own (`SUPABASE_SERVICE_ROLE_KEY`, or `SUPABASE_SECRET_KEYS` on projects with the newer keys; the code uses whichever is there). `supabase/config.toml` switches off Supabase's token check for these three functions, because none of them needs a signed-in user:
   - checkout is public and checks its own input;
   - the webhook checks Stripe's signature;
   - the health check checks `CRON_SECRET`.

   Use Stripe test-mode keys until a test order shows as paid in the back office. To use another provider, add one object with the same two methods to `supabase/functions/_shared/providers.ts`.

5. **Website.** Fill in `site/config.js` with the project URL, the anon key, the currency, the shop name and the optional message link. The message link must start with `https:`, `mailto:` or `sms:`. Upload the contents of `site/` to your static host. The anon key is meant to be public: the database lets it call only `catalogue()` and `quote()`. The pages carry a Content-Security-Policy. If your host lets you set headers, also send `frame-ancestors 'none'`.

6. **Daily health check.** Run it once a day from any scheduler. With cron on any always-on machine:

   ```
   CRON_SECRET=<the same secret>
   0 8 * * *  curl -fsS -X POST -H "x-cron-secret: $CRON_SECRET" https://<your-project-ref>.supabase.co/functions/v1/health-check >/dev/null
   ```

   The summary goes to `NOTIFY_WEBHOOK_URL` (step 4).

7. **Nightly backups** from a machine you control. Create `backup.env` (mode 600, outside any git folder) with `DATABASE_URL`, the **session pooler** connection string from the dashboard, and `BACKUP_PASSPHRASE`, one per line, no quotes. Keep a copy of the passphrase in your password manager. Your `pg_dump` must be the same major version as the database or newer. Cron starts with a short `PATH`, so set it to where `pg_dump` and `gpg` live. Run the command once by hand and check that a file appeared.

   ```
   PATH=/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin:/usr/lib/postgresql/17/bin
   30 2 * * *  BACKUP_ENV_FILE=/path/to/backup.env python3 /path/to/scripts/backup.py --dir /path/to/backups --keep 30
   ```

   Copy the backups folder to a second place as well. Check the ledger with `python3 scripts/backup.py --dir backups --verify`.

It should also work on self-hosted Supabase, but that has not been tried. If your API is not on `*.supabase.co`, change `connect-src` in the Content-Security-Policy line of the four pages in `site/`.

### Restore drill

Do this every few months, into a new empty project, never the live one:

1. `supabase link` to the new project and `supabase db push`. The schema and permissions come from the migration, not from the backup.
2. Load the data with triggers paused, so rows go in whatever their order:

   ```bash
   (echo "set session_replication_role = replica;"; gpg --decrypt backups/shop-<stamp>.sql.gz.gpg | gunzip) | psql -v ON_ERROR_STOP=1 --single-transaction
   ```

   Before running it, set `PGHOST`, `PGPORT`, `PGUSER`, `PGDATABASE` and `PGSSLMODE=require` to the new project's session pooler details, and put the password in `PGPASSWORD` or a `~/.pgpass` file, so it never appears in the command line.

3. Logins live in Supabase Auth, not in the backup. Create the owner again with `scripts/create-account.mjs`, then review the `staff` table and delete rows that point at accounts that no longer exist.
4. Copy `site/` to a scratch folder, point its `config.js` at the new project, serve it locally (`python3 -m http.server`) and check products, stock and recent orders in the back office. Leave the live site alone.
5. Run `supabase link` back to the live project, so your next deploy does not go to the drill project.

## Limits

- One shop, one currency, and only currencies with two decimal places (not JPY, for example).
- Refunds and disputes are handled in the Stripe dashboard. The app does not see them, so adjust stock afterwards. A flagged order is cleared in the back office with "Done".
- Each web checkout holds stock for up to 35 minutes. A visitor (by network address) can have one open checkout at a time (a new one replaces the old), at most 10 of each product, and 5 tries in 10 minutes; visitors with no address share one key with a limit of 30. People behind one shared address (an office, some mobile networks) count as one visitor, so a second checkout from there replaces the first; if the first page is paid anyway, the money is kept and the order is flagged. The visitor's address is taken from `cf-connecting-ip`, else the last `X-Forwarded-For` entry. This has not been checked on hosted Supabase: if that entry turns out to be a Supabase proxy, every shopper shares one key and the shop allows only 5 checkouts per 10 minutes. To check, place two test orders from different networks and confirm the second is not refused. These limits slow abuse but do not stop it: someone with many addresses can still hold a small shop's whole stock for half an hour at a time. If that happens, put a human check (such as Cloudflare Turnstile) in front of checkout. Counter sales are not limited.
- Coupon codes can be guessed by trying. Use long random codes for single-use coupons.
- Owner and helper sign-ins last one hour, then the page asks again. To reset a password, use the Supabase dashboard (Authentication, Users).
- Customer names and contacts stay in `orders` and in backups until you delete them. Decide how long you keep them and delete old orders on request.
- Product images are links to `https://` images. There is no upload.
- Any table you add needs `enable row level security` and its own grants.
- What was tested and what was not: the database rules, the function code and the whole flow are tested locally against the real migration. The demo server stands in for Supabase and is not Supabase itself. The Stripe adapter was tested against Stripe's documented signature scheme with the network mocked, not against a live account. Supabase is replacing its legacy anon and service_role keys with publishable and secret keys (its docs give early 2027). The server code falls back to the newer secret keys when the legacy key is missing, and the browser pages send the public key only as `apikey`, but neither path has been tried against a live project.

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
