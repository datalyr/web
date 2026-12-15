/**
 * first_party_modules and google_tag_gateway: modules and gtag.js from the
 * customer domain dl.js was served from, one fallback to the usual host.
 * Off (absent / false) = the same URLs as before.
 */
import {
  appendScriptWithFallback,
  firstPartyOrigin,
  googleTagGatewayUrl,
  moduleBase,
  setFirstPartySwitches,
  setOwnScriptSrcForTests,
} from './first-party';
import { DestinationPixelsLoader, PIXELS_GLOBAL } from './destination-pixels';
import { ReplayLoader } from './replay-loader';
import { ContainerManager } from './container';

const OWN = 'https://t.example.com/dl.js';
const scripts = (part: string) => Array.from(document.querySelectorAll('script')).filter((s) => s.src.includes(part));
const fail = (script: HTMLScriptElement) => script.onerror?.(new Event('error'));

afterEach(() => {
  setFirstPartySwitches(null);
  setOwnScriptSrcForTests('');
  document.head.innerHTML = '';
  delete (window as any)[PIXELS_GLOBAL];
  delete (window as any).gtag;
  delete (window as any).dataLayer;
});

describe('own origin', () => {
  test.each([
    [OWN, 'https://t.example.com'],
    ['https://t.example.com/dl.js?v=2', 'https://t.example.com'],
    ['https://track.datalyr.com/dl.js', null],
    ['https://datalyr.com/dl.js', null],
    ['http://t.example.com/dl.js', null],
    ['https://unpkg.com/@datalyr/web/dist/datalyr.js', null],
    ['https://shop.example.com/assets/app.js', null],
    ['', null],
  ])('%s → %s', (src, origin) => {
    expect(firstPartyOrigin(src)).toBe(origin);
  });
});

describe('switches', () => {
  test('off: the usual hosts', () => {
    setOwnScriptSrcForTests(OWN);
    setFirstPartySwitches({ first_party_modules: 'true', google_tag_gateway: 1 } as any);
    expect(moduleBase('https://track.datalyr.com')).toBe('https://track.datalyr.com');
    expect(googleTagGatewayUrl('G-ABC123')).toBeNull();
  });
  test('on, but dl.js not from a customer domain: the usual hosts', () => {
    setOwnScriptSrcForTests('https://track.datalyr.com/dl.js');
    setFirstPartySwitches({ first_party_modules: true, google_tag_gateway: true });
    expect(moduleBase('https://track.datalyr.com')).toBe('https://track.datalyr.com');
    expect(googleTagGatewayUrl('G-ABC123')).toBeNull();
  });
  test('on: own origin; gateway path with the id upper case in both places', () => {
    setOwnScriptSrcForTests(OWN);
    setFirstPartySwitches({ first_party_modules: true, google_tag_gateway: true });
    expect(moduleBase('https://track.datalyr.com')).toBe('https://t.example.com');
    expect(googleTagGatewayUrl('g-abc123')).toBe('https://t.example.com/gtg/G-ABC123/?id=G-ABC123');
    expect(googleTagGatewayUrl('GTM-K9X2LQ')).toBe('https://t.example.com/gtg/GTM-K9X2LQ/?id=GTM-K9X2LQ');
    expect(googleTagGatewayUrl('AW-123456789')).toBe('https://t.example.com/gtg/AW-123456789/?id=AW-123456789');
    expect(googleTagGatewayUrl('G-ABC123/../x')).toBeNull();
    expect(googleTagGatewayUrl(42)).toBeNull();
  });
});

describe('appendScriptWithFallback', () => {
  test('first load errors: one fallback, then onerror', () => {
    const onerror = jest.fn();
    appendScriptWithFallback('https://a.example/x.js', 'https://b.example/x.js', (s) => { s.async = true; }, { onerror });
    fail(scripts('a.example')[0]);
    expect(scripts('a.example')).toHaveLength(0);
    expect(scripts('b.example')).toHaveLength(1);
    expect(scripts('b.example')[0].async).toBe(true);
    expect(onerror).not.toHaveBeenCalled();
    fail(scripts('b.example')[0]);
    expect(onerror).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('script')).toHaveLength(1);
  });
});

