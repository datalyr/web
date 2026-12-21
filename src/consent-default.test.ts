/**
 * consent_tools: a `denied` DEFAULT in Google consent mode, and a banner's "no"
 * before the visitor has chosen, are questions not answered yet. Sending, new storage and pixels are held, but
 * nothing stored earlier is erased and the first page view goes out on a grant.
 * A `denied` UPDATE, or a supported banner's "no", is a refusal: it still purges.
 */
export {}; // module scope

type SdkModule = typeof import('./index');

function loadSdk(): SdkModule {
  let sdk!: SdkModule;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sdk = require('./index') as SdkModule;
  });
  return sdk;
}

const WS = 'ws-consent-default';
const DENIED = { ad_storage: 'denied', analytics_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' };
const GRANTED = { ad_storage: 'granted', analytics_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted' };
const TOUCHES = ['dl_dl_first_touch', 'dl_dl_last_touch'];
const STORED = [...TOUCHES, 'dl_dl_journey', 'dl_dl_user_id'];

const config = {
  workspaceId: WS,
  enableFingerprinting: false,
  enablePerformanceTracking: false,
  trackPageViews: true,
  trackSPA: false,
  stripeCheckoutSessions: false,
  inAppHandoff: false,
  maxRetries: 0,
  flushInterval: 10 * 60 * 1000, // tests flush themselves
};

function gtag(..._args: unknown[]): void {
  // eslint-disable-next-line prefer-rest-params
  (window as any).dataLayer.push(arguments);
}
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

jest.setTimeout(30000);

describe('a Google consent mode default is not a withdrawal', () => {
  const originalFetch = global.fetch;
  let instance: any;
  let fbq: jest.Mock;
  let sent: any[];
  let remote: Record<string, unknown>;
  let ingest: () => Promise<any>;

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    fbq = jest.fn();
    (window as any).fbq = fbq;
    (window as any).dataLayer = [];
    sent = [];
    remote = { consent_tools: true };
    ingest = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
    global.fetch = jest.fn(async (url: string, init?: any) => {
      if (String(url).includes('/container-scripts')) {
        return {
          ok: true, status: 200,
          json: async () => ({ scripts: [], pixels: { meta: { enabled: true, pixel_id: '1045217738333459' } }, config: remote }),
        };
      }
      const response = await ingest();
      if (response.ok && init?.body) sent.push(...(JSON.parse(init.body).batch ?? JSON.parse(init.body).events ?? []));
      return response;
    }) as unknown as typeof fetch;
    window.history.replaceState(null, '', '/landing?utm_source=newsletter&utm_campaign=spring&fbclid=click1');
  });

  afterEach(() => {
    instance?.destroy();
    instance = undefined;
    global.fetch = originalFetch;
    for (const key of ['fbq', '_fbq', 'datalyr', 'dataLayer', 'OptanonActiveGroups', 'OneTrust', 'Cookiebot', 'UC_UI', 'getCkyConsent', 'Shopify']) delete (window as any)[key];
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    document.cookie.split(';').forEach((c) => { document.cookie = `${c.split('=')[0].trim()}=; max-age=0; path=/`; });
    localStorage.clear();
    sessionStorage.clear();
    window.history.replaceState(null, '', '/');
    jest.restoreAllMocks();
  });

  async function start(extra: Record<string, unknown> = {}, before?: (i: any) => void): Promise<void> {
    instance = loadSdk().createDatalyrInstance();
    before?.(instance);
    instance.init({ ...config, ...extra });
    await instance.ready();
    await settle();
  }
  /** What a page load after a recent one has in storage: the remembered switch and earlier touches. */
  function returning(): void {
    const touch = { source: 'google', medium: 'cpc', campaign: 'first', timestamp: Date.now(), captured_at: Date.now(), expires_at: Date.now() + 1e9 };
    localStorage.setItem('dl_dl_fast_pageview', JSON.stringify({ v: 1, ws: WS, at: Date.now(), strict: false, fpv: false, els: false, ct: true }));
    for (const key of TOUCHES) localStorage.setItem(key, JSON.stringify(touch));
    localStorage.setItem('dl_dl_journey', JSON.stringify([touch]));
    localStorage.setItem('dl_dl_user_id', 'acct_1');
  }
  const deliver = async (): Promise<void> => { await instance.flush(); await settle(); };
  const sentNames = () => sent.map((e) => e.event_name);
  const views = () => sent.filter((e) => e.event_name === 'pageview');
  const pixelViews = () => fbq.mock.calls.filter((c) => c[0] === 'trackSingle' && c[2] === 'PageView');
  const kept = (keys: string[]) => keys.filter((key) => localStorage.getItem(key) !== null);

  test('default before the script, then a grant: touches kept, one page view, one pixel page view', async () => {
    gtag('consent', 'default', { ...DENIED, wait_for_update: 500 });
    await start();
    await deliver();
    expect(kept(TOUCHES)).toEqual(TOUCHES);
    expect(views()).toHaveLength(0);
    expect(fbq).not.toHaveBeenCalledWith('init', expect.anything(), expect.anything());
    gtag('consent', 'update', GRANTED);
    await settle();
    await deliver();
    expect(kept(TOUCHES)).toEqual(TOUCHES);
    expect(views()).toHaveLength(1);
    expect(views()[0].event_data).toMatchObject({ utm_source: 'newsletter', fbclid: 'click1',
      consent_detected: { analytics: true, marketing: true, source: 'google_consent_mode' } });
    expect(pixelViews()).toHaveLength(1);
  });

  test('default after the script, then a grant: the queued first page view is held, then sent once', async () => {
    await start();
    gtag('consent', 'default', DENIED);
    await settle();
    await deliver();
    expect(views()).toHaveLength(0);
    expect(kept(TOUCHES)).toEqual(TOUCHES);
    gtag('consent', 'update', GRANTED);
    await settle();
    await deliver();
    expect(views()).toHaveLength(1);
    expect(views()[0].event_data.consent_detected).toEqual({ analytics: true, marketing: true, source: 'google_consent_mode' });
    expect(pixelViews()).toHaveLength(1);
  });

  test('returning visitor (switch remembered): a default, then a grant, erases nothing', async () => {
    returning();
    gtag('consent', 'default', DENIED);
    await start();
    instance.track('signup');
    await deliver();
    expect(sent).toHaveLength(0);
    expect(kept(STORED)).toEqual(STORED);
    gtag('consent', 'update', GRANTED);
    await settle();
    await deliver();
    expect(views()).toHaveLength(1);
    expect(kept(STORED)).toEqual(STORED);
    expect(JSON.parse(localStorage.getItem('dl_dl_first_touch')!).campaign).toBe('first');
  });

  test('a banner that never answers: nothing sent, parked or erased', async () => {
    returning();
    await start();
    gtag('consent', 'default', DENIED);
    await settle();
    instance.track('signup');
    await deliver();
    await instance.queue.forceFlush(true); // the page is left
    expect(sent).toHaveLength(0);
    expect(localStorage.getItem('dl_dl_offline_queue')).toBeNull();
    expect(kept(STORED)).toEqual(STORED);
  });

  test('a send that fails while the default holds keeps the event in memory only, then sends it on a grant', async () => {
    let fail!: (error: Error) => void;
    ingest = () => new Promise((_, reject) => { fail = reject; });
    await start();
    void instance.flush();
    await settle();
    gtag('consent', 'default', DENIED);
    fail(new Error('network'));
    await settle();
    expect(localStorage.getItem('dl_dl_offline_queue')).toBeNull();
    ingest = async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
    gtag('consent', 'update', GRANTED);
    await deliver();
    expect(views()).toHaveLength(1);
  });

  test('an earlier offline backlog survives the default, and a critical event delivered meanwhile is not stored again', async () => {
    let answer!: (response: any) => void;
    ingest = () => new Promise((resolve) => { answer = resolve; });
    await start();
    instance.track('signup'); // stored before the send, removed once delivered
    await settle();
    expect(localStorage.getItem('dl_dl_offline_queue')).toContain('signup');
    const other = { event_id: 'other-tab', event_name: 'lead', event_data: {} };
    localStorage.setItem('dl_dl_offline_queue', JSON.stringify([other, ...JSON.parse(localStorage.getItem('dl_dl_offline_queue')!)]));
    gtag('consent', 'default', DENIED);
    answer({ ok: true, status: 200, json: async () => ({}), text: async () => '' });
    await settle();
    expect(JSON.parse(localStorage.getItem('dl_dl_offline_queue')!)).toEqual([other]);
  });

  test('marketing default denied only: the stored X click record is kept until a refusal', async () => {
    const seen = JSON.stringify({ v: 'tw1', expires_at: Date.now() + 1e9 });
    localStorage.setItem('dl_dl_seen_twclid', seen);
    gtag('consent', 'default', { ad_storage: 'denied', analytics_storage: 'granted' });
    returning();
    await start();
    await deliver();
    expect(views()).toHaveLength(1);
    expect(views()[0].event_data.fbclid).toBeUndefined();
    expect(views()[0].event_data.consent_detected).toMatchObject({ analytics: true, marketing: false });
    expect(localStorage.getItem('dl_dl_seen_twclid')).toBe(seen);
    expect(pixelViews()).toHaveLength(0);
    gtag('consent', 'update', { ad_storage: 'denied' });
    expect(localStorage.getItem('dl_dl_seen_twclid')).toBeNull();
  });

  test('auto-identify paused by the default starts again on the grant', async () => {
    remote = { consent_tools: true, autoIdentify: true };
    await start();
    expect(instance.autoIdentify).toBeDefined();
    gtag('consent', 'default', DENIED);
    expect(instance.autoIdentify).toBeUndefined();
    gtag('consent', 'update', GRANTED);
    await settle();
    expect(instance.autoIdentify).toBeDefined();
  });

  test('a site setConsent() about marketing only does not turn the hold into a withdrawal', async () => {
    returning();
    await start();
    gtag('consent', 'default', DENIED);
    instance.setConsent({ marketing: true });
    expect(kept(STORED)).toEqual(STORED);
    gtag('consent', 'update', GRANTED);
    await settle();
    await deliver();
    expect(views()).toHaveLength(1);
  });

  describe('a real refusal is never weakened', () => {
    test.each([
      ['granted, then updated to denied', [['update', GRANTED], ['update', DENIED]]],
      ['default denied, then updated to denied (no earlier grant)', [['default', DENIED], ['update', DENIED]]],
      ['updated to denied, then a late default', [['update', DENIED], ['default', GRANTED]]],
    ])('%s: purged, nothing sent', async (_name, entries) => {
      returning();
      await start();
      for (const [command, state] of entries) gtag('consent', command, state);
      await settle();
      await deliver();
      expect(views()).toHaveLength(0);
      expect(kept(STORED)).toEqual([]);
      gtag('consent', 'update', GRANTED); // a later yes does not bring back what was refused
      await settle();
      await deliver();
      expect(views()).toHaveLength(0);
    });

    test('a granted default never lifts an earlier refusal', async () => {
      await start();
      gtag('consent', 'update', DENIED);
      gtag('consent', 'default', GRANTED);
      instance.track('signup');
      await deliver();
      expect(sent).toHaveLength(0);
    });

    test('the switch arrives after a Google grant was taken back: purged', async () => {
      returning();
      gtag('consent', 'default', DENIED);
      gtag('consent', 'update', GRANTED);
      gtag('consent', 'update', DENIED);
      await start();
      expect(kept(STORED)).toEqual([]);
    });

    test('a denied update already there at startup: nothing sent or erased; a refusal later on the page purges', async () => {
      returning();
      gtag('consent', 'default', DENIED);
      gtag('consent', 'update', DENIED); // a custom banner can send this on every load, before any choice
      await start();
      instance.track('purchase', { value: 5 });
      await deliver();
      expect(sent).toHaveLength(0);
      expect(pixelViews()).toHaveLength(0);
      expect(kept(STORED)).toEqual(STORED);
      gtag('consent', 'update', DENIED);
      expect(kept(STORED)).toEqual([]);
      gtag('consent', 'update', GRANTED);
      await settle();
      await deliver();
      expect(sent.filter((e) => e.event_name === 'purchase')).toHaveLength(0);
    });

    test('Usercentrics services off where no banner is required: held; an explicit no purges', async () => {
      returning();
      const services = (type: string) => {
        const consent = { status: false, history: [{ type, status: false }] };
        (window as any).UC_UI = {
          isInitialized: () => true, isConsentRequired: () => false,
          getServicesBaseInfo: () => [{ categorySlug: 'statistics', consent }, { categorySlug: 'marketing', consent }],
        };
      };
      services('implicit');
      await start();
      await deliver();
      expect(sent).toHaveLength(0);
      expect(kept(STORED)).toEqual(STORED);
      services('explicit');
      on(window, 'ucEvent');
      expect(kept(STORED)).toEqual([]);
    });

    test('a supported banner says no while the default is denied: purged', async () => {
      returning();
      gtag('consent', 'default', DENIED);
      await start();
      expect(kept(STORED)).toEqual(STORED);
      (window as any).OneTrust = { IsAlertBoxClosed: () => true };
      (window as any).OptanonActiveGroups = ',C0001,';
      gtag('consent', 'default', DENIED);
      await settle();
      expect(kept(STORED)).toEqual([]);
    });

    test('the site says no through setConsent() while the default holds: purged', async () => {
      returning();
      await start();
      gtag('consent', 'default', DENIED);
      instance.setConsent({ analytics: false });
      expect(kept(STORED)).toEqual([]);
      instance.setConsent({ analytics: true });
      await deliver();
      expect(views()).toHaveLength(0);
    });

    test('analytics granted, ads refused: the held page view leaves without ad ids and says so', async () => {
      await start();
      const before = pixelViews().length; // sent while tracking was still allowed
      gtag('consent', 'default', DENIED);
      gtag('consent', 'update', { ...DENIED, analytics_storage: 'granted' });
      await settle();
      await deliver();
      expect(views()).toHaveLength(1);
      const data = views()[0].event_data;
      expect(data.consent_detected).toEqual({ analytics: true, marketing: false, source: 'google_consent_mode' });
      for (const key of ['fbclid', 'clickId', 'clickIdType', '_fbp', '_fbc']) expect(data[key]).toBeUndefined();
      expect(data.utm_source).toBe('newsletter');
      expect(pixelViews()).toHaveLength(before);
    });

    test('Global Privacy Control with a denied default: the queue is cleared as before', async () => {
      await start();
      Object.defineProperty(navigator, 'globalPrivacyControl', { value: true, configurable: true });
      try {
        gtag('consent', 'default', DENIED);
        expect(instance.queue.getQueueSize()).toBe(0);
      } finally {
        delete (navigator as any).globalPrivacyControl;
      }
    });
  });

  test("Shopify's own answer decides over the default", async () => {
    let allowed = true;
    (window as any).Shopify = { customerPrivacy: { analyticsProcessingAllowed: () => allowed, marketingAllowed: () => allowed } };
    gtag('consent', 'default', DENIED);
    await start();
    await deliver();
    expect(views()).toHaveLength(1);
    allowed = false;
    document.dispatchEvent(new Event('visitorConsentCollected'));
    instance.track('signup');
    await deliver();
    expect(sent.filter((e) => e.event_name === 'signup')).toHaveLength(0);
  });

  test('Shopify with no answer: its consent event does not drop a page view held by the default', async () => {
    (window as any).Shopify = { customerPrivacy: { currentVisitorConsent: () => ({ analytics: '', marketing: '' }) } };
    await start({ waitForShopifyConsent: false });
    gtag('consent', 'default', DENIED);
    document.dispatchEvent(new Event('visitorConsentCollected'));
    gtag('consent', 'update', GRANTED);
    await settle();
    await deliver();
    expect(views()).toHaveLength(1);
  });

  test('a default for some regions only is still ignored', async () => {
    gtag('consent', 'default', { ...DENIED, region: ['DE', 'FR'] });
    await start();
    await deliver();
    expect(views()).toHaveLength(1);
    expect(kept(TOUCHES)).toEqual(TOUCHES);
  });

  test('a denied default repeated after a grant still holds, but erases nothing', async () => {
    gtag('consent', 'update', GRANTED);
    await start();
    gtag('consent', 'default', DENIED);
    await deliver();
    expect(views()).toHaveLength(0);
    expect(kept(TOUCHES)).toEqual(TOUCHES);
    instance.optIn(); // not an answer to the banner
    gtag('consent', 'update', GRANTED);
    await deliver();
    expect(views()).toHaveLength(1);
  });

  /**
   * Each banner with a fake of its documented page API. `choose` is the visitor's
   * choice on the page: state first, then the tool's own event.
   */
  type Banner = { set: (yes: boolean, answered: boolean) => void; event: (yes: boolean) => void };
  const on = (target: EventTarget, name: string, detail?: unknown) => target.dispatchEvent(new CustomEvent(name, { detail }));
  const banners: Record<string, Banner> = {
    onetrust: {
      set: (yes, answered) => {
        (window as any).OneTrust = { IsAlertBoxClosed: () => answered };
        (window as any).OptanonActiveGroups = yes ? ',C0001,C0002,C0004,' : ',C0001,';
      },
      event: () => on(window, 'OneTrustGroupsUpdated'),
    },
    cookiebot: {
      set: (yes, answered) => { (window as any).Cookiebot = { hasResponse: answered, consent: { statistics: yes, marketing: yes } }; },
      event: (yes) => on(window, yes ? 'CookiebotOnAccept' : 'CookiebotOnDecline'),
    },
    usercentrics: {
      set: (yes, answered) => {
        const consent = { status: yes, history: [{ type: answered ? 'explicit' : 'implicit', status: yes }] };
        (window as any).UC_UI = {
          isInitialized: () => true, isConsentRequired: () => !answered,
          getServicesBaseInfo: () => [{ categorySlug: 'statistics', consent }, { categorySlug: 'marketing', consent }],
        };
      },
      event: (yes) => on(window, 'UC_UI_CMP_EVENT', { type: yes ? 'ACCEPT_ALL' : 'DENY_ALL' }),
    },
    cookieyes: {
      set: (yes, answered) => {
        (window as any).getCkyConsent = () => ({ isUserActionCompleted: answered, categories: { analytics: yes, advertisement: yes } });
      },
      event: (yes) => on(document, 'cookieyes_consent_update', yes
        ? { accepted: ['analytics', 'advertisement'], rejected: [] } : { accepted: [], rejected: ['analytics', 'advertisement'] }),
    },
  };

  describe.each(Object.entries(banners))('%s', (name, banner) => {
    test('unanswered: nothing sent, stored or erased, ad pixel off', async () => {
      returning();
      banner.set(false, false);
      await start();
      instance.track('signup');
      await deliver();
      await instance.queue.forceFlush(true); // the page is left
      expect(sent).toHaveLength(0);
      expect(localStorage.getItem('dl_dl_offline_queue')).toBeNull();
      expect(kept(STORED)).toEqual(STORED);
      expect(pixelViews()).toHaveLength(0);
    });

    test('accept: the waiting page view is sent once, earlier touches kept', async () => {
      returning();
      banner.set(false, false);
      await start();
      banner.set(true, true);
      banner.event(true);
      await settle();
      await deliver();
      expect(views()).toHaveLength(1);
      expect(views()[0].event_data.consent_detected).toEqual({ analytics: true, marketing: true, source: name });
      expect(pixelViews()).toHaveLength(1);
      expect(kept(STORED)).toEqual(STORED);
    });

    test('refuse: purged, only the refusal sent, the events before it stay gone after a later yes', async () => {
      returning();
      banner.set(false, false);
      await start();
      instance.track('signup');
      banner.set(false, true);
      banner.event(false);
      await settle();
      await deliver();
      expect(sentNames()).toEqual(['$consent_declined']); // the record of the refusal only
      expect(kept(STORED)).toEqual([]);
      banner.set(true, true);
      banner.event(true);
      await settle();
      await deliver();
      expect(sent.filter((e) => e.event_name === 'signup')).toHaveLength(0); // from before the refusal
    });

    test('returning visitor who refused: purged at once', async () => {
      returning();
      banner.set(false, true);
      await start();
      await deliver();
      expect(sentNames()).toEqual(['$consent_declined']); // the record of the refusal only
      expect(kept(STORED)).toEqual([]);
      expect(pixelViews()).toHaveLength(0);
    });

    test('returning visitor who accepted: sent as usual, nothing erased', async () => {
      returning();
      banner.set(true, true);
      await start();
      await deliver();
      expect(views()).toHaveLength(1);
      expect(pixelViews()).toHaveLength(1);
      expect(kept(STORED)).toEqual(STORED);
    });

    test('a yes taken back on the page is a refusal even if the answered signal is off', async () => {
      returning();
      banner.set(true, false);
      await start();
      banner.set(false, false);
      on(window, 'OneTrustGroupsUpdated');
      on(window, 'CookiebotOnLoad');
      on(window, 'ucEvent');
      on(document, 'cookieyes_banner_load');
      await settle();
      expect(kept(STORED)).toEqual([]);
    });
  });

  test("a banner's own signal decides over a Google update it sends before the visitor answers", async () => {
    returning();
    banners.onetrust.set(false, false);
    gtag('consent', 'update', DENIED);
    await start();
    expect(kept(STORED)).toEqual(STORED);
    banners.onetrust.set(false, true);
    banners.onetrust.event(false);
    expect(kept(STORED)).toEqual([]);
  });

  test('Global Privacy Control: an unanswered banner does not keep the stored X click record', async () => {
    Object.defineProperty(navigator, 'globalPrivacyControl', { value: true, configurable: true });
    try {
      localStorage.setItem('dl_dl_seen_twclid', JSON.stringify({ v: 'tw1', expires_at: Date.now() + 1e9 }));
      banners.cookiebot.set(false, false);
      await start({ respectGlobalPrivacyControl: false });
      expect(localStorage.getItem('dl_dl_seen_twclid')).toBeNull();
    } finally {
      delete (navigator as any).globalPrivacyControl;
    }
  });

  describe('calls made while the banner is unanswered', () => {
    const names = () => sent.map((e) => e.event_name);
    const named = (name: string) => sent.filter((e) => e.event_name === name);
    const storage = () => JSON.stringify(Object.keys(localStorage).sort().map((key) => [key, localStorage.getItem(key)]));
    const ID = 'anon_11111111-1111-4111-8111-111111111111';

    test('thank-you page: identify and purchase before the grant are sent once, with the user id', async () => {
      returning();
      localStorage.removeItem('dl_dl_user_id');
      gtag('consent', 'default', { ...DENIED, wait_for_update: 500 });
      instance = loadSdk().createDatalyrInstance();
      instance.init(config);
      const cookies = document.cookie;
      const before = storage();
      instance.identify('acct_7', { email: 'buyer@example.com' });
      const order = { value: 49, currency: 'USD', order_id: 'o1' };
      instance.track('purchase', order);
      order.value = 1; // the page reuses its object
      expect(storage()).toBe(before);
      expect(document.cookie).toBe(cookies);
      const until = Date.now();
      await instance.ready();
      await settle();
      expect(sent).toHaveLength(0);
      expect(localStorage.getItem('dl_dl_user_id')).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 60));
      gtag('consent', 'update', GRANTED);
      await settle();
      await deliver();
      gtag('consent', 'update', GRANTED);
      await settle();
      await deliver();
      expect([...names()].sort()).toEqual(['$identify', 'pageview', 'purchase']);
      expect(names().indexOf('$identify')).toBeLessThan(names().indexOf('purchase'));
      const purchase = named('purchase')[0];
      expect(purchase).toMatchObject({ user_id: 'acct_7', event_data: {
        value: 49, order_id: 'o1', fbclid: 'click1',
        consent_detected: { analytics: true, marketing: true, source: 'google_consent_mode' } } });
      expect(Date.parse(purchase.timestamp)).toBeLessThanOrEqual(until);
      expect(Date.parse(named('$identify')[0].event_data.identified_at)).toBeLessThanOrEqual(until);
      expect(localStorage.getItem('dl_dl_user_id')).toBe('acct_7');
      const pixel = fbq.mock.calls.filter((c) => c[2] === 'Purchase');
      expect(pixel.length).toBeLessThanOrEqual(1);
    });

    test('an accepted OneTrust that loads late: every public call is sent once, in order', async () => {
      returning();
      gtag('consent', 'default', DENIED);
      await start({ trackPageViews: false });
      instance.track('viewed');
      instance.page({ title: 'Thanks' });
      instance.screen('Done');
      instance.group('g1', { plan: 'pro' });
      instance.alias('acct_1');
      instance.track('purchase', { value: 5 });
      expect(sent).toHaveLength(0);
      banners.onetrust.set(true, true); // seen by the poll (1 s), not by an event
      for (let i = 0; i < 100 && instance.heldCalls.length > 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
      await deliver();
      expect(names().filter((n) => n !== 'purchase')).toEqual(['viewed', 'pageview', 'pageview', '$group', '$alias']);
      expect(named('purchase')).toHaveLength(1);
      expect(views()[0].event_data.title).toBe('Thanks');
      expect(views()[1].event_data.screen).toBe('Done');
    });

    test('page, campaign and super properties are those of the call, after a route change', async () => {
      gtag('consent', 'default', DENIED);
      returning();
      for (const key of TOUCHES) localStorage.removeItem(key);
      await start({ trackSPA: true });
      instance.setSuperProperties({ plan: 'a' });
      document.title = 'Landing';
      instance.track('first');
      window.history.pushState(null, '', '/pricing');
      await settle();
      document.title = 'Pricing';
      instance.setSuperProperties({ plan: 'b' });
      instance.track('second');
      gtag('consent', 'update', GRANTED);
      await settle();
      await deliver();
      expect(names()).toEqual(['pageview', 'first', 'pageview', 'second']);
      expect(views().map((e) => e.event_data.path)).toEqual(['/landing', '/pricing']);
      expect(views()[0].event_data).toMatchObject({ utm_campaign: 'spring', fbclid: 'click1', landingPath: '/landing' });
      expect(named('first')[0].event_data).toMatchObject({ plan: 'a', title: 'Landing', path: '/landing' });
      expect(named('second')[0].event_data).toMatchObject({ plan: 'b', title: 'Pricing', path: '/pricing' });
      expect(JSON.parse(localStorage.getItem('dl_dl_first_touch')!).campaign).toBe('spring');
    });

    test('a refusal drops them, also after a later yes', async () => {
      returning();
      gtag('consent', 'default', DENIED);
      await start();
      instance.identify('acct_9');
      instance.track('purchase', { value: 5 });
      gtag('consent', 'update', DENIED);
      gtag('consent', 'update', GRANTED);
      await settle();
      await deliver();
      expect(names()).toEqual(['$consent_declined', 'pageview']); // the refusal, then the page view of the later yes
      expect(views()[0].user_id ?? null).toBeNull();
    });

    test.each([
      ['optOut()', (i: any) => i.optOut()],
      ['setConsent()', (i: any) => i.setConsent({ analytics: false })],
    ])('%s drops them', async (_name, refuse) => {
      gtag('consent', 'default', DENIED);
      returning();
      await start();
      instance.track('purchase', { value: 5 });
      refuse(instance);
      instance.optIn();
      instance.setConsent({ analytics: true });
      await settle();
      await deliver();
      expect(named('purchase')).toHaveLength(0);
    });

    test("the site's own setConsent() yes sends them", async () => {
      gtag('consent', 'default', DENIED);
      returning();
      await start();
      instance.track('purchase', { value: 5 });
      instance.setConsent({ analytics: true, marketing: true });
      await settle();
      await deliver();
      expect(named('purchase')).toHaveLength(1);
      expect(views()).toHaveLength(1);
    });

    test('ads refused: sent without ad ids, also in the URLs', async () => {
      window.history.replaceState(null, '', '/landing?utm_source=newsletter&fbclid=click1&ScCid=s1&size=2#top');
      gtag('consent', 'default', DENIED);
      returning();
      for (const key of TOUCHES) localStorage.removeItem(key);
      await start();
      instance.track('purchase', { value: 5 });
      gtag('consent', 'update', { ...DENIED, analytics_storage: 'granted' });
      await settle();
      instance.track('later');
      await deliver();
      for (const name of ['pageview', 'purchase', 'later']) {
        expect(named(name)).toHaveLength(1);
        expect(JSON.stringify(named(name)[0])).not.toMatch(/click1|s1&|_fbp|_fbc/);
        expect(named(name)[0].event_data.url).toMatch(/\/landing\?utm_source=newsletter&size=2#top$/);
      }
      expect(document.cookie).not.toMatch(/_fb[pc]/);
    });

    test('an event already queued when ads are refused loses the click id in its URL too', async () => {
      await start();
      gtag('consent', 'default', DENIED);
      gtag('consent', 'update', { ...DENIED, analytics_storage: 'granted' });
      await settle();
      await deliver();
      expect(views()).toHaveLength(1);
      expect(JSON.stringify(views()[0])).not.toContain('click1');
    });

    test('an app download click still opens the store, and is sent on the grant', async () => {
      gtag('consent', 'default', DENIED);
      returning();
      await start();
      await instance.trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: '#store' });
      expect(window.location.hash).toBe('#store');
      gtag('consent', 'update', GRANTED);
      await settle();
      await deliver();
      expect(named('$app_download_click')).toHaveLength(1);
    });

    test('at most 100 calls; identity and critical events outlast ordinary ones', async () => {
      gtag('consent', 'default', DENIED);
      returning();
      localStorage.removeItem('dl_dl_user_id');
      await start({ trackPageViews: false });
      instance.identify('acct_7');
      instance.track('purchase', { value: 5 });
      for (let i = 0; i < 150; i++) instance.track('scroll', { i });
      expect(instance.heldCalls).toHaveLength(100);
      gtag('consent', 'update', GRANTED);
      await settle();
      for (let i = 0; i < 20 && instance.getQueueStats().queued > 0; i++) await deliver();
      expect(named('purchase')[0].user_id).toBe('acct_7');
      expect(named('scroll').map((e) => e.event_data.i)).toEqual(Array.from({ length: 98 }, (_, k) => k + 52));
    });

    test('reset() while waiting: the earlier calls keep their visitor, the next visitor starts clean', async () => {
      gtag('consent', 'default', DENIED);
      returning();
      localStorage.removeItem('dl_dl_user_id');
      localStorage.setItem('dl_dl_anonymous_id', ID);
      await start({ trackPageViews: false });
      instance.identify('acct_7');
      instance.track('purchase', { value: 5 });
      instance.reset();
      const next = instance.getAnonymousId();
      instance.track('browse');
      gtag('consent', 'update', GRANTED);
      await settle();
      await deliver();
      expect(named('$identify')[0]).toMatchObject({ anonymous_id: ID, user_id: 'acct_7' });
      expect(named('purchase')[0]).toMatchObject({ anonymous_id: ID, visitor_id: ID, user_id: 'acct_7', distinct_id: 'acct_7' });
      expect(named('browse')[0].anonymous_id).toBe(next);
      expect(named('browse')[0].user_id ?? null).toBeNull();
      expect(named('purchase')[0].session_id).not.toBe(named('browse')[0].session_id);
      expect(instance.getUserId()).toBeNull();
      expect(localStorage.getItem('dl_dl_user_id')).toBeNull();
    });
  });

  describe('a config answer without the consent_tools key', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const remember = (at: number, rules?: Record<string, string>) =>
      localStorage.setItem('dl_dl_consent_tools', JSON.stringify({ v: 1, ws: WS, at, ...(rules ? { rules } : {}) }));
    const remembered = () => JSON.parse(localStorage.getItem('dl_dl_consent_tools') ?? 'null');

    test.each([['no switches', {}], ['null', { consent_tools: null }], ['only keys ingest reads elsewhere', { autoIdentify: false, app_click_signals: true, klaviyoSessionToken: true }]])(
      '%s: the remembered switch still holds', async (_name, config) => {
        returning();
        remote = config as Record<string, unknown>;
        banners.cookiebot.set(false, true); // refused on an earlier visit
        await start();
        instance.track('purchase', { value: 5 });
        await deliver();
        expect(sentNames()).toEqual(['$consent_declined']); // the record of the refusal only
        expect(pixelViews()).toHaveLength(0);
      });

    test('it does not extend the 7 days, and keeps the rules', async () => {
      const at = Date.now() - 6 * DAY;
      remember(at, { meta: 'strict' });
      remote = {};
      await start();
      expect(remembered()).toEqual({ v: 1, ws: WS, at, rules: { meta: 'strict' } });
      expect(pixelViews()).toHaveLength(0); // strict: nobody granted
      expect(instance.consentTools).toBe(true);
    });

    test('after 7 days without an answer the switch is off', async () => {
      remember(Date.now() - 8 * DAY);
      remote = {};
      banners.cookiebot.set(false, true);
      await start();
      await deliver();
      expect(views()).toHaveLength(1);
      expect(remembered()).toBeNull();
    });

    test('an explicit true starts the 7 days again', async () => {
      remember(Date.now() - 6 * DAY);
      await start();
      expect(Date.now() - remembered().at).toBeLessThan(DAY);
    });

    test('an explicit false turns it off now and for the next page', async () => {
      returning();
      remember(Date.now());
      remote = { consent_tools: false };
      banners.cookiebot.set(false, false);
      await start();
      await deliver();
      expect(views()).toHaveLength(1);
      expect(remembered()).toBeNull();
      expect(localStorage.getItem('dl_dl_fast_pageview')).toBeNull();
    });

    test.each(['fast_first_pageview', 'extra_link_signals', 'browser_bot_drop', 'meta_pixel_watch',
      'browser_send_log', 'first_party_modules', 'google_tag_gateway'])(
      'with %s in the answer the switch is off: nothing waits, is lost or is erased', async (other) => {
        returning();
        remember(Date.now());
        remote = { [other]: true };
        banners.cookiebot.set(false, true);
        instance = loadSdk().createDatalyrInstance();
        instance.init(config);
        instance.track('purchase', { value: 5 });
        expect(sent).toHaveLength(0);
        await instance.ready();
        await settle();
        await deliver();
        expect(sent.map((e) => e.event_name).sort()).toEqual(['pageview', 'purchase']);
        expect(pixelViews()).toHaveLength(1);
        expect(kept(STORED)).toEqual(STORED);
        expect(remembered()).toBeNull();
        banners.cookiebot.set(false, false);
        banners.cookiebot.event(false); // the banner is not followed any more
        instance.track('signup');
        await deliver();
        expect(sent.map((e) => e.event_name)).toContain('signup');
        expect(kept(STORED)).toEqual(STORED);
      });

    test('the page is left before the config: what waited only for the switch is sent', async () => {
      remember(Date.now());
      banners.onetrust.set(true, true);
      (window as any).OptanonActiveGroups = ',C0001,C0002,'; // analytics yes, ads no
      global.fetch = jest.fn(() => new Promise(() => undefined)) as unknown as typeof fetch;
      instance = loadSdk().createDatalyrInstance();
      instance.init(config);
      instance.track('viewed', { value: 5 });
      expect(instance.heldCalls).toHaveLength(1);
      instance.unloadHandler();
      expect(instance.heldCalls).toHaveLength(0);
      expect(localStorage.getItem('dl_dl_offline_queue')).toContain('viewed'); // where an unload leaves it without sendBeacon
    });

    test('the config never arrives: a refusal is followed and purges, as remembered', async () => {
      returning();
      remember(Date.now());
      banners.cookiebot.set(false, true);
      const answer = global.fetch;
      global.fetch = jest.fn(async (url: string, init?: any) => {
        if (String(url).includes('/container-scripts')) throw new Error('network');
        return answer(url, init);
      }) as unknown as typeof fetch;
      await start();
      instance.track('purchase', { value: 5 });
      await deliver();
      expect(sentNames()).toEqual(['$consent_declined']); // the record of the refusal only
      expect(kept(STORED)).toEqual([]);
    });

    test('a first visit with nothing remembered: off, as before', async () => {
      remote = {};
      banners.cookiebot.set(false, false);
      await start();
      await deliver();
      expect(views()).toHaveLength(1);
      expect(remembered()).toBeNull();
    });
  });
});
