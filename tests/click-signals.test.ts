/**
 * App-store click signals (remote flag `app_click_signals`, default off).
 *
 * Off: `$app_download_click` carries exactly the properties it always did, no
 * extra request is made and nothing waits. On: device signals are added, and
 * the IPv4 token when an echo URL is configured; the redirect waits at most
 * 800 ms for it.
 */
import { sanitizeEventData } from '../src/utils';
import {
  appClickSignalsEnabled,
  collectClickSignals,
  fetchIpV4Token,
  ipEchoUrl,
  validIpV4Token,
  IP_ECHO_TIMEOUT_MS,
} from '../src/click-signals';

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

const TOKEN = 'v1.eyJpcCI6IjE5OC41MS4xMDAuNyJ9.c2lnbmF0dXJl';
const ECHO = 'https://v4.echo.example/attribution/ip-echo';
const STORE = 'https://apps.apple.com/app/id000000000';

describe('click-signals helpers', () => {
  test('the flag is on only for exactly true', () => {
    expect(appClickSignalsEnabled(undefined)).toBe(false);
    expect(appClickSignalsEnabled(null)).toBe(false);
    expect(appClickSignalsEnabled({})).toBe(false);
    expect(appClickSignalsEnabled({ app_click_signals: false })).toBe(false);
    expect(appClickSignalsEnabled({ app_click_signals: 'true' as unknown as boolean })).toBe(false);
    expect(appClickSignalsEnabled({ app_click_signals: true })).toBe(true);
  });

  test('echo URL: init wins, https only, none means null', () => {
    expect(ipEchoUrl(undefined, {})).toBeNull();
    expect(ipEchoUrl('', { app_click_signals_echo_url: '' })).toBeNull();
    expect(ipEchoUrl(undefined, { app_click_signals_echo_url: ECHO })).toBe(ECHO);
    expect(ipEchoUrl('https://init.example/echo', { app_click_signals_echo_url: ECHO })).toBe('https://init.example/echo');
    expect(ipEchoUrl('http://insecure.example/echo', undefined)).toBeNull();
    expect(ipEchoUrl('not a url', undefined)).toBeNull();
  });

  test('collects screen, pixel ratio, timezone and languages', () => {
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 3 });
    Object.defineProperty(window.screen, 'width', { configurable: true, value: 390 });
    Object.defineProperty(window.screen, 'height', { configurable: true, value: 844 });
    Object.defineProperty(navigator, 'languages', { configurable: true, value: ['en-US', 'en', 'de', 'fr'] });
    const signals = collectClickSignals();
    expect(signals.screen_w).toBe(390);
    expect(signals.screen_h).toBe(844);
    expect(signals.dpr).toBe(3);
    expect(typeof signals.tz).toBe('string');
    expect(signals.tz_offset_min).toBe(-new Date().getTimezoneOffset() || 0);
    expect(signals.language).toBe(navigator.language);
    expect(signals.languages).toEqual(['en-US', 'en', 'de']);
  });

  test('token: v4 family and the signed shape only', () => {
    expect(validIpV4Token({ family: 'v4', token: TOKEN })).toBe(TOKEN);
    expect(validIpV4Token({ family: 'v6', token: TOKEN })).toBeNull();
    expect(validIpV4Token({ family: 'v4', token: '198.51.100.7' })).toBeNull();
    expect(validIpV4Token({ family: 'v4', token: `v1.${'a'.repeat(600)}.b` })).toBeNull();
    expect(validIpV4Token(null)).toBeNull();
  });

  test('sanitizer keeps ip_v4_token only in the signed shape; other token keys still dropped', () => {
    expect(sanitizeEventData({ ip_v4_token: TOKEN })).toEqual({ ip_v4_token: TOKEN });
    expect(sanitizeEventData({ ip_v4_token: 'plain-secret' })).toEqual({});
    expect(sanitizeEventData({ token: TOKEN, access_token: TOKEN, my_token: TOKEN })).toEqual({});
  });

  test('fetch: returns the token, null on error status or rejection', async () => {
    const ok = jest.fn(async () => ({ ok: true, json: async () => ({ family: 'v4', token: TOKEN }) }));
    await expect(fetchIpV4Token(ECHO, 800, ok as unknown as typeof fetch)).resolves.toBe(TOKEN);
    expect(ok).toHaveBeenCalledWith(ECHO, expect.objectContaining({ method: 'GET', credentials: 'omit' }));
    const notFound = jest.fn(async () => ({ ok: false, status: 404, json: async () => ({}) }));
    await expect(fetchIpV4Token(ECHO, 800, notFound as unknown as typeof fetch)).resolves.toBeNull();
    const fails = jest.fn(async () => { throw new TypeError('CORS'); });
    await expect(fetchIpV4Token(ECHO, 800, fails as unknown as typeof fetch)).resolves.toBeNull();
    await expect(fetchIpV4Token(ECHO, 800, undefined)).resolves.toBeNull();
  });

  test('fetch: gives up at the cap and aborts the request', async () => {
    jest.useFakeTimers();
    try {
      let signal: AbortSignal | undefined;
      const hangs = jest.fn((_url: string, init: RequestInit) => {
        signal = init.signal as AbortSignal;
        return new Promise(() => undefined);
      });
      let result: string | null | 'pending' = 'pending';
      fetchIpV4Token(ECHO, IP_ECHO_TIMEOUT_MS, hangs as unknown as typeof fetch).then((v) => { result = v; });
      await jest.advanceTimersByTimeAsync(IP_ECHO_TIMEOUT_MS - 1);
      expect(result).toBe('pending');
      await jest.advanceTimersByTimeAsync(1);
      expect(result).toBeNull();
      expect(signal?.aborted).toBe(true);
      expect(IP_ECHO_TIMEOUT_MS).toBeLessThanOrEqual(800);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('trackAppDownloadClick with click signals', () => {
  const originalFetch = global.fetch;
  let instance: any;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    fetchMock = jest.fn(async (url: string) => {
      if (String(url).startsWith(ECHO)) return { ok: true, status: 200, json: async () => ({ family: 'v4', token: TOKEN }) };
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    instance?.destroy();
    instance = undefined;
    global.fetch = originalFetch;
    delete (window as any).datalyr;
    localStorage.clear();
    jest.restoreAllMocks();
  });

  async function boot(remote: Record<string, unknown> | undefined, config: Record<string, unknown> = {}) {
    const sdk = loadSdk();
    instance = sdk.createDatalyrInstance();
    instance.init({
      workspaceId: 'ws-click-signals',
      enablePerformanceTracking: false,
      enableContainer: false,
      trackPageViews: false,
      trackSPA: false,
      stripePaymentLinks: false,
      stripeCheckoutSessions: false,
      inAppHandoff: false,
      ...config,
    });
    await instance.ready();
    // Stand-in for the container: only the remote config is read here.
    instance.container = { getRemoteConfig: () => remote, cleanupAllIframes: () => undefined };
    jest.spyOn(instance.queue, 'forceFlush').mockResolvedValue(undefined);
    const enqueue = jest.spyOn(instance.queue, 'enqueue');
    fetchMock.mockClear();
    return enqueue;
  }

  function clickRow(enqueue: jest.SpyInstance): Record<string, unknown> | undefined {
    const call = enqueue.mock.calls.find((c: any[]) => c[0].event_name === '$app_download_click');
    return call?.[0].event_data;
  }

  const echoCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith(ECHO));

  test.each([
    ['no remote config', undefined],
    ['flag absent', {}],
    ['flag false', { app_click_signals: false }],
  ])('off (%s): same properties as before, no echo request', async (_label, remote) => {
    const enqueue = await boot(remote as Record<string, unknown> | undefined, { clickSignalsEchoUrl: ECHO });
    await instance.trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: STORE });
    const row = clickRow(enqueue)!;
    expect(row.target_platform).toBe('ios');
    expect(row.app_store_url).toBe(STORE);
    expect(row).not.toHaveProperty('click_signals');
    expect(row).not.toHaveProperty('ip_v4_token');
    expect(echoCalls()).toHaveLength(0);
  });

  test('off: the event is recorded before any await (no added delay)', async () => {
    const enqueue = await boot({ app_click_signals: false }, { clickSignalsEchoUrl: ECHO });
    const pending = instance.trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: STORE });
    expect(clickRow(enqueue)).toBeDefined();
    await pending;
  });

  test('on, no echo URL: signals added, no request, no wait', async () => {
    const enqueue = await boot({ app_click_signals: true });
    const pending = instance.trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: STORE });
    const row = clickRow(enqueue)!;
    expect(row.click_signals).toEqual(expect.objectContaining({ tz: expect.any(String) }));
    expect(row).not.toHaveProperty('ip_v4_token');
    expect(echoCalls()).toHaveLength(0);
    await pending;
  });

  test('on, echo URL from the server config: token added', async () => {
    const enqueue = await boot({ app_click_signals: true, app_click_signals_echo_url: ECHO });
    await instance.trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: STORE });
    const row = clickRow(enqueue)!;
    expect(row.ip_v4_token).toBe(TOKEN);
    expect(row.click_signals).toBeDefined();
    expect(echoCalls()).toHaveLength(1);
  });

  test('on, echo fails: event still sent without a token and the redirect still runs', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (String(url).startsWith(ECHO)) throw new TypeError('blocked');
      return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
    });
    const enqueue = await boot({ app_click_signals: true }, { clickSignalsEchoUrl: ECHO });
    await expect(instance.trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: STORE })).resolves.toBeUndefined();
    const row = clickRow(enqueue)!;
    expect(row).not.toHaveProperty('ip_v4_token');
    expect(row.click_signals).toBeDefined();
    expect(instance.queue.forceFlush).toHaveBeenCalled();
  });

  test('on, echo hangs: the click goes on after 800 ms', async () => {
    const enqueue = await boot({ app_click_signals: true }, { clickSignalsEchoUrl: ECHO });
    fetchMock.mockImplementation(() => new Promise(() => undefined));
    jest.useFakeTimers();
    try {
      let done = false;
      instance.trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: STORE }).then(() => { done = true; });
      await jest.advanceTimersByTimeAsync(IP_ECHO_TIMEOUT_MS - 1);
      expect(clickRow(enqueue)).toBeUndefined();
      await jest.advanceTimersByTimeAsync(1);
      for (let i = 0; i < 5; i++) await Promise.resolve();
      expect(clickRow(enqueue)).toBeDefined();
      expect(clickRow(enqueue)).not.toHaveProperty('ip_v4_token');
      expect(done).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test('on, privacyMode strict: nothing added, no request', async () => {
    const enqueue = await boot({ app_click_signals: true }, { clickSignalsEchoUrl: ECHO, privacyMode: 'strict' });
    await instance.trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: STORE });
    const row = clickRow(enqueue);
    if (row) {
      expect(row).not.toHaveProperty('click_signals');
      expect(row).not.toHaveProperty('ip_v4_token');
    }
    expect(echoCalls()).toHaveLength(0);
  });

  test('on, enableFingerprinting false: same properties as before, no request', async () => {
    const enqueue = await boot({ app_click_signals: true }, { clickSignalsEchoUrl: ECHO, enableFingerprinting: false });
    const pending = instance.trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: STORE });
    const row = clickRow(enqueue)!;
    expect(row.target_platform).toBe('ios');
    expect(row.app_store_url).toBe(STORE);
    expect(row).not.toHaveProperty('click_signals');
    expect(row).not.toHaveProperty('ip_v4_token');
    await pending;
    expect(echoCalls()).toHaveLength(0);
  });

  test('on, analytics consent withdrawn: nothing sent, no request', async () => {
    const enqueue = await boot({ app_click_signals: true }, { clickSignalsEchoUrl: ECHO });
    instance.setConsent({ analytics: false });
    await instance.trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: STORE });
    expect(clickRow(enqueue)).toBeUndefined();
    expect(echoCalls()).toHaveLength(0);
  });
});
