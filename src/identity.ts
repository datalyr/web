/**
 * Identity Management Module
 * Handles anonymous_id, user_id, and identity resolution
 */

import { storage, cookies } from './storage';
import { generateUUID, getRootDomain } from './utils';
import { IN_APP_HANDOFF_PARAM, isInAppBrowser, parseInAppHandoff } from './in-app-handoff';

const VISITOR_ID_RE = /^anon_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Safari caps a cookie written by JavaScript at 7 days, so a returning Safari
 * visitor came back as a new one. The site's OWN server may copy our visitor id
 * into this cookie (400 days, Path=/, Secure, SameSite=Lax, not HttpOnly);
 * a server-set cookie keeps its lifetime. Absent, it changes nothing.
 */
export const SERVER_VISITOR_COOKIE = '__dl_vid_s';
/**
 * The shape this script has always generated: `anon_` + a lowercase UUID
 * (crypto.randomUUID() and the fallback in generateUUID() are both lowercase).
 * Stricter than VISITOR_ID_RE on purpose: a case variant of a real id is not
 * one we wrote, and adopting it would split one visitor in two downstream.
 */
const SERVER_VISITOR_ID_RE = /^anon_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The server-cookie value a reset() moved away from (when the cookie could not be deleted). */
const SERVER_VISITOR_CLEARED_KEY = 'vid_s_cleared';

export type UserIdKind = 'provisional' | 'auto' | null;

/** 32-bit FNV-1a: ties the kind record to its user id without storing the id again. */
function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16);
}

export class IdentityManager {
  /** True when this browser continued an in-app browser's visitor (measurement only). */
  adoptedFromInAppHandoff = false;
  /** True when the visitor id came back from the stored session record (measurement only). */
  recoveredFromSession = false;
  private anonymousId: string;
  private userId: string | null = null;
  private sessionId: string | null = null;
  // when tracking is disallowed at init (opt-out / GPC / DNT), a freshly
  // generated id is kept in MEMORY only — no cookie / localStorage write. Events don't
  // send anyway; a later optIn()/consent grant persists on the next identify/reset.
  private persistNewId: boolean;
  private sessionTimeout: number;
  /** bumps whenever the persisted identity changes, so an in-flight
   *  encrypted write — or read (D01) — can tell it has been superseded. */
  private piiGeneration = 0;
  /** D01: the hydration currently awaiting an encrypted read. It is both the
   *  dedupe handle for concurrent hydrations (one decrypt per page load) and
   *  the handle reset()/invalidateIdentity() drop, so a read that resolves
   *  after a logout or a consent withdrawal cannot land on the new identity. */
  private inFlightHydration: Promise<void> | null = null;

  constructor(options: { persistNewId?: boolean; sessionTimeout?: number } = {}) {
    this.persistNewId = options.persistNewId !== false;
    this.sessionTimeout = options.sessionTimeout ?? 30 * 60 * 1000;
    this.anonymousId = this.getOrCreateAnonymousId();
    this.userId = this.getStoredUserId();
  }

  // How firm a user id is. null = an account the app asserted. 'provisional' =
  // the app's pre-login id (identify(id, traits, { provisional: true })). 'auto'
  // = an email auto-identify captured. A soft kind is not an account switch
  // when a different id follows.
  //
  // `dl_user_id_kind` is `<kind>:<salted hash of the user id>` ('account' for
  // an asserted id), read from storage on every call, so it can only ever
  // describe the id it was written for: an older SDK (or another tab) that
  // changes `dl_user_id` without touching it leaves a record that no longer
  // matches, which reads as an asserted account. The salt is random per
  // browser: it stops precomputed and cross-browser tests of the record, not
  // a reader of this browser's storage (who can decrypt dl_user_id_pii anyway).
  private static kindRecord(kind: 'provisional' | 'auto' | 'account', userId: string): string {
    let salt = storage.getString('dl_user_id_kind_salt');
    if (!salt) {
      salt = generateUUID();
      storage.set('dl_user_id_kind_salt', salt);
    }
    return `${kind}:${fnv1a(`${salt}|${userId}`)}`;
  }

  private static kindFor(userId: string | null): UserIdKind {
    if (!userId) return null;
    const record = storage.getString('dl_user_id_kind');
    if (!record) return null;
    for (const kind of ['provisional', 'auto'] as const) {
      if (record === IdentityManager.kindRecord(kind, userId)) return kind;
    }
    return null;
  }