describe('dl.pixels module', () => {
  test('off: track.datalyr.com, no retry on error (as before)', () => {
    setOwnScriptSrcForTests(OWN);
    void new DestinationPixelsLoader('1.11.0', 50).get();
    expect(scripts('dl.pixels.')).toHaveLength(1);
    expect(scripts('dl.pixels.')[0].src).toBe('https://track.datalyr.com/dl.pixels.1.11.0.js');
    fail(scripts('dl.pixels.')[0]);
    expect(scripts('dl.pixels.')).toHaveLength(1);
  });
  test('on: own origin first, track.datalyr.com once on error', async () => {
    setOwnScriptSrcForTests(OWN);
    setFirstPartySwitches({ first_party_modules: true });
    const pending = new DestinationPixelsLoader('1.11.0', 1000).get();
    expect(scripts('dl.pixels.')[0].src).toBe('https://t.example.com/dl.pixels.1.11.0.js');
    fail(scripts('dl.pixels.')[0]);
    expect(scripts('dl.pixels.').map((s) => s.src)).toEqual(['https://track.datalyr.com/dl.pixels.1.11.0.js']);
    fail(scripts('dl.pixels.')[0]);
    await expect(pending).resolves.toBeNull();
  });
});

describe('dl.replay module', () => {
  const ctx = {
    workspaceId: 'ws_pub', sdkVersion: '1.11.0', endpoint: 'https://replay.datalyr.com/replay',
    getSessionId: () => 'sess_1', getVisitorId: () => 'anon_1',
  };
  test('off: track.datalyr.com', () => {
    setOwnScriptSrcForTests(OWN);
    new ReplayLoader(ctx as any).sync('replay', '1.11.0');
    expect(scripts('dl.replay.').map((s) => s.src)).toEqual(['https://track.datalyr.com/dl.replay.1.11.0.js']);
  });
  test('on: own origin first, track.datalyr.com once on error', () => {
    setOwnScriptSrcForTests(OWN);
    setFirstPartySwitches({ first_party_modules: true });
    new ReplayLoader(ctx as any).sync('replay', '1.11.0');
    expect(scripts('dl.replay.')[0].src).toBe('https://t.example.com/dl.replay.1.11.0.js');
    fail(scripts('dl.replay.')[0]);
    expect(scripts('dl.replay.').map((s) => s.src)).toEqual(['https://track.datalyr.com/dl.replay.1.11.0.js']);
  });
});

describe('Google tag', () => {
  const originalFetch = global.fetch;
  afterEach(() => { global.fetch = originalFetch; });
  async function container(): Promise<ContainerManager> {
    global.fetch = jest.fn().mockResolvedValue({
      ok: true, json: async () => ({ scripts: [], pixels: { google: { enabled: true, tag_id: 'G-ABC123' } } }),
    }) as unknown as typeof fetch;
    const manager = new ContainerManager({ workspaceId: 'ws' });
    await manager.init();
    return manager;
  }
  test('off: googletagmanager.com, config unchanged', async () => {
    setOwnScriptSrcForTests(OWN);
    const m = await container();
    expect(scripts('gtag').map((s) => s.src)).toEqual(['https://www.googletagmanager.com/gtag/js?id=G-ABC123']);
    expect((window as any).dataLayer.some((a: unknown[]) => a[0] === 'config' && a[1] === 'G-ABC123')).toBe(true);
    m.cleanupAllIframes();
  });
  test('on: the gateway path, googletagmanager.com once on error; gtag config unchanged', async () => {
    setOwnScriptSrcForTests(OWN);
    setFirstPartySwitches({ google_tag_gateway: true });
    const m = await container();
    const gateway = scripts('/gtg/');
    expect(gateway.map((s) => s.src)).toEqual(['https://t.example.com/gtg/G-ABC123/?id=G-ABC123']);
    expect((window as any).dataLayer.some((a: unknown[]) => a[0] === 'config' && a[1] === 'G-ABC123')).toBe(true);
    fail(gateway[0]);
    expect(scripts('gtag/js').map((s) => s.src)).toEqual(['https://www.googletagmanager.com/gtag/js?id=G-ABC123']);
    expect(scripts('/gtg/')).toHaveLength(0);
    m.cleanupAllIframes();
  });
});
