/**
 * experiment_tracking and page_signals in the SDK. Page signals: only when the config says so.
 * Versions: only when the page names one, and the config does not say off. $experiment_viewed once per visitor per experiment, the first version only; consent as
 * for page views.
 */
export {}; // module scope

import { experimentView, isFirstVersion, MAX_EXPERIMENTS, EXPERIMENTS_KEY } from '../src/experiments';
import { storage } from '../src/storage';

type SdkModule = typeof import('../src/index');

function loadSdk(): SdkModule {
  let sdk!: SdkModule;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sdk = require('../src/index') as SdkModule;
  });
  return sdk;
}

const config = {
  workspaceId: 'ws-experiments',
  enableFingerprinting: false,
  enablePerformanceTracking: false,
  stripePaymentLinks: false,
  stripeCheckoutSessions: false,
  inAppHandoff: false,
};
const ON = { experiment_tracking: true, page_signals: true };

async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('experiments and page signals in the SDK', () => {
  const originalFetch = global.fetch;
  let instance: any;
  let events: any[];
  let beacon: jest.Mock;

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    beacon = jest.fn(() => true);
    Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: beacon });
    history.replaceState(null, '', '/');
  });

  afterEach(() => {
    instance?.destroy();
    instance = undefined;
    global.fetch = originalFetch;
    for (const key of ['OptanonActiveGroups', 'datalyr']) delete (window as any)[key];
    delete (navigator as any).webdriver;
    document.head.innerHTML = '';
    localStorage.clear();
    jest.restoreAllMocks();
  });

  function create(remote?: Record<string, unknown>, options: Record<string, unknown> = {}): void {
    global.fetch = jest.fn(async (url: string) => ({
      ok: true, status: 200, text: async () => '',
      json: async () => (String(url).includes('/container-scripts') ? { scripts: [], pixels: {}, ...(remote ? { config: remote } : {}) } : {}),
    })) as unknown as typeof fetch;
    instance = loadSdk().createDatalyrInstance();
    instance.init({ ...config, ...options });
    events = [];
    const enqueue = instance.queue.enqueue.bind(instance.queue);
    jest.spyOn(instance.queue, 'enqueue').mockImplementation((event: any) => { events.push(event); return enqueue(event); });
  }
  async function start(remote?: Record<string, unknown>, options?: Record<string, unknown>): Promise<void> {
    create(remote, options);
    await instance.ready();
    await settle();
  }
  const views = (): any[] => events.filter((e) => e.event_name === '$experiment_viewed')
    .map((e) => ({ experiment: e.event_data.experiment, variant: e.event_data.variant, source: e.event_data.experiment_source }));
  const summaries = (): any[] => beacon.mock.calls.filter((c) => String(c[0]).includes('mode=signals')).map((c) => JSON.parse(c[1]));

  test.each([['off, another one on', { browser_send_log: true }], ['off, consent_tools on', { consent_tools: true }], ['false', { experiment_tracking: false, page_signals: false }], ['not exactly on', { experiment_tracking: 'yes', page_signals: 'yes' }]])(
    'switches %s: nothing is sent or stored', async (_label, remote) => {
      history.replaceState(null, '', '/?dl_exp=hero.b');
      create(remote as any);
      instance.experiment('price', 'a');
      await instance.ready();
      await settle();
      instance.experiment('price', 'a');
      window.dispatchEvent(new Event('pagehide'));
      expect(views()).toEqual([]);
      expect(summaries()).toEqual([]);
      expect(storage.get(EXPERIMENTS_KEY, null)).toBeNull();
      expect(events.filter((e) => e.event_name === 'pageview')).toHaveLength(1);
    });

  test.each([['no config', undefined, {}], ['a config without switches', { autoIdentify: false }, {}], ['no container', undefined, { enableContainer: false }]])(
    'switches not known (%s): the version the page names is sent, page signals are not', async (_label, remote, options) => {
      history.replaceState(null, '', '/?dl_exp=hero.b');
      await start(remote as any, options);
      expect(events.map((e) => e.event_name)).toEqual(['pageview', '$experiment_viewed']);
      window.dispatchEvent(new Event('pagehide'));
      expect(summaries()).toEqual([]);
    });

  test('a page that names no version sends only its page view', async () => {
    await start();
    expect(events.map((e) => e.event_name)).toEqual(['pageview']);
  });

  test('link, tag and call, after the first page view, each experiment once', async () => {
    history.replaceState(null, '', '/?dl_exp=hero.b');
    document.head.innerHTML = '<meta name="datalyr-experiment" content=" Price.Low "><meta name="datalyr-experiment" content="not valid">';
    create(ON);
    instance.experiment('quiz', 'long');
    history.replaceState(null, '', '/'); // the page cleans its address at once
    await instance.ready();
    await settle();
    instance.experiment('quiz', 'short');
    instance.experiment('bad name', 'x');
    expect(views()).toEqual([
      { experiment: 'hero', variant: 'b', source: 'link' },
      { experiment: 'price', variant: 'low', source: 'tag' },
      { experiment: 'quiz', variant: 'long', source: 'call' },
    ]);
    expect(events[0].event_name).toBe('pageview');
  });

  test('the first version stays on later pages; another visitor starts again', async () => {
    history.replaceState(null, '', '/?dl_exp=hero.b');
    await start(ON);
    expect(views()).toHaveLength(1);
    instance.destroy();
    history.replaceState(null, '', '/?dl_exp=hero.a');
    await start(ON);
    expect(views()).toEqual([]);
    instance.identify('user-1');
    instance.reset();
    instance.experiment('hero', 'a');
    expect(views()).toEqual([{ experiment: 'hero', variant: 'a', source: 'call' }]);
  });

  test('a route change reads the address again', async () => {
    await start(ON);
    history.pushState(null, '', '/offer?dl_exp=offer.two');
    await settle();
    expect(views()).toEqual([{ experiment: 'offer', variant: 'two', source: 'link' }]);
  });

  test('refused consent: nothing is sent, measured or kept', async () => {
    history.replaceState(null, '', '/?dl_exp=hero.b');
    await start(ON);
    expect(storage.get(EXPERIMENTS_KEY, null)).not.toBeNull();
    instance.setConsent({ analytics: false, marketing: false });
    expect(storage.get(EXPERIMENTS_KEY, null)).toBeNull();
    instance.experiment('price', 'a');
    window.dispatchEvent(new Event('pagehide'));
    expect(views()).toHaveLength(1);
    expect(summaries()).toEqual([]);
  });

  test('refused marketing only: page signals follow analytics, as page views do', async () => {
    await start(ON);
    instance.setConsent({ analytics: true, marketing: false });
    window.dispatchEvent(new Event('pagehide'));
    expect(summaries()).toHaveLength(1);
  });

  test('a call made while a consent banner is unanswered waits for the yes', async () => {
    (window as any).OptanonActiveGroups = ',C0001,';
    await start({ ...ON, consent_tools: true });
    instance.experiment('hero', 'b');
    expect(views()).toEqual([]);
    expect(instance.signals).toBeNull();
    (window as any).OptanonActiveGroups = ',C0001,C0002,C0004,';
    window.dispatchEvent(new Event('OneTrustGroupsUpdated'));
    await settle();
    expect(views()).toEqual([{ experiment: 'hero', variant: 'b', source: 'call' }]);
    expect(instance.signals).not.toBeNull();
  });

  test('page signals: one summary with this visitor and session, not an event', async () => {
    await start(ON);
    const before = events.length;
    window.dispatchEvent(new Event('pagehide'));
    expect(summaries()).toEqual([expect.objectContaining({ w: 'ws-experiments', v: instance.getAnonymousId(), s: instance.getSessionId(), path: '/', nav: 'load' })]);
    expect(events).toHaveLength(before);
  });

  test('page signals off: strict mode, an automated browser, a session outside the sample, destroy()', async () => {
    await start({ ...ON, privacyMode: 'strict' });
    expect(instance.signals).toBeNull();
    instance.destroy();
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: true });
    await start(ON);
    expect(instance.signals).toBeNull();
    instance.destroy();
    delete (navigator as any).webdriver;
    await start({ page_signals: { sampleRate: 0 } });
    expect(instance.signals).toBeNull();
    instance.destroy();
    await start({ page_signals: { sampleRate: 1 } });
    expect(instance.signals).not.toBeNull();
    instance.destroy();
    window.dispatchEvent(new Event('pagehide'));
    expect(summaries()).toEqual([]);
  });
});

