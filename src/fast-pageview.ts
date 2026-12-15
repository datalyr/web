/**
 * Fast first page view (remote config key `fast_first_pageview`).
 *
 * Today the first page view of a page load waits for the /container-scripts
 * fetch (up to ~3 s) so the dashboard's privacy settings can gate it. When the
 * dashboard turns `fast_first_pageview` on, the SDK remembers that answer, plus
 * the one privacy setting the page-view decision cannot know without the fetch
 * (`privacyMode`), in localStorage for a short time. On the next page load, with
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

interface RememberedFastPageView {
  v: 1;
  ws: string;
  at: number;
  strict: boolean;
}

/** True when the last config this browser saw (recently, same workspace) had the switch on and was not strict. */
export function fastFirstPageViewRemembered(workspaceId: string, now: number = Date.now()): boolean {
  try {
    const saved = storage.get(FAST_PAGEVIEW_KEY, null) as RememberedFastPageView | null;
    if (!saved || typeof saved !== 'object' || saved.v !== 1) return false;
    if (saved.ws !== workspaceId || typeof saved.at !== 'number') return false;
    if (saved.strict !== false) return false;
    const age = now - saved.at;
    return age >= 0 && age <= FAST_PAGEVIEW_MAX_AGE_MS;
  } catch {
    return false;
  }
}

/** Record (or clear) the switch from the config that just arrived. */
export function rememberFastFirstPageView(
  workspaceId: string,
  remote: SdkRemoteConfig | null | undefined,
  now: number = Date.now(),
): void {
  try {
    if (!remote || typeof remote !== 'object') return; // no config arrived: keep what is stored
    if (remote.fast_first_pageview === true && remote.privacyMode !== 'strict') {
      const value: RememberedFastPageView = { v: 1, ws: workspaceId, at: now, strict: false };
      storage.set(FAST_PAGEVIEW_KEY, value);
    } else if (storage.get(FAST_PAGEVIEW_KEY, null) !== null) {
      storage.remove(FAST_PAGEVIEW_KEY);
    }
  } catch {
    // storage unavailable: the page view simply waits, as before
  }
}
