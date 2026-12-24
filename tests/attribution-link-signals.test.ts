/**
 * extra_link_signals (remote switch, off unless exactly true):
 * - click ids tblcid (Taboola), mgidcid (MGID), awc (Awin); Outbrain aliases
 *   ob_click_id / dicbo → obclid; non-evidence ids gclsrc, igshid, mc_cid
 *   (Klaviyo's _kx is not captured: a profile id never enters touch storage).
 * - cookies _gcl_au, _rdt_uuid (marketing), GA4 session from _ga_<id> and
 *   Segment's ajs_anonymous_id (analytics).
 * Off = the payload is exactly what it was before.
 */
import { AttributionManager, parseGa4SessionId, readGa4Session, readSegmentAnonymousId } from '../src/attribution';
import { cookies } from '../src/storage';
import { extraLinkSignalsRemembered, fastFirstPageViewRemembered, rememberFastFirstPageView } from '../src/fast-pageview';

function setPage(search: string, referrer = ''): void {
  window.history.replaceState({}, '', '/' + (search || ''));
  Object.defineProperty(document, 'referrer', { configurable: true, value: referrer });
}

const COOKIES = ['_gcl_au', '_rdt_uuid', '_ga_ABC123XY', '_ga_ZZZ999', 'ajs_anonymous_id', '_fbp', '_fbc', '_dl_fbclid_at', '_dl_gclid_at'];