describe('experiment names and the stored record', () => {
  afterEach(() => localStorage.clear());

  test.each([['hero.b', ['hero', 'b']], ['Hero_1.V-2', ['hero_1', 'v-2']], ['hero', null], ['hero.b.c', null], ['.b', null], ['he ro.b', null], [`${'x'.repeat(65)}.b`, null], [undefined, null], [{}, null]])(
    '%p', (mark, expected) => {
      expect(experimentView(mark, 'link')).toEqual(expected && [...expected, 'link']);
    });

  test('at most MAX_EXPERIMENTS are kept, the oldest go first', () => {
    for (let i = 0; i <= MAX_EXPERIMENTS; i++) expect(isFirstVersion('v1', `e${i}x`, 'a')).toBe(true);
    const { seen } = storage.get(EXPERIMENTS_KEY, null) as any;
    expect(Object.keys(seen)).toHaveLength(MAX_EXPERIMENTS);
    expect(isFirstVersion('v1', `e${MAX_EXPERIMENTS}x`, 'b')).toBe(false);
    expect(isFirstVersion('v1', 'e0x', 'b')).toBe(true);
    expect(isFirstVersion('v2', `e${MAX_EXPERIMENTS}x`, 'b')).toBe(true);
  });

  test('a damaged record starts again', () => {
    storage.set(EXPERIMENTS_KEY, 'nonsense');
    expect(isFirstVersion('v1', 'hero', 'a')).toBe(true);
    expect(isFirstVersion('v1', 'hero', 'a')).toBe(false);
  });
});
