/**
 * init() creates the container (browser pixels) a moment after it returns.
 * Events tracked in that moment used to reach the server but not the pixels.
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

const baseConfig = {
  workspaceId: 'ws-early-pixel-events',
  enableFingerprinting: false,
  enablePerformanceTracking: false,
  trackPageViews: false,
  trackSPA: false,
  stripePaymentLinks: false,
  stripeCheckoutSessions: false,
  inAppHandoff: false,
};

async function settle(): Promise<void> {
  for (let i = 0; i < 25; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('events tracked right after init()', () => {
  const originalFetch = global.fetch;
  let instance: any;
  let fbq: jest.Mock;
  let enqueue: jest.SpyInstance;
  let remoteConfig: Record<string, unknown>;

  function boot(config: Record<string, unknown> = {}): void {
    instance = loadSdk().createDatalyrInstance();
    instance.init({ ...baseConfig, ...config });
    enqueue = jest.spyOn(instance.queue, 'enqueue');
  }

  /** [Meta event name, properties, eventID] of every event given to the pixel. */
  function pixelEvents(): unknown[][] {
    return fbq.mock.calls
      .filter((call) => call[0] === 'trackSingle' || call[0] === 'trackSingleCustom')
      .map((call) => [call[2], call[3], call[4]?.eventID]);
  }

  function serverEventId(name: string): string {
    return enqueue.mock.calls.find((call: any[]) => call[0].event_name === name)![0].event_id;
  }

  beforeEach(() => {
    localStorage.clear();
    delete (window as any).__datalyrLandingPageView;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    fbq = jest.fn();
    (window as any).fbq = fbq;
    remoteConfig = {};
    global.fetch = jest.fn(async (url: string) => (String(url).includes('/container-scripts')
      ? { ok: true, status: 200, json: async () => ({ scripts: [], pixels: { meta: { enabled: true, pixel_id: PIXEL } }, config: remoteConfig }) }
      : { ok: true, status: 200, json: async () => ({}), text: async () => '' })) as unknown as typeof fetch;
  });

  afterEach(() => {
    instance?.destroy();
    instance = undefined;
    global.fetch = originalFetch;
    delete (window as any).fbq;
    delete (window as any)._fbq;
    delete (window as any).datalyr;
    document.cookie = '__dl_opt_out=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    localStorage.clear();
    jest.restoreAllMocks();
  });

  test('a page view reaches the Meta pixel once, with the id of the server copy', async () => {
    boot();
    instance.page();
    await settle();
    const sent = pixelEvents();
    expect(sent.map(([name]) => name)).toEqual(['PageView']);
    expect(sent[0][2]).toBe(serverEventId('pageview'));
  });

  test('order is kept, and later events are not sent twice', async () => {
    boot();
    instance.track('first_step');
    instance.track('second_step');
    await settle();
    instance.track('third_step');
    await settle();
    expect(pixelEvents().map(([name]) => name)).toEqual(['first_step', 'second_step', 'third_step']);
  });

  test('carries the properties of the call, not a later change to them', async () => {
    boot();
    const properties = { value: 10, currency: 'EUR' };
    instance.track('first_step', properties);
    properties.value = 99;
    await settle();
    expect(pixelEvents()[0][1]).toMatchObject({ value: 10, currency: 'EUR' });
  });

  test('calls queued before the script loaded', async () => {
    (window as any).datalyr = { __dl_stub: 1, q: [['init', baseConfig], ['page'], ['track', 'first_step', { value: 5 }]] };
    instance = loadSdk().default;
    await settle();
    expect(pixelEvents().map(([name]) => name)).toEqual(['PageView', 'first_step']);
  });

  test('one page view when the page sends its own and the automatic one is on', async () => {
    boot({ trackPageViews: true });
    instance.page();
    await settle();
    expect(pixelEvents().map(([name]) => name)).toEqual(['PageView']);
  });

  test('an early purchase on Checkout Champ is left to its own pixel purchase', async () => {
    boot({ platform: 'checkoutchamp' });
    instance.track('purchase', { value: 5, currency: 'USD' });
    instance.track('first_step');
    await settle();
    expect(pixelEvents().map(([name]) => name)).toEqual(['first_step']);
  });

  test.each([
    ['an opt-out', () => { instance.optOut(); instance.optIn(); }],
    ['a refusal of marketing', () => {
      instance.setConsent({ analytics: true, marketing: false });
      instance.setConsent({ analytics: true, marketing: true });
    }],
    ['reset(): the pixels start with the next user', () => instance.reset()],
  ])('drops what waited before %s, and goes on after it', async (_name, change) => {
    boot();
    instance.track('first_step');
    change();
    instance.track('second_step');
    await settle();
    expect(pixelEvents().map(([name]) => name)).toEqual(['second_step']);
  });

  test('nothing when marketing stays refused', async () => {
    boot();
    instance.track('first_step');
    instance.setConsent({ analytics: true, marketing: false });
    await settle();
    expect(pixelEvents()).toEqual([]);
  });

  test('nothing when the dashboard answers with strict privacy', async () => {
    remoteConfig = { privacyMode: 'strict' };
    boot();
    instance.track('first_step');
    await settle();
    expect(pixelEvents()).toEqual([]);
  });

  test('nothing for a bot when the config turns browser_bot_drop on', async () => {
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: true });
    try {
      remoteConfig = { browser_bot_drop: true };
      boot();
      instance.track('first_step');
      await settle();
      expect(pixelEvents()).toEqual([]);
    } finally {
      delete (navigator as any).webdriver;
    }
  });

  test('works again after destroy() and init()', async () => {
    boot();
    instance.track('first_step');
    instance.destroy();
    instance.init(baseConfig);
    instance.track('second_step');
    await settle();
    expect(pixelEvents().map(([name]) => name)).toEqual(['second_step']);
  });

  test('an event tracked without marketing consent is not sent after a later yes', async () => {
    boot();
    instance.setConsent({ analytics: true, marketing: false });
    instance.track('first_step');
    instance.setConsent({ analytics: true, marketing: true });
    instance.track('second_step');
    await settle();
    expect(pixelEvents().map(([name]) => name)).toEqual(['second_step']);
  });

  test.each([{ enableContainer: false }, { privacyMode: 'strict' }])('nothing with %p', async (config) => {
    boot(config);
    instance.track('first_step');
    expect(instance.earlyPixelEvents).toEqual([]);
    await settle();
    expect(pixelEvents()).toEqual([]);
  });
});
