-- one-person-ecommerce-stack: the whole database in one migration.
--
-- Rules this schema follows:
--   * Row Level Security is on for every table.
--   * Visitors (anon) get no table access at all. They can only call
--     catalogue() and quote(), which return public columns.
--   * Staff read and edit through SECURITY INVOKER functions, so the RLS
--     policies below decide what each role sees.
--   * Anything that moves money or stock runs in a SECURITY DEFINER function
--     with its own checks, inside one transaction, with rows locked.
--   * Prices always come from the database, never from the browser.

-- Supabase gives anon and authenticated full rights on every new table and
-- function by default. Switch that off, so anything added later is closed
-- until it is granted on purpose. (New tables still need RLS switched on.)
-- These cover objects created by the postgres role (migrations and the SQL
-- editor); check anything you create as another role.
alter default privileges for role postgres in schema public revoke all on tables from anon, authenticated;
alter default privileges for role postgres in schema public revoke all on sequences from anon, authenticated;
alter default privileges for role postgres in schema public revoke execute on functions from anon, authenticated;
-- Postgres lets everyone run new functions; that default is global, not per
-- schema, so this line closes new functions in every schema until granted.
alter default privileges for role postgres revoke execute on functions from public;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

create table public.staff (
  user_id      uuid primary key references auth.users (id) on delete cascade,
  role         text not null check (role in ('admin', 'manager', 'staff')),
  display_name text not null default '',
  active       boolean not null default true,
  created_at   timestamptz not null default now()
);

create table public.products (
  id          bigint generated always as identity primary key,
  slug        text not null unique check (slug ~ '^[a-z0-9-]{1,60}$'),
  name        text not null check (length(name) between 1 and 120),
  description text not null default '' check (length(description) <= 2000),
  price_cents integer not null check (price_cents > 0),
  stock       integer not null default 0 check (stock >= 0),
  image_url   text not null default '' check (image_url = '' or image_url ~ '^https://'),
  active      boolean not null default true,
  created_at  timestamptz not null default now()
);

-- Cost price lives in its own table so a role that may not see margins
-- never receives the column at all.
create table public.product_costs (
  product_id bigint primary key references public.products (id) on delete cascade,
  cost_cents integer not null check (cost_cents >= 0)
);

create table public.coupons (
  code        text primary key check (code ~ '^[A-Z0-9-]{4,40}$'),
  percent_off integer not null check (percent_off between 1 and 90),
  max_uses    integer check (max_uses is null or max_uses > 0),
  uses        integer not null default 0 check (uses >= 0),
  expires_at  timestamptz,
  active      boolean not null default true
);

create table public.orders (
  id               uuid primary key default gen_random_uuid(),
  status           text not null default 'pending'
                   check (status in ('pending', 'paid', 'cancelled', 'expired')),
  channel          text not null check (channel in ('web', 'counter')),
  customer_name    text not null default '' check (length(customer_name) <= 120),
  customer_contact text not null default '' check (length(customer_contact) <= 200),
  subtotal_cents   integer not null check (subtotal_cents >= 0),
  discount_cents   integer not null default 0 check (discount_cents >= 0),
  total_cents      integer not null check (total_cents >= 0),
  coupon_code      text references public.coupons (code),
  payment_method   text not null default 'online'
                   check (payment_method in ('online', 'cash', 'card_terminal', 'bank_transfer', 'other')),
  provider         text,
  provider_ref     text unique,
  needs_attention  text,
  expires_at       timestamptz,
  paid_at          timestamptz,
  fulfilled_at     timestamptz,
  created_by       uuid,   -- staff user id for counter sales (no foreign key, so backups restore cleanly)
  client_key       text,   -- hashed visitor address for web checkouts (rate limit only)
  created_at       timestamptz not null default now()
);

create table public.order_items (
  order_id         uuid not null references public.orders (id) on delete cascade,
  product_id       bigint not null references public.products (id),
  qty              integer not null check (qty between 1 and 50),
  unit_price_cents integer not null check (unit_price_cents >= 0),
  primary key (order_id, product_id)
);

