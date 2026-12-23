/** browser_send_log: counts only, once per page, on a batch body (never an event). */
import { SendLog } from '../src/send-log';
import { EventQueue } from '../src/queue';

describe('SendLog', () => {
  test('counts per destination; taken once, after arm()', () => {
    const log = new SendLog(() => ({ Lead: 2 }));
    log.count('meta', 'sent');
    log.count('meta', 'sent');
    log.count('meta', 'held_consent');
    log.count('datalyr', 'filtered');
    log.count('Not A Key', 'sent');
    expect(log.take()).toBeUndefined(); // not armed
    log.arm();
    expect(log.take()).toEqual({
      v: 1,
      destinations: { meta: { sent: 2, held_consent: 1 }, datalyr: { filtered: 1 } },
      meta_other: { Lead: 2 },
    });
    log.count('meta', 'sent');
    log.arm();
    expect(log.take()).toBeUndefined(); // at most once per page
  });

  test('nothing counted: nothing to attach', () => {
    const log = new SendLog();
    log.arm();
    expect(log.take()).toBeUndefined();
  });
});

describe('EventQueue batch extra', () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; localStorage.clear(); });

  function queue(): EventQueue {
    return new EventQueue({ endpoint: 'https://ingest.example', workspaceId: 'ws', batchSize: 10, flushInterval: 60000 } as any);
  }

  test('no provider: the batch body has no send_log key (unchanged)', () => {
    const body = (queue() as any).buildBatch([]);
    expect(Object.keys(body).sort()).toEqual(['batchId', 'events', 'timestamp']);
  });

  test('the provider adds send_log as a top-level key, not an event', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
    global.fetch = fetchMock as unknown as typeof fetch;
    const q = queue();
    const log = new SendLog();
    log.count('meta', 'sent');
    q.setBatchExtra(() => { const l = log.take(); return l ? { send_log: l as any } : undefined; });
    log.arm();
    await (q as any).sendBatch([]);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.send_log).toEqual({ v: 1, destinations: { meta: { sent: 1 } } });
    expect(body.events).toEqual([]);
    expect((q as any).buildBatch([]).send_log).toBeUndefined(); // once
  });

  test('unload with an empty queue: the log goes alone on a beacon body with no events', async () => {
    const sent: string[] = [];
    const OrigBlob = (global as any).Blob;
    (global as any).Blob = class { constructor(parts: string[]) { sent.push(parts.join('')); } };
    (navigator as any).sendBeacon = jest.fn(() => true);
    try {
      const q = queue();
      const log = new SendLog();
      log.count('datalyr', 'filtered', 2);
      q.setBatchExtra(() => { const l = log.take(); return l ? { send_log: l as any } : undefined; });
      expect(q.beaconExtraOnly()).toBe(false); // not armed: nothing to send
      log.arm();
      await q.forceFlush(true); // empty queue: no batch built
      expect(q.beaconExtraOnly()).toBe(true);
      expect(q.beaconExtraOnly()).toBe(false); // once per page
      expect((navigator as any).sendBeacon).toHaveBeenCalledTimes(1);
      const body = JSON.parse(sent[sent.length - 1]);
      expect(body.events).toEqual([]);
      expect(body.workspace_id).toBe('ws');
      expect(body.send_log).toEqual({ v: 1, destinations: { datalyr: { filtered: 2 } } });
    } finally {
      (global as any).Blob = OrigBlob;
      delete (navigator as any).sendBeacon;
    }
  });

  test('no provider (switch off): nothing is beaconed', () => {
    (navigator as any).sendBeacon = jest.fn(() => true);
    expect(queue().beaconExtraOnly()).toBe(false);
    expect((navigator as any).sendBeacon).not.toHaveBeenCalled();
    delete (navigator as any).sendBeacon;
  });
});