  private persistUserIdKind(kind: UserIdKind, userId: string | null = this.userId): void {
    if (userId) storage.set('dl_user_id_kind', IdentityManager.kindRecord(kind ?? 'account', userId));
    else storage.remove('dl_user_id_kind');
  }

  /** True when no kind record exists at all: an id persisted by an SDK older
   *  than 1.9.12 (an asserted id now always writes an 'account' record). */
  hasNoKindRecord(): boolean {
    return storage.getString('dl_user_id_kind') == null;
  }

  /** The kind of the current user id; null for an asserted account or no user. */
  getUserIdKind(): UserIdKind {
    return IdentityManager.kindFor(this.userId);
  }

  /** Marks the current user id as auto-identified (a browser identified by an
   *  SDK older than the kind record). */
  markAutoIdentified(userId: string): void {
    if (this.userId === userId) this.persistUserIdKind('auto', userId);
  }

  /**
   * Whether this browser holds a user the provisional and auto-identify guards
   * must treat as signed in although `getUserId()` cannot show it: an email id
   * whose encrypted copy is not hydrated yet, or an id another tab wrote after
   * this page loaded. A provisional id never counts.
   */
  /** Set once the encrypted user id hydration has finished or cannot run. */
  private hydrationSettled = false;

  markHydrationSettled(): void {
    this.hydrationSettled = true;
  }

  /** The user id persisted in plaintext right now (another tab may have changed it). */
  getPersistedUserId(): string | null {
    return this.getStoredUserId();
  }

  hasUnloadedUser(): boolean {
    if (this.userId) return false;
    // Only while the encrypted copy can still load: once hydration has settled
    // (or was never possible, e.g. no crypto.subtle) a leftover blob is not a
    // user this page will ever see.
    if (!this.hydrationSettled && storage.getString('dl_user_id_pii')) return true;
    const stored = this.getStoredUserId();
    return !!stored && IdentityManager.kindFor(stored) !== 'provisional';
  }

  /**
   * Get or create anonymous ID (device/browser identifier)
   */
  private getOrCreateAnonymousId(): string {
    // 1. An EXISTING identity always wins — check the root-domain cookie (works across
    //    subdomains) then localStorage. a persisted visitor must NEVER be
    //    silently overwritten by a ?_dl_vid in the URL, or shared links would merge
    //    unrelated visitors (identity takeover). The CC bridge (restoreFromURL) writes
    //    this cookie BEFORE us, so the storefront visitor_id still wins there.
    // Read (and, in a real browser, remove) an in-app handoff token first, so it never
    // lingers in the address bar whichever branch below wins.
    const handedOffId = this.consumeInAppHandoff();
    let anonymousId = cookies.get('__dl_visitor_id');
    if (anonymousId) {
      storage.set('dl_anonymous_id', anonymousId); // sync to localStorage
      return anonymousId;
    }
    // 1b. Our cookie is gone (Safari deletes script-written cookies after 7
    //     days): a copy the site's own server set (__dl_vid_s) restores the
    //     visitor, ahead of this origin's localStorage, which can hold an id a
    //     reset() on another subdomain moved away from. Only a FALLBACK: it never
    //     overrides a live __dl_visitor_id, so a stale or planted copy cannot
    //     undo a reset() or flip the id between pages. Absent: one read, no write.
    const serverId = this.readServerVisitorId();
    if (serverId) {
      this.persistAnonymousId(serverId);
      return serverId;
    }
    anonymousId = storage.getString('dl_anonymous_id'); // raw string, no JSON.parse
    if (anonymousId) {
      this.setRootDomainCookie('__dl_visitor_id', anonymousId);
      return anonymousId;
    }

    // 2. Raw URL visitor IDs are never identity authority. A syntactically
    // valid ID is still replayable/attacker-chosen and can merge two people.
    // Strip the legacy parameter and generate a fresh local identity below.
    try {
      const urlParams = new URLSearchParams(window.location.search);
      if (urlParams.has('_dl_vid')) {
        this.stripUrlParam('_dl_vid');
      }
    } catch (e) {
      // URL parsing failed - continue to generate a fresh id
      console.warn('[Datalyr] Failed to parse URL for _dl_vid:', e);
    }

    // 2a. The browser kept our session record but lost the visitor id: Meta's
    // in-app browsers (Instagram ~2%, Facebook ~1% of sessions vs 0.2%
    // elsewhere, measured 2026-10-08) reload the ad landing page mid-session
    // with the session intact and both the cookie and dl_anonymous_id gone,
    // so a fresh id split one visit into two visitors. The record is this
    // browser's own storage (never the URL), only a LIVE session counts (an
    // expired record means the visit is over: a fresh id, as before 1.9.6), the
    // record carries the id only while tracking is allowed, and reset() always
    // starts a new session. While ids must stay in memory (on Shopify
    // that is also every page load before the Customer Privacy API answers) the
    // id is recovered into memory only and written on a grant.
    const fromSession = this.visitorIdFromSessionRecord();
    if (fromSession) {
      this.recoveredFromSession = true;
      this.persistAnonymousId(fromSession);
      return fromSession;
    }

    // 2b. A fresh in-app handoff: this browser has no visitor yet and was opened from an
    // in-app webview on this device moments ago — continue as that visitor.
    if (handedOffId) {
      this.adoptedFromInAppHandoff = true;
      this.persistAnonymousId(handedOffId);
      return handedOffId;
    }

    // 3. Generate a new ID (persisted unless tracking is disallowed at init).
    anonymousId = `anon_${generateUUID()}`;
    this.persistAnonymousId(anonymousId);
    return anonymousId;
  }

