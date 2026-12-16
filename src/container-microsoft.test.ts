/**
 * Microsoft UET tag in the Container, through the destination pixels module
 * (dl.pixels.<v>.js): loaded like Microsoft's base code (uetq queue, bat.js,
 * new UET({ ti }) + pageLoad), only with marketing consent and without DNT /
 * GPC / a US opt-out, never next to another UET install, and every
 * push('event') carries the eventId and eventName the Conversions API sender
 * (datalyr/datalyr infra/cloudflare/postback/platforms/microsoft.js) sends.
 */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { ContainerManager } from './container';
import { PIXELS_GLOBAL } from './destination-pixels';
import { createPixelsModule } from './pixels';
import { MICROSOFT_UET_SCRIPT, microsoftEventParameters, microsoftTagOnPage } from './pixels/microsoft';

const PARITY_BYTES = readFileSync(`${__dirname}/pixels/__fixtures__/microsoft-event-id-parity.json`);
const PARITY = JSON.parse(PARITY_BYTES.toString('utf8'));
/** The same constant sits in datalyr/datalyr infra/cloudflare/postback/tests/microsoft.test.js. */
const PARITY_SHA256 = '26917facc0d0c9cf952cd72593d495c41380b8aa7ed11f227f1938622ede16b8';
const TAG: string = PARITY.tag_id;

/** Every call the UET object received (bat.js replays the queue into it). */
let uetCalls: unknown[][] = [];
class FakeUET {
  ti: string;
  constructor(options: { ti: string; q: unknown[] }) {
    this.ti = options.ti;
    // The UET queue is flat, as on Microsoft's own snippet: push('event', action, params) adds three items.
    const q = Array.from(options.q || []);
    for (let i = 0; i < q.length; i++) {
      if (q[i] === 'event' || q[i] === 'consent') { uetCalls.push(q.slice(i, i + 3)); i += 2; } else uetCalls.push([q[i]]);
    }
  }
  push(...args: unknown[]): void { uetCalls.push(args); }
}

const uetScripts = () => Array.from(document.querySelectorAll('script')).filter((s) => s.src === MICROSOFT_UET_SCRIPT) as HTMLScriptElement[];
/** bat.js arriving: UET exists, then the script's onload runs Microsoft's base code. */
function batLoads(): void {
  (window as any).UET = FakeUET;
  for (const script of uetScripts()) (script.onload as any)?.call(script, new Event('load'));
}
const events = () => uetCalls.filter((call) => call[0] === 'event');

function respond(pixels: Record<string, unknown>): jest.Mock {
  const fetchMock = jest.fn(async () => ({ ok: true, json: async () => ({ scripts: [], pixels }) }));
  global.fetch = fetchMock as unknown as typeof fetch;
  return fetchMock;
}
function microsoft(extra: Record<string, unknown> = {}) {
  const events: Record<string, string> = {};
  for (const c of PARITY.cases) if (c.expect.eventType === 'custom') events[c.rule.trigger_event_name] = c.expect.eventName;
  return { microsoft: { enabled: true, tag_id: TAG, events, values: ['purchase'], ...extra } };
}
function clearGlobal(key: string): void {
  try { delete (window as any)[key]; } catch { (window as any)[key] = undefined; }
}
function resetPage(): void {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  for (const key of ['uetq', 'UET', 'Shopify', 'globalPrivacyControl', '__uspapi', '__datalyrLandingPageView', PIXELS_GLOBAL]) clearGlobal(key);
  delete (navigator as any).globalPrivacyControl;
  Object.defineProperty(navigator, 'doNotTrack', { configurable: true, value: null });
  document.cookie = 'usprivacy=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
}
async function started(options: { canForward?: () => boolean; bat?: boolean } = {}): Promise<ContainerManager> {
  const { bat = true, ...rest } = options;
  const manager = new ContainerManager({ workspaceId: 'ws', sdkVersion: '1.10.0', ...rest });
  await manager.init();
  await manager.destinationPixelStatus('microsoft');
  if (bat) batLoads();
  return manager;
}

