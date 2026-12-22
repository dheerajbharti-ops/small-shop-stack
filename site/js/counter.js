// Selling in person: tap items, take the money, record the sale.
// Stock goes down at once, from the same stock the website sells.
import { rpc, money, el, requireSignIn, staffHeader } from './api.js';

const app = document.getElementById('app');
const basket = new Map(); // product id -> qty
let products = [];

// These keep their values while the basket changes.
const coupon = el('input', { placeholder: 'coupon (optional)', maxlength: 40 });
const method = el('select', {}, ...['cash', 'card_terminal', 'bank_transfer', 'other']
  .map((m) => el('option', { value: m }, m.replace('_', ' '))));
const name = el('input', { placeholder: 'customer name (optional)', maxlength: 120 });
const msg = el('p', { class: 'msg' });
const grid = el('div', { class: 'grid' });
const lines = el('div');
const total = el('span', { class: 'price' });
const record = el('button', { onclick: sell }, 'Record sale');

async function load() {
  products = (await rpc('staff_products')).filter((p) => p.active);
  for (const id of [...basket.keys()]) if (!products.some((p) => p.id === id)) basket.delete(id);
  draw();
}

function draw() {
  let sum = 0;
  lines.replaceChildren(...[...basket].map(([id, qty]) => {
    const p = products.find((x) => x.id === id);
    sum += p.price_cents * qty;
    return el('p', { class: 'row' }, el('span', {}, `${qty} × ${p.name}`),
      el('button', { class: 'secondary', onclick: () => { qty > 1 ? basket.set(id, qty - 1) : basket.delete(id); draw(); } }, '−'));
  }));
  total.textContent = money(sum);
  record.disabled = !sum;
  grid.replaceChildren(...products.map((p) => el('button', {
    class: 'card secondary', disabled: p.stock <= (basket.get(p.id) || 0),
    onclick: () => { basket.set(p.id, (basket.get(p.id) || 0) + 1); msg.textContent = ''; draw(); },
  }, el('strong', {}, p.name), el('br'), `${money(p.price_cents)} · ${p.stock} left`)));
}

async function sell() {
  record.disabled = true;
  msg.className = 'msg';
  try {
    const r = await rpc('counter_sale', {
      items: [...basket].map(([product_id, qty]) => ({ product_id, qty })),
      coupon: coupon.value || null, payment_method: method.value,
      customer_name: name.value, customer_contact: '',
    });
    basket.clear();
    coupon.value = '';
    name.value = '';
    msg.className = 'ok';
    msg.textContent = `Sold: ${money(r.total_cents)} taken by ${method.value.replace('_', ' ')}.`;
    await load();
  } catch (err) {
    msg.textContent = err.message;
    record.disabled = false;
  }
}

requireSignIn(app, () => {
  staffHeader();
  app.replaceChildren(el('div', { class: 'layout' }, grid,
    el('div', { class: 'card' }, el('h2', {}, 'Sale'), lines,
      el('p', { class: 'row' }, el('span', {}, 'Before coupon'), total),
      coupon, method, name, record, msg)));
  load().catch((err) => { msg.textContent = err.message; });
});