  /**
   * The server-set visitor id, or null when the cookie is absent, malformed,
   * present twice with different values, or the value a reset() on this
   * browser moved away from. Reads only: no write
   * happens unless the cookie is there and valid.
   */
  private readServerVisitorId(): string | null {
    try {
      // Every copy, not just the first: two copies with different values (say
      // a stale one on a narrower Path) are ambiguous, so none is trusted.
      const values = new Set<string>();
      for (const pair of (document.cookie || '').split(';')) {
        const trimmed = pair.trim();
        const eq = trimmed.indexOf('=');
        if (eq === -1 || trimmed.slice(0, eq) !== SERVER_VISITOR_COOKIE) continue;
        let raw = trimmed.slice(eq + 1);
        try { raw = decodeURIComponent(raw); } catch { /* keep raw; the shape test rejects it */ }
        values.add(raw);
      }
      if (values.size !== 1) return null;
      const [value] = Array.from(values);
      if (!SERVER_VISITOR_ID_RE.test(value)) return null;
      if (storage.getString(SERVER_VISITOR_CLEARED_KEY) === value) return null;
      return value;
    } catch {
      return null;
    }
  }

  /**
   * Expire the server-set visitor cookie (reset, opt-out, consent withdrawal),
   * on the root domain and host-only, Path=/ — the attributes the setup guide
   * tells servers to use. Returns the value that was visible before, or null
   * (and writes nothing) when there was none.
   *
   * A script cannot delete an HttpOnly cookie, nor one set with another Path or
   * Domain. An HttpOnly copy is invisible to this script, so it is never read
   * either. A copy on another Path stays; it is only ever a fallback (never
   * over a live __dl_visitor_id), and reset() remembers the value it moved away
   * from so that copy is not trusted later.
   */
  clearServerVisitorCookie(): string | null {
    let previous: string | null = null;
    try {
      previous = cookies.get(SERVER_VISITOR_COOKIE);
      if (previous === null) return null;
      const secure = location.protocol === 'https:' ? '; Secure' : '';
      const expired = `${SERVER_VISITOR_COOKIE}=; path=/; max-age=0; SameSite=Lax${secure}`;
      document.cookie = `${expired}; domain=${getRootDomain()}`;
      document.cookie = expired;
    } catch {
      // best-effort
    }
    return previous;
  }

  /**
   * Read the `_dl_h` handoff token and ALWAYS strip it from the address bar. Returns the
   * visitor id it carries only in a real browser, when it is ours and still fresh. A webview
   * never adopts (a webview -> webview share must not merge) and never forwards.
   */
  private consumeInAppHandoff(): string | null {
    try {
      if (typeof window === 'undefined') return null;
      const raw = new URLSearchParams(window.location.search).get(IN_APP_HANDOFF_PARAM);
      if (raw === null) return null;
      // Always strip. In a webview the token is not ours to adopt AND not ours to forward:
      // if the writer cannot run here (consent unresolved, feature off) a stranger's token
      // would otherwise sit in the address bar and ride the next "Open in Safari" or share.
      // The writer re-adds OUR token right after, when it is allowed to.
      this.stripUrlParam(IN_APP_HANDOFF_PARAM);
      if (isInAppBrowser()) return null;
      // An opted-out / GPC / DNT visitor sends nothing, so adopting buys nothing — and a
      // later consent grant would persist whatever id happened to be in the URL at load.
      if (!this.persistNewId) return null;
      return parseInAppHandoff(raw, Date.now());
    } catch {
      return null;
    }
  }