describe('Microsoft UET tag', () => {
  const originalFetch = global.fetch;
  let manager: ContainerManager | undefined;
  beforeEach(() => {
    uetCalls = [];
    document.head.appendChild(document.createElement('script'));
    (window as any)[PIXELS_GLOBAL] = createPixelsModule();
  });
  afterEach(() => {
    manager?.cleanupAllIframes();
    manager = undefined;
    global.fetch = originalFetch;
    resetPage();
  });

  test('parity fixture: byte-identical to the datalyr/datalyr copy (sha256 pinned on both sides)', () => {
    expect(createHash('sha256').update(PARITY_BYTES).digest('hex')).toBe(PARITY_SHA256);
  });

  test("loads like Microsoft's base code: bat.js, new UET({ ti }), then pageLoad", async () => {
    respond(microsoft());
    manager = await started();
    expect(await manager.destinationPixelStatus('microsoft')).toBe('loaded');
    expect(uetScripts()).toHaveLength(1);
    expect((window as any).uetq).toBeInstanceOf(FakeUET);
    expect((window as any).uetq.ti).toBe(TAG);
    expect(uetCalls).toEqual([['consent', 'default', { ad_storage: 'granted' }], ['pageLoad']]);
  });

  test('a consent banner\'s consent-only window.uetq is adopted, not read as another install; its later consent calls do not stop us', async () => {
    (window as any).uetq = ['consent', 'default', { ad_storage: 'denied' }];
    respond(microsoft());
    manager = await started();
    expect(await manager.destinationPixelStatus('microsoft')).toBe('loaded');
    expect(uetCalls).toEqual([['consent', 'default', { ad_storage: 'denied' }], ['pageLoad']]);
    (window as any).uetq.push('consent', 'update', { ad_storage: 'granted' });
    uetCalls = [];
    expect(await manager.trackToPixels('lead', {}, 'e1')).toEqual(['microsoft']);
    expect(events()).toHaveLength(1);
  });

  test('parity: each custom case pushes the server\'s eventName with event_id = the server\'s eventId', async () => {
    respond(microsoft());
    manager = await started();
    for (const c of PARITY.cases) {
      uetCalls = [];
      const delivered = await manager.trackToPixels(c.rule.trigger_event_name, { value: 25, currency: 'USD', order_id: c.event.order_id }, c.event.event_id);
      if (c.expect.eventType === 'custom') {
        expect(delivered).toEqual(['microsoft']);
        expect(events()).toHaveLength(1);
        const [, action, parameters] = events()[0] as [string, string, Record<string, unknown>];
        expect(action).toBe(c.expect.eventName);
        expect(parameters.event_id).toBe(c.expect.eventId);
        expect(JSON.stringify(parameters)).not.toContain('ORDER-1001');
      } else {
        expect(delivered).toEqual([]);
        expect(events()).toEqual([]);
      }
    }
  });

  test('values only where ingest allows them; a purchase without a value above 0 stays with the server', () => {
    expect(microsoftEventParameters({ value: 25 }, { action: 'purchase', eventId: 'e1', sendValue: true }))
      .toEqual({ event_id: 'e1', revenue_value: 25, currency: 'USD' });
    expect(microsoftEventParameters({ value: 25 }, { action: 'purchase', eventId: 'e1', sendValue: false })).toBeNull();
    expect(microsoftEventParameters({ value: 0 }, { action: 'purchase', eventId: 'e1', sendValue: true })).toBeNull();
    expect(microsoftEventParameters({ value: 9 }, { action: 'Sign Up', eventId: 'e1', sendValue: false })).toEqual({ event_id: 'e1' });
    expect(microsoftEventParameters({}, { action: 'lead', eventId: undefined, sendValue: false })).toBeNull();
  });

  test('before bat.js runs, events wait in the queue and are not reported delivered', async () => {
    respond(microsoft());
    manager = await started({ bat: false });
    expect(await manager.trackToPixels('lead', {}, 'evt-q')).toEqual([]);
    batLoads();
    expect(events()).toEqual([['event', 'lead', { event_id: 'evt-q' }]]);
  });

  test('another UET install already on the page: companion, nothing loaded', async () => {
    (window as any).uetq = [];
    respond(microsoft());
    manager = await started();
    expect(await manager.destinationPixelStatus('microsoft')).toBe('companion');
    expect(uetScripts()).toHaveLength(0);
    expect(await manager.trackToPixels('lead', {}, 'e1')).toEqual([]);
  });

  test('a call on our UET the Container did not make (another install reusing it): we stand down', async () => {
    respond(microsoft());
    manager = await started();
    (window as any).uetq.push('event', 'gtm_conversion', {});
    uetCalls = [];
    expect(await manager.trackToPixels('lead', {}, 'e1')).toEqual([]);
    expect(events()).toEqual([]);
  });

  test('a call on our queue before bat.js loads (a later snippet reusing it): we stand down', async () => {
    respond(microsoft());
    manager = await started({ bat: false });
    (window as any).uetq.push('pageLoad');
    batLoads();
    uetCalls = [];
    expect(await manager.trackToPixels('lead', {}, 'e1')).toEqual([]);
  });

  test('another install replacing window.uetq or adding bat.js later: we stand down', async () => {
    respond(microsoft());
    manager = await started();
    (window as any).uetq = new FakeUET({ ti: '999', q: [] });
    expect(await manager.trackToPixels('lead', {}, 'e1')).toEqual([]);
    expect(microsoftTagOnPage(TAG)).toBe(true);
  });

  test('a customer install of the SAME tag building a UET object on window.uetq: we stand down, nothing sent through it', async () => {
    respond(microsoft());
    manager = await started();
    (window as any).uetq = new FakeUET({ ti: TAG, q: (window as any).uetq });
    uetCalls = [];
    expect(await manager.trackToPixels('lead', {}, 'e1')).toEqual([]);
    expect(events()).toEqual([]);
    // Stays stood down.
    expect(await manager.trackToPixels('lead', {}, 'e2')).toEqual([]);
    expect(events()).toEqual([]);
  });

  test.each([
    ['no marketing consent', { canForward: () => false }, () => {}],
    ['DNT', {}, () => Object.defineProperty(navigator, 'doNotTrack', { configurable: true, value: '1' })],
    ['GPC', {}, () => { (window as any).globalPrivacyControl = true; }],
    ['US opt-out (usprivacy=1YY)', {}, () => { document.cookie = 'usprivacy=1YY; path=/'; }],
  ])('%s: the UET tag never loads', async (_name, options, setSignal) => {
    setSignal();
    respond(microsoft());
    manager = await started(options);
    expect(uetScripts()).toHaveLength(0);
    expect(await manager.trackToPixels('lead', {}, 'e1')).toEqual([]);
  });

  test('no config, disabled, or a malformed tag id: nothing loads', async () => {
    for (const pixels of [{}, { microsoft: { enabled: false, tag_id: TAG } }, { microsoft: { enabled: true, tag_id: 'abc' } }]) {
      respond(pixels);
      manager = await started();
      expect(uetScripts()).toHaveLength(0);
      manager.cleanupAllIframes();
      resetPage();
      document.head.appendChild(document.createElement('script'));
      (window as any)[PIXELS_GLOBAL] = createPixelsModule();
    }
  });
  test("consent_tools: the UET tag is not loaded while the 'microsoft' rule is not met (deferred for the release)", async () => {
    respond(microsoft());
    manager = new ContainerManager({ workspaceId: 'ws', sdkVersion: '1.10.0', destinationGate: (key) => key !== 'microsoft' });
    await manager.init();
    expect(manager.heldDestinations().deferred).toEqual(['microsoft']);
    expect(uetScripts()).toHaveLength(0);
  });
});
