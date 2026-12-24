/**
 * A browser that blocks storage throws on the mere read of `window.localStorage`.
 * Importing the SDK there must not throw: it is part of the site's own bundle.
 * A full storage refuses writes; the refused value must still be readable.
 */

export {};

const realLocal = Object.getOwnPropertyDescriptor(window, 'localStorage')!;
const realSession = Object.getOwnPropertyDescriptor(window, 'sessionStorage')!;

function load(): typeof import('../src/storage') {
  let mod!: typeof import('../src/storage');
  jest.isolateModules(() => { mod = require('../src/storage'); });
  return mod;
}

beforeEach(() => { jest.spyOn(console, 'warn').mockImplementation(() => {}); });

afterEach(() => {
  jest.restoreAllMocks();
  Object.defineProperty(window, 'localStorage', realLocal);
  Object.defineProperty(window, 'sessionStorage', realSession);
  window.localStorage.clear();
});

describe('storage blocked by the browser', () => {
  function block(): void {
    const get = () => { throw new DOMException('Access is denied for this document.', 'SecurityError'); };
    Object.defineProperty(window, 'localStorage', { configurable: true, get });
    Object.defineProperty(window, 'sessionStorage', { configurable: true, get });
  }

  test('the storage module loads and keeps values in memory', () => {
    block();
    const { storage, sessionStorage } = load();
    expect(storage.set('dl_x', 'one')).toBe(true);
    expect(storage.getString('dl_x')).toBe('one');
    expect(sessionStorage.get('dl_x')).toBeNull();
  });

  test('the whole SDK can be imported', () => {
    block();
    expect(() => jest.isolateModules(() => { require('../src/index'); })).not.toThrow();
  });

  test('init() and track() work, with cookies blocked too, and the event is sent', async () => {
    block();
    const cookie = jest.spyOn(document, 'cookie', 'get').mockImplementation(() => {
      throw new DOMException('The document is sandboxed.', 'SecurityError');
    });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const originalFetch = global.fetch;
    const sent: string[] = [];
    global.fetch = jest.fn(async (_url: string, init: any) => {
      for (const event of JSON.parse(init?.body ?? '{}').events ?? []) sent.push(event.event_name);
      return { ok: true, status: 200, json: async () => ({}), text: async () => '', headers: { get: () => null } };
    }) as unknown as typeof fetch;
    let sdk: any;
    jest.isolateModules(() => { sdk = require('../src/index').createDatalyrInstance(); });
    sdk.init({ workspaceId: 'ws-blocked', enableContainer: false, trackPageViews: false, inAppHandoff: false });
    await sdk.ready();
    sdk.track('signup');
    await sdk.flush();
    expect(sent).toContain('signup');
    sdk.destroy();
    global.fetch = originalFetch;
    cookie.mockRestore();
    delete (window as any).datalyr;
  });
});

test('reading a cookie returns null where document.cookie throws (sandboxed iframe)', () => {
  const { cookies } = load();
  jest.spyOn(document, 'cookie', 'get').mockImplementation(() => {
    throw new DOMException('The document is sandboxed.', 'SecurityError');
  });
  expect(cookies.get('_fbp')).toBeNull();
});

describe('storage full', () => {
  test('a refused write is read back, a later good write replaces it, remove clears it', () => {
    const { storage } = load();
    storage.set('dl_x', 'old');
    const full = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });

    expect(storage.set('dl_x', 'new')).toBe(false);
    expect(storage.getString('dl_x')).toBe('new');
    expect(storage.get('dl_x')).toBe('new');

    full.mockRestore();
    expect(storage.set('dl_x', 'newer')).toBe(true);
    expect(storage.getString('dl_x')).toBe('newer');
    expect(window.localStorage.getItem('dl_dl_x')).toBe('newer');

    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    storage.set('dl_x', 'refused');
    storage.remove('dl_x');
    expect(storage.get('dl_x')).toBeNull();
  });

  test('full when the page loads: stored values are read, and removed for good', async () => {
    window.localStorage.setItem('dl_dl_x', 'old');
    window.localStorage.setItem('dl_dl_y', 'secret');
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    const { storage } = load();
    expect(storage.getString('dl_x')).toBe('old');
    storage.remove('dl_y');
    expect(window.localStorage.getItem('dl_dl_y')).toBeNull();
    expect(storage.set('dl_x', 'new')).toBe(false);
    expect(storage.getString('dl_x')).toBe('new');
  });

  test('what another tab stores later is not hidden by the refused value', () => {
    const { storage } = load();
    storage.set('dl_x', 'old');
    const full = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    storage.set('dl_x', 'refused');
    full.mockRestore();
    window.localStorage.setItem('dl_dl_x', 'other tab');
    expect(storage.get('dl_x')).toBe('other tab');
    expect(storage.getString('dl_x')).toBe('other tab');
  });

  test('says it once, not on every write', () => {
    const { storage } = load();
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    for (let i = 0; i < 20; i++) storage.set('dl_x', i);
    expect((console.warn as jest.Mock).mock.calls.length).toBe(1);
  });
});