  private visitorIdFromSessionRecord(): string | null {
    try {
      const record = storage.get('dl_session_data');
      if (!record || typeof record !== 'object') return null;
      // The same test SessionManager uses to continue a session.
      const lastActivity = Number(record.lastActivity);
      if (record.isActive !== true || !Number.isFinite(lastActivity)
        || Date.now() - lastActivity >= this.sessionTimeout) return null;
      const id = record.visitorId;
      return typeof id === 'string' && VISITOR_ID_RE.test(id) ? id : null;
    } catch {
      return null;
    }
  }

  /**
   * The visitor id for the session record's recovery copy, or null while ids
   * must stay in memory only.
   */
  getPersistableAnonymousId(): string | null {
    if (!this.persistNewId) return null;
    // Another tab may have moved this browser to a new visitor (reset() on
    // logout): never stamp the old id over it.
    try {
      const stored = storage.getString('dl_anonymous_id');
      if (stored && stored !== this.anonymousId) return null;
    } catch {
      // unreadable storage: stamp what this page holds
    }
    return this.anonymousId;
  }

  /**
   * Persist a freshly-adopted/generated anonymous id to the root-domain cookie +
   * localStorage. Gated by persistNewId (don't write a tracking identifier for
   * an opted-out / GPC / DNT visitor at init).
   */
  private persistAnonymousId(id: string): void {
    if (!this.persistNewId) return;
    this.setRootDomainCookie('__dl_visitor_id', id);
    storage.set('dl_anonymous_id', id);
  }

  /**
   * / tracking became allowed mid-session (optIn / consent grant). Start
   * persisting AND flush the current in-memory anon id to the cookie + localStorage now.
   * Without this, a visitor declined at init keeps a memory-only id, so that session's
   * events land under a visitor_id that vanishes on the next page load (attribution
   * fragmentation). Idempotent — a no-op once already persisting.
   */
  enablePersistence(): void {
    if (this.persistNewId) return;
    this.persistNewId = true;
    this.persistAnonymousId(this.anonymousId);
  }

  /**
   * Remove a query param from the current URL via history.replaceState (best-effort).
   * Used so a consumed `_dl_vid` doesn't linger in the address bar and get re-shared.
   *
   */
  private stripUrlParam(param: string): void {
    try {
      if (typeof window === 'undefined' || typeof window.history?.replaceState !== 'function') return;
      const url = new URL(window.location.href);
      if (!url.searchParams.has(param)) return;
      url.searchParams.delete(param);
      const search = url.searchParams.toString();
      const newUrl = url.pathname + (search ? '?' + search : '') + url.hash;
      window.history.replaceState(window.history.state, '', newUrl);
    } catch {
      // best-effort — never block init on URL rewrite
    }
  }

  /**
   * Set a root domain cookie for cross-subdomain tracking
   */
  private setRootDomainCookie(name: string, value: string): void {
    try {
      const rootDomain = getRootDomain();
      const secure = location.protocol === 'https:' ? '; Secure' : '';
      const encodedValue = encodeURIComponent(value);

      // Set cookie with root domain, 1 year expiry
      document.cookie = `${name}=${encodedValue}; domain=${rootDomain}; path=/; max-age=31536000; SameSite=Lax${secure}`;

      // Verify cookie was set successfully (cookies.get already decodes)
      const verifyValue = cookies.get(name);
      if (verifyValue !== value) {
        // Fallback: try without domain (current subdomain only)
        document.cookie = `${name}=${encodedValue}; path=/; max-age=31536000; SameSite=Lax${secure}`;
      }
    } catch (e) {
      console.error('[Datalyr] Error setting root domain cookie:', e);
      // Still try to set without domain as fallback
      try {
        const secure = location.protocol === 'https:' ? '; Secure' : '';
        const encodedValue = encodeURIComponent(value);
        document.cookie = `${name}=${encodedValue}; path=/; max-age=31536000; SameSite=Lax${secure}`;
      } catch (fallbackError) {
        console.error('[Datalyr] Failed to set cookie even without domain:', fallbackError);
      }
    }
  }

