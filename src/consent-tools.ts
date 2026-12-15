/**
 * Consent tools (remote config key `consent_tools`, plus optional `consent_rules`).
 *
 * Reads the visitor's choice from a consent banner already on the page and maps
 * it to the SDK's two consent purposes, `analytics` and `marketing`:
 *
 * | Tool                 | analytics                          | marketing                                   |
 * |----------------------|------------------------------------|---------------------------------------------|
 * | OneTrust             | group C0002 active                 | group C0004 active                          |
 * | Cookiebot            | consent.statistics                 | consent.marketing                           |
 * | Usercentrics (UC_UI) | every statistics/analytics/performance service consented | every marketing service consented |
 * | CookieYes            | categories.analytics               | categories.advertisement                    |
 * | Didomi               | purpose analytics / measure_content | select_personalized_ads / create_ads_profile / select_basic_ads (purpose cookies=false denies both) |
 * | Google consent mode  | analytics_storage                  | ad_storage, and ad_user_data not denied     |
 *
 * Each purpose is true, false or undefined (no answer). Several banners: any
 * false wins, then any true. Google consent mode answers a purpose only when no
 * banner above did (banners usually feed it; a stale `default: denied` with no
 * update must not override the banner itself).
 *
 * Precedence in the SDK (index.ts), per purpose: an explicit `setConsent()` call
 * from the site > Shopify Customer Privacy > a detected tool > default (allowed).
 * A detected answer is held in memory only; it is never written to `dl_consent`.
 *
 * Nothing here throws, and nothing is read or listened to unless the switch is on.
 */
import type { ConsentConfig } from './types';

export type ConsentPurposes = { analytics?: boolean; marketing?: boolean };

export interface ConsentDetector {
  name: string;
  /** Current answer, or null when the tool is not on the page (yet). */
  read(): ConsentPurposes | null;
  /** Subscribe to the tool's change signal; returns an unsubscribe (best effort). */
  listen?(onChange: () => void): () => void;
}

type AnyWindow = Window & Record<string, any>;
const w = (): AnyWindow => window as unknown as AnyWindow;

const bool = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);

function onWindowEvents(names: string[], target: EventTarget, onChange: () => void): () => void {
  const handler = () => onChange();
  for (const name of names) target.addEventListener(name, handler);
  return () => { for (const name of names) target.removeEventListener(name, handler); };
}

export const oneTrust: ConsentDetector = {
  name: 'onetrust',
  read() {
    const groups = w().OptanonActiveGroups;
    if (typeof groups !== 'string' || groups.replace(/,/g, '').trim() === '') return null;
    const active = new Set(groups.split(',').map((g) => g.trim()).filter(Boolean));
    return { analytics: active.has('C0002'), marketing: active.has('C0004') };
  },
  listen(onChange) {
    const off = onWindowEvents(['OneTrustGroupsUpdated'], window, onChange);
    let live = true;
    try {
      const ot = w().OneTrust;
      if (ot && typeof ot.OnConsentChanged === 'function') ot.OnConsentChanged(() => { if (live) onChange(); });
    } catch { /* the event above still works */ }
    return () => { live = false; off(); };
  },
};

export const cookiebot: ConsentDetector = {
  name: 'cookiebot',
  read() {
    const consent = w().Cookiebot?.consent;
    if (!consent || typeof consent !== 'object') return null;
    const out = { analytics: bool(consent.statistics), marketing: bool(consent.marketing) };
    return out.analytics === undefined && out.marketing === undefined ? null : out;
  },
  listen(onChange) {
    return onWindowEvents(['CookiebotOnAccept', 'CookiebotOnDecline', 'CookiebotOnConsentReady', 'CookiebotOnLoad'], window, onChange);
  },
};

const UC_ANALYTICS = new Set(['statistics', 'analytics', 'performance']);
export const usercentrics: ConsentDetector = {
  name: 'usercentrics',
  read() {
    const uc = w().UC_UI;
    if (!uc || typeof uc.getServicesBaseInfo !== 'function') return null;
    if (typeof uc.isInitialized === 'function' && uc.isInitialized() !== true) return null;
    const services = uc.getServicesBaseInfo();
    if (!Array.isArray(services)) return null;
    const purpose = (match: (slug: string) => boolean): boolean | undefined => {
      const group = services.filter((s: any) => s && typeof s.categorySlug === 'string' && match(s.categorySlug));
      if (group.length === 0) return undefined;
      return group.every((s: any) => s.consent?.status === true);
    };
    const out = { analytics: purpose((slug) => UC_ANALYTICS.has(slug)), marketing: purpose((slug) => slug === 'marketing') };
    return out.analytics === undefined && out.marketing === undefined ? null : out;
  },
  listen(onChange) {
    return onWindowEvents(['ucEvent', 'UC_UI_CMP_EVENT', 'UC_UI_INITIALIZED'], window, onChange);
  },
};

