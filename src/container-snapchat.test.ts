/**
 * Snap Pixel in the Container, through the destination pixels module
 * (dl.pixels.<v>.js): loaded like Snap's base code (snaptr stub, scevent.min.js,
 * snaptr('init')), no page view on load, only with marketing consent and
 * without DNT / GPC / a US opt-out, never next to another Snap install, and
 * every snaptr('track') carries client_dedup_id = the event id the Snapchat
 * sender puts on the server copy (cases: src/pixels/snapchat-parity.json, a
 * verbatim copy of the worker's postback/tests/__fixtures__/snapchat-pixel-parity.json).
 */
import { ContainerManager } from './container';
import { PIXELS_GLOBAL, pixelIdFields } from './destination-pixels';
import { createPixelsModule } from './pixels';
import { SNAP_PIXEL_SCRIPT, snapEventNameFor, snapPixelOnPage, snapTrackParameters } from './pixels/snapchat';
import parity from './pixels/snapchat-parity.json';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';

/** sha256 of snapchat-parity.json; the worker's postback/tests/snapchat-pixel-parity.test.js pins the same value. */
const PARITY_SHA256 = '39e5a00a124c8be346f9105ad7a237733c5c092874429bed70c74a165356ecfa';

const PIXEL: string = parity.pixel_id;
const EVENTS = { purchase: 'PURCHASE', signup: 'SIGN_UP', add_to_cart: 'ADD_CART', pageview: 'PAGE_VIEW', bad: 'not a name' };

function snapCalls(): unknown[][] {
  const snaptr = (window as any).snaptr;
  return snaptr && snaptr.queue ? Array.from(snaptr.queue as ArrayLike<ArrayLike<unknown>>).map((args) => Array.from(args)) : [];
}
const tracks = () => snapCalls().filter((call) => call[0] === 'track');
const snapScripts = () => Array.from(document.querySelectorAll('script')).map((s) => s.src).filter((src) => src === SNAP_PIXEL_SCRIPT);

function respond(pixels: Record<string, unknown>): jest.Mock {
  const fetchMock = jest.fn(async () => ({ ok: true, json: async () => ({ scripts: [], pixels }) }));
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}
function snap(extra: Record<string, unknown> = {}) {
  return { snapchat: { enabled: true, pixel_id: PIXEL, events: EVENTS, values: ['purchase', 'add_to_cart'], purchases: ['purchase'], ...extra } };
}
function clearGlobal(key: string): void {
  try { delete (window as any)[key]; } catch { (window as any)[key] = undefined; }
}
function resetPage(): void {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  for (const key of ['snaptr', 'Shopify', 'globalPrivacyControl', '__uspapi', '__datalyrLandingPageView', PIXELS_GLOBAL]) clearGlobal(key);
  delete (navigator as any).globalPrivacyControl;
  Object.defineProperty(navigator, 'doNotTrack', { configurable: true, value: null });
  document.cookie = 'usprivacy=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
}
/** scevent.min.js arriving: it attaches handleRequest, recorded into the same queue. */
function sceventLoads(): void {
  const snaptr = (window as any).snaptr;
  if (snaptr && snaptr.__datalyr) snaptr.handleRequest = (...args: unknown[]) => { snaptr.queue.push(args); };
}
async function started(options: { canForward?: () => boolean; scevent?: boolean } = {}): Promise<ContainerManager> {
  const { scevent = true, ...rest } = options;
  const manager = new ContainerManager({ workspaceId: 'ws', sdkVersion: '1.10.0', ...rest });
  await manager.init();
  await manager.destinationPixelStatus('snapchat');
  if (scevent) sceventLoads();
  return manager;
}

