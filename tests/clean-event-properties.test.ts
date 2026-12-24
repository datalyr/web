// cleanEventProperties (init option, default off).
//
// Off (or absent): event properties are exactly what they were before the option existed.
// Customer webhooks receive every event property, so nothing may change for them.
// On: duplicate and misleading auto-captured properties are left out:
//   1. camelCase twins of first/last-touch fields, and referrerHost
//   2. performance: no 0 pageLoadTime, no timeOnPage, only on the first (hard-load) page()
//   3. session: no session_duration; session_events counts tracked events only; the event
//      that opens a session counts toward it
//   4. landingPage / landingPath (always the current page; url / path carry it)
// The off key set is pinned by difference (on = off minus exactly the listed keys) and by
// a list of keys that must still be there, so a missed or extra key fails either way.
export {};

import { AttributionManager } from '../src/attribution';

type DatalyrSdkModule = typeof import('../src/index');

const DAY = 86400000;
const MIN = 60000;

const CAMEL_TWINS = [
  'firstTouchSource', 'firstTouchMedium', 'firstTouchCampaign',
  'lastTouchSource', 'lastTouchMedium', 'lastTouchCampaign',
  'touchpointCount', 'daysSinceFirstTouch',
];
const SNAKE_KEPT = [
  'first_touch_source', 'first_touch_medium', 'first_touch_campaign', 'first_touch_timestamp',
  'last_touch_source', 'last_touch_medium', 'last_touch_campaign', 'last_touch_timestamp',
  'touchpoint_count', 'days_since_first_touch',
  'utm_source', 'utm_medium', 'utm_campaign', 'source', 'medium', 'campaign',
];
const LANDING = ['landingPage', 'landingPath'];
/** Top-level keys that disappear with the option on (referrerHost only when there is a referrer). */
const DROPPED_TOP_LEVEL = [...CAMEL_TWINS, 'referrerHost', ...LANDING, 'session_duration'];

function withUrl(search: string) {
  window.history.replaceState({}, '', `/landing${search}`);
}

function setReferrer(value: string) {
  Object.defineProperty(document, 'referrer', { value, configurable: true });
}

/** Store a paid first + last touch from a landing `daysAgo` days back. */
function seedTouch(daysAgo: number) {
  const realNow = Date.now;
  const then = realNow() - daysAgo * DAY;
  Date.now = () => then;
  try {
    withUrl('?utm_source=facebook&utm_medium=paid&utm_campaign=spring');
    new AttributionManager({} as never).getAttributionData();
  } finally {
    Date.now = realNow;
  }
  withUrl('');
  return then;
}

function loadSdk(): DatalyrSdkModule {
  let sdk!: DatalyrSdkModule;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sdk = require('../src/index') as DatalyrSdkModule;
  });
  return sdk;
}

const live: any[] = [];

async function makeSdk(extra: Record<string, unknown> = {}) {
  const instance = loadSdk().createDatalyrInstance();
  live.push(instance);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  instance.init({
    workspaceId: 'ws-clean-props',
    enableContainer: false,
    enableFingerprinting: false,
    enablePerformanceTracking: false,
    trackPageViews: false,
    trackSPA: false,
    stripePaymentLinks: false,
    ...extra,
  } as any);
  await instance.ready();
  return instance;
}

/** event_data of every event the instance builds, as it would serialise (undefined dropped). */
function captureEventData(instance: any): Array<{ name: string; data: any }> {
  const seen: Array<{ name: string; data: any }> = [];
  const original = instance.createEventPayload.bind(instance);
  instance.createEventPayload = (name: string, ...rest: any[]) => {
    const payload = original(name, ...rest);
    seen.push({ name, data: JSON.parse(JSON.stringify(payload.event_data)) });
    return payload;
  };
  return seen;
}

function last(events: Array<{ name: string; data: any }>, name: string) {
  const found = events.filter((e) => e.name === name);
  return found[found.length - 1].data;
}

const sortedKeys = (o: Record<string, unknown>) => Object.keys(o).sort();

