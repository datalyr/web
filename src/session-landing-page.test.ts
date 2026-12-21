// sessionLandingPage (init option, default off): events carry `landing_page`, the first
// page tracked in the session. Off: no property and nothing kept.
export {};

type SdkModule = typeof import('./index');

const MIN = 60000;
const SESSION_KEY = 'dl_dl_session_data';
const live: any[] = [];

function go(path: string) {
  window.history.pushState({}, '', path);
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** One page load: a fresh copy of the module over the storage the last page left. */
async function load(extra: Record<string, unknown> = {}, before?: (sdk: any) => void) {
  while (live.length) live.pop().destroy();
  let mod!: SdkModule;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    mod = require('./index') as SdkModule;
  });
  const sdk: any = mod.createDatalyrInstance();
  live.push(sdk);
  before?.(sdk);
  sdk.init({
    workspaceId: 'ws-landing',
    enableContainer: false,
    enableFingerprinting: false,
    enablePerformanceTracking: false,
    trackPageViews: false,
    trackSPA: false,
    stripePaymentLinks: false,
    stripeCheckoutSessions: false,
    inAppHandoff: false,
    ...extra,
  });
  await sdk.ready();
  return sdk;
}

const ON = { sessionLandingPage: true };

function eventData(sdk: any, name = 'click'): any {
  const enqueue = jest.spyOn(sdk.queue, 'enqueue');
  sdk.track(name);
  const sent = enqueue.mock.calls.map((c: any[]) => c[0]).filter((p: any) => p.event_name === name).pop();
  enqueue.mockRestore();
  return sent && JSON.parse(JSON.stringify(sent.event_data));
}

const storedLanding = () => JSON.parse(localStorage.getItem(SESSION_KEY) ?? '{}').landingPage;

