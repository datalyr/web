/**
 * Event properties of any kind must reach the server in a useful form, and must
 * never freeze the page or stop the event.
 */

export {};

import { deepMerge, sanitizeEventData } from './utils';

/** Objects that all link to each other, like a page's own objects do. */
function tangle(size: number): Record<string, any> {
  const nodes = Array.from({ length: size }, (_, i) => ({ id: i } as Record<string, any>));
  nodes.forEach((node) => nodes.forEach((other, i) => { node[`link${i}`] = other; }));
  return nodes[0];
}

describe('sanitizeEventData: unusual values', () => {
  const when = new Date('2026-05-04T10:00:00.000Z');

  test.each<[string, unknown, unknown]>([
    ['a date', when, '2026-05-04T10:00:00.000Z'],
    ['an invalid date', new Date('nope'), null],
    ['a set', new Set(['a', 'b']), ['a', 'b']],
    ['a map', new Map<string, unknown>([['size', 'M'], ['at', when]]), { size: 'M', at: '2026-05-04T10:00:00.000Z' }],
    ['the window', window, '[Removed]'],
    ['a text node', document.createTextNode('x'), '[Removed]'],
  ])('%s', (_label, value, expected) => {
    expect(sanitizeEventData({ value })).toEqual({ value: expected });
  });

  test('a big integer', () => {
    // Compared as text: jest cannot report a BigInt from its worker.
    expect(JSON.stringify(sanitizeEventData({ value: BigInt('9007199254740993') }))).toBe('{"value":"9007199254740993"}');
  });

  test('ordinary values are unchanged', () => {
    const order = { value: 10.5, items: [{ id: 'a', qty: 2, tags: ['x', null] }], gift: false, note: '' };
    expect(sanitizeEventData(order)).toEqual(order);
  });

  test('the same object used twice is not a loop', () => {
    const address = { city: 'Oslo' };
    expect(sanitizeEventData({ billing: address, shipping: address })).toEqual({ billing: address, shipping: address });
  });

  test('sensitive keys inside a map are removed', () => {
    expect(sanitizeEventData({ form: new Map([['password', 'x'], ['name', 'y']]) })).toEqual({ form: { name: 'y' } });
  });

  test('an object that contains itself', () => {
    const cart: Record<string, any> = { id: 1 };
    cart.self = cart;
    expect(sanitizeEventData({ cart })).toEqual({ cart: { id: 1, self: '[Circular]' } });
  });

  test('objects that all link to each other stay small', () => {
    const size = JSON.stringify(sanitizeEventData({ tangle: tangle(30) })).length;
    expect(size).toBeLessThan(500_000);
  });

  test('a property that throws when read is left out', () => {
    const value = { good: 1, get bad(): number { throw new Error('no'); } };
    expect(sanitizeEventData({ value })).toEqual({ value: { good: 1 } });
  });
});

describe('deepMerge', () => {
  test('an object replaces a plain value of the same name', () => {
    expect(deepMerge({}, { plan: 'pro' }, { plan: { name: 'team' } })).toEqual({ plan: { name: 'team' } });
  });
});

describe('super properties', () => {
  const originalFetch = global.fetch;
  let instance: any;

  beforeEach(() => {
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' })) as unknown as typeof fetch;
    jest.isolateModules(() => { instance = require('./index').createDatalyrInstance(); });
    instance.init({ workspaceId: 'ws-values', enableContainer: false, trackPageViews: false, inAppHandoff: false, stripeCheckoutSessions: false, stripePaymentLinks: false });
  });

  afterEach(() => {
    instance.destroy();
    global.fetch = originalFetch;
    delete (window as any).datalyr;
    localStorage.clear();
    jest.restoreAllMocks();
  });

  function track(superProperties: Record<string, unknown>): Record<string, any> {
    const enqueue = jest.spyOn(instance.queue, 'enqueue');
    instance.setSuperProperties(superProperties);
    instance.track('opened', { a: 1 });
    const event = (enqueue.mock.calls[0]?.[0] ?? {}) as Record<string, any>;
    return JSON.parse(JSON.stringify(event.event_data ?? {}));
  }

  test('a date and a big integer do not stop the event', () => {
    expect(track({ since: new Date('2026-05-04T10:00:00.000Z'), account: BigInt(7) }))
      .toEqual(expect.objectContaining({ a: 1, since: '2026-05-04T10:00:00.000Z', account: '7' }));
  });

  test('a loop does not stop the event', () => {
    const loop: Record<string, any> = { id: 1 };
    loop.self = loop;
    expect(track({ loop })).toEqual(expect.objectContaining({ a: 1, loop: { id: 1, self: '[Circular]' } }));
  });

  test('text and keys are sent as they were set', () => {
    const long = 'x'.repeat(1500);
    expect(track({ long, auth_state: 'signed_in' })).toEqual(expect.objectContaining({ long, auth_state: 'signed_in' }));
  });
});