/** Navigation Timing entry stub; jsdom has none. */
function stubNavigation(nav: Record<string, number>) {
  const had = Object.prototype.hasOwnProperty.call(performance, 'getEntriesByType');
  const original = (performance as any).getEntriesByType;
  Object.defineProperty(performance, 'getEntriesByType', {
    value: (type: string) => (type === 'navigation' ? [nav] : []),
    configurable: true,
    writable: true,
  });
  return () => {
    if (had) Object.defineProperty(performance, 'getEntriesByType', { value: original, configurable: true, writable: true });
    else delete (performance as any).getEntriesByType;
  };
}

const NAV_NOT_LOADED = {
  loadEventEnd: 0, domContentLoadedEventEnd: 371, responseStart: 120,
  domainLookupStart: 1, domainLookupEnd: 5, connectStart: 5, connectEnd: 20,
  requestStart: 21, responseEnd: 130,
};

/** Freeze Date.now at a value the test moves forward. */
function controlClock() {
  const realNow = Date.now;
  let now = realNow();
  jest.spyOn(Date, 'now').mockImplementation(() => now);
  return { advance: (ms: number) => { now += ms; } };
}

function activityTick() {
  window.dispatchEvent(new Event('mousedown'));
}

describe('cleanEventProperties', () => {
  let restoreNav: (() => void) | null = null;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    delete (window as any).datalyr;
    withUrl('');
    setReferrer('');
  });

  afterEach(() => {
    // Old instances keep window activity listeners; a tick in a later test must reach only that test's SDK.
    while (live.length) {
      try { live.pop().destroy(); } catch { /* best effort */ }
    }
    restoreNav?.();
    restoreNav = null;
    setReferrer('');
    delete (window as any).datalyr;
    jest.restoreAllMocks();
  });

  describe('off (default): event properties as before', () => {
    it('returning-visitor pageview: every key that the option would drop is still sent', async () => {
      seedTouch(30);
      setReferrer('http://localhost/pricing');
      restoreNav = stubNavigation(NAV_NOT_LOADED);
      const absent = await makeSdk({ enablePerformanceTracking: true });
      const events = captureEventData(absent);

      absent.page();

      const pv = last(events, 'pageview');
      for (const k of [...DROPPED_TOP_LEVEL, ...SNAKE_KEPT, 'referrer_host', 'time_since_session_start']) {
        expect(pv).toHaveProperty(k);
      }
      expect(pv.referrerHost).toBe('localhost');
      expect(pv.landingPath).toBe(pv.path);
      expect(pv.performance.pageLoadTime).toBe(0);
      expect(pv.performance).toHaveProperty('timeOnPage');
    });

    it('cleanEventProperties: false sends the same key set as the option left out (pageview and purchase)', async () => {
      seedTouch(30);
      setReferrer('http://localhost/pricing');
      restoreNav = stubNavigation(NAV_NOT_LOADED);

      const absent = await makeSdk({ enablePerformanceTracking: true });
      const a = captureEventData(absent);
      absent.page();
      absent.track('purchase', { value: 49, currency: 'USD' });

      const explicitOff = await makeSdk({ enablePerformanceTracking: true, cleanEventProperties: false });
      const b = captureEventData(explicitOff);
      explicitOff.page();
      explicitOff.track('purchase', { value: 49, currency: 'USD' });

      for (const name of ['pageview', 'purchase']) {
        expect(sortedKeys(last(b, name))).toEqual(sortedKeys(last(a, name)));
      }
      expect(sortedKeys(last(b, 'pageview').performance)).toEqual(sortedKeys(last(a, 'pageview').performance));
    });

    it('activity ticks still count toward session_events, and a mid-page new session still reads 0', async () => {
      const clock = controlClock();
      const sdk = await makeSdk();
      const events = captureEventData(sdk);

      sdk.track('first');
      const before = last(events, 'first').session_events;
      clock.advance(2000);
      activityTick();
      sdk.track('second');
      expect(last(events, 'second').session_events).toBe(before + 2);

      clock.advance(31 * MIN);
      sdk.track('purchase');
      expect(last(events, 'purchase').session_events).toBe(0);
      expect(last(events, 'purchase').session_duration).toBe(0);
    });
  });

  describe('on', () => {
    it('removes exactly the listed keys from a returning-visitor pageview and purchase; values of the rest unchanged', async () => {
      seedTouch(30);
      setReferrer('http://localhost/pricing');

      const off = await makeSdk();
      const offEvents = captureEventData(off);
      off.page();
      off.track('purchase', { value: 49, currency: 'USD' });

      const on = await makeSdk({ cleanEventProperties: true });
      const onEvents = captureEventData(on);
      on.page();
      on.track('purchase', { value: 49, currency: 'USD' });

      const volatile = new Set(['session_events', 'session_page_views', 'time_since_session_start']);
      for (const name of ['pageview', 'purchase']) {
        const offData = last(offEvents, name);
        const onData = last(onEvents, name);
        const expected = sortedKeys(offData).filter((k) => !DROPPED_TOP_LEVEL.includes(k));
        expect(sortedKeys(onData)).toEqual(expected);
        for (const k of expected) {
          if (!volatile.has(k)) expect(onData[k]).toEqual(offData[k]);
        }
      }
    });

    it('1. camelCase twins and referrerHost are gone; snake_case and utm/source/medium/campaign stay', async () => {
      seedTouch(30);
      setReferrer('http://localhost/pricing');
      const sdk = await makeSdk({ cleanEventProperties: true });
      const events = captureEventData(sdk);

      sdk.page();
      sdk.track('purchase', { value: 49 });

      for (const name of ['pageview', 'purchase']) {
        const data = last(events, name);
        for (const k of [...CAMEL_TWINS, 'referrerHost']) expect(data).not.toHaveProperty(k);
        for (const k of SNAKE_KEPT) expect(data).toHaveProperty(k);
        expect(data.source).toBe('facebook');
        expect(data.utm_campaign).toBe('spring');
        expect(data.days_since_first_touch).toBe(30);
      }
      expect(last(events, 'pageview').referrer_host).toBe('localhost');
    });

    it('1. a caller-set camelCase property is still sent (only the auto-captured copy is dropped)', async () => {
      const sdk = await makeSdk({ cleanEventProperties: true });
      const events = captureEventData(sdk);
      sdk.track('signup', { firstTouchSource: 'partner', landingPage: '/promo' });
      const data = last(events, 'signup');
      expect(data.firstTouchSource).toBe('partner');
      expect(data.landingPage).toBe('/promo');
    });

    it('2. performance: no 0 pageLoadTime, no timeOnPage, and only on the first page()', async () => {
      restoreNav = stubNavigation(NAV_NOT_LOADED);
      const sdk = await makeSdk({ enablePerformanceTracking: true, cleanEventProperties: true });
      const events = captureEventData(sdk);

      sdk.page();
      const first = last(events, 'pageview');
      expect(first.performance).not.toHaveProperty('pageLoadTime');
      expect(first.performance).not.toHaveProperty('timeOnPage');
      expect(first.performance.domReadyTime).toBe(371);

      window.history.pushState({}, '', '/next-route');
      sdk.page();
      expect(last(events, 'pageview')).not.toHaveProperty('performance');
    });

    it('2. performance: pageLoadTime is sent once the load event has finished', async () => {
      restoreNav = stubNavigation({ ...NAV_NOT_LOADED, loadEventEnd: 1234 });
      const sdk = await makeSdk({ enablePerformanceTracking: true, cleanEventProperties: true });
      const events = captureEventData(sdk);
      sdk.page();
      expect(last(events, 'pageview').performance.pageLoadTime).toBe(1234);
    });

    it('2. performance: a page() with no timings does not use up the one performance send', async () => {
      restoreNav = stubNavigation({}); // for the restore; then no navigation entry yet
      Object.defineProperty(performance, 'getEntriesByType', { value: () => [], configurable: true, writable: true });
      const sdk = await makeSdk({ enablePerformanceTracking: true, cleanEventProperties: true });
      const events = captureEventData(sdk);
      sdk.page();
      expect(last(events, 'pageview')).not.toHaveProperty('performance');

      Object.defineProperty(performance, 'getEntriesByType', {
        value: (type: string) => (type === 'navigation' ? [NAV_NOT_LOADED] : []),
        configurable: true,
        writable: true,
      });
      sdk.page();
      expect(last(events, 'pageview').performance.domReadyTime).toBe(371);
      sdk.page();
      expect(last(events, 'pageview')).not.toHaveProperty('performance');
    });

    it('2. off: route-change pageviews still repeat performance (today\'s behaviour)', async () => {
      restoreNav = stubNavigation(NAV_NOT_LOADED);
      const sdk = await makeSdk({ enablePerformanceTracking: true });
      const events = captureEventData(sdk);
      sdk.page();
      window.history.pushState({}, '', '/next-route');
      sdk.page();
      expect(last(events, 'pageview').performance.pageLoadTime).toBe(0);
    });

    it('3. no session_duration; time_since_session_start stays', async () => {
      const sdk = await makeSdk({ cleanEventProperties: true });
      const events = captureEventData(sdk);
      sdk.track('purchase');
      const data = last(events, 'purchase');
      expect(data).not.toHaveProperty('session_duration');
      expect(typeof data.time_since_session_start).toBe('number');
      expect(typeof data.session_start).toBe('number');
    });

    it('3. activity ticks do not count toward session_events', async () => {
      const clock = controlClock();
      const sdk = await makeSdk({ cleanEventProperties: true });
      const events = captureEventData(sdk);

      sdk.track('first');
      const before = last(events, 'first').session_events;
      for (let i = 0; i < 3; i++) {
        clock.advance(2000);
        activityTick();
      }
      sdk.track('second');
      expect(last(events, 'second').session_events).toBe(before + 1);
    });

    it('3. the event that opens a new session counts: session_events 1, landing pageview session_page_views 1', async () => {
      const clock = controlClock();
      const sdk = await makeSdk({ cleanEventProperties: true });
      const events = captureEventData(sdk);

      sdk.track('first');
      const firstSession = last(events, 'first').session_id;

      clock.advance(31 * MIN);
      sdk.page();
      const landing = last(events, 'pageview');
      expect(landing.session_id).not.toBe(firstSession);
      expect(landing.session_page_views).toBe(1);
      expect(landing.session_events).toBe(1);

      sdk.track('purchase');
      expect(last(events, 'purchase').session_events).toBe(2);
      expect(last(events, 'purchase').session_page_views).toBe(1);
    });

    it('3. session timeout still works: 31 idle minutes start a new session', async () => {
      const clock = controlClock();
      const sdk = await makeSdk({ cleanEventProperties: true });
      const events = captureEventData(sdk);

      sdk.track('first');
      const firstSession = last(events, 'first').session_id;
      clock.advance(29 * MIN);
      sdk.track('second');
      expect(last(events, 'second').session_id).toBe(firstSession);

      clock.advance(31 * MIN);
      sdk.track('third');
      expect(last(events, 'third').session_id).not.toBe(firstSession);
    });

    it('3. activity ticks still keep the session alive', async () => {
      const clock = controlClock();
      const sdk = await makeSdk({ cleanEventProperties: true });
      const events = captureEventData(sdk);

      sdk.track('first');
      const firstSession = last(events, 'first').session_id;
      // 55 minutes with no tracked event, but activity every 20 minutes.
      clock.advance(20 * MIN);
      activityTick();
      clock.advance(20 * MIN);
      activityTick();
      clock.advance(15 * MIN);
      sdk.track('second');
      expect(last(events, 'second').session_id).toBe(firstSession);
    });

    it('4. landingPage / landingPath are gone, url / path stay, landing_page is not sent', async () => {
      seedTouch(30);
      const sdk = await makeSdk({ cleanEventProperties: true });
      const events = captureEventData(sdk);

      sdk.page();
      sdk.track('purchase', { value: 49 });

      for (const name of ['pageview', 'purchase']) {
        const data = last(events, name);
        for (const k of [...LANDING, 'landing_page']) expect(data).not.toHaveProperty(k);
        expect(data.path).toBe('/landing');
        expect(typeof data.url).toBe('string');
      }
    });

    it('5. touch bookkeeping (timestamp / captured_at / expires_at) stays off events', async () => {
      seedTouch(30);
      const sdk = await makeSdk({ cleanEventProperties: true });
      const events = captureEventData(sdk);
      sdk.track('purchase', { value: 49 });
      const data = last(events, 'purchase');
      for (const k of ['timestamp', 'captured_at', 'expires_at']) expect(data).not.toHaveProperty(k);
    });
  });
});
