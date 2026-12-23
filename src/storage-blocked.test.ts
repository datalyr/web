/**
 * A browser that blocks storage throws on the mere read of `window.localStorage`.
 * Importing the SDK there must not throw: it is part of the site's own bundle.
 * A full storage refuses writes; the refused value must still be readable.
 */

export {};

const realLocal = Object.getOwnPropertyDescriptor(window, 'localStorage')!;
const realSession = Object.getOwnPropertyDescriptor(window, 'sessionStorage')!;

function load(): typeof import('./storage') {
  let mod!: typeof import('./storage');
  jest.isolateModules(() => { mod = require('./storage'); });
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
    expect(() => jest.isolateModules(() => { require('./index'); })).not.toThrow();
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

  test('says it once, not on every write', () => {
    const { storage } = load();
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    for (let i = 0; i < 20; i++) storage.set('dl_x', i);
    expect((console.warn as jest.Mock).mock.calls.length).toBe(1);
  });
});