export const cookieYes: ConsentDetector = {
  name: 'cookieyes',
  read() {
    const get = w().getCkyConsent;
    if (typeof get !== 'function') return null;
    const categories = get()?.categories;
    if (!categories || typeof categories !== 'object') return null;
    const out = { analytics: bool(categories.analytics), marketing: bool(categories.advertisement) };
    return out.analytics === undefined && out.marketing === undefined ? null : out;
  },
  listen(onChange) {
    return onWindowEvents(['cookieyes_consent_update', 'cookieyes_banner_load'], document, onChange);
  },
};

export const didomi: ConsentDetector = {
  name: 'didomi',
  read() {
    const d = w().Didomi;
    if (!d || typeof d.getUserConsentStatusForPurpose !== 'function') return null;
    if (typeof d.isReady === 'function' && d.isReady() === false) return null;
    const status = (id: string) => bool(d.getUserConsentStatusForPurpose(id));
    const first = (ids: string[]) => { for (const id of ids) { const s = status(id); if (s !== undefined) return s; } return undefined; };
    if (status('cookies') === false) return { analytics: false, marketing: false };
    const out = {
      analytics: first(['analytics', 'measure_content']),
      marketing: first(['select_personalized_ads', 'create_ads_profile', 'select_basic_ads']),
    };
    return out.analytics === undefined && out.marketing === undefined ? null : out;
  },
  listen(onChange) {
    const win = w();
    // Only on pages that use Didomi: never create these globals elsewhere.
    if (!win.Didomi && !win.didomiOnReady && !win.didomiConfig) return () => {};
    let live = true;
    const cb = () => { if (live) onChange(); };
    try {
      win.didomiOnReady = win.didomiOnReady || [];
      win.didomiOnReady.push(cb);
      win.didomiEventListeners = win.didomiEventListeners || [];
      win.didomiEventListeners.push({ event: 'consent.changed', listener: cb });
    } catch { /* polling still reads it */ }
    return () => { live = false; };
  },
};

/** Google consent mode: the gtag('consent', 'default' | 'update', {...}) calls in window.dataLayer, in order. */
export const googleConsentMode: ConsentDetector = {
  name: 'google_consent_mode',
  read() {
    const dl = w().dataLayer;
    if (!Array.isArray(dl)) return null;
    const state: Record<string, string> = {};
    let seen = false;
    for (const entry of dl) {
      if (!entry || typeof entry !== 'object' || typeof (entry as any).length !== 'number') continue;
      const e = entry as any;
      if (e[0] !== 'consent' || (e[1] !== 'default' && e[1] !== 'update') || !e[2] || typeof e[2] !== 'object') continue;
      for (const key of ['ad_storage', 'analytics_storage', 'ad_user_data', 'ad_personalization']) {
        const value = e[2][key];
        if (value === 'granted' || value === 'denied') { state[key] = value; seen = true; }
      }
    }
    if (!seen) return null;
    const out: ConsentPurposes = {};
    if (state.analytics_storage) out.analytics = state.analytics_storage === 'granted';
    if (state.ad_storage === 'denied' || state.ad_user_data === 'denied') out.marketing = false;
    else if (state.ad_storage === 'granted') out.marketing = true;
    return out.analytics === undefined && out.marketing === undefined ? null : out;
  },
};

export const CONSENT_BANNERS: ConsentDetector[] = [oneTrust, cookiebot, usercentrics, cookieYes, didomi];

function readSafe(detector: ConsentDetector): ConsentPurposes | null {
  try { return detector.read(); } catch { return null; }
}

function combine(answers: ConsentPurposes[], key: keyof ConsentPurposes): boolean | undefined {
  let any: boolean | undefined;
  for (const a of answers) {
    if (a[key] === false) return false;
    if (a[key] === true) any = true;
  }
  return any;
}

