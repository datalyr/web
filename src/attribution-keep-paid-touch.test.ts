/**
 * What a visitor came from must survive moving around the site, paying and signing in.
 */

export {};

import { AttributionManager } from './attribution';
import { storage } from './storage';
import { detectReferrerSource } from './utils';

function open(path: string, referrer: string): AttributionManager {
  window.history.replaceState({}, '', path);
  Object.defineProperty(document, 'referrer', { configurable: true, value: referrer });
  return new AttributionManager();
}

/** An in-page navigation, as index.ts handles it. */
function navigate(attr: AttributionManager, path: string): Record<string, any> {
  window.history.replaceState({}, '', path);
  attr.clearCache();
  return attr.getAttributionData();
}

const lastTouch = () => storage.get('dl_last_touch');

beforeEach(() => localStorage.clear());
afterAll(() => {
  localStorage.clear();
  Object.defineProperty(document, 'referrer', { configurable: true, value: '' });
  window.history.replaceState({}, '', '/');
});

describe('moving around inside a page', () => {
  test.each([
    ['another route', '/pricing'],
    ['the query string removed', '/'],
    ['back to the landing URL', '/?gclid=paid&utm_campaign=spring'],
  ])('%s keeps the ad click', (_label, path) => {
    const attr = open('/?gclid=paid&utm_campaign=spring', 'https://www.google.com/');
    attr.getAttributionData();
    const event = navigate(attr, path);
    expect(event).toEqual(expect.objectContaining({ clickId: 'paid', source: 'google', medium: 'cpc', campaign: 'spring' }));
    expect(event.referrer).toBe('https://www.google.com/');
    expect(lastTouch()).toEqual(expect.objectContaining({ clickId: 'paid', medium: 'cpc', campaign: 'spring' }));
  });

  test('an organic visit stays organic', () => {
    const attr = open('/', 'https://www.google.com/');
    attr.getAttributionData();
    expect(navigate(attr, '/pricing')).toEqual(expect.objectContaining({ source: 'google', medium: 'organic' }));
  });

  test('a route with its own UTMs is a new touch', () => {
    const attr = open('/?gclid=paid', 'https://www.google.com/');
    attr.getAttributionData();
    navigate(attr, '/offer?utm_source=newsletter&utm_medium=email');
    expect(lastTouch()).toEqual(expect.objectContaining({ source: 'newsletter', medium: 'email' }));
  });

  test('a held landing call read later still has its referrer', () => {
    const attr = open('/start', 'https://www.google.com/');
    const landing = { href: window.location.href, time: Date.now(), store: true };
    window.history.replaceState({}, '', '/pricing');
    attr.clearCache();
    expect(attr.asOf(landing, () => attr.getAttributionData()).source).toBe('google');
    expect(attr.getAttributionData().source).toBe('google');
  });
});

describe('coming back from paying or signing in', () => {
  test.each([
    'https://checkout.stripe.com/', 'https://www.paypal.com/', 'https://accounts.google.com/',
    'https://my-shop.myshopify.com/', 'https://tenant.auth0.com/',
  ])('%s is not a new source', (referrer) => {
    open('/?fbclid=paid', 'https://l.facebook.com/').getAttributionData();
    const back = open('/success', referrer).getAttributionData();
    expect(back).toEqual(expect.objectContaining({ clickId: 'paid', source: 'facebook', medium: 'cpc' }));
    expect(lastTouch().source).toBe('facebook');
  });

  test('any other site is a new source', () => {
    open('/?fbclid=paid', 'https://l.facebook.com/').getAttributionData();
    expect(open('/', 'https://blog.example.org/').getAttributionData().source).toBe('referral');
  });
});

describe('plain ?source= / ?medium= / ?campaign=', () => {
  test('UTMs win over them', () => {
    const event = open('/?utm_source=facebook&utm_campaign=spring&source=hero&campaign=button', '').getAttributionData();
    expect(event).toEqual(expect.objectContaining({ source: 'facebook', utm_source: 'facebook', campaign: 'spring' }));
  });

  test('on a link inside the site they label the event, not where the visitor came from', () => {
    open('/?gclid=paid', 'https://www.google.com/').getAttributionData();
    const event = open('/signup?source=navbar', 'http://localhost/').getAttributionData();
    expect(event.source).toBe('navbar');
    expect(lastTouch()).toEqual(expect.objectContaining({ clickId: 'paid', source: 'google' }));
  });

  test('from another site they are a new touch, as before', () => {
    open('/?gclid=paid', 'https://www.google.com/').getAttributionData();
    open('/?source=partner', 'https://partner.example.org/').getAttributionData();
    expect(lastTouch().source).toBe('partner');
  });
});

describe('source names', () => {
  test.each([
    ['www.climbing.com', 'other'], ['notreddit.com', 'other'], ['google.example.com', 'other'],
    ['www.bing.com', 'bing'], ['l.facebook.com', 'facebook'], ['old.reddit.com', 'reddit'],
    ['www.google.com', 'google'], ['www.google.co.uk', 'google'], ['google.com.au', 'google'], ['news.google.de', 'google'],
    ['com.google.android.googlequicksearchbox', 'google'],
  ])('%s → %s', (host, source) => {
    expect(detectReferrerSource(host)).toBe(source);
    const captured = open('/', `https://${host}/`).captureAttribution().source;
    expect(captured).toBe(source === 'other' ? 'referral' : source);
  });

  test('an OpenAI Ads click is named', () => {
    expect(open('/?oppref=op_1', '').captureAttribution()).toEqual(expect.objectContaining({ source: 'openai', medium: 'cpc' }));
  });
});
