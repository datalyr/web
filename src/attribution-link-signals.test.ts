/**
 * extra_link_signals (remote switch, off unless exactly true):
 * - click ids tblcid (Taboola), mgidcid (MGID), awc (Awin); Outbrain aliases
 *   ob_click_id / dicbo → obclid; non-evidence ids gclsrc, igshid, mc_cid, _kx.
 * - cookies _gcl_au, _rdt_uuid (marketing), GA4 session from _ga_<id> and
 *   Segment's ajs_anonymous_id (analytics).
 * Off = the payload is exactly what it was before.
 */
import { AttributionManager, parseGa4SessionId, readGa4Session, readSegmentAnonymousId } from './attribution';
import { cookies } from './storage';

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

const ALL_PARAMS = '?tblcid=tb1&mgidcid=mg1&awc=aw1&ob_click_id=ob1&dicbo=ob2&gclsrc=aw.ds&igshid=ig1&mc_cid=mc1&_kx=kx1';
const NEW_KEYS = ['tblcid', 'mgidcid', 'awc', 'gclsrc', 'igshid', 'mc_cid', '_kx', '_gcl_au', '_rdt_uuid',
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

  test('gclsrc, igshid, mc_cid and _kx are kept but are not click evidence', () => {
    setPage('?gclsrc=aw.ds&igshid=ig1&mc_cid=mc1&_kx=kx1');
    const a = manager(true).captureAttribution();
    expect(a).toMatchObject({ gclsrc: 'aw.ds', igshid: 'ig1', mc_cid: 'mc1', _kx: 'kx1' });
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

  test('absent cookies ship as null under the switch', () => {
    const a = manager(true).getAttributionData();
    expect(a).toHaveProperty('_gcl_au');
    expect(a._gcl_au ?? null).toBeNull();
    expect(a.ga_session_id).toBeNull();
    expect(a.ajs_anonymous_id).toBeNull();
  });
});

describe('switch on: marketing declined', () => {
  test('new click ids and ad cookies are stripped; GA4 session and Segment id stay', () => {
    setPage(ALL_PARAMS);
    setAllCookies();
    const a = manager(true, false).getAttributionData();
    for (const key of ['tblcid', 'mgidcid', 'awc', 'obclid', 'gclsrc', 'igshid', 'mc_cid', '_kx', '_gcl_au', '_rdt_uuid', 'clickId']) {
      expect(a).not.toHaveProperty(key);
    }
    expect(a.ga_session_id).toBe('1700000123');
    expect(a.ajs_anonymous_id).toBe('seg-anon-1');
  });

  test('none of the new ids is kept in the stored touches', () => {
    setPage('?tblcid=tb1&_kx=kx1&igshid=ig1');
    manager(true, false).getAttributionData();
    // (The landing page URL is stored as before; only the id fields are left out.)
    for (const key of ['dl_dl_first_touch', 'dl_dl_last_touch']) {
      const touch = JSON.parse(localStorage.getItem(key) || '{}');
      expect(touch).not.toHaveProperty('tblcid');
      expect(touch).not.toHaveProperty('_kx');
      expect(touch).not.toHaveProperty('igshid');
      expect(touch.clickId).toBeUndefined();
    }
  });
});
