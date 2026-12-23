/**
 * Attribution Tracking Module
 * Handles UTM parameters, click IDs, and customer journey
 */

import { storage, cookies } from './storage';
import { detectReferrerSource, dropQueryParams, getAllQueryParams, getRegistrableDomain, isReturnHost, redactUrl, redactPath } from './utils';
import type { Attribution, TouchPoint } from './types';

export class AttributionManager {
  private static readonly KLAVIYO_BINDING_KEY = 'dl_klaviyo_profile_binding';
  /** Last twclid this browser took from a URL or a referrer (see recoverReferrerTwclid):
   * `{ v, expires_at }`, kept for the attribution window and only while marketing is allowed. */
  static readonly SEEN_TWCLID_KEY = 'dl_seen_twclid';
  // AppLovin's pixel accepts only a UUID v4 browser id; anything else is dropped.
  private static readonly AXWRT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  private referrerTwclidChecked = false;
  // The twclid recovered from document.referrer for the current URL (in memory only; reset
  // with the params cache on SPA navigation). Applied only while marketing is allowed.
  private referrerTwclid: string | null = null;
  private static readonly KLAVIYO_BINDING_TTL_MS = 10 * 60 * 1000;
  // FX-126 (remote switch `klaviyoSessionToken`, off by default): a DATALYR-signed
  // link token kept for the browser session, never past a dlk2 token's expiry.
  // Shape only; ingest verifies the signature on every event that carries it.
  private static readonly KLAVIYO_SESSION_TOKEN_KEY = 'dl_klaviyo_session_token';
  private static readonly KLAVIYO_TOKEN_RE = /^(?:dlk1\.[A-Za-z0-9]{1,64}\.[A-Za-z0-9_-]{43}|dlk2\.[A-Za-z0-9]{1,64}\.(\d{1,12})\.[A-Za-z0-9_-]{43})$/;
  static readonly KLAVIYO_SESSION_EVENTS: ReadonlySet<string> = new Set(['view_item', 'add_to_cart', 'checkout_started']);
  private klaviyoSessionTokenEnabled = false;
  private klaviyoSessionTokenGeneration = 0;
  private klaviyoSessionToken: { token: string; expiresAt: number | null; sessionId: string | null } | null = null;
  // True only for a token captured from this page load's URL: a kept token that
  // was never tied to a session must not be carried into a later one (verify N3).
  private klaviyoTokenCapturedThisLoad = false;
  private attributionWindow: number;
  private trackedParams: string[];
  private queryParamsCache: Record<string, string> | null = null;
  // asOf(): the page and time a held call was made at, while it is replayed.
  private moment: { href: string; time: number; store: boolean } | null = null;
  // Per page URL already read that way: its params and referrer-recovered twclid.
  private momentPages = new Map<string, [Record<string, string> | null, string | null]>();
  private pendingKlaviyoProfileId: string | null = null;
  private replaceVisibleUrl?: (url: string) => void;
  private UTM_PARAMS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id'];
  // Updated to match dl.js - includes ALL ad platform click IDs
  private CLICK_IDS = [
    'fbclid',     // Facebook/Meta
    'gclid',      // Google Ads
    'gbraid',     // Google Ads (iOS)
    'wbraid',     // Google Ads (web)
    'ttclid',     // TikTok
    // OpenAI Ads. Captured by iOS and React Native since launch but
    // never by the web SDK, so every OpenAI Ads *web* conversion delivered with
    // attribution_type: none unless the customer passed the value by hand.
    // Placed after the Google block to match the mobile SDKs' ordering — the
    // first click id present wins, and this must not outrank fbclid/gclid.
    'oppref',     // OpenAI Ads
    'msclkid',    // Microsoft/Bing
    'twclid',     // Twitter/X
    'li_fat_id',  // LinkedIn
    'sclid',      // Snapchat (canonical internal name — see CLICK_ID_ALIASES)
    'dclid',      // Google Display/DoubleClick
    'epik',       // Pinterest
    'rdt_cid',    // Reddit
    'obclid',     // Outbrain
    'irclid',     // Impact Radius
    'ko_click_id', // Klaviyo
    // AppLovin Axon appends BOTH to every ad click. Kept verbatim (AppLovin documents
    // no format). Last, so they never outrank an existing click id on the same URL.
    // `alart` is AppLovin's app-user id and rides with `aleid`: see NON_CLICK_EVIDENCE_IDS.
    'aleid',      // AppLovin
    'alart'       // AppLovin (app users)
  ];
  // Captured, persisted and consent-stripped like every CLICK_IDS entry, but NOT click
  // evidence: never the primary clickId/clickIdType (so never source/medium paid), and on
  // its own never a "real signal" that replaces the stored touch. Same as the workers
  // (infra/cloudflare/lib/click-ids.js CLICK_SIGNAL_FIELDS excludes it).
  private NON_CLICK_EVIDENCE_IDS = new Set(['alart']);
  // Real ad-platform URL params whose value we store under a canonical internal
  // name. Snapchat appends &ScCid= (alias `sccid`) to the landing URL — it does
  // NOT use `sclid`. Query-param lookup is case-sensitive, so capture the real
  // params and normalize to `sclid`, which ingest / the MV / server-side
  // attribution all key on. Without this, real Snap ad clicks captured nothing.
  private CLICK_ID_ALIASES: Record<string, string> = {
    ScCid: 'sclid',
    sccid: 'sclid',
    // Impact's real landing param is `irclickid`; capture it and normalize to the canonical
    // `irclid` that ingest / the MV / the source map (`irclid→impact`) all key on. Without
    // this, real Impact affiliate clicks were dark on web (only bare `irclid` was captured).
    irclickid: 'irclid',
  };
  // Default tracked params matching dl.js
  private DEFAULT_TRACKED_PARAMS = [
    'lyr',        // Datalyr partner tracking
    'ref',        // Generic referral
    'source',     // Generic source (non-UTM)
    'campaign',   // Generic campaign (non-UTM)
    'medium',     // Generic medium (non-UTM)
    'gad_source', // Google Ads source parameter
    // Ad ENTITY ids. Every platform exposes id macros next to the name macros
    // ({{campaign.id}}, __CAMPAIGN_ID__, {campaignid}); ids are the only
    // rename-proof key back to synced spend, because a campaign renamed
    // mid-flight breaks a name join retroactively for the whole reporting
    // window and two ads sharing a name collapse into one row. The UTMs keep
    // carrying names for display — these carry the join.
    'campaign_id',
    'adset_id',
    'ad_id',
    // Meta-only breakdowns. No join duty: they exist so a buyer can see WHERE
    // an install came from without exporting a Meta-side breakdown.
    'placement',
    'site_source_name',
    // Datalyr-owned Klaviyo parameters. These live beside merchant UTMs so
    // account-level setup never replaces customer values.
    'dl_ksource',
    'dl_kmessage_id'
  ];

