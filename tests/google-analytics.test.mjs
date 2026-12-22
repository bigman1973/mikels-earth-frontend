import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
const read = (relativePath) => readFile(join(root, relativePath), 'utf8');

// Execute only the analytics helper in a fresh VM: no browser, imports or network.
const loadAnalytics = async ({
  measurementId = 'G-OFFLINE-TEST',
  consent = { method: 'explicit', statistics: true },
} = {}) => {
  const calls = [];
  const window = {
    Cookiebot: { consent },
    gtag: (...args) => calls.push(args),
    document: {
      createElement: () => { throw new Error('Network scripts are forbidden in isolated tests'); },
    },
  };
  const source = (await read('src/utils/googleAnalytics.js'))
    .replace('import.meta.env.VITE_GA_MEASUREMENT_ID', JSON.stringify(measurementId))
    .replace(/^export /gm, '');
  const analytics = runInNewContext(`${source}\n({
    productToGA4Item, cartToGA4Items, trackGA4ViewItem,
    trackGA4AddToCart, trackGA4BeginCheckout,
  });`, { window });
  const events = () => JSON.parse(JSON.stringify(calls.filter(([command]) => command === 'event')));
  return { analytics, events, window };
};

const oil = Object.freeze({
  sku: 'MIKVET500',
  name: 'Aceite de oliva virgen extra Temprano 2026/27 sin filtrar',
  category: 'Aceites',
  price: 19.9,
});

test('GA4 requires explicit Cookiebot statistics consent and an environment ID', async () => {
  const [analytics, component, env] = await Promise.all([
    read('src/utils/googleAnalytics.js'),
    read('src/components/GoogleAnalytics.jsx'),
    read('.env.example'),
  ]);

  assert.match(analytics, /VITE_GA_MEASUREMENT_ID/);
  assert.match(analytics, /consent\?\.method === 'explicit'/);
  assert.match(analytics, /consent\?\.statistics === true/);
  assert.match(analytics, /googletagmanager\.com\/gtag\/js/);
  assert.match(analytics, /analytics_storage: 'denied'/);
  assert.match(analytics, /analytics_storage: 'granted'/);
  assert.match(analytics, /function googleTag\(\) \{\s*window\.dataLayer\.push\(arguments\);\s*\}/);
  assert.doesNotMatch(analytics, /\(\.\.\.args\) => window\.dataLayer\.push\(args\)/);
  assert.match(component, /registerGA4ConsentListeners/);
  assert.match(env, /^VITE_GA_MEASUREMENT_ID=$/m);
});

