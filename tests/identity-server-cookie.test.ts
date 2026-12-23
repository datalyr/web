/**
 * @jest-environment jsdom
 * @jest-environment-options {"url": "https://www.shop.example.com/landing"}
 */

/**
 * The server-set visitor cookie (`__dl_vid_s`).
 *
 * Safari caps cookies written by JavaScript at 7 days. A site's own server can
 * copy our visitor id into `__dl_vid_s`; a server-set cookie keeps its lifetime.
 * The script uses it only when its own `__dl_visitor_id` is gone, ahead of this
 * origin's localStorage: a valid value restores the visitor and our cookie and
 * localStorage copy are rewritten to it; anything that is not exactly an id
 * this script generates, or two copies that disagree, is ignored. It never
 * overrides a live `__dl_visitor_id`. Reset and opt-out expire it.
 *
 * The no-change case (no `__dl_vid_s`) is pinned in identity-no-change.test.ts.
 */

import { IdentityManager, SERVER_VISITOR_COOKIE } from '../src/identity';
import { storage } from '../src/storage';
import * as utils from '../src/utils';

type DatalyrSdkModule = typeof import('../src/index');

const A = 'anon_0a1b2c3d-1111-4111-8111-111111111111';
const B = 'anon_5e6f7a8b-3333-4333-8333-333333333333';
const NEW_UUID = '9f8e7d6c-2222-4222-8222-222222222222';
const NEW_ID = `anon_${NEW_UUID}`;
const ROOT_ATTRS = 'domain=.example.com; path=/; max-age=31536000; SameSite=Lax; Secure';

const cookieDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie')!;
const realSetItem = Storage.prototype.setItem;
const realRemoveItem = Storage.prototype.removeItem;

function expireAllCookies(): void {
  for (const pair of document.cookie.split(';')) {
    const name = pair.split('=')[0].trim();
    if (!name) continue;
    for (const path of ['/', '/landing']) {
      for (const domain of ['', '; domain=.example.com']) {
        document.cookie = `${name}=; path=${path}; max-age=0${domain}`;
      }
    }
  }
}

function clearAll(): void {
  expireAllCookies();
  try { localStorage.clear(); } catch { /* memory fallback */ }
  window.history.replaceState({}, '', '/landing');
}

function recordWrites(): { log: string[]; restore: () => void } {
  const log: string[] = [];
  Object.defineProperty(document, 'cookie', {
    configurable: true,
    get() { return cookieDescriptor.get!.call(document); },
    set(value: string) { log.push(`cookie ${value}`); cookieDescriptor.set!.call(document, value); },
  });
  const setSpy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
    log.push(`set ${k}=${v}`);
    realSetItem.call(this, k, v);
  });
  const removeSpy = jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, k: string) {
    log.push(`remove ${k}`);
    realRemoveItem.call(this, k);
  });
  return {
    log,
    restore() {
      delete (document as any).cookie;
      setSpy.mockRestore();
      removeSpy.mockRestore();
    },
  };
}

/** As the setup guide tells a server to set it (minus HttpOnly, which a script cannot set or see). */
function serverCookie(value: string, path = '/'): void {
  document.cookie = `${SERVER_VISITOR_COOKIE}=${value}; domain=.example.com; path=${path}; max-age=34560000; SameSite=Lax; Secure`;
}

function rootCookie(name: string, value: string): void {
  document.cookie = `${name}=${value}; domain=.example.com; path=/; max-age=31536000; SameSite=Lax; Secure`;
}

