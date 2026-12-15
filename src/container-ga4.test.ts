/**
 * GA4 tag in the Container, through the destination pixels module
 * (dl.pixels.<v>.js): reuses any gtag.js on the page (never a second load),
 * joins its own gtag group, never runs next to another config of the same
 * measurement id, sends purchases only, each with transaction_id = the order
 * reference the GA4 sender puts on the server copy (cases: src/pixels/ga4-parity.json,
 * a verbatim copy of the worker's postback/tests/__fixtures__/ga4-pixel-parity.json).
 */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ContainerManager } from './container';
import { PIXELS_GLOBAL, pixelIdFields } from './destination-pixels';
import { createPixelsModule } from './pixels';
import { GA4_GROUP, GA4_GTAG_SCRIPT, ga4ConfiguredOnPage, ga4TransactionId } from './pixels/ga4';

/** sha256 of ga4-parity.json; the worker's postback/tests/ga4-pixel-parity.test.js pins the same value. */
const PARITY_SHA256 = 'e0158ce4843ce7dd60219d80b7e9e0e578c32b18e6483d4edd1d8d79a8649ab2';
const MID = 'G-GOLDEN123';

function calls(): unknown[][] {
  const layer = (window as any).dataLayer;
  return Array.isArray(layer) ? layer.map((entry: ArrayLike<unknown>) => Array.from(entry)) : [];
}
/** Raw: gtag.js acts only on `arguments` entries, so ours must be exactly that (never normalised here). */
const isArguments = (entry: unknown) => Object.prototype.toString.call(entry) === '[object Arguments]';
const rawOurs = () => ((window as any).dataLayer as unknown[]).filter((entry: any) =>
  (entry?.[0] === 'config' && entry?.[1] === MID) || (entry?.[0] === 'event' && entry?.[1] === 'purchase' && entry?.[2]?.send_to === MID));
const purchases = () => calls().filter((call) => call[0] === 'event' && call[1] === 'purchase');
const gtagScripts = () => Array.from(document.querySelectorAll('script')).map((s) => s.src).filter((src) => src.startsWith(GA4_GTAG_SCRIPT));

function respond(pixels: Record<string, unknown>): void {
  global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ scripts: [], pixels }) })) as unknown as typeof fetch;
}
function ga4(extra: Record<string, unknown> = {}) {
  return { ga4: { enabled: true, measurement_id: MID, events: { purchase: 'purchase' }, values: ['purchase'], currencies: {}, ...extra } };
}
function clearGlobal(key: string): void {
  try { delete (window as any)[key]; } catch { (window as any)[key] = undefined; }
}
function resetPage(): void {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  for (const key of ['gtag', 'dataLayer', 'google_tag_manager', 'Shopify', 'globalPrivacyControl', '__uspapi', '__datalyrLandingPageView', PIXELS_GLOBAL]) clearGlobal(key);
}
async function started(): Promise<ContainerManager> {
  const manager = new ContainerManager({ workspaceId: 'ws', sdkVersion: '1.10.0' });
  await manager.init();
  await manager.destinationPixelStatus('ga4');
  return manager;
}
const gtagRuns = () => { (window as any).google_tag_manager = { [MID]: {} }; };

describe('GA4 tag: loading', () => {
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

  test('no gtag on the page: loads gtag.js once and configures the stream in its own group', async () => {
    respond(ga4());
    manager = await started();
    expect(await manager.destinationPixelStatus('ga4')).toBe('loaded');
    expect(gtagScripts()).toEqual([`${GA4_GTAG_SCRIPT}?id=${MID}`]);
    expect(calls().filter((c) => c[0] === 'config')).toEqual([['config', MID, { groups: GA4_GROUP }]]);
  });

  test("the Container's Google tag is on: its gtag.js and gtag are reused, nothing loads twice", async () => {
    respond({ google: { enabled: true, tag_id: 'AW-123456' }, ...ga4() });
    manager = await started();
    expect(await manager.destinationPixelStatus('ga4')).toBe('loaded');
    expect(gtagScripts()).toEqual([`${GA4_GTAG_SCRIPT}?id=AW-123456`]);
    expect(calls().filter((c) => c[0] === 'config').map((c) => c[1])).toEqual(['AW-123456', MID]);
  });

  test("the Container's Google tag stub pushes plain Arrays: our config and purchase still go in as `arguments` objects", async () => {
    respond({ google: { enabled: true, tag_id: 'AW-123456' }, ...ga4() });
    manager = await started();
    gtagRuns();
    expect(await manager.trackToPixels('purchase', { order_id: 'Ord-9', value: 20, currency: 'USD' }, 'e1')).toContain('ga4');
    const ours = rawOurs();
    expect(ours.map((entry: any) => entry[0])).toEqual(['config', 'event']);
    for (const entry of ours) {
      expect(isArguments(entry)).toBe(true);
      expect(Array.isArray(entry)).toBe(false);
    }
  });

  test("an Array-pushing window.gtag (any page's) never carries our commands", async () => {
    (window as any).dataLayer = [];
    (window as any).gtag = function gtag(...args: unknown[]) { (window as any).dataLayer.push(args); };
    respond(ga4());
    manager = await started();
    gtagRuns();
    await manager.trackToPixels('purchase', { order_id: 'Ord-8', value: 20, currency: 'USD' }, 'e1');
    const ours = rawOurs();
    expect(ours).toHaveLength(2);
    expect(ours.every(isArguments)).toBe(true);
  });

  test("the site already configures this measurement id: companion, no config and no sends from us", async () => {
    const snippet = document.createElement('script');
    snippet.text = `window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments)}gtag('config', '${MID}');`;
    document.head.appendChild(snippet);
    expect(ga4ConfiguredOnPage(MID)).toBe(true);
    respond(ga4());
    manager = await started();
    expect(await manager.destinationPixelStatus('ga4')).toBe('companion');
    expect(gtagScripts()).toEqual([]);
    await manager.trackToPixels('purchase', { order_id: 'Ord-1', value: 20, currency: 'USD' }, 'e1');
    expect(purchases()).toEqual([]);
  });

  test('gate off (no pixels.ga4), disabled or a malformed id: nothing loads', async () => {
    for (const pixels of [{}, { ga4: { enabled: false, measurement_id: MID } }, { ga4: { enabled: true, measurement_id: 'UA-1' } }]) {
      respond(pixels);
      manager = await started();
      expect(gtagScripts()).toEqual([]);
      manager.cleanupAllIframes();
      resetPage();
      document.head.appendChild(document.createElement('script'));
      (window as any)[PIXELS_GLOBAL] = createPixelsModule();
    }
  });
});

