import { describe, expect, it } from 'vitest';
import { isLegitTarget } from '../lib/legit-patterns.js';
import { isConsentOverlay } from '../lib/consent.js';
import { MAX_TEXT_CHARS, phoneNearSupport, scamHits, scamPoints } from '../lib/scam-text.js';

describe('isLegitTarget', () => {
  it.each([
    'https://accounts.google.com/o/oauth2/auth?client_id=x',
    'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    'https://login.live.com/oauth20_authorize.srf',
    'https://appleid.apple.com/auth/authorize',
    'https://github.com/login/oauth/authorize?client_id=x',
    'https://dev-1.okta.com/oauth2/v1/authorize',
    'https://tenant.auth0.com/authorize',
    'https://www.paypal.com/checkoutnow?token=x',
    'https://js.stripe.com/v3/',
    'https://checkout.shopify.com/cart',
    'https://secure.3dsecure.io/challenge',
  ])('accepts %s', (url) => {
    expect(isLegitTarget(url)).toBe(true);
  });

  it.each([
    'https://github.com/someone/repo', // only the OAuth path is legitimate, not the whole host
    'https://www.paypal.com/home', // only the checkout path
    'https://okta.com/', // the wildcard needs a subdomain
    'https://evil-accounts.google.com.example.test/', // the host must end in the listed domain
    'http://accounts.google.com/o/oauth2/auth', // sign-in must use https
    'https://example.test/',
  ])('rejects %s', (url) => {
    expect(isLegitTarget(url)).toBe(false);
  });

  it('accepts extra patterns in the same syntax', () => {
    expect(isLegitTarget('https://pay.example.test/checkout/123', ['pay.example.test/checkout'])).toBe(true);
    expect(isLegitTarget('https://pay.example.test/other', ['pay.example.test/checkout'])).toBe(false);
  });

  it('rejects a string that is not a URL', () => {
    expect(isLegitTarget('not a url')).toBe(false);
  });
});

describe('isConsentOverlay', () => {
  it('recognises a consent framework by its element ID or class', () => {
    expect(isConsentOverlay({ ids: ['onetrust-banner-sdk'] })).toBe(true);
    expect(isConsentOverlay({ classes: ['CybotCookiebotDialog'] })).toBe(true);
    expect(isConsentOverlay({ classes: ['didomi-popup-container'] })).toBe(true);
  });

  it('recognises a consent banner by its wording', () => {
    expect(isConsentOverlay({ text: 'We use cookies to improve your experience. Accept all cookies.' })).toBe(true);
  });

  it('does not treat an ordinary overlay as consent', () => {
    expect(isConsentOverlay({ ids: ['promo'], classes: ['modal'], text: 'Win a free phone today' })).toBe(false);
  });
});

