import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { runtime } from './helpers/vip-conversion-harness.mjs';

const source = await readFile(new URL('../src/pages/Checkout.jsx', import.meta.url), 'utf8');
const effectSource = source.match(/  useEffect\(\(\) => \{[\s\S]*?\n  \}, \[cart, promotionReviewReady, promotionReviewError, getCartTotal, getItemPrice\]\);/)?.[0];
assert.ok(effectSource, 'Checkout must run its entry effect with current cart and pricing dependencies');
const item = { sku: 'FIXTURE-SKU', price: 19.9, quantity: 2 };

async function fixture(options = {}) {
  const state = await runtime(options);
  const checkoutEntryTracked = { current: { meta: false, ga4: false } };
  let values = {
    cart: [item], promotionReviewReady: true, promotionReviewError: null,
    getCartTotal: () => 39.8, getItemPrice: product => product.price,
  };
  let effect;
  let cleanup;
  const render = (changes = {}) => {
    cleanup?.();
    values = { ...values, ...changes };
    runInNewContext(effectSource, {
      ...state.globals, ...values, checkoutEntryTracked,
      trackMetaInitiateCheckout: state.meta.trackMetaInitiateCheckout,
      trackGA4BeginCheckout: state.analytics.trackGA4BeginCheckout,
      useEffect: callback => { effect = callback; },
    });
    cleanup = effect();
  };
  return {
    ...state, render,
    metaEvents: () => state.metaCalls.filter(args => args[0] === 'track' && args[1] === 'InitiateCheckout'),
    begins: () => state.gaEvents().filter(args => args[1] === 'begin_checkout'),
    replay: () => { cleanup?.(); cleanup = effect(); },
    unmount: () => { cleanup?.(); },
  };
}

test('checkout entry emits both events before form submission with SKU, effective price, value and EUR', async () => {
  const f = await fixture();
  f.render({ getItemPrice: () => 18.5, getCartTotal: () => 37 });
  assert.equal(f.metaEvents().length, 1);
  assert.equal(f.begins().length, 1);
  const meta = f.metaEvents()[0][2];
  assert.equal(meta.content_ids[0], item.sku);
  assert.equal(meta.contents[0].quantity, 2);
  assert.equal(meta.contents[0].item_price, 18.5);
  assert.equal(meta.value, 37);
  assert.equal(meta.currency, 'EUR');
  const ga = f.begins()[0][2];
  assert.equal(ga.items[0].item_id, item.sku);
  assert.equal(ga.items[0].price, 18.5);
  assert.equal(ga.items[0].quantity, 2);
  assert.equal(ga.value, 37);
  assert.equal(ga.currency, 'EUR');
  assert.equal(f.requests.length, 0);
  f.unmount();
});

test('empty, unreviewed, failed-review, missing-SKU and invalid-total carts emit nothing', async () => {
  for (const changes of [
    { cart: [] }, { promotionReviewReady: false }, { promotionReviewError: 'Review unavailable' },
    { cart: [item, { ...item, sku: '' }] }, { getCartTotal: () => NaN }, { getCartTotal: () => -1 },
  ]) {
    const f = await fixture(); f.render(changes);
    assert.equal(f.metaEvents().length, 0);
    assert.equal(f.begins().length, 0);
    f.unmount();
  }
});

test('cart restoration waits for review and then emits once using reviewed values', async () => {
  const f = await fixture();
  f.render({ cart: [], promotionReviewReady: false });
  f.render({ cart: [item] });
  assert.equal(f.metaEvents().length, 0);
  f.render({ promotionReviewReady: true, getCartTotal: () => 35, getItemPrice: () => 17.5 });
  assert.equal(f.metaEvents().length, 1);
  assert.equal(f.begins().length, 1);
  assert.equal(f.metaEvents()[0][2].value, 35);
  f.unmount();
});

test('without consent or with implied consent no event is queued', async () => {
  for (const consent of [
    { method: 'explicit', marketing: false, statistics: false },
    { method: 'implied', marketing: true, statistics: true },
  ]) {
    const f = await fixture({ consent }); f.render();
    f.fire('CookiebotOnConsentReady'); f.fire('CookiebotOnDecline');
    assert.equal(f.metaEvents().length, 0);
    assert.equal(f.begins().length, 0);
    f.unmount();
  }
});

test('late marketing and statistics consent are independent, regardless of acceptance order', async () => {
  for (const first of ['marketing', 'statistics']) {
    const f = await fixture({ consent: { method: 'explicit', marketing: false, statistics: false } });
    f.render();
    f.window.Cookiebot.consent[first] = true; f.fire('CookiebotOnConsentReady');
    assert.equal(f.metaEvents().length, first === 'marketing' ? 1 : 0);
    assert.equal(f.begins().length, first === 'statistics' ? 1 : 0);
    f.window.Cookiebot.consent.marketing = true;
    f.window.Cookiebot.consent.statistics = true;
    f.fire(); f.fire();
    assert.equal(f.metaEvents().length, 1);
    assert.equal(f.begins().length, 1);
    f.unmount();
  }
});

test('late consent observes the current cart and current pricing rather than a stale closure', async () => {
  const f = await fixture({ consent: { method: 'explicit', marketing: false, statistics: false } });
  f.render();
  f.render({ cart: [{ ...item, sku: 'CURRENT-SKU', quantity: 1 }], getCartTotal: () => 12, getItemPrice: () => 12 });
  f.window.Cookiebot.consent.marketing = true;
  f.window.Cookiebot.consent.statistics = true;
  f.fire();
  assert.equal(f.metaEvents()[0][2].content_ids[0], 'CURRENT-SKU');
  assert.equal(f.begins()[0][2].items[0].quantity, 1);
  assert.equal(f.metaEvents()[0][2].value, 12);
  f.unmount();
});

test('rerenders, StrictMode effect replay and consent repetition do not duplicate entry', async () => {
  const f = await fixture(); f.render(); f.replay();
  f.render({ getCartTotal: () => 39.8, getItemPrice: product => product.price });
  f.fire(); f.fire('CookiebotOnConsentReady'); f.fire('CookiebotOnDecline');
  assert.equal(f.metaEvents().length, 1);
  assert.equal(f.begins().length, 1);
  assert.equal(f.listenerCount(), 3);
  f.unmount(); assert.equal(f.listenerCount(), 0);
  f.fire(); assert.equal(f.metaEvents().length, 1);
});

test('a real new checkout visit has its own entry flags, not a session-wide suppression', async () => {
  const first = await fixture(); first.render(); first.unmount();
  const next = await fixture({ storage: first.storage }); next.render();
  assert.equal(first.metaEvents().length, 1);
  assert.equal(next.metaEvents().length, 1);
  assert.equal(next.begins().length, 1);
  next.unmount();
});

test('unconfigured providers emit nothing and do not claim successful tracking', async () => {
  const f = await fixture({ pixel: '', ga: '' }); f.render(); f.fire();
  assert.equal(f.metaEvents().length, 0); assert.equal(f.begins().length, 0);
  f.unmount();
});

test('payment submission no longer calls either entry event', () => {
  const handler = source.slice(source.indexOf('const handleCheckout = async () => {'), source.indexOf('  if (cart.length === 0)'));
  assert.doesNotMatch(handler, /trackMetaInitiateCheckout|trackGA4BeginCheckout/);
  assert.match(handler, /revalidateDiscountForCheckout/);
  assert.match(handler, /metaMarketingConsent: hasMarketingConsent\(\)/);
});