describe('Snap Pixel: loading and gating', () => {
  const originalFetch = global.fetch;
  let manager: ContainerManager | undefined;
  beforeEach(() => {
    document.head.appendChild(document.createElement('script'));
    (window as any)[PIXELS_GLOBAL] = createPixelsModule();
  });
  afterEach(() => {
    manager?.cleanupAllIframes();
    manager = undefined;
    global.fetch = originalFetch;
    resetPage();
  });

  test("loads like Snap's base code: snaptr stub, scevent.min.js, init; no page view on load", async () => {
    respond(snap());
    manager = await started();
    expect(await manager.destinationPixelStatus('snapchat')).toBe('loaded');
    expect(snapScripts()).toEqual([SNAP_PIXEL_SCRIPT]);
    expect(snapCalls()).toEqual([['init', PIXEL]]);
  });

  test('every mapped event carries client_dedup_id = the event id; PURCHASE adds transaction_id', async () => {
    respond(snap());
    manager = await started();
    expect(await manager.trackToPixels('purchase', { value: 49.99, currency: 'USD', order_id: 'Ord-77' }, 'evt_snap_purchase_1')).toEqual(['snapchat']);
    expect(await manager.trackToPixels('signup', {}, 'B6F1C2A0-7D1E-4C9B-9A51-0F7E1D2C3B4A')).toEqual(['snapchat']);
    expect(await manager.trackToPixels('pageview', {}, 'evt_snap_pv_1')).toEqual(['snapchat']);
    expect(await manager.trackToPixels('unmapped', {}, 'evt-x')).toEqual([]);
    expect(await manager.trackToPixels('bad', {}, 'evt-y')).toEqual([]);
    expect(tracks()).toEqual([
      ['track', 'PURCHASE', { client_dedup_id: 'evt_snap_purchase_1', transaction_id: 'Ord-77', price: 49.99, currency: 'USD' }],
      ['track', 'SIGN_UP', { client_dedup_id: 'B6F1C2A0-7D1E-4C9B-9A51-0F7E1D2C3B4A' }],
      ['track', 'PAGE_VIEW', { client_dedup_id: 'evt_snap_pv_1' }],
    ]);
  });

  test('no event id, or a PURCHASE without a value: nothing is sent (the server copy stands alone)', async () => {
    respond(snap());
    manager = await started();
    expect(await manager.trackToPixels('signup', {}, undefined)).toEqual([]);
    expect(await manager.trackToPixels('purchase', { value: 0, order_id: 'o1' }, 'e1')).toEqual([]);
    expect(await manager.trackToPixels('purchase', { order_id: 'o1' }, 'e2')).toEqual([]);
    expect(tracks()).toEqual([]);
  });

  test('scevent.min.js not run yet: the call waits in the queue and is not reported delivered', async () => {
    respond(snap());
    manager = await started({ scevent: false });
    expect(await manager.trackToPixels('signup', {}, 'e1')).toEqual([]);
    expect(tracks()).toEqual([['track', 'SIGN_UP', { client_dedup_id: 'e1' }]]);
  });

  test('no marketing consent: nothing loads, the module is not fetched', async () => {
    clearGlobal(PIXELS_GLOBAL);
    const fetchMock = respond(snap());
    manager = await started({ canForward: () => false });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((window as any).snaptr).toBeUndefined();
    expect(document.querySelectorAll('script[src]')).toHaveLength(0);
  });

  test.each([
    ['DNT', () => Object.defineProperty(navigator, 'doNotTrack', { configurable: true, value: '1' })],
    ['GPC (window)', () => { (window as any).globalPrivacyControl = true; }],
    ['GPC (navigator)', () => { (navigator as any).globalPrivacyControl = true; }],
    ['us_privacy 1YYN', () => { document.cookie = 'usprivacy=1YYN; path=/'; }],
  ])('%s: the Snap Pixel never loads', async (_name, setSignal) => {
    setSignal();
    respond(snap());
    manager = await started();
    expect((window as any).snaptr).toBeUndefined();
    expect(snapScripts()).toHaveLength(0);
    expect(await manager.trackToPixels('signup', {}, 'e1')).toEqual([]);
  });

  test('no config, disabled, or a malformed pixel id: nothing loads', async () => {
    for (const pixels of [{}, { snapchat: { enabled: false, pixel_id: PIXEL } }, { snapchat: { enabled: true, pixel_id: 'a b' } }]) {
      respond(pixels);
      manager = await started();
      expect((window as any).snaptr).toBeUndefined();
      expect(snapScripts()).toHaveLength(0);
      manager.cleanupAllIframes();
      resetPage();
      document.head.appendChild(document.createElement('script'));
      (window as any)[PIXELS_GLOBAL] = createPixelsModule();
    }
  });

  test('another Snap install on the page: the Container never loads or sends through it', async () => {
    const theirs: any = jest.fn();
    (window as any).snaptr = theirs;
    respond(snap());
    manager = await started();
    expect(await manager.destinationPixelStatus('snapchat')).toBe('companion');
    expect(await manager.trackToPixels('signup', {}, 'e1')).toEqual([]);
    expect(theirs).not.toHaveBeenCalled();
    expect(snapScripts()).toHaveLength(0);
  });

  test('another install added after ours: the Container stops sending', async () => {
    respond(snap());
    manager = await started();
    const foreign = document.createElement('script');
    foreign.src = 'https://sc-static.net/scevent.min.js?other';
    document.head.appendChild(foreign);
    expect(await manager.trackToPixels('signup', {}, 'e1')).toEqual([]);
    expect(tracks()).toEqual([]);
  });
  test("consent_tools: the Snap Pixel is not loaded while the 'snapchat' rule is not met (deferred for the release)", async () => {
    respond(snap());
    manager = new ContainerManager({ workspaceId: 'ws', sdkVersion: '1.10.0', destinationGate: (key) => key !== 'snapchat' });
    await manager.init();
    expect(manager.heldDestinations().deferred).toEqual(['snapchat']);
    expect(snapScripts()).toHaveLength(0);
  });
});

