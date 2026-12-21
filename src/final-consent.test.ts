/**
 * consent_tools: a banner refusal of analytics and marketing leaves one minimal record
 * on the server, only when DATALYR already has data from this browser, and nothing else.
 */
export {}; // module scope

jest.setTimeout(30_000); // a page left behind by a timed-out test would send into the next one

type SdkModule = typeof import('./index');

function loadSdk(): SdkModule {
  let sdk!: SdkModule;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sdk = require('./index') as SdkModule;
  });
  return sdk;
}

const ENDPOINT = 'https://ingest.example.test';
const WAITING = 'dl_dl_final_consent';
const JOURNEY = 'dl_dl_journey';
const GRANTED = ',C0001,C0002,C0004,';
const REFUSED = ',C0001,';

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

  const ok = async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => ({}), text: async () => '' });
  const status = (code: number) => async () => ({ ...(await ok()), ok: false, status: code });
  const names = () => requests.flatMap((r) => r.body.events.map((e: any) => e.event_name));
  const finals = () => requests.filter((r) => r.body.events.some((e: any) => e.event_name === '$consent_declined'));
  const waiting = () => JSON.parse(localStorage.getItem(WAITING) ?? 'null');

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    requests = [];
    answer = ok;
    banner(true);
  });

  afterEach(() => {
    closePage();
    global.fetch = originalFetch;
    for (const key of ['OptanonActiveGroups', 'OneTrust', 'datalyr']) delete (window as any)[key];
    delete (navigator as any).globalPrivacyControl;
    localStorage.clear();
    for (const cookie of document.cookie.split('; ')) document.cookie = `${cookie.split('=')[0]}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
    jest.restoreAllMocks();
  });

  /** A closed page sends nothing more; here its retries and delayed drain would run into the next one. */
  function closePage(): void {
    const queue = instance?.queue;
    queue?.stop();
    instance?.destroy();
    queue?.setEnabled(false);
    instance = undefined;
  }

  async function openPage(groups: string, remote: Record<string, unknown> = { consent_tools: true }, extra: Record<string, unknown> = {}): Promise<void> {
    closePage();
    (window as any).OptanonActiveGroups = groups;
    global.fetch = jest.fn(async (url: string, init: RequestInit) => {
      if (String(url).includes('/container-scripts')) {
        return { ok: true, status: 200, json: async () => ({ scripts: [], pixels: {}, config: remote }) };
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

  const visitedBefore = () => localStorage.setItem(JOURNEY, JSON.stringify([{ timestamp: 1, sessionId: 'old' }]));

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
    expect(Object.keys(body).sort()).toEqual(['batchId', 'events', 'timestamp']);
    expect(body.events).toEqual([{
      workspace_id: 'ws-final-consent',
      event_id: expect.any(String),
      event_name: '$consent_declined',
      event_data: { consent_detected: { analytics: false, marketing: false, source: 'onetrust' } },
      source: 'web',
      timestamp: expect.any(String),
      distinct_id: visitor,
      anonymous_id: visitor,
      visitor_id: visitor,
      canonical_id: visitor,
      sdk_version: expect.any(String),
      sdk_name: 'datalyr-web-sdk',
      schema_version: 1,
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

  test('switch off, or remembered but off now: nothing is sent', async () => {
    visitedBefore();
    await openPage(REFUSED, { consent_tools: false });
    await choose(REFUSED);
    expect(finals()).toHaveLength(0);
    localStorage.setItem('dl_dl_consent_tools', JSON.stringify({ v: 1, ws: 'ws-final-consent', at: Date.now() }));
    await openPage(REFUSED, { consent_tools: false });
    expect(finals()).toHaveLength(0);
  });

  test('analytics refused but marketing allowed: nothing is sent', async () => {
    visitedBefore();
    await openPage(',C0001,C0004,');
    expect(requests).toHaveLength(0);
  });

  test.each([
    ['opt-out', () => instance.optOut()],
    ['setConsent()', () => instance.setConsent({ analytics: false, marketing: false })],
    ['Global Privacy Control', () => { (navigator as any).globalPrivacyControl = true; }],
  ])('a stronger "no" decides (%s): nothing is sent', async (_name, decline) => {
    visitedBefore();
    await openPage(GRANTED, undefined, { respectGlobalPrivacyControl: true });
    await instance.flush();
    decline();
    requests = [];
    await choose(REFUSED);
    expect(requests).toHaveLength(0);
  });

  test('an automated browser that browser_bot_drop drops: nothing is sent', async () => {
    visitedBefore();
    Object.defineProperty(navigator, 'webdriver', { value: true, configurable: true });
    try {
      await openPage(REFUSED, { consent_tools: true, browser_bot_drop: true });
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

  test('an unconfirmed refusal is dropped when the visitor accepts, opts out, or the switch goes off', async () => {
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
    instance.optOut();
    expect(waiting()).toBeNull();
    instance.optIn();
    await lost();
    await openPage(REFUSED, { consent_tools: false });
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
});