  // ad-cookie fields (Meta/Google Ads/TikTok/Snap) that are MARKETING-scoped. When
  // marketing consent is declined these are neither synthesized/written nor shipped. Google
  // Analytics cookies (_ga/_gid) and utm_* stay — they're analytics-scoped.
  // These are the event_data KEYS captureAdCookies() emits, which for LinkedIn is the
  // renamed `_li_fat_id` (the cookie itself is `li_fat_id`, the URL param's name).
  // AppLovin's server-mirrored `axwrt` cookie ships under `_axwrt`; `axwrt` is listed too
  // so the bare name can never reach a declined payload either.
  private MARKETING_COOKIES = [
    '_fbp', '_fbc', '_gcl_aw', '_gcl_dc', '_gcl_gb', '_gcl_ha', '_gac', '_ttp', '_ttc', '_scid',
    '_twclid', '_twpid', '_axeid', '_axwrt', 'axwrt', '_axart', '_li_fat_id',
    // extra_link_signals (ad cookies only; GA4 session id and Segment's anonymous id
    // are analytics-scoped like _ga/_gid and stay).
    '_gcl_au', '_rdt_uuid',
  ];
  // extra_link_signals (remote switch, off unless exactly true). Captured only while the
  // switch is on; marketing-scoped like every CLICK_IDS entry (stripped from payloads on a
  // decline, and not kept in stored touches under a decline).
  // Click evidence: may be the primary clickId, after every existing click id.
  private EXTRA_CLICK_IDS = [
    'tblcid',   // Taboola
    'mgidcid',  // MGID
    'awc',      // Awin
  ];
  // Real landing params stored under an existing canonical click id. Outbrain's click-id
  // macro is appended under a param name the advertiser chooses; these two are common.
  private EXTRA_CLICK_ID_ALIASES: Record<string, string> = {
    ob_click_id: 'obclid',
    dicbo: 'obclid',
  };
  // Kept with the visit, but not click evidence (never the primary clickId, never a
  // real signal alone): a Google source marker, a share id and an email campaign id.
  // (Klaviyo's _kx is left out: a Klaviyo profile id never enters touch storage.)
  private EXTRA_NON_EVIDENCE_IDS = [
    'gclsrc',   // Google (source of a gclid: aw.ds, ds, ...)
    'igshid',   // Instagram share
    'mc_cid',   // Mailchimp campaign
  ];
  private extraLinkSignalsFn?: () => boolean;
  // The landing URL's params, kept in memory for the page (queryParamsCache is cleared
  // on SPA navigation), so ids the switch enables can still be read from the landing
  // URL when the switch only becomes known after the landing capture.
  private landingParams: Record<string, string> | null = null;
  // The page this document was opened on, and whether the visitor moved on from it since.
  private landingHref = typeof window === 'undefined' ? '' : window.location.href;
  private navigated = false;
  private paymentLinkDomainsFn?: () => string[];
  private landingTouchStored = { first: false, last: false };
  // When the landing capture ran, and the timestamp of the last touch stored from the
  // landing URL: a stored last touch newer than both came from a later navigation.
  private landingCapturedAt: number | null = null;
  private landingLastTouchAt: number | null = null;
  private lateExtrasApplied = false;
  // live marketing-consent predicate. Absent = allowed (preserves today's behavior);
  // returns false ONLY on an explicit decline (Shopify marketing:false / setConsent
  // marketing|sale=false), and is re-evaluated per event so a later grant restores capture.
  private marketingAllowedFn?: () => boolean;
  private marketingUnansweredFn?: () => boolean;

  constructor(options: {
    attributionWindow?: number;
    trackedParams?: string[];
    marketingAllowed?: () => boolean;
    /** Marketing is held only until the visitor answers: use nothing, but erase nothing stored earlier. */
    marketingUnanswered?: () => boolean;
    replaceVisibleUrl?: (url: string) => void;
    /** extra_link_signals switch (live; read per capture). Absent = off. */
    extraLinkSignals?: () => boolean;
    /** The site's own payment link hosts: coming back from one is not a new source. */
    paymentLinkDomains?: () => string[];
  } = {}) {
    this.attributionWindow = options.attributionWindow || 90 * 24 * 60 * 60 * 1000; // 90 days (increased from 30 for B2B sales cycles)
    // Merge default tracked params with user-provided ones
    this.trackedParams = [...this.DEFAULT_TRACKED_PARAMS, ...(options.trackedParams || [])];
    this.marketingAllowedFn = options.marketingAllowed;
    this.marketingUnansweredFn = options.marketingUnanswered;
    this.replaceVisibleUrl = options.replaceVisibleUrl;
    this.extraLinkSignalsFn = options.extraLinkSignals;
    this.paymentLinkDomainsFn = options.paymentLinkDomains;
  }

  /** extra_link_signals: on only when the predicate returns exactly true. */
  private extraLinkSignalsOn(): boolean {
    try {
      return this.extraLinkSignalsFn ? this.extraLinkSignalsFn() === true : false;
    } catch {
      return false;
    }
  }

