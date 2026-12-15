/**
 * Google Ads browser conversion (V1.1 P18 W6). The parity cases are
 * ./google-transaction-id-cases.json, a BYTE-FOR-BYTE copy of datalyr/datalyr
 * infra/cloudflare/postback/tests/fixtures/google-transaction-id-cases.json,
 * whose test runs the real Data Manager sender over the same cases (pattern:
 * ./pixels-id-contract.test.ts, here with one shared file). Update both together.
 */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ContainerManager } from './container';
import { googleConversionAccounts, googleConversionParams, googleTransactionId } from './google-conversion';

const FIXTURE = join(__dirname, 'google-transaction-id-cases.json');
// Pinned in the server test too (postback/tests/google-transaction-id.test.js).
const FIXTURE_SHA256 = '3c4f9a61ba8179e21514cc2968b1307dc91c2edf2b6cd20a75fe6ee92471316b';
const { cases } = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
  cases: Array<{ name: string; data: Record<string, unknown>; order_paths: string[] | null; event_id: string; expected: string; browser: string | null }>;
};
const SEND_TO = 'AW-123456789/AbC-dEf_1';

describe('transaction_id parity with the Data Manager sender', () => {
  test('the shared fixture is the pinned copy', () => {
    expect(createHash('sha256').update(readFileSync(FIXTURE)).digest('hex')).toBe(FIXTURE_SHA256);
  });
  test.each(cases.filter((c) => c.order_paths !== null).map((c) => [c.name, c] as const))('%s', (_name, c) => {
    // When the browser sends an id it is the server's (expected); otherwise none.
    if (c.browser !== null) expect(c.browser).toBe(c.expected);
    expect(googleTransactionId({ data: c.data, orderPaths: c.order_paths! })).toBe(c.browser ?? undefined);
    // Through the conversion call: the same id, or no call at all.
    const config = { events: { purchase: SEND_TO }, order_paths: { purchase: c.order_paths! } };
    const params = googleConversionParams(config, { name: 'purchase', data: c.data });
    if (c.browser === null) expect(params).toBeNull();
    else expect(params?.transaction_id).toBe(c.browser);
  });
});

describe('googleConversionParams', () => {
  const config = { events: { purchase: SEND_TO, lead: SEND_TO }, values: ['purchase'], currencies: { purchase: 'EUR' } };
  test('listed events only, never without an order reference or with a malformed target', () => {
    const order = { order_id: 'O-1' };
    expect(googleConversionParams(undefined, { name: 'purchase', data: order })).toBeNull();
    expect(googleConversionParams({}, { name: 'purchase', data: order })).toBeNull();
    expect(googleConversionParams(config, { name: 'signup', data: order })).toBeNull();
    expect(googleConversionParams(config, { name: 'lead', data: {} })).toBeNull();
    expect(googleConversionParams({ events: { lead: 'AW-1/x' } }, { name: 'lead', data: order })).toBeNull();
    expect(googleConversionParams({ events: { lead: SEND_TO } }, { name: 'toString', data: order })).toBeNull();
  });
  test('value and currency only where ingest allows the event value, read as the server reads it', () => {
    expect(googleConversionParams(config, { name: 'purchase', data: { order_id: 'O-1', value: '1,299.50' } }))
      .toEqual({ send_to: SEND_TO, transaction_id: 'O-1', value: 1299.5, currency: 'EUR' });
    expect(googleConversionParams(config, { name: 'purchase', data: { order_id: 'O-2', value: 5, currency: 'usd' } }))
      .toEqual({ send_to: SEND_TO, transaction_id: 'O-2', value: 5, currency: 'USD' });
    expect(googleConversionParams(config, { name: 'purchase', data: { order_id: 'O-3', value: 0 } }))
      .toEqual({ send_to: SEND_TO, transaction_id: 'O-3' });
    expect(googleConversionParams(config, { name: 'lead', data: { order_id: 'O-4', value: 5 } }))
      .toEqual({ send_to: SEND_TO, transaction_id: 'O-4' });
  });
  test('two triggers on one target for the same sale give one id', () => {
    const shared = { events: { purchase: SEND_TO, order_completed: SEND_TO } };
    const data = { order_id: 'O-9' };
    expect(googleConversionParams(shared, { name: 'purchase', data })?.transaction_id)
      .toBe(googleConversionParams(shared, { name: 'order_completed', data })?.transaction_id);
  });
  test('accounts: one gtag config per AW id', () => {
    expect(googleConversionAccounts({ events: { a: SEND_TO, b: 'AW-123456789/Other', c: 'AW-987654321/X', d: 'bad' } }))
      .toEqual(['AW-123456789', 'AW-987654321']);
    expect(googleConversionAccounts(undefined)).toEqual([]);
  });
});

