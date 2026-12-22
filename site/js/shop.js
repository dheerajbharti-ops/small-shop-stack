// Storefront: list products, keep a basket, send the shopper to the payment page.
import { config, rpc, fn, money, el, safeImage, safeLink } from './api.js';

const $ = (id) => document.getElementById(id);
const chatUrl = safeLink(config.chatOrderUrl);

document.title = config.shopName;
$('shop-name').textContent = config.shopName;
if (config.demo) $('demo-flag').textContent = 'local demo: payments are fake';
if (new URLSearchParams(location.search).has('cancelled')) {
  $('notice').textContent = 'Payment cancelled. Your basket is still here.';
}

// The basket stays in this browser until the thank-you page clears it.
const cart = JSON.parse(localStorage.getItem('cart') || '{}'); // product id -> qty
let products = [];

function save() { localStorage.setItem('cart', JSON.stringify(cart)); render(); }

function lines() {
  return Object.entries(cart).filter(([, q]) => q > 0).map(([id, qty]) => ({ product_id: Number(id), qty }));
}

function render() {
  const box = $('cart');
  box.replaceChildren();
  let total = 0;
  for (const { product_id, qty } of lines()) {
    const p = products.find((x) => x.id === product_id);
    if (!p) { delete cart[product_id]; continue; }
    total += p.price_cents * qty;
    box.append(el('p', { class: 'row' },
      el('span', {}, `${qty} × ${p.name}`),
      el('span', {},
        el('button', { class: 'secondary', onclick: () => { cart[product_id]--; save(); } }, '−'), ' ',
        el('button', { class: 'secondary', disabled: qty >= Math.min(p.in_stock, 10), onclick: () => { cart[product_id]++; save(); } }, '+'))));
  }
  if (!box.childElementCount) box.append(el('p', { class: 'muted' }, 'Your basket is empty.'));
  // Shown as a guide only. The server works out the real total.
  $('total').textContent = total ? money(total) : '–';
  $('pay').disabled = !total;
  $('chat-order').hidden = !chatUrl || !total;
}

async function load() {
  products = await rpc('catalogue');
  $('products').replaceChildren(...products.map((p) => {
    const img = safeImage(p.image_url);
    return el('article', { class: 'card' },
      el('div', { class: 'thumb' }, img ? el('img', { src: img, alt: p.name, loading: 'lazy', referrerpolicy: 'no-referrer' }) : p.name[0]),
      el('h3', {}, p.name),
      el('p', { class: 'muted' }, p.description),
      el('p', { class: 'row' },
        el('span', { class: 'price' }, money(p.price_cents)),
        p.in_stock > 0
          ? el('button', { onclick: () => { cart[p.id] = Math.min((cart[p.id] || 0) + 1, p.in_stock, 10); save(); } }, 'Add')
          : el('span', { class: 'muted' }, 'Sold out')));
  }));
  render();
}

$('checkout').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  $('checkout-msg').textContent = '';
  $('pay').disabled = true;
  try {
    const r = await fn('create-checkout', {
      items: lines(), coupon: f.get('coupon'),
      customer: { name: f.get('name'), contact: f.get('contact') },
    });
    location.href = r.checkout_url;
  } catch (err) {
    $('checkout-msg').textContent = err.message;
    $('pay').disabled = false;
  }
});

$('chat-order').addEventListener('click', () => {
  const f = new FormData($('checkout'));
  const text = [`Order from ${f.get('name') || 'a customer'}:`,
    ...lines().map(({ product_id, qty }) => `${qty} x ${products.find((p) => p.id === product_id).name}`),
    f.get('coupon') ? `Coupon: ${f.get('coupon')}` : ''].filter(Boolean).join('\n');
  location.href = chatUrl.replace('{text}', encodeURIComponent(text));
});

load().catch((err) => { $('products').textContent = `Could not load the shop: ${err.message}`; });
