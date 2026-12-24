/**
 * consent_tools off (ingest leaves the key out, the other script switches are on):
 * a consent banner on the page changes nothing. Each banner state is compared, event
 * by event and key by key, with the same visit on a page without any banner.
 */
export {}; // module scope

const WS = 'ws-consent-off';
const OTHERS = {
  fast_first_pageview: true, extra_link_signals: true, browser_bot_drop: true,
  meta_pixel_watch: true, browser_send_log: true, first_party_modules: true,
};
const DENIED = { ad_storage: 'denied', analytics_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' };
const GRANTED = { ad_storage: 'granted', analytics_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted' };
const ID = 'anon_11111111-1111-4111-8111-111111111111';
const GLOBALS = ['fbq', '_fbq', 'datalyr', 'dataLayer', 'OptanonActiveGroups', 'OneTrust', 'Cookiebot', 'UC_UI', 'getCkyConsent', 'Didomi', 'didomiOnReady', 'didomiEventListeners'];

function gtag(..._args: unknown[]): void {
  // eslint-disable-next-line prefer-rest-params
  (window as any).dataLayer.push(arguments);
}
const fire = (target: EventTarget, name: string, detail?: unknown) => { target.dispatchEvent(new CustomEvent(name, { detail })); };

/** Each tool: its page API in a given state, and its change event. */
const tools: Record<string, (yes: boolean, answered: boolean, event: boolean) => void> = {
  onetrust: (yes, answered, event) => {
    (window as any).OneTrust = { IsAlertBoxClosed: () => answered };
    (window as any).OptanonActiveGroups = yes ? ',C0001,C0002,C0004,' : ',C0001,';
    if (event) { fire(window, 'OneTrustGroupsUpdated'); fire(window, 'OTConsentApplied'); }
  },
  cookiebot: (yes, answered, event) => {
    (window as any).Cookiebot = { hasResponse: answered, consent: { statistics: yes, marketing: yes } };
    if (event) fire(window, yes ? 'CookiebotOnAccept' : 'CookiebotOnDecline');
  },
  usercentrics: (yes, answered, event) => {
    const consent = { status: yes, history: [{ type: answered ? 'explicit' : 'implicit', status: yes }] };
    (window as any).UC_UI = {
      isInitialized: () => true, isConsentRequired: () => !answered,
      getServicesBaseInfo: () => [{ categorySlug: 'statistics', consent }, { categorySlug: 'marketing', consent }],
    };
    if (event) fire(window, 'UC_UI_CMP_EVENT', { type: yes ? 'ACCEPT_ALL' : 'DENY_ALL' });
  },
  cookieyes: (yes, answered, event) => {
    (window as any).getCkyConsent = () => ({ isUserActionCompleted: answered, categories: { analytics: yes, advertisement: yes } });
    if (event) fire(document, 'cookieyes_consent_update', yes ? { accepted: ['analytics'], rejected: [] } : { accepted: [], rejected: ['analytics', 'advertisement'] });
  },
  didomi: (yes, answered, event) => {
    (window as any).Didomi = { isReady: () => true, getUserConsentStatusForPurpose: () => (answered ? yes : undefined), shouldConsentBeCollected: () => !answered };
    if (event) for (const l of (window as any).didomiEventListeners ?? []) l.listener();
  },
  google_consent_mode: (yes, answered) => gtag('consent', answered ? 'update' : 'default', yes ? GRANTED : DENIED),
};

type Step = [yes: boolean, answered: boolean];
const visits: Record<string, [before: Step, during: Step | null]> = {
  'never answers': [[false, false], null],
  'accepts on the page': [[false, false], [true, true]],
  'refuses on the page': [[false, false], [false, true]],
  'refused earlier': [[false, true], null],
  'accepted earlier': [[true, true], null],
  'takes a yes back': [[true, true], [false, true]],
};

jest.setTimeout(30000);

const originalFetch = global.fetch;
let instance: any;

function clean(): void {
  instance?.destroy();
  instance = undefined;
  for (const key of GLOBALS) delete (window as any)[key];
  document.head.innerHTML = '';
  document.cookie.split(';').forEach((c) => { document.cookie = `${c.split('=')[0].trim()}=; max-age=0; path=/`; });
  localStorage.clear();
  sessionStorage.clear();
}
async function settle(): Promise<void> {
  for (let i = 0; i < 30; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

/** One visit by a returning visitor: what was sent, what is stored, what the Meta pixel got. Ids and times removed. */
async function visit(tool?: string, steps: [Step, Step | null] = [[false, false], null], remembered = false): Promise<any> {
  clean();
  const sent: any[] = [];
  global.fetch = jest.fn(async (url: string, init?: any) => {
    if (String(url).includes('/container-scripts')) {
      return { ok: true, status: 200, json: async () => ({ scripts: [], pixels: { meta: { enabled: true, pixel_id: '1000000000000001' } }, config: { autoIdentify: true, ...OTHERS } }) };
    }
    if (init?.body) sent.push(...(JSON.parse(init.body).batch ?? JSON.parse(init.body).events ?? []));
    return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
  }) as unknown as typeof fetch;
  const fbq = jest.fn();
  (window as any).fbq = fbq;
  (window as any).dataLayer = [];
  window.history.replaceState(null, '', '/landing?utm_source=newsletter&utm_campaign=spring&fbclid=click1');
  const touch = { source: 'google', medium: 'cpc', campaign: 'first', timestamp: 1700000000000, captured_at: Date.now(), expires_at: Date.now() + 1e9 };
  for (const key of ['dl_dl_first_touch', 'dl_dl_last_touch']) localStorage.setItem(key, JSON.stringify(touch));
  localStorage.setItem('dl_dl_journey', JSON.stringify([touch]));
  localStorage.setItem('dl_dl_anonymous_id', ID);
  localStorage.setItem('dl_dl_user_id', 'acct_1');
  localStorage.setItem('dl_dl_seen_twclid', JSON.stringify({ v: 'tw1', expires_at: Date.now() + 1e9 }));
  if (remembered) localStorage.setItem('dl_dl_consent_tools', JSON.stringify({ v: 1, ws: WS, at: Date.now() }));

  if (tool) tools[tool](...steps[0], false);
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    instance = require('../src/index').createDatalyrInstance();
  });
  instance.init({
    workspaceId: WS, enableFingerprinting: false, enablePerformanceTracking: false, trackPageViews: true, trackSPA: true,
    stripeCheckoutSessions: false, inAppHandoff: false, maxRetries: 0, flushInterval: 10 * 60 * 1000,
  });
  instance.identify('acct_1', { plan: 'pro' });
  instance.track('early', { n: 1 });
  instance.track('purchase', { value: 49, currency: 'USD', order_id: 'o1' });
  await instance.ready();
  await settle();
  if (tool && steps[1]) tools[tool](...steps[1], true);
  instance.track('later', { n: 2 });
  window.history.pushState(null, '', '/pricing?gclid=g2');
  await settle();
  instance.screen('Done');
  instance.group('g1');
  for (let i = 0; i < 10 && instance.getQueueStats().queued > 0; i++) { await instance.flush(); await settle(); }

  const plain = (value: unknown) => JSON.stringify(value)
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => (ID.includes(id) ? id : '<id>'))
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
    .replace(/fb\.1\.\d+\.\d+/g, '<fbp>')
    .replace(/(duration\\?"|time_since_session_start\\?"):\d+/g, '$1:0')
    .replace(/account:[0-9a-f]{1,8}/g, 'account:<salted>')
    .replace(/\b1[6-9]\d{11}\b/g, '0');
  const stored = Object.keys(localStorage).sort().map((key) => [key, /_traits|_pii/.test(key) ? '<encrypted>' : localStorage.getItem(key)]);
  const result = {
    sent: sent.map((event) => JSON.parse(plain(event))),
    stored: JSON.parse(plain(stored)),
    cookies: plain(document.cookie.split('; ').sort()),
    pixel: JSON.parse(plain(fbq.mock.calls)),
  };
  return result;
}

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  clean();
  global.fetch = originalFetch;
  window.history.replaceState(null, '', '/');
  jest.restoreAllMocks();
});

