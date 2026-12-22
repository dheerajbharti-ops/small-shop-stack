import { config } from './api.js';

const q = new URLSearchParams(location.search);
localStorage.removeItem('cart'); // the shopper reached the end of checkout
document.getElementById('shop-name').textContent = config.shopName;
document.getElementById('ref').textContent = (q.get('order') || '').slice(0, 8).toUpperCase();

// Local demo only: there is no real payment provider, so offer to play it.
const fakeRef = q.get('fake_ref');
if (config.demo && fakeRef) {
  document.getElementById('demo').hidden = false;
  document.getElementById('simulate').addEventListener('click', async (e) => {
    e.target.disabled = true;
    const r = await fetch('/demo/pay', { method: 'POST', body: JSON.stringify({ ref: fakeRef }) }).then((x) => x.json());
    document.getElementById('demo-out').textContent = `webhook said: ${r.outcome}`;
  });
}
