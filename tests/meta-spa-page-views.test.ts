/**
 * Meta's script adds a PageView of its own when the address changes without a
 * page load. Where DATALYR sends one, that one is switched off, and the site's
 * other pixels on the same fbq still get theirs.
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

const OURS = '1000000000000001';
const THEIRS = '2000000000000002';

const baseConfig = {
  workspaceId: 'ws-meta-spa',
  enableFingerprinting: false,
  enablePerformanceTracking: false,
  stripePaymentLinks: false,
  stripeCheckoutSessions: false,
  inAppHandoff: false,
};

async function settle(): Promise<void> {
  for (let i = 0; i < 25; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Meta page views on a single-page site', () => {
  const originalFetch = global.fetch;
  let instance: any;
  let startedAt: string;
  const pushState = window.history.pushState;

  /**
   * Stands in for fbevents.js: takes over fbq, knows these pixels and, unless
   * disablePushState is true, sends each a PageView when the address changes.
   * Returns the calls it gets.
   */
  function metaScriptLoads(pixels: Array<Record<string, unknown>>): jest.Mock {
    const callMethod = jest.fn();
    const fbq = (window as any).fbq;
    fbq.callMethod = callMethod;
    fbq.getState = () => ({ pixels });
    if (fbq.disablePushState !== true) {
      const before = window.history.pushState;
      window.history.pushState = function (...args) {
        before.apply(window.history, args);
        pixels.forEach((pixel) => callMethod('trackSingle', pixel.id, 'PageView'));
      };
    }
    return callMethod;
  }

  /** The pixel ids that got a PageView, sorted. */
  function pageViews(callMethod: jest.Mock): string[] {
    return callMethod.mock.calls
      .filter((call) => call[0] === 'trackSingle' && call[2] === 'PageView').map((call) => call[1]).sort();
  }

  async function boot(config: Record<string, unknown> = {}): Promise<void> {
    instance = loadSdk().createDatalyrInstance();
    instance.init({ ...baseConfig, ...config });
    await settle();
  }

  beforeEach(() => {
    localStorage.clear();
    startedAt = window.location.pathname;
    document.head.appendChild(document.createElement('script')); // the loader goes before the first script
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    global.fetch = jest.fn(async (url: string) => (String(url).includes('/container-scripts')
      ? { ok: true, status: 200, json: async () => ({ scripts: [], pixels: { meta: { enabled: true, pixel_id: OURS } } }) }
      : { ok: true, status: 200, json: async () => ({}), text: async () => '' })) as unknown as typeof fetch;
  });

  afterEach(() => {
    instance?.destroy();
    instance = undefined;
    global.fetch = originalFetch;
    window.history.pushState = pushState;
    window.history.replaceState({}, '', startedAt);
    document.head.innerHTML = '';
    delete (window as any).fbq;
    delete (window as any)._fbq;
    delete (window as any).datalyr;
    localStorage.clear();
    jest.restoreAllMocks();
  });

  test("Meta's own page views are off, and each address change is one page view", async () => {
    await boot();
    expect((window as any).fbq.disablePushState).toBe(true);
    const calls = metaScriptLoads([{ id: OURS }]);
    window.history.pushState({}, '', '/second');
    await settle();
    expect(pageViews(calls)).toEqual([OURS]);
    window.history.replaceState({}, '', '/second'); // a router's repeat of the same address
    await settle();
    expect(pageViews(calls)).toEqual([OURS]);
    window.history.pushState({}, '', '/third');
    await settle();
    expect(pageViews(calls)).toEqual([OURS, OURS]); // the first page's was sent before Meta's script loaded
  });

  test("a pixel the site adds to the same fbq keeps its page views, one marked trackSingleOnly stays out", async () => {
    await boot();
    const calls = metaScriptLoads([{ id: OURS }, { id: THEIRS }, { id: '3000000000000003', trackSingleOnly: true }]);
    window.history.pushState({}, '', '/second');
    await settle();
    expect(pageViews(calls)).toEqual([OURS, THEIRS]);
  });

  test("the other pixel keeps them when DATALYR's own tracking is refused", async () => {
    await boot();
    const calls = metaScriptLoads([{ id: OURS }, { id: THEIRS }]);
    instance.optOut();
    window.history.pushState({}, '', '/second');
    await settle();
    expect(pageViews(calls)).toEqual([THEIRS]);
    document.cookie = '__dl_opt_out=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  });

  test('two DATALYR instances on one page: the other pixel still gets one', async () => {
    await boot();
    const second: any = loadSdk().createDatalyrInstance();
    second.init({ ...baseConfig, workspaceId: 'ws-meta-spa-2' });
    await settle();
    const calls = metaScriptLoads([{ id: OURS }, { id: THEIRS }]);
    window.history.pushState({}, '', '/second');
    await settle();
    expect(pageViews(calls).filter((id) => id === THEIRS)).toEqual([THEIRS]);
    window.history.pushState({}, '', '/third');
    await settle();
    expect(pageViews(calls).filter((id) => id === THEIRS)).toEqual([THEIRS, THEIRS]);
    second.destroy();
  });

  test("a site that switched Meta's own page views off gets none added", async () => {
    await boot();
    (window as any).fbq.disablePushState = true; // the site's own tag, on the fbq DATALYR created
    expect((window as any).fbq.disablePushState).toBe(true);
    const calls = metaScriptLoads([{ id: OURS }, { id: THEIRS }]);
    window.history.pushState({}, '', '/second');
    await settle();
    expect(pageViews(calls)).toEqual([OURS]);
  });

  test('trackSPA: false leaves Meta to it', async () => {
    await boot({ trackSPA: false });
    expect((window as any).fbq.disablePushState).toBeUndefined();
  });

  test('an fbq the page made first is left alone', async () => {
    const fbq: any = jest.fn();
    fbq.getState = () => ({ pixels: [{ id: THEIRS }, { id: OURS }] });
    (window as any).fbq = fbq;
    await boot();
    expect(fbq.disablePushState).toBeUndefined();
    window.history.pushState({}, '', '/second');
    await settle();
    expect(fbq.mock.calls.filter((call: unknown[]) => call[1] === THEIRS)).toEqual([]);
  });
});
