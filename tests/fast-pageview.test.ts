/**
 * fast_first_pageview: the landing page view no longer waits for
 * /container-scripts when the switch was on in a recent config for this
 * workspace. Off (nothing remembered) = the page view waits, as before.
 */
import {
  FAST_PAGEVIEW_MAX_AGE_MS,
  fastFirstPageViewRemembered,
  rememberFastFirstPageView,
} from '../src/fast-pageview';

type SdkModule = typeof import('../src/index');

function loadSdk(): SdkModule {
  let sdk!: SdkModule;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sdk = require('../src/index') as SdkModule;
  });
  return sdk;
}

const WS = 'ws-fast-pageview';

const baseConfig = {
  workspaceId: WS,
  enableFingerprinting: false,
  enablePerformanceTracking: false,
  trackPageViews: true,
  trackSPA: false,
  stripePaymentLinks: false,
  stripeCheckoutSessions: false,
  inAppHandoff: false,
};

/** /container-scripts answers only when the test releases it. */
function mockNetwork(remoteConfig: Record<string, unknown>): () => void {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  global.fetch = jest.fn(async (url: string) => {
    if (String(url).includes('/container-scripts')) {
      await gate;
      return { ok: true, status: 200, json: async () => ({ scripts: [], pixels: {}, config: remoteConfig }) };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
  }) as unknown as typeof fetch;
  return release;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 25; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

function pageviews(enqueue: jest.SpyInstance): number {
  return enqueue.mock.calls.filter((call: any[]) => call[0].event_name === 'pageview').length;
}

const originalFetch = global.fetch;
let instance: any;

function boot(config: Record<string, unknown> = baseConfig): jest.SpyInstance {
  const sdk = loadSdk();
  instance = sdk.createDatalyrInstance();
  instance.init(config);
  return jest.spyOn(instance.queue, 'enqueue');
}

beforeEach(() => {
  localStorage.clear();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  instance?.destroy();
  instance = undefined;
  global.fetch = originalFetch;
  Object.defineProperty(navigator, 'doNotTrack', { configurable: true, value: null });
  delete (navigator as any).globalPrivacyControl;
  delete (window as any).Shopify;
  delete (window as any).datalyr;
  document.cookie = '__dl_opt_out=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  localStorage.clear();
  jest.restoreAllMocks();
});

describe('switch off (nothing remembered): unchanged', () => {
  test('the first page view waits for /container-scripts, then is sent once', async () => {
    const release = mockNetwork({});
    const enqueue = boot();
    await settle();
    expect(pageviews(enqueue)).toBe(0);
    release();
    await settle();
    expect(pageviews(enqueue)).toBe(1);
    expect(fastFirstPageViewRemembered(WS)).toBe(false);
    expect(localStorage.getItem('dl_dl_fast_pageview')).toBeNull();
  });

  test('a config with the switch on is remembered for the next page load only', async () => {
    const release = mockNetwork({ fast_first_pageview: true });
    const enqueue = boot();
    await settle();
    expect(pageviews(enqueue)).toBe(0); // this load still waited
    release();
    await settle();
    expect(pageviews(enqueue)).toBe(1);
    expect(fastFirstPageViewRemembered(WS)).toBe(true);
  });

  test('values other than true do not turn it on', () => {
    for (const value of ['true', 1, 'yes', {}, null]) {
      rememberFastFirstPageView(WS, { fast_first_pageview: value as any });
      expect(fastFirstPageViewRemembered(WS)).toBe(false);
    }
  });
});

describe('switch remembered on', () => {
  beforeEach(() => rememberFastFirstPageView(WS, { fast_first_pageview: true }));

  test('the first page view is sent before /container-scripts answers, and only once', async () => {
    const release = mockNetwork({ fast_first_pageview: true });
    const enqueue = boot();
    await settle();
    expect(pageviews(enqueue)).toBe(1);
    release();
    await settle();
    expect(pageviews(enqueue)).toBe(1);
  });

  test('the config turning it off clears it for the next load', async () => {
    const release = mockNetwork({});
    boot();
    release();
    await settle();
    expect(fastFirstPageViewRemembered(WS)).toBe(false);
  });

  test('a config with privacy mode strict clears it', async () => {
    const release = mockNetwork({ fast_first_pageview: true, privacyMode: 'strict' });
    boot();
    release();
    await settle();
    expect(fastFirstPageViewRemembered(WS)).toBe(false);
  });

  test('another workspace, or an expired answer, waits as before', () => {
    expect(fastFirstPageViewRemembered('another-workspace')).toBe(false);
    expect(fastFirstPageViewRemembered(WS, Date.now() + FAST_PAGEVIEW_MAX_AGE_MS + 1000)).toBe(false);
  });

  test.each([
    ['a Do Not Track signal the dashboard decides on', () => {
      Object.defineProperty(navigator, 'doNotTrack', { configurable: true, value: '1' });
    }],
    ['a Global Privacy Control signal', () => { (navigator as any).globalPrivacyControl = true; }],
  ])('%s: no early page view', async (_name, arrange) => {
    arrange();
    mockNetwork({ fast_first_pageview: true });
    const enqueue = boot();
    await settle();
    expect(pageviews(enqueue)).toBe(0);
  });

  test('Do Not Track: early only when the remembered dashboard policy does not honour it', async () => {
    Object.defineProperty(navigator, 'doNotTrack', { configurable: true, value: '1' });
    rememberFastFirstPageView(WS, { fast_first_pageview: true, respectDoNotTrack: false });
    mockNetwork({ fast_first_pageview: true, respectDoNotTrack: false });
    let enqueue = boot();
    await settle();
    expect(pageviews(enqueue)).toBe(1);
    instance.destroy();

    rememberFastFirstPageView(WS, { fast_first_pageview: true, respectDoNotTrack: true });
    mockNetwork({ fast_first_pageview: true, respectDoNotTrack: true });
    enqueue = boot();
    await settle();
    expect(pageviews(enqueue)).toBe(0);
  });

  test('privacy mode strict at init: no container to wait for, the page view goes as today', async () => {
    mockNetwork({ fast_first_pageview: true });
    const enqueue = boot({ ...baseConfig, privacyMode: 'strict' });
    await settle();
    expect(pageviews(enqueue)).toBe(1);
    expect((global.fetch as jest.Mock).mock.calls.some(([url]) => String(url).includes('/container-scripts'))).toBe(false);
  });

  test('a Shopify storefront keeps the consent wait', async () => {
    (window as any).Shopify = { loadFeatures: () => undefined };
    mockNetwork({ fast_first_pageview: true });
    const enqueue = boot();
    await settle();
    expect(pageviews(enqueue)).toBe(0);
  });

  test('an opted-out visitor gets no page view at all', async () => {
    document.cookie = '__dl_opt_out=true; path=/';
    const release = mockNetwork({ fast_first_pageview: true });
    const enqueue = boot();
    await settle();
    release();
    await settle();
    expect(pageviews(enqueue)).toBe(0);
  });

  test('analytics consent withdrawn: no page view at all', async () => {
    const sdk = loadSdk();
    instance = sdk.createDatalyrInstance();
    instance.setConsent({ analytics: false });
    const release = mockNetwork({ fast_first_pageview: true });
    instance.init(baseConfig);
    const enqueue = jest.spyOn(instance.queue, 'enqueue');
    await settle();
    release();
    await settle();
    expect(pageviews(enqueue)).toBe(0);
  });

  test('marketing withdrawn: no container to wait for, the page view goes as today', async () => {
    const sdk = loadSdk();
    instance = sdk.createDatalyrInstance();
    instance.setConsent({ analytics: true, marketing: false });
    mockNetwork({ fast_first_pageview: true });
    instance.init(baseConfig);
    const enqueue = jest.spyOn(instance.queue, 'enqueue');
    await settle();
    expect(pageviews(enqueue)).toBe(1);
  });
});