test('GA4 ecommerce events use the web SKU and the saved receipt', async () => {
  const [analytics, cart, checkout, product, success, app] = await Promise.all([
    read('src/utils/googleAnalytics.js'),
    read('src/context/CartContext.jsx'),
    read('src/pages/Checkout.jsx'),
    read('src/pages/ProductDetail.jsx'),
    read('src/pages/OrderSuccess.jsx'),
    read('src/App.jsx'),
  ]);

  for (const eventName of ['view_item', 'add_to_cart', 'begin_checkout', 'purchase']) {
    assert.ok(analytics.includes(`track('${eventName}'`));
  }
  assert.match(analytics, /item_id: itemId/);
  assert.match(analytics, /transaction_id: transactionId/);
  assert.match(cart, /getCartEventPricing\(product, eventQuantity\)/);
  assert.match(cart, /trackGA4AddToCart\(/);
  assert.match(cart, /eventPricing\.value/);
  assert.match(checkout, /trackGA4BeginCheckout\(cart, total, getItemPrice\)/);
  assert.match(product, /trackGA4ViewItem\(product\)/);
  assert.match(success, /trackGA4Purchase\(receipt\)/);
  assert.match(app, /<GoogleAnalytics\s*\/>/);
});

test('GA4 rechecks explicit statistics consent at the commerce-event boundary', async () => {
  const analytics = await read('src/utils/googleAnalytics.js');

  assert.match(analytics, /if \(!syncGA4Consent\(\) \|\| !isGA4TrackingEnabled\(\)\) return false/);
  assert.match(analytics, /trackGA4AddToCart = \(/);
  assert.match(analytics, /lineValue \?\? \(item\.price \* item\.quantity\)/);
});

test('Metricool is held behind Cookiebot statistics consent', async () => {
  const indexHtml = await read('index.html');
  assert.match(indexHtml, /Metricool Tracking - Solo se carga con consentimiento estadístico/);
  assert.match(indexHtml, /data-cookieconsent="statistics"/);
  assert.match(indexHtml, /tracker\.metricool\.com/);
});

test('GA4 preserves the same SKU and category across product and checkout events', async () => {
  const { analytics, events } = await loadAnalytics();
  const cartItem = Object.freeze({ ...oil, quantity: 3 });
  const unitPrice = 16.633333;

  assert.equal(analytics.trackGA4ViewItem(oil), true);
  assert.equal(analytics.trackGA4AddToCart(oil, 3, unitPrice, 49.9), true);
  assert.equal(analytics.trackGA4BeginCheckout([cartItem], 45.91, () => unitPrice), true);

  const captured = events();
  assert.deepEqual(captured.map(([, eventName]) => eventName), [
    'view_item', 'add_to_cart', 'begin_checkout',
  ]);
  for (const [, , parameters] of captured) {
    assert.equal(parameters.currency, 'EUR');
    assert.equal(parameters.items[0].item_id, oil.sku);
    assert.equal(parameters.items[0].item_name, oil.name);
    assert.equal(parameters.items[0].item_category, 'Aceites');
  }
  assert.equal(captured[0][2].value, 19.9);
  assert.equal(captured[1][2].value, 49.9);
  assert.equal(captured[2][2].value, 45.91);
  assert.equal(captured[2][2].items[0].price, unitPrice);
  assert.equal(captured[2][2].items[0].quantity, 3);
  assert.equal(cartItem.price, 19.9);
});

test('checkout category is empty only when the cart input has lost category', async () => {
  const { analytics, events } = await loadAnalytics();
  // Matches the relevant fields in CartContext's new-line projection, which
  // currently omits product.category. A mapper cannot recover an omitted field.
  const legacyCartItem = { sku: oil.sku, name: oil.name, price: oil.price, quantity: 2 };

  analytics.trackGA4AddToCart(oil, 2);
  analytics.trackGA4BeginCheckout([legacyCartItem], 39.8);
  analytics.trackGA4BeginCheckout([{ ...legacyCartItem, category: oil.category }], 39.8);

  const [add, missing, preserved] = events().map(([, , parameters]) => parameters);
  assert.equal(add.items[0].item_category, 'Aceites');
  assert.equal(missing.items[0].item_category, '');
  assert.equal(preserved.items[0].item_category, 'Aceites');
  assert.deepEqual(preserved, {
    ...missing,
    items: [{ ...missing.items[0], item_category: 'Aceites' }],
  });
  assert.equal(Object.hasOwn(legacyCartItem, 'category'), false);
});

test('checkout maps each category independently and does not invent a category or SKU', async () => {
  const { analytics, events } = await loadAnalytics();
  const cart = [
    { ...oil, quantity: 2 },
    { sku: 'OFFLINE-CONSERVA', name: 'Conserva de prueba', category: 'Conservas', price: 7, quantity: 1 },
    { sku: 'OFFLINE-UNKNOWN', name: 'Producto sin categoría', price: 5, quantity: 1 },
    { id: 123, name: 'Producto sin SKU', category: 'Aceites', price: 99, quantity: 1 },
  ];

  assert.equal(analytics.trackGA4BeginCheckout(cart, 51.8), true);
  assert.equal(analytics.trackGA4BeginCheckout([cart[3]], 99), false);
  assert.equal(analytics.trackGA4BeginCheckout([], 0), false);
  assert.equal(analytics.productToGA4Item({ ...oil, sku: '' }), null);

  const captured = events();
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0][2].items.map(({ item_id, item_category }) => [item_id, item_category]), [
    [oil.sku, 'Aceites'],
    ['OFFLINE-CONSERVA', 'Conservas'],
    ['OFFLINE-UNKNOWN', ''],
  ]);
});

test('commerce events remain blocked without explicit statistics consent or a measurement ID', async () => {
  for (const options of [
    { consent: { method: 'implied', statistics: true } },
    { consent: { method: 'explicit', statistics: false } },
    { consent: {} },
    { measurementId: '' },
  ]) {
    const { analytics, events } = await loadAnalytics(options);
    assert.equal(analytics.trackGA4ViewItem(oil), false);
    assert.equal(analytics.trackGA4AddToCart(oil, 2), false);
    assert.equal(analytics.trackGA4BeginCheckout([{ ...oil, quantity: 2 }], 39.8), false);
    assert.deepEqual(events(), []);
  }
});

test('checkout rechecks statistics consent after consent is revoked', async () => {
  const { analytics, events, window } = await loadAnalytics();
  assert.equal(analytics.trackGA4ViewItem(oil), true);
  window.Cookiebot.consent.statistics = false;
  assert.equal(analytics.trackGA4BeginCheckout([{ ...oil, quantity: 2 }], 39.8), false);
  assert.deepEqual(events().map(([, eventName]) => eventName), ['view_item']);
});
