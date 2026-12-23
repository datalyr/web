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

describe('tracking is allowed only after a route change', () => {
  test('the referrer still counts, once', () => {
    const attr = open('/', 'https://www.google.com/');
    const event = navigate(attr, '/pricing'); // nothing was read on the landing page
    expect(event).toEqual(expect.objectContaining({ source: 'google', medium: 'organic' }));
    expect(lastTouch()).toEqual(expect.objectContaining({ source: 'google', medium: 'organic' }));
  });

  test('also when the page asked for the attribution before', () => {
    const attr = open('/', 'https://www.google.com/');
    attr.captureAttribution(); // getAttribution(): stores nothing
    expect(navigate(attr, '/pricing')).toEqual(expect.objectContaining({ source: 'google', medium: 'organic' }));
    expect(lastTouch()).toEqual(expect.objectContaining({ source: 'google', medium: 'organic' }));
  });

  test('a label on a link inside the site is still only a label', () => {
    const attr = open('/', '');
    attr.getAttributionData();
    expect(navigate(attr, '/signup?source=navbar').source).toBe('navbar');
    expect(lastTouch()).toBeNull();
  });

  test('it does not replace a stored ad click', () => {
    open('/?gclid=paid', 'https://www.google.com/').getAttributionData();
    navigate(open('/', 'https://www.google.com/'), '/pricing');
    expect(lastTouch()).toEqual(expect.objectContaining({ clickId: 'paid', medium: 'cpc' }));
  });
});

describe('the page is loaded again', () => {
  const withNavigation = (type: string): void => {
    Object.defineProperty(performance, 'getEntriesByType', { value: () => [{ type }], configurable: true, writable: true });
  };
  afterEach(() => { delete (performance as any).getEntriesByType; });

  test.each(['reload', 'back_forward'])('%s after a route change keeps the ad click', (type) => {
    const attr = open('/?gclid=paid', 'https://www.google.com/');
    attr.getAttributionData();
    navigate(attr, '/pricing');
    withNavigation(type);
    const event = open('/pricing', 'https://www.google.com/').getAttributionData(); // same referrer
    expect(event).toEqual(expect.objectContaining({ clickId: 'paid', medium: 'cpc' }));
    expect(lastTouch()).toEqual(expect.objectContaining({ clickId: 'paid', medium: 'cpc' }));
  });

  test('without anything stored the referrer still counts', () => {
    withNavigation('reload');
    expect(open('/pricing', 'https://www.google.com/').getAttributionData().source).toBe('google');
  });

  test('a new visit counts as before', () => {
    open('/?gclid=paid', 'https://www.google.com/').getAttributionData();
    withNavigation('navigate');
    open('/', 'https://www.bing.com/').getAttributionData();
    expect(lastTouch().source).toBe('bing');
  });
});

describe('a site that reads the attribution while the banner is open', () => {
  test('the page moved to is not taken for the landing page', () => {
    const attr = open('/?gclid=paid', 'https://www.google.com/');
    const landing = { href: window.location.href, time: Date.now(), store: true };
    window.history.replaceState({}, '', '/pricing');
    attr.clearCache();
    attr.captureAttribution(); // getAttribution(), before the answer
    attr.asOf(landing, () => attr.getAttributionData()); // yes: the held landing first
    expect(attr.getAttributionData()).toEqual(expect.objectContaining({ clickId: 'paid', medium: 'cpc' }));
    expect(lastTouch()).toEqual(expect.objectContaining({ clickId: 'paid', medium: 'cpc' }));
  });
});