describe('scam text', () => {
  it('counts each scam phrase once', () => {
    expect(scamHits('Your computer is infected. Your computer is infected.')).toBe(1);
    expect(scamHits('Your computer is infected. Do not close this window.')).toBe(2);
  });

  it('counts a phone number that sits near a support phrase', () => {
    expect(phoneNearSupport('For help, call 1-800-555-0100 now')).toBe(true);
    expect(phoneNearSupport('The meeting code is 2024 0815 0019 today')).toBe(false);
  });

  it('counts phone numbers in the usual formats', () => {
    expect(phoneNearSupport('Call support at +1 (888) 555-0199')).toBe(true);
    expect(phoneNearSupport('Helpline: +44 20 7946 0958')).toBe(true);
    expect(phoneNearSupport('Call 1.800.555.0100 for support')).toBe(true);
    expect(phoneNearSupport('Toll-free support 02-123-4567')).toBe(true);
    expect(phoneNearSupport('call support 1–888–555–0199')).toBe(true);
    expect(phoneNearSupport('Call support +66812345678')).toBe(true);
    expect(phoneNearSupport('call support 1 800 555 0100')).toBe(true);
    expect(phoneNearSupport('Support Tel.1-800-555-0100')).toBe(true);
    expect(phoneNearSupport('support โทร.081-234-5678')).toBe(true);
    expect(phoneNearSupport('call support 2135550199')).toBe(true);
    expect(phoneNearSupport('call support 800-5550100')).toBe(true);
    expect(phoneNearSupport('call support 081-2345678')).toBe(true);
    expect(phoneNearSupport('call support 02-1234567')).toBe(true);
    expect(phoneNearSupport('call support +44 (0) 20 7946 0958')).toBe(true);
    expect(phoneNearSupport('call support 0800 123 4567')).toBe(true);
    expect(phoneNearSupport('call support 020 7946 0958')).toBe(true);
    expect(phoneNearSupport('call support 1800 123 456')).toBe(true);
    expect(phoneNearSupport('call support +44 20 7946 0958 2026')).toBe(true);
  });

  it('finds a phone number next to other numbers', () => {
    // innerText puts a line break between blocks, so numbers often sit on neighbouring lines.
    expect(phoneNearSupport('Call Microsoft Support\n1-888-555-0199\n1-877-555-0100')).toBe(true);
    expect(phoneNearSupport('Call Microsoft Support 1-888-555-0199 1-888-555-0199')).toBe(true);
    expect(phoneNearSupport('Call 1-888-555-0199 - 1-877-555-0100')).toBe(true);
    expect(phoneNearSupport('call support 1-888-555-0199\n2026-10-31')).toBe(true);
    expect(phoneNearSupport('call support\n0812345678\n0812345679')).toBe(true);
  });

  it('does not take a date, a time or an IP address for a phone number', () => {
    // Text from a real Google page: a date and an IP address near the word "support".
    expect(phoneNearSupport('ip address: 27.130.61.249 time: 2026-10-30t18:33:32z url: /search?q=microsoft+support')).toBe(false);
    expect(phoneNearSupport('Support ends on 2026-10-30 for this version')).toBe(false);
    expect(phoneNearSupport('support 30.10.2026 14:05')).toBe(false);
    expect(phoneNearSupport('support 10-30-2026 14:05')).toBe(false);
    expect(phoneNearSupport('support 31 10 2026 1430')).toBe(false);
    expect(phoneNearSupport('support 192.168.1.1 10.0.0.1')).toBe(false);
    expect(phoneNearSupport('support 27.130.61.249 18')).toBe(false);
  });

  it('does not take version, order or other long numbers for a phone number', () => {
    expect(phoneNearSupport('support OS Build 26100.2033')).toBe(false);
    expect(phoneNearSupport('Microsoft Support ends 14 October 2025 (version 22H2, 19045.5011)')).toBe(false);
    expect(phoneNearSupport('support version 10.0.26200.1234')).toBe(false);
    expect(phoneNearSupport('support Chrome 130.0.6723.91')).toBe(false);
    expect(phoneNearSupport('support order number 1234-5678-9012')).toBe(false);
    expect(phoneNearSupport('support id 550e8400-e29b-41d4-a716-446655440000')).toBe(false);
    expect(phoneNearSupport('support 1 234 567 890 views')).toBe(false);
    expect(phoneNearSupport('support price 1 299.00 - 2 499.00')).toBe(false);
    expect(phoneNearSupport('support ISBN 978-0-306-40615-7')).toBe(false);
    expect(phoneNearSupport('support order 123-456-7890')).toBe(false);
    expect(phoneNearSupport('support ticket 555-123-4567')).toBe(false);
    expect(phoneNearSupport('support id 100 200 3000')).toBe(false);
    expect(phoneNearSupport('support 01-123-4567')).toBe(false);
    expect(phoneNearSupport('support 10:30 +0700 2026 1030')).toBe(false);
  });

  it('needs "call" or "support" as a whole word, not inside another word', () => {
    expect(phoneNearSupport('Product recall notice 555 123 4567')).toBe(false);
    expect(phoneNearSupport('Unsupported region 555 123 4567')).toBe(false);
  });

  it('adds a phone hit to the phrase hits', () => {
    expect(scamHits('Virus detected. Call support at +1 (888) 555-0199')).toBe(2);
  });

  it('caps the points at 70', () => {
    expect(scamPoints(1)).toBe(35);
    expect(scamPoints(2)).toBe(70);
    expect(scamPoints(5)).toBe(70);
  });

  it('reads only the first 20,000 characters', () => {
    const late = `${'x'.repeat(MAX_TEXT_CHARS)} your computer is infected`;
    expect(scamHits(late)).toBe(0);
  });
});
