/**
 * App-store click signals (remote flag `app_click_signals`, default off).
 *
 * On the store tap that `trackAppDownloadClick` records, the SDK can add a few
 * device signals and a signed IPv4 token to the `$app_download_click` event, so
 * a later install can be compared with the click. Collected only when the
 * server's config turns the flag on for the workspace, tracking is allowed
 * (`shouldTrack()`), and `privacyMode` is not `'strict'`.
 *
 * Off (flag absent or not `true`): nothing here runs. No extra request, no
 * wait, and the event properties are exactly what they were before.
 *
 * The IPv4 token comes from an IP echo (`GET <echo url>` returning
 * `{ family: 'v4', token }`). It is opaque to the SDK: the server signs it and
 * only the server can verify it. The redirect waits at most
 * `IP_ECHO_TIMEOUT_MS` for it, then goes on without it. With no echo URL
 * configured there is no request and no wait.
 */
import type { SdkRemoteConfig } from './config';

export const APP_CLICK_SIGNALS_FLAG = 'app_click_signals';
export const IP_ECHO_TIMEOUT_MS = 800;
const MAX_TOKEN_LENGTH = 512;
// The echo's token shape (`v1.<payload>.<signature>`, base64url). Anything else is dropped.
const TOKEN_SHAPE = /^v1\.[A-Za-z0-9_-]{1,400}\.[A-Za-z0-9_-]{1,100}$/;

export interface ClickSignals {
  screen_w?: number;
  screen_h?: number;
  dpr?: number;
  tz?: string;
  tz_offset_min?: number;
  language?: string;
  languages?: string[];
}

/** True only when the server's config sets the flag to exactly `true`. */
export function appClickSignalsEnabled(remote: SdkRemoteConfig | undefined | null): boolean {
  return !!remote && remote.app_click_signals === true;
}

/**
 * The echo URL to ask, or null for none. An init() value wins over the
 * server's; only an absolute https URL is accepted.
 */
export function ipEchoUrl(initValue: unknown, remote: SdkRemoteConfig | undefined | null): string | null {
  const candidate = typeof initValue === 'string' && initValue
    ? initValue
    : (remote && typeof remote.app_click_signals_echo_url === 'string' ? remote.app_click_signals_echo_url : '');
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Device signals read from the page. Never throws; a missing value is left out. */
export function collectClickSignals(win: Window = window): ClickSignals {
  const out: ClickSignals = {};
  try {
    const screen = win.screen;
    const w = finiteNumber(screen?.width);
    const h = finiteNumber(screen?.height);
    if (w !== undefined) out.screen_w = w;
    if (h !== undefined) out.screen_h = h;
    const dpr = finiteNumber(win.devicePixelRatio);
    if (dpr !== undefined) out.dpr = dpr;
  } catch { /* leave out */ }
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === 'string' && tz) out.tz = tz;
  } catch { /* leave out */ }
  try {
    // getTimezoneOffset() is minutes BEHIND UTC; store minutes ahead (UTC+1 = 60).
    const offset = -new Date().getTimezoneOffset();
    if (Number.isFinite(offset)) out.tz_offset_min = offset === 0 ? 0 : offset;
  } catch { /* leave out */ }
  try {
    const nav = win.navigator;
    if (typeof nav?.language === 'string' && nav.language) out.language = nav.language;
    if (Array.isArray(nav?.languages) && nav.languages.length > 0) {
      out.languages = nav.languages.filter((l) => typeof l === 'string' && l).slice(0, 3);
    }
  } catch { /* leave out */ }
  return out;
}

/** The token when it is a well-formed string of at most 512 characters, else null. */
export function validIpV4Token(body: unknown): string | null {
  if (!body || typeof body !== 'object') return null;
  const { family, token } = body as { family?: unknown; token?: unknown };
  if (family !== 'v4' || typeof token !== 'string') return null;
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
  return TOKEN_SHAPE.test(token) ? token : null;
}

/**
 * Ask the echo for the caller's IPv4 token. Resolves to the token or null and
 * never rejects. Settles within `timeoutMs` whatever the network does: the
 * request is aborted at the cap.
 */
export function fetchIpV4Token(
  url: string,
  timeoutMs: number = IP_ECHO_TIMEOUT_MS,
  fetchImpl: typeof fetch | undefined = typeof fetch === 'function' ? fetch : undefined,
): Promise<string | null> {
  if (!fetchImpl) return Promise.resolve(null);
  return new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = setTimeout(() => {
      try { controller?.abort(); } catch { /* ignore */ }
      finish(null);
    }, Math.max(0, timeoutMs));
    try {
      fetchImpl(url, {
        method: 'GET',
        credentials: 'omit',
        cache: 'no-store',
        signal: controller?.signal,
      })
        .then(async (response) => {
          if (!response || !response.ok) return finish(null);
          finish(validIpV4Token(await response.json()));
        })
        .catch(() => finish(null));
    } catch {
      finish(null);
    }
  });
}
