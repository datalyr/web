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
 * OneTrust with only legacy numeric/custom group ids (no C000x id in the active
 * groups) is read as no answer, so the next source decides; map such groups with
 * an explicit setConsent() call instead.
 *
 * Google consent mode entries that carry `region` are skipped: the SDK does not
 * know the visitor's country, so a regional default/update never applies globally.
 * Updates are seen at once through a wrapped dataLayer.push (polling stays as
 * the fallback).
 *
 * A Google `update` is the visitor's answer; a `default` is only what applies
 * until then. The last call decides, except that a later default never lifts a
 * denied update.
 *
 * Banners report "no" before the visitor has chosen, too. Each tool's documented
 * signal says whether the visitor has answered (now or on an earlier visit):
 *
 * | Tool         | answered when                                                              |
 * |--------------|----------------------------------------------------------------------------|
 * | OneTrust     | IsAlertBoxClosed() is true (API not there: the OptanonAlertBoxClosed cookie) |
 * | Cookiebot    | hasResponse is true                                                        |
 * | Usercentrics | a service has an explicit "no" in its history                              |
 * | CookieYes    | isUserActionCompleted is true (or its cookie says action:yes)              |
 * | Didomi       | it reports no status at all before a choice                                |
 *
 * A purpose denied without an answer (a banner not answered, or a Google default
 * with no denied update) is listed in `unanswered`: it is held exactly like a
 * denial (`false`), but the SDK erases nothing until a refusal. Whatever the
 * signal says, a banner's refusal event, or a "no" after its own "yes" on this
 * page, is a refusal.
 *
 * A denied Google `update` already in the dataLayer when the watch starts is also
 * only held: some banners send one on every load before any choice, and nothing tells
 * the two apart. It is a refusal when a granted `update` came before it, or when it
 * arrives later on the page.
 *
 * A supported banner that is on the page and, by its own signal, still needs an
 * answer here is reported by `pending()` (a tool without that signal yet: by
 * `waiting()`, on the page with no answer); the SDK then holds marketing destinations until it answers.
 * At the poll cap the held events are dropped (`onCapWhileWaiting`) but the
 * destinations stay unloaded until the banner answers (its own change signal is
 * still subscribed). Residual window: a pixel that loaded before a banner's
 * script or global appeared on the page stays loaded; only later loads and
 * events wait.
 *
 * Precedence in the SDK (index.ts), per purpose: an explicit `setConsent()` call
 * from the site > Shopify Customer Privacy > a detected tool > default (allowed).
 * A detected answer is held in memory only; it is never written to `dl_consent`.
 *
 * Nothing here throws, and nothing is read or listened to unless the switch is on.
 */
import type { ConsentConfig } from './types';

export type ConsentPurposes = { analytics?: boolean; marketing?: boolean };
type Purpose = keyof ConsentPurposes;
const PURPOSES: Purpose[] = ['analytics', 'marketing'];
/** A detected answer plus which tools gave it (comma separated). */
export type DetectedConsent = ConsentPurposes & {
  source?: string;
  /** Purposes that are false without any choice by the visitor yet (held, nothing erased). */
  unanswered?: Array<keyof ConsentPurposes>;
};

export interface ConsentDetector {
  name: string;
  /** Current answer, or null when the tool is not on the page (yet). */
  read(): ConsentPurposes | null;
  /** The tool is on the page (script or global) but has not answered yet. */
  waiting?(): boolean;
  /** The watch starts: whatever the tool has said so far was said before it. */
  start?(): void;
  /** Purposes read() reports as false without any choice by the visitor. */
  unanswered?(): Array<keyof ConsentPurposes>;
  /**
   * Waiting, and the tool's own signal says consent is required here and not
   * given yet (event marker and browser holding). False when the tool
   * says no banner applies in this region or the visitor already responded.
   * Without such a signal (tool not loaded yet), waiting() decides.
   */
  pending?(): boolean;
  /**
   * Subscribe to the tool's change signal; returns an unsubscribe (best effort).
   * `refused`: purposes the visitor refused, when the event itself says so.
   */
  listen?(onChange: (refused?: Purpose[]) => void): () => void;
}

