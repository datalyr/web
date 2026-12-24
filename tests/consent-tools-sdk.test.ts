/**
 * consent_tools end to end in the SDK: a OneTrust banner that has not granted
 * analytics holds the landing page view and the Meta pixel; the grant sends the
 * page view once, loads the pixel and sends its PageView once. Switch off =
 * the banner is ignored, exactly as today. An explicit setConsent() wins.
 */
export {}; // module scope

type SdkModule = typeof import('../src/index');

function loadSdk(): SdkModule {
  let sdk!: SdkModule;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sdk = require('../src/index') as SdkModule;
  });
  return sdk;
}

const PIXEL = '1000000000000001';

function mockNetwork(remoteConfig?: Record<string, unknown>): void {
  global.fetch = jest.fn(async (url: string) => {
    if (String(url).includes('/container-scripts')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ scripts: [], pixels: { meta: { enabled: true, pixel_id: PIXEL } }, ...(remoteConfig ? { config: remoteConfig } : {}) }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
  }) as unknown as typeof fetch;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const config = {
  workspaceId: 'ws-consent-tools',
  enableFingerprinting: false,
  enablePerformanceTracking: false,
  trackPageViews: true,
  trackSPA: false,
  stripePaymentLinks: false,
  stripeCheckoutSessions: false,
  inAppHandoff: false,
};

const pageViews = (fbq: jest.Mock) => fbq.mock.calls.filter((c) => c[0] === 'trackSingle' && c[2] === 'PageView');
const inits = (fbq: jest.Mock) => fbq.mock.calls.filter((c) => c[0] === 'init');

describe('consent_tools in the SDK', () => {
  const originalFetch = global.fetch;
  let instance: any;
  let fbq: jest.Mock;

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    fbq = jest.fn();
    (window as any).fbq = fbq;
    (window as any).OptanonActiveGroups = ',C0001,';
  });

  afterEach(() => {
    instance?.destroy();
    instance = undefined;
    global.fetch = originalFetch;
    for (const key of ['fbq', '_fbq', 'datalyr', 'OptanonActiveGroups', 'OneTrust']) delete (window as any)[key];
    document.head.innerHTML = '';
    localStorage.clear();
    jest.restoreAllMocks();
  });

  async function start(remote?: Record<string, unknown>, before?: (i: any) => void): Promise<jest.SpyInstance> {
    mockNetwork(remote);
    instance = loadSdk().createDatalyrInstance();
    before?.(instance);
    instance.init(config);
    const enqueue = jest.spyOn(instance.queue, 'enqueue');
    await instance.ready();
    await settle();
    return enqueue;
  }
  const sentPageViews = (enqueue: jest.SpyInstance) =>
    enqueue.mock.calls.map((c: any[]) => c[0]).filter((p: any) => p.event_name === 'pageview');

  test('switch off: the banner is ignored (page view and pixel as today)', async () => {
    const enqueue = await start({ consent_tools: false });
    expect(sentPageViews(enqueue)).toHaveLength(1);
    expect(sentPageViews(enqueue)[0].event_data.consent_detected).toBeUndefined();
    expect(inits(fbq)).toHaveLength(1);
    expect(pageViews(fbq)).toHaveLength(1);
  });

  test('switch on: held until the banner grants, then sent once', async () => {
    const enqueue = await start({ consent_tools: true });
    expect(sentPageViews(enqueue)).toHaveLength(0);
    expect(inits(fbq)).toHaveLength(0);
    expect(pageViews(fbq)).toHaveLength(0);

    (window as any).OptanonActiveGroups = ',C0001,C0002,C0004,';
    window.dispatchEvent(new Event('OneTrustGroupsUpdated'));
    await settle();

    const sent = sentPageViews(enqueue);
    expect(sent).toHaveLength(1);
    // `consent` stays as today (server senders read it); the banner's answer has its own field.
    expect(sent[0].event_data.consent).toBeUndefined();
    expect(sent[0].event_data.consent_detected).toEqual({ analytics: true, marketing: true, source: 'onetrust' });
    expect(inits(fbq)).toHaveLength(1);
    const pv = pageViews(fbq);
    expect(pv).toHaveLength(1);
    expect(pv[0][4]).toEqual({ eventID: sent[0].event_id });
    const firstInit = fbq.mock.calls.findIndex((c) => c[0] === 'init');
    const firstPageView = fbq.mock.calls.findIndex((c) => c[0] === 'trackSingle');
    expect(firstInit).toBeLessThan(firstPageView);
  });

  test('analytics granted, marketing not: page view sent, Meta held (default rule marketing)', async () => {
    (window as any).OptanonActiveGroups = ',C0001,C0002,';
    const enqueue = await start({ consent_tools: true });
    expect(sentPageViews(enqueue)).toHaveLength(1);
    expect(pageViews(fbq)).toHaveLength(0);
    (window as any).OptanonActiveGroups = ',C0001,C0002,C0004,';
    window.dispatchEvent(new Event('OneTrustGroupsUpdated'));
    await settle();
    expect(pageViews(fbq)).toHaveLength(1);
    expect(sentPageViews(enqueue)).toHaveLength(1);
  });

  test("consent_rules 'off' for meta: Meta not held by the banner's marketing answer", async () => {
    (window as any).OptanonActiveGroups = ',C0001,C0002,';
    await start({ consent_tools: true, consent_rules: { meta: 'off' } });
    expect(pageViews(fbq)).toHaveLength(1);
  });

  test('banner withdraws analytics: the same purge as setConsent() (identity, email, journey, touches)', async () => {
    (window as any).OptanonActiveGroups = ',C0001,C0002,C0004,';
    await start({ consent_tools: true });
    const keys = ['dl_dl_user_id', 'dl_dl_user_traits', 'dl_dl_auto_identified_email', 'dl_dl_journey', 'dl_dl_first_touch', 'dl_dl_last_touch'];
    for (const key of keys) localStorage.setItem(key, JSON.stringify('x'));
    const invalidate = jest.spyOn(instance.identity, 'invalidateIdentity');
    (window as any).OptanonActiveGroups = ',C0001,';
    window.dispatchEvent(new Event('OneTrustGroupsUpdated'));
    await settle();
    expect(invalidate).toHaveBeenCalled();
    for (const key of keys) expect(localStorage.getItem(key)).toBeNull();
  });

  test('a banner on the page that has not answered yet holds Meta; its answer releases it', async () => {
    delete (window as any).OptanonActiveGroups;
    const stub = document.createElement('script');
    stub.src = 'https://cdn.cookielaw.org/scripttemplates/otSDKStub.js';
    document.head.appendChild(stub);
    const enqueue = await start({ consent_tools: true });
    expect(sentPageViews(enqueue)).toHaveLength(1); // analytics: no answer = allowed, as before
    expect(inits(fbq)).toHaveLength(0);
    expect(pageViews(fbq)).toHaveLength(0);
    (window as any).OptanonActiveGroups = ',C0001,C0002,C0004,';
    window.dispatchEvent(new Event('OneTrustGroupsUpdated'));
    await settle();
    expect(inits(fbq)).toHaveLength(1);
    expect(pageViews(fbq)).toHaveLength(1);
  });

  test('banner unanswered past the 30-minute cap: held events dropped, Meta stays unloaded; its later answer loads it', async () => {
    delete (window as any).OptanonActiveGroups;
    const stub = document.createElement('script');
    stub.src = 'https://cdn.cookielaw.org/scripttemplates/otSDKStub.js';
    document.head.appendChild(stub);
    await start({ consent_tools: true });
    expect(instance.container.heldDestinations().events.meta).toBe(1);
    // What the watcher does at the cap while the banner is still unanswered.
    instance.container.dropHeldEvents();
    await instance.container.releaseHeldDestinations();
    expect(instance.container.heldDestinations().events).toEqual({});
    expect(inits(fbq)).toHaveLength(0);
    (window as any).OptanonActiveGroups = ',C0001,C0002,C0004,';
    window.dispatchEvent(new Event('OneTrustGroupsUpdated'));
    await settle();
    expect(inits(fbq)).toHaveLength(1);
    expect(pageViews(fbq)).toHaveLength(0); // the dropped page view is not replayed
  });

  test('a banner global that appears later (e.g. injected by GTM) holds the pixel loads after it', async () => {
    delete (window as any).OptanonActiveGroups;
    const enqueue = await start({ consent_tools: true });
    expect(sentPageViews(enqueue)).toHaveLength(1);
    (window as any).OneTrust = {}; // banner arrives, no answer yet
    instance.track('signup');
    await settle();
    expect(instance.container.heldDestinations().events.meta).toBe(1);
    delete (window as any).OneTrust;
  });

  test('no supported banner on the page: Meta loads as today (no wait)', async () => {
    delete (window as any).OptanonActiveGroups;
    await start({ consent_tools: true });
    expect(inits(fbq)).toHaveLength(1);
    expect(pageViews(fbq)).toHaveLength(1);
  });

  test('switch turned off: held pixel events are dropped, not released', async () => {
    (window as any).OptanonActiveGroups = ',C0001,C0002,';
    const enqueue = await start({ consent_tools: true });
    expect(sentPageViews(enqueue)).toHaveLength(1);
    expect(pageViews(fbq)).toHaveLength(0);
    instance.setConsentTools(false, undefined);
    await settle();
    expect(pageViews(fbq)).toHaveLength(0);
  });

  test('an explicit setConsent() from the site wins over the banner', async () => {
    const enqueue = await start({ consent_tools: true }, (i) => i.setConsent({ analytics: true, marketing: true }));
    expect(sentPageViews(enqueue)).toHaveLength(1);
    expect(pageViews(fbq)).toHaveLength(1);
  });
  describe('consent_detected pending marker', () => {
    const sentNamed = (enqueue: jest.SpyInstance, name: string) =>
      enqueue.mock.calls.map((c: any[]) => c[0]).filter((p: any) => p.event_name === name);

    beforeEach(() => {
      // OneTrust loaded but not answered yet: no active groups.
      delete (window as any).OptanonActiveGroups;
      (window as any).OneTrust = {};
    });

    test('banner on the page, not answered: events carry only pending + source', async () => {
      const enqueue = await start({ consent_tools: true });
      instance.track('signup');
      await settle();
      const sent = sentNamed(enqueue, 'signup');
      expect(sent).toHaveLength(1);
      expect(sent[0].event_data.consent_detected).toEqual({ pending: true, source: 'onetrust' });
      for (const pv of sentPageViews(enqueue)) {
        expect(pv.event_data.consent_detected).toEqual({ pending: true, source: 'onetrust' });
      }
    });

    test('after the banner answers: events carry the answer, not pending', async () => {
      const enqueue = await start({ consent_tools: true });
      (window as any).OptanonActiveGroups = ',C0001,C0002,C0004,';
      window.dispatchEvent(new Event('OneTrustGroupsUpdated'));
      await settle();
      instance.track('signup');
      await settle();
      const sent = sentNamed(enqueue, 'signup');
      expect(sent).toHaveLength(1);
      expect(sent[0].event_data.consent_detected).toEqual({ analytics: true, marketing: true, source: 'onetrust' });
    });

    test('site setConsent({ marketing: true }) while the banner is unanswered: no pending, the site answer', async () => {
      const enqueue = await start({ consent_tools: true }, (i) => i.setConsent({ marketing: true }));
      instance.track('signup');
      await settle();
      const sent = sentNamed(enqueue, 'signup');
      expect(sent).toHaveLength(1);
      expect(sent[0].event_data.consent_detected).toEqual({ marketing: true, source: 'site' });
    });

    test('the final answer wins over the banner: setConsent overrides a banner decline', async () => {
      (window as any).OptanonActiveGroups = ',C0001,C0002,';
      const enqueue = await start({ consent_tools: true }, (i) => i.setConsent({ analytics: true, marketing: true }));
      instance.track('signup');
      await settle();
      const sent = sentNamed(enqueue, 'signup');
      expect(sent).toHaveLength(1);
      expect(sent[0].event_data.consent_detected).toEqual({ analytics: true, marketing: true, source: 'site' });
    });

    test('OneTrust shows no banner in this region: pixels load and no pending marker (browser and server agree)', async () => {
      (window as any).OneTrust = { GetDomainData: () => ({ ShowAlertNotice: false }) };
      const enqueue = await start({ consent_tools: true });
      instance.track('signup');
      await settle();
      const sent = sentNamed(enqueue, 'signup');
      expect(sent).toHaveLength(1);
      expect(sent[0].event_data.consent_detected).toBeUndefined();
      expect(inits(fbq)).toHaveLength(1);
      expect(pageViews(fbq)).toHaveLength(1);
    });

    test('OneTrust unanswered: pixels held and the server marker is pending (browser and server agree)', async () => {
      const enqueue = await start({ consent_tools: true });
      instance.track('signup');
      await settle();
      const sent = sentNamed(enqueue, 'signup');
      expect(sent).toHaveLength(1);
      expect(sent[0].event_data.consent_detected).toEqual({ pending: true, source: 'onetrust' });
      expect(inits(fbq)).toHaveLength(0);
      expect(pageViews(fbq)).toHaveLength(0);
    });

    test('switch off with an unanswered banner: no consent_detected (as today)', async () => {
      const enqueue = await start({ consent_tools: false });
      instance.track('signup');
      await settle();
      const sent = sentNamed(enqueue, 'signup');
      expect(sent).toHaveLength(1);
      expect(sent[0].event_data.consent_detected).toBeUndefined();
    });

    test('switch on, no banner on the page: no consent_detected', async () => {
      delete (window as any).OneTrust;
      const enqueue = await start({ consent_tools: true });
      instance.track('signup');
      await settle();
      const sent = sentNamed(enqueue, 'signup');
      expect(sent).toHaveLength(1);
      expect(sent[0].event_data.consent_detected).toBeUndefined();
    });
  });
});