describe('Container Google tag', () => {
  const originalFetch = global.fetch;
  let manager: ContainerManager;
  const google = { enabled: true, tag_id: 'GT-ABC123' };
  function arm(pixels: unknown) {
    manager = new ContainerManager({ workspaceId: 'workspace' });
    (manager as any).pixels = pixels;
    (window as any).gtag = jest.fn();
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ pixels }) });
  }
  afterEach(() => {
    manager?.cleanupAllIframes();
    global.fetch = originalFetch;
    delete (window as any).gtag;
    delete (navigator as any).globalPrivacyControl;
  });

  test('without conversions in the config: exactly today\'s single gtag event', async () => {
    arm({ google });
    expect(await manager.trackToPixels('purchase', { order_id: 'O-1', value: 12 }, 'e1')).toEqual(['google']);
    expect((window as any).gtag.mock.calls).toEqual([['event', 'purchase', { order_id: 'O-1', value: 12 }]]);
  });

  test('with conversions: the usual event on the main tag only, then the conversion with the server id', async () => {
    arm({ google: { ...google, conversions: { events: { purchase: SEND_TO }, values: [], currencies: {} } } });
    await manager.trackToPixels('purchase', { order_id: 'O-1', value: 12 }, 'e1');
    expect((window as any).gtag.mock.calls).toEqual([
      ['event', 'purchase', { order_id: 'O-1', value: 12, send_to: 'GT-ABC123' }],
      ['event', 'conversion', { send_to: SEND_TO, transaction_id: 'O-1' }],
    ]);
  });

  test('GPC visitor: no conversion call (the usual event is as today)', async () => {
    (navigator as any).globalPrivacyControl = true;
    arm({ google: { ...google, conversions: { events: { purchase: SEND_TO } } } });
    await manager.trackToPixels('purchase', { order_id: 'O-1' }, 'e1');
    expect((window as any).gtag.mock.calls.filter((call: unknown[]) => call[1] === 'conversion')).toEqual([]);
  });

  test('an event without an order reference sends no conversion', async () => {
    arm({ google: { ...google, conversions: { events: { lead: SEND_TO } } } });
    await manager.trackToPixels('lead', { plan: 'pro' }, 'e1');
    expect((window as any).gtag.mock.calls.filter((call: unknown[]) => call[1] === 'conversion')).toEqual([]);
  });

  test('with conversions: unlisted events and pixel-only co-fires send no conversion', async () => {
    arm({ google: { ...google, conversions: { events: { purchase: SEND_TO } } } });
    await manager.trackToPixels('signup', {}, 'e2');
    await manager.trackToPixels('purchase', { order_id: 'O-1' }, 'e3', { destinationPixels: false });
    expect((window as any).gtag.mock.calls.filter((call: unknown[]) => call[1] === 'conversion')).toEqual([]);
  });

  test('init: the dataLayer gets Arguments objects, as gtag.js requires (not Arrays)', () => {
    (window as any).dataLayer = [];
    const m = new ContainerManager({ workspaceId: 'workspace' });
    (m as any).initializeGoogleTag({ ...google, conversions: { events: { purchase: SEND_TO } } });
    (window as any).gtag('event', 'conversion', { send_to: SEND_TO, transaction_id: 'O-1' });
    const entries: unknown[] = (window as any).dataLayer;
    expect(entries.length).toBe(4); // js, config, config AW, conversion
    for (const entry of entries) {
      expect(Array.isArray(entry)).toBe(false);
      expect(Object.prototype.toString.call(entry)).toBe('[object Arguments]');
    }
    expect(Array.from(entries[3] as ArrayLike<unknown>)).toEqual(['event', 'conversion', { send_to: SEND_TO, transaction_id: 'O-1' }]);
    m.cleanupAllIframes();
    document.head.querySelectorAll('script[src*="googletagmanager"]').forEach((node) => node.remove());
    delete (window as any).dataLayer;
  });

  test('init: one extra gtag config per Ads account, only with conversions', () => {
    const run = (config: any) => {
      const calls: unknown[][] = [];
      (window as any).dataLayer = { push: (args: unknown[]) => calls.push(Array.from(args)) };
      const m = new ContainerManager({ workspaceId: 'workspace' });
      (m as any).initializeGoogleTag(config);
      m.cleanupAllIframes();
      document.head.querySelectorAll('script[src*="googletagmanager"]').forEach((node) => node.remove());
      delete (window as any).dataLayer;
      delete (window as any).gtag;
      return calls.filter((call) => call[0] === 'config');
    };
    expect(run(google)).toEqual([['config', 'GT-ABC123', { allow_enhanced_conversions: true }]]);
    expect(run({ ...google, conversions: { events: { purchase: SEND_TO } } })).toEqual([
      ['config', 'GT-ABC123', { allow_enhanced_conversions: true }],
      ['config', 'AW-123456789', { allow_enhanced_conversions: true, send_page_view: false }],
    ]);
    // GPC: no extra Ads config.
    (navigator as any).globalPrivacyControl = true;
    expect(run({ ...google, conversions: { events: { purchase: SEND_TO } } })).toEqual([['config', 'GT-ABC123', { allow_enhanced_conversions: true }]]);
  });
});
