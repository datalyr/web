/**
 * consent_tools in the Container: a destination whose consent rule is not met
 * is not loaded and its events are held (not dropped) until the rule is met,
 * then loaded and sent in order. No gate = exactly today's calls.
 */
import { ContainerManager, MAX_HELD_EVENTS_PER_DESTINATION, HELD_EVENT_MAX_AGE_MS } from '../src/container';

const enabled = { meta: { enabled: true, pixel_id: 'meta' }, google: { enabled: true, tag_id: 'google' }, tiktok: { enabled: true, pixel_id: 'tiktok' } };

function respond(pixels: unknown): void {
  global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ scripts: [], pixels }) }) as unknown as typeof fetch;
}

describe('consent rules per destination', () => {
  const originalFetch = global.fetch;
  let manager: ContainerManager;
  beforeEach(() => {
    (window as any).fbq = jest.fn();
    (window as any).gtag = jest.fn();
    (window as any).ttq = { track: jest.fn() };
  });
  afterEach(() => {
    manager?.cleanupAllIframes();
    global.fetch = originalFetch;
    delete (window as any).fbq;
    delete (window as any).gtag;
    delete (window as any).ttq;
    jest.restoreAllMocks();
  });

  function withGate(open: Set<string>): ContainerManager {
    manager = new ContainerManager({ workspaceId: 'ws', destinationGate: (key) => open.has(key) });
    (manager as any).pixels = enabled;
    return manager;
  }

  test('no gate: same calls as a gate that is always met', async () => {
    respond(enabled);
    manager = new ContainerManager({ workspaceId: 'ws' });
    (manager as any).pixels = enabled;
    const plain = await manager.trackToPixels('purchase', { value: 5 }, 'id-1');
    const plainCalls = [(window as any).fbq.mock.calls, (window as any).gtag.mock.calls, (window as any).ttq.track.mock.calls];
    (window as any).fbq = jest.fn();
    (window as any).gtag = jest.fn();
    (window as any).ttq = { track: jest.fn() };
    const gated = await withGate(new Set(['meta', 'google', 'tiktok'])).trackToPixels('purchase', { value: 5 }, 'id-1');
    expect(gated).toEqual(plain);
    expect([(window as any).fbq.mock.calls, (window as any).gtag.mock.calls, (window as any).ttq.track.mock.calls]).toEqual(plainCalls);
    expect(manager.heldDestinations()).toEqual({ deferred: [], events: {} });
  });

  test('a destination whose rule is not met is held, the others are sent; released in order once met', async () => {
    respond(enabled);
    const open = new Set(['google', 'tiktok']);
    withGate(open);
    expect(await manager.trackToPixels('pageview', {}, 'pv-1')).toEqual(['google', 'tiktok']);
    expect(await manager.trackToPixels('purchase', { value: 9, currency: 'EUR' }, 'buy-1')).toEqual(['google', 'tiktok']);
    expect((window as any).fbq).not.toHaveBeenCalled();
    expect(manager.heldDestinations().events).toEqual({ meta: 2 });

    await manager.releaseHeldDestinations(); // still not met: nothing moves
    expect((window as any).fbq).not.toHaveBeenCalled();

    open.add('meta');
    const googleBefore = (window as any).gtag.mock.calls.length;
    await manager.releaseHeldDestinations();
    const fbq = (window as any).fbq.mock.calls;
    expect(fbq.map((c: unknown[]) => c[2])).toEqual(['PageView', 'Purchase']);
    expect(fbq[1]).toEqual(['trackSingle', 'meta', 'Purchase', { value: 9, currency: 'EUR' }, { eventID: 'buy-1' }]);
    // Released to meta only: the others already had these events.
    expect((window as any).gtag.mock.calls.length).toBe(googleBefore);
    expect(manager.heldDestinations().events).toEqual({});
    await manager.releaseHeldDestinations();
    expect((window as any).fbq.mock.calls.length).toBe(2);
  });

  test('the gate is asked by destination key, for every configured destination', async () => {
    respond(enabled);
    const seen: string[] = [];
    manager = new ContainerManager({ workspaceId: 'ws', destinationGate: (key) => { seen.push(key); return true; } });
    (manager as any).pixels = enabled;
    await manager.trackToPixels('purchase', {}, 'id');
    expect(seen).toEqual(expect.arrayContaining(['meta', 'google', 'tiktok']));
  });

  test('the hold is capped per destination and expires', async () => {
    respond(enabled);
    withGate(new Set(['google', 'tiktok']));
    for (let i = 0; i < MAX_HELD_EVENTS_PER_DESTINATION + 5; i++) await manager.trackToPixels('click', { i }, `e${i}`);
    expect(manager.heldDestinations().events.meta).toBe(MAX_HELD_EVENTS_PER_DESTINATION);

    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + HELD_EVENT_MAX_AGE_MS + 1);
    (manager as any).destinationGate = () => true;
    await manager.releaseHeldDestinations();
    expect((window as any).fbq).not.toHaveBeenCalled();
    expect(manager.heldDestinations().events).toEqual({});
  });

  test('a held destination is not loaded until its rule is met, then loaded once', async () => {
    respond({ meta: enabled.meta });
    const open = new Set<string>();
    manager = new ContainerManager({ workspaceId: 'ws', destinationGate: (key) => open.has(key) });
    await manager.init();
    const inits = () => (window as any).fbq.mock.calls.filter((c: unknown[]) => c[0] === 'init');
    expect(inits()).toHaveLength(0);
    expect(manager.heldDestinations().deferred).toEqual(['meta']);
    open.add('meta');
    await manager.releaseHeldDestinations();
    expect(inits()).toHaveLength(1);
    await manager.releaseHeldDestinations();
    expect(inits()).toHaveLength(1);
    expect(manager.heldDestinations().deferred).toEqual([]);
  });

  test('switch turned off: held events are dropped, never released', async () => {
    respond(enabled);
    const open = new Set(['google', 'tiktok']);
    withGate(open);
    await manager.trackToPixels('purchase', { value: 9 }, 'buy-1');
    expect(manager.heldDestinations().events).toEqual({ meta: 1 });
    manager.dropHeldEvents();
    open.add('meta');
    await manager.releaseHeldDestinations();
    expect((window as any).fbq).not.toHaveBeenCalled();
    expect(manager.heldDestinations().events).toEqual({});
  });

  test("custom scripts follow the 'custom_scripts' rule: skipped triggers run once it is met", async () => {
    const script = { id: 's1', name: 's1', type: 'inline', content: '', trigger: 'page_load', frequency: 'always', enabled: true };
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ scripts: [script], pixels: null }) }) as unknown as typeof fetch;
    const open = new Set<string>();
    manager = new ContainerManager({ workspaceId: 'ws', destinationGate: (key) => open.has(key) });
    const load = jest.spyOn(manager as any, 'loadScript').mockImplementation(() => undefined);
    await manager.init();
    expect(load).not.toHaveBeenCalled();
    open.add('custom_scripts');
    await manager.releaseHeldDestinations();
    expect(load.mock.calls.map((c: any[]) => c[0].id)).toEqual(['s1']);
    await manager.releaseHeldDestinations();
    expect(load).toHaveBeenCalledTimes(1);
  });

  test('custom scripts with no gate load as today', async () => {
    const script = { id: 's1', name: 's1', type: 'inline', content: '', trigger: 'page_load', frequency: 'always', enabled: true };
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ scripts: [script], pixels: null }) }) as unknown as typeof fetch;
    manager = new ContainerManager({ workspaceId: 'ws' });
    const load = jest.spyOn(manager as any, 'loadScript').mockImplementation(() => undefined);
    await manager.init();
    expect(load.mock.calls.map((c: any[]) => c[0].id)).toEqual(['s1']);
  });

  test('a throwing gate holds (never sends by mistake)', async () => {
    respond(enabled);
    manager = new ContainerManager({ workspaceId: 'ws', destinationGate: () => { throw new Error('boom'); } });
    (manager as any).pixels = enabled;
    expect(await manager.trackToPixels('purchase', {}, 'id')).toEqual([]);
    expect((window as any).fbq).not.toHaveBeenCalled();
  });
  test("consent_tools: the Reddit Pixel is not loaded while the 'reddit' rule is not met (deferred for the release)", async () => {
    respond({ reddit: { enabled: true, pixel_id: 't2_abc', events: { purchase: 'Purchase' } } });
    manager = new ContainerManager({ workspaceId: 'ws', destinationGate: (key) => key !== 'reddit' });
    await manager.init();
    expect(manager.heldDestinations().deferred).toEqual(['reddit']);
    expect(document.querySelectorAll('script[src*="redditstatic.com"]')).toHaveLength(0);
  });
});
