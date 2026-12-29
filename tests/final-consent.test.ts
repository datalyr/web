/**
 * opt_out_record: a refusal (a consent banner, optOut(), setConsent(), Shopify, GPC) leaves
 * one minimal record on the server, only when DATALYR already has data from this browser,
 * and nothing else.
 */
export {}; // module scope

jest.setTimeout(30_000); // a page left behind by a timed-out test would send into the next one

type SdkModule = typeof import('../src/index');

function loadSdk(): SdkModule {
  let sdk!: SdkModule;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sdk = require('../src/index') as SdkModule;
  });
  return sdk;
}

const ENDPOINT = 'https://ingest.example.test';
const JOURNEY = 'dl_dl_journey';
const GRANTED = ',C0001,C0002,C0004,';
const REFUSED = ',C0001,';
const VISITOR = 'anon_11111111-1111-4111-8111-111111111111';
const STATE = 'dl_dl_opt_out_record_ws-final-consent';

const config = {
  workspaceId: 'ws-final-consent',
  endpoint: ENDPOINT,
  enableFingerprinting: false,
  enablePerformanceTracking: false,
  trackPageViews: true,
  trackSPA: false,
  stripePaymentLinks: false,
  stripeCheckoutSessions: false,
  inAppHandoff: false,
};

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('final consent record', () => {
  const originalFetch = global.fetch;
  let instance: any;
  let answer: () => Promise<any>;
  let requests: { init: RequestInit; body: any }[];
  let policy: Record<string, unknown>; // what /sdk-consent-policy adds
  let policyRequests: number;

  const ok = async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({}), text: async () => '' });
  const status = (code: number) => async () => ({ ...(await ok()), ok: false, status: code });
  const names = () => requests.flatMap((r) => r.body.events.map((e: any) => e.event_name));
  const finals = () => requests.filter((r) => r.body.events.some((e: any) => e.event_name === '$consent_declined'));
  const state = () => JSON.parse(localStorage.getItem(STATE) ?? '{}');
  const waiting = () => (state().event ? state() : null);
  /** A setConsent() refusal is sent after 3 seconds, if it still stands. */
  const setConsentWait = async () => { await new Promise((resolve) => setTimeout(resolve, 3100)); await settle(); };

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    requests = [];
    policy = {};
    policyRequests = 0;
    answer = ok;
    banner(true);
  });

  afterEach(() => {
    closePage();
    global.fetch = originalFetch;
    for (const key of ['OptanonActiveGroups', 'OneTrust', 'Shopify', 'datalyr']) delete (window as any)[key];
    delete (navigator as any).globalPrivacyControl;
    localStorage.clear();
    for (const cookie of document.cookie.split('; ')) document.cookie = `${cookie.split('=')[0]}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
    jest.restoreAllMocks();
  });

  /** A closed page sends nothing more; here its retries and delayed drain would run into the next one. */
  function closePage(): void {
    const queue = instance?.queue;
    queue?.clear();
    queue?.clearOffline();
    instance?.destroy();
    queue?.setEnabled(false);
    instance = undefined;
  }

  async function openPage(groups: string, remote: Record<string, unknown> = { consent_tools: true, opt_out_record: true }, extra: Record<string, unknown> = {}): Promise<void> {
    closePage();
    (window as any).OptanonActiveGroups = groups;
    global.fetch = jest.fn(async (url: string, init: RequestInit) => {
      if (String(url).includes('/container-scripts')) {
        return { ok: true, status: 200, json: async () => ({ scripts: [], pixels: {}, config: remote }) };
      }
      if (String(url).includes('/sdk-consent-policy')) {
        policyRequests += 1;
        return { ok: true, status: 200, json: async () => ({ waitForShopifyConsent: true, ...policy }) };
      }
      if (String(url) !== ENDPOINT) return ok();
      requests.push({ init, body: JSON.parse(String(init.body)) });
      return answer();
    }) as unknown as typeof fetch;
    instance = loadSdk().createDatalyrInstance();
    instance.init({ ...config, ...extra });
    await instance.ready();
    await settle();
  }

  async function choose(groups: string): Promise<void> {
    (window as any).OptanonActiveGroups = groups;
    window.dispatchEvent(new Event('OneTrustGroupsUpdated'));
    await settle();
  }

  function banner(answered: boolean): void {
    (window as any).OneTrust = { IsAlertBoxClosed: () => answered, GetDomainData: () => ({ ShowAlertNotice: true }) };
  }

  /** Tracked on an earlier page: its journey and its id are stored. */
  const visitedBefore = () => {
    localStorage.setItem(JOURNEY, JSON.stringify([{ timestamp: 1, sessionId: 'old' }]));
    localStorage.setItem('dl_dl_anonymous_id', JSON.stringify(VISITOR));
  };

  test('a refusal after events were sent: one request, only the consent answer and the anonymous id', async () => {
    await openPage(GRANTED);
    instance.identify('user-7', { email: 'someone@example.test' });
    instance.setSuperProperties({ plan: 'gold' });
    await instance.flush();
    const visitor = instance.getAnonymousId();
    requests = [];
    await choose(REFUSED);

    expect(requests).toHaveLength(1);
    const { init, body } = requests[0];
    expect(Object.keys(body)).toEqual(['events']);
    expect(body.events).toEqual([{
      workspace_id: 'ws-final-consent',
      event_id: expect.any(String),
      event_name: '$consent_declined',
      event_data: { consent_detected: { analytics: false, marketing: false, source: 'onetrust' } },
      source: 'web',
      timestamp: expect.any(String),
      anonymous_id: visitor,
      visitor_id: visitor,
    }]);
    expect(init).toMatchObject({ method: 'POST', keepalive: true, credentials: 'omit', referrerPolicy: 'origin' });
    expect(waiting()).toBeNull(); // confirmed: nothing kept
  });

  test('nothing else after the refusal, and not again on the banner repeating it or on the next page', async () => {
    await openPage(GRANTED);
    await instance.flush();
    requests = [];
    await choose(REFUSED);
    await choose(REFUSED);
    instance.track('signup');
    instance.page();
    await instance.flush();
    await openPage(REFUSED);
    expect(names()).toEqual(['$consent_declined']);
  });

  test('a first-time visitor who refuses before anything was sent: nothing is sent', async () => {
    await openPage(GRANTED); // the page view is queued, not sent yet
    expect(requests).toHaveLength(0);
    await choose(REFUSED);
    await instance.flush();
    expect(requests).toHaveLength(0);
    expect(waiting()).toBeNull();
  });

  test('the banner reloaded the page: the refusal found at start is recorded for a visitor seen before', async () => {
    visitedBefore();
    await openPage(REFUSED);
    expect(names()).toEqual(['$consent_declined']);
    expect(localStorage.getItem(JOURNEY)).toBeNull();
  });

  test('the same when the switch was only remembered as the page opened', async () => {
    localStorage.setItem('dl_dl_consent_tools', JSON.stringify({ v: 1, ws: 'ws-final-consent', at: Date.now() }));
    visitedBefore();
    await openPage(REFUSED);
    expect(names()).toEqual(['$consent_declined']);
  });

  test('an unanswered banner is not a refusal; the refusal that follows is', async () => {
    visitedBefore();
    banner(false);
    await openPage(REFUSED);
    expect(requests).toHaveLength(0);
    banner(true);
    await choose(REFUSED);
    expect(names()).toEqual(['$consent_declined']);
  });

  test('consent_tools off, or remembered but off now: nothing is sent', async () => {
    visitedBefore();
    await openPage(REFUSED, { consent_tools: false, opt_out_record: true });
    await choose(REFUSED);
    expect(finals()).toHaveLength(0);
    localStorage.setItem('dl_dl_consent_tools', JSON.stringify({ v: 1, ws: 'ws-final-consent', at: Date.now() }));
    await openPage(REFUSED, { consent_tools: false, opt_out_record: true });
    expect(finals()).toHaveLength(0);
  });

  test('analytics refused but marketing allowed: nothing is sent', async () => {
    visitedBefore();
    await openPage(',C0001,C0004,');
    expect(requests).toHaveLength(0);
  });

  test('an automated browser that browser_bot_drop drops: nothing is sent', async () => {
    visitedBefore();
    Object.defineProperty(navigator, 'webdriver', { value: true, configurable: true });
    try {
      await openPage(REFUSED, { consent_tools: true, opt_out_record: true, browser_bot_drop: true });
      expect(requests).toHaveLength(0);
    } finally {
      delete (navigator as any).webdriver;
    }
  });

  test('not delivered: tried again once per later page with the same event_id, 3 times in all', async () => {
    visitedBefore();
    answer = async () => { throw new TypeError('network'); };
    await openPage(REFUSED);
    expect(waiting().tries).toBe(1);
    await choose(REFUSED);
    expect(requests).toHaveLength(1);
    await openPage(REFUSED);
    await openPage(REFUSED);
    await openPage(REFUSED);
    expect(finals()).toHaveLength(3);
    expect(new Set(requests.map((r) => r.body.events[0].event_id)).size).toBe(1);
    expect(waiting()).toBeNull();
  });

  test('429 is tried again on a later page, 400 is final', async () => {
    visitedBefore();
    answer = status(429);
    await openPage(REFUSED);
    expect(waiting()).not.toBeNull();
    answer = status(400);
    await openPage(REFUSED);
    expect(finals()).toHaveLength(2);
    expect(waiting()).toBeNull();
  });

  test('an unconfirmed refusal is dropped when the visitor accepts or the switch goes off', async () => {
    const lost = async () => {
      visitedBefore();
      answer = async () => { throw new TypeError('network'); };
      await openPage(REFUSED);
      expect(waiting()).not.toBeNull();
      answer = ok;
    };
    await lost();
    await choose(GRANTED);
    expect(waiting()).toBeNull();
    await lost();
    await openPage(GRANTED);
    expect(waiting()).toBeNull();
    await lost();
    await openPage(REFUSED, { consent_tools: true, browser_send_log: true }); // opt_out_record off
    expect(waiting()).toBeNull();
  });

  test('accepted again and refused again: the second refusal is recorded too', async () => {
    visitedBefore();
    await openPage(REFUSED);
    await choose(GRANTED);
    instance.track('signup');
    await instance.flush();
    await choose(REFUSED);
    expect(finals()).toHaveLength(2);
    expect(names()[names().length - 1]).toBe('$consent_declined');
  });

  test('after reset() the new visitor id has sent nothing: nothing is sent', async () => {
    visitedBefore();
    await openPage(GRANTED);
    await instance.flush();
    instance.reset();
    requests = [];
    await choose(REFUSED);
    expect(requests).toHaveLength(0);
  });

  test('refused, then accepted while an old batch still waits: only new events, each once', async () => {
    await openPage(GRANTED, undefined, { maxRetries: 3, retryDelay: 1000, flushInterval: 60_000 });
    instance.track('old');
    answer = async () => { throw new TypeError('network'); };
    const flushed = instance.flush();
    await settle();
    answer = ok;
    await choose(REFUSED);
    requests = [];
    await choose(GRANTED);
    instance.track('new');
    await flushed;
    await instance.flush();
    expect(names().filter((name) => name === 'new')).toHaveLength(1);
    expect(names()).not.toContain('old');
  });

  test('page left while that old batch still waits: the new events leave with the beacon', async () => {
    await openPage(GRANTED, undefined, { maxRetries: 3, retryDelay: 1000, flushInterval: 60_000 });
    answer = async () => { throw new TypeError('network'); };
    const flushed = instance.flush();
    await settle();
    answer = ok;
    await choose(REFUSED);
    await choose(GRANTED);
    instance.track('new');
    instance.queue.forceFlush(true);
    expect(localStorage.getItem('dl_dl_offline_queue')).toContain('"new"');
    await flushed;
  });

  test('a critical event waiting to be retried is not sent after the refusal', async () => {
    await openPage(GRANTED, undefined, { maxRetries: 3, retryDelay: 1000, flushInterval: 60_000 });
    answer = async () => { throw new TypeError('network'); };
    instance.track('purchase', { value: 5 });
    await settle();
    requests = [];
    answer = ok;
    await choose(REFUSED);
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(names()).toEqual(['$consent_declined']);
    expect(localStorage.getItem('dl_dl_offline_queue')).toBeNull();
  });

  test('a batch waiting to be retried is not sent after the refusal', async () => {
    await openPage(GRANTED, undefined, { maxRetries: 3, retryDelay: 1000, flushInterval: 60_000 });
    answer = async () => { throw new TypeError('network'); };
    const flushed = instance.flush();
    await settle();
    expect(requests).toHaveLength(1);
    answer = ok;
    await choose(REFUSED);
    await flushed;
    expect(names().slice(1)).toEqual(['$consent_declined']);
    expect(localStorage.getItem('dl_dl_offline_queue')).toBeNull();
    expect(instance.getQueueStats?.().droppedEvents ?? 0).toBe(0);
  });

  const kinds = () => finals().map((r) => r.body.events[0].event_data.consent_detected);
  const BOTH = { analytics: false, marketing: false };
  const gpc = (on: boolean) => { (navigator as any).globalPrivacyControl = on; };
  const shopify = (analytics: string, marketing: string) => {
    (window as any).Shopify = {
      loadFeatures: (_: unknown, done: (error?: unknown) => void) => done(),
      customerPrivacy: {
        // As in a region that asks first: no answer is not allowed either.
        analyticsProcessingAllowed: () => analytics === 'yes',
        marketingAllowed: () => marketing === 'yes',
        currentVisitorConsent: () => ({ analytics, marketing, preferences: '', sale_of_data: '' }),
      },
    };
  };
  const noBanner = () => { for (const key of ['OptanonActiveGroups', 'OneTrust']) delete (window as any)[key]; };
  const ON = { opt_out_record: true };
  const OFF = { page_signals: true };
  async function open(remote: Record<string, unknown> = ON, extra: Record<string, unknown> = {}): Promise<void> {
    await openPage('', remote, extra);
    noBanner();
  }

  describe.each<[string, () => void, Record<string, unknown>]>([
    ['optOut()', () => instance.optOut(), { ...BOTH, source: 'opt_out' }],
    ['setConsent(), both', () => instance.setConsent({ analytics: false, marketing: false }), { ...BOTH, source: 'set_consent' }],
    ['setConsent(), sale', () => instance.setConsent({ analytics: false, sale: false }), { ...BOTH, source: 'set_consent' }],
    ['setConsent(), analytics only', () => instance.setConsent({ analytics: false }), { analytics: false, source: 'set_consent' }],
    ['Shopify', () => { shopify('no', 'no'); document.dispatchEvent(new Event('visitorConsentCollected')); }, { ...BOTH, source: 'shopify' }],
  ])('%s on the page', (_name, decline, expected) => {
    test('one record, then nothing more, also on the next pages', async () => {
      await open();
      await instance.flush();
      const visitor = instance.getAnonymousId();
      requests = [];
      decline();
      await settle();
      decline();
      instance.track('signup');
      await instance.flush();
      if (expected.source === 'set_consent') {
        expect(requests).toHaveLength(0);
        await setConsentWait();
      }
      expect(names()).toEqual(['$consent_declined']);
      expect(kinds()).toEqual([expected]);
      const [event] = requests[0].body.events;
      expect([event.visitor_id, event.anonymous_id]).toEqual([visitor, visitor]);
      expect(Object.keys(event.event_data)).toEqual(['consent_detected']);
      policy = ON;
      await open();
      await open();
      expect(names()).toEqual(['$consent_declined']);
    });

    test('switch off: nothing is sent, asked for or stored', async () => {
      await open(OFF);
      await instance.flush();
      requests = [];
      const asked = policyRequests;
      decline();
      await settle();
      expect(requests).toHaveLength(0);
      expect(policyRequests).toBe(asked);
      expect(Object.keys(localStorage).filter((key) => key.includes('opt_out_record'))).toEqual([]);
    });

    test('nothing was sent about this visitor yet: nothing is sent now', async () => {
      await open(ON, { trackPageViews: false });
      decline();
      await settle();
      expect(waiting()).toBeNull();
      expect(requests).toHaveLength(0);
    });
  });

  describe('Global Privacy Control', () => {
    test('a visitor tracked before: one record, by the switch in the privacy answer, once for all pages', async () => {
      visitedBefore();
      gpc(true);
      policy = ON;
      await open();
      await open();
      expect(names()).toEqual(['$consent_declined']);
      expect(kinds()).toEqual([{ ...BOTH, source: 'gpc' }]);
      expect(requests[0].body.events[0].visitor_id).toBe(VISITOR);
    });

    test('the key missing from the answer: nothing; the next page with it: one record', async () => {
      visitedBefore();
      gpc(true);
      await open();
      expect(requests).toHaveLength(0);
      policy = ON;
      await open();
      expect(kinds()).toEqual([{ ...BOTH, source: 'gpc' }]);
    });

    test('on from the first visit: never a record', async () => {
      gpc(true);
      policy = ON;
      await open();
      await open();
      expect(requests).toHaveLength(0);
    });

    test('the stored id is gone, so this page made a new one: nothing is sent', async () => {
      visitedBefore();
      localStorage.removeItem('dl_dl_anonymous_id');
      gpc(true);
      policy = ON;
      await open();
      expect(requests).toHaveLength(0);
    });

    test('the same with tracking allowed as the page opened: an opt-out before anything was sent', async () => {
      visitedBefore();
      localStorage.removeItem('dl_dl_anonymous_id');
      await open(ON, { trackPageViews: false });
      expect(instance.getAnonymousId()).not.toBe(VISITOR);
      instance.optOut();
      await settle();
      expect(requests).toHaveLength(0);
    });

    test('a site that does not honor it: tracking goes on, no record', async () => {
      visitedBefore();
      gpc(true);
      policy = { ...ON, respectGlobalPrivacyControl: false };
      await open();
      await instance.flush();
      expect(names()).toContain('pageview');
      expect(finals()).toHaveLength(0);
    });
  });

  describe('Shopify', () => {
    test('no choice made yet, or the API still loading: not a refusal', async () => {
      visitedBefore();
      policy = ON;
      shopify('', '');
      await open();
      (window as any).Shopify = { loadFeatures: () => undefined };
      await open();
      expect(requests).toHaveLength(0);
    });

    test('refused on the first visit before anything was sent: not taken for tracked before on the next page', async () => {
      policy = ON;
      shopify('yes', 'yes');
      await open(); // the page view is queued
      expect(localStorage.getItem(JOURNEY)).not.toBeNull();
      shopify('no', 'no');
      document.dispatchEvent(new Event('visitorConsentCollected'));
      await settle();
      await open();
      await open();
      expect(requests).toHaveLength(0);
    });

    test('refused earlier, tracked before that: recorded once, by the switch in the privacy answer', async () => {
      visitedBefore();
      policy = ON;
      shopify('no', 'no');
      await open();
      await open();
      expect(kinds()).toEqual([{ ...BOTH, source: 'shopify' }]);
    });

    test('analytics refused, ads allowed by the shopper: nothing is sent', async () => {
      visitedBefore();
      policy = ON;
      shopify('no', 'yes');
      await open();
      expect(requests).toHaveLength(0);
    });
  });

  test('a wider "no" later is recorded too, a narrower one is not', async () => {
    await open();
    await instance.flush();
    instance.setConsent({ analytics: false });
    await setConsentWait();
    instance.optOut();
    await settle();
    instance.setConsent({ analytics: false });
    await settle();
    expect(kinds()).toEqual([{ analytics: false, source: 'set_consent' }, { ...BOTH, source: 'opt_out' }]);
  });

  test('opted in and out again: recorded again', async () => {
    await open();
    await instance.flush();
    instance.optOut();
    await settle();
    instance.optIn();
    instance.optOut();
    await settle();
    expect(finals()).toHaveLength(2);
  });

  test('optOut() before the config has come: recorded when it says the switch is on', async () => {
    visitedBefore();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    global.fetch = jest.fn(async (url: string, init: RequestInit) => {
      if (String(url).includes('/container-scripts')) {
        await held;
        return { ok: true, status: 200, json: async () => ({ scripts: [], pixels: {}, config: ON }) };
      }
      if (String(url) === ENDPOINT) requests.push({ init, body: JSON.parse(String(init.body)) });
      return ok();
    }) as unknown as typeof fetch;
    instance = loadSdk().createDatalyrInstance();
    instance.init(config);
    await settle();
    instance.optOut();
    await settle();
    expect(finals()).toHaveLength(0);
    release();
    await settle();
    expect(kinds()).toEqual([{ ...BOTH, source: 'opt_out' }]);
  });

  test('refused before init() on a later page: asks for the switch, only where it was on before', async () => {
    visitedBefore();
    localStorage.setItem('dl_dl_consent', JSON.stringify({ analytics: false, marketing: false }));
    policy = ON;
    await open();
    expect([policyRequests, requests.length]).toEqual([0, 0]);
    localStorage.setItem(STATE, JSON.stringify({ on: Date.now() - 31 * 86_400_000, asks: 0 }));
    await open();
    expect([policyRequests, requests.length]).toEqual([0, 0]);
    localStorage.setItem(STATE, JSON.stringify({ on: Date.now(), asks: 0 }));
    await open();
    await setConsentWait();
    await open();
    expect(policyRequests).toBe(1);
    expect(kinds()).toEqual([{ ...BOTH, source: 'set_consent' }]);
  });

  test('an unconfirmed opt-out is tried again on a later page, unless the switch went off', async () => {
    await open();
    await instance.flush();
    answer = async () => { throw new TypeError('network'); };
    requests = [];
    instance.optOut();
    await settle();
    expect(waiting().tries).toBe(1);
    answer = ok;
    await open(); // the privacy answer has no key: not now
    expect(finals()).toHaveLength(1);
    policy = ON;
    await open();
    expect(finals()).toHaveLength(2);
    expect(new Set(requests.map((r) => r.body.events[0].event_id)).size).toBe(1);
    expect(waiting()).toBeNull();
  });

  test('a site that says setConsent(no) on every page until its banner has loaded: no record for a visitor who said yes', async () => {
    visitedBefore();
    for (let page = 0; page < 2; page++) {
      await open();
      instance.setConsent({ analytics: false });
      await settle();
      instance.setConsent({ analytics: true });
      await setConsentWait();
    }
    expect(finals()).toHaveLength(0);
    expect(waiting()).toBeNull();
  });

  test('setConsent(no), and the page is left within the 3 seconds: sent on the next page', async () => {
    await open();
    await instance.flush();
    instance.setConsent({ analytics: false, marketing: false });
    policy = ON;
    await open();
    expect(finals()).toHaveLength(0);
    await setConsentWait();
    expect(kinds()).toEqual([{ ...BOTH, source: 'set_consent' }]);
  });

  test('a wider "no" on a later page is recorded too', async () => {
    await open();
    await instance.flush();
    instance.setConsent({ analytics: false });
    await setConsentWait();
    policy = ON;
    await open();
    instance.optOut();
    await settle();
    expect(kinds()).toEqual([{ analytics: false, source: 'set_consent' }, { ...BOTH, source: 'opt_out' }]);
  });

  test('optOut() before the switch is known, then a reload: recorded on the next page, where the switch was on before', async () => {
    visitedBefore();
    localStorage.setItem(STATE, JSON.stringify({ on: Date.now(), asks: 0 }));
    global.fetch = jest.fn(() => new Promise(() => undefined)) as unknown as typeof fetch; // no answer in time
    instance = loadSdk().createDatalyrInstance();
    instance.init(config);
    instance.optOut();
    policy = ON;
    await open();
    expect(kinds()).toEqual([{ ...BOTH, source: 'opt_out' }]);
    expect(requests[0].body.events[0].visitor_id).toBe(VISITOR);
  });

  test('the switch went off: a later page asks at most 3 times, then never', async () => {
    visitedBefore();
    localStorage.setItem(STATE, JSON.stringify({ on: Date.now(), asks: 0 }));
    localStorage.setItem('dl_dl_consent', JSON.stringify({ analytics: false, marketing: false }));
    for (let page = 0; page < 5; page++) await open();
    expect(policyRequests).toBe(3);
    expect(requests).toHaveLength(0);
  });

  test('two workspaces in one browser keep their own record', async () => {
    await open();
    await instance.flush();
    answer = async () => { throw new TypeError('network'); };
    instance.optOut();
    await settle();
    expect(waiting().tries).toBe(1);
    await open(ON, { workspaceId: 'ws-other' });
    expect(waiting().tries).toBe(1);
  });

  test('a record older than 7 days is erased, not sent', async () => {
    await open();
    await instance.flush();
    answer = async () => { throw new TypeError('network'); };
    instance.optOut();
    await settle();
    const old = state();
    old.event.timestamp = new Date(Date.now() - 8 * 86_400_000).toISOString();
    localStorage.setItem(STATE, JSON.stringify(old));
    answer = ok;
    requests = [];
    policy = ON;
    await open();
    expect(requests).toHaveLength(0);
    expect(waiting()).toBeNull();
  });

  test('recording that fails never stops the opt-out', async () => {
    await open();
    await instance.flush();
    const send = global.fetch;
    global.fetch = (() => { throw new Error('blocked'); }) as unknown as typeof fetch;
    expect(() => instance.optOut()).not.toThrow();
    global.fetch = send;
    requests = [];
    instance.track('signup');
    await instance.flush();
    expect(requests).toHaveLength(0);
    expect(localStorage.getItem(JOURNEY)).toBeNull();
  });

  describe('the 3 seconds after setConsent(no)', () => {
    test('ads allowed after all, or a yes while Shopify has not answered: nothing is sent', async () => {
      await open();
      await instance.flush();
      requests = [];
      instance.setConsent({ analytics: false, marketing: false });
      instance.setConsent({ analytics: false, marketing: true });
      await setConsentWait();
      expect(finals()).toHaveLength(0);
      expect(waiting()).toBeNull();

      instance.setConsent({ analytics: false, marketing: false });
      shopify('', '');
      instance.setConsent({ analytics: true, marketing: true });
      await setConsentWait();
      expect(finals()).toHaveLength(0);
      expect(waiting()).toBeNull();
    });

    test('optIn() and then setConsent(yes): nothing is sent', async () => {
      await open();
      await instance.flush();
      requests = [];
      instance.setConsent({ analytics: false, marketing: false });
      instance.optIn();
      instance.setConsent({ analytics: true, marketing: true });
      await setConsentWait();
      expect(finals()).toHaveLength(0);
      expect(waiting()).toBeNull();
    });

    test('a fetch that throws, or returns nothing, does not reach the page', async () => {
      const errors: unknown[] = [];
      const onError = (event: ErrorEvent) => { errors.push(event.error); event.preventDefault(); };
      window.addEventListener('error', onError);
      try {
        for (const broken of [() => { throw new Error('blocked'); }, () => undefined]) {
          await open();
          instance.track('signup');
          await instance.flush();
          global.fetch = broken as unknown as typeof fetch;
          instance.setConsent({ analytics: false });
          await setConsentWait();
          expect(state().tries).toBe(1); // it did try
          instance.setConsent({ analytics: true });
        }
      } finally {
        window.removeEventListener('error', onError);
      }
      expect(errors).toEqual([]);
    });

    test('optOut() within them is sent at once', async () => {
      await open();
      await instance.flush();
      instance.setConsent({ analytics: false, marketing: false });
      instance.optOut();
      await settle();
      expect(finals()).toHaveLength(1);
      await setConsentWait();
      expect(finals()).toHaveLength(1);
    });

    test('several short pages in a row: still sent on the first one that stays open', async () => {
      await open();
      await instance.flush();
      instance.setConsent({ analytics: false, marketing: false });
      policy = ON;
      for (let page = 0; page < 5; page++) await open();
      expect(finals()).toHaveLength(0);
      await setConsentWait();
      expect(finals()).toHaveLength(1);
    });
  });

  test('Shopify loads after the script on every page: one refusal stays one record', async () => {
    policy = ON;
    shopify('yes', 'yes');
    await open();
    await instance.flush();
    shopify('no', 'no');
    document.dispatchEvent(new Event('visitorConsentCollected'));
    await settle();
    expect(finals()).toHaveLength(1);
    for (let page = 0; page < 3; page++) {
      delete (window as any).Shopify;
      global.fetch = jest.fn(() => new Promise(() => undefined)) as unknown as typeof fetch;
      closePage();
      instance = loadSdk().createDatalyrInstance();
      instance.init(config);
      shopify('no', 'no');
      document.dispatchEvent(new Event('visitorConsentCollected'));
      await settle();
      expect(state().done).toBe(2);
      await open();
    }
    expect(finals()).toHaveLength(1);
  });

  test('destroy() before the privacy answer: it does not switch another workspace on', async () => {
    visitedBefore();
    gpc(true);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    global.fetch = jest.fn(async (url: string, init: RequestInit) => {
      if (String(url).includes('ws=ws-final-consent')) {
        await held;
        return { ok: true, status: 200, json: async () => ON };
      }
      if (String(url) === ENDPOINT) requests.push({ init, body: JSON.parse(String(init.body)) });
      return ok();
    }) as unknown as typeof fetch;
    instance = loadSdk().createDatalyrInstance();
    instance.init(config);
    await settle();
    instance.destroy();
    instance.init({ ...config, workspaceId: 'ws-other' });
    release();
    await settle();
    instance.optOut();
    await settle();
    expect(requests).toHaveLength(0);
    expect(Object.keys(localStorage).filter((key) => key.includes('opt_out_record'))).toEqual([]);
  });

  test('a visitor Shopify has not asked yet: the switch leaves nothing in storage', async () => {
    policy = ON;
    shopify('', '');
    await open();
    expect(Object.keys(localStorage).filter((key) => key.includes('opt_out_record'))).toEqual([]);
  });

  test('a record too old to send is erased, also where the switch is not asked for any more', async () => {
    const old = { event_id: 'old', event_data: { consent_detected: BOTH }, timestamp: new Date(Date.now() - 40 * 86_400_000).toISOString() };
    localStorage.setItem(STATE, JSON.stringify({ on: Date.now() - 40 * 86_400_000, asks: 0, done: 2, tries: 1, event: old }));
    gpc(true);
    await open();
    expect(waiting()).toBeNull();
    expect(requests).toHaveLength(0);
  });

  describe.each<[string, () => void, () => void]>([
    ['optOut() and optIn()', () => instance.optOut(), () => instance.optIn()],
    ['setConsent()', () => instance.setConsent({ analytics: false, marketing: false }), () => instance.setConsent({ analytics: true, marketing: true })],
  ])('%s: a no on an earlier visit, then yes and no again on a page that never loaded the config', (_name, no, yes) => {
    test.each([['delivered', true], ['still waiting', false]])('the first one %s: the last no is recorded, with its own time', async (_first, delivered) => {
      policy = ON;
      await open();
      await instance.flush();
      if (!delivered) answer = async () => { throw new TypeError('network'); };
      no();
      await setConsentWait();
      expect(finals()).toHaveLength(1);
      answer = ok;
      policy = {}; // the next page opens with a "no": no config, and the privacy answer does not know
      await open();
      yes();
      instance.track('signup');
      await instance.flush();
      expect(names()).toContain('signup');
      policy = ON;
      no();
      await setConsentWait();
      await open();
      await setConsentWait();
      expect(finals()).toHaveLength(2);
      const [first, last] = finals().map((r) => r.body.events[0]);
      expect(last.event_id).not.toBe(first.event_id);
      expect(Date.parse(last.timestamp)).toBeGreaterThan(Date.parse(first.timestamp));
    });
  });
});
