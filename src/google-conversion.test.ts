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
const FIXTURE_SHA256 = '547f2d73788570e1273deec5b485e4e42a6ea042ac096c831806c2e31b38eb4e';
const { cases } = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
  cases: Array<{ name: string; data: Record<string, unknown>; order_paths: string[] | null; event_id: string; expected: string }>;
};
const SEND_TO = 'AW-123456789/AbC-dEf_1';

describe('transaction_id parity with the Data Manager sender', () => {
  test('the shared fixture is the pinned copy', () => {
    expect(createHash('sha256').update(readFileSync(FIXTURE)).digest('hex')).toBe(FIXTURE_SHA256);
  });
  test.each(cases.filter((c) => c.order_paths !== null).map((c) => [c.name, c] as const))('%s', (_name, c) => {
    expect(googleTransactionId({ data: c.data, orderPaths: c.order_paths!, eventId: c.event_id })).toBe(c.expected);
    // Through the conversion call: the same id.
    const config = { events: { purchase: SEND_TO }, order_paths: { purchase: c.order_paths! } };
    expect(googleConversionParams(config, { name: 'purchase', data: c.data, eventId: c.event_id })?.transaction_id).toBe(c.expected);
  });
});

describe('googleConversionParams', () => {
  const config = { events: { purchase: SEND_TO, lead: SEND_TO }, values: ['purchase'], currencies: { purchase: 'EUR' } };
  test('listed events only, never without an id or with a malformed target', () => {
    expect(googleConversionParams(undefined, { name: 'purchase', data: {}, eventId: 'e1' })).toBeNull();
    expect(googleConversionParams({}, { name: 'purchase', data: {}, eventId: 'e1' })).toBeNull();
    expect(googleConversionParams(config, { name: 'signup', data: {}, eventId: 'e1' })).toBeNull();
    expect(googleConversionParams(config, { name: 'lead', data: {} })).toBeNull();
    expect(googleConversionParams({ events: { lead: 'AW-1/x' } }, { name: 'lead', data: {}, eventId: 'e1' })).toBeNull();
    expect(googleConversionParams({ events: { lead: SEND_TO } }, { name: 'toString', data: {}, eventId: 'e1' })).toBeNull();
  });
  test('value and currency only where ingest allows the event value, read as the server reads it', () => {
    expect(googleConversionParams(config, { name: 'purchase', data: { order_id: 'O-1', value: '1,299.50' }, eventId: 'e1' }))
      .toEqual({ send_to: SEND_TO, transaction_id: 'O-1', value: 1299.5, currency: 'EUR' });
    expect(googleConversionParams(config, { name: 'purchase', data: { value: 5, currency: 'usd' }, eventId: 'e1' }))
      .toEqual({ send_to: SEND_TO, transaction_id: 'e1', value: 5, currency: 'USD' });
    expect(googleConversionParams(config, { name: 'purchase', data: { value: 0 }, eventId: 'e1' }))
      .toEqual({ send_to: SEND_TO, transaction_id: 'e1' });
    expect(googleConversionParams(config, { name: 'lead', data: { value: 5 }, eventId: 'e1' }))
      .toEqual({ send_to: SEND_TO, transaction_id: 'e1' });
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
    manager.cleanupAllIframes();
    global.fetch = originalFetch;
    delete (window as any).gtag;
  });

  test('without conversions in the config: exactly today\'s single gtag event', async () => {
    arm({ google });
    expect(await manager.trackToPixels('purchase', { order_id: 'O-1', value: 12 }, 'e1')).toEqual(['google']);
    expect((window as any).gtag.mock.calls).toEqual([['event', 'purchase', { order_id: 'O-1', value: 12 }]]);
  });

  test('with conversions: the usual event, then the conversion with the server id', async () => {
    arm({ google: { ...google, conversions: { events: { purchase: SEND_TO }, values: [], currencies: {} } } });
    await manager.trackToPixels('purchase', { order_id: 'O-1', value: 12 }, 'e1');
    expect((window as any).gtag.mock.calls).toEqual([
      ['event', 'purchase', { order_id: 'O-1', value: 12 }],
      ['event', 'conversion', { send_to: SEND_TO, transaction_id: 'O-1' }],
    ]);
  });

  test('with conversions: unlisted events and pixel-only co-fires send no conversion', async () => {
    arm({ google: { ...google, conversions: { events: { purchase: SEND_TO } } } });
    await manager.trackToPixels('signup', {}, 'e2');
    await manager.trackToPixels('purchase', { order_id: 'O-1' }, 'e3', { destinationPixels: false });
    expect((window as any).gtag.mock.calls.filter((call: unknown[]) => call[1] === 'conversion')).toEqual([]);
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
      ['config', 'AW-123456789', { allow_enhanced_conversions: true }],
    ]);
  });
});