-- One row per payment-provider event, so a retried webhook is recorded once.
create table public.payment_events (
  provider    text not null,
  event_id    text not null,
  received_at timestamptz not null default now(),
  outcome     text not null,
  primary key (provider, event_id)
);

-- Checkout attempts per visitor (a hash of their address, never the address).
create table public.checkout_attempts (
  client_key text not null,
  at         timestamptz not null default now()
);

create table public.audit_log (
  id     bigint generated always as identity primary key,
  at     timestamptz not null default now(),
  actor  uuid,
  action text not null,
  detail jsonb not null default '{}'::jsonb
);

create index orders_status_idx on public.orders (status, created_at desc);
create index orders_client_pending_idx on public.orders (client_key) where status = 'pending';
create index orders_created_by_idx on public.orders (created_by);
create index checkout_attempts_idx on public.checkout_attempts (client_key, at);

alter table public.staff             enable row level security;
alter table public.products          enable row level security;
alter table public.product_costs     enable row level security;
alter table public.coupons           enable row level security;
alter table public.orders            enable row level security;
alter table public.order_items       enable row level security;
alter table public.payment_events    enable row level security;
alter table public.checkout_attempts enable row level security;
alter table public.audit_log         enable row level security;

-- Visitors get nothing directly. Signed-in users get read rights and a few
-- write rights, and the policies below narrow them by role. Role changes go
-- only through set_staff(); payment_events and checkout_attempts stay service-only.
revoke all on all tables in schema public from anon, authenticated;
grant select on public.staff, public.products, public.product_costs, public.coupons,
               public.orders, public.order_items, public.audit_log to authenticated;
-- Column lists keep stock and coupon counts out of direct edits: stock moves
-- only through sales and adjust_stock(), which writes the audit log.
grant insert on public.products, public.product_costs, public.coupons to authenticated;
grant update (slug, name, description, price_cents, image_url, active) on public.products to authenticated;
grant update (cost_cents) on public.product_costs to authenticated;
grant update (percent_off, max_uses, expires_at, active) on public.coupons to authenticated;
grant update (fulfilled_at) on public.orders to authenticated;

-- ---------------------------------------------------------------------------
-- Role helpers
-- ---------------------------------------------------------------------------

create function public.my_role() returns text
language sql stable security definer set search_path = '' as $$
  select s.role from public.staff s where s.user_id = auth.uid() and s.active
$$;

-- true when the caller's role is at least min_role (staff < manager < admin)
create function public.has_role(min_role text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select array_position(array['staff', 'manager', 'admin'], s.role)
              >= array_position(array['staff', 'manager', 'admin'], min_role)
       from public.staff s where s.user_id = auth.uid() and s.active),
    false)
$$;

revoke execute on function public.my_role(), public.has_role(text) from public, anon;
grant execute on function public.my_role(), public.has_role(text) to authenticated;

-- ---------------------------------------------------------------------------
-- Policies  ("(select ...)" makes Postgres check the role once per query)
-- ---------------------------------------------------------------------------

create policy staff_read on public.staff for select to authenticated
  using (user_id = auth.uid() or (select public.has_role('admin')));

create policy products_read on public.products for select to authenticated
  using ((select public.has_role('staff')));
create policy products_insert on public.products for insert to authenticated
  with check ((select public.has_role('manager')));
create policy products_update on public.products for update to authenticated
  using ((select public.has_role('manager'))) with check ((select public.has_role('manager')));

create policy costs_read on public.product_costs for select to authenticated
  using ((select public.has_role('manager')));
create policy costs_insert on public.product_costs for insert to authenticated
  with check ((select public.has_role('manager')));
create policy costs_update on public.product_costs for update to authenticated
  using ((select public.has_role('manager'))) with check ((select public.has_role('manager')));

