/**
 * browser_bot_drop, meta_pixel_watch and browser_send_log in the SDK.
 * Off (absent / false) = identical: events sent, batch bodies without send_log.
 */
export {}; // module scope

import { browserBotDropRemembered, metaPixelWatchRemembered, rememberFastFirstPageView } from '../src/fast-pageview';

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
  workspaceId: 'ws-send-log',
  enableFingerprinting: false,
  enablePerformanceTracking: false,
  trackPageViews: true,
  trackSPA: false,
  stripePaymentLinks: false,
  stripeCheckoutSessions: false,
  inAppHandoff: false,
};

describe('bot drop, Meta watch and send log', () => {
  const originalFetch = global.fetch;
  let instance: any;
  let fbq: jest.Mock;

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    fbq = jest.fn();
    (window as any).fbq = fbq;
  });

  afterEach(() => {
    instance?.destroy();
    instance = undefined;
    global.fetch = originalFetch;
    for (const key of ['fbq', '_fbq', 'datalyr']) delete (window as any)[key];
    delete (navigator as any).webdriver;
    document.head.innerHTML = '';
    localStorage.clear();
    jest.restoreAllMocks();
  });

  async function start(remote?: Record<string, unknown>): Promise<{ enqueue: jest.SpyInstance; bodies: any[] }> {
    mockNetwork(remote);
    instance = loadSdk().createDatalyrInstance();
    instance.init(config);
    const enqueue = jest.spyOn(instance.queue, 'enqueue');
    const bodies: any[] = [];
    // What a pagehide beacon would carry, without sending it.
    jest.spyOn(instance.queue, 'forceFlush').mockImplementation(async () => { bodies.push(instance.queue.buildBatch([])); });
    await instance.ready();
    await settle();
    return { enqueue, bodies };
  }

  test('all off: events sent, Meta untouched, no send_log on the body', async () => {
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: true });
    const { enqueue, bodies } = await start({ browser_bot_drop: false });
    expect(enqueue.mock.calls.filter((c: any[]) => c[0].event_name === 'pageview')).toHaveLength(1);
    expect((window as any).fbq).toBe(fbq);
    window.dispatchEvent(new Event('pagehide'));
    expect(bodies).toHaveLength(1);
    expect(Object.keys(bodies[0]).sort()).toEqual(['batchId', 'events', 'timestamp']);
    expect(instance.getMetaPixelWatch()).toEqual({});
  });

  test('browser_bot_drop: an automated browser sends nothing; ordinary browsers unaffected', async () => {
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: true });
    const { enqueue } = await start({ browser_bot_drop: true, browser_send_log: true });
    instance.track('signup');
    expect(enqueue).not.toHaveBeenCalled();
    // The landing page view and signup were both filtered; nothing counted as sent.
    expect(instance.sendLog.snapshot().datalyr.filtered).toBeGreaterThanOrEqual(2);
    expect(instance.sendLog.snapshot().datalyr.sent).toBeUndefined();
    instance.destroy();

    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
    const second = await start({ browser_bot_drop: true });
    expect(second.enqueue.mock.calls.filter((c: any[]) => c[0].event_name === 'pageview')).toHaveLength(1);
  });

  test('browser_bot_drop and meta_pixel_watch are remembered for the next load', () => {
    rememberFastFirstPageView('ws-x', { browser_bot_drop: true, meta_pixel_watch: true } as any);
    expect(browserBotDropRemembered('ws-x')).toBe(true);
    expect(metaPixelWatchRemembered('ws-x')).toBe(true);
    rememberFastFirstPageView('ws-x', {} as any);
    expect(browserBotDropRemembered('ws-x')).toBe(false);
  });

  test('send log + Meta watch: counts ride once on the pagehide batch, other tools\' Meta calls counted', async () => {
    const { bodies } = await start({ browser_send_log: true, meta_pixel_watch: true });
    // Another tool on the page.
    (window as any).fbq('track', 'Lead');
    (window as any).fbq('trackCustom', 'QuizDone');
    expect(instance.getMetaPixelWatch()).toEqual({ Lead: 1, custom: 1 });
    // Our own PageView went through the wrapped fbq and was not counted.
    expect(fbq.mock.calls.filter((c) => c[0] === 'trackSingle' && c[2] === 'PageView')).toHaveLength(1);

    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pagehide'));
    expect(bodies).toHaveLength(2);
    const log = bodies[0].send_log;
    expect(log.v).toBe(1);
    expect(log.destinations.meta).toEqual({ sent: 1 });
    expect(log.destinations.datalyr.sent).toBeGreaterThanOrEqual(1);
    expect(log.meta_other).toEqual({ Lead: 1, custom: 1 });
    expect(JSON.stringify(log)).not.toMatch(/http|ws-send-log/);
    expect(bodies[0].events).toEqual([]); // not an event
    expect(bodies[1].send_log).toBeUndefined(); // once per page
  });
});
