// Shared client code for the pages: no framework, no build step.
const cfg = window.SHOP_CONFIG;
const TOKEN_KEY = 'shop_session';

export const config = cfg;

export function money(cents) {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency: cfg.currency }).format(cents / 100);
}

function stored() {
  try { return JSON.parse(sessionStorage.getItem(TOKEN_KEY) || 'null'); } catch { return null; }
}

function session() {
  const s = stored();
  return s && s.expires_at > Date.now() ? s : null;
}

async function call(path, body, { auth = true } = {}) {
  if (auth && stored() && !session()) {
    // The sign-in has run out: go back to the sign-in box instead of failing quietly.
    signOut();
    location.reload();
    throw new Error('Your sign-in has expired. Please sign in again.');
  }
  const s = auth ? session() : null;
  const res = await fetch(cfg.supabaseUrl + path, {
    method: 'POST',
    // Visitors send only the public key; signed-in staff add their own token.
    headers: {
      apikey: cfg.anonKey,
      'Content-Type': 'application/json',
      ...(s ? { Authorization: `Bearer ${s.access_token}` } : {}),
    },
    body: JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.message || data?.error || data?.error_description || `request failed (${res.status})`);
  return data;
}

export const rpc = (name, args) => call(`/rest/v1/rpc/${name}`, args);
export const fn = (name, body) => call(`/functions/v1/${name}`, body, { auth: false });

export async function signIn(email, password) {
  const d = await call('/auth/v1/token?grant_type=password', { email, password }, { auth: false });
  sessionStorage.setItem(TOKEN_KEY, JSON.stringify({
    access_token: d.access_token, email: d.user?.email, expires_at: Date.now() + (d.expires_in - 60) * 1000,
  }));
  return d.user;
}

export function signOut() { sessionStorage.removeItem(TOKEN_KEY); }
export function signedInAs() { return session()?.email ?? null; }

// Small DOM helper: el('p', {class: 'x'}, 'text', child) - text is never parsed as HTML.
export function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat()) if (c != null) n.append(c instanceof Node ? c : String(c));
  return n;
}

export function safeImage(url) {
  return /^https:\/\//.test(url || '') ? url : '';
}

// Only links that open a page, an email or a text message; never javascript: and the like.
export function safeLink(url) {
  return /^(https:|mailto:|sms:)/i.test(url || '') ? url : '';
}

// Header for the staff pages: who is signed in, and a sign-out button.
export function staffHeader() {
  document.getElementById('who').textContent = signedInAs();
  const out = document.getElementById('out');
  out.hidden = false;
  out.addEventListener('click', () => { signOut(); location.reload(); });
}

// Shared sign-in box for the staff pages. Calls onReady() once signed in.
export function requireSignIn(container, onReady) {
  if (signedInAs()) return onReady();
  const email = el('input', { type: 'email', placeholder: 'email', required: true, autocomplete: 'username' });
  const pw = el('input', { type: 'password', placeholder: 'password', required: true, autocomplete: 'current-password' });
  const msg = el('p', { class: 'msg' });
  const form = el('form', { class: 'card signin', onsubmit: async (e) => {
    e.preventDefault();
    msg.textContent = '';
    try { await signIn(email.value.trim(), pw.value); form.remove(); onReady(); }
    catch (err) { msg.textContent = err.message; }
  } }, el('h2', {}, 'Staff sign-in'), email, pw, el('button', { type: 'submit' }, 'Sign in'), msg);
  container.append(form);
}