create policy coupons_read on public.coupons for select to authenticated
  using ((select public.has_role('manager')));
create policy coupons_insert on public.coupons for insert to authenticated
  with check ((select public.has_role('manager')));
create policy coupons_update on public.coupons for update to authenticated
  using ((select public.has_role('manager'))) with check ((select public.has_role('manager')));

-- Managers see every order; staff see the counter sales they rang up.
create policy orders_read on public.orders for select to authenticated
  using ((select public.has_role('manager')) or ((select public.has_role('staff')) and created_by = auth.uid()));
create policy orders_fulfil on public.orders for update to authenticated
  using ((select public.has_role('manager')) and status = 'paid')
  with check ((select public.has_role('manager')) and status = 'paid');

create policy order_items_read on public.order_items for select to authenticated
  using (exists (select 1 from public.orders o where o.id = order_id));

create policy audit_read on public.audit_log for select to authenticated
  using ((select public.has_role('admin')));

-- ---------------------------------------------------------------------------
-- Audit trail: who changed prices, stock, costs, coupons and people
-- ---------------------------------------------------------------------------

create function public._audit() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'orders' then
    -- Only what changed, so customer details are not copied into the log.
    insert into public.audit_log (actor, action, detail)
    values (auth.uid(), 'fulfilment orders',
            jsonb_build_object('order_id', new.id, 'old', old.fulfilled_at, 'new', new.fulfilled_at));
    return new;
  end if;
  insert into public.audit_log (actor, action, detail)
  values (auth.uid(), lower(tg_op) || ' ' || tg_table_name,
          jsonb_build_object('old', case when tg_op <> 'INSERT' then to_jsonb(old) end,
                             'new', to_jsonb(new)));
  return new;
end
$$;
revoke execute on function public._audit() from public, anon, authenticated;

-- Stock moves on every sale, so it is logged by adjust_stock() instead.
create trigger audit_products after insert or update of slug, name, description, price_cents, image_url, active on public.products
  for each row execute function public._audit();
create trigger audit_costs after insert or update on public.product_costs
  for each row execute function public._audit();
create trigger audit_coupons after insert or update of code, percent_off, max_uses, expires_at, active on public.coupons
  for each row execute function public._audit();
create trigger audit_staff after insert or update on public.staff
  for each row execute function public._audit();
create trigger audit_fulfilled after update of fulfilled_at on public.orders
  for each row execute function public._audit();

-- ---------------------------------------------------------------------------
-- Public functions (anon may call these)
-- ---------------------------------------------------------------------------

create function public.catalogue()
returns table (id bigint, slug text, name text, description text,
               price_cents integer, in_stock integer, image_url text)
language sql stable security definer set search_path = '' as $$
  select p.id, p.slug, p.name, p.description, p.price_cents,
         least(p.stock, 10), p.image_url   -- show "10+" at most; exact stock stays private
    from public.products p
   where p.active
   order by p.name
$$;

-- Price a basket. items = [{"product_id": 1, "qty": 2}, ...]
-- max_qty: web checkouts allow 10 of one product, counter sales 50.
-- Raises (SQLSTATE P0001, safe to show a shopper) on unknown or inactive
-- products, bad quantities and coupons that are not valid.
create function public.quote(items jsonb, coupon text default null, max_qty integer default 10)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  line jsonb;
  pid bigint;
  q integer;
  price integer;
  subtotal integer := 0;
  pct integer := 0;
  c public.coupons;
  lines jsonb := '[]'::jsonb;