const names = (result: any) => result.sent.map((e: any) => e.event_name).sort();
const ALL = ['$group', '$identify', 'early', 'later', 'pageview', 'pageview', 'pageview', 'purchase'];

describe.each(Object.keys(tools))('consent_tools off, %s on the page', (tool) => {
  test.each(Object.entries(visits))('the visitor %s: same events, pixels, storage and cookies as without a banner', async (_name, steps) => {
    const plain = await visit();
    expect(names(plain)).toEqual(ALL);
    const result = await visit(tool, steps);
    expect(instance.heldCalls).toHaveLength(0);
    expect(result).toEqual(plain);
  });
});

describe.each(Object.keys(tools))('the switch is remembered as on and the config now says off, %s on the page', (tool) => {
  test.each(Object.entries(visits))('the visitor %s: nothing lost, nothing erased', async (_name, steps) => {
    const plain = await visit();
    const result = await visit(tool, steps, true);
    expect(names(result)).toEqual(ALL);
    // Sent before the config: an accepted banner may still be named, never a no or a question.
    expect(JSON.stringify(result.sent)).not.toMatch(/"pending":true|"(analytics|marketing)":false/);
    expect(result.stored.map(([key]: string[]) => key)).toEqual(plain.stored.map(([key]: string[]) => key));
    const pixel = (of: any, name: string) => of.pixel.filter((c: any) => c[0] === 'trackSingle' && c[2] === name).length;
    expect(pixel(result, 'PageView')).toBe(pixel(plain, 'PageView'));
    // Made before the pixels were set up: the pixel gets it only if it had to wait. With the server's event id, so counted once.
    expect(pixel(result, 'Purchase')).toBeLessThanOrEqual(1);
    for (const event of result.sent) expect(event).toMatchObject({ anonymous_id: ID, user_id: 'acct_1' });
    expect(result.sent.find((e: any) => e.event_name === 'purchase').event_data.fbclid).toBe('click1');
  });
});
