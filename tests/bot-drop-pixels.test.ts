/**
 * browser_bot_drop in the Container: for a dropped bot the pixels send no page
 * view (gtag config send_page_view false, no ttq.page(), no fbq PageView) and
 * no event; destination-module pixels and Whop are not loaded. Not a bot (or
 * the switch off) = exactly today's calls.
 */
import { ContainerManager } from '../src/container';

const pixels = {
  meta: { enabled: true, pixel_id: 'm1' },
  google: { enabled: true, tag_id: 'G-TEST1234' },
  tiktok: { enabled: true, pixel_id: 't1' },
};

function respond(): void {
  global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ scripts: [], pixels }) }) as unknown as typeof fetch;
}

describe('bot drop: no pixel page views', () => {
  const originalFetch = global.fetch;
  let manager: ContainerManager;
  beforeEach(() => {
    (window as any).fbq = jest.fn();
  });
  afterEach(() => {
    manager?.cleanupAllIframes();
    global.fetch = originalFetch;
    for (const key of ['fbq', 'gtag', 'dataLayer', 'ttq', 'TiktokAnalyticsObject']) delete (window as any)[key];
    document.head.innerHTML = '';
    jest.restoreAllMocks();
  });

  const gtagConfig = () => ((window as any).dataLayer || []).find((e: any[]) => e[0] === 'config');
  const ttqPages = () => ((window as any).ttq || []).filter((e: any[]) => Array.isArray(e) && e[0] === 'page');

  test('dropped bot: gtag config without page_view, no ttq.page(), no fbq PageView', async () => {
    respond();
    manager = new ContainerManager({ workspaceId: 'ws', droppedBot: () => true });
    await manager.init();
    expect(gtagConfig()[2].send_page_view).toBe(false);
    expect(ttqPages()).toHaveLength(0);
    expect(await manager.trackToPixels('pageview', {}, 'pv-1', { landing: true })).toEqual([]);
    expect((window as any).fbq.mock.calls.filter((c: unknown[]) => c[0] === 'trackSingle')).toHaveLength(0);
  });

  test('dropped bot: the X pixel (twq config page view on load) is never loaded', async () => {
    global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ scripts: [], pixels: { x: { enabled: true, pixel_id: 'x1' } } }) }) as unknown as typeof fetch;
    manager = new ContainerManager({ workspaceId: 'ws', droppedBot: () => true });
    const moduleGet = jest.spyOn((manager as any).destinationPixels, 'get');
    await manager.init();
    expect(await (manager as any).startDestinationPixel('x', { enabled: true, pixel_id: 'x1' })).toBe('blocked');
    expect(moduleGet).not.toHaveBeenCalled();
    expect(document.querySelectorAll('script[src*="dl.pixels"]')).toHaveLength(0);
  });

  test('not a bot (or switch off): as today', async () => {
    respond();
    manager = new ContainerManager({ workspaceId: 'ws', droppedBot: () => false });
    await manager.init();
    expect('send_page_view' in gtagConfig()[2]).toBe(false);
    expect(ttqPages()).toHaveLength(1);
  });
});