type AnyWindow = Window & Record<string, any>;
const w = (): AnyWindow => window as unknown as AnyWindow;

const bool = (value: unknown): boolean | undefined => (typeof value === 'boolean' ? value : undefined);

/** A script whose src matches is on the page (the tool is loading). */
function scriptOnPage(pattern: RegExp): boolean {
  try {
    const scripts = document.getElementsByTagName('script');
    for (let i = 0; i < scripts.length; i++) {
      const src = scripts[i].getAttribute('src') || '';
      if (src && pattern.test(src)) return true;
    }
  } catch { /* no document */ }
  return false;
}

/** On the page (one of the globals, or a matching script) and read() has no answer yet. */
function waitingFor(globals: string[], src: RegExp, read: () => ConsentPurposes | null): boolean {
  const win = w();
  const present = globals.some((name) => win[name] !== undefined && win[name] !== null) || scriptOnPage(src);
  if (!present) return false;
  try { return read() === null; } catch { return true; }
}

/** The purposes an answer denies. */
const denied = (answer: ConsentPurposes | null): Purpose[] => PURPOSES.filter((key) => answer?.[key] === false);

function onWindowEvents(
  names: string[], target: EventTarget, onChange: (refused?: Purpose[]) => void, refusedBy?: (event: any) => Purpose[],
): () => void {
  const handler = (event: Event) => {
    let refused: Purpose[] = [];
    try { refused = refusedBy?.(event) ?? []; } catch { /* only a change signal */ }
    onChange(refused);
  };
  for (const name of names) target.addEventListener(name, handler);
  return () => { for (const name of names) target.removeEventListener(name, handler); };
}

