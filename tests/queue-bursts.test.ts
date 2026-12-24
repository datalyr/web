/**
 * The queue under load: many events at once, very large events, a server that says
 * "not now", and a stored backlog with broken entries.
 */

export {};

import { EventQueue } from '../src/queue';
import type { IngestEventPayload } from '../src/types';

const KEY = 'dl_dl_offline_queue';

let seq = 0;
function makeEvent(name = 'pageview', data: Record<string, unknown> = {}): IngestEventPayload {
  seq += 1;
  return {
    workspace_id: 'ws_test', event_id: `evt_${seq}`, event_name: name, event_data: { n: seq, ...data },
    source: 'web', timestamp: new Date(1_800_000_000_000 + seq).toISOString(),
  } as unknown as IngestEventPayload;
}

const answer = (status: number, headers: Record<string, string> = {}) => ({
  ok: status < 300, status, statusText: `HTTP ${status}`, headers: { get: (h: string) => headers[h] ?? null },
});
const settle = async (turns = 5) => { for (let i = 0; i < turns; i++) await new Promise((r) => setTimeout(r, 0)); };

describe('EventQueue under load', () => {
  const originalFetch = global.fetch;
  let queue: EventQueue;

  function makeQueue(extra: Record<string, unknown> = {}): EventQueue {
    queue = new EventQueue({
      workspaceId: 'ws_test', endpoint: 'https://ingest.example.com', batchSize: 10,
      flushInterval: 3_600_000, maxRetries: 0, retryDelay: 0, ...extra,
    });
    return queue;
  }

  function stubFetch(respond: (events: IngestEventPayload[], bytes: number) => unknown): string[][] {
    const batches: string[][] = [];
    global.fetch = jest.fn(async (_url: string, init: any) => {
      const events = JSON.parse(init.body).events as IngestEventPayload[];
      batches.push(events.map((e) => e.event_id));
      return respond(events, init.body.length);
    }) as unknown as typeof fetch;
    return batches;
  }

  beforeEach(() => {
    localStorage.clear();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    queue?.clear();
    queue?.destroy();
    global.fetch = originalFetch;
    jest.restoreAllMocks();
    localStorage.clear();
  });

  test('a burst of 1,000 events goes out at once, each event once', async () => {
    const batches = stubFetch(() => answer(200));
    makeQueue();
    const ids = Array.from({ length: 1000 }, () => { const e = makeEvent(); queue.enqueue(e); return e.event_id; });
    await queue.flush();
    expect(queue.getQueueSize()).toBe(0);
    expect(batches.flat()).toEqual(ids);
    expect(batches).toHaveLength(100);
  });

  test.each([[15, 0], [25, 10]])('a hidden tab leaves none of %i events waiting (%i of them being sent)', async (total, before) => {
    const batches = stubFetch(() => answer(200));
    makeQueue();
    const ids = Array.from({ length: total }, () => makeEvent()).map((e) => { queue.enqueue(e); return e.event_id; });
    if (before) void queue.flush();
    await queue.forceFlush(false); // also what datalyr.flush() does
    expect(batches.flat()).toEqual(ids);
    expect(queue.getQueueSize()).toBe(0);
  });

  test('it does not wait for events that come after the call', async () => {
    let more = 50;
    const batches = stubFetch(() => { if (more-- > 0) queue.enqueue(makeEvent()); return answer(200); });
    makeQueue();
    for (let i = 0; i < 5; i++) queue.enqueue(makeEvent());
    await queue.forceFlush(false);
    expect(batches.map((b) => b.length)).toEqual([5]);
    expect(queue.getQueueSize()).toBe(1);
  });

  test('datalyr.flush() leaves nothing waiting', async () => {
    const batches = stubFetch(() => answer(200));
    let sdk: any;
    jest.isolateModules(() => { sdk = require('../src/index').createDatalyrInstance(); });
    sdk.init({ workspaceId: 'ws-flush', enableContainer: false, trackPageViews: false, inAppHandoff: false });
    await sdk.ready();
    for (let i = 0; i < 15; i++) sdk.track('step', { i });
    await sdk.flush();
    expect(batches.flat().length).toBeGreaterThanOrEqual(15);
    expect(sdk.getQueueStats().queued).toBe(0);
    sdk.destroy();
    delete (window as any).datalyr;
  });

  test('a burst stops at the first batch that fails', async () => {
    const batches = stubFetch(() => answer(500));
    makeQueue();
    for (let i = 0; i < 50; i++) queue.enqueue(makeEvent());
    await queue.flush();
    expect(batches).toHaveLength(1);
    expect(queue.getQueueSize() + queue.getOfflineQueueSize()).toBe(50);
  });

  test('a batch over the size limit is split before it is sent', async () => {
    // Over the limit the browser hides the server's 413: the page only sees a network error.
    const sizes: number[] = [];
    const batches = stubFetch((_events, bytes) => {
      sizes.push(bytes);
      if (bytes > 1_000_000) throw new TypeError('Failed to fetch');
      return answer(200);
    });
    makeQueue();
    const ids = Array.from({ length: 4 }, () => {
      const e = makeEvent('pageview', { text: 'x'.repeat(400_000) });
      queue.enqueue(e);
      return e.event_id;
    });
    await queue.flush();
    expect(Math.max(...sizes)).toBeLessThan(1_000_000);
    expect(batches.flat()).toEqual(ids);
    expect(queue.getStats().droppedEvents).toBe(0);
  });

  test('one event over the limit is dropped and counted; the others arrive', async () => {
    const batches = stubFetch((_events, bytes) => {
      if (bytes > 1_000_000) throw new TypeError('Failed to fetch');
      return answer(200);
    });
    makeQueue();
    const [before, huge, after] = [makeEvent(), makeEvent('pageview', { text: 'x'.repeat(1_100_000) }), makeEvent()];
    [before, huge, after].forEach((e) => queue.enqueue(e));
    await queue.flush();
    expect(batches.flat()).toEqual([before.event_id, after.event_id]);
    expect(queue.getStats()).toEqual(expect.objectContaining({ droppedEvents: 1, lastDropStatus: 413, offline: 0, queued: 0 }));
  });

  test.each([
    ['seconds', () => '120', 120],
    ['a date', () => new Date(Date.now() + 120_000).toUTCString(), 120],
    ['no header', () => null, 60],
    ['nonsense', () => 'soon', 60],
    ['a week', () => String(7 * 86_400), 3600],
  ])('Retry-After as %s is honoured', async (_label, header, seconds) => {
    stubFetch(() => answer(429, { 'Retry-After': header() as string }));
    makeQueue();
    queue.enqueue(makeEvent());
    await queue.flush();
    const wait = (queue.getStats().backoffUntil - Date.now()) / 1000;
    expect(wait).toBeGreaterThan(seconds - 3);
    expect(wait).toBeLessThanOrEqual(seconds + 1);
  });

  test('while nothing can be sent, at most 2,000 events wait in memory, identity events last to go', async () => {
    stubFetch(() => answer(403));
    makeQueue({ criticalEvents: ['lead'] });
    queue.enqueue(makeEvent());
    await queue.flush(); // refused: the queue waits before the next try
    for (let i = 0; i < 4000; i++) {
      if (i === 1000) queue.enqueue(makeEvent('$identify'));
      queue.enqueue(makeEvent());
    }
    expect(queue.getQueueSize()).toBe(2000);
    expect(queue.getStats().droppedEvents).toBe(2001);
    expect((queue as any).queue[0].event_name).toBe('$identify');
  });

  test('while sending works, a burst of 5,000 events loses none', async () => {
    const batches = stubFetch(() => answer(200));
    makeQueue();
    const ids = Array.from({ length: 5000 }, () => { const e = makeEvent(); queue.enqueue(e); return e.event_id; });
    await queue.flush();
    await settle();
    expect(queue.getStats().droppedEvents).toBe(0);
    expect(new Set(batches.flat())).toEqual(new Set(ids));
  });

  test('one event just under the 1 MB limit is sent', async () => {
    const batches = stubFetch(() => answer(200));
    makeQueue();
    const event = makeEvent('pageview', { text: 'x'.repeat(950_000) });
    queue.enqueue(event);
    await queue.flush();
    expect(batches.flat()).toEqual([event.event_id]);
  });

  test('a purchase being sent is not sent a second time by the backlog drain', async () => {
    const batches = stubFetch(() => new Promise(() => undefined));
    makeQueue();
    const purchase = makeEvent('purchase');
    queue.enqueue(purchase);
    void queue.forceFlush(false); // tab hidden: drains the backlog
    await settle();
    expect(batches.flat()).toEqual([purchase.event_id]);
  });

  test('a purchase whose own send failed is retried by the drain', async () => {
    let status = 500;
    const batches = stubFetch(() => answer(status));
    makeQueue();
    const purchase = makeEvent('purchase');
    queue.enqueue(purchase);
    await settle();
    status = 200;
    await queue.forceFlush(false);
    expect(batches.flat()).toEqual([purchase.event_id, purchase.event_id]);
    expect(queue.getOfflineQueueSize()).toBe(0);
  });

  test('broken entries in the stored backlog are ignored', async () => {
    const good = makeEvent();
    localStorage.setItem(KEY, JSON.stringify([null, 'x', 5, {}, good]));
    const batches = stubFetch(() => answer(200));
    makeQueue();
    const purchase = makeEvent('purchase');
    expect(() => queue.enqueue(purchase)).not.toThrow();
    await settle();
    await queue.forceFlush(false);
    expect(batches.flat().sort()).toEqual([good.event_id, purchase.event_id].sort());
  });
});