describe('sessionLandingPage', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' })) as any;
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    go('/');
  });

  afterEach(() => {
    while (live.length) live.pop().destroy();
    for (const key of ['Shopify', 'datalyr', 'OptanonActiveGroups', 'OneTrust']) delete (window as any)[key];
    jest.restoreAllMocks();
  });

  test('off (default or false): no landing_page, and nothing kept', async () => {
    for (const extra of [{}, { sessionLandingPage: false }]) {
      localStorage.clear();
      go('/a?utm_source=x');
      const sdk = await load(extra);
      const data = eventData(sdk);
      expect(data).not.toHaveProperty('landing_page');
      expect(data.landingPage).toBe(data.url); // as before: the current page
      expect(localStorage.getItem(SESSION_KEY)).not.toBeNull();
      expect(JSON.parse(localStorage.getItem(SESSION_KEY)!)).not.toHaveProperty('landingPage');
    }
  });

  test('on: the first page, on that page and on later page loads and route changes', async () => {
    go('/a?utm_source=x');
    let sdk = await load(ON);
    expect(eventData(sdk).landing_page).toBe('http://localhost/a?utm_source=x');

    go('/b'); // route change
    expect(eventData(sdk)).toMatchObject({ url: 'http://localhost/b', landing_page: 'http://localhost/a?utm_source=x' });

    go('/checkout'); // new page load
    sdk = await load(ON);
    expect(eventData(sdk)).toMatchObject({ path: '/checkout', landing_page: 'http://localhost/a?utm_source=x' });
  });

  test('taken as the page loads, before a router cleans the URL', async () => {
    go('/a?utm_source=x');
    const loading = load(ON);
    go('/a');
    const sdk = await loading;
    expect(eventData(sdk)).toMatchObject({ url: 'http://localhost/a', landing_page: 'http://localhost/a?utm_source=x' });
  });

  test('a new session starts from its own first page', async () => {
    go('/a');
    const sdk = await load(ON);
    expect(eventData(sdk).landing_page).toBe('http://localhost/a');
    go('/b');
    const now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now + 31 * MIN);
    expect(eventData(sdk).landing_page).toBe('http://localhost/b');
    go('/c');
    expect(eventData(sdk).landing_page).toBe('http://localhost/b');
    sdk.reset();
    expect(eventData(sdk).landing_page).toBe('http://localhost/c');
  });

  test('a session that was open before the option: left out, not guessed', async () => {
    go('/a');
    await load();
    go('/b');
    const sdk = await load(ON);
    expect(eventData(sdk)).not.toHaveProperty('landing_page');
  });

  test('secrets in the URL are redacted, as in url', async () => {
    go('/a?token=s3cret&utm_source=x');
    const sdk = await load(ON);
    const data = eventData(sdk);
    expect(data.landing_page).toBe(data.url);
    expect(data.landing_page).not.toContain('s3cret');
    expect(localStorage.getItem(SESSION_KEY)).not.toContain('s3cret');
  });

  test("the site's own landing_page wins", async () => {
    const sdk = await load(ON);
    const enqueue = jest.spyOn(sdk.queue, 'enqueue');
    sdk.track('lead', { landing_page: 'mine' });
    expect((enqueue.mock.calls[0][0] as any).event_data.landing_page).toBe('mine');
  });

  test('ads refused: no click ids in it, on events or in storage', async () => {
    go('/a?fbclid=CLICK&utm_source=x');
    const sdk = await load(ON);
    expect(eventData(sdk).landing_page).toContain('fbclid=CLICK');
    sdk.setConsent({ analytics: true, marketing: false });
    expect(storedLanding()).toBe('http://localhost/a?utm_source=x'); // at once, not with the next event
    expect(eventData(sdk).landing_page).toBe('http://localhost/a?utm_source=x');
    expect(storedLanding()).toBe('http://localhost/a?utm_source=x');
  });

  test('optOut and an analytics refusal erase it; a later yes in the session does not guess', async () => {
    for (const refuse of [
      (sdk: any) => { sdk.optOut(); return () => sdk.optIn(); },
      (sdk: any) => { sdk.setConsent({ analytics: false }); return () => sdk.setConsent({ analytics: true }); },
    ]) {
      localStorage.clear();
      go('/a');
      const sdk = await load(ON);
      expect(storedLanding()).toBe('http://localhost/a');
      const allow = refuse(sdk);
      expect(storedLanding()).toBeNull();
      expect(eventData(sdk)).toBeUndefined();
      allow();
      go('/b');
      expect(eventData(sdk)).not.toHaveProperty('landing_page');
    }
  });

  test('refused before init on a later page: erased', async () => {
    go('/a');
    await load(ON);
    expect(storedLanding()).toBe('http://localhost/a');
    await load(ON, (sdk) => sdk.setConsent({ analytics: false }));
    expect(storedLanding()).toBeNull();
  });

  test('refused before anything was tracked, then a yes: the first page tracked', async () => {
    go('/a');
    const sdk = await load(ON, (i) => i.setConsent({ analytics: false }));
    expect(storedLanding()).toBe('');
    go('/b');
    sdk.setConsent({ analytics: true });
    expect(eventData(sdk).landing_page).toBe('http://localhost/b');
  });

  test('Shopify: a decline erases it, ads only takes the click ids out, still loading keeps it', async () => {
    const answer = { analytics: true, marketing: true };
    const privacy = { analyticsProcessingAllowed: () => answer.analytics, marketingAllowed: () => answer.marketing };
    const decide = () => document.dispatchEvent(new Event('visitorConsentCollected'));
    go('/a?fbclid=CLICK&utm_source=x');
    (window as any).Shopify = { customerPrivacy: privacy };
    await load(ON);
    expect(storedLanding()).toContain('fbclid=CLICK');

    (window as any).Shopify = {}; // the next page, before the privacy API is there
    await load(ON);
    expect(storedLanding()).toContain('fbclid=CLICK');

    (window as any).Shopify = { customerPrivacy: privacy };
    await load(ON);
    answer.marketing = false;
    decide();
    expect(storedLanding()).toBe('http://localhost/a?utm_source=x');
    answer.analytics = false;
    decide();
    expect(storedLanding()).toBeNull();
  });

  test('an unanswered banner: nothing kept until the yes, then the page the visitor was on', async () => {
    go('/a?utm_source=x');
    let closed = false;
    (window as any).OptanonActiveGroups = ',C0001,';
    (window as any).OneTrust = { IsAlertBoxClosed: () => closed, GetDomainData: () => ({ ShowAlertNotice: true }) };
    localStorage.setItem('dl_dl_consent_tools', JSON.stringify({ v: 1, ws: 'ws-landing', at: Date.now() }));
    global.fetch = jest.fn(async (url: string) => ({
      ok: true, status: 200, text: async () => '',
      json: async () => (String(url).includes('/container-scripts')
        ? { scripts: [], pixels: {}, config: { consent_tools: true } } : {}),
    })) as any;
    const sdk = await load({ ...ON, enableContainer: true, trackPageViews: true });
    const enqueue = jest.spyOn(sdk.queue, 'enqueue');
    await settle();
    expect(storedLanding()).toBe('');

    go('/b');
    closed = true;
    (window as any).OptanonActiveGroups = ',C0001,C0002,C0004,';
    window.dispatchEvent(new Event('OneTrustGroupsUpdated'));
    await settle();
    const pageview = enqueue.mock.calls.map((c: any[]) => c[0]).find((p: any) => p.event_name === 'pageview') as any;
    expect(pageview.event_data.landing_page).toBe('http://localhost/a?utm_source=x');
    expect(eventData(sdk)).toMatchObject({ url: 'http://localhost/b', landing_page: 'http://localhost/a?utm_source=x' });
  });
});