export const oneTrust: ConsentDetector = {
  name: 'onetrust',
  read() {
    const groups = w().OptanonActiveGroups;
    if (typeof groups !== 'string' || groups.replace(/,/g, '').trim() === '') return null;
    const active = new Set(groups.split(',').map((g) => g.trim()).filter(Boolean));
    // Legacy numeric/custom group ids only: unknown (not denied); the next source decides.
    if (![...active].some((g) => /^C000\d$/.test(g))) return null;
    return { analytics: active.has('C0002'), marketing: active.has('C0004') };
  },
  // https://developer.onetrust.com/onetrust/docs/javascript-api (IsAlertBoxClosed)
  unanswered() {
    const ot = w().OneTrust;
    const closed = ot && typeof ot.IsAlertBoxClosed === 'function'
      ? ot.IsAlertBoxClosed() === true
      : /(?:^|;\s*)OptanonAlertBoxClosed=[^;]/.test(document.cookie);
    return closed ? [] : denied(oneTrust.read());
  },
  waiting() {
    // Answered = any active groups string (even legacy ids): only "not loaded yet" waits.
    const groups = w().OptanonActiveGroups;
    const answered = typeof groups === 'string' && groups.replace(/,/g, '').trim() !== '';
    return !answered && waitingFor(['OneTrust', 'OptanonWrapper'], /otSDKStub|cookielaw\.org|onetrust/i, () => null);
  },
  pending() {
    if (!oneTrust.waiting!()) return false;
    const ot = w().OneTrust;
    // Geolocation rule with no banner for this region, or the banner was closed.
    if (ot && typeof ot.GetDomainData === 'function' && ot.GetDomainData()?.ShowAlertNotice === false) return false;
    if (ot && typeof ot.IsAlertBoxClosed === 'function' && ot.IsAlertBoxClosed() === true) return false;
    return true;
  },
  listen(onChange) {
    // OTConsentApplied: the visitor's choice is stored, so what is denied now was refused.
    const off = onWindowEvents(['OneTrustGroupsUpdated', 'OTConsentApplied'], window, onChange,
      (e) => (e.type === 'OTConsentApplied' ? denied(oneTrust.read()) : []));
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
  // https://www.cookiebot.com/en/developer/ (hasResponse)
  unanswered() { return w().Cookiebot?.hasResponse === true ? [] : denied(cookiebot.read()); },
  waiting() { return waitingFor(['Cookiebot'], /consent\.cookiebot\.(com|eu)/i, () => cookiebot.read()); },
  pending() {
    if (!cookiebot.waiting!()) return false;
    const cb = w().Cookiebot;
    if (cb?.hasResponse === true) return false;
    // No consent law applies in this region (every regulations.*Applies false): no banner.
    const reg = cb?.regulations;
    const laws = reg && typeof reg === 'object' ? Object.keys(reg).filter((k) => /Applies$/.test(k)) : [];
    if (laws.length > 0 && laws.every((k) => reg[k] === false)) return false;
    return true;
  },
  listen(onChange) {
    return onWindowEvents(['CookiebotOnAccept', 'CookiebotOnDecline', 'CookiebotOnConsentReady', 'CookiebotOnLoad'], window, onChange,
      (e) => (e.type === 'CookiebotOnDecline' ? PURPOSES : []));
  },
};

const UC_ANALYTICS = new Set(['statistics', 'analytics', 'performance']);
const ucSlug = (key: Purpose) => (slug: string): boolean => (key === 'analytics' ? UC_ANALYTICS.has(slug) : slug === 'marketing');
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
    const out = { analytics: purpose(ucSlug('analytics')), marketing: purpose(ucSlug('marketing')) };
    return out.analytics === undefined && out.marketing === undefined ? null : out;
  },
  // https://docs.usercentrics.com/#/cmp-v2-ui-api (a service's consent.history).
  // isConsentRequired() is not used: it is also false where no banner is shown, with
  // services off by default and nobody asked.
  unanswered() {
    const uc = w().UC_UI;
    const refused = (key: Purpose) => uc.getServicesBaseInfo().some((s: any) =>
      typeof s?.categorySlug === 'string' && ucSlug(key)(s.categorySlug) && s.consent?.status !== true
      && Array.isArray(s.consent?.history)
      && s.consent.history.some((h: any) => h?.type === 'explicit' && h.status === false));
    return denied(usercentrics.read()).filter((key) => !refused(key));
  },
  waiting() { return waitingFor(['UC_UI'], /usercentrics\.eu/i, () => usercentrics.read()); },
  pending() {
    if (!usercentrics.waiting!()) return false;
    const uc = w().UC_UI;
    if (uc && typeof uc.isConsentRequired === 'function' && uc.isConsentRequired() === false) return false;
    return true;
  },
  listen(onChange) {
    return onWindowEvents(['ucEvent', 'UC_UI_CMP_EVENT', 'UC_UI_INITIALIZED'], window, onChange,
      (e) => (e.type === 'UC_UI_CMP_EVENT' && e.detail?.type === 'DENY_ALL' ? PURPOSES : []));
  },
};

