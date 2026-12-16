/**
 * Pinterest Tag in the Container, through the destination pixels module
 * (dl.pixels.<v>.js): loaded like Pinterest's base code (pintrk stub,
 * core.js, pintrk('load') + pintrk('page')), only with marketing consent,
 * never next to another Pinterest install, and every pintrk('track') carries
 * the event_id the Pinterest sender puts on the server copy (cases:
 * src/pixels/pinterest-parity.json, a verbatim copy of the worker's
 * postback/tests/__fixtures__/pinterest-pixel-parity.json; sha256 pinned on
 * both sides).
 */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ContainerManager } from './container';
import { PIXELS_GLOBAL } from './destination-pixels';
import { createPixelsModule } from './pixels';
import { PINTEREST_TAG_EVENTS, PINTEREST_TAG_SCRIPT, pinterestEventParameters, pinterestTagOnPage } from './pixels/pinterest';
import parity from './pixels/pinterest-parity.json';

/** Same value as the worker's postback/tests/pinterest-pixel-parity.test.js FIXTURE_SHA256. */
const FIXTURE_SHA256 = '9ebb3480323efa36540188da8e539d046a22daacb17687decba0321ba0d4363f';
const TAG = '2612345678901';
const EVENTS = { purchase: 'checkout', product_added: 'add_to_cart', signup: 'signup', pageview: 'page_visit', bad: 'not_a_name' };

const pintrkCalls = (): unknown[][] => {
  const pintrk = (window as any).pintrk;
  return pintrk && pintrk.queue ? Array.from(pintrk.queue as unknown[][]).map((args) => Array.from(args)) : [];
};
const tracks = () => pintrkCalls().filter((call) => call[0] === 'track');
const tagScripts = () => Array.from(document.querySelectorAll('script')).map((s) => s.src).filter((src) => src === PINTEREST_TAG_SCRIPT);

function respond(pixels: Record<string, unknown>): void {
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ scripts: [], pixels }) })) as unknown as typeof fetch;
}
const pinterest = (extra: Record<string, unknown> = {}) => ({ pinterest: { enabled: true, tag_id: TAG, events: EVENTS, values: ['purchase', 'product_added'], ...extra } });
function clearGlobal(key: string): void {
  try { delete (window as any)[key]; } catch { (window as any)[key] = undefined; }
}
function resetPage(): void {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  for (const key of ['pintrk', 'Shopify', 'globalPrivacyControl', '__uspapi', '__datalyrLandingPageView', PIXELS_GLOBAL]) clearGlobal(key);
  delete (navigator as any).globalPrivacyControl;
  Object.defineProperty(navigator, 'doNotTrack', { configurable: true, value: null });
}
/** core.js arriving: Pinterest's own pintrk replaces our stub (recording into the same queue). */
function coreLoads(): void {
  const stub = (window as any).pintrk;
  const real: any = (...args: unknown[]) => { real.queue.push(args); };
  real.queue = stub?.queue ?? [];
  (window as any).pintrk = real;
}
async function started(options: { canForward?: () => boolean; core?: boolean } = {}): Promise<ContainerManager> {
  const { core = true, ...rest } = options;
  const manager = new ContainerManager({ workspaceId: 'ws', sdkVersion: '1.9.10', ...rest });
  await manager.init();
  await manager.destinationPixelStatus('pinterest');
  if (core) coreLoads();
  return manager;
}