  private validKlaviyoProfileId(value: unknown): string | null {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!id || id.length > 512 || /[\u0000-\u001f\u007f]/.test(id)) return null;
    return id;
  }

  /** Capture the dedicated Klaviyo identity parameter before URL redaction.
   * It deliberately never enters the Attribution object or touch storage. */
  private captureKlaviyoProfileBinding(params: Record<string, string>): void {
    if (!Object.prototype.hasOwnProperty.call(params, 'dl_kprofile_id')) return;
    const profileId = this.validKlaviyoProfileId(params.dl_kprofile_id);
    delete params.dl_kprofile_id;
    if (profileId && this.isMarketingAllowed()) {
      this.pendingKlaviyoProfileId = profileId;
      const kept = this.signedTokenShape(profileId);
      if (kept) {
        this.klaviyoSessionToken = kept;
        this.klaviyoTokenCapturedThisLoad = true;
        this.persistKlaviyoSessionToken();
      }
    }

    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has('dl_kprofile_id')) {
        url.searchParams.delete('dl_kprofile_id');
        const clean = `${url.pathname}${url.search}${url.hash}`;
        if (this.replaceVisibleUrl) this.replaceVisibleUrl(clean);
        else window.history.replaceState(window.history.state, '', clean);
      }
    } catch {
      // Capture still succeeds when a synthetic test/browser URL cannot parse.
    }
  }

  /** Called once encryption is ready. The short TTL only bridges async init or
   * a reload before the landing event is queued; it is not a profile cache. */
  async hydrateKlaviyoProfileBinding(): Promise<void> {
    if (this.isMarketingUnanswered()) return; // left in storage for after the answer
    const now = Date.now();
    if (!this.klaviyoSessionToken) {
      const kept = await storage.getEncrypted(AttributionManager.KLAVIYO_SESSION_TOKEN_KEY, null);
      const shaped = typeof kept?.token === 'string' ? this.signedTokenShape(kept.token) : null;
      if (shaped && this.isMarketingAllowed()) {
        this.klaviyoSessionToken = { ...shaped, sessionId: typeof kept.sessionId === 'string' ? kept.sessionId : null };
      } else if (kept) {
        storage.remove(AttributionManager.KLAVIYO_SESSION_TOKEN_KEY);
      }
    }
    if (!this.pendingKlaviyoProfileId) {
      const stored = await storage.getEncrypted(AttributionManager.KLAVIYO_BINDING_KEY, null);
      const restored = this.validKlaviyoProfileId(stored?.profileId);
      if (restored && Number(stored?.expiresAt) > now && this.isMarketingAllowed()) {
        this.pendingKlaviyoProfileId = restored;
      } else {
        storage.remove(AttributionManager.KLAVIYO_BINDING_KEY);
      }
    }
    if (this.pendingKlaviyoProfileId) {
      await storage.setEncrypted(AttributionManager.KLAVIYO_BINDING_KEY, {
        profileId: this.pendingKlaviyoProfileId,
        expiresAt: now + AttributionManager.KLAVIYO_BINDING_TTL_MS,
      });
    }
  }

  /** A token of a signed shape (never a raw id), with a dlk2 token's own expiry. */
  private signedTokenShape(value: string): { token: string; expiresAt: number | null; sessionId: null } | null {
    const m = AttributionManager.KLAVIYO_TOKEN_RE.exec(value);
    if (!m) return null;
    const expiresAt = m[1] ? Number(m[1]) * 1000 : null;
    if (expiresAt !== null && !(expiresAt > Date.now())) return null;
    return { token: value, expiresAt, sessionId: null };
  }

  private persistKlaviyoSessionToken(): void {
    if (!this.klaviyoSessionTokenEnabled || !this.klaviyoSessionToken) return;
    const generation = this.klaviyoSessionTokenGeneration;
    storage.setEncrypted(AttributionManager.KLAVIYO_SESSION_TOKEN_KEY, { ...this.klaviyoSessionToken })
      // A drop that happened while the encrypted write was in flight wins.
      .then(() => { if (generation !== this.klaviyoSessionTokenGeneration) storage.remove(AttributionManager.KLAVIYO_SESSION_TOKEN_KEY); })
      .catch(() => { /* kept in memory only */ });
  }

  private dropKlaviyoSessionToken(): void {
    this.klaviyoSessionTokenGeneration += 1;
    this.klaviyoSessionToken = null;
    this.klaviyoTokenCapturedThisLoad = false;
    storage.remove(AttributionManager.KLAVIYO_SESSION_TOKEN_KEY);
  }

  /** Ties the kept token to the current session (at startup and on every session
   * change). A token captured on this page load takes this session; any other
   * token belongs to its own session only, so a different session drops it. */
  bindKlaviyoSessionToken(sessionId: string): void {
    const kept = this.klaviyoSessionToken;
    if (!kept) return;
    if (!sessionId) { this.dropKlaviyoSessionToken(); return; }
    if (kept.sessionId === null) {
      if (!this.klaviyoTokenCapturedThisLoad) { this.dropKlaviyoSessionToken(); return; }
      kept.sessionId = sessionId;
      this.persistKlaviyoSessionToken();
      return;
    }
    if (kept.sessionId !== sessionId) this.dropKlaviyoSessionToken();
  }

  /** reset(): the next user never inherits the previous user's signed token. */
  resetKlaviyoSessionToken(): void {
    this.dropKlaviyoSessionToken();
  }

  /** Remote switch `klaviyoSessionToken` (container config). Off clears what was kept. */
  setKlaviyoSessionTokenEnabled(enabled: boolean): void {
    this.klaviyoSessionTokenEnabled = enabled === true;
    if (this.klaviyoSessionTokenEnabled) this.persistKlaviyoSessionToken();
    else this.dropKlaviyoSessionToken();
  }

  /** The session's signed token for a later Klaviyo-relevant event, or null. */
  klaviyoSessionTokenFor(eventName: string, sessionId: string, now = Date.now()): string | null {
    if (!this.klaviyoSessionTokenEnabled || !AttributionManager.KLAVIYO_SESSION_EVENTS.has(eventName)) return null;
    const kept = this.klaviyoSessionToken;
    if (!kept || this.isMarketingUnanswered()) return null;
    if (!this.isMarketingAllowed() || !sessionId || (kept.expiresAt !== null && !(kept.expiresAt > now))
      || (kept.sessionId !== null && kept.sessionId !== sessionId)) {
      this.dropKlaviyoSessionToken();
      return null;
    }
    if (kept.sessionId === null) {
      kept.sessionId = sessionId;
      this.persistKlaviyoSessionToken();
    }
    return kept.token;
  }

  /** One-shot binding for the next queued event. */
  consumeKlaviyoProfileBinding(): string | null {
    if (this.isMarketingUnanswered()) return null;
    if (!this.isMarketingAllowed()) this.pendingKlaviyoProfileId = null;
    const profileId = this.pendingKlaviyoProfileId;
    this.pendingKlaviyoProfileId = null;
    storage.remove(AttributionManager.KLAVIYO_BINDING_KEY);
    return profileId;
  }

  // default (no predicate / no signal) = allowed → byte-identical to prior behavior.
  private isMarketingUnanswered(): boolean {
    return this.marketingUnansweredFn?.() === true;
  }

  private isMarketingAllowed(): boolean {
    return this.marketingAllowedFn ? this.marketingAllowedFn() !== false : true;
  }

  /**
   * extra_link_signals turned on after the landing capture (the switch arrives with
   * /container-scripts): read the switch's ids from the landing URL kept in memory and
   * add them to this visit's stored touches. Same precedence as a capture with the
   * switch on (an existing click id is never replaced); consent scoping as in
   * touchForStorage. Once per page; no-op while the switch is off or before any
   * landing capture. Cookies need nothing here: they are read on every event.
   */
  applyLateExtraLinkSignals(): void {
    if (this.lateExtrasApplied || !this.landingParams || !this.extraLinkSignalsOn()) return;
    // Under a marketing decline none of these ids is kept at rest (touchForStorage).
    if (!this.isMarketingAllowed()) return;
    // A later navigation (SPA) already stored a newer last touch before the switch
    // arrived: that touch wins, and the landing's ids are not added anywhere.
    const stored = this.getLastTouch();
    const landingAt = this.landingLastTouchAt ?? this.landingCapturedAt;
    if (stored && typeof stored.timestamp === 'number' && landingAt !== null && stored.timestamp > landingAt) return;
    this.lateExtrasApplied = true;
    try {
      const saved = this.queryParamsCache;
      let landing: Attribution;
      try {
        this.queryParamsCache = this.landingParams;
        landing = this.captureAttribution();
      } finally {
        this.queryParamsCache = saved;
      }
      const extraKeys = [...this.EXTRA_CLICK_IDS, ...this.EXTRA_NON_EVIDENCE_IDS, 'obclid'];
      if (!extraKeys.some((k) => landing[k])) return;
      const extraIsClick = !!landing.clickIdType
        && (this.EXTRA_CLICK_IDS.includes(landing.clickIdType)
          || (landing.clickIdType === 'obclid' && !this.landingParams.obclid));

      const merge = (stored: Attribution): Attribution => {
        const merged: Attribution = { ...stored };
        for (const k of extraKeys) {
          if (landing[k] && !merged[k]) merged[k] = landing[k];
        }
        if (!merged.clickId && extraIsClick) {
          merged.clickId = landing.clickId;
          merged.clickIdType = landing.clickIdType;
          merged.source = landing.source;
          merged.medium = landing.medium;
        }
        return this.touchForStorage(merged);
      };

      const last = this.getLastTouch();
      if (this.landingTouchStored.last && last) {
        storage.set('dl_last_touch', merge(last));
      } else if (extraIsClick) {
        // The landing had no signal before the switch; its new click id is one now.
        this.storeLastTouch(this.touchForStorage(landing));
        this.landingTouchStored.last = true;
      }
      const first = this.getFirstTouch();
      if (this.landingTouchStored.first && first) {
        storage.set('dl_first_touch', merge(first));
      } else if (!first && extraIsClick) {
        this.storeFirstTouch(this.touchForStorage(landing));
        this.landingTouchStored.first = true;
      }
    } catch {
      // never breaks tracking
    }
  }

  /**
   * Clear query params cache (called on page navigation)
   * FIXED: Prevents stale attribution data on SPA navigation
   */
  clearCache(): void {
    this.navigated = true;
    this.forgetPage();
  }

  private forgetPage(): void {
    this.queryParamsCache = null;
    this.referrerTwclid = null;
  }

  /**
   * Run `read` as on the page and at the time a held call was made (held-calls.ts).
   * `store: false`: the call belongs to the visitor before a reset(), so nothing is
   * written to the first / last touch of the next one.
   */
  asOf<T>(moment: { href: string; time: number; store: boolean }, read: () => T): T {
    const live = moment.href === window.location.href;
    const own = [this.queryParamsCache, this.referrerTwclid] as const;
    const known = this.momentPages.get(moment.href);
    if (known) [this.queryParamsCache, this.referrerTwclid] = known;
    else if (!live) this.forgetPage();
    this.moment = moment;
    try {
      return read();
    } finally {
      this.moment = null;
      this.momentPages.set(moment.href, [this.queryParamsCache, this.referrerTwclid]);
      if (!live) [this.queryParamsCache, this.referrerTwclid] = own;
    }
  }

  private pageHref(): string {
    return this.moment?.href ?? window.location.href;
  }

  private pageParams(): Record<string, string> {
    if (!this.moment) return getAllQueryParams();
    try { return getAllQueryParams(new URL(this.moment.href).search); } catch { return {}; }
  }

  /**
   * X's pixel takes twclid from the URL, then from document.referrer's query string (then
   * its _twclid cookie, read in captureAdCookies under its own key). The referrer case is a
   * landing page that redirected, or was left, before dl.js read its URL.
   *
   * Decided ONCE per document, when the params cache is first filled, and held in memory
   * for the current URL: every getAttributionData() call on the page then gets the same
   * answer (no flip-flopping between calls). captureAttribution applies it exactly like a
   * URL twclid, but only while marketing is allowed: under a marketing decline it is never
   * applied, so it never reaches a touch, the payload or storage (as before 1.9.9).
   * Every twclid taken from a URL or a referrer is recorded under SEEN_TWCLID_KEY, and a
   * referrer value equal to it is never recovered again: that covers the next internal page
   * after a landing that carried it, and a reload / back / restored tab of a page whose
   * referrer had it, which must not overwrite a newer touch.
   */
  private recoverReferrerTwclid(params: Record<string, string>): void {
    if (params.twclid) {
      this.rememberTwclid(params.twclid);
      return;
    }
    if (this.referrerTwclidChecked) return;
    this.referrerTwclidChecked = true;
    const referrer = typeof document !== 'undefined' ? document.referrer : '';
    if (!referrer || referrer.indexOf('twclid=') === -1) return;
    let value: string | undefined;
    try {
      value = getAllQueryParams(new URL(referrer).search).twclid;
    } catch {
      return;
    }
    if (!value || this.seenTwclid() === value) return;
    this.referrerTwclid = value;
  }

  /** Record a twclid as seen, for the attribution window. Never while marketing is declined. */
  private rememberTwclid(value: string): void {
    if (!this.isMarketingAllowed()) return;
    storage.set(AttributionManager.SEEN_TWCLID_KEY, { v: value, expires_at: Date.now() + this.attributionWindow });
  }

  private seenTwclid(): string | null {
    const data = storage.get(AttributionManager.SEEN_TWCLID_KEY);
    if (data == null) return null;
    if (typeof data !== 'object' || typeof data.v !== 'string' || !(Number(data.expires_at) > Date.now())) {
      this.forgetSeenTwclid();
      return null;
    }
    return data.v;
  }

  /** Drop the seen-twclid record (marketing withdrawal, reset, opt-out, analytics withdrawal). */
  forgetSeenTwclid(): void {
    storage.remove(AttributionManager.SEEN_TWCLID_KEY);
  }

  /**
   * X's `_twclid` cookie is `encodeURIComponent(JSON.stringify({ twclid, ... }))`. Return the
   * twclid inside it, or null for anything else (raw JSON parses too). Never throws.
   */
  private parseTwclidCookie(value: string | null): string | null {
    if (!value) return null;
    try {
      let decoded = value;
      try { decoded = decodeURIComponent(value); } catch { /* cookies.get already decoded */ }
      const parsed = JSON.parse(decoded);
      const twclid = parsed && typeof parsed === 'object' ? parsed.twclid : null;
      return typeof twclid === 'string' && twclid ? twclid : null;
    } catch {
      return null;
    }
  }

  /**
   * Capture current attribution from URL
   */
  captureAttribution(): Attribution {
    // Cache query params to avoid multiple parses within same page load (Issue #3)
    // NOTE: Cache is cleared on page navigation to prevent stale data
    const params = this.queryParamsCache || this.pageParams();
    if (!this.queryParamsCache) {
      this.queryParamsCache = params;
      if (!this.landingParams && (!this.navigated || this.moment?.href === this.landingHref)) {
        this.landingParams = params;
        this.landingCapturedAt = Date.now();
      }
      this.recoverReferrerTwclid(params);
    }

    this.captureKlaviyoProfileBinding(params);

    const attribution: Attribution = {
      timestamp: this.moment?.time ?? Date.now()
    };

    // Capture UTM parameters.
    // Emit BOTH the canonical `utm_*` key AND the stripped alias (source/medium/...).
    // ingest (event_data.utm_source ?? utmSource) and EVERY attribution MV /
    // lookup pipe key on the prefixed `utm_source`/`utm_campaign` names with no fallback —
    // stripping the prefix left the UTM leg of the attribution read path dead for all web
    // events. The stripped alias is still emitted because the dashboard analytics MVs and
    // determineSource()/determineMedium() read it (and it's the long-standing shape).
    for (const utm of this.UTM_PARAMS) {
      const value = params[utm];
      if (value) {
        attribution[utm] = value; // canonical: utm_source, utm_campaign, ...
        // The five original UTM dimensions keep their legacy stripped aliases.
        // `utm_id` is intentionally canonical-only: writing it to a generic `id`
        // property would collide with event/customer identifiers downstream.
        if (utm !== 'utm_id') {
          const key = utm.replace('utm_', '') as keyof Attribution;
          attribution[key] = value; // alias: source, campaign, ...
        }
      }
    }

    // Capture click IDs. The first present (by CLICK_IDS priority) is the primary
    // clickId/clickIdType, but ALSO capture every present click ID as its own named
    // field — a single URL can carry both fbclid and gclid (redirect chains, forwarded
    // / re-shared links), and keeping only the first dropped the others' platform
    // attribution entirely.
    for (const clickId of this.CLICK_IDS) {
      const value = params[clickId];
      if (value) {
        if (!attribution.clickId && !this.NON_CLICK_EVIDENCE_IDS.has(clickId)) {
          attribution.clickId = value;
          attribution.clickIdType = clickId;
        }
        attribution[clickId] = value;
      }
    }

    // Aliased click IDs (e.g. Snap's ScCid/sccid → canonical sclid). Param lookup
    // above is case-sensitive and uses canonical names, so check the real params here.
    for (const [param, canonical] of Object.entries(this.CLICK_ID_ALIASES)) {
      const value = params[param];
      if (value && !attribution[canonical]) {
        if (!attribution.clickId) {
          attribution.clickId = value;
          attribution.clickIdType = canonical;
        }
        attribution[canonical] = value;
      }
    }

    // twclid recovered from the referrer (see recoverReferrerTwclid): like a URL twclid,
    // after every URL click id, and only while marketing is allowed.
    if (!attribution.twclid && this.referrerTwclid && this.isMarketingAllowed()) {
      if (!attribution.clickId) {
        attribution.clickId = this.referrerTwclid;
        attribution.clickIdType = 'twclid';
      }
      attribution.twclid = this.referrerTwclid;
      this.rememberTwclid(this.referrerTwclid);
    }

    // extra_link_signals: more click ids, after every existing one, the
    // referrer-recovered twclid included (never outranking any of them).
    if (this.extraLinkSignalsOn()) {
      for (const clickId of this.EXTRA_CLICK_IDS) {
        const value = params[clickId];
        if (value) {
          if (!attribution.clickId) {
            attribution.clickId = value;
            attribution.clickIdType = clickId;
          }
          attribution[clickId] = value;
        }
      }
      for (const [param, canonical] of Object.entries(this.EXTRA_CLICK_ID_ALIASES)) {
        const value = params[param];
        if (value && !attribution[canonical]) {
          if (!attribution.clickId) {
            attribution.clickId = value;
            attribution.clickIdType = canonical;
          }
          attribution[canonical] = value;
        }
      }
      for (const id of this.EXTRA_NON_EVIDENCE_IDS) {
        const value = params[id];
        if (value) attribution[id] = value;
      }
    }

    // Capture custom tracked parameters
    for (const param of this.trackedParams) {
      const value = params[param];
      // `source`, `medium` and `campaign` share their key with the UTMs, which win.
      // (`id` does not: utm_id has no short name.)
      if (value && (param === 'id' || !params[`utm_${param}`])) {
        attribution[param] = value;
      }
    }

    // The namespaced source is Datalyr's routing authority. Keep any
    // merchant-owned utm_source intact while still classifying this visit as
    // Klaviyo everywhere source-level attribution is displayed.
    if (attribution.dl_ksource === 'klaviyo') {
      attribution.source = 'klaviyo';
    }

    // Capture referrer. 9.A.4: redact secret/PII query-param values (reset tokens,
    // OAuth codes, emails) — this attribution object is stamped onto every event AND
    // persisted into dl_first_touch/dl_last_touch, so it must be clean at capture.
    if (document.referrer) {
      attribution.referrer = redactUrl(document.referrer);
      attribution.referrerHost = this.extractHostname(document.referrer);
    }

    // Capture landing page (redacted — see referrer note above)
    attribution.landingPage = redactUrl(this.moment ? this.withoutProfileId(this.pageHref()) : window.location.href);
    attribution.landingPath = redactPath(this.moment ? new URL(this.pageHref()).pathname : window.location.pathname);

    // Determine source if not explicitly set
    if (!attribution.source) {
      attribution.source = this.determineSource(attribution);
    }

    // Determine medium if not explicitly set
    if (!attribution.medium) {
      attribution.medium = this.determineMedium(attribution);
    }

    return attribution;
  }

  /**
   * Store first touch attribution with 90-day expiration
   *
   * FIXED (DATA-01): Removed paid priority logic that was corrupting first-touch attribution.
   * First-touch is now IMMUTABLE except for expiration - this ensures accurate revenue attribution.
   */
  storeFirstTouch(attribution: Attribution): void {
    const existing = storage.get('dl_first_touch');

    let shouldStore = false;

    if (!existing) {
      // No existing attribution - store first touch
      shouldStore = true;
    } else if (existing.expires_at && Date.now() >= existing.expires_at) {
      // Existing attribution expired - replace it
      shouldStore = true;
    }
    // REMOVED PAID PRIORITY LOGIC - First-touch must be immutable for accurate attribution
    // If there's existing valid attribution, keep it (true first-touch strategy)

    if (shouldStore) {
      storage.set('dl_first_touch', {
        ...attribution,
        captured_at: Date.now(),
        expires_at: Date.now() + this.attributionWindow
      });
    }
  }

  /**
   * Get first touch attribution
   * Checks expiry and removes if expired (Issue #4)
   */
  getFirstTouch(): Attribution | null {
    const data = storage.get('dl_first_touch');
    if (data && data.expires_at && Date.now() >= data.expires_at) {
      storage.remove('dl_first_touch');
      return null;
    }
    return data;
  }

  /**
   * Store last touch attribution with 90-day expiration
   */
  storeLastTouch(attribution: Attribution): void {
    storage.set('dl_last_touch', {
      ...attribution,
      captured_at: Date.now(),
      expires_at: Date.now() + this.attributionWindow
    });
  }

  /**
   * Get last touch attribution
   * Checks expiry and removes if expired (Issue #4)
   */
  getLastTouch(): Attribution | null {
    const data = storage.get('dl_last_touch');
    if (data && data.expires_at && Date.now() >= data.expires_at) {
      storage.remove('dl_last_touch');
      return null;
    }
    return data;
  }

  /**
   * Add touchpoint to customer journey
   */
  addTouchpoint(sessionId: string, attribution: Attribution): void {
    const journey = this.getJourney();
    
    const touchpoint: TouchPoint = {
      timestamp: Date.now(),
      sessionId,
      source: attribution.source || undefined,
      medium: attribution.medium || undefined,
      campaign: attribution.campaign || undefined
    };

    journey.push(touchpoint);

    // Keep last 30 touchpoints
    if (journey.length > 30) {
      journey.shift();
    }

    storage.set('dl_journey', journey);
  }

  /**
   * Get customer journey
   */
  getJourney(): TouchPoint[] {
    return storage.get('dl_journey', []);
  }

  /**
   * Capture advertising platform cookies
   */
  private captureAdCookies(): Record<string, string | null> {
    const adCookies: Record<string, string | null> = {};
    // when marketing consent is declined, do NOT synthesize/write the Meta/Google ad
    // cookies below (writing _fbp/_fbc is active marketing use). Existing cookies are still
    // read here but stripped from the event payload in getAttributionData().
    const marketingAllowed = this.isMarketingAllowed();

    // Facebook/Meta cookies
    adCookies._fbp = cookies.get('_fbp');
    adCookies._fbc = cookies.get('_fbc');
    
    // Google Ads cookies
    adCookies._gcl_aw = cookies.get('_gcl_aw');
    adCookies._gcl_dc = cookies.get('_gcl_dc');
    adCookies._gcl_gb = cookies.get('_gcl_gb');
    adCookies._gcl_ha = cookies.get('_gcl_ha');
    adCookies._gac = cookies.get('_gac');
    
    // Google Analytics cookies
    adCookies._ga = cookies.get('_ga');
    adCookies._gid = cookies.get('_gid');
    
    // TikTok cookies
    adCookies._ttp = cookies.get('_ttp');
    adCookies._ttc = cookies.get('_ttc');

    // Snapchat first-party cookie (Snap Pixel sets _scid). Flows to the server as
    // cookies._scid and is sent on the Snap CAPI event as sc_cookie1 (raw).
    adCookies._scid = cookies.get('_scid');

    // X: _twclid holds the click id as URI-encoded JSON; ship the parsed twclid (null when
    // malformed). _twpid is the X Pixel's browser id, raw. Both stay under their cookie
    // names: writing them into `twclid` would make every pageview look like a fresh click.
    adCookies._twclid = this.parseTwclidCookie(cookies.get('_twclid'));
    adCookies._twpid = cookies.get('_twpid');

    // AppLovin pixel: _axeid (its copy of aleid), the browser id (UUID v4) and _axart (its
    // copy of alart), raw. The browser id prefers the server-mirrored `axwrt` cookie over
    // the pixel's `_axwrt`, as the AppLovin pixel does; either ships as `_axwrt`, and only
    // when it is a UUID v4 (the pixel's own check).
    adCookies._axeid = cookies.get('_axeid');
    adCookies._axwrt = [cookies.get('axwrt'), cookies.get('_axwrt')]
      .find((v): v is string => !!v && AttributionManager.AXWRT_RE.test(v)) ?? null;
    adCookies._axart = cookies.get('_axart');

    // LinkedIn Insight Tag's first-party cookie. Its name is the URL param's, so it ships
    // as `_li_fat_id` and never overwrites (or poses as) a URL-captured li_fat_id.
    adCookies._li_fat_id = cookies.get('li_fat_id');

    // extra_link_signals: Google's conversion linker (_gcl_au) and Reddit's pixel id
    // (_rdt_uuid) are ad cookies (marketing); the GA4 session (from _ga_<id>) and
    // Segment's anonymous id are analytics-scoped like _ga. Off = none of these keys.
    if (this.extraLinkSignalsOn()) {
      adCookies._gcl_au = cookies.get('_gcl_au');
      adCookies._rdt_uuid = cookies.get('_rdt_uuid');
      const ga4 = readGa4Session();
      adCookies.ga_session_id = ga4?.sessionId ?? null;
      adCookies.ga_measurement_id = ga4?.measurementId ?? null;
      adCookies.ajs_anonymous_id = readSegmentAnonymousId(cookies.get('ajs_anonymous_id'));
    }
    
    // Generate _fbp if missing (Facebook browser ID). only when marketing is allowed.
    if (marketingAllowed && !adCookies._fbp && (this.hasClickId('fbclid') || adCookies._fbc)) {
      const timestamp = Date.now();
      // Meta's _fbp format is fb.1.<creationTimeMs>.<randomNumber> where the last
      // segment MUST be a decimal integer. The old base36 string was non-conformant —
      // Meta ignores it (and it can shadow a real _fbp), degrading EMQ.
      const randomId = Math.floor(Math.random() * 1e10).toString();
      adCookies._fbp = `fb.1.${timestamp}.${randomId}`;
      // Optionally set the cookie for future use
      cookies.set('_fbp', adCookies._fbp, 90);
    }

    // Meta's fbc format is `fb.{subdomainIndex}.{creationTime}.{fbclid}` where
    // creationTime is UNIX time in MILLISECONDS (matches the _fbp generation above
    // and the real _fbc cookie the Meta Pixel writes). Do NOT use seconds here.
    //
    // a returning visitor who clicks a NEW ad must get a FRESH _fbc. The old
    // once-only guards (`!_dl_fbclid_at`, `!_fbc`) meant a new fbclid never refreshed
    // _fbc while a prior 90-day _fbc still existed — Meta then received the OLD
    // campaign's fbc (and an old creationTime that can push the conversion outside the
    // click window) even though event_data carried the new fbclid. We detect a new
    // click by comparing the URL fbclid against the one embedded in the existing _fbc
    // (its 4th dot-segment). `_dl_fbclid_at` stays a pure ms timestamp — the CC bridge /
    // Shopify cart / server-side rebuild forward it as a time, so its format must not
    // change.
    const fbclid = this.getCurrentFbclid();
    // skip _fbc synthesis/refresh (cookie write) when marketing is declined.
    if (marketingAllowed && fbclid) {
      const existingFbc = adCookies._fbc; // captured above (cookies.get('_fbc'))
      const embeddedFbclid = this.extractFbclidFromFbc(existingFbc);
      if (!existingFbc) {
        // No _fbc to compare against. Rebuild it, preferring the persisted click time
        // (covers the case where _fbc was evicted but the same click is still in play),
        // falling back to now if missing/corrupt (Number('abc') = NaN guard).
        const stored = cookies.get('_dl_fbclid_at');
        const parsed = stored ? Number(stored) : NaN;
        const timestamp = Number.isFinite(parsed) && parsed > 0 ? parsed : Date.now();
        if (!stored) cookies.set('_dl_fbclid_at', String(timestamp), 90);
        adCookies._fbc = `fb.1.${timestamp}.${fbclid}`;
        cookies.set('_fbc', adCookies._fbc, 90);
      } else if (embeddedFbclid && embeddedFbclid !== fbclid) {
        // A NEW ad click landed over a stale _fbc — regenerate with the new fbclid and
        // the CURRENT click time, and overwrite the persisted click time to match.
        const now = Date.now();
        adCookies._fbc = `fb.1.${now}.${fbclid}`;
        cookies.set('_fbc', adCookies._fbc, 90);
        cookies.set('_dl_fbclid_at', String(now), 90);
      }
      // else: same fbclid already embedded in _fbc → leave both cookies untouched.
    }

    // Persist the click time the FIRST time we see gclid in the URL so server-side
    // events can stamp the real click moment even after the _gcl_* cookies evict.
    // (gclid has no synthesized-and-going-stale artifact like _fbc, and Google does not
    // validate a creationTime window the way Meta does, so this stays once-only.)
    const gclid = this.hasClickId('gclid') ? (this.queryParamsCache?.gclid ?? null) : null;
    if (marketingAllowed && gclid && !cookies.get('_dl_gclid_at')) {
      cookies.set('_dl_gclid_at', String(Date.now()), 90);
    }
    
    // Filter out null values for cleaner data
    return Object.fromEntries(
      Object.entries(adCookies).filter(([_, value]) => value !== null)
    );
  }

  /**
   * Check if we have a specific click ID in current params
   * Uses cached params to avoid multiple URL parses (Issue #3)
   */
  private hasClickId(clickIdType: string): boolean {
    const params = this.queryParamsCache || this.pageParams();
    return !!params[clickIdType];
  }

  /**
   * Get current fbclid from URL if present
   * Uses cached params to avoid multiple URL parses (Issue #3)
   */
  private getCurrentFbclid(): string | null {
    const params = this.queryParamsCache || this.pageParams();
    return params.fbclid || null;
  }

  /**
   * Extract the fbclid embedded in an `_fbc` cookie value
   * (`fb.{subdomainIndex}.{creationTime}.{fbclid}` → the 4th dot-segment), or null if
   * the value is missing/malformed. Used to detect whether a NEW fbclid in the URL
   * differs from the one a prior _fbc was built for.
   */
  private extractFbclidFromFbc(fbc: string | null | undefined): string | null {
    if (!fbc) return null;
    const parts = fbc.split('.');
    // fb . subdomainIndex . creationTime . fbclid (the fbclid itself may contain no dots)
    if (parts.length < 4 || parts[0] !== 'fb') return null;
    return parts.slice(3).join('.') || null;
  }

  /**
   * What a touch may keep at rest. Under a marketing decline the touch is stored exactly as
   * before 1.9.9 (existing click ids stay in touches, stripped from payloads), except
   * `alart`, a persistent AppLovin user id, which is not stored at all. (A referrer-recovered
   * twclid never gets here under a decline: captureAttribution does not apply it.)
   */
  private touchForStorage(a: Attribution): Attribution {
    if (this.isMarketingAllowed()) return a;
    // extra_link_signals ids are newer than that rule: none of them is kept at rest
    // under a decline (Instagram's igshid points at a person).
    const notKept = ['alart', ...this.EXTRA_CLICK_IDS, ...this.EXTRA_NON_EVIDENCE_IDS];
    if (!notKept.some((k) => k in a)) return a;
    const rest: Attribution = { ...a };
    for (const k of notKept) delete rest[k];
    if (rest.clickIdType && this.EXTRA_CLICK_IDS.includes(rest.clickIdType)) {
      delete rest.clickId;
      delete rest.clickIdType;
    }
    return rest;
  }

  private nonEvidenceIds(a: Attribution): Record<string, string> {
    const out: Record<string, string> = {};
    for (const k of this.NON_CLICK_EVIDENCE_IDS) if (a[k]) out[k] = a[k];
    if (this.extraLinkSignalsOn()) {
      for (const k of this.EXTRA_NON_EVIDENCE_IDS) if (a[k]) out[k] = a[k];
    }
    return out;
  }

  /**
   * Get attribution data for event
   */
  getAttributionData(): Record<string, any> {
    // A marketing decline (Shopify, setConsent, or one already in force at load) must not
    // leave the seen-twclid record at rest.
    if (!this.isMarketingAllowed() && !this.isMarketingUnanswered()) this.forgetSeenTwclid();
    const firstTouch = this.getFirstTouch();
    const lastTouch = this.getLastTouch();
    const journey = this.getJourney();
    let current = this.captureAttribution();

    // A "real" attribution signal on THIS pageview = a click ID, a UTM/campaign, or a
    // referrer/UTM-derived source. determineSource()/determineMedium() FLOOR to
    // 'direct'/'none', so the mere presence of current.source/medium is NOT a signal.
    // The old `hasCurrentAttribution` (truthy because source is always at least 'direct')
    // made the fallback below dead code AND caused storeLastTouch to overwrite a real
    // paid last-touch with 'direct'/'none' on the next internal navigation.
    // `lyr` counts as a real signal. It is the Datalyr tracking-link tag — the one
    // attribution parameter the product itself tells customers to put on a URL — and
    // omitting it meant a bare `?lyr=X` landing (no UTMs, no click id) scored FALSE:
    // the fallback below then replaced `current` wholesale with the stored touch,
    // discarding the tag that had just been parsed, and neither store* call ran, so it
    // never persisted either. Measured 2026-07-25 on the one workspace whose links are
    // bare: 96 landing URLs carried `lyr=`, 93 events kept it — 3 lost (3.1%), all of
    // them returning visitors (a first-time visitor has no stored touch to be replaced
    // by, which is the only reason the number is 3 and not 96). The edge worker's own
    // `buildDestination` emits exactly this URL shape when a link defines no UTMs.
    // iOS (AttributionManager.swift) and React Native persist `lyr` unconditionally;
    // this brings web into line.
    const hasRealAttribution = !!(
      current.clickId ||
      current.campaign ||
      current.lyr ||
      (current.source && current.source !== 'direct')
    );

    // Direct / internal navigation: fall back to persisted attribution so the event
    // isn't mis-attributed to 'direct'. prefer the LAST touch (the most recent
    // real signal, e.g. a May Meta click) over the FIRST touch (e.g. a January gclid) —
    // spreading firstTouch carried its stale clickId top-level and credited the older
    // campaign for last-click. Also fall back to whichever of last/first touch is still
    // valid, so an expired first-touch with a live last-touch no longer drops to 'direct'.
    if (!hasRealAttribution) {
      // getLastTouch()/getFirstTouch() already drop expired records, so either is live or
      // null. Prefer last-touch; fall back to first-touch if there's no live last-touch.
      const fallback = lastTouch || firstTouch;
      if (fallback) {
        current = {
          ...fallback,
          // A non-evidence id on this URL (alart alone) still rides on the event; it
          // just never replaces or re-stamps the stored touch.
          ...this.nonEvidenceIds(current),
          referrer: current.referrer,
          referrerHost: current.referrerHost,
          landingPage: current.landingPage,
          landingPath: current.landingPath
        };
      }
    }

    // A real signal WITHOUT its own link tag must not erase the stored one. The
    // creator/bio-link journey is click-link-today, return-from-instagram-next-week:
    // that organic revisit scores hasRealAttribution (external referrer) with no
    // `lyr`, and before this carry-forward storeLastTouch below replaced the tagged
    // touch wholesale — every later event (and the Track page's conversion count,
    // which keys on the event's own lyr) silently lost the link. Semantics = "last
    // non-empty lyr within the window", the same answer the server's resolveLyr
    // argMax gives webhook conversions; a NEW ?lyr= still wins because current.lyr
    // is already set. source/medium/campaign still update — lyr is an independent
    // dimension (which link), not a channel claim.
    if (hasRealAttribution && !current.lyr) {
      const storedLyr = lastTouch?.lyr || firstTouch?.lyr;
      if (storedLyr) current.lyr = storedLyr;
    }

    // Capture advertising cookies automatically
    const adCookies = this.captureAdCookies();

    // Only (re)write first/last touch when this pageview carried a REAL signal — never
    // overwrite stored attribution with the 'direct'/'none' floor of an internal nav.
    // A plain ?source= / ?campaign= on the site's own link (/signup?source=navbar) names a
    // button, not where the visitor came from: it stays on this event only.
    const ownLinkLabel = hasRealAttribution && !!lastTouch && !current.clickId && !current.utm_source &&
      !current.utm_campaign && !current.dl_ksource && !this.queryParamsCache?.lyr && this.cameFromThisSite(current);
    const store = this.moment?.store !== false && !ownLinkLabel;
    if (store && !firstTouch && hasRealAttribution) {
      this.storeFirstTouch(this.touchForStorage(current));
      if (this.queryParamsCache === this.landingParams) this.landingTouchStored.first = true;
    }
    if (store && hasRealAttribution) {
      this.storeLastTouch(this.touchForStorage(current));
      if (this.queryParamsCache === this.landingParams) {
        this.landingTouchStored.last = true;
        if (typeof current.timestamp === 'number') this.landingLastTouchAt = current.timestamp;
      }
    }

    const result: Record<string, any> = {
      // Current attribution
      ...current,

      // Advertising platform cookies
      ...adCookies,
      
      // First touch (with snake_case aliases)
      first_touch_source: firstTouch?.source,
      first_touch_medium: firstTouch?.medium,
      first_touch_campaign: firstTouch?.campaign,
      first_touch_timestamp: firstTouch?.timestamp,
      firstTouchSource: firstTouch?.source,
      firstTouchMedium: firstTouch?.medium,
      firstTouchCampaign: firstTouch?.campaign,
      
      // Last touch (with snake_case aliases)
      last_touch_source: lastTouch?.source,
      last_touch_medium: lastTouch?.medium,
      last_touch_campaign: lastTouch?.campaign,
      last_touch_timestamp: lastTouch?.timestamp,
      lastTouchSource: lastTouch?.source,
      lastTouchMedium: lastTouch?.medium,
      lastTouchCampaign: lastTouch?.campaign,
      
      // Journey metrics
      touchpoint_count: journey.length,
      touchpointCount: journey.length,
      days_since_first_touch: firstTouch?.timestamp 
        ? Math.floor((Date.now() - firstTouch.timestamp) / 86400000)
        : 0,
      daysSinceFirstTouch: firstTouch?.timestamp
        ? Math.floor((Date.now() - firstTouch.timestamp) / 86400000)
        : 0
    };

    // The touch record's own bookkeeping is not an event property. `timestamp` is when the
    // touch was captured (on the no-signal path above, a stored touch up to the attribution
    // window old; on a fresh signal, ~now), and `captured_at` / `expires_at` exist only on
    // stored records. Spread into every event they were read downstream as the event's time.
    // The touch times stay available as first_touch_timestamp / last_touch_timestamp. Only
    // the returned object is cleaned: dl_first_touch / dl_last_touch keep all three, which
    // expiry depends on.
    delete result.timestamp;
    delete result.captured_at;
    delete result.expires_at;

    // strip MARKETING-scoped signals (click IDs + ad cookies) from the event payload
    // when marketing consent is declined — analytics-scoped fields (utm_*, source/medium/
    // campaign, first/last touch, _ga/_gid) stay. Ad ENTITY ids (campaign_id/adset_id/
    // ad_id/placement/site_source_name) stay too, deliberately: they identify the AD, not
    // the person — exactly the same class as utm_campaign, which has always stayed. Live predicate → a later grant restores
    // them on the next event. Synthesis of _fbp/_fbc was already skipped in captureAdCookies.
    if (!this.isMarketingAllowed()) this.stripMarketingSignals(result);

    return result;
  }

  /** A page URL without the one-time Klaviyo profile parameter (see captureKlaviyoProfileBinding). */
  withoutProfileId(url: string): string {
    return dropQueryParams(url, (name) => name === 'dl_kprofile_id');
  }

  /** Remove click id parameters from the page URLs an event carries (consent_tools, ads refused). */
  stripClickIdsFromUrls(data: Record<string, any>): void {
    const names = new Set([
      ...this.CLICK_IDS, ...Object.keys(this.CLICK_ID_ALIASES), ...Object.values(this.CLICK_ID_ALIASES),
      ...this.EXTRA_CLICK_IDS, ...Object.keys(this.EXTRA_CLICK_ID_ALIASES), ...this.EXTRA_NON_EVIDENCE_IDS,
      '_dl_fbc', '_dl_fbp', '_dl_fbclid', '_dl_gclid', // the Checkout Champ URL bridge
    ].map((name) => name.toLowerCase()));
    for (const key of ['url', 'search', 'referrer', 'referrer_search', 'landingPage', 'landing_page']) {
      if (typeof data[key] === 'string') data[key] = dropQueryParams(data[key], (name) => names.has(name.toLowerCase()));
    }
  }

  private marketingKeys(): string[] {
    return [
      ...this.CLICK_IDS,
      ...Object.values(this.CLICK_ID_ALIASES),
      ...this.EXTRA_CLICK_IDS,
      ...this.EXTRA_NON_EVIDENCE_IDS,
      'clickId', 'clickIdType',
      ...this.MARKETING_COOKIES,
    ];
  }

  /** Remove click ids and ad cookies from an event's data. */
  stripMarketingSignals(data: Record<string, any>): void {
    for (const k of this.marketingKeys()) delete data[k];
  }

  /** Put back what stripMarketingSignals() took, where the event has none of its own. */
  restoreMarketingSignals(data: Record<string, any>): void {
    const now = this.getAttributionData();
    for (const k of this.marketingKeys()) if (now[k] !== undefined && !(k in data)) data[k] = now[k];
  }

  /**
   * Whether document.referrer says where this page's visitor came from. It keeps its value
   * for the life of the document and through a reload or a restored tab, so after an
   * in-page navigation or a reload it would replace the ad click the visitor landed with.
   */
  private referrerIsNew(): boolean {
    // Nothing stored: tracking was not allowed on the landing page. It still counts, once.
    return !this.getLastTouch() || !this.movedOn();
  }

  /** Whether the visit was going on before this page: another route, or a reload. */
  private movedOn(): boolean {
    if (this.landingParams && this.queryParamsCache !== this.landingParams) return true;
    return (!this.landingParams || this.isReloaded()) && !!this.getLastTouch();
  }

  private isReloaded(): boolean {
    try {
      const entry = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined;
      return entry?.type === 'reload' || entry?.type === 'back_forward';
    } catch {
      return false; // not known: as a normal page load
    }
  }

  /** A payment or sign-in page: the visit was going on before. */
  private isReturn(host: string): boolean {
    const own = this.paymentLinkDomainsFn?.();
    return isReturnHost(host) || (Array.isArray(own) && own.some((d) => String(d).trim().toLowerCase() === host));
  }

  /** Whether the visitor was on this site already. */
  private cameFromThisSite(attribution: Attribution): boolean {
    if (this.movedOn()) return true;
    const host = attribution.referrerHost?.toLowerCase();
    return !!host && (this.isReturn(host) || this.isSameRootDomain(host, window.location.hostname.toLowerCase()));
  }

  /**
   * What getAttribution() returns and setAttribution() builds on: this page's own signal,
   * or, where the visitor only moved on, reloaded or came back from paying, the visit's.
   * `given` is what setAttribution() is about to put on top: values of the visit that
   * contradict it are left out.
   */
  currentAttribution(given: Partial<Attribution> = {}): Attribution {
    const current = this.captureAttribution();
    const host = current.referrerHost?.toLowerCase();
    if (current.clickId || current.campaign || current.lyr || current.source !== 'direct') return current;
    if (this.referrerIsNew() && !(host && this.isReturn(host))) return current;
    const touch = this.getLastTouch();
    if (!touch) return current;
    const givenSource = given.source || given.utm_source;
    if (givenSource && givenSource !== touch.source) return current;
    const visit: Attribution = {
      ...touch,
      timestamp: current.timestamp,
      referrer: current.referrer,
      referrerHost: current.referrerHost,
      landingPage: current.landingPage,
      landingPath: current.landingPath
    };
    delete visit.captured_at;
    delete visit.expires_at;
    for (const name of ['medium', 'campaign', 'term', 'content']) {
      const value = given[name] || given[`utm_${name}`];
      if (!value || value === touch[name]) continue;
      delete visit[name];
      delete visit[`utm_${name}`];
    }
    if (!this.isMarketingAllowed()) this.stripMarketingSignals(visit);
    return visit;
  }

  /**
   * Determine source from attribution data
   */
  private determineSource(attribution: Attribution): string {
    // If we have a click ID, determine source from that
    if (attribution.clickIdType) {
      const clickIdSources: Record<string, string> = {
        fbclid: 'facebook',
        gclid: 'google',
        gbraid: 'google',   // 9.A.6: Google Ads (iOS) — was falling through to 'paid'
        wbraid: 'google',   // 9.A.6: Google Ads (web)
        ttclid: 'tiktok',
        msclkid: 'bing',
        twclid: 'twitter',
        li_fat_id: 'linkedin',
        sclid: 'snapchat',
        dclid: 'doubleclick',
        epik: 'pinterest',
        rdt_cid: 'reddit',      // 9.A.6
        obclid: 'outbrain',     // 9.A.6
        irclid: 'impact',       // 9.A.6: Impact Radius
        ko_click_id: 'klaviyo', // 9.A.6
        aleid: 'applovin',
        oppref: 'openai',
        // extra_link_signals (only ever the clickIdType while the switch is on)
        tblcid: 'taboola',
        mgidcid: 'mgid',
        awc: 'awin'
      };
      
      return clickIdSources[attribution.clickIdType] || 'paid';
    }

    // Check referrer
    if (attribution.referrerHost && this.referrerIsNew()) {
      const host = attribution.referrerHost.toLowerCase();

      // Same-site referrer = internal navigation, NOT a new acquisition source.
      // Without this, a full-page internal nav (referrer = our own domain, common on
      // classic multi-page stores) classifies as 'referral', which makes
      // hasRealAttribution true and overwrites the real paid last-touch. Treat it as
      // direct so the last-touch guard preserves the genuine source.
      const currentHost = (typeof window !== 'undefined' ? window.location.hostname : '').toLowerCase();
      if (currentHost && (host === currentHost || this.isSameRootDomain(host, currentHost))) {
        return 'direct';
      }

      // Back from paying or signing in: the visit was going on already.
      if (this.isReturn(host)) return 'direct';

      const known = detectReferrerSource(host);
      if (known !== 'other') return known;

      return 'referral';
    }

    return 'direct';
  }

  /**
   * Determine medium from attribution data
   */
  private determineMedium(attribution: Attribution): string {
    // If we have a click ID, it's paid
    if (attribution.clickId) {
      return 'cpc'; // Cost per click
    }

    // Check source
    const source = attribution.source;
    if (!source || source === 'direct') {
      return 'none';
    }

    // Social sources typically organic unless paid
    const socialSources = ['facebook', 'twitter', 'linkedin', 'instagram', 'youtube', 'tiktok', 'reddit', 'pinterest'];
    if (socialSources.includes(source)) {
      return 'social';
    }

    // Search engines
    const searchSources = ['google', 'bing', 'yahoo', 'duckduckgo', 'baidu'];
    if (searchSources.includes(source)) {
      return 'organic';
    }

    return 'referral';
  }

  /**
   * Whether two hosts share the same root domain (eTLD+1 approximation), so that
   * cross-subdomain internal navigation (e.g. shop.example.com → checkout.example.com)
   * is also treated as same-site. Not a full public-suffix parse — good enough to keep
   * internal navs from being mis-classified as referral.
   */
  private isSameRootDomain(a: string, b: string): boolean {
    // use the real eTLD+1 (public-suffix-aware) so a ccTLD merchant
    // (shop.example.co.uk) doesn't collapse every external referrer that merely shares
    // the suffix (google.co.uk → root 'co.uk') into 'direct'.
    return getRegistrableDomain(a) === getRegistrableDomain(b);
  }

  /**
   * Extract hostname from URL
   */
  private extractHostname(url: string): string {
    try {
      return new URL(url).hostname;
    } catch {
      return '';
    }
  }

  /**
   * Check if attribution has expired
   */
  isAttributionExpired(attribution: Attribution): boolean {
    if (!attribution.timestamp) return true;
    return Date.now() - attribution.timestamp > this.attributionWindow;
  }

  /**
   * Clear expired attribution
   */
  clearExpiredAttribution(): void {
    const firstTouch = this.getFirstTouch();
    const lastTouch = this.getLastTouch();

    if (firstTouch && this.isAttributionExpired(firstTouch)) {
      storage.remove('dl_first_touch');
    }

    if (lastTouch && this.isAttributionExpired(lastTouch)) {
      storage.remove('dl_last_touch');
    }
  }
}