function cookieYesAnswered(): boolean {
  try {
    const get = w().getCkyConsent;
    if (typeof get === 'function' && get()?.isUserActionCompleted === true) return true;
  } catch { /* fall back to the cookie */ }
  // CookieYes' own consent cookie records a response as `action:yes`.
  try { return /(?:^|;\s*)cookieyes-consent=[^;]*action:yes/.test(document.cookie); } catch { return false; }
}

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
  // https://www.cookieyes.com/documentation/retrieving-consent-data-using-api-getckyconsent/ (isUserActionCompleted)
  unanswered() { return cookieYesAnswered() ? [] : denied(cookieYes.read()); },
  waiting() { return waitingFor(['getCkyConsent'], /cookieyes\.com/i, () => cookieYes.read()); },
  pending() {
    return cookieYes.waiting!() && !cookieYesAnswered();
  },
  listen(onChange) {
    return onWindowEvents(['cookieyes_consent_update', 'cookieyes_banner_load'], document, onChange, (e) => {
      const rejected = e.type === 'cookieyes_consent_update' ? e.detail?.rejected : null;
      if (!Array.isArray(rejected)) return [];
      return PURPOSES.filter((key) => rejected.includes(key === 'analytics' ? 'analytics' : 'advertisement'));
    });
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
  waiting() { return waitingFor(['Didomi', 'didomiConfig'], /privacy-center\.org/i, () => didomi.read()); },
  pending() {
    if (!didomi.waiting!()) return false;
    const d = w().Didomi;
    if (d && typeof d.shouldConsentBeCollected === 'function' && d.shouldConsentBeCollected() === false) return false;
    return true;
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

type GoogleState = Record<string, string>;

/** The dataLayer entries that were there when the watch started (see the file header). */
let googleBefore = new WeakSet<object>();

/**
 * Each consent type's value now, its last 'update' value, and whether a denied
 * update was the visitor's refusal, from the calls in window.dataLayer.
 */
function googleConsentCalls(): { state: GoogleState; updates: GoogleState; refused: Record<string, boolean> } {
  const calls = { state: {} as GoogleState, updates: {} as GoogleState, refused: {} as Record<string, boolean> };
  const dl = w().dataLayer;
  if (!Array.isArray(dl)) return calls;
  for (const entry of dl) {
    if (!entry || typeof entry !== 'object' || typeof (entry as any).length !== 'number') continue;
    const e = entry as any;
    if (e[0] !== 'consent' || (e[1] !== 'default' && e[1] !== 'update') || !e[2] || typeof e[2] !== 'object') continue;
    // Regional entries (EEA-only default, etc.): the SDK does not know the
    // visitor's country, so they never apply globally. Skipped.
    if (e[2].region !== undefined) continue;
    for (const key of ['ad_storage', 'analytics_storage', 'ad_user_data', 'ad_personalization']) {
      const value = e[2][key];
      if (value !== 'granted' && value !== 'denied') continue;
      if (e[1] === 'update') {
        calls.refused[key] = value === 'denied'
          && (calls.refused[key] === true || calls.updates[key] === 'granted' || !googleBefore.has(e));
        calls.updates[key] = value;
      }
      calls.state[key] = calls.updates[key] === 'denied' ? 'denied' : value;
    }
  }
  return calls;
}

/** Google consent mode: the gtag('consent', 'default' | 'update', {...}) calls in window.dataLayer, in order. */
export const googleConsentMode: ConsentDetector = {
  name: 'google_consent_mode',
  read() {
    const { state } = googleConsentCalls();
    const out: ConsentPurposes = {};
    if (state.analytics_storage) out.analytics = state.analytics_storage === 'granted';
    if (state.ad_storage === 'denied' || state.ad_user_data === 'denied') out.marketing = false;
    else if (state.ad_storage === 'granted') out.marketing = true;
    return out.analytics === undefined && out.marketing === undefined ? null : out;
  },
  start() {
    googleBefore = new WeakSet();
    const dl = w().dataLayer;
    if (Array.isArray(dl)) for (const entry of dl) if (entry && typeof entry === 'object') googleBefore.add(entry);
  },
  unanswered() {
    const { refused } = googleConsentCalls();
    const answer = googleConsentMode.read();
    const out: Array<keyof ConsentPurposes> = [];
    if (answer?.analytics === false && !refused.analytics_storage) out.push('analytics');
    if (answer?.marketing === false && !refused.ad_storage && !refused.ad_user_data) out.push('marketing');
    return out;
  },
  /**
   * Sees gtag('consent', ...) at once: wraps window.dataLayer.push, calling the
   * page's push first (its return value and behaviour unchanged). Polling stays
   * as the fallback (e.g. a tool that replaces dataLayer later).
   */
  listen(onChange) {
    const dl = w().dataLayer;
    if (!Array.isArray(dl)) return () => {};
    let live = true;
    const original = dl.push;
    const wrapped = function (this: unknown, ...items: unknown[]) {
      const result = original.apply(this, items);
      if (live) {
        try {
          if (items.some((it: any) => it && typeof it === 'object' && it[0] === 'consent')) onChange();
        } catch { /* never breaks the page's push */ }
      }
      return result;
    };
    try { dl.push = wrapped; } catch { return () => { live = false; }; }
    return () => {
      live = false;
      try { if (dl.push === wrapped) dl.push = original; } catch { /* left inert */ }
    };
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

/**
 * The detected answer from every tool on the page right now. `refused`: the
 * visitor is already known to have refused this purpose in this banner.
 */
export function detectConsent(
  banners: ConsentDetector[] = CONSENT_BANNERS,
  google: ConsentDetector = googleConsentMode,
  refused: (banner: string, key: Purpose) => boolean = () => false,
): DetectedConsent {
  const open = (d: ConsentDetector, answer: ConsentPurposes | null): Purpose[] => {
    if (!d.unanswered) return [];
    // A signal that breaks is not an answer: hold, erase nothing.
    try { return d.unanswered(); } catch { return denied(answer); }
  };
  const read = banners.map((d) => ({ d, name: d.name, answer: readSafe(d) }))
    .filter((r): r is { d: ConsentDetector; name: string; answer: ConsentPurposes } => !!r.answer)
    .map((r) => ({ ...r, open: open(r.d, r.answer) }));
  const answers = read.map((r) => r.answer);
  const gcm = readSafe(google);
  let googleUnanswered: Array<keyof ConsentPurposes> = [];
  try { googleUnanswered = google.unanswered?.() ?? []; } catch { /* counts as an answer */ }
  const unanswered: Array<keyof ConsentPurposes> = [];
  const out: DetectedConsent = {};
  const sources = new Set<string>();
  for (const key of ['analytics', 'marketing'] as const) {
    const fromBanners = combine(answers, key);
    if (fromBanners !== undefined) {
      out[key] = fromBanners;
      for (const r of read) if (typeof r.answer[key] === 'boolean') sources.add(r.name);
      // One banner the visitor did refuse in is enough for a refusal.
      const no = read.filter((r) => r.answer[key] === false);
      if (no.length > 0 && no.every((r) => r.open.includes(key) && !refused(r.name, key))) unanswered.push(key);
    } else if (gcm && gcm[key] !== undefined) {
      out[key] = gcm[key];
      sources.add(google.name);
      if (gcm[key] === false && googleUnanswered.includes(key)) unanswered.push(key);
    }
  }
  // Banners in their list order, then Google consent mode.
  const ordered = [...read.map((r) => r.name), google.name].filter((name) => sources.has(name));
  if (ordered.length > 0) out.source = ordered.join(',');
  if (unanswered.length > 0) out.unanswered = unanswered;
  return out;
}

/**
 * A supported banner still needs an answer here (the same check as the event
 * marker, so browser holding and server senders agree): pendingBanners().
 */
export function bannerWaiting(banners: ConsentDetector[] = CONSENT_BANNERS): boolean {
  return pendingBanners(banners).length > 0;
}

/** Names of the supported banners on the page that have not answered yet (list order). */
export function waitingBanners(banners: ConsentDetector[] = CONSENT_BANNERS): string[] {
  return banners.filter((d) => { try { return d.waiting?.() === true; } catch { return false; } }).map((d) => d.name);
}

/**
 * Names of the banners whose own signal says consent is required here and not
 * given yet (the event marker). A tool without such a signal counts as pending
 * while waiting() (on the page, no answer).
 */
export function pendingBanners(banners: ConsentDetector[] = CONSENT_BANNERS): string[] {
  return banners.filter((d) => {
    try { return d.pending ? d.pending() === true : d.waiting?.() === true; } catch { return false; }
  }).map((d) => d.name);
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
  onChange: (consent: DetectedConsent) => void,
  options: {
    banners?: ConsentDetector[]; google?: ConsentDetector; now?: () => number;
    /** The poll cap passed while a banner was still on the page without an answer. */
    onCapWhileWaiting?: () => void;
  } = {},
): { current: () => DetectedConsent; waiting: () => boolean; pendingSources: () => string[]; stop: () => void } {
  const banners = options.banners ?? CONSENT_BANNERS;
  const google = options.google ?? googleConsentMode;
  const now = options.now ?? (() => Date.now());
  const started = now();
  const unsubscribe: Array<() => void> = [];
  const subscribed = new Set<string>();
  let last = JSON.stringify([{}, false]);
  let current: DetectedConsent = {};
  let timer: ReturnType<typeof setTimeout> | null = null;
  let recheck: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  // Per banner and purpose: it said yes on this page, or the visitor refused.
  const granted = new Set<string>();
  const refusals = new Set<string>();
  const refused = (name: string, key: Purpose) => refusals.has(`${name}:${key}`);
  /** A "no" after the same banner's "yes" is a withdrawal, whatever its signal says; a "yes" ends a refusal. */
  const noteChoices = () => {
    for (const d of banners) {
      const answer = readSafe(d);
      for (const key of PURPOSES) {
        const id = `${d.name}:${key}`;
        if (answer?.[key] === true) { granted.add(id); refusals.delete(id); }
        else if (answer?.[key] === false && granted.has(id)) refusals.add(id);
      }
    }
  };

  // A banner on the page that has not answered: waiting, until it answers or the cap.
  // Not bounded by the cap: a banner that never answers keeps marketing unmet
  // (read live, so a banner injected later, e.g. by GTM, counts from then on).
  const waiting = () => !stopped && bannerWaiting(banners);
  const onPage = (d: ConsentDetector): boolean => {
    if (readSafe(d) !== null) return true;
    try { if (d.waiting?.() === true) return true; } catch { /* not on the page */ }
    return d === google && Array.isArray(w().dataLayer);
  };

  const check = () => {
    if (stopped) return;
    for (const d of [...banners, google]) {
      if (!d.listen || subscribed.has(d.name) || !onPage(d)) continue;
      subscribed.add(d.name);
      try {
        unsubscribe.push(d.listen((keys) => {
          if (stopped) return;
          for (const key of keys ?? []) refusals.add(`${d.name}:${key}`);
          check();
          // Once more: a tool can fire its event just before its "answered" signal is set.
          if (recheck) clearTimeout(recheck);
          recheck = setTimeout(check, CONSENT_POLL_FAST_MS);
        }));
      } catch { /* polling still reads it */ }
    }
    noteChoices();
    const next = detectConsent(banners, google, refused);
    const key = JSON.stringify([next, waiting()]);
    if (key === last) return;
    last = key;
    current = next;
    try { onChange(next); } catch { /* the SDK's handler never breaks the page */ }
  };

  const schedule = () => {
    if (stopped) return;
    const elapsed = now() - started;
    // At the cap: one last check (a banner still waiting stops holding), then stop.
    if (elapsed >= CONSENT_POLL_CAP_MS) {
      check();
      if (waiting()) { try { options.onCapWhileWaiting?.(); } catch { /* never breaks the page */ } }
      return;
    }
    timer = setTimeout(() => { check(); schedule(); }, elapsed < CONSENT_POLL_FAST_FOR_MS ? CONSENT_POLL_FAST_MS : CONSENT_POLL_SLOW_MS);
  };

  try { google.start?.(); } catch { /* every denied update then counts as a refusal */ }
  check();
  schedule();
  return {
    current: () => current,
    waiting,
    // Live and not bounded by the cap, like waiting(): stable for the page until the banner answers.
    pendingSources: () => (stopped ? [] : pendingBanners(banners)),
    stop: () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (recheck) clearTimeout(recheck);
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