function clearAll(): void {
  try { localStorage.clear(); } catch { /* memory fallback */ }
  for (const k of COOKIES) {
    document.cookie = `${k}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
    cookies.remove(k);
  }
}

function setRawCookie(name: string, rawValue: string): void {
  document.cookie = `${name}=${rawValue}; path=/`;
}

const ALL_PARAMS = '?tblcid=tb1&mgidcid=mg1&awc=aw1&ob_click_id=ob1&dicbo=ob2&gclsrc=aw.ds&igshid=ig1&mc_cid=mc1';
const NEW_KEYS = ['tblcid', 'mgidcid', 'awc', 'gclsrc', 'igshid', 'mc_cid', '_gcl_au', '_rdt_uuid',
  'ga_session_id', 'ga_measurement_id', 'ajs_anonymous_id'];

function setAllCookies(): void {
  setRawCookie('_gcl_au', '1.1.123456789.1700000000');
  setRawCookie('_rdt_uuid', '1700000000000.abcd-ef');
  setRawCookie('_ga_ABC123XY', 'GS1.1.1700000123.4.1.1700000500.0.0.0');
  setRawCookie('ajs_anonymous_id', '%22seg-anon-1%22');
}

function manager(on: boolean | undefined, marketing = true): AttributionManager {
  return new AttributionManager({
    marketingAllowed: () => marketing,
    ...(on === undefined ? {} : { extraLinkSignals: () => on }),
  });
}

beforeEach(() => { clearAll(); setPage('', ''); });
afterEach(() => { clearAll(); });

describe('switch off: payload unchanged', () => {
  test('no new keys, and the same payload with the switch absent or false', () => {
    jest.spyOn(Date, 'now').mockReturnValue(1797000000000);
    setPage(ALL_PARAMS);
    setAllCookies();
    const absent = manager(undefined).getAttributionData();
    clearAll();
    setAllCookies();
    const off = manager(false).getAttributionData();
    for (const key of NEW_KEYS) {
      expect(absent).not.toHaveProperty(key);
      expect(off).not.toHaveProperty(key);
    }
    expect(off).toEqual(absent);
    expect(absent.obclid).toBeUndefined();
    expect(absent.clickId).toBeUndefined();
    expect(absent.source).toBe('direct');
    jest.restoreAllMocks();
  });

  test('a non-boolean true does not switch it on', () => {
    setPage('?tblcid=tb1');
    const a = new AttributionManager({ extraLinkSignals: () => 'true' as unknown as boolean }).captureAttribution();
    expect(a.tblcid).toBeUndefined();
  });
});

describe('switch on: click ids', () => {
  test.each([
    ['tblcid', 'taboola'],
    ['mgidcid', 'mgid'],
    ['awc', 'awin'],
  ])('%s is a click id resolving to %s / cpc', (param, source) => {
    setPage(`?${param}=v1`);
    const a = manager(true).captureAttribution();
    expect(a.clickId).toBe('v1');
    expect(a.clickIdType).toBe(param);
    expect(a[param]).toBe('v1');
    expect(a.source).toBe(source);
    expect(a.medium).toBe('cpc');
  });

  test('never outranks an existing click id on the same URL', () => {
    setPage('?tblcid=tb1&fbclid=fb1');
    const a = manager(true).captureAttribution();
    expect(a.clickIdType).toBe('fbclid');
    expect(a.tblcid).toBe('tb1');
  });

  test('never outranks a twclid recovered from the referrer', () => {
    setPage('?tblcid=tb1&awc=aw1', 'https://t.co/x?twclid=tw1');
    const a = manager(true).captureAttribution();
    expect(a.clickIdType).toBe('twclid');
    expect(a.clickId).toBe('tw1');
    expect(a.tblcid).toBe('tb1');
    expect(a.awc).toBe('aw1');
  });

  test.each(['ob_click_id', 'dicbo'])('Outbrain alias %s is stored as obclid', (param) => {
    setPage(`?${param}=ob1`);
    const a = manager(true).captureAttribution();
    expect(a.obclid).toBe('ob1');
    expect(a.clickIdType).toBe('obclid');
    expect(a.source).toBe('outbrain');
  });

  test('a real obclid wins over the aliases', () => {
    setPage('?dicbo=ob2&obclid=ob1');
    expect(manager(true).captureAttribution().obclid).toBe('ob1');
  });

  test('gclsrc, igshid and mc_cid are kept but are not click evidence; _kx is not captured', () => {
    setPage('?gclsrc=aw.ds&igshid=ig1&mc_cid=mc1&_kx=kx1');
    const a = manager(true).captureAttribution();
    expect(a).toMatchObject({ gclsrc: 'aw.ds', igshid: 'ig1', mc_cid: 'mc1' });
    expect(a._kx).toBeUndefined();
    expect(a.clickId).toBeUndefined();
    expect(a.source).toBe('direct');
  });

  test('kept with the visit: a later page without params still carries them', () => {
    setPage('?tblcid=tb1&igshid=ig1');
    manager(true).getAttributionData();
    setPage('');
    const later = manager(true).getAttributionData();
    expect(later.tblcid).toBe('tb1');
    expect(later.igshid).toBe('ig1');
    expect(later.source).toBe('taboola');
  });
});

describe('switch on: cookies', () => {
  test('reads _gcl_au, _rdt_uuid, the GA4 session and the Segment anonymous id', () => {
    setAllCookies();
    const a = manager(true).getAttributionData();
    expect(a._gcl_au).toBe('1.1.123456789.1700000000');
    expect(a._rdt_uuid).toBe('1700000000000.abcd-ef');
    expect(a.ga_session_id).toBe('1700000123');
    expect(a.ga_measurement_id).toBe('G-ABC123XY');
    expect(a.ajs_anonymous_id).toBe('seg-anon-1');
  });

  test('GA4 cookie formats', () => {
    expect(parseGa4SessionId('GS1.1.1700000123.4.1.1700000500.0.0.0')).toBe('1700000123');
    expect(parseGa4SessionId('GS2.1.s1700000456$o12$g1$t1700000999$j60$l0$h0')).toBe('1700000456');
    expect(parseGa4SessionId('GS3.1.x')).toBeNull();
    expect(parseGa4SessionId('GS1.1.notanumber.1')).toBeNull();
    expect(parseGa4SessionId('GA1.1.123.456')).toBeNull();
    expect(readGa4Session('_ga=GA1.1.1.2; _ga_ZZZ999=GS2.1.s1700000456$o1$g0$t1700000457')).toEqual({
      sessionId: '1700000456', measurementId: 'G-ZZZ999',
    });
    expect(readGa4Session('_ga=GA1.1.1.2; _ga_bad=junk')).toBeNull();
    expect(readGa4Session('')).toBeNull();
  });

  test('Segment anonymous id without JSON quotes', () => {
    expect(readSegmentAnonymousId('"abc-123"')).toBe('abc-123');
    expect(readSegmentAnonymousId('%22abc-123%22')).toBe('abc-123');
    expect(readSegmentAnonymousId('abc-123')).toBe('abc-123');
    expect(readSegmentAnonymousId('""')).toBeNull();
    expect(readSegmentAnonymousId(null)).toBeNull();
  });

  test('absent cookies are left out, like the existing ones', () => {
    const a = manager(true).getAttributionData();
    for (const key of ['_gcl_au', '_rdt_uuid', 'ga_session_id', 'ga_measurement_id', 'ajs_anonymous_id']) {
      expect(a[key]).toBeUndefined();
    }
  });
});

describe('switch on: marketing declined', () => {
  test('new click ids and ad cookies are stripped; GA4 session and Segment id stay', () => {
    setPage(ALL_PARAMS);
    setAllCookies();
    const a = manager(true, false).getAttributionData();
    for (const key of ['tblcid', 'mgidcid', 'awc', 'obclid', 'gclsrc', 'igshid', 'mc_cid', '_gcl_au', '_rdt_uuid', 'clickId']) {
      expect(a).not.toHaveProperty(key);
    }
    expect(a.ga_session_id).toBe('1700000123');
    expect(a.ajs_anonymous_id).toBe('seg-anon-1');
  });

  test('none of the new ids is kept in the stored touches', () => {
    setPage('?tblcid=tb1&igshid=ig1');
    manager(true, false).getAttributionData();
    // (The landing page URL is stored as before; only the id fields are left out.)
    for (const key of ['dl_dl_first_touch', 'dl_dl_last_touch']) {
      const touch = JSON.parse(localStorage.getItem(key) || '{}');
      expect(touch).not.toHaveProperty('tblcid');
      expect(touch).not.toHaveProperty('igshid');
      expect(touch.clickId).toBeUndefined();
    }
  });
});

describe('switch arriving after the landing capture', () => {
  function stored(key: 'first' | 'last'): any {
    return JSON.parse(localStorage.getItem(`dl_dl_${key}_touch`) || 'null');
  }
  function lateManager(marketing = true): { m: AttributionManager; turnOn: () => void } {
    let on = false;
    const m = new AttributionManager({ marketingAllowed: () => marketing, extraLinkSignals: () => on });
    return { m, turnOn: () => { on = true; } };
  }

  test('adds the landing URL ids to the visit, even after an SPA navigation', () => {
    setPage('?utm_source=news&tblcid=tb1&igshid=ig1');
    const { m, turnOn } = lateManager();
    m.getAttributionData(); // landing capture, switch not known yet
    expect(stored('last').tblcid).toBeUndefined();
    setPage('?p=pricing'); // SPA navigation
    m.clearCache();
    turnOn();
    m.applyLateExtraLinkSignals();
    for (const key of ['first', 'last'] as const) {
      expect(stored(key)).toMatchObject({ tblcid: 'tb1', igshid: 'ig1', clickId: 'tb1', clickIdType: 'tblcid', utm_source: 'news' });
    }
    const next = m.getAttributionData();
    expect(next.tblcid).toBe('tb1');
  });

  test('a landing with only a new click id becomes the visit touch', () => {
    setPage('?mgidcid=mg1');
    const { m, turnOn } = lateManager();
    m.getAttributionData();
    expect(stored('last')).toBeNull();
    turnOn();
    m.applyLateExtraLinkSignals();
    expect(stored('last')).toMatchObject({ mgidcid: 'mg1', clickIdType: 'mgidcid', source: 'mgid', medium: 'cpc' });
    expect(stored('first')).toMatchObject({ mgidcid: 'mg1', source: 'mgid' });
  });

  test('never outranks the click id already on the visit', () => {
    setPage('?fbclid=fb1&tblcid=tb1');
    const { m, turnOn } = lateManager();
    m.getAttributionData();
    turnOn();
    m.applyLateExtraLinkSignals();
    expect(stored('last')).toMatchObject({ clickId: 'fb1', clickIdType: 'fbclid', source: 'facebook', tblcid: 'tb1' });
  });

  test('a newer touch stored by a later navigation wins: nothing is added', () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1797000000000);
    setPage('?utm_source=news&tblcid=tb1');
    const { m, turnOn } = lateManager();
    m.getAttributionData(); // landing capture
    now.mockReturnValue(1797000005000);
    setPage('?utm_source=promo'); // SPA navigation with its own campaign, before the config
    m.clearCache();
    m.getAttributionData();
    const lastBefore = localStorage.getItem('dl_dl_last_touch');
    const firstBefore = localStorage.getItem('dl_dl_first_touch');
    expect(stored('last').utm_source).toBe('promo');
    now.mockReturnValue(1797000006000);
    turnOn();
    m.applyLateExtraLinkSignals();
    expect(localStorage.getItem('dl_dl_last_touch')).toBe(lastBefore);
    expect(localStorage.getItem('dl_dl_first_touch')).toBe(firstBefore);
    now.mockRestore();
  });

  test('switch still off, or marketing declined: stored touches unchanged', () => {
    setPage('?utm_source=news&tblcid=tb1');
    const off = lateManager();
    off.m.getAttributionData();
    const before = localStorage.getItem('dl_dl_last_touch');
    off.m.applyLateExtraLinkSignals();
    expect(localStorage.getItem('dl_dl_last_touch')).toBe(before);

    clearAll();
    const declined = lateManager(false);
    declined.m.getAttributionData();
    const beforeDeclined = localStorage.getItem('dl_dl_last_touch');
    declined.turnOn();
    declined.m.applyLateExtraLinkSignals();
    expect(localStorage.getItem('dl_dl_last_touch')).toBe(beforeDeclined);
  });
});

describe('switch remembered from an earlier load', () => {
  type SdkModule = typeof import('../src/index');
  function loadSdk(): SdkModule {
    let sdk!: SdkModule;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      sdk = require('../src/index') as SdkModule;
    });
    return sdk;
  }
  const WS = 'ws-link-signals';
  const config = {
    workspaceId: WS, enableContainer: false, enableFingerprinting: false, enablePerformanceTracking: false,
    trackPageViews: false, trackSPA: false, stripePaymentLinks: false, stripeCheckoutSessions: false, inAppHandoff: false,
  };
  let instance: any;
  afterEach(() => { instance?.destroy(); instance = undefined; delete (window as any).datalyr; jest.restoreAllMocks(); });

  async function bootAndReadLastTouch(): Promise<any> {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    setPage('?utm_source=news&tblcid=tb1');
    instance = loadSdk().createDatalyrInstance();
    instance.init(config); // the landing capture runs inside init
    return JSON.parse(localStorage.getItem('dl_dl_last_touch') || 'null');
  }

  test('a recent config with the switch on: the landing capture at init sees it', async () => {
    rememberFastFirstPageView(WS, { extra_link_signals: true });
    expect(extraLinkSignalsRemembered(WS)).toBe(true);
    expect(fastFirstPageViewRemembered(WS)).toBe(false); // one switch does not turn on the other
    expect((await bootAndReadLastTouch()).tblcid).toBe('tb1');
  });

  test('nothing remembered: the landing capture is unchanged', async () => {
    expect((await bootAndReadLastTouch()).tblcid).toBeUndefined();
  });
});
