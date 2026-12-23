/**
 * @jest-environment jsdom
 * @jest-environment-options {"url": "https://www.shop.example.com/landing"}
 */

/**
 * Visitor id: the exact writes the script makes today, pinned.
 *
 * Every write to document.cookie and localStorage made while the visitor id is
 * read, created or reset is recorded in order and compared with a literal list.
 * These tests landed (and passed CI) on the unchanged 1.10.0 code BEFORE the
 * server-set cookie (`__dl_vid_s`) was added, so they are the proof that a
 * visitor without that cookie gets byte-for-byte the same cookie, value,
 * attributes, localStorage and number of writes as before.
 *
 * The page is https://www.shop.example.com, so the root-domain cookie carries
 * `domain=.example.com` and `Secure`, as on a real site.
 */

import { IdentityManager } from '../src/identity';
import { storage } from '../src/storage';
import * as utils from '../src/utils';

type DatalyrSdkModule = typeof import('../src/index');

const A = 'anon_0a1b2c3d-1111-4111-8111-111111111111';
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

/** Ordered log of every cookie and localStorage write until restore(). */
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

function rootCookie(name: string, value: string): void {
  document.cookie = `${name}=${value}; domain=.example.com; path=/; max-age=31536000; SameSite=Lax; Secure`;
}

describe('visitor id writes without the server cookie (pinned on 1.10.0)', () => {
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

  test('first visit: one root-domain cookie, then localStorage', () => {
    rec = recordWrites();
    const identity = new IdentityManager();
    expect(identity.getAnonymousId()).toBe(NEW_ID);
    expect(rec.log).toEqual([
      `cookie __dl_visitor_id=${NEW_ID}; ${ROOT_ATTRS}`,
      `set dl_dl_anonymous_id=${NEW_ID}`,
    ]);
  });

  test('returning visitor with the cookie: no cookie write, localStorage synced', () => {
    rootCookie('__dl_visitor_id', A);
    rec = recordWrites();
    const identity = new IdentityManager();
    expect(identity.getAnonymousId()).toBe(A);
    expect(rec.log).toEqual([`set dl_dl_anonymous_id=${A}`]);
  });

  test('returning visitor with localStorage only: cookie rewritten', () => {
    storage.set('dl_anonymous_id', A);
    rec = recordWrites();
    const identity = new IdentityManager();
    expect(identity.getAnonymousId()).toBe(A);
    expect(rec.log).toEqual([`cookie __dl_visitor_id=${A}; ${ROOT_ATTRS}`]);
  });

  test('live session record recovers the id: cookie then localStorage', () => {
    storage.set('dl_session_data', { id: 'sess_x', isActive: true, lastActivity: Date.now(), visitorId: A });
    rec = recordWrites();
    const identity = new IdentityManager();
    expect(identity.getAnonymousId()).toBe(A);
    expect(rec.log).toEqual([
      `cookie __dl_visitor_id=${A}; ${ROOT_ATTRS}`,
      `set dl_dl_anonymous_id=${A}`,
    ]);
  });

  test('tracking not allowed at init, first visit: no write at all', () => {
    rec = recordWrites();
    const identity = new IdentityManager({ persistNewId: false });
    expect(identity.getAnonymousId()).toBe(NEW_ID);
    expect(rec.log).toEqual([]);
  });

  test('tracking not allowed at init, returning visitor: localStorage synced as before', () => {
    rootCookie('__dl_visitor_id', A);
    rec = recordWrites();
    const identity = new IdentityManager({ persistNewId: false });
    expect(identity.getAnonymousId()).toBe(A);
    expect(rec.log).toEqual([`set dl_dl_anonymous_id=${A}`]);
  });

  test('a cookie whose name only starts the same is not read', () => {
    rootCookie('__dl_vid_sx', NEW_ID);
    rootCookie('x__dl_vid_s', NEW_ID);
    rootCookie('__dl_visitor_id', A);
    rec = recordWrites();
    const identity = new IdentityManager();
    expect(identity.getAnonymousId()).toBe(A);
    expect(rec.log).toEqual([`set dl_dl_anonymous_id=${A}`]);
  });

  test('reset(): the same removals, a new id in localStorage, then the cookie', () => {
    rootCookie('__dl_visitor_id', A);
    const identity = new IdentityManager();
    rec = recordWrites();
    identity.reset();
    expect(identity.getAnonymousId()).toBe(NEW_ID);
    expect(rec.log).toEqual([
      'remove dl_dl_user_id_kind',
      'remove dl_dl_user_id',
      'remove dl_dl_user_id_pii',
      'remove dl_dl_user_traits',
      'remove dl_dl_user_id_kind',
      `set dl_dl_anonymous_id=${NEW_ID}`,
      `cookie __dl_visitor_id=${NEW_ID}; ${ROOT_ATTRS}`,
    ]);
  });
});

describe('first event without the server cookie (pinned on 1.10.0)', () => {
  beforeEach(clearAll);
  afterEach(() => { jest.restoreAllMocks(); clearAll(); });

  function loadSdk(): DatalyrSdkModule {
    let sdk!: DatalyrSdkModule;
    jest.isolateModules(() => { sdk = require('../src/index') as DatalyrSdkModule; });
    return sdk;
  }

  /** Every value under an identity key anywhere in the payload. */
  function identityValues(node: unknown, out: string[] = []): string[] {
    if (!node || typeof node !== 'object') return out;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (['visitor_id', 'visitorId', 'anonymous_id', 'anonymousId', 'distinct_id', 'canonical_id'].includes(key)) {
        out.push(String(value));
      }
      identityValues(value, out);
    }
    return out;
  }

  test('a returning visitor sends their cookie id in every identity field, and the cookie is unchanged', async () => {
    rootCookie('__dl_visitor_id', A);
    const instance: any = loadSdk().createDatalyrInstance();
    instance.init({
      workspaceId: 'ws-identity-no-change',
      enableContainer: false,
      enableFingerprinting: false,
      enablePerformanceTracking: false,
      trackPageViews: false,
      trackSPA: false,
      stripePaymentLinks: false,
    });
    await instance.ready();
    const seen: any[] = [];
    jest.spyOn(instance.queue, 'enqueue').mockImplementation((payload: any) => { seen.push(payload); });
    instance.track('first_event');
    expect(seen.length).toBeGreaterThan(0);
    const values = seen.flatMap((payload) => identityValues(payload));
    expect(values.length).toBeGreaterThan(0);
    expect(new Set(values)).toEqual(new Set([A]));
    expect(document.cookie).toContain(`__dl_visitor_id=${A}`);
    expect(localStorage.getItem('dl_dl_anonymous_id')).toBe(A);
    instance.destroy?.();
  });
});