  /**
   * Get stored user ID from previous session
   */
  private getStoredUserId(): string | null {
    // getString (not get) so a numeric-looking user_id ('12345') doesn't come
    // back as a JS number after reload, and a 16+-digit snowflake id isn't precision-
    // corrupted by JSON.parse — both would fragment identity from the second page on.
    return storage.getString('dl_user_id');
  }

  /**
   * — is this user id personally identifying, and therefore not
   * something we may write to localStorage in the clear?
   *
   * The auto-identify path calls `identify(email, { email })`, so the raw
   * address became the `user_id` and was written unencrypted to `dl_user_id`.
   * Measured 2026-07-25: on the four workspaces using auto-identify, **every**
   * event carrying a `user_id` had an email in that column (20,502 / 20,502 on
   * `f6260736` over 7 days) — while the surrounding code went to real lengths to
   * encrypt the *same* address in `dl_auto_identified_email`.
   *
   * Deliberately narrow: an email is the case that actually occurs and the one
   * the SDK itself creates. Opaque application ids — the overwhelming majority —
   * keep the existing fast, synchronous, plaintext path with no behaviour change.
   */
  private static looksLikePII(userId: string): boolean {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(userId);
  }

  /**
   * Persist the user id, encrypting it when it is PII.
   *
   * Three-way, and the ordering matters:
   *  - not PII        → plaintext `dl_user_id`, exactly as before (sync, always works)
   *  - PII + crypto   → encrypted `dl_user_id_pii`, and the plaintext key is REMOVED
   *  - PII, no crypto → memory only, and both keys removed
   *
   * That last branch is the deliberate trade. `crypto.subtle` is absent on
   * http:// and old browsers, and index.ts is explicit that encryption is for
   * PII-at-rest only and "must NOT gate event delivery". So we never block an
   * event — `this.userId` is set in memory first and every event still carries
   * it — we only decline to *persist* an address we cannot protect. The cost is
   * that a returning visitor on an insecure origin is re-identified by the next
   * `identify()` call rather than restored from storage; the alternative is
   * writing their email to disk in the clear, which is what this fixes.
   */
  private persistUserId(userId: string): void {
    if (!IdentityManager.looksLikePII(userId)) {
      storage.set('dl_user_id', userId);
      // a previous PII user's encrypted id must not linger once an
      // opaque id takes over. Reachable when identify('opaque') runs before
      // hydrateEncryptedUserId() has populated this.userId, so index.ts sees no
      // current user and skips its account-switch reset().
      this.piiGeneration += 1;
      storage.remove('dl_user_id_pii');
      return;
    }

    // Never leave a plaintext copy behind — including one written by a previous
    // SDK version before this fix existed.
    storage.remove('dl_user_id');

    // the encrypted write is async, and reset()/optOut()/consent
    // withdrawal are not. Without a generation guard this sequence resurrects a
    // logged-out user's email: identify(email) → write pending →
    // remove('dl_user_id_pii') deletes NOTHING because the write has not landed
    // → the write lands → next page load hydrates the previous user's address
    // and every event ships user_id = their email. Stamp the write and discard
    // it if the identity moved on while it was being encrypted.
    const generation = ++this.piiGeneration;
    storage.setEncrypted('dl_user_id_pii', userId, () => generation === this.piiGeneration)
      .catch(() => {
        // No crypto.subtle (http://, legacy browser) or a storage failure. Drop
        // the at-rest copy rather than falling back to plaintext PII — but only
        // if this write is still the current one, or we would delete a newer
        // user's successfully-written value.
        if (generation === this.piiGeneration) storage.remove('dl_user_id_pii');
      });
  }