describe('Pinterest Tag: loading, gating and sending', () => {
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

  test('loads core.js once, then pintrk load + page; no personal data in load', async () => {
    respond(pinterest());
    manager = await started({ core: false });
    expect(await manager.destinationPixelStatus('pinterest')).toBe('loaded');
    expect(tagScripts()).toEqual([PINTEREST_TAG_SCRIPT]);
    expect(pintrkCalls()).toEqual([['load', TAG], ['page']]);
  });

  test('no config, disabled, or a malformed tag id: nothing loads', async () => {
    for (const pixels of [{}, { pinterest: { enabled: false, tag_id: TAG } }, { pinterest: { enabled: true, tag_id: 'abc' } }]) {
      respond(pixels);
      manager = await started({ core: false });
      expect(tagScripts()).toEqual([]);
      manager.cleanupAllIframes();
      resetPage();
      document.head.appendChild(document.createElement('script'));
      (window as any)[PIXELS_GLOBAL] = createPixelsModule();
    }
  });

  test('without marketing consent nothing loads', async () => {
    respond(pinterest());
    manager = await started({ canForward: () => false, core: false });
    expect(tagScripts()).toEqual([]);
    expect((window as any).pintrk).toBeUndefined();
  });

  test('another Pinterest Tag already on the page: companion, nothing loaded or sent', async () => {
    const theirs = document.createElement('script');
    theirs.src = PINTEREST_TAG_SCRIPT;
    document.head.appendChild(theirs);
    respond(pinterest());
    manager = await started({ core: false });
    expect(await manager.destinationPixelStatus('pinterest')).toBe('companion');
    expect(await manager.trackToPixels('purchase', { value: 10, currency: 'USD', order_id: 'o1' }, 'e1')).toEqual([]);
    expect(pinterestTagOnPage(TAG)).toBe(true);
  });

  test('mapped events go out with the SDK event id; unmapped and page views without a rule do not', async () => {
    respond(pinterest({ events: { purchase: 'checkout', product_added: 'add_to_cart' } }));
    manager = await started();
    expect(await manager.trackToPixels('purchase', { value: 49.99, currency: 'USD', order_id: 'Ord-77' }, 'evt-1')).toEqual(['pinterest']);
    expect(await manager.trackToPixels('product_added', { value: 20, currency: 'EUR', order_id: 'not-sent' }, 'evt-2')).toEqual(['pinterest']);
    expect(await manager.trackToPixels('pageview', {}, 'evt-3')).toEqual([]);
    expect(await manager.trackToPixels('unknown', {}, 'evt-4')).toEqual([]);
    expect(tracks()).toEqual([
      ['track', 'checkout', { event_id: 'evt-1', value: 49.99, currency: 'USD', order_id: 'Ord-77' }],
      ['track', 'addtocart', { event_id: 'evt-2', value: 20, currency: 'EUR' }],
    ]);
  });

  test('a checkout weaker than the server copy (no value allowed, or zero) is left to the server', async () => {
    respond(pinterest({ values: [] }));
    manager = await started();
    expect(await manager.trackToPixels('purchase', { value: 10, currency: 'USD', order_id: 'o1' }, 'e1')).toEqual([]);
    expect(await manager.trackToPixels('signup', { value: 5 }, 'e2')).toEqual(['pinterest']);
    expect(tracks()).toEqual([['track', 'signup', { event_id: 'e2' }]]);
  });

  test('a call on our stub the Container did not make (a later install) makes us stand down', async () => {
    respond(pinterest());
    manager = await started({ core: false });
    (window as any).pintrk('load', '9999999999999');
    expect(await manager.trackToPixels('signup', {}, 'e1')).toEqual([]);
    coreLoads();
    expect(await manager.trackToPixels('signup', {}, 'e2')).toEqual([]);
  });

  test('core.js replacing the stub is adopted: events keep flowing through Pinterest\'s pintrk', async () => {
    respond(pinterest());
    manager = await started({ core: false });
    expect(await manager.trackToPixels('signup', {}, 'e1')).toEqual([]); // queued, not yet delivered
    coreLoads();
    expect(await manager.trackToPixels('signup', {}, 'e2')).toEqual(['pinterest']);
    expect(tracks().map((call) => (call[2] as any).event_id)).toEqual(['e1', 'e2']);
  });
  test("consent_tools: the Pinterest Tag is not loaded while the 'pinterest' rule is not met (deferred for the release)", async () => {
    respond(pinterest());
    manager = new ContainerManager({ workspaceId: 'ws', sdkVersion: '1.10.0', destinationGate: (key) => key !== 'pinterest' });
    await manager.init();
    expect(manager.heldDestinations().deferred).toEqual(['pinterest']);
    expect(tagScripts()).toHaveLength(0);
  });
});

describe('Pinterest parity with the Conversions API sender (pinterest-parity.json)', () => {
  test('the fixture is the shared copy (sha256 pinned on both sides)', () => {
    const raw = readFileSync(join(__dirname, 'pixels', 'pinterest-parity.json'));
    expect(createHash('sha256').update(raw).digest('hex')).toBe(FIXTURE_SHA256);
  });

  test.each(parity.cases.filter((c: any) => c.expected.browser !== false).map((c: any) => [c.name, c]))('%s', (_name, c: any) => {
    // Ingest hands the Tag the sender's event_name (the worker test proves that half).
    const name = c.expected.event_name;
    expect(PINTEREST_TAG_EVENTS[name]).toBe(c.expected.tag_event);
    const params = pinterestEventParameters({
      name, eventId: c.event.event_id, ids: c.event.event_data, properties: c.event.event_data, data: c.event.event_data, sendValue: true,
    });
    if (name === 'checkout' && !(c.event.event_data.value > 0)) { expect(params).toBeNull(); return; }
    expect(params).not.toBeNull();
    expect(params!.event_id).toBe(c.expected.event_id);
    expect(params!.order_id ?? null).toBe(c.expected.order_id);
  });
});