describe('getAttribution() and setAttribution() after a route change', () => {
  function sdk(path: string, referrer: string): any {
    window.history.replaceState({}, '', path);
    Object.defineProperty(document, 'referrer', { configurable: true, value: referrer });
    let instance: any;
    jest.isolateModules(() => { instance = require('./index').createDatalyrInstance(); });
    instance.init({
      workspaceId: 'ws-touch', enablePerformanceTracking: false, enableContainer: false, trackPageViews: false,
      trackSPA: false, stripePaymentLinks: false, stripeCheckoutSessions: false, inAppHandoff: false,
    });
    return instance;
  }

  test.each([
    ['organic', '/', { source: 'google', medium: 'organic' }],
    ['paid', '/?gclid=paid', { source: 'google', medium: 'cpc', clickId: 'paid' }],
  ])('an %s visit keeps its source', (_label, path, expected) => {
    const instance = sdk(path, 'https://www.google.com/');
    window.history.replaceState({}, '', '/pricing');
    instance.attribution.clearCache();
    expect(instance.getAttribution()).toEqual(expect.objectContaining(expected));
    expect(instance.getAttribution().landingPath).toBe('/pricing');
    expect(() => instance.setAttribution(null)).not.toThrow();
    instance.setAttribution({ campaign: 'x' });
    expect(lastTouch()).toEqual(expect.objectContaining({ ...expected, campaign: 'x' }));
    instance.destroy();
  });
});

describe('setAttribution() with a source of its own, after a route change', () => {
  const moved = (): AttributionManager => {
    const attr = open('/?utm_source=facebook&utm_medium=paid&utm_campaign=spring&fbclid=X', 'https://l.facebook.com/');
    attr.getAttributionData();
    navigate(attr, '/pricing');
    return attr;
  };

  test.each([{ source: 'partner' }, { utm_source: 'partner' }])('%p takes nothing over from the ad', (given) => {
    const base: Record<string, any> = (moved() as any).currentAttribution(given as any);
    for (const key of ['utm_source', 'utm_campaign', 'campaign', 'clickId', 'fbclid']) expect(base[key]).toBeUndefined();
  });

  test('another campaign of the same source replaces both names', () => {
    const base: Record<string, any> = (moved() as any).currentAttribution({ campaign: 'summer' });
    expect(base).toEqual(expect.objectContaining({ source: 'facebook', utm_source: 'facebook', clickId: 'X' }));
    expect(base.utm_campaign).toBeUndefined();
  });
});

test('stripeLinkDomains given as a text does not stop the attribution', () => {
  open('/', 'https://blog.example.org/');
  const attr = new AttributionManager({ paymentLinkDomains: () => 'pay.example.org' } as any);
  expect(attr.getAttributionData().source).toBe('referral');
});

describe('coming back from paying or signing in', () => {
  test.each([
    'https://checkout.stripe.com/', 'https://www.paypal.com/', 'https://accounts.google.com/',
    'https://my-shop.myshopify.com/', 'https://tenant.auth0.com/', 'https://buy.stripe.com/',
  ])('%s is not a new source', (referrer) => {
    open('/?fbclid=paid', 'https://l.facebook.com/').getAttributionData();
    const back = open('/success', referrer).getAttributionData();
    expect(back).toEqual(expect.objectContaining({ clickId: 'paid', source: 'facebook', medium: 'cpc' }));
    expect(lastTouch().source).toBe('facebook');
  });

  test('the site\'s own payment link address is not a new source', () => {
    open('/?fbclid=paid', 'https://l.facebook.com/').getAttributionData();
    open('/thanks', 'https://pay.example.org/');
    const attr = new AttributionManager({ paymentLinkDomains: () => ['pay.example.org'] } as any);
    expect(attr.getAttributionData().source).toBe('facebook');
  });

  test('a label on the return address is not a new source', () => {
    open('/?fbclid=paid', 'https://l.facebook.com/').getAttributionData();
    open('/thanks?source=checkout', 'https://checkout.stripe.com/').getAttributionData();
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

  test('a tracked parameter named id is kept next to utm_id', () => {
    window.history.replaceState({}, '', '/?id=5&utm_id=9');
    expect(new AttributionManager({ trackedParams: ['id'] }).captureAttribution()).toEqual(expect.objectContaining({ id: '5', utm_id: '9' }));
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
    ['www.bing.com', 'bing'], ['l.facebook.com', 'facebook'], ['old.reddit.com', 'reddit'], ['www.pinterest.com.au', 'pinterest'],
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
