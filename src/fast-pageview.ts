/**
 * Fast first page view (remote config key `fast_first_pageview`).
 *
 * Today the first page view of a page load waits for the /container-scripts
 * fetch (up to ~3 s) so the dashboard's privacy settings can gate it. When the
 * dashboard turns `fast_first_pageview` on, the SDK remembers that answer, plus
 * the dashboard privacy policy it came with (strict mode, Do Not Track / GPC
 * handling), in localStorage for a short time. On the next page load, with
 * that remembered answer, the first page view is sent at once instead of after
 * the fetch. Every other gate still holds (see Datalyr.tryFastFirstPageView).
 *
 * Absent, false, expired, for another workspace or malformed = the old wait.
 * Nothing here throws.
 */
import { storage } from './storage';
import type { SdkRemoteConfig } from './config';

export const FAST_PAGEVIEW_KEY = 'dl_fast_pageview';
/** How long a remembered "on" is trusted. Short on purpose: a dashboard change
 *  (switch off, or privacy mode strict) reaches every visitor within this time. */
export const FAST_PAGEVIEW_MAX_AGE_MS = 12 * 60 * 60 * 1000;

/**
 * consent_tools "on" has its own record and a longer life: the server may answer before
 * it has read its switches, and following the visitor's banner must not depend on that
 * (consentToolsAnswer). Each answer that says on starts the 7 days again; one that says
 * off removes the record.
 * 7 days: covers a visitor who comes back every week, and Safari deletes storage
 * written by scripts after 7 days without a visit anyway.
 */
export const CONSENT_TOOLS_KEY = 'dl_consent_tools';
export const CONSENT_TOOLS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface RememberedConsentTools {
  v: 1;
  ws: string;
  at: number;
  /** The consent_rules that came with it. */
  rules?: Record<string, string>;
}

interface RememberedFastPageView {
  v: 1;
  ws: string;
  at: number;
  /** Last known dashboard privacy policy, from the same config. */
  strict: boolean;
  dnt?: boolean;
  gpc?: boolean;
  /** fast_first_pageview was on (absent in records that predate extra_link_signals = on). */
  fpv?: boolean;
  /** extra_link_signals was on. */
  els?: boolean;
  /** consent_tools was on (read only when CONSENT_TOOLS_KEY has no record: see there). */
  ct?: boolean;
  /** browser_bot_drop was on. */
  bd?: boolean;
  /** meta_pixel_watch was on. */
  mw?: boolean;
}

function readRemembered(workspaceId: string, now: number): RememberedFastPageView | null {
  const saved = storage.get(FAST_PAGEVIEW_KEY, null) as RememberedFastPageView | null;
  if (!saved || typeof saved !== 'object' || saved.v !== 1) return null;
  if (saved.ws !== workspaceId || typeof saved.at !== 'number') return null;
  const age = now - saved.at;
  return age >= 0 && age <= FAST_PAGEVIEW_MAX_AGE_MS ? saved : null;
}

/** True when the last config this browser saw (recently, same workspace) had the switch on and was not strict. */
export function fastFirstPageViewRemembered(workspaceId: string, now: number = Date.now()): boolean {
  try {
    const saved = readRemembered(workspaceId, now);
    return !!saved && saved.strict === false && saved.fpv !== false;
  } catch {
    return false;
  }
}

/** True when the last config this browser saw (recently, same workspace) had extra_link_signals on. */
export function extraLinkSignalsRemembered(workspaceId: string, now: number = Date.now()): boolean {
  try {
    const saved = readRemembered(workspaceId, now);
    return !!saved && saved.els === true;
  } catch {
    return false;
  }
}

/**
 * The switches ingest reads together with consent_tools, in one query.
 * Other remote keys (app_click_signals, klaviyoSessionToken, ...) come from elsewhere and prove nothing.
 */
const SAME_READ_SWITCHES = [
  'consent_tools', 'fast_first_pageview', 'extra_link_signals', 'browser_bot_drop', 'meta_pixel_watch',
  'browser_send_log', 'first_party_modules', 'google_tag_gateway', 'page_signals', 'experiment_tracking',
  'opt_out_record',
] as const;

/**
 * What a config says about consent_tools: on, off, or null = not known. Ingest sends
 * only the switches that are on, so a missing key means off when another switch of the
 * same read is there; with none of them, the read may simply not have happened yet.
 */
export function consentToolsAnswer(remote: SdkRemoteConfig | null | undefined): boolean | null {
  return switchAnswer(remote, 'consent_tools');
}