/** The detected answer from every tool on the page right now. */
export function detectConsent(
  banners: ConsentDetector[] = CONSENT_BANNERS,
  google: ConsentDetector = googleConsentMode,
): ConsentPurposes {
  const answers = banners.map(readSafe).filter((a): a is ConsentPurposes => !!a);
  const gcm = readSafe(google);
  const out: ConsentPurposes = {};
  for (const key of ['analytics', 'marketing'] as const) {
    const fromBanners = combine(answers, key);
    const value = fromBanners !== undefined ? fromBanners : gcm?.[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Poll timing: fast while tools load, then slow; stops after the cap. */
export const CONSENT_POLL_FAST_MS = 1000;
export const CONSENT_POLL_FAST_FOR_MS = 30 * 1000;
export const CONSENT_POLL_SLOW_MS = 5000;
export const CONSENT_POLL_CAP_MS = 30 * 60 * 1000;

/**
 * Watch the page's consent tools. Calls onChange with the new detected answer
 * whenever it differs from the last one (also once at start when a tool
 * answers). Tools that load later are picked up by a capped poll; their own
 * change signals are subscribed once they appear. Returns stop().
 */
export function watchConsentTools(
  onChange: (consent: ConsentPurposes) => void,
  options: { banners?: ConsentDetector[]; google?: ConsentDetector; now?: () => number } = {},
): { current: () => ConsentPurposes; stop: () => void } {
  const banners = options.banners ?? CONSENT_BANNERS;
  const google = options.google ?? googleConsentMode;
  const now = options.now ?? (() => Date.now());
  const started = now();
  const unsubscribe: Array<() => void> = [];
  const subscribed = new Set<string>();
  let last = '{}';
  let current: ConsentPurposes = {};
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const check = () => {
    if (stopped) return;
    for (const d of [...banners, google]) {
      if (!d.listen || subscribed.has(d.name) || readSafe(d) === null) continue;
      subscribed.add(d.name);
      try { unsubscribe.push(d.listen(check)); } catch { /* polling still reads it */ }
    }
    const next = detectConsent(banners, google);
    const key = JSON.stringify(next);
    if (key === last) return;
    last = key;
    current = next;
    try { onChange(next); } catch { /* the SDK's handler never breaks the page */ }
  };

  const schedule = () => {
    if (stopped) return;
    const elapsed = now() - started;
    if (elapsed >= CONSENT_POLL_CAP_MS) return;
    timer = setTimeout(() => { check(); schedule(); }, elapsed < CONSENT_POLL_FAST_FOR_MS ? CONSENT_POLL_FAST_MS : CONSENT_POLL_SLOW_MS);
  };

  check();
  schedule();
  return {
    current: () => current,
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      for (const off of unsubscribe) { try { off(); } catch { /* ignore */ } }
    },
  };
}

// ---------------------------------------------------------------------------
// Per-destination rules (`consent_rules`)

export type ConsentRule = 'off' | 'analytics' | 'marketing' | 'strict';
export const DEFAULT_CONSENT_RULE: ConsentRule = 'marketing';
const RULES = new Set<ConsentRule>(['off', 'analytics', 'marketing', 'strict']);

/** Valid rules from the config object; anything else is left out (the default applies). */
export function parseConsentRules(raw: unknown): Record<string, ConsentRule> {
  const out: Record<string, ConsentRule> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (/^[a-z0-9_]{1,32}$/.test(key) && typeof value === 'string' && RULES.has(value as ConsentRule)) {
      out[key] = value as ConsentRule;
    }
  }
  return out;
}

/**
 * Whether a destination's rule is met by the effective consent (tri-state per purpose).
 * - off: always (the SDK's other gates still apply)
 * - analytics: analytics not denied
 * - marketing (default): analytics and marketing not denied
 * - strict: analytics and marketing both granted by some source (no answer = not met)
 */
export function consentRuleMet(rule: ConsentRule | undefined, consent: ConsentPurposes): boolean {
  switch (rule ?? DEFAULT_CONSENT_RULE) {
    case 'off': return true;
    case 'analytics': return consent.analytics !== false;
    case 'strict': return consent.analytics === true && consent.marketing === true;
    case 'marketing':
    default: return consent.analytics !== false && consent.marketing !== false;
  }
}

/**
 * One purpose by precedence: explicit setConsent() answer > Shopify Customer
 * Privacy > detected tool > undefined (no answer).
 */
export function effectivePurpose(
  explicit: ConsentConfig | null,
  shopify: boolean | null,
  detected: ConsentPurposes,
  key: keyof ConsentPurposes,
): boolean | undefined {
  if (explicit) {
    if (key === 'marketing' && (explicit.marketing === false || explicit.sale === false)) return false;
    if (typeof explicit[key] === 'boolean') return explicit[key];
  }
  if (typeof shopify === 'boolean') return shopify;
  return detected[key];
}
