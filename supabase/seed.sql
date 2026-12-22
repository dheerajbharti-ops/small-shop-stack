-- Invented demo shop. Replace with your own products.
insert into public.products (slug, name, description, price_cents, stock, image_url) values
  ('ceramic-mug',    'Ceramic mug',        'Stoneware mug, 350 ml, dishwasher safe.',      1400, 12, ''),
  ('coaster-set',    'Cork coaster set',   'Four cork coasters in a wooden holder.',        1800,  6, ''),
  ('a5-notebook',    'A5 dot-grid notebook','120 pages, lies flat, recycled paper.',        900, 25, ''),
  ('soy-candle',     'Soy candle',         'Unscented, about 30 hours of burn time.',       1600,  2, ''),
  ('enamel-pin',     'Enamel pin',         'Small hard-enamel pin with a rubber clutch.',    500, 40, ''),
  ('plant-pot',      'Terracotta plant pot', 'Unglazed, 14 cm, with a drainage hole.',       2600,  0, '');
insert into public.product_costs (product_id, cost_cents)
select id, price_cents * 45 / 100 from public.products;
insert into public.coupons (code, percent_off, max_uses) values ('WELCOME10', 10, null);