/** The same for any switch of that read. */
export function switchAnswer(remote: SdkRemoteConfig | null | undefined, key: 'consent_tools' | 'experiment_tracking' | 'opt_out_record'): boolean | null {
  if (!remote || typeof remote !== 'object') return null;
  const answer = remote[key];
  if (answer !== undefined && answer !== null) return answer === true;
  return SAME_READ_SWITCHES.some((other) => !!remote[other]) ? false : null;
}

/** The consent_tools "on" this browser last saw for the workspace (7 days), or null. */
export function rememberedConsentTools(workspaceId: string, now: number = Date.now()): { at: number; rules?: Record<string, string> } | null {
  try {
    const saved = storage.get(CONSENT_TOOLS_KEY, null) as RememberedConsentTools | null;
    if (saved && typeof saved === 'object' && saved.v === 1 && saved.ws === workspaceId && typeof saved.at === 'number') {
      const age = now - saved.at;
      if (age >= 0 && age <= CONSENT_TOOLS_MAX_AGE_MS) return { at: saved.at, rules: saved.rules };
    }
    // Written by 1.11.0 or earlier: part of the 12-hour record.
    const old = readRemembered(workspaceId, now);
    return old?.ct === true ? { at: old.at } : null;
  } catch {
    return null;
  }
}

/** Remember "on", forget it on "off", keep it when the config does not say. */
function rememberConsentTools(workspaceId: string, remote: SdkRemoteConfig, now: number): void {
  const answer = consentToolsAnswer(remote);
  const kept = answer === null ? rememberedConsentTools(workspaceId, now) : answer ? { at: now, rules: remote.consent_rules } : null;
  if (kept) {
    const value: RememberedConsentTools = { v: 1, ws: workspaceId, at: kept.at };
    if (kept.rules && typeof kept.rules === 'object') value.rules = kept.rules;
    storage.set(CONSENT_TOOLS_KEY, value);
  } else if (storage.get(CONSENT_TOOLS_KEY, null) !== null) {
    storage.remove(CONSENT_TOOLS_KEY);
  }
}

/** True when the last config this browser saw (recently, same workspace) had browser_bot_drop on. */
export function browserBotDropRemembered(workspaceId: string, now: number = Date.now()): boolean {
  try {
    const saved = readRemembered(workspaceId, now);
    return !!saved && saved.bd === true;
  } catch {
    return false;
  }
}

/** True when the last config this browser saw (recently, same workspace) had meta_pixel_watch on. */
export function metaPixelWatchRemembered(workspaceId: string, now: number = Date.now()): boolean {
  try {
    const saved = readRemembered(workspaceId, now);
    return !!saved && saved.mw === true;
  } catch {
    return false;
  }
}

/**
 * The last known dashboard Do Not Track / GPC handling remembered with the switch
 * (true = honoured, false = not, undefined = the dashboard did not say).
 */
export function rememberedPrivacyPolicy(
  workspaceId: string,
  now: number = Date.now(),
): { respectDoNotTrack?: boolean; respectGlobalPrivacyControl?: boolean } | null {
  try {
    const saved = readRemembered(workspaceId, now);
    if (!saved) return null;
    return { respectDoNotTrack: saved.dnt, respectGlobalPrivacyControl: saved.gpc };
  } catch {
    return null;
  }
}

/** Record (or clear) the switches, with the privacy policy of the config that just arrived. */
export function rememberFastFirstPageView(
  workspaceId: string,
  remote: SdkRemoteConfig | null | undefined,
  now: number = Date.now(),
): void {
  try {
    if (!remote || typeof remote !== 'object') return; // no config arrived: keep what is stored
    rememberConsentTools(workspaceId, remote, now); // before the record below is replaced
    const strict = remote.privacyMode === 'strict';
    const fpv = remote.fast_first_pageview === true && !strict;
    const els = remote.extra_link_signals === true;
    const ct = remote.consent_tools === true;
    const bd = remote.browser_bot_drop === true;
    const mw = remote.meta_pixel_watch === true;
    if (fpv || els || ct || bd || mw) {
      const value: RememberedFastPageView = { v: 1, ws: workspaceId, at: now, strict, fpv, els };
      if (ct) value.ct = true;
      if (bd) value.bd = true;
      if (mw) value.mw = true;
      if (typeof remote.respectDoNotTrack === 'boolean') value.dnt = remote.respectDoNotTrack;
      if (typeof remote.respectGlobalPrivacyControl === 'boolean') value.gpc = remote.respectGlobalPrivacyControl;
      storage.set(FAST_PAGEVIEW_KEY, value);
    } else if (storage.get(FAST_PAGEVIEW_KEY, null) !== null) {
      storage.remove(FAST_PAGEVIEW_KEY);
    }
  } catch {
    // storage unavailable: the page view simply waits, as before
  }
}