  /**
   * Restore a PII user id that was persisted encrypted. Async by necessity, so
   * it cannot run in the constructor; index.ts calls it during init, right after
   * `dataEncryption.initialize()`.
   *
   * Never overwrites an id already established this page load — an explicit
   * `identify()` that has already run is fresher than anything on disk.
   */
  async hydrateEncryptedUserId(): Promise<void> {
    // D01 — stamp this hydration with the identity generation it started under.
    // The encrypted read is async; reset() (logout) and identify() (account
    // change) are not. Without the stamp, a read still in flight at logout
    // resolved AFTER reset() had cleared the user and rotated the anonymous id —
    // and the old completion check was only `!this.userId`, which reset() itself
    // had just made true — so the previous user's address was restored onto the
    // BRAND NEW device id. Every later event shipped their user_id and the
    // server asserted the fresh device belongs to them: the wrong person.
    //
    // Concurrent callers share ONE read: index.ts hydrates during init() and a
    // second call (a re-init, a late caller) must not start a second decrypt of
    // the same key — two runs racing each other can re-persist a value the
    // other just superseded. The handle is dropped as soon as the read settles,
    // and by reset()/invalidateIdentity() the moment the identity moves on.
    const existing = this.inFlightHydration;
    if (existing) return existing;
    const generation = this.piiGeneration;
    const run = this.runHydration(generation);
    this.inFlightHydration = run;
    try {
      await run;
    } finally {
      if (this.inFlightHydration === run) this.inFlightHydration = null;
      this.hydrationSettled = true;
    }
  }

  /**
   * Drop the current user WITHOUT rotating the anonymous id.
   *
   * The privacy purges (optOut(), setConsent({ analytics: false })) delete the
   * PII at rest, but deletion alone does not stop an encrypted read that is
   * already in flight: it resolves afterwards, `this.userId` is still null, and
   * the hydration restores the very address the visitor just asked us to
   * forget — every later event then ships their user_id again. Bumping the
   * generation is what makes that late read a no-op (isSuperseded), so those
   * paths call this next to their `storage.remove` calls.
   *
   * Distinct from reset(): a logout gets a brand-new device id, an opt-out
   * keeps the visitor's id (there is nothing left to unlink) and only forgets
   * who they are.
   */
  invalidateIdentity(): void {
    this.userId = null;
    this.persistUserIdKind(null, null);
    this.piiGeneration += 1;
    this.inFlightHydration = null;
  }

  /** Current identity generation. Bumps on reset() and on every persisted
   *  identity change — callers that await their own identity-derived read
   *  (index.ts's `dl_user_traits` hydration) compare it across the await and
   *  discard the result if it moved. (D01) */
  getIdentityGeneration(): number {
    return this.piiGeneration;
  }

  /** True when `generation` is no longer the live identity — i.e. reset() or an
   *  account change happened while an async read was in flight. */
  private isSuperseded(generation: number): boolean {
    return generation !== this.piiGeneration;
  }

  private async runHydration(generation: number): Promise<void> {
    // (a) — migrate a plaintext address written by <= 1.7.7.
    //
    // persistUserId() only removes `dl_user_id` when identify() runs again, and
    // for the exact population this fix targets it never does:
    // AutoIdentifyManager.initialize() returns early while
    // `dl_auto_identified_email` exists (auto-identify.ts:88), so the callback
    // never fires. Without this the raw email would sit in localStorage forever
    // on every already-auto-identified browser.
    const legacy = storage.getString('dl_user_id');
    if (legacy && IdentityManager.looksLikePII(legacy)) {
      if (!this.userId) this.userId = legacy;
      this.persistUserId(legacy);
      return;
    }

    // (b) — recover a write that was dropped because encryption was not
    // keyed yet. index.ts sets `initialized = true` before initializeAsync()
    // finishes, so the documented `init(); identify(email)` pattern can reach
    // persistUserId() before dataEncryption has a key; that write rejects and
    // nothing is persisted. By here the key exists, so retry once.
    if (this.userId && IdentityManager.looksLikePII(this.userId)) {
      // D01: pin the address we are retrying, and re-check the generation after
      // the await — a reset() in that window would leave `this.userId` null and
      // re-persist nothing, while an account change must not have OUR retry
      // overwrite the newer user's freshly-written value.
      const retrying = this.userId;
      const alreadyStored = await storage.getEncrypted('dl_user_id_pii', null);
      if (this.isSuperseded(generation)) return;
      if (!alreadyStored) this.persistUserId(retrying);
      return;
    }

    if (this.userId) return;
    try {
      const stored = await storage.getEncrypted('dl_user_id_pii', null);
      // D01: the read is only authoritative if the identity has not moved since
      // it started. `!this.userId` alone is NOT sufficient — logout satisfies it.
      if (this.isSuperseded(generation)) return;
      if (typeof stored === 'string' && stored && !this.userId) {
        this.userId = stored;
      } else if (stored === null && this.getPersistableAnonymousId()) {
        // Written under another visitor id's key: it can never be read again. (Not when
        // another tab has moved this browser to a new visitor: then it is that user's.)
        storage.remove('dl_user_id_pii');
      }
    } catch {
      // Undecryptable (rotated key, corrupt blob) — stay anonymous.
    }
  }