begin
  if items is null or jsonb_typeof(items) is distinct from 'array'
     or jsonb_array_length(items) not between 1 and 20 then
    raise exception 'basket must have 1 to 20 lines';
  end if;
  for line in select * from jsonb_array_elements(items) loop
    pid := (line->>'product_id')::bigint;
    q := (line->>'qty')::integer;
    if q is null or q not between 1 and least(coalesce(max_qty, 10), 50) then
      raise exception 'quantity must be 1 to %', least(coalesce(max_qty, 10), 50);
    end if;
    select p.price_cents into price from public.products p where p.id = pid and p.active;
    if price is null then
      raise exception 'product % is not for sale', pid;
    end if;
    if lines @> jsonb_build_array(jsonb_build_object('product_id', pid)) then
      raise exception 'product % listed twice', pid;
    end if;
    subtotal := subtotal + price * q;
    lines := lines || jsonb_build_object('product_id', pid, 'qty', q, 'unit_price_cents', price);
  end loop;

  if coupon is not null and coupon <> '' then
    select * into c from public.coupons k where k.code = upper(coupon);
    if c.code is null or not c.active
       or (c.expires_at is not null and c.expires_at < now())
       or (c.max_uses is not null and c.uses >= c.max_uses) then
      raise exception 'coupon not valid';
    end if;
    pct := c.percent_off;
  end if;

  return jsonb_build_object(
    'lines', lines,
    'subtotal_cents', subtotal,
    'discount_cents', (subtotal * pct) / 100,
    'total_cents', subtotal - (subtotal * pct) / 100,
    'coupon', case when pct > 0 then c.code end);
end
$$;

revoke execute on function public.catalogue(), public.quote(jsonb, text, integer) from public;
grant execute on function public.catalogue(), public.quote(jsonb, text, integer) to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Money and stock (service role only: called by Edge Functions)
-- ---------------------------------------------------------------------------