/**
 * GA4 session from the `_ga_<container>` cookie (extra_link_signals). Two formats:
 *   GS1.1.<sessionId>.<sessionNumber>.<engaged>.<timestamp>...
 *   GS2.1.s<sessionId>$o<sessionNumber>$g<engaged>$t<timestamp>...
 * The first cookie that parses wins. Returns the session id and the measurement id
 * (`G-` + the cookie-name suffix), or null.
 */
export function readGa4Session(cookieString?: string): { sessionId: string; measurementId: string } | null {
  try {
    const raw = cookieString ?? (typeof document !== 'undefined' ? document.cookie : '');
    if (!raw) return null;
    for (const part of raw.split(';')) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const name = part.slice(0, eq).trim();
      const match = /^_ga_([A-Za-z0-9]{4,20})$/.exec(name);
      if (!match) continue;
      let value = part.slice(eq + 1).trim();
      try { value = decodeURIComponent(value); } catch { /* keep raw */ }
      const sessionId = parseGa4SessionId(value);
      if (sessionId) return { sessionId, measurementId: `G-${match[1].toUpperCase()}` };
    }
  } catch {
    // unreadable cookies: no GA4 session
  }
  return null;
}

/** The session id inside a `_ga_<container>` value (GS1 or GS2), or null. */
export function parseGa4SessionId(value: string): string | null {
  if (typeof value !== 'string') return null;
  let sessionId: string | undefined;
  if (value.startsWith('GS1.')) {
    sessionId = value.split('.')[2];
  } else if (value.startsWith('GS2.')) {
    const fields = value.split('.').slice(2).join('.').split('$');
    const s = fields.find((f) => f.startsWith('s'));
    sessionId = s ? s.slice(1) : undefined;
  }
  return sessionId && /^\d{1,20}$/.test(sessionId) ? sessionId : null;
}

/** Segment's ajs_anonymous_id holds a JSON string ("..."); ship the bare id. */
export function readSegmentAnonymousId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  let id = value.trim();
  if (id.includes('%22')) {
    try { id = decodeURIComponent(id); } catch { /* keep */ }
  }
  id = id.replace(/^"+|"+$/g, '').trim();
  if (!id || id.length > 200) return null;
  return id;
}
