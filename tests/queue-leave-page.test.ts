/**
 * Leaving a page: every event not yet confirmed must be stored for the next visit,
 * also the ones being sent at that moment, and a stored copy of an event that was
 * already sent must not be counted again weeks later.
 */

export {};

import { EventQueue } from '../src/queue';
import type { IngestEventPayload } from '../src/types';

const DAY = 24 * 60 * 60 * 1000;
const OK = { ok: true, status: 200, statusText: 'OK', headers: { get: () => null } };

let seq = 0;
function makeEvent(name = 'pageview', data: Record<string, unknown> = {}): IngestEventPayload {
  seq += 1;
  return {
    workspace_id: 'ws_test', event_id: `evt_${seq}`, event_name: name, event_data: { n: seq, ...data },
    source: 'web', timestamp: new Date(Date.now() + seq).toISOString(),
  } as unknown as IngestEventPayload;
}

const storedIds = (): string[] =>
  JSON.parse(localStorage.getItem('dl_dl_offline_queue') || '[]').map((e: IngestEventPayload) => e.event_id);
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };

describe('leaving a page', () => {
  const originalFetch = global.fetch;
  const queues: EventQueue[] = [];
  let beacon: jest.Mock;

  function makeQueue(extra: Record<string, unknown> = {}): EventQueue {
    const queue = new EventQueue({
      workspaceId: 'ws_test', endpoint: 'https://ingest.example.com', batchSize: 10,
      flushInterval: 3_600_000, maxRetries: 5, retryDelay: 60_000, ...extra,
    });
    queues.push(queue);
    return queue;
  }

  function sentIds(fetchMock: jest.Mock): string[] {
    return fetchMock.mock.calls.flatMap(([, init]) => JSON.parse(init.body).events.map((e: IngestEventPayload) => e.event_id));
  }

  beforeEach(() => {
    localStorage.clear();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    beacon = jest.fn((_url: string, body: Blob) => body.size <= 64 * 1024); // as browsers do
    (navigator as any).sendBeacon = beacon;
  });

  afterEach(() => {
    queues.splice(0).forEach((q) => { q.clear(); q.destroy(); });
    delete (navigator as any).sendBeacon;
    global.fetch = originalFetch;
    jest.restoreAllMocks();
    localStorage.clear();
  });

  test('a batch waiting for its next try is stored and beaconed', async () => {
    global.fetch = jest.fn(async () => { throw new TypeError('network'); }) as unknown as typeof fetch;
    const queue = makeQueue();
    const event = makeEvent();
    queue.enqueue(event);
    void queue.flush();
    await settle(); // first try failed, the next one is a minute away

    await queue.forceFlush(true);
    expect(storedIds()).toEqual([event.event_id]);
    expect(beacon).toHaveBeenCalledTimes(1);
  });

  test('a batch too large to outlive the page is stored', async () => {
    global.fetch = jest.fn(() => new Promise(() => undefined)) as unknown as typeof fetch;
    const queue = makeQueue();
    const event = makeEvent('pageview', { text: 'x'.repeat(70_000) });
    queue.enqueue(event);
    void queue.flush();
    await settle();

    await queue.forceFlush(true);
    expect(storedIds()).toEqual([event.event_id]);
  });

  test('a waiting batch too large for a beacon does not hold back the small events behind it', async () => {
    global.fetch = jest.fn(async () => { throw new TypeError('network'); }) as unknown as typeof fetch;
    const queue = makeQueue();
    const large = makeEvent('pageview', { text: 'x'.repeat(70_000) });
    queue.enqueue(large);
    void queue.flush();
    await settle(); // waiting for its next try
    const small = makeEvent('add_to_cart');
    queue.enqueue(small);

    await queue.forceFlush(true);
    const beaconed = beacon.mock.results.filter((r) => r.value === true).length;
    expect(beaconed).toBe(1);
    expect(beacon).toHaveBeenCalledTimes(1);
    expect(storedIds().sort()).toEqual([large.event_id, small.event_id].sort());
  });

  test('a batch on its way is stored but not beaconed; when it arrives after all, the copy goes', async () => {
    let answer!: (value: unknown) => void;
    global.fetch = jest.fn(() => new Promise((r) => { answer = r; })) as unknown as typeof fetch;
    const queue = makeQueue();
    const event = makeEvent();
    queue.enqueue(event);
    const flushing = queue.flush();
    await settle();

    await queue.forceFlush(true);
    expect(storedIds()).toEqual([event.event_id]);
    expect(beacon).not.toHaveBeenCalled();

    answer(OK); // the page came back from the back/forward cache
    await flushing;
    expect(storedIds()).toEqual([]);
    expect(queue.getQueueSize()).toBe(0);
  });

  describe('the next visit', () => {
    /** Page one queues an event and is left; the visitor returns `later` ms afterwards. */
    async function visitAgain(later: number, leave: (queue: EventQueue) => void | Promise<void> = () => undefined): Promise<{ id: string; sent: string[] }> {
      const first = makeQueue();
      const event = makeEvent();
      first.enqueue(event);
      await leave(first);
      await first.forceFlush(true);
      first.destroy();

      const now = Date.now();
      jest.spyOn(Date, 'now').mockImplementation(() => now + later);
      const fetchMock = jest.fn(async () => OK);
      global.fetch = fetchMock as unknown as typeof fetch;
      const second = makeQueue();
      await second.forceFlush(false);
      return { id: event.event_id, sent: sentIds(fetchMock) };
    }

    test('within days: the stored copy is sent, the server removes the repeat', async () => {
      const { id, sent } = await visitAgain(2 * DAY);
      expect(sent).toEqual([id]);
      expect(storedIds()).toEqual([]);
    });

    test('after more than six days: a copy that was already sent is dropped', async () => {
      const { sent } = await visitAgain(8 * DAY);
      expect(sent).toEqual([]);
      expect(storedIds()).toEqual([]);
      expect(localStorage.getItem('dl_dl_offline_sent')).toBeNull();
    });

    test('after more than six days: so is one the backlog was sending as the page was left', async () => {
      const event = makeEvent();
      localStorage.setItem('dl_dl_offline_queue', JSON.stringify([event]));
      global.fetch = jest.fn(() => new Promise(() => undefined)) as unknown as typeof fetch;
      const { sent } = await visitAgain(8 * DAY, async (queue) => {
        queue.clear();
        void queue.forceFlush(false);
        await settle();
      });
      expect(sent).not.toContain(event.event_id);
      expect(storedIds()).toEqual([]);
    });

    test('after more than six days: an event that was never sent still goes', async () => {
      beacon.mockReturnValue(false);
      const { id, sent } = await visitAgain(8 * DAY);
      expect(sent).toEqual([id]);
    });
  });

  test('opting out removes the list of sent events too', async () => {
    const queue = makeQueue();
    queue.enqueue(makeEvent());
    await queue.forceFlush(true);
    queue.clearOffline();
    expect(Object.keys(localStorage).filter((k) => k.includes('offline'))).toEqual([]);
  });

  test('the SDK does not listen to beforeunload, which also fires when the visitor stays', () => {
    const added: string[] = [];
    const add = window.addEventListener;
    jest.spyOn(window, 'addEventListener').mockImplementation(function (this: Window, type: string, ...rest: any[]) {
      added.push(type);
      return (add as any).call(window, type, ...rest);
    } as any);
    global.fetch = jest.fn(async () => ({ ...OK, json: async () => ({}), text: async () => '' })) as unknown as typeof fetch;
    let sdk: any;
    jest.isolateModules(() => { sdk = require('../src/index').createDatalyrInstance(); });
    sdk.init({ workspaceId: 'ws_test', enableContainer: false, trackPageViews: false, inAppHandoff: false, stripeCheckoutSessions: false, stripePaymentLinks: false });
    sdk.destroy();
    expect(added).toContain('pagehide');
    expect(added).not.toContain('beforeunload');
  });
});
