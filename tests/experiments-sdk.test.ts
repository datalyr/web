/**
 * experiment_tracking and page_signals in the SDK: both off unless the config says on.
 * $experiment_viewed once per visitor per experiment, the first version only; consent as
 * for page views.
 */
export {}; // module scope

import { experimentView, isFirstVersion, MAX_EXPERIMENTS, MAX_PAGE_EXPERIMENTS, EXPERIMENTS_ASK_AGAIN_MS, EXPERIMENTS_KEY, EXPERIMENTS_READ_AGAIN_MS } from '../src/experiments';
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
    for (const key of ['OptanonActiveGroups', 'Shopify', 'datalyr']) delete (window as any)[key];
    delete (navigator as any).webdriver;
    document.head.innerHTML = '';
    document.cookie = 'OptanonAlertBoxClosed=; max-age=0; path=/';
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

  test.each([['with the switches', ON], ['without switches', {}]])('strict mode from the dashboard, %s: no version is sent, stored or asked for again', async (_label, remote) => {
    history.replaceState(null, '', '/?dl_exp=hero.b');
    await start({ ...remote, privacyMode: 'strict' });
    instance.experiment('price', 'a');
    await askedAgain();
    window.dispatchEvent(new Event('pagehide'));
    expect(views()).toEqual([]);
    expect(summaries()).toEqual([]);
    expect(storage.get(EXPERIMENTS_KEY, null)).toBeNull();
    expect(reads()).toBe(1);
    expect(events.filter((e) => e.event_name === 'pageview')).toHaveLength(1);
  });

  const reads = (): number => (global.fetch as jest.Mock).mock.calls.filter((c) => String(c[0]).includes('/container-scripts')).length;
  const askedAgain = async (): Promise<void> => { await new Promise((resolve) => setTimeout(resolve, EXPERIMENTS_ASK_AGAIN_MS + 50)); await settle(); };

  test('the first config came without switches: asked once more, and sent only then', async () => {
    history.replaceState(null, '', '/?dl_exp=hero.b');
    await start({ autoIdentify: false });
    expect(views()).toEqual([]);
    const answer = global.fetch as jest.Mock;
    const before = answer.getMockImplementation()!;
    answer.mockImplementation(async (url: string) => (String(url).includes('/container-scripts')
      ? { ok: true, status: 200, json: async () => ({ scripts: [], pixels: {}, config: ON }) } : before(url)));
    await askedAgain();
    expect(views()).toEqual([{ experiment: 'hero', variant: 'b', source: 'link' }]);
    expect(reads()).toBe(2);
    expect(instance.signals).toBeNull(); // the second answer changes nothing else
  });

  test.each([['no config', undefined, {}, 2], ['no switches', { autoIdentify: false }, {}, 2], ['no container', undefined, { enableContainer: false }, 0]])(
    'never answered (%s): nothing is sent, and it is asked at most twice', async (_label, remote, options, asked) => {
      history.replaceState(null, '', '/?dl_exp=hero.b');
      await start(remote as any, options);
      await askedAgain();
      instance.experiment('price', 'a');
      await askedAgain();
      expect(events.map((e) => e.event_name)).toEqual(['pageview']);
      expect(storage.get(EXPERIMENTS_KEY, null)).toBeNull();
      expect(reads()).toBe(asked);
    });

  test('strict mode in the second answer: no version is sent', async () => {
    history.replaceState(null, '', '/?dl_exp=hero.b');
    await start({});
    const answer = global.fetch as jest.Mock;
    const before = answer.getMockImplementation()!;
    answer.mockImplementation(async (url: string) => (String(url).includes('/container-scripts')
      ? { ok: true, status: 200, json: async () => ({ scripts: [], pixels: {}, config: { ...ON, privacyMode: 'strict' } }) } : before(url)));
    await askedAgain();
    expect(reads()).toBe(2);
    expect(views()).toEqual([]);
    expect(storage.get(EXPERIMENTS_KEY, null)).toBeNull();
  });

  test('a logout before the config answered: the version is not given to the next visitor', async () => {
    create(ON);
    instance.identify('user_a');
    instance.experiment('price', 'a');
    instance.reset();
    await instance.ready();
    await settle();
    expect(views()).toEqual([]);
  });

  test.each([
    ['identify() waits for consent', () => instance.identify('user_a')],
    ['alias() waits for consent', () => instance.alias('user_a')],
    ['the stored user is not read yet', () => { instance.identity.hasUnloadedUser = () => true; }],
  ])('a logout while %s: the version is dropped', async (_label, known) => {
    let allowed = false;
    (window as any).Shopify = { customerPrivacy: {
      analyticsProcessingAllowed: () => allowed, marketingAllowed: () => allowed, currentVisitorConsent: () => ({ analytics: allowed ? 'yes' : '' }),
    } };
    create(ON);
    known();
    instance.experiment('price', 'a');
    expect(instance.identity.getUserId()).toBeFalsy();
    instance.reset();
    expect(instance.pendingExperiments).toEqual([]);
    allowed = true;
    document.dispatchEvent(new Event('visitorConsentCollected'));
    await instance.ready();
    await settle();
    expect(views()).toEqual([]);
  });

  test.each([
    ['setConsent()', () => instance.setConsent({ analytics: false, marketing: false }), () => instance.setConsent({ analytics: true, marketing: true })],
    ['optOut()', () => instance.optOut(), () => instance.optIn()],
  ])('a visitor known from an earlier page refuses with %s and logs out: a yes of the next one does not send the version', async (_label, refuse, accept) => {
    storage.set('dl_user_id', 'user_a'); // from an earlier page: no identify() on this one
    create(ON);
    expect(instance.identity.getUserId()).toBe('user_a');
    instance.experiment('price', 'a');
    refuse();
    expect(instance.identity.getUserId()).toBeFalsy();
    instance.reset();
    expect(instance.pendingExperiments).toEqual([]);
    accept();
    await instance.ready();
    await settle();
    expect(views()).toEqual([]);
  });

  test('reset() for a visitor who was not logged in keeps the version', async () => {
    create(ON);
    instance.experiment('price', 'a');
    instance.reset();
    await instance.ready();
    await settle();
    expect(views()).toEqual([{ experiment: 'price', variant: 'a', source: 'call' }]);
  });

  test('the same version named on every render is held once while a banner is open', async () => {
    (window as any).OptanonActiveGroups = ',C0001,';
    await start({ ...ON, consent_tools: true });
    for (let i = 0; i < 150; i++) instance.experiment('hero', 'b');
    expect(instance.heldCalls.filter((call: any) => call.method === 'viewExperiment')).toHaveLength(1);
  });

  test('a page that names no version asks only once', async () => {
    await start();
    await askedAgain();
    expect(reads()).toBe(1);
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

  test('refused, then a yes on the same page: its version is sent, also one the refusal dropped', async () => {
    (window as any).OptanonActiveGroups = ',C0001,';
    history.replaceState(null, '', '/?dl_exp=hero.b');
    await start({ ...ON, consent_tools: true });
    instance.experiment('price', 'a'); // waits for the answer
    instance.setConsent({ analytics: false, marketing: false });
    await settle();
    expect(views()).toEqual([]);
    instance.setConsent({ analytics: true, marketing: true });
    expect(views()).toEqual(expect.arrayContaining([{ experiment: 'hero', variant: 'b', source: 'link' }, { experiment: 'price', variant: 'a', source: 'call' }]));
    expect(views()).toHaveLength(2);
    instance.setConsent({ analytics: true, marketing: true });
    expect(views()).toHaveLength(2);
  });

  test('named while refused, or queued when the refusal came: sent after the yes, once', async () => {
    await start(ON);
    instance.experiment('early', 'a');
    instance.setConsent({ analytics: false, marketing: true });
    instance.experiment('late', 'b');
    events.length = 0; // the refusal emptied the queue
    instance.setConsent({ analytics: true, marketing: true });
    expect(views()).toEqual([{ experiment: 'early', variant: 'a', source: 'call' }, { experiment: 'late', variant: 'b', source: 'call' }]);
  });

  test('a tag the router adds after the route change is still read', async () => {
    await start(ON);
    history.pushState(null, '', '/offer');
    await settle();
    expect(views()).toEqual([]);
    document.head.innerHTML = '<meta name="datalyr-experiment" content="offer.two">';
    await new Promise((resolve) => setTimeout(resolve, EXPERIMENTS_READ_AGAIN_MS + 100));
    expect(views()).toEqual([{ experiment: 'offer', variant: 'two', source: 'tag' }]);
  });

  test('page signals: refused before they started, a later yes measures only from then', async () => {
    (window as any).OptanonActiveGroups = ',C0001,';
    document.cookie = 'OptanonAlertBoxClosed=2026-12-01T00:00:00.000Z; path=/'; // refused on an earlier visit
    await start({ ...ON, consent_tools: true });
    expect(instance.signals).toBeNull();
    (window as any).OptanonActiveGroups = ',C0001,C0002,C0004,';
    window.dispatchEvent(new Event('OneTrustGroupsUpdated'));
    await settle();
    window.dispatchEvent(new Event('pagehide'));
    expect(summaries()).toEqual([expect.objectContaining({ nav: 'route', lcp: null, fcp: null })]);
  });

  test('page signals: a banner answered with a first yes keeps the landing view', async () => {
    (window as any).OptanonActiveGroups = ',C0001,';
    await start({ ...ON, consent_tools: true });
    (window as any).OptanonActiveGroups = ',C0001,C0002,C0004,';
    window.dispatchEvent(new Event('OneTrustGroupsUpdated'));
    await settle();
    window.dispatchEvent(new Event('pagehide'));
    expect(summaries()).toEqual([expect.objectContaining({ nav: 'load' })]);
  });

  test.each([['', 'load'], ['no', 'route']])('page signals: a Shopify banner with the decision %p, then a yes: nav %s', async (decision, nav) => {
    let allowed = false;
    (window as any).Shopify = { customerPrivacy: {
      analyticsProcessingAllowed: () => allowed, marketingAllowed: () => true, currentVisitorConsent: () => ({ analytics: allowed ? 'yes' : decision }),
    } };
    await start(ON);
    expect(instance.signals).toBeNull();
    allowed = true;
    document.dispatchEvent(new Event('visitorConsentCollected'));
    await settle();
    window.dispatchEvent(new Event('pagehide'));
    expect(summaries()).toEqual([expect.objectContaining({ nav })]);
  });

  test('page signals: a visitor outside the sample leaves nothing to the next one', async () => {
    await start({ page_signals: { sampleRate: 1e-9 } });
    expect(instance.signals).toBeNull();
    instance.signalsRate = 1; // the next session is in the sample
    instance.reset();
    window.dispatchEvent(new Event('pagehide'));
    expect(summaries()).toEqual([expect.objectContaining({ v: instance.getAnonymousId(), nav: 'route', lcp: null })]);
  });

  test('page signals: a route change the script was not told about is not the landing view', async () => {
    create(ON, { trackSPA: false });
    history.pushState(null, '', '/signup');
    await instance.ready();
    await settle();
    window.dispatchEvent(new Event('pagehide'));
    expect(summaries()).toEqual([expect.objectContaining({ path: '/signup', nav: 'route' })]);
  });

  test('page signals with trackSPA: false: only the pages the site reports with page()', async () => {
    history.replaceState(null, '', '/account/7');
    await start(ON, { trackSPA: false, trackPageViews: false });
    window.dispatchEvent(new Event('pagehide'));
    expect(summaries()).toEqual([]);
    history.pushState(null, '', '/pricing');
    instance.page();
    window.dispatchEvent(new Event('pagehide'));
    expect(summaries()).toEqual([expect.objectContaining({ path: '/pricing', nav: 'route' })]);
    history.pushState(null, '', '/account/7');
    instance.signals.routeChanged();
    history.pushState(null, '', '/pricing'); // back, and not reported again
    instance.signals.routeChanged();
    window.dispatchEvent(new Event('pagehide'));
    expect(summaries()).toHaveLength(1);
  });

  test('page signals: started late, on another page than the one opened, is not the landing view', async () => {
    Object.defineProperty(performance, 'getEntriesByType', { configurable: true, value: (type: string) => (type === 'navigation' ? [{ name: 'https://shop.example/opened' }] : []) });
    try {
      history.replaceState(null, '', '/checkout');
      await start(ON);
      window.dispatchEvent(new Event('pagehide'));
      expect(summaries()).toEqual([expect.objectContaining({ path: '/checkout', nav: 'route' })]);
    } finally {
      delete (performance as any).getEntriesByType;
    }
  });

  test('page signals: one summary with this visitor and session, not an event', async () => {
    await start(ON);
    const before = events.length;
    window.dispatchEvent(new Event('pagehide'));
    expect(summaries()).toEqual([expect.objectContaining({ w: 'ws-experiments', v: instance.getAnonymousId(), s: instance.getSessionId(), path: '/', nav: 'load' })]);
    expect(events).toHaveLength(before);
  });

  test('page signals: a logout ends the page view; the next visitor has their own', async () => {
    await start(ON);
    const before = [instance.getAnonymousId(), instance.getSessionId()];
    instance.reset();
    window.dispatchEvent(new Event('pagehide'));
    const after = [instance.getAnonymousId(), instance.getSessionId()];
    expect(after[0]).not.toBe(before[0]);
    expect(summaries().map((b) => [b.v, b.s])).toEqual([before, after]);
  });

  test('page signals: a cleaned query keeps the landing view; a yes after a no starts from then', async () => {
    history.replaceState(null, '', '/?utm_source=x');
    create(ON);
    history.replaceState(null, '', '/');
    await instance.ready();
    await settle();
    window.dispatchEvent(new Event('pagehide'));
    expect(summaries()[0].nav).toBe('load');
    instance.setConsent({ analytics: false, marketing: false });
    instance.setConsent({ analytics: true, marketing: true });
    window.dispatchEvent(new Event('pagehide'));
    expect(summaries()[1]).toMatchObject({ nav: 'route', n: 1 });
  });

  test('a version that is not known yet is not recorded, and does not block the real one', async () => {
    await start(ON);
    instance.experiment('hero', undefined);
    instance.experiment('hero', null);
    instance.experiment('hero', 'b');
    instance.experiment('price', 2);
    expect(views()).toEqual([{ experiment: 'hero', variant: 'b', source: 'call' }, { experiment: 'price', variant: '2', source: 'call' }]);
  });

  test('a crafted link names at most ten versions', async () => {
    history.replaceState(null, '', `/?${Array.from({ length: 200 }, (_, i) => `dl_exp=e${i}.a`).join('&')}`);
    await start(ON);
    expect(views()).toHaveLength(MAX_PAGE_EXPERIMENTS);
  });

  test.each([['100'], [true], [null], [NaN]])('a sample rate that is not a number (%p) measures nobody', async (sampleRate) => {
    await start({ page_signals: { sampleRate } });
    expect(instance.signals).toBeNull();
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