describe('Snap Pixel: window.snaptr changes after load', () => {
  const originalFetch = global.fetch;
  let manager: ContainerManager | undefined;
  beforeEach(() => {
    document.head.appendChild(document.createElement('script'));
    (window as any)[PIXELS_GLOBAL] = createPixelsModule();
  });
  afterEach(() => {
    manager?.cleanupAllIframes();
    manager = undefined;
    global.fetch = originalFetch;
    resetPage();
  });

  test("scevent.min.js replacing window.snaptr with Snap's own: adopted, sends keep going", async () => {
    respond(snap());
    manager = await started({ scevent: false });
    const sent: unknown[][] = [];
    const snaps: any = (...args: unknown[]) => { sent.push(args); };
    snaps.handleRequest = () => undefined;
    (window as any).snaptr = snaps;
    expect(await manager.trackToPixels('signup', {}, 'e1')).toEqual(['snapchat']);
    expect(await manager.trackToPixels('add_to_cart', { value: 20 }, 'e2')).toEqual(['snapchat']);
    expect(sent).toEqual([
      ['track', 'SIGN_UP', { client_dedup_id: 'e1' }],
      ['track', 'ADD_CART', { client_dedup_id: 'e2', price: 20, currency: 'USD' }],
    ]);
    // Replaced again after the adoption (not by us): stand down.
    (window as any).snaptr = Object.assign(() => undefined, { handleRequest: () => undefined });
    expect(await manager.trackToPixels('signup', {}, 'e3')).toEqual([]);
  });

  test('replaced by something that is not Snap\'s own snaptr: stand down', async () => {
    respond(snap());
    manager = await started();
    (window as any).snaptr = jest.fn();
    expect(await manager.trackToPixels('signup', {}, 'e1')).toEqual([]);
  });

  test('another install reusing our stub (a late GTM Snap tag): the Container stands down', async () => {
    respond(snap());
    manager = await started();
    expect(await manager.trackToPixels('signup', {}, 'e1')).toEqual(['snapchat']);
    (window as any).snaptr('init', 'their-pixel');
    (window as any).snaptr('track', 'PURCHASE');
    expect(await manager.trackToPixels('signup', {}, 'e2')).toEqual([]);
    expect(await manager.trackToPixels('purchase', { value: 5, order_id: 'o' }, 'e3')).toEqual([]);
    expect(tracks().filter((call) => (call[2] as any)?.client_dedup_id)).toEqual([['track', 'SIGN_UP', { client_dedup_id: 'e1' }]]);
  });
});

describe('Snap Pixel: currency', () => {
  test('a junk currency drops the price (and a PURCHASE), never a no-value event', () => {
    expect(snapTrackParameters({ eventId: 'e1', properties: {}, data: { currency: 'not money' } }, { purchase: false, sendValue: false }))
      .toEqual({ client_dedup_id: 'e1' });
    expect(snapTrackParameters({ eventId: 'e2', properties: {}, data: { value: 5, currency: 'not money' } }, { purchase: false, sendValue: true }))
      .toEqual({ client_dedup_id: 'e2' });
    expect(snapTrackParameters({ eventId: 'e3', properties: {}, data: { value: 5, currency: 'not money', order_id: 'o' } }, { purchase: true, sendValue: true }))
      .toBeNull();
  });
});

describe('Snap Pixel: other installs', () => {
  afterEach(resetPage);
  test('inline base code, a Shopify app pixel config naming the pixel id', () => {
    expect(snapPixelOnPage(PIXEL)).toBe(false);
    const inline = document.createElement('script');
    inline.type = 'text/plain'; // parsed, not run (jsdom would run it)
    inline.text = "(function(e,t,n){})(window,document,'https://sc-static.net/scevent.min.js'); snaptr('init', 'abc');";
    document.head.appendChild(inline);
    expect(snapPixelOnPage(PIXEL)).toBe(true);
    resetPage();
    expect(snapPixelOnPage(PIXEL, [{ configuration: JSON.stringify({ pixelId: PIXEL.toUpperCase() }) }])).toBe(true);
    expect(snapPixelOnPage(PIXEL, [{ configuration: JSON.stringify({ pixelId: 'other' }) }])).toBe(false);
  });
});

describe('Snap dedup parity (snapchat-parity.json, verbatim from the worker)', () => {
  test('the fixture is byte-identical to the worker copy (sha256 pinned on both sides)', () => {
    const bytes = readFileSync(join(__dirname, 'pixels', 'snapchat-parity.json'));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(PARITY_SHA256);
  });

  const cases: Array<[string, any]> = parity.cases.map((c: any) => [c.name, c]);
  test.each(cases)('%s', (_name, c) => {
    const trigger = c.rule.trigger_event_name;
    // Ingest lists the trigger under the sender's event name, or (server-only names) not at all.
    const config = { events: c.expected.browser === false ? {} : { [trigger]: c.expected.event_name } };
    const name = snapEventNameFor(trigger, config);
    if (c.expected.browser === false) {
      expect(name).toBeNull();
      return;
    }
    expect(name).toBe(c.expected.event_name);
    const purchase = name === 'PURCHASE';
    const data: Record<string, unknown> = c.event.event_data;
    const parameters = snapTrackParameters({ eventId: c.event.event_id, properties: data, data, ids: pixelIdFields(data) },
      { purchase, sendValue: true });
    expect(parameters).not.toBeNull();
    expect(parameters!.client_dedup_id).toBe(c.expected.client_dedup_id);
    expect(parameters!.transaction_id ?? null).toBe(purchase ? c.expected.transaction_id : null);
  });
});
