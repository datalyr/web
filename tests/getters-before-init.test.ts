/**
 * The getters read the identity / session / attribution / queue managers that
 * init() creates, so calling one before init() threw a TypeError into the caller
 * (for example a checkout handler calling getStripeMetadata() before the snippet ran
 * init()). They now warn once and return the empty value, like the tracking methods.
 */
export {}; // a module, so SdkModule does not clash with index.test.ts's global one

type SdkModule = typeof import('../src/index');

function freshInstance(): ReturnType<SdkModule['createDatalyrInstance']> {
  let sdk!: SdkModule;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sdk = require('../src/index') as SdkModule;
  });
  return sdk.createDatalyrInstance();
}

afterEach(() => {
  delete (window as any).datalyr;
  jest.restoreAllMocks();
});

describe('getters before init()', () => {
  const cases: Array<[string, (sdk: ReturnType<typeof freshInstance>) => unknown, unknown]> = [
    ['getAnonymousId', (sdk) => sdk.getAnonymousId(), ''],
    ['getVisitorId', (sdk) => sdk.getVisitorId(), ''],
    ['getDistinctId', (sdk) => sdk.getDistinctId(), ''],
    ['getUserId', (sdk) => sdk.getUserId(), null],
    ['getSessionId', (sdk) => sdk.getSessionId(), ''],
    ['getSessionData', (sdk) => sdk.getSessionData(), null],
    ['getStripeMetadata', (sdk) => sdk.getStripeMetadata(), { client_reference_id: '', metadata: { visitor_id: '' } }],
    ['getWhopCheckoutMetadata', (sdk) => sdk.getWhopCheckoutMetadata(), { visitor_id: '' }],
    ['getAttribution', (sdk) => sdk.getAttribution(), {}],
    ['getJourney', (sdk) => sdk.getJourney(), []],
    ['startNewSession', (sdk) => sdk.startNewSession(), ''],
    ['setAttribution', (sdk) => sdk.setAttribution({ source: 'x' }), undefined],
    ['getNetworkStatus', (sdk) => sdk.getNetworkStatus(), { isOnline: navigator.onLine, lastOfflineAt: null, lastOnlineAt: null }],
  ];

  test.each(cases)('%s does not throw and returns the empty value', (_name, call, empty) => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sdk = freshInstance();
    expect(() => call(sdk)).not.toThrow();
    expect(call(sdk)).toEqual(empty);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('before init()');
  });

  test('flush() before init() resolves', async () => {
    await expect(freshInstance().flush()).resolves.toBeUndefined();
  });

  test('setAttribution() stores nothing for a visitor who opted out', () => {
    localStorage.clear();
    const sdk = freshInstance();
    sdk.init({ workspaceId: 'ws-early', enableContainer: false, trackPageViews: false, inAppHandoff: false });
    sdk.optOut();
    sdk.setAttribution({ source: 'partner' });
    expect(localStorage.getItem('dl_dl_last_touch')).toBeNull();
    sdk.optIn();
    sdk.setAttribution({ source: 'partner' });
    expect(localStorage.getItem('dl_dl_last_touch')).toContain('partner');
    sdk.destroy();
  });

  describe('setAttribution() while the store\'s consent is still loading', () => {
    let allowed: boolean | null = null; // null: the consent API has not loaded
    let sdk: ReturnType<typeof freshInstance>;

    beforeEach(async () => {
      localStorage.clear();
      allowed = null;
      (window as any).Shopify = {
        loadFeatures: () => undefined,
        get customerPrivacy() {
          return allowed === null ? undefined : {
            analyticsProcessingAllowed: () => allowed, marketingAllowed: () => allowed, currentVisitorConsent: () => ({}),
          };
        },
      };
      sdk = freshInstance();
      sdk.init({ workspaceId: 'ws-early', enableContainer: false, trackPageViews: false, inAppHandoff: false });
      await sdk.ready();
      sdk.setAttribution({ source: 'partner' });
    });

    afterEach(() => {
      sdk.destroy();
      delete (window as any).Shopify;
      localStorage.clear();
    });

    const answer = (yes: boolean): void => {
      allowed = yes;
      document.dispatchEvent(new Event('visitorConsentCollected'));
    };

    test('nothing is stored yet; a yes applies it', () => {
      expect(localStorage.getItem('dl_dl_last_touch')).toBeNull();
      answer(true);
      sdk.track('signup_started');
      expect(localStorage.getItem('dl_dl_last_touch')).toContain('partner');
    });

    test('a no stores nothing', () => {
      answer(false);
      sdk.track('signup_started');
      expect(localStorage.getItem('dl_dl_last_touch')).toBeNull();
    });

    test('a yes through setConsent() before the store\'s answer keeps it', () => {
      sdk.setConsent({ analytics: true, marketing: true });
      answer(true);
      sdk.track('signup_started');
      expect(localStorage.getItem('dl_dl_last_touch')).toContain('partner');
    });

    test('an opt-out in between drops it', () => {
      sdk.optOut();
      sdk.optIn();
      answer(true);
      sdk.track('signup_started');
      expect(localStorage.getItem('dl_dl_last_touch') ?? '').not.toContain('partner');
    });
  });

  test('the warning is printed once per instance, however many getters are called', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sdk = freshInstance();
    for (const [, call] of cases) call(sdk);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('getters that already handled the missing manager are unchanged', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sdk = freshInstance();
    expect(sdk.getWorkspaceId()).toBeNull();
    expect(sdk.getQueueStats()).toBeNull();
    expect(sdk.getLoadedScripts()).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});
