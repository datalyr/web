/** browser_send_log: counts only, once per page, on a batch body (never an event). */
import { SendLog } from './send-log';
import { EventQueue } from './queue';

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
});
