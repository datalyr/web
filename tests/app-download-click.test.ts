/**
 * trackAppDownloadClick is a site's "Get the app" button: whatever happens to the
 * event, the visitor must reach the store, and soon.
 */

export {};

const PLAY = 'https://play.google.com/store/apps/details?id=com.example.app';

describe('trackAppDownloadClick', () => {
  const originalFetch = global.fetch;
  let instance: any;

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' })) as unknown as typeof fetch;
    window.location.hash = '';
  });

  afterEach(() => {
    jest.useRealTimers();
    instance?.destroy();
    instance = undefined;
    global.fetch = originalFetch;
    delete (window as any).datalyr;
    delete (navigator as any).globalPrivacyControl;
    localStorage.clear();
    for (const pair of document.cookie.split(';')) document.cookie = `${pair.split('=')[0].trim()}=; path=/; max-age=0`;
    jest.restoreAllMocks();
  });

  function create(): any {
    jest.isolateModules(() => { instance = require('../src/index').createDatalyrInstance(); });
    return instance;
  }

  async function boot(): Promise<void> {
    create().init({
      workspaceId: 'ws-app-download',
      enablePerformanceTracking: false,
      enableContainer: false,
      trackPageViews: false,
      trackSPA: false,
      stripePaymentLinks: false,
      stripeCheckoutSessions: false,
      inAppHandoff: false,
    });
    await instance.ready();
  }

  /** The store URL the Android path builds. jsdom cannot navigate, so stop at the URL. */
  async function androidLink(appStoreUrl = PLAY): Promise<URL> {
    let built = '';
    jest.spyOn(URL.prototype, 'toString').mockImplementation(function (this: URL) {
      if (this.hostname === 'play.google.com') built = this.href;
      return '#store';
    });
    await instance.trackAppDownloadClick({ targetPlatform: 'android', appStoreUrl });
    return new URL(built);
  }

  test.each([
    ['opted out', () => instance.optOut()],
    ['refused analytics', () => instance.setConsent({ analytics: false })],
    ['Global Privacy Control', () => Object.defineProperty(navigator, 'globalPrivacyControl', { configurable: true, value: true })],
  ])('%s: the store opens and nothing is tracked', async (_label, refuse) => {
    await boot();
    refuse();
    const enqueue = jest.spyOn(instance.queue, 'enqueue');
    await instance.trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: '#store' });
    expect(window.location.hash).toBe('#store');
    expect(enqueue).not.toHaveBeenCalled();
  });

  test('before init(): the store opens', async () => {
    await create().trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: '#store' });
    expect(window.location.hash).toBe('#store');
  });

  test('sending hangs (ad blocker, server trouble): the store opens after 1 second', async () => {
    await boot();
    jest.useFakeTimers();
    jest.spyOn(instance.queue, 'forceFlush').mockReturnValue(new Promise(() => undefined));
    const enqueue = jest.spyOn(instance.queue, 'enqueue');
    instance.trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: '#store' });
    expect(enqueue).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(999);
    expect(window.location.hash).toBe('');
    await jest.advanceTimersByTimeAsync(1);
    expect(window.location.hash).toBe('#store');
  });

  test('sending fails and the page is left: the click is stored for the next visit', async () => {
    await boot();
    global.fetch = jest.fn(async () => { throw new TypeError('blocked'); }) as unknown as typeof fetch;
    jest.useFakeTimers();
    instance.trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: '#store' });
    await jest.advanceTimersByTimeAsync(1000);
    window.dispatchEvent(new Event('pagehide'));
    const stored = JSON.parse(localStorage.getItem('dl_dl_offline_queue') || '[]').map((e: any) => e.event_name);
    expect(stored).toContain('$app_download_click');
  });

  test('sending fails: the store still opens', async () => {
    await boot();
    jest.spyOn(instance.queue, 'forceFlush').mockRejectedValue(new Error('no'));
    await instance.trackAppDownloadClick({ targetPlatform: 'ios', appStoreUrl: '#store' });
    expect(window.location.hash).toBe('#store');
  });

  describe('the Android link', () => {
    const touch = { clickId: 'gclid-1', clickIdType: 'gclid', source: 'google', medium: 'cpc', campaign: 'spring' };
    const packed = (url: URL) => Object.fromEntries(new URLSearchParams(url.searchParams.get('referrer')!));

    test('carries the click id and the campaign', async () => {
      await boot();
      jest.spyOn(instance.attribution, 'getLastTouch').mockReturnValue(touch);
      expect(packed(await androidLink())).toEqual({
        dl_click_id: 'gclid-1', dl_click_id_type: 'gclid', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring',
      });
    });

    test('marketing refused, analytics allowed: no ad click id', async () => {
      await boot();
      instance.setConsent({ analytics: true, marketing: false });
      jest.spyOn(instance.attribution, 'getLastTouch').mockReturnValue(touch);
      const referrer = packed(await androidLink());
      expect(referrer).not.toHaveProperty('dl_click_id');
      expect(referrer).not.toHaveProperty('dl_click_id_type');
      expect(referrer.utm_campaign).toBe('spring');
    });

    test('keeps what the site already put in the referrer', async () => {
      await boot();
      jest.spyOn(instance.attribution, 'getLastTouch').mockReturnValue(touch);
      const link = await androidLink(`${PLAY}&referrer=${encodeURIComponent('partner=42&utm_source=site')}`);
      expect(packed(link)).toEqual(expect.objectContaining({ partner: '42', utm_source: 'google', dl_click_id: 'gclid-1' }));
    });

    test('a referrer that is not key=value stays as it is', async () => {
      await boot();
      jest.spyOn(instance.attribution, 'getLastTouch').mockReturnValue({ source: 'google' });
      const link = await androidLink(`${PLAY}&referrer=partner42`);
      expect(link.searchParams.get('referrer')).toBe('partner42&utm_source=google');
    });
  });
});
