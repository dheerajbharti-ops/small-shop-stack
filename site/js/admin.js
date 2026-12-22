// Back office. What each role sees is decided by the database, not by this
// page: a tab a role may not use comes back empty or with an error.
// A one-person business uses one login (admin) and can ignore the People tab.
import { rpc, money, el, requireSignIn, staffHeader } from './api.js';

const app = document.getElementById('app');
const body = el('div');
const msg = el('p', { class: 'msg' });
const tabs = { Orders: orders, Products: productsTab, Coupons: coupons, People: people };
let current = 'Orders';

async function show(name) {
  current = name;
  msg.textContent = '';
  body.replaceChildren(el('p', { class: 'muted' }, 'Loading…'));
  try { await tabs[name](); } catch (err) { body.replaceChildren(); msg.textContent = err.message; }
}

// Run an action, then reload the current tab; show any error.
const act = (fn) => async () => { try { await fn(); show(current); } catch (e) { msg.textContent = e.message; } };
const table = (head, rows) => el('table', {}, el('tr', {}, ...head.map((h) => el('th', {}, h))), ...rows);
const cents = (v) => (v === '' || v == null ? null : Math.round(Number(v) * 100));
const units = (c) => (c == null ? '' : (c / 100).toFixed(2));

async function orders() {
  const list = await rpc('staff_orders', { max_rows: 200 });
  const names = Object.fromEntries((await rpc('staff_products')).map((p) => [p.id, p.name]));
  body.replaceChildren(table(['When', 'Status', 'Channel', 'Customer', 'Items', 'Total', ''], list.map((o) => el('tr', {},
    el('td', {}, new Date(o.created_at).toLocaleString()),
    el('td', {}, o.status, o.needs_attention
      ? el('div', { class: 'msg' }, o.needs_attention, ' ', el('button', { class: 'secondary', onclick: act(() => rpc('clear_attention', { order_id: o.id })) }, 'Done'))
      : null),
    el('td', {}, `${o.channel} · ${o.payment_method.replace('_', ' ')}`),
    el('td', {}, o.customer_name, el('div', { class: 'muted' }, o.customer_contact)),
    el('td', {}, (o.items || []).map((i) => el('div', {}, `${i.qty} × ${names[i.product_id] ?? i.product_id}`))),
    el('td', {}, money(o.total_cents)),
    el('td', {}, o.status === 'paid' && !o.fulfilled_at
      ? el('button', { onclick: act(() => rpc('mark_fulfilled', { order_id: o.id })) }, 'Mark sent')
      : (o.fulfilled_at ? 'sent' : ''))))));
}

