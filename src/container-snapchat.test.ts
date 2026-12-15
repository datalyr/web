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
