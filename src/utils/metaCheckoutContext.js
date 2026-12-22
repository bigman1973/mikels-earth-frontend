import { hasMarketingConsent } from './metaPixel';

const PATTERNS = {
  fbp: /^fb\.\d+\.\d{10,16}\.\d+$/,
  fbc: /^fb\.\d+\.\d{10,16}\.[A-Za-z0-9_-]+$/,
};

export const getMetaCheckoutContext = () => {
  // Do not even read identifiers before affirmative Cookiebot marketing
  // consent. Existing cookie values only: never invent a click ID or fbc.
  if (!hasMarketingConsent()) return {};

  const result = {};
  const cookies = String(window.document.cookie || '').split(';');
  for (const [field, pattern] of Object.entries(PATTERNS)) {
    const prefix = `_${field}=`;
    const cookie = cookies.map((value) => value.trim()).find((value) => value.startsWith(prefix));
    if (!cookie) continue;
    try {
      const value = decodeURIComponent(cookie.slice(prefix.length));
      if (value.length <= 500 && pattern.test(value)) result[field] = value;
    } catch {
      // A malformed cookie must never block checkout.
    }
  }
  return result;
};
