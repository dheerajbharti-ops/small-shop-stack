// Fill these in for your own shop. The anon (publishable) key is meant to be
// public: the database only lets it call catalogue() and quote().
window.SHOP_CONFIG = {
  supabaseUrl: 'https://YOUR-PROJECT.supabase.co',
  anonKey: 'YOUR-ANON-OR-PUBLISHABLE-KEY',
  currency: 'USD', // must match SHOP_CURRENCY on the server
  shopName: 'Your Shop',
  // Optional "order by message" link. {text} is replaced with the basket.
  // Must start with https:, mailto: or sms:. Any app that accepts a prefilled
  // message link works; leave '' to hide the button.
  chatOrderUrl: '',
  demo: false,
};
