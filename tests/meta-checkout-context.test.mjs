import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const read = (file) => readFile(new URL(`../${file}`, import.meta.url), 'utf8');
const contextLoader = async (consent, cookies) => {
  let reads = 0;
  const source = (await read('src/utils/metaCheckoutContext.js'))
    .replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
  const document = { get cookie() { reads += 1; return cookies; } };
  const getContext = runInNewContext(`${source}\ngetMetaCheckoutContext;`, {
    window: { document }, hasMarketingConsent: () => consent,
  });
  return { getContext, reads: () => reads };
};

test('no cookie read without explicit marketing consent', async () => {
  const { getContext, reads } = await contextLoader(false, '_fbp=fb.1.1797970000000.123');
  assert.deepEqual(JSON.parse(JSON.stringify(getContext())), {});
  assert.equal(reads(), 0);
});

test('only existing valid fbp and fbc are copied, never synthetic click identifiers', async () => {
  const { getContext } = await contextLoader(true, '_fbp=fb.1.1797970000000.123; _fbc=fb.1.1797970000000.RealClick_123; unrelated=no');
  assert.deepEqual(JSON.parse(JSON.stringify(getContext())), {
    fbp: 'fb.1.1797970000000.123', fbc: 'fb.1.1797970000000.RealClick_123',
  });
  const empty = await contextLoader(true, 'unrelated=no');
  assert.deepEqual(JSON.parse(JSON.stringify(empty.getContext())), {});
});

test('malformed cookies do not block checkout or get truncated into other identifiers', async () => {
  for (const cookie of ['_fbp=%ZZ; _fbc=bad', '_fbp=fb.1.bad.123', `_fbc=fb.1.1797970000000.${'x'.repeat(501)}`]) {
    const { getContext } = await contextLoader(true, cookie);
    assert.deepEqual(JSON.parse(JSON.stringify(getContext())), {});
  }
});

test('Stripe client checks current consent and sends only bounded context', async () => {
  let currentConsent = true;
  const bodies = [];
  const source = (await read('src/services/stripeService.js'))
    .replace(/^import .*;\n/gm, '').replace(/^export /gm, '')
    .replace(/import\.meta\.env\.VITE_STRIPE_PUBLISHABLE_KEY/g, "'pk_offline'")
    .replace(/import\.meta\.env\.VITE_API_URL/g, "'https://offline.invalid'");
  const create = runInNewContext(`${source}\ncreateCheckoutSession;`, {
    loadStripe: () => null, console: { log() {}, error() {} },
    hasMarketingConsent: () => currentConsent,
    getMetaCheckoutContext: () => currentConsent ? { fbp: 'fb.1.1797970000000.123' } : {},
    window: { location: { href: '' } },
    fetch: async (url, options) => {
      assert.equal(url, 'https://offline.invalid/api/stripe/create-checkout-session');
      bodies.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ url: 'https://offline.invalid/checkout', order_number: 'OFFLINE' }) };
    },
  });
  const items = [{ id: 1, name: 'Offline', price: 10, quantity: 2 }];
  await create(items, { metaMarketingConsent: true });
  currentConsent = false;
  await create(items, { metaMarketingConsent: true });
  currentConsent = true;
  await create(items, { metaMarketingConsent: 'true' });
  assert.equal(bodies[0].customer_info.metaMarketingConsent, true);
  assert.deepEqual(bodies[0].meta_context, { fbp: 'fb.1.1797970000000.123' });
  for (const body of bodies.slice(1)) {
    assert.equal(body.customer_info.metaMarketingConsent, false);
    assert.deepEqual(body.meta_context, {});
  }
  for (const body of bodies) assert.deepEqual(body.items, [{ id: 1, name: 'Offline', price: 10, quantity: 2 }]);
});

test('CartContext preserves product category on new and merged cart lines', async () => {
  const cart = await read('src/context/CartContext.jsx');
  assert.match(cart, /category: cartProduct\.category \|\| ''/);
  assert.match(cart, /category: newCart\[existingItemIndex\]\.category \|\| cartProduct\.category \|\| ''/);
});