-- Take stock off the shelf for every line, or fail without changing anything.
create function public._hold_stock(lines jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare line jsonb;
begin
  for line in select * from jsonb_array_elements(lines) order by (value->>'product_id')::bigint loop
    update public.products
       set stock = stock - (line->>'qty')::integer
     where id = (line->>'product_id')::bigint
       and stock >= (line->>'qty')::integer;
    if not found then
      raise exception 'not enough stock for product %', line->>'product_id';
    end if;
  end loop;
end
$$;

-- Count one use of a coupon now, so a limited coupon cannot be used twice at once.
create function public._take_coupon(code text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if code is null then return; end if;
  update public.coupons k set uses = k.uses + 1
   where k.code = _take_coupon.code and (k.max_uses is null or k.uses < k.max_uses);
  if not found then
    raise exception 'coupon not valid';
  end if;
end
$$;

-- Put back the stock and the coupon use of an order that was never paid.
create function public._release(order_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.products p
     set stock = p.stock + i.qty
    from public.order_items i
   where i.order_id = _release.order_id and p.id = i.product_id;
  update public.coupons k set uses = greatest(k.uses - 1, 0)
    from public.orders o
   where o.id = _release.order_id and k.code = o.coupon_code;
end
$$;

-- Put stock back for web orders that were never paid.
create function public.expire_pending_orders() returns integer
language plpgsql security definer set search_path = '' as $$
declare
  r record;
  n integer := 0;
begin
  for r in select id from public.orders
            where status = 'pending' and expires_at < now()
            for update skip locked loop
    update public.orders set status = 'expired' where id = r.id;
    perform public._release(r.id);
    n := n + 1;
  end loop;
  delete from public.checkout_attempts where at < now() - interval '1 day';
  return n;
end
$$;

-- Web checkout, step 1: price on the server, hold the stock, open a pending order.
-- client_key is a hash of the visitor's address, used only for the limits below.
-- The counts are not locked, so parallel requests can go slightly over; they
-- are a brake, not a guarantee.
create function public.start_checkout(items jsonb, coupon text, customer_name text,
                                      customer_contact text, client_key text default null,
                                      hold_minutes integer default 35)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  qt jsonb;
  oid uuid;
  tries_allowed integer;
begin
  -- Free stock from abandoned checkouts first, so no scheduler is needed for it.
  perform public.expire_pending_orders();

  -- A few tries per 10 minutes per visitor. Visitors whose address is
  -- unknown share one key with a higher limit.
  tries_allowed := (case when start_checkout.client_key is null then 30 else 5 end);
  if (select count(*) from public.checkout_attempts a
       where a.client_key = coalesce(start_checkout.client_key, 'unknown')
         and a.at > now() - interval '10 minutes') >= tries_allowed then
    raise exception 'too many checkouts, please wait a few minutes';
  end if;
  insert into public.checkout_attempts (client_key) values (coalesce(start_checkout.client_key, 'unknown'));

  -- One open checkout per visitor: a new one replaces the old (for example
  -- after the shopper cancels on the payment page). If the old page is paid
  -- anyway, mark_order_paid keeps the money and flags it.
  if start_checkout.client_key is not null then
    perform public.cancel_pending_order(o.id) from public.orders o
      where o.status = 'pending' and o.client_key = start_checkout.client_key;
  end if;

  qt := public.quote(items, coupon, 10);
  perform public._hold_stock(qt->'lines');
  perform public._take_coupon(qt->>'coupon');
  insert into public.orders (channel, customer_name, customer_contact, subtotal_cents,
                             discount_cents, total_cents, coupon_code, expires_at, client_key)
  values ('web', coalesce(customer_name, ''), coalesce(customer_contact, ''),
          (qt->>'subtotal_cents')::integer, (qt->>'discount_cents')::integer,
          (qt->>'total_cents')::integer, qt->>'coupon',
          now() + make_interval(mins => hold_minutes), start_checkout.client_key)
  returning id into oid;
  insert into public.order_items (order_id, product_id, qty, unit_price_cents)
  select oid, (l->>'product_id')::bigint, (l->>'qty')::integer, (l->>'unit_price_cents')::integer
    from jsonb_array_elements(qt->'lines') l;
  return qt || jsonb_build_object('order_id', oid);
end
$$;

-- Web checkout, step 2: remember the provider's id for this order.
create function public.attach_provider_ref(order_id uuid, provider text, provider_ref text)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.orders
     set provider = attach_provider_ref.provider, provider_ref = attach_provider_ref.provider_ref
   where id = attach_provider_ref.order_id and status = 'pending';
  if not found then
    raise exception 'order is no longer open';
  end if;
end
$$;

-- Give the stock back if the provider call failed.
create function public.cancel_pending_order(order_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.orders set status = 'cancelled'
   where id = cancel_pending_order.order_id and status = 'pending';
  if found then
    perform public._release(cancel_pending_order.order_id);
  end if;
end
$$;

-- The provider says the payment page expired unused: release at once.
create function public.release_by_provider_ref(provider text, provider_ref text) returns void
language plpgsql security definer set search_path = '' as $$
declare oid uuid;
begin
  select id into oid from public.orders o
   where o.provider = release_by_provider_ref.provider
     and o.provider_ref = release_by_provider_ref.provider_ref and o.status = 'pending'
   for update;
  if oid is not null then
    update public.orders set status = 'expired' where id = oid;
    perform public._release(oid);
  end if;
end
$$;

-- Called by the payment webhook after the signature checks out.
-- Safe to call twice for the same event or the same order.
create function public.mark_order_paid(provider text, event_id text, provider_ref text,
                                       amount_cents integer, currency_ok boolean default true)
returns text
language plpgsql security definer set search_path = '' as $$
declare
  o public.orders;
  result text;
begin
  insert into public.payment_events (provider, event_id, outcome)
  values (mark_order_paid.provider, mark_order_paid.event_id, 'received')
  on conflict do nothing;
  if not found then
    return 'duplicate_event';
  end if;

  select * into o from public.orders
   where orders.provider = mark_order_paid.provider
     and orders.provider_ref = mark_order_paid.provider_ref
   for update;

  if o.id is null then
    result := 'unknown_order';
  elsif o.status = 'paid' then
    result := 'already_paid';
  elsif not currency_ok then
    update public.orders set needs_attention = 'paid in the wrong currency: refund it' where id = o.id;
    result := 'wrong_currency';
  elsif amount_cents <> o.total_cents then
    update public.orders set needs_attention = 'paid amount does not match order total' where id = o.id;
    result := 'amount_mismatch';
  else
    if o.status in ('expired', 'cancelled') then
      -- The hold ran out (or the checkout was replaced) before the money
      -- arrived. Try to take the stock again.
      if o.status = 'cancelled' then
        update public.orders
           set needs_attention = 'paid after this checkout was replaced by a newer one: check for a duplicate payment'
         where id = o.id;
      end if;
      begin
        perform public._hold_stock(
          (select jsonb_agg(jsonb_build_object('product_id', i.product_id, 'qty', i.qty))
             from public.order_items i where i.order_id = o.id));
      exception when others then
        update public.orders set needs_attention = 'paid after hold expired and stock ran out: refund or restock'
         where id = o.id;
      end;
      if o.coupon_code is not null then
        -- The money is in, so count the use, but never past the limit.
        update public.coupons set uses = least(uses + 1, coalesce(max_uses, uses + 1)) where code = o.coupon_code;
      end if;
    end if;
    update public.orders set status = 'paid', paid_at = now() where id = o.id;
    result := 'paid';
  end if;

  update public.payment_events set outcome = result
   where payment_events.provider = mark_order_paid.provider
     and payment_events.event_id = mark_order_paid.event_id;
  return result;
end
$$;

-- What the daily health check reports.
create function public.health_report(low_stock_below integer default 3) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'paid_last_24h', (select count(*) from public.orders
                       where status = 'paid' and paid_at > now() - interval '24 hours'),
    'takings_last_24h_cents', (select coalesce(sum(total_cents), 0) from public.orders
                       where status = 'paid' and paid_at > now() - interval '24 hours'),
    'unfulfilled_web_orders', (select count(*) from public.orders
                       where status = 'paid' and channel = 'web' and fulfilled_at is null),
    'needs_attention', (select count(*) from public.orders where needs_attention is not null),
    'low_stock', (select coalesce(jsonb_agg(jsonb_build_object('slug', slug, 'stock', stock) order by stock), '[]'::jsonb)
                    from public.products where active and stock < low_stock_below))
$$;

-- Used by scripts/create-account.mjs after it creates the login.
create function public.register_staff(user_id uuid, role text, display_name text)
returns void
language sql security definer set search_path = '' as $$
  insert into public.staff (user_id, role, display_name)
  values (register_staff.user_id, register_staff.role, register_staff.display_name)
  on conflict (user_id) do update set role = excluded.role, display_name = excluded.display_name, active = true;
$$;

revoke execute on function
  public._hold_stock(jsonb), public._take_coupon(text), public._release(uuid),
  public.start_checkout(jsonb, text, text, text, text, integer),
  public.attach_provider_ref(uuid, text, text), public.cancel_pending_order(uuid),
  public.release_by_provider_ref(text, text),
  public.mark_order_paid(text, text, text, integer, boolean), public.expire_pending_orders(),
  public.health_report(integer), public.register_staff(uuid, text, text)
  from public, anon, authenticated;
grant execute on function
  public.start_checkout(jsonb, text, text, text, text, integer),
  public.attach_provider_ref(uuid, text, text), public.cancel_pending_order(uuid),
  public.release_by_provider_ref(text, text),
  public.mark_order_paid(text, text, text, integer, boolean), public.expire_pending_orders(),
  public.health_report(integer), public.register_staff(uuid, text, text)
  to service_role;

-- ---------------------------------------------------------------------------
-- Counter sale (signed-in owner or helper, selling in person)
-- ---------------------------------------------------------------------------

create function public.counter_sale(items jsonb, coupon text, payment_method text,
                                    customer_name text default '', customer_contact text default '')
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  qt jsonb;
  oid uuid;
begin
  if not public.has_role('staff') then
    raise exception 'staff only';
  end if;
  if payment_method not in ('cash', 'card_terminal', 'bank_transfer', 'other') then
    raise exception 'unknown payment method';
  end if;
  qt := public.quote(items, coupon, 50);
  perform public._hold_stock(qt->'lines');
  perform public._take_coupon(qt->>'coupon');
  insert into public.orders (status, channel, customer_name, customer_contact, subtotal_cents,
                             discount_cents, total_cents, coupon_code, payment_method,
                             paid_at, fulfilled_at, created_by)
  values ('paid', 'counter', coalesce(customer_name, ''), coalesce(customer_contact, ''),
          (qt->>'subtotal_cents')::integer, (qt->>'discount_cents')::integer,
          (qt->>'total_cents')::integer, qt->>'coupon', payment_method,
          now(), now(), auth.uid())
  returning id into oid;
  insert into public.order_items (order_id, product_id, qty, unit_price_cents)
  select oid, (l->>'product_id')::bigint, (l->>'qty')::integer, (l->>'unit_price_cents')::integer
    from jsonb_array_elements(qt->'lines') l;
  insert into public.audit_log (actor, action, detail)
  values (auth.uid(), 'counter_sale', jsonb_build_object('order_id', oid, 'total_cents', qt->'total_cents'));
  return qt || jsonb_build_object('order_id', oid);
end
$$;

revoke execute on function public.counter_sale(jsonb, text, text, text, text) from public, anon;
grant execute on function public.counter_sale(jsonb, text, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- People (admin only). SECURITY DEFINER with explicit checks, so nobody can
-- change their own role or leave the shop without an active admin.
-- ---------------------------------------------------------------------------

create function public.set_staff(user_id uuid, role text, active boolean) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.has_role('admin') then
    raise exception 'admins only';
  end if;
  if set_staff.user_id = auth.uid() then
    raise exception 'you cannot change your own role';
  end if;
  update public.staff s set role = set_staff.role, active = set_staff.active
   where s.user_id = set_staff.user_id;
  if not found then raise exception 'staff member not found'; end if;
  if not exists (select 1 from public.staff where staff.role = 'admin' and staff.active) then
    raise exception 'the shop must keep at least one active admin';
  end if;
end
$$;

create function public.clear_attention(order_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.has_role('manager') then
    raise exception 'managers only';
  end if;
  update public.orders set needs_attention = null where id = clear_attention.order_id;
  insert into public.audit_log (actor, action, detail)
  values (auth.uid(), 'clear_attention', jsonb_build_object('order_id', clear_attention.order_id));
end
$$;

revoke execute on function public.set_staff(uuid, text, boolean), public.clear_attention(uuid) from public, anon;
grant execute on function public.set_staff(uuid, text, boolean), public.clear_attention(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- Back-office screens (SECURITY INVOKER: RLS above decides what comes back)
-- ---------------------------------------------------------------------------

create function public.staff_products() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', p.id, 'slug', p.slug, 'name', p.name, 'description', p.description,
           'price_cents', p.price_cents, 'stock', p.stock, 'active', p.active,
           'image_url', p.image_url,
           'cost_cents', c.cost_cents) order by p.name), '[]'::jsonb)
    from public.products p
    left join public.product_costs c on c.product_id = p.id
$$;

create function public.save_product(p jsonb) returns bigint
language plpgsql security invoker set search_path = '' as $$
declare pid bigint := (p->>'id')::bigint;
begin
  if pid is null then
    insert into public.products (slug, name, description, price_cents, stock, image_url, active)
    values (p->>'slug', p->>'name', coalesce(p->>'description', ''), (p->>'price_cents')::integer,
            coalesce((p->>'stock')::integer, 0), coalesce(p->>'image_url', ''),
            coalesce((p->>'active')::boolean, true))
    returning id into pid;
  else
    update public.products set
      slug = coalesce(p->>'slug', slug), name = coalesce(p->>'name', name),
      description = coalesce(p->>'description', description),
      price_cents = coalesce((p->>'price_cents')::integer, price_cents),
      image_url = coalesce(p->>'image_url', image_url),
      active = coalesce((p->>'active')::boolean, active)
    where id = pid;
    if not found then raise exception 'product not found or not allowed'; end if;
  end if;
  if p ? 'cost_cents' and p->>'cost_cents' is not null then
    insert into public.product_costs (product_id, cost_cents) values (pid, (p->>'cost_cents')::integer)
    on conflict (product_id) do update set cost_cents = excluded.cost_cents;
  end if;
  return pid;
end
$$;

-- Add or remove stock by a number of units (a delivery, a breakage), so a
-- sale made while the page was open is never overwritten.
create function public.adjust_stock(product_id bigint, delta integer) returns integer
language plpgsql security definer set search_path = '' as $$
declare n integer;
begin
  if not public.has_role('manager') then
    raise exception 'managers only';
  end if;
  update public.products set stock = stock + delta
   where id = adjust_stock.product_id and stock + delta >= 0
  returning stock into n;
  if n is null then raise exception 'product not found, or stock would go below zero'; end if;
  insert into public.audit_log (actor, action, detail)
  values (auth.uid(), 'adjust_stock', jsonb_build_object('product_id', adjust_stock.product_id, 'delta', delta, 'stock', n));
  return n;
end
$$;

create function public.staff_orders(max_rows integer default 100) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(x order by x->>'created_at' desc), '[]'::jsonb) from (
    select jsonb_build_object(
      'id', o.id, 'status', o.status, 'channel', o.channel,
      'customer_name', o.customer_name, 'customer_contact', o.customer_contact,
      'total_cents', o.total_cents, 'payment_method', o.payment_method,
      'needs_attention', o.needs_attention, 'created_at', o.created_at,
      'paid_at', o.paid_at, 'fulfilled_at', o.fulfilled_at,
      'items', (select jsonb_agg(jsonb_build_object('product_id', i.product_id, 'qty', i.qty,
                                                    'unit_price_cents', i.unit_price_cents))
                  from public.order_items i where i.order_id = o.id)) x
    from public.orders o
    order by o.created_at desc
    limit least(max_rows, 500)) t
$$;

create function public.mark_fulfilled(order_id uuid) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  update public.orders set fulfilled_at = now()
   where id = mark_fulfilled.order_id and fulfilled_at is null;
  if not found then raise exception 'order not found, not paid, or not allowed'; end if;
end
$$;

create function public.list_staff() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object('user_id', s.user_id, 'role', s.role,
           'display_name', s.display_name, 'active', s.active) order by s.created_at), '[]'::jsonb)
    from public.staff s
