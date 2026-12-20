/**
 * consent_tools detectors, each against a small fake of the tool's page API,
 * plus the combination, the per-destination rules and the watcher.
 */
import {
  CONSENT_POLL_CAP_MS,
  consentRuleMet,
  cookiebot,
  cookieYes,
  detectConsent,
  didomi,
  effectivePurpose,
  googleConsentMode,
  oneTrust,
  parseConsentRules,
  usercentrics,
  watchConsentTools,
  type ConsentDetector,
} from './consent-tools';

const GLOBALS = ['OptanonActiveGroups', 'OneTrust', 'Cookiebot', 'UC_UI', 'getCkyConsent', 'Didomi', 'didomiOnReady',
  'didomiEventListeners', 'didomiConfig', 'dataLayer'];

afterEach(() => {
  for (const key of GLOBALS) delete (window as any)[key];
  jest.useRealTimers();
});

describe('OneTrust', () => {
  test('absent: no answer', () => {
    expect(oneTrust.read()).toBeNull();
    (window as any).OptanonActiveGroups = ',';
    expect(oneTrust.read()).toBeNull();
  });
  test('C0002 = analytics, C0004 = marketing', () => {
    (window as any).OptanonActiveGroups = ',C0001,C0002,';
    expect(oneTrust.read()).toEqual({ analytics: true, marketing: false });
    (window as any).OptanonActiveGroups = ',C0001,C0002,C0003,C0004,';
    expect(oneTrust.read()).toEqual({ analytics: true, marketing: true });
  });
  test('legacy numeric/custom group ids only: unknown, not denied (next source decides)', () => {
    (window as any).OptanonActiveGroups = ',1,2,3,custom-ads,';
    expect(oneTrust.read()).toBeNull();
    (window as any).dataLayer = [['consent', 'update', { ad_storage: 'granted', analytics_storage: 'granted' }]];
    expect(detectConsent()).toEqual({ analytics: true, marketing: true, source: 'google_consent_mode' });
    expect(oneTrust.waiting!()).toBe(false); // it answered (legacy ids): nothing waits on it
  });
  test('waiting: script on the page but not loaded yet', () => {
    const s = document.createElement('script');
    s.src = 'https://cdn.cookielaw.org/scripttemplates/otSDKStub.js';
    document.head.appendChild(s);
    expect(oneTrust.waiting!()).toBe(true);
    (window as any).OptanonActiveGroups = ',C0001,';
    expect(oneTrust.waiting!()).toBe(false);
    s.remove();
    delete (window as any).OptanonActiveGroups;
    expect(oneTrust.waiting!()).toBe(false); // not on the page
  });
  test('listens to OnConsentChanged and OneTrustGroupsUpdated', () => {
    let registered: (() => void) | undefined;
    (window as any).OneTrust = { OnConsentChanged: (cb: () => void) => { registered = cb; } };
    const onChange = jest.fn();
    const off = oneTrust.listen!(onChange);
    registered!();
    window.dispatchEvent(new Event('OneTrustGroupsUpdated'));
    expect(onChange).toHaveBeenCalledTimes(2);
    off();
    registered!();
    window.dispatchEvent(new Event('OneTrustGroupsUpdated'));
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});

describe('Cookiebot', () => {
  test('statistics = analytics, marketing = marketing', () => {
    expect(cookiebot.read()).toBeNull();
    (window as any).Cookiebot = { consent: { necessary: true, statistics: true, marketing: false } };
    expect(cookiebot.read()).toEqual({ analytics: true, marketing: false });
  });
  test('listens to CookiebotOnAccept / CookiebotOnDecline', () => {
    const onChange = jest.fn();
    const off = cookiebot.listen!(onChange);
    window.dispatchEvent(new Event('CookiebotOnAccept'));
    window.dispatchEvent(new Event('CookiebotOnDecline'));
    expect(onChange).toHaveBeenCalledTimes(2);
    off();
  });
});

describe('Usercentrics', () => {
  const services = (marketing: boolean, stats?: boolean) => [
    { categorySlug: 'essential', consent: { status: true } },
    { categorySlug: 'marketing', consent: { status: marketing } },
    ...(stats === undefined ? [] : [{ categorySlug: 'statistics', consent: { status: stats } }]),
  ];
  test('not initialised: no answer', () => {
    (window as any).UC_UI = { isInitialized: () => false, getServicesBaseInfo: () => services(true) };
    expect(usercentrics.read()).toBeNull();
  });
  test('every service of a category must be consented', () => {
    (window as any).UC_UI = { isInitialized: () => true, getServicesBaseInfo: () => services(false, true) };
    expect(usercentrics.read()).toEqual({ analytics: true, marketing: false });
    (window as any).UC_UI.getServicesBaseInfo = () => services(true);
    expect(usercentrics.read()).toEqual({ analytics: undefined, marketing: true });
  });
  test('listens to ucEvent', () => {
    const onChange = jest.fn();
    const off = usercentrics.listen!(onChange);
    window.dispatchEvent(new Event('ucEvent'));
    expect(onChange).toHaveBeenCalledTimes(1);
    off();
  });
});

describe('CookieYes', () => {
  test('analytics and advertisement categories', () => {
    (window as any).getCkyConsent = () => ({ categories: { necessary: true, analytics: false, advertisement: true } });
    expect(cookieYes.read()).toEqual({ analytics: false, marketing: true });
  });
  test('listens to cookieyes_consent_update on document', () => {
    const onChange = jest.fn();
    const off = cookieYes.listen!(onChange);
    document.dispatchEvent(new Event('cookieyes_consent_update'));
    expect(onChange).toHaveBeenCalledTimes(1);
    off();
  });
});

describe('Didomi', () => {
  const fake = (statuses: Record<string, boolean | undefined>) => ({
    isReady: () => true,
    getUserConsentStatusForPurpose: (id: string) => statuses[id],
  });
  test('purposes; no choice yet = no answer', () => {
    (window as any).Didomi = fake({});
    expect(didomi.read()).toBeNull();
    (window as any).Didomi = fake({ measure_content: true, select_personalized_ads: false });
    expect(didomi.read()).toEqual({ analytics: true, marketing: false });
  });
  test('storage purpose refused: both denied', () => {
    (window as any).Didomi = fake({ cookies: false, measure_content: true });
    expect(didomi.read()).toEqual({ analytics: false, marketing: false });
  });
  test('listens through didomiEventListeners, only on Didomi pages', () => {
    const onChange = jest.fn();
    didomi.listen!(onChange)();
    expect((window as any).didomiEventListeners).toBeUndefined();
    (window as any).Didomi = fake({});
    didomi.listen!(onChange);
    (window as any).didomiEventListeners[0].listener();
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});

describe('Google consent mode', () => {
  function gtag(..._args: unknown[]) {
    // eslint-disable-next-line prefer-rest-params
    (window as any).dataLayer.push(arguments);
  }
  test('default then update, in order', () => {
    (window as any).dataLayer = [];
    expect(googleConsentMode.read()).toBeNull();
    gtag('consent', 'default', { ad_storage: 'denied', analytics_storage: 'denied', ad_user_data: 'denied' });
    expect(googleConsentMode.read()).toEqual({ analytics: false, marketing: false });
    gtag('consent', 'update', { ad_storage: 'granted', analytics_storage: 'granted', ad_user_data: 'granted' });
    expect(googleConsentMode.read()).toEqual({ analytics: true, marketing: true });
  });
  test('ad_user_data denied keeps marketing denied', () => {
    (window as any).dataLayer = [];
    gtag('consent', 'update', { ad_storage: 'granted', ad_user_data: 'denied' });
    expect(googleConsentMode.read()).toEqual({ marketing: false });
  });
  test('regional entries never apply globally: EEA denied, global granted', () => {
    (window as any).dataLayer = [];
    gtag('consent', 'default', { ad_storage: 'denied', analytics_storage: 'denied', region: ['AT', 'BE', 'DE', 'FR'] });
    gtag('consent', 'default', { ad_storage: 'granted', analytics_storage: 'granted' });
    expect(googleConsentMode.read()).toEqual({ analytics: true, marketing: true });
  });
  test('regional entries never apply globally: EEA-only denial is no answer', () => {
    (window as any).dataLayer = [];
    gtag('consent', 'default', { ad_storage: 'denied', analytics_storage: 'denied', region: ['DE'] });
    gtag('consent', 'update', { ad_storage: 'granted', region: ['US-CA'] });
    expect(googleConsentMode.read()).toBeNull();
  });
  test('listen: a wrapped dataLayer.push reports a consent update at once and keeps the push behaviour', () => {
    const pushed: unknown[] = [];
    const dl: any[] = [];
    const pagePush = jest.fn(function (this: any[], ...items: unknown[]) { pushed.push(...items); return Array.prototype.push.apply(this, items); });
    dl.push = pagePush as any;
    (window as any).dataLayer = dl;
    const onChange = jest.fn();
    const off = googleConsentMode.listen!(onChange);
    const ret = dl.push({ event: 'page' });
    expect(ret).toBe(1);
    expect(onChange).not.toHaveBeenCalled();
    gtag('consent', 'update', { ad_storage: 'granted' });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(pagePush).toHaveBeenCalledTimes(2);
    expect(pushed).toHaveLength(2);
    off();
    expect(dl.push).toBe(pagePush); // restored
  });
  test('plain objects and other commands are ignored', () => {
    (window as any).dataLayer = [{ event: 'consent', ad_storage: 'denied' }, ['consent', 'default', { ad_storage: 'denied' }]];
    gtag('config', 'G-1', { ad_storage: 'denied' });
    expect(googleConsentMode.read()).toEqual({ marketing: false }); // the array entry is arguments-like
  });
});

describe('combining tools', () => {
  const fake = (name: string, answer: object | null): ConsentDetector => ({ name, read: () => answer as any });
  test('any banner false wins, then any true', () => {
    expect(detectConsent([fake('a', { analytics: true, marketing: true }), fake('b', { marketing: false })], fake('g', null)))
      .toEqual({ analytics: true, marketing: false, source: 'a,b' });
  });
  test('Google consent mode only fills what no banner answered', () => {
    expect(detectConsent([fake('a', { marketing: true })], fake('g', { analytics: false, marketing: false })))
      .toEqual({ analytics: false, marketing: true, source: 'a,g' });
  });
  test('a throwing tool is ignored', () => {
    const broken: ConsentDetector = { name: 'x', read: () => { throw new Error('boom'); } };
    expect(detectConsent([broken], fake('g', null))).toEqual({});
  });
});

describe('rules and precedence', () => {
  test('parseConsentRules keeps only valid rules', () => {
    expect(parseConsentRules({ meta: 'strict', google: 'analytics', pinterest: 'off', tiktok: 'nope', 'Bad Key': 'off' }))
      .toEqual({ meta: 'strict', google: 'analytics', pinterest: 'off' });
    expect(parseConsentRules(null)).toEqual({});
    expect(parseConsentRules(['meta'])).toEqual({});
  });
  test('consentRuleMet', () => {
    expect(consentRuleMet('off', { analytics: false, marketing: false })).toBe(true);
    expect(consentRuleMet('analytics', { analytics: true, marketing: false })).toBe(true);
    expect(consentRuleMet(undefined, { analytics: true, marketing: false })).toBe(false); // default = marketing
    expect(consentRuleMet('marketing', {})).toBe(true);
    expect(consentRuleMet('marketing', { analytics: false, marketing: true })).toBe(false);
    expect(consentRuleMet('strict', {})).toBe(false);
    expect(consentRuleMet('strict', { analytics: true, marketing: true })).toBe(true);
  });
  test('explicit site call > Shopify > detected', () => {
    expect(effectivePurpose({ marketing: true }, false, { marketing: false }, 'marketing')).toBe(true);
    expect(effectivePurpose({ sale: false }, true, { marketing: true }, 'marketing')).toBe(false);
    expect(effectivePurpose({ analytics: true }, null, { marketing: false }, 'marketing')).toBe(false);
    expect(effectivePurpose(null, true, { marketing: false }, 'marketing')).toBe(true);
    expect(effectivePurpose(null, null, { analytics: false }, 'analytics')).toBe(false);
    expect(effectivePurpose(null, null, {}, 'analytics')).toBeUndefined();
  });
});

describe('watchConsentTools', () => {
  test('waiting(): a banner on the page that has not answered, until it answers or the cap', () => {
    jest.useFakeTimers();
    let clock = 0;
    let answer: any = null;
    let present = true;
    const detector: ConsentDetector = { name: 'fake', read: () => answer, waiting: () => present && answer === null };
    const onChange = jest.fn();
    const watch = watchConsentTools(onChange, { banners: [detector], google: { name: 'g', read: () => null }, now: () => clock });
    expect(watch.waiting()).toBe(true);
    answer = { marketing: true };
    expect(watch.waiting()).toBe(false);
    answer = null;
    clock = CONSENT_POLL_CAP_MS + 1;
    expect(watch.waiting()).toBe(true); // not bounded by the cap: still unanswered
    present = false;
    expect(watch.waiting()).toBe(false);
    watch.stop();
  });
  test('the cap with a banner still unanswered: onCapWhileWaiting once, still waiting', () => {
    jest.useFakeTimers();
    let clock = 0;
    const detector: ConsentDetector = { name: 'fake', read: () => null, waiting: () => true };
    const onCap = jest.fn();
    const watch = watchConsentTools(jest.fn(), { banners: [detector], google: { name: 'g', read: () => null }, now: () => clock, onCapWhileWaiting: onCap });
    jest.advanceTimersByTime(1000);
    expect(onCap).not.toHaveBeenCalled();
    clock = CONSENT_POLL_CAP_MS + 1;
    jest.advanceTimersByTime(5000);
    expect(onCap).toHaveBeenCalledTimes(1);
    expect(watch.waiting()).toBe(true);
    expect(jest.getTimerCount()).toBe(0);
    watch.stop();
  });
  test('the cap after the banner answered: no onCapWhileWaiting', () => {
    jest.useFakeTimers();
    let clock = 0;
    let answer: any = null;
    const detector: ConsentDetector = { name: 'fake', read: () => answer, waiting: () => answer === null };
    const onCap = jest.fn();
    const watch = watchConsentTools(jest.fn(), { banners: [detector], google: { name: 'g', read: () => null }, now: () => clock, onCapWhileWaiting: onCap });
    answer = { marketing: true };
    clock = CONSENT_POLL_CAP_MS + 1;
    jest.advanceTimersByTime(5000);
    expect(onCap).not.toHaveBeenCalled();
    watch.stop();
  });
  test('Google consent mode: a dataLayer update is seen without waiting for the poll', () => {
    jest.useFakeTimers();
    (window as any).dataLayer = [];
    const onChange = jest.fn();
    const watch = watchConsentTools(onChange);
    (window as any).dataLayer.push(['consent', 'update', { ad_storage: 'denied', analytics_storage: 'granted' }]);
    expect(onChange).toHaveBeenLastCalledWith({ analytics: true, marketing: false, source: 'google_consent_mode' });
    watch.stop();
  });
  test('reports changes only, picks up a tool that loads later, stops at the cap', () => {
    jest.useFakeTimers();
    let clock = 0;
    let answer: any = null;
    const detector: ConsentDetector = { name: 'fake', read: () => answer };
    const onChange = jest.fn();
    const watch = watchConsentTools(onChange, { banners: [detector], google: { name: 'g', read: () => null }, now: () => clock });
    expect(onChange).not.toHaveBeenCalled();
    answer = { analytics: false, marketing: false };
    clock += 1000;
    jest.advanceTimersByTime(1000);
    expect(onChange).toHaveBeenLastCalledWith({ analytics: false, marketing: false, source: 'fake' });
    clock += 1000;
    jest.advanceTimersByTime(1000);
    expect(onChange).toHaveBeenCalledTimes(1);
    answer = { analytics: true, marketing: true };
    clock += 1000;
    jest.advanceTimersByTime(1000);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(watch.current()).toEqual({ analytics: true, marketing: true, source: 'fake' });
    clock = CONSENT_POLL_CAP_MS + 1;
    jest.advanceTimersByTime(5000);
    expect(jest.getTimerCount()).toBe(0);
    watch.stop();
  });
  test('a tool event triggers an immediate re-read', () => {
    jest.useFakeTimers();
    (window as any).Cookiebot = { hasResponse: true, consent: { statistics: false, marketing: false } };
    const onChange = jest.fn();
    const watch = watchConsentTools(onChange);
    expect(onChange).toHaveBeenCalledWith({ analytics: false, marketing: false, source: 'cookiebot' });
    (window as any).Cookiebot.consent = { statistics: true, marketing: true };
    window.dispatchEvent(new Event('CookiebotOnAccept'));
    expect(onChange).toHaveBeenLastCalledWith({ analytics: true, marketing: true, source: 'cookiebot' });
    watch.stop();
  });
});

describe('waitingBanners', () => {
  test('names only the banners that are on the page without an answer', () => {
    const { waitingBanners } = require('./consent-tools');
    const a = { name: 'a', read: () => null, waiting: () => true };
    const b = { name: 'b', read: () => ({ analytics: true }), waiting: () => false };
    const c = { name: 'c', read: () => null, waiting: () => { throw new Error('x'); } };
    expect(waitingBanners([a, b, c])).toEqual(['a']);
    expect(waitingBanners([b])).toEqual([]);
  });
});

describe('pending (event marker): each tool own "consent required, not given" signal', () => {
  const { oneTrust: ot, cookiebot: cb, usercentrics: uc, cookieYes: cy, didomi: dd, pendingBanners, watchConsentTools: watch, CONSENT_POLL_CAP_MS: CAP } = require('./consent-tools');
  afterEach(() => {
    for (const key of ['OneTrust', 'OptanonActiveGroups', 'Cookiebot', 'UC_UI', 'getCkyConsent', 'Didomi']) delete (window as any)[key];
    document.cookie = 'cookieyes-consent=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
    jest.useRealTimers();
  });

  test('OneTrust: pending while loaded and unanswered; not when no banner in the region or the box was closed', () => {
    (window as any).OneTrust = {};
    expect(ot.pending()).toBe(true);
    (window as any).OneTrust = { GetDomainData: () => ({ ShowAlertNotice: false }) };
    expect(ot.pending()).toBe(false);
    (window as any).OneTrust = { IsAlertBoxClosed: () => true };
    expect(ot.pending()).toBe(false);
    (window as any).OptanonActiveGroups = ',C0001,C0002,';
    (window as any).OneTrust = {};
    expect(ot.pending()).toBe(false);
  });

  test('Cookiebot: not pending after a response or when no law applies here', () => {
    (window as any).Cookiebot = {};
    expect(cb.pending()).toBe(true);
    (window as any).Cookiebot = { hasResponse: true };
    expect(cb.pending()).toBe(false);
    (window as any).Cookiebot = { regulations: { gdprApplies: false, ccpaApplies: false, lgpdApplies: false } };
    expect(cb.pending()).toBe(false);
    (window as any).Cookiebot = { regulations: { gdprApplies: true, ccpaApplies: false } };
    expect(cb.pending()).toBe(true);
  });

  test('Usercentrics: not pending when isConsentRequired() is false', () => {
    (window as any).UC_UI = {};
    expect(uc.pending()).toBe(true);
    (window as any).UC_UI = { isConsentRequired: () => false };
    expect(uc.pending()).toBe(false);
  });

  test('Didomi: not pending when shouldConsentBeCollected() is false', () => {
    (window as any).Didomi = {};
    expect(dd.pending()).toBe(true);
    (window as any).Didomi = { shouldConsentBeCollected: () => false };
    expect(dd.pending()).toBe(false);
  });

  test('CookieYes: not pending after the visitor acted (API or consent cookie)', () => {
    (window as any).getCkyConsent = () => ({});
    expect(cy.pending()).toBe(true);
    (window as any).getCkyConsent = () => ({ isUserActionCompleted: true });
    expect(cy.pending()).toBe(false);
    (window as any).getCkyConsent = () => ({});
    document.cookie = 'cookieyes-consent=consentid:x,consent:no,action:yes; path=/';
    expect(cy.pending()).toBe(false);
  });

  test('a tool without its own signal falls back to waiting()', () => {
    expect(pendingBanners([{ name: 'fake', read: () => null, waiting: () => true }])).toEqual(['fake']);
    expect(pendingBanners([{ name: 'fake', read: () => null, waiting: () => true, pending: () => false }])).toEqual([]);
  });

  test('the marker stays for the page after the watch cap while the banner is still unanswered', () => {
    jest.useFakeTimers();
    let clock = 0;
    const detector = { name: 'fake', read: () => null, waiting: () => true };
    const w = watch(jest.fn(), { banners: [detector], google: { name: 'g', read: () => null }, now: () => clock, onCapWhileWaiting: jest.fn() });
    expect(w.pendingSources()).toEqual(['fake']);
    clock = CAP + 1;
    jest.advanceTimersByTime(5000);
    expect(jest.getTimerCount()).toBe(0);
    expect(w.pendingSources()).toEqual(['fake']);
    w.stop();
  });
});

describe('bannerWaiting (browser holding) follows the same pending check as the marker', () => {
  const { bannerWaiting: bw } = require('./consent-tools');
  test('a banner that says no consent is needed here does not hold', () => {
    expect(bw([{ name: 'fake', read: () => null, waiting: () => true, pending: () => false }])).toBe(false);
    expect(bw([{ name: 'fake', read: () => null, waiting: () => true, pending: () => true }])).toBe(true);
    expect(bw([{ name: 'fake', read: () => null, waiting: () => true }])).toBe(true);
  });
});

describe('unanswered: a "no" the visitor has not given', () => {
  const both = ['analytics', 'marketing'];
  const none: ConsentDetector = { name: 'g', read: () => null };
  afterEach(() => { document.cookie = 'OptanonAlertBoxClosed=; max-age=0; path=/'; });

  test('OneTrust without its API: the OptanonAlertBoxClosed cookie decides', () => {
    (window as any).OptanonActiveGroups = ',C0001,C0002,';
    expect(oneTrust.unanswered!()).toEqual(['marketing']);
    document.cookie = 'OptanonAlertBoxClosed=2026-12-01T00:00:00.000Z; path=/';
    expect(oneTrust.unanswered!()).toEqual([]);
  });

  test('OneTrust: a consent that expired is asked again, so not an answer', () => {
    document.cookie = 'OptanonAlertBoxClosed=2024-12-01T00:00:00.000Z; path=/';
    (window as any).OptanonActiveGroups = ',C0001,';
    (window as any).OneTrust = { IsAlertBoxClosed: () => false };
    expect(oneTrust.unanswered!()).toEqual(both);
  });

  test('Usercentrics asking again: an explicit earlier "no" still counts; no signal (null or a promise) is no answer', () => {
    const service = (type: string) => ({ categorySlug: 'marketing', consent: { status: false, history: [{ type, status: false }] } });
    const ui = { isInitialized: () => true, isConsentRequired: (): unknown => true, getServicesBaseInfo: () => [service('explicit')] };
    (window as any).UC_UI = ui;
    expect(usercentrics.unanswered!()).toEqual([]);
    ui.getServicesBaseInfo = () => [service('implicit')];
    expect(usercentrics.unanswered!()).toEqual(['marketing']);
    for (const unknown of [null, Promise.resolve(false)]) {
      ui.isConsentRequired = () => unknown;
      expect(usercentrics.unanswered!()).toEqual(['marketing']);
    }
  });

  test('two banners: one real refusal is a refusal; a broken signal is a hold', () => {
    const no = (name: string, unanswered?: () => any): ConsentDetector => ({ name, read: () => ({ marketing: false }), unanswered });
    expect(detectConsent([no('a', () => ['marketing']), no('b')], none).unanswered).toBeUndefined();
    expect(detectConsent([no('a', () => ['marketing']), no('b', () => ['marketing'])], none).unanswered).toEqual(['marketing']);
    expect(detectConsent([no('a', () => { throw new Error('x'); })], none).unanswered).toEqual(['marketing']);
  });

  test('a refusal event counts without the signal; a later yes ends it', () => {
    jest.useFakeTimers();
    (window as any).Cookiebot = { consent: { statistics: false, marketing: false } };
    const onChange = jest.fn();
    const watch = watchConsentTools(onChange);
    expect(watch.current().unanswered).toEqual(both);
    window.dispatchEvent(new Event('CookiebotOnDecline'));
    expect(watch.current().unanswered).toBeUndefined();
    (window as any).Cookiebot = { consent: { statistics: true, marketing: true } };
    window.dispatchEvent(new Event('CookiebotOnAccept'));
    expect(watch.current()).toEqual({ analytics: true, marketing: true, source: 'cookiebot' });
    watch.stop();
    expect(jest.getTimerCount()).toBe(0);
  });

  test('OTConsentApplied: what OneTrust denies after the choice was refused', () => {
    (window as any).OptanonActiveGroups = ',C0001,C0002,';
    const watch = watchConsentTools(jest.fn());
    expect(watch.current().unanswered).toEqual(['marketing']);
    window.dispatchEvent(new Event('OTConsentApplied'));
    expect(watch.current().unanswered).toBeUndefined();
    watch.stop();
  });

  test('after the 30-minute cap, a signal set just after the event is still seen', () => {
    jest.useFakeTimers();
    let clock = 0;
    let closed = false;
    (window as any).OptanonActiveGroups = ',C0001,';
    (window as any).OneTrust = { IsAlertBoxClosed: () => closed };
    const watch = watchConsentTools(jest.fn(), { now: () => clock });
    clock = CONSENT_POLL_CAP_MS + 1;
    jest.advanceTimersByTime(5000);
    window.dispatchEvent(new Event('OneTrustGroupsUpdated'));
    closed = true;
    expect(watch.current().unanswered).toEqual(both);
    jest.advanceTimersByTime(1000);
    expect(watch.current().unanswered).toBeUndefined();
    watch.stop();
  });
});
