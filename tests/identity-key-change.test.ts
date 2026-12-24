/**
 * The stored email and traits are encrypted with a key that belongs to the visitor.
 * reset() and an account switch change that id. The next page must still know the
 * user, and text it cannot decrypt must never be used as the user id.
 */

export {};

const nodeCrypto = require('crypto').webcrypto;
Object.defineProperty(globalThis, 'crypto', { value: nodeCrypto, configurable: true, writable: true });
if (typeof globalThis.TextEncoder === 'undefined') {
  const { TextEncoder, TextDecoder } = require('util');
  Object.assign(globalThis, { TextEncoder, TextDecoder });
}

const A = 'ana@example.com';
const B = 'ben@example.com';

describe('identity across a visitor id change', () => {
  const originalFetch = global.fetch;
  const pages: any[] = [];

  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' })) as unknown as typeof fetch;
    localStorage.clear();
    for (const pair of document.cookie.split(';')) document.cookie = `${pair.split('=')[0].trim()}=; path=/; max-age=0`;
  });

  afterEach(async () => {
    await settle();
    pages.splice(0).forEach((page) => page.destroy());
    global.fetch = originalFetch;
    delete (window as any).datalyr;
    localStorage.clear();
    jest.restoreAllMocks();
  });

  function setVisitorCookie(value: string): void {
    document.cookie = `__dl_visitor_id=${value}; path=/`;
  }

  /** Key derivation and encryption run off the main thread: give them real time. */
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 10)); };

  /** init() on a fresh page load, not waiting for anything. */
  function open(): any {
    let sdk: any;
    jest.isolateModules(() => { sdk = require('../src/index').createDatalyrInstance(); });
    sdk.init({
      workspaceId: 'ws-key-change', enablePerformanceTracking: false, enableContainer: false,
      trackPageViews: false, trackSPA: false, stripePaymentLinks: false, stripeCheckoutSessions: false, inAppHandoff: false,
    });
    pages.push(sdk);
    return sdk;
  }

  async function nextPage(): Promise<any> {
    await settle();
    const sdk = open();
    await sdk.ready();
    await settle();
    return sdk;
  }

  test('logout, then another login: the next page knows the new user and keeps the visitor id', async () => {
    const first = await nextPage();
    first.identify(A, { email: A });
    first.reset();
    first.identify(B, { email: B });
    const visitor = first.getAnonymousId();

    const second = await nextPage();
    expect(second.getUserId()).toBe(B);
    expect(second.userProperties.email).toBe(B);
    second.identify(B, { email: B });
    expect(second.getAnonymousId()).toBe(visitor);
  });

  test('the visitor id changed on another subdomain: unknown user, never the encrypted text', async () => {
    const first = await nextPage();
    first.identify(A, { email: A });
    await settle();
    setVisitorCookie('anon_11111111-2222-4333-8444-555555555555');

    const second = await nextPage();
    const visitor = second.getAnonymousId();
    expect(visitor).toBe('anon_11111111-2222-4333-8444-555555555555');
    expect(second.getUserId()).toBeNull();
    expect(second.userProperties).toEqual({});
    second.identify(A, { email: A });
    expect(second.getAnonymousId()).toBe(visitor);
  });

  test('init() then identify() at once: traits are stored, nothing is logged as an error', async () => {
    const sdk = open();
    sdk.identify('acct_1', { email: A, plan: 'pro' });
    await settle();
    expect(console.error).not.toHaveBeenCalled();
    expect((await nextPage()).userProperties).toEqual({ email: A, plan: 'pro' });
  });

  test('init() then identify() of the same user keeps the traits stored earlier', async () => {
    (await nextPage()).identify('acct_1', { email: A, plan: 'pro' });
    await settle();
    open().identify('acct_1', { plan: 'team' });
    expect((await nextPage()).userProperties).toEqual({ email: A, plan: 'team' });
  });

  test.each([[{}], [{ plan: 'team' }]])('the same with an email as the user id, called with %j', async (traits) => {
    (await nextPage()).identify(A, { email: A, plan: 'pro', name: 'Ana' });
    await settle();
    const sdk = open();
    sdk.identify(A, traits);
    await sdk.ready();
    await settle();
    const expected = { email: A, plan: 'pro', name: 'Ana', ...traits };
    expect(sdk.userProperties).toEqual(expected);
    expect((await nextPage()).userProperties).toEqual(expected);
  });

  test('another user right after init() does not get the traits stored earlier', async () => {
    (await nextPage()).identify(A, { email: A, name: 'Ana' });
    await settle();
    open().identify(B, { email: B });
    expect((await nextPage()).userProperties).toEqual({ email: B });
  });

  test('two writes finishing out of order: the newer user stays stored', async () => {
    const encrypt = nodeCrypto.subtle.encrypt.bind(nodeCrypto.subtle);
    const sdk = await nextPage();
    let calls = 0;
    const spy = jest.spyOn(nodeCrypto.subtle, 'encrypt').mockImplementation(async (...args: any[]) => {
      calls += 1;
      if (calls <= 2) await new Promise((r) => setTimeout(r, 50)); // the first user's id and traits are slow
      return encrypt(...args);
    });
    sdk.identify(A, { email: A });
    sdk.reset();
    sdk.identify(B, { email: B });
    await settle();
    spy.mockRestore();
    const next = await nextPage();
    expect(next.getUserId()).toBe(B);
    expect(next.userProperties).toEqual({ email: B });
  });

  test('a page that cannot read the stored email leaves it when another tab has a new visitor', async () => {
    const sdk = await nextPage();
    localStorage.setItem('dl_dl_anonymous_id', 'anon_99999999-2222-4333-8444-555555555555'); // the other tab's login
    localStorage.setItem('dl_dl_user_id_pii', btoa('x'.repeat(60)));
    await sdk.identity.hydrateEncryptedUserId();
    expect(localStorage.getItem('dl_dl_user_id_pii')).not.toBeNull();
  });

  test.each([
    ['reset', (sdk: any) => sdk.reset()],
    ['optOut', (sdk: any) => sdk.optOut()],
  ])('init(), identify(), %s() at once: no email or traits come back', async (_label, clear) => {
    const sdk = open();
    sdk.identify(A, { email: A });
    clear(sdk);
    await settle();
    expect(localStorage.getItem('dl_dl_user_id_pii')).toBeNull();
    expect(localStorage.getItem('dl_dl_user_traits')).toBeNull();
  });

  test('values stored in plain text by an old version are still read', async () => {
    localStorage.setItem('dl_dl_user_traits', JSON.stringify({ email: A }));
    expect((await nextPage()).userProperties).toEqual({ email: A });
  });
});
