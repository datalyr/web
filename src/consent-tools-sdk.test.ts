/**
 * consent_tools end to end in the SDK: a OneTrust banner that has not granted
 * analytics holds the landing page view and the Meta pixel; the grant sends the
 * page view once, loads the pixel and sends its PageView once. Switch off =
 * the banner is ignored, exactly as today. An explicit setConsent() wins.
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

const PIXEL = '1045217738333459';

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
    for (const key of ['fbq', '_fbq', 'datalyr', 'OptanonActiveGroups']) delete (window as any)[key];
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
    expect(sent[0].event_data.consent).toEqual({ analytics: true, marketing: true });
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

  test('an explicit setConsent() from the site wins over the banner', async () => {
    const enqueue = await start({ consent_tools: true }, (i) => i.setConsent({ analytics: true, marketing: true }));
    expect(sentPageViews(enqueue)).toHaveLength(1);
    expect(pageViews(fbq)).toHaveLength(1);
  });
});