describe('GA4 tag: sending', () => {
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

  test('a mapped purchase: transaction_id = the order reference, the server value and currency, send_to the stream', async () => {
    respond(ga4());
    manager = await started();
    gtagRuns();
    const delivered = await manager.trackToPixels('purchase', { order_id: 'Ord-77', value: 49.99, currency: 'eur' }, 'e1');
    expect(delivered).toContain('ga4');
    expect(purchases()).toEqual([['event', 'purchase', { send_to: MID, transaction_id: 'Ord-77', value: 49.99, currency: 'EUR' }]]);
  });

  test('never sent: no order reference, a value the server would not send, an unmapped or page event', async () => {
    respond(ga4({ events: { purchase: 'purchase', lead: 'generate_lead' } }));
    manager = await started();
    gtagRuns();
    await manager.trackToPixels('purchase', { value: 10, currency: 'USD' }, 'e1');
    await manager.trackToPixels('purchase', { order_id: '  ', value: 10, currency: 'USD' }, 'e2');
    await manager.trackToPixels('purchase', { order_id: 'Ord-1', value: 0, currency: 'USD' }, 'e3');
    await manager.trackToPixels('lead', { order_id: 'Ord-1', value: 5 }, 'e4');
    await manager.trackToPixels('pageview', {}, 'e5');
    expect(calls().filter((c) => c[0] === 'event')).toEqual([]);
  });

  test('a config of the same id added AFTER ours (GTM, a late snippet): the Container stands down', async () => {
    respond(ga4());
    manager = await started();
    gtagRuns();
    (window as any).gtag('config', MID); // someone else's, through our own gtag
    expect(await manager.trackToPixels('purchase', { order_id: 'Ord-2', value: 20, currency: 'USD' }, 'e1')).not.toContain('ga4');
    expect(purchases()).toEqual([]);
  });

  test('window.gtag replaced after load (gtag.js, a consent tool): our purchase still lands in dataLayer as `arguments`', async () => {
    respond(ga4());
    manager = await started();
    gtagRuns();
    const seen: unknown[][] = [];
    (window as any).gtag = (...args: unknown[]) => { seen.push(args); };
    await manager.trackToPixels('purchase', { order_id: 'Ord-3', value: 20, currency: 'USD' }, 'e1');
    expect(seen).toEqual([]);
    const sent = rawOurs().filter((entry: any) => entry[0] === 'event');
    expect(sent).toHaveLength(1);
    expect(isArguments(sent[0])).toBe(true);
    expect(Array.from(sent[0] as ArrayLike<unknown>)).toEqual(['event', 'purchase', { send_to: MID, transaction_id: 'Ord-3', value: 20, currency: 'USD' }]);
  });
});

describe('GA4 transaction_id parity (ga4-parity.json, verbatim from the worker)', () => {
  const bytes = readFileSync(join(__dirname, 'pixels', 'ga4-parity.json'));
  const { cases } = JSON.parse(bytes.toString('utf8'));
  test('the fixture is byte-identical to the worker copy (sha256 pinned on both sides)', () => {
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(PARITY_SHA256);
  });
  test.each(cases.map((c: any) => [c.name, c]) as Array<[string, any]>)('%s', (_name: string, c: any) => {
    const expected = c.expected.transaction_id ?? undefined;
    expect(ga4TransactionId({ purchase: c.expected.purchase, properties: c.event.event_data })).toBe(expected);
    // Through the raw id fields the Container hands the module: same answer.
    expect(ga4TransactionId({ purchase: c.expected.purchase, properties: pixelIdFields(c.event.event_data) })).toBe(expected);
  });
});
