/**
 * A batch waiting for its next try when the visitor answers.
 */

export {};

import { EventQueue } from '../src/queue';
import type { IngestEventPayload } from '../src/types';

let seq = 0;
function makeEvent(name = 'pageview', text = ''): IngestEventPayload {
  seq += 1;
  return {
    workspace_id: 'ws_test', event_id: `evt_${seq}`, event_name: name, event_data: { n: seq, text },
    source: 'web', timestamp: new Date(1_800_000_000_000 + seq).toISOString(),
  } as unknown as IngestEventPayload;
}

describe('a visitor answers while a batch waits for its next try', () => {
  const originalFetch = global.fetch;
  let queue: EventQueue;
  let sent: string[][];
  let status: number;

  beforeEach(() => {
    jest.useFakeTimers();
    localStorage.clear();
    sent = [];
    status = 500;
    global.fetch = jest.fn(async (_url: string, init: any) => {
      sent.push(JSON.parse(init.body).events.map((e: IngestEventPayload) => e.event_id));
      return { ok: status < 300, status, statusText: 'x', headers: { get: () => null } };
    }) as unknown as typeof fetch;
    queue = new EventQueue({
      workspaceId: 'ws_test', endpoint: 'https://ingest.example.com', batchSize: 10,
      flushInterval: 3_600_000, maxRetries: 5, retryDelay: 1000,
    });
  });

  afterEach(() => {
    queue.clear();
    queue.destroy();
    global.fetch = originalFetch;
    jest.useRealTimers();
    localStorage.clear();
  });

  const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };
  /** Long enough for every retry of the first batch. */
  const wait = async () => { for (let i = 0; i < 12; i++) { jest.advanceTimersByTime(10_000); await settle(); } };

  /** What optOut() and a withdrawn consent do. */
  function refuse(): void {
    queue.setEnabled(false);
    queue.clear();
    queue.clearOffline();
  }

  test.each(['pageview', 'purchase'])('refused: a %s is not sent again, nor stored', async (name) => {
    queue.enqueue(makeEvent(name));
    void queue.flush();
    await settle();
    expect(sent).toHaveLength(1);

    refuse();
    await wait();
    expect(sent).toHaveLength(1);
    expect(localStorage.getItem('dl_dl_offline_queue')).toBeNull();
  });

  test('refused while the first half of a very large batch is on its way: the rest is not sent', async () => {
    let answer!: (value: unknown) => void;
    (global.fetch as jest.Mock).mockImplementationOnce((_url: string, init: any) => {
      sent.push(JSON.parse(init.body).events.map((e: IngestEventPayload) => e.event_id));
      return new Promise((resolve) => { answer = resolve; });
    });
    const [first, second] = [makeEvent('pageview', 'x'.repeat(500_000)), makeEvent('pageview', 'x'.repeat(500_000))];
    queue.enqueue(first);
    queue.enqueue(second);
    void queue.flush();
    await settle();
    expect(sent).toEqual([[first.event_id]]);

    refuse();
    answer({ ok: true, status: 200, statusText: 'OK', headers: { get: () => null } });
    await wait();
    expect(sent).toHaveLength(1);
  });

  test('refused, then allowed again: the old batch stays gone, new events go', async () => {
    queue.enqueue(makeEvent());
    void queue.flush();
    await settle();
    refuse();
    queue.setEnabled(true);
    status = 200;
    const later = makeEvent();
    queue.enqueue(later);
    await wait();
    void queue.flush();
    await settle();
    expect(sent.slice(1)).toEqual([[later.event_id]]);
  });

  describe.each([429, 403])('refused while a request is on its way, then the server answers %i', (code) => {
    let answer!: () => void;
    const holdNext = () => (global.fetch as jest.Mock).mockImplementationOnce((_url: string, init: any) => {
      sent.push(JSON.parse(init.body).events.map((e: IngestEventPayload) => e.event_id));
      return new Promise((resolve) => { answer = () => resolve({ ok: false, status: code, statusText: 'x', headers: { get: () => null } }); });
    });

    test.each([
      ['a batch from the page', false, false],
      ['a batch from the page, allowed again before the answer', false, true],
      ['a stored batch', true, false],
    ])('%s does not come back', async (_label, stored, allowedFirst) => {
      if (stored) {
        queue.enqueue(makeEvent());
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        void queue.flush();
        await wait(); // every try failed: it is in the stored backlog now
        holdNext();
        void queue.forceFlush(false);
      } else {
        holdNext();
        queue.enqueue(makeEvent());
        void queue.flush();
      }
      await settle();
      const before = sent.length;

      refuse();
      if (allowedFirst) queue.setEnabled(true);
      answer();
      await settle();
      queue.setEnabled(true);
      status = 200;
      for (let i = 0; i < 70; i++) { jest.advanceTimersByTime(60_000); await settle(); }
      void queue.forceFlush(false);
      await settle();
      expect(sent.slice(before)).toEqual([]);
      expect(localStorage.getItem('dl_dl_offline_queue')).toBeNull();
    });
  });

  test('the stored backlog cleared alone also drops the batch on its way', async () => {
    queue.enqueue(makeEvent());
    void queue.flush();
    await settle();
    queue.clearOffline();
    await wait();
    expect(sent).toHaveLength(1);
  });

  test('asked again: the batch waits for the answer, then goes', async () => {
    const event = makeEvent();
    queue.enqueue(event);
    void queue.flush();
    await settle();
    queue.hold();
    await wait();
    expect(sent).toHaveLength(1);

    status = 200;
    queue.setEnabled(true);
    void queue.flush();
    await settle();
    expect(sent.slice(1)).toEqual([[event.event_id]]);
  });

  test('no answer in between: it is retried as before', async () => {
    queue.enqueue(makeEvent());
    void queue.flush();
    await settle();
    status = 200;
    await wait();
    expect(sent).toHaveLength(2);
  });
});
