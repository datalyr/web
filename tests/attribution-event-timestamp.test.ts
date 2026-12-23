// The touch record's `timestamp` / `captured_at` / `expires_at` must not ride on events.
//
// On a visit with no new attribution signal, getAttributionData() replaces `current`
// with the stored last (or first) touch. Spreading that record copied its capture time
// (`timestamp`, up to the 90-day window old) and its storage bookkeeping (`captured_at`,
// `expires_at`) into every event's properties through assignMissing. Downstream
// consumers read `timestamp` as the event time, so a returning visitor's purchase
// was dated to the original ad click. The touch times stay available under their
// own names (first_touch_timestamp / last_touch_timestamp); storage keeps all three,
// because expiry reads them.
export {};

import { AttributionManager } from '../src/attribution';
import { storage } from '../src/storage';

type DatalyrSdkModule = typeof import('../src/index');

const DAY = 86400000;
const BAGGAGE = ['timestamp', 'captured_at', 'expires_at'];

function withUrl(search: string) {
  window.history.replaceState({}, '', `/landing${search}`);
}

/** Store a paid last touch from a landing `daysAgo` days back. */
function seedTouch(daysAgo: number) {
  const realNow = Date.now;
  const then = realNow() - daysAgo * DAY;
  Date.now = () => then;
  try {
    withUrl('?utm_source=facebook&utm_medium=paid&utm_campaign=spring');
    new AttributionManager({} as never).getAttributionData();
  } finally {
    Date.now = realNow;
  }
  withUrl('');
  return then;
}

function loadSdk(): DatalyrSdkModule {
  let sdk!: DatalyrSdkModule;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sdk = require('../src/index') as DatalyrSdkModule;
  });
  return sdk;
}

async function makeSdk() {
  const instance = loadSdk().createDatalyrInstance();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  instance.init({
    workspaceId: 'ws-event-timestamp',
    enableContainer: false,
    enableFingerprinting: false,
    enablePerformanceTracking: false,
    trackPageViews: false,
    trackSPA: false,
    stripePaymentLinks: false,
  } as any);
  await instance.ready();
  return instance;
}

/** event_data of every event the instance builds. */
function captureEventData(instance: any): Array<{ name: string; data: any }> {
  const seen: Array<{ name: string; data: any }> = [];
  const original = instance.createEventPayload.bind(instance);
  instance.createEventPayload = (name: string, ...rest: any[]) => {
    const payload = original(name, ...rest);
    seen.push({ name, data: payload.event_data });
    return payload;
  };
  return seen;
}

describe('touch bookkeeping stays off events', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    delete (window as any).datalyr;
    withUrl('');
  });

  afterEach(() => {
    delete (window as any).datalyr;
    jest.restoreAllMocks();
  });

  it('returning visitor, no signal: no timestamp/captured_at/expires_at, last_touch_timestamp kept', () => {
    const touchedAt = seedTouch(30);

    const data = new AttributionManager({} as never).getAttributionData();

    // Still attributed to the stored touch.
    expect(data.source).toBe('facebook');
    expect(data.campaign).toBe('spring');
    for (const k of BAGGAGE) expect(data).not.toHaveProperty(k);
    expect(data.last_touch_timestamp).toBe(touchedAt);
    expect(data.first_touch_timestamp).toBe(touchedAt);
    expect(data.days_since_first_touch).toBe(30);
  });

  it('fresh signal: the capture time is not returned either', () => {
    withUrl('?utm_source=google&utm_medium=cpc&utm_campaign=brand');
    const data = new AttributionManager({} as never).getAttributionData();
    expect(data.source).toBe('google');
    for (const k of BAGGAGE) expect(data).not.toHaveProperty(k);
  });

  it('leaves dl_first_touch / dl_last_touch unchanged', () => {
    const touchedAt = seedTouch(30);
    const firstBefore = storage.get('dl_first_touch');
    const lastBefore = storage.get('dl_last_touch');
    expect(lastBefore.timestamp).toBe(touchedAt);
    expect(lastBefore.captured_at).toBe(touchedAt);
    expect(lastBefore.expires_at).toBe(touchedAt + 90 * DAY);

    new AttributionManager({} as never).getAttributionData();

    expect(storage.get('dl_first_touch')).toEqual(firstBefore);
    expect(storage.get('dl_last_touch')).toEqual(lastBefore);
  });

  it('a fresh signal still stores timestamp/captured_at/expires_at on the touch', () => {
    withUrl('?utm_source=google&utm_medium=cpc&utm_campaign=brand');
    new AttributionManager({} as never).getAttributionData();
    const last = storage.get('dl_last_touch');
    expect(typeof last.timestamp).toBe('number');
    expect(typeof last.captured_at).toBe('number');
    expect(last.expires_at).toBe(last.captured_at + 90 * DAY);
  });

  it('track() on a returning visit: event properties carry no touch bookkeeping', async () => {
    const touchedAt = seedTouch(30);
    const sdk = await makeSdk();
    const events = captureEventData(sdk);

    sdk.track('purchase', { value: 49 });

    const purchase = events.find((e) => e.name === 'purchase')!;
    expect(purchase.data.source).toBe('facebook');
    for (const k of BAGGAGE) expect(purchase.data).not.toHaveProperty(k);
    expect(purchase.data.last_touch_timestamp).toBe(touchedAt);
  });

  it('a site-set track({ timestamp }) still wins', async () => {
    seedTouch(30);
    const sdk = await makeSdk();
    const events = captureEventData(sdk);

    sdk.track('purchase', { value: 49, timestamp: 1765500000000 });

    const purchase = events.find((e) => e.name === 'purchase')!;
    expect(purchase.data.timestamp).toBe(1765500000000);
    expect(purchase.data).not.toHaveProperty('captured_at');
    expect(purchase.data).not.toHaveProperty('expires_at');
  });
});