  /**
   * Get the anonymous ID
   */
  getAnonymousId(): string {
    return this.anonymousId;
  }

  /**
   * Get the user ID (if identified)
   */
  getUserId(): string | null {
    return this.userId;
  }

  /**
   * Get the distinct ID (primary identifier)
   * Returns user_id if identified, otherwise anonymous_id
   */
  getDistinctId(): string {
    return this.userId || this.anonymousId;
  }

  /**
   * Get canonical ID (alias for distinct_id)
   */
  getCanonicalId(): string {
    return this.getDistinctId();
  }

  /**
   * Set the session ID
   */
  setSessionId(sessionId: string): void {
    this.sessionId = sessionId;
  }

  /**
   * Get the session ID
   */
  getSessionId(): string | null {
    return this.sessionId;
  }

  /**
   * Identify a user
   * Links anonymous_id to user_id
   */
  identify(userId: string, traits: Record<string, any> = {}, kind: UserIdKind = null): Record<string, any> {
    if (!userId) {
      console.warn('[Datalyr] identify() called without userId');
      return {};
    }

    const previousUserId = this.userId;
    this.userId = userId;

    // Persist for future sessions. encrypted when the id is PII (the
    // auto-identify path makes it the raw email); plaintext otherwise.
    this.persistUserId(userId);
    this.persistUserIdKind(kind, userId);

    // Return identity link data (will be sent as $identify event)
    return {
      anonymous_id: this.anonymousId,
      user_id: userId,
      previous_id: previousUserId,
      traits: traits,
      identified_at: new Date().toISOString(),
      resolution_method: 'identify_call'
    };
  }

  /**
   * Alias one ID to another
   */
  alias(userId: string, previousId?: string): Record<string, any> {
    const aliasData = {
      userId,
      previousId: previousId || this.anonymousId,
      aliased_at: new Date().toISOString()
    };

    // Update current user ID if aliasing to current anonymous ID
    if (!previousId || previousId === this.anonymousId) {
      this.userId = userId;
      this.persistUserId(userId);
      this.persistUserIdKind(null, userId);
    }

    return aliasData;
  }

  /**
   * Reset the current user (on logout)
   * Clears user_id but keeps anonymous_id
   */
  reset(): void {
    // invalidate any encrypted write still in flight.
    // D01: the same bump invalidates an in-flight encrypted *read* — a hydration
    // that resolves after this point must not restore the logged-out user onto
    // the new anonymous id generated below. Dropping the handle as well means a
    // late resolution cannot be mistaken for the current one.
    this.invalidateIdentity();
    storage.remove('dl_user_id');
    // the encrypted PII copy must go too, or a logout would leave the
    // previous user's email at rest.
    storage.remove('dl_user_id_pii');
    storage.remove('dl_user_traits');
    this.persistUserIdKind(null, null);

    // Generate new anonymous ID for privacy
    this.anonymousId = `anon_${generateUUID()}`;
    storage.set('dl_anonymous_id', this.anonymousId);

    // Update root domain cookie with new ID
    this.setRootDomainCookie('__dl_visitor_id', this.anonymousId);

    // A server-set copy of the old id would bring it back once Safari drops
    // the cookie written above. Expire it (the site's server re-creates it from the new id), and
    // remember the old value in case the cookie could not be deleted (another
    // Path or Domain). Nothing is written when there is no such cookie.
    const previousServerId = this.clearServerVisitorCookie();
    if (previousServerId !== null && SERVER_VISITOR_ID_RE.test(previousServerId)) {
      storage.set(SERVER_VISITOR_CLEARED_KEY, previousServerId);
    }
  }

  /**
   * Get all identity fields for event payload
   */
  getIdentityFields(): Record<string, any> {
    return {
      // Modern fields
      distinct_id: this.getDistinctId(),
      anonymous_id: this.anonymousId,
      user_id: this.userId,
      
      // Legacy compatibility
      visitor_id: this.anonymousId,
      visitorId: this.anonymousId,
      canonical_id: this.getCanonicalId(),
      
      // Session
      session_id: this.sessionId,
      sessionId: this.sessionId,
      
      // Identity resolution
      resolution_method: 'browser_sdk',
      resolution_confidence: 1.0
    };
  }
}