function cookieValue(name: string): string | null {
  for (const pair of document.cookie.split(';')) {
    const [k, ...rest] = pair.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return null;
}

describe('__dl_vid_s restores a visitor whose cookie Safari deleted', () => {
  let rec: ReturnType<typeof recordWrites> | null = null;

  beforeEach(() => {
    clearAll();
    jest.spyOn(utils, 'generateUUID').mockReturnValue(NEW_UUID);
  });
  afterEach(() => {
    rec?.restore();
    rec = null;
    jest.restoreAllMocks();
    clearAll();
  });

  test('never overrides a live __dl_visitor_id: exactly today\'s returning-visitor writes', () => {
    rootCookie('__dl_visitor_id', A);
    serverCookie(B);
    rec = recordWrites();
    const identity = new IdentityManager();
    expect(identity.getAnonymousId()).toBe(A);
    expect(rec.log).toEqual([`set dl_dl_anonymous_id=${A}`]);
  });

  test('equal to __dl_visitor_id: exactly today\'s returning-visitor writes (no cookie rewrite)', () => {
    rootCookie('__dl_visitor_id', B);
    serverCookie(B);
    rec = recordWrites();
    const identity = new IdentityManager();
    expect(identity.getAnonymousId()).toBe(B);
    expect(rec.log).toEqual([`set dl_dl_anonymous_id=${B}`]);
  });

  test('our cookie gone, localStorage holds another id: the server copy wins and both are rewritten', () => {
    storage.set('dl_anonymous_id', A);
    serverCookie(B);
    rec = recordWrites();
    const identity = new IdentityManager();
    expect(identity.getAnonymousId()).toBe(B);
    expect(rec.log).toEqual([
      `cookie __dl_visitor_id=${B}; ${ROOT_ATTRS}`,
      `set dl_dl_anonymous_id=${B}`,
    ]);
    rec.restore(); rec = null;
    expect(cookieValue('__dl_visitor_id')).toBe(B);
    expect(cookieValue(SERVER_VISITOR_COOKIE)).toBe(B); // the server's cookie is never written by the script
  });

  test('two copies with different values are ambiguous: neither is used', () => {
    serverCookie(A, '/landing');
    serverCookie(B, '/');
    expect(new IdentityManager().getAnonymousId()).toBe(NEW_ID);
  });

  test('two identical copies are fine', () => {
    serverCookie(B, '/landing');
    serverCookie(B, '/');
    expect(new IdentityManager().getAnonymousId()).toBe(B);
  });

  test('Safari dropped our cookie and localStorage: the server copy restores the visitor', () => {
    serverCookie(B);
    rec = recordWrites();
    const identity = new IdentityManager();
    expect(identity.getAnonymousId()).toBe(B);
    expect(rec.log).toEqual([
      `cookie __dl_visitor_id=${B}; ${ROOT_ATTRS}`,
      `set dl_dl_anonymous_id=${B}`,
    ]);
  });

  test('wins over a live session record and over an in-app handoff', () => {
    storage.set('dl_session_data', { id: 'sess_x', isActive: true, lastActivity: Date.now(), visitorId: A });
    serverCookie(B);
    const identity = new IdentityManager();
    expect(identity.getAnonymousId()).toBe(B);
    expect(identity.recoveredFromSession).toBe(false);
    expect(identity.adoptedFromInAppHandoff).toBe(false);
  });

  test('tracking not allowed at init: adopted in memory only, nothing written', () => {
    serverCookie(B);
    rec = recordWrites();
    const identity = new IdentityManager({ persistNewId: false });
    expect(identity.getAnonymousId()).toBe(B);
    expect(rec.log).toEqual([]);
    rec.restore(); rec = null;
    // A later grant persists the adopted id.
    identity.enablePersistence();
    expect(cookieValue('__dl_visitor_id')).toBe(B);
    expect(storage.getString('dl_anonymous_id')).toBe(B);
  });

  test('a URL _dl_vid still never wins, with or without the server cookie', () => {
    serverCookie(B);
    window.history.replaceState({}, '', `/landing?_dl_vid=${A}`);
    expect(new IdentityManager().getAnonymousId()).toBe(B);
  });
});

describe('a malformed, empty, oversized or hostile __dl_vid_s is ignored', () => {
  let rec: ReturnType<typeof recordWrites> | null = null;

  beforeEach(() => {
    clearAll();
    jest.spyOn(utils, 'generateUUID').mockReturnValue(NEW_UUID);
  });
  afterEach(() => {
    rec?.restore();
    rec = null;
    jest.restoreAllMocks();
    clearAll();
  });

  // Raw cookie values as they would sit in the Cookie header.
  const BAD: Array<[string, string]> = [
    ['empty', ''],
    ['prefix only', 'anon_'],
    ['uuid without the prefix', '5e6f7a8b-3333-4333-8333-333333333333'],
    ['another prefix', 'user_5e6f7a8b-3333-4333-8333-333333333333'],
    ['upper-case variant of a real id', 'anon_5E6F7A8B-3333-4333-8333-333333333333'],
    ['upper-case prefix', 'ANON_5e6f7a8b-3333-4333-8333-333333333333'],
    ['one character short', B.slice(0, -1)],
    ['one character long', `${B}0`],
    ['non-hex character', B.slice(0, -1) + 'g'],
    ['trailing junk', `${B}%3Bpath%3D%2F`],
    ['leading space (encoded)', `%20${B}`],
    ['trailing newline (encoded)', `${B}%0A`],
    ['script tag', '%3Cscript%3Ealert(1)%3C%2Fscript%3E'],
    ['javascript url', 'javascript:alert(1)'],
    ['quotes and markup', '%22%3E%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E'],
    ['JSON object', '%7B%22id%22%3A%22' + B + '%22%7D'],
    ['oversized', 'anon_' + 'a'.repeat(4000)],
    ['oversized valid-looking prefix', B + 'a'.repeat(4000)],
    ['invalid percent-encoding', 'anon_%E0%A4%A'],
  ];

  test.each(BAD)('%s: a returning visitor keeps their id with exactly today\'s writes', (_label, raw) => {
    rootCookie('__dl_visitor_id', A);
    document.cookie = `${SERVER_VISITOR_COOKIE}=${raw}; domain=.example.com; path=/; Secure`;
    rec = recordWrites();
    const identity = new IdentityManager();
    expect(identity.getAnonymousId()).toBe(A);
    expect(rec.log).toEqual([`set dl_dl_anonymous_id=${A}`]);
  });

  test.each(BAD)('%s: a new visitor gets a fresh id, never the cookie value', (_label, raw) => {
    document.cookie = `${SERVER_VISITOR_COOKIE}=${raw}; domain=.example.com; path=/; Secure`;
    const identity = new IdentityManager();
    expect(identity.getAnonymousId()).toBe(NEW_ID);
  });
});

describe('reset() and the server cookie', () => {
  beforeEach(() => {
    clearAll();
    jest.spyOn(utils, 'generateUUID').mockReturnValue(NEW_UUID);
  });
  afterEach(() => { jest.restoreAllMocks(); clearAll(); });

  test('expires __dl_vid_s, moves our cookie and localStorage to the new id, and the next page load keeps the new id', () => {
    rootCookie('__dl_visitor_id', B);
    serverCookie(B);
    const identity = new IdentityManager();
    identity.reset();
    expect(identity.getAnonymousId()).toBe(NEW_ID);
    expect(cookieValue(SERVER_VISITOR_COOKIE)).toBeNull();
    expect(cookieValue('__dl_visitor_id')).toBe(NEW_ID);
    expect(storage.getString('dl_anonymous_id')).toBe(NEW_ID);
    expect(new IdentityManager().getAnonymousId()).toBe(NEW_ID);
  });

  test('a copy the script cannot delete (another Path) does not bring the old id back', () => {
    rootCookie('__dl_visitor_id', B);
    serverCookie(B, '/landing'); // visible on this page, but path=/ cannot expire it
    const identity = new IdentityManager();
    expect(identity.getAnonymousId()).toBe(B);
    identity.reset();
    expect(cookieValue(SERVER_VISITOR_COOKIE)).toBe(B); // the real limit: still there
    expect(new IdentityManager().getAnonymousId()).toBe(NEW_ID); // our live cookie wins
    // Safari later deletes our cookie: the stuck old copy is still not trusted.
    document.cookie = '__dl_visitor_id=; domain=.example.com; path=/; max-age=0';
    expect(new IdentityManager().getAnonymousId()).toBe(NEW_ID);
  });

  test('a fresh server copy of the NEW id after reset is trusted again', () => {
    rootCookie('__dl_visitor_id', B);
    serverCookie(B);
    new IdentityManager().reset();
    serverCookie(NEW_ID);
    document.cookie = '__dl_visitor_id=; domain=.example.com; path=/; max-age=0';
    localStorage.clear();
    expect(new IdentityManager().getAnonymousId()).toBe(NEW_ID);
  });
});

describe('clearServerVisitorCookie()', () => {
  beforeEach(clearAll);
  afterEach(() => { jest.restoreAllMocks(); clearAll(); });

  test('writes nothing when the cookie is absent', () => {
    rootCookie('__dl_visitor_id', A);
    const identity = new IdentityManager();
    const rec = recordWrites();
    try {
      expect(identity.clearServerVisitorCookie()).toBeNull();
      expect(rec.log).toEqual([]);
    } finally {
      rec.restore();
    }
  });

  test('expires a root-domain copy and a host-only copy, Path=/', () => {
    rootCookie('__dl_visitor_id', A);
    const identity = new IdentityManager();
    serverCookie(A);
    const rec = recordWrites();
    try {
      expect(identity.clearServerVisitorCookie()).toBe(A);
      expect(rec.log).toEqual([
        `cookie ${SERVER_VISITOR_COOKIE}=; path=/; max-age=0; SameSite=Lax; Secure; domain=.example.com`,
        `cookie ${SERVER_VISITOR_COOKIE}=; path=/; max-age=0; SameSite=Lax; Secure`,
      ]);
    } finally {
      rec.restore();
    }
    expect(cookieValue(SERVER_VISITOR_COOKIE)).toBeNull();
    document.cookie = `${SERVER_VISITOR_COOKIE}=${A}; path=/; Secure`; // host-only
    identity.clearServerVisitorCookie();
    expect(cookieValue(SERVER_VISITOR_COOKIE)).toBeNull();
  });
});

describe('opt-out and consent withdrawal clear the server cookie', () => {
  beforeEach(clearAll);
  afterEach(() => { jest.restoreAllMocks(); clearAll(); });

  function loadSdk(): DatalyrSdkModule {
    let sdk!: DatalyrSdkModule;
    jest.isolateModules(() => { sdk = require('../src/index') as DatalyrSdkModule; });
    return sdk;
  }

  async function makeSdk(): Promise<any> {
    const instance: any = loadSdk().createDatalyrInstance();
    instance.init({
      workspaceId: 'ws-server-cookie',
      enableContainer: false,
      enableFingerprinting: false,
      enablePerformanceTracking: false,
      trackPageViews: false,
      trackSPA: false,
      stripePaymentLinks: false,
    });
    await instance.ready();
    return instance;
  }

  test.each([
    ['optOut()', (i: any) => i.optOut()],
    ['setConsent({ analytics: false })', (i: any) => i.setConsent({ analytics: false })],
  ])('%s without __dl_vid_s: no write touches it', async (_label, act) => {
    rootCookie('__dl_visitor_id', B);
    const instance = await makeSdk();
    const rec = recordWrites();
    try {
      act(instance);
      expect(rec.log.filter((w) => w.includes(SERVER_VISITOR_COOKIE))).toEqual([]);
    } finally {
      rec.restore();
    }
    expect(cookieValue('__dl_visitor_id')).toBe(B);
    instance.destroy?.();
  });

  test('optOut() expires __dl_vid_s and keeps __dl_visitor_id as before', async () => {
    rootCookie('__dl_visitor_id', B);
    serverCookie(B);
    const instance = await makeSdk();
    instance.optOut();
    expect(cookieValue(SERVER_VISITOR_COOKIE)).toBeNull();
    expect(cookieValue('__dl_visitor_id')).toBe(B);
    instance.destroy?.();
  });

  test('setConsent({ analytics: false }) expires __dl_vid_s', async () => {
    rootCookie('__dl_visitor_id', B);
    serverCookie(B);
    const instance = await makeSdk();
    instance.setConsent({ analytics: false });
    expect(cookieValue(SERVER_VISITOR_COOKIE)).toBeNull();
    instance.destroy?.();
  });

  test('the first event after adoption carries the server id, not the stale localStorage id', async () => {
    storage.set('dl_anonymous_id', A);
    serverCookie(B);
    const instance = await makeSdk();
    const seen: any[] = [];
    jest.spyOn(instance.queue, 'enqueue').mockImplementation((payload: any) => { seen.push(payload); });
    instance.track('first_event');
    expect(seen.length).toBeGreaterThan(0);
    const json = JSON.stringify(seen);
    expect(json).toContain(B);
    expect(json).not.toContain(A);
    instance.destroy?.();
  });
});