async function productsTab() {
  const list = await rpc('staff_products');
  const showCost = list.some((p) => p.cost_cents != null);
  const f = {
    id: null,
    slug: el('input', { placeholder: 'slug (a-z, 0-9, -)' }), name: el('input', { placeholder: 'name' }),
    description: el('textarea', { placeholder: 'description' }),
    price: el('input', { placeholder: 'price', type: 'number', step: '0.01', min: '0.01' }),
    image: el('input', { placeholder: 'image link (https://…, optional)' }),
    stock: el('input', { placeholder: 'starting stock', type: 'number', min: '0' }),
    cost: el('input', { placeholder: 'cost price (managers and admins only)', type: 'number', step: '0.01', min: '0' }),
  };
  const title = el('h3', {}, 'Add product');
  const edit = (p) => {
    f.id = p.id; f.slug.value = p.slug; f.name.value = p.name; f.description.value = p.description;
    f.price.value = units(p.price_cents); f.image.value = p.image_url; f.cost.value = units(p.cost_cents);
    f.stock.hidden = true; title.textContent = `Edit ${p.name}`; title.scrollIntoView();
  };
  body.replaceChildren(
    table(['Name', 'Price', 'Stock', ...(showCost ? ['Cost'] : []), 'On sale', ''], list.map((p) => {
      const delta = el('input', { type: 'number', class: 'narrow', placeholder: '+/-' });
      return el('tr', {}, el('td', {}, p.name, el('div', { class: 'muted' }, p.slug)), el('td', {}, money(p.price_cents)),
        el('td', {}, `${p.stock} `, delta, ' ',
          el('button', { class: 'secondary', onclick: act(() => rpc('adjust_stock', { product_id: p.id, delta: Number(delta.value) })) }, 'Adjust')),
        ...(showCost ? [el('td', {}, p.cost_cents == null ? '' : money(p.cost_cents))] : []),
        el('td', {}, p.active ? 'yes' : 'no'),
        el('td', {}, el('button', { class: 'secondary', onclick: () => edit(p) }, 'Edit'), ' ',
          el('button', { class: 'secondary', onclick: act(() => rpc('save_product', { p: { id: p.id, active: !p.active } })) }, p.active ? 'Hide' : 'Show')));
    })),
    el('div', { class: 'card' }, title, f.slug, f.name, f.description, f.price, f.image, f.stock, f.cost,
      el('button', { onclick: act(() => rpc('save_product', { p: {
        id: f.id, slug: f.slug.value, name: f.name.value, description: f.description.value,
        price_cents: cents(f.price.value), image_url: f.image.value.trim(),
        ...(f.id ? {} : { stock: Number(f.stock.value || 0) }), cost_cents: cents(f.cost.value),
      } })) }, 'Save')));
}

async function coupons() {
  const list = await rpc('list_coupons');
  const save = (c) => rpc('save_coupon', { code: c.code, percent_off: c.percent_off, max_uses: c.max_uses, expires_at: c.expires_at, active: c.active });
  const code = el('input', { placeholder: 'CODE (long and random if it is single-use)' });
  const pct = el('input', { type: 'number', min: 1, max: 90, placeholder: '% off' });
  const uses = el('input', { type: 'number', min: 1, placeholder: 'max uses (blank = no limit)' });
  body.replaceChildren(
    table(['Code', '% off', 'Used', 'Limit', 'Active', ''], list.map((c) => el('tr', {},
      el('td', {}, c.code), el('td', {}, c.percent_off), el('td', {}, c.uses), el('td', {}, c.max_uses ?? '–'),
      el('td', {}, c.active ? 'yes' : 'no'),
      el('td', {}, el('button', { class: 'secondary', onclick: act(() => save({ ...c, active: !c.active })) }, c.active ? 'Switch off' : 'Switch on'))))),
    el('div', { class: 'card' }, el('h3', {}, 'Add or change a coupon'), code, pct, uses,
      el('button', { onclick: act(() => save({ code: code.value, percent_off: Number(pct.value),
        max_uses: uses.value ? Number(uses.value) : null, expires_at: null, active: true })) }, 'Save')));
}

async function people() {
  const list = await rpc('list_staff');
  body.replaceChildren(
    el('p', { class: 'muted' }, 'Optional. A shop run by one person needs only the owner login. Add helpers with scripts/create-account.mjs; here an admin can change their role or switch them off.'),
    table(['Name', 'Role', 'Active', ''], list.map((s) => {
      const role = el('select', {}, ...['admin', 'manager', 'staff'].map((r) => el('option', { value: r, selected: r === s.role }, r)));
      const active = el('input', { type: 'checkbox', checked: s.active, class: 'inline' });
      return el('tr', {}, el('td', {}, s.display_name), el('td', {}, role), el('td', {}, active),
        el('td', {}, el('button', { class: 'secondary', onclick: act(() => rpc('set_staff', { user_id: s.user_id, role: role.value, active: active.checked })) }, 'Save')));
    })));
}

requireSignIn(app, () => {
  staffHeader();
  app.replaceChildren(el('nav', {}, ...Object.keys(tabs).map((t) =>
    el('button', { class: 'secondary', onclick: () => show(t) }, t))), msg, body);
  show('Orders');
});