$$;

create function public.list_coupons() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(c) order by c.code), '[]'::jsonb) from public.coupons c
$$;

create function public.save_coupon(code text, percent_off integer, max_uses integer,
                                   expires_at timestamptz, active boolean) returns void
language sql security invoker set search_path = '' as $$
  insert into public.coupons (code, percent_off, max_uses, expires_at, active)
  values (upper(save_coupon.code), save_coupon.percent_off, save_coupon.max_uses,
          save_coupon.expires_at, save_coupon.active)
  on conflict (code) do update set percent_off = excluded.percent_off, max_uses = excluded.max_uses,
    expires_at = excluded.expires_at, active = excluded.active
$$;

revoke execute on function
  public.staff_products(), public.save_product(jsonb), public.adjust_stock(bigint, integer),
  public.staff_orders(integer), public.mark_fulfilled(uuid), public.list_staff(),
  public.list_coupons(), public.save_coupon(text, integer, integer, timestamptz, boolean)
  from public, anon;
grant execute on function
  public.staff_products(), public.save_product(jsonb), public.adjust_stock(bigint, integer),
  public.staff_orders(integer), public.mark_fulfilled(uuid), public.list_staff(),
  public.list_coupons(), public.save_coupon(text, integer, integer, timestamptz, boolean)
  to authenticated;
