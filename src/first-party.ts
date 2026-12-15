/**
 * First-party module loading (remote config keys `first_party_modules`, `google_tag_gateway`).
 *
 * When dl.js itself was served from the customer's own domain (a custom domain
 * our edge serves, e.g. https://t.example.com/dl.js), the SDK can load its
 * lazily loaded modules (dl.pixels.<v>.js, dl.replay.<v>.js) and the Google tag
 * from that same origin instead of track.datalyr.com / googletagmanager.com.
 * A first-party load that fails falls back once to the usual host.
 *
 * The own origin is read from this script's own src, like dl.bootstrap.js does
 * (document.currentScript while the bundle runs; else the last script tag with
 * data-workspace-id whose src ends in /dl.js or /dl.min.js). It counts only when it is https, not a datalyr.com host,
 * and the path is `/dl.js` (what the edge serves), so an npm bundle or a CDN
 * copy (unpkg, jsdelivr) never qualifies. Both switches are off unless the
 * config says exactly true. Nothing here throws.
 */
const DATALYR_HOST = /(^|\.)datalyr\.com$/i;
const EDGE_SCRIPT_PATH = /^\/dl\.js$/;
/** A script tag that is dl.js itself (query/hash ignored). */
const DL_SCRIPT_FILE = /\/dl(\.min)?\.js(?:[?#].*)?$/;

function readOwnScriptSrc(): string {
  try {
    if (typeof document === 'undefined') return '';
    const current = document.currentScript as HTMLScriptElement | null;
    if (current && current.src) return current.src;
    // No currentScript (e.g. a loader injected it): only a tag that is dl.js itself.
    const tagged = Array.from(document.getElementsByTagName('script')).reverse()
      .find((s) => s.getAttribute && s.getAttribute('data-workspace-id') && s.src && DL_SCRIPT_FILE.test(s.src));
    return tagged ? tagged.src : '';
  } catch {
    return '';
  }
}

// Read once, while this bundle is being evaluated (currentScript is only set then).
let ownScriptSrc = readOwnScriptSrc();

/** The customer's own origin this dl.js was served from, or null. */
export function firstPartyOrigin(src: string = ownScriptSrc): string | null {
  try {
    if (!src) return null;
    const url = new URL(src, typeof window !== 'undefined' ? window.location.href : undefined);
    if (url.protocol !== 'https:' || DATALYR_HOST.test(url.hostname)) return null;
    if (!EDGE_SCRIPT_PATH.test(url.pathname)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

const switches = { modules: false, googleTagGateway: false };

/** From the /container-scripts config (exactly true = on). */
export function setFirstPartySwitches(remote: { first_party_modules?: unknown; google_tag_gateway?: unknown } | null | undefined): void {
  switches.modules = remote?.first_party_modules === true;
  switches.googleTagGateway = remote?.google_tag_gateway === true;
}

/** Tests only: pretend this script was loaded from `src`. */
export function setOwnScriptSrcForTests(src: string): void {
  ownScriptSrc = src;
}

/** Base for dl.pixels / dl.replay: the own origin when first_party_modules is on and known, else `fallback`. */
export function moduleBase(fallback: string): string {
  if (!switches.modules) return fallback;
  return firstPartyOrigin() ?? fallback;
}

/** Google tag ids the gateway path accepts; the same rule as the edge route. */
const TAG_ID = /^(G|AW|GT|DC|GTM)-[A-Z0-9]{4,15}$/;

/**
 * gtag.js URL for a tag id: `https://<own domain>/gtg/<ID>/?id=<ID>` (ID upper
 * case, the same in both places) when google_tag_gateway is on and the own
 * origin is known; null otherwise (the caller keeps googletagmanager.com).
 */
export function googleTagGatewayUrl(tagId: unknown): string | null {
  if (!switches.googleTagGateway || typeof tagId !== 'string') return null;
  const origin = firstPartyOrigin();
  const id = tagId.trim().toUpperCase();
  if (!origin || !TAG_ID.test(id)) return null;
  return `${origin}/gtg/${id}/?id=${id}`;
}

/**
 * Append a script; when `fallbackSrc` is given and the first load errors, try
 * it once (a new script element). onerror runs only when no load is left.
 * With a fallback, two more reasons to fall back once:
 * - `verify`: the first script loaded but did not register (e.g. a host that
 *   answers every path with an HTML page and status 200);
 * - `timeoutMs`: the first script has neither loaded nor failed by then (a
 *   late first load is ignored).
 */
export function appendScriptWithFallback(
  src: string,
  fallbackSrc: string | null,
  setup: (script: HTMLScriptElement) => void,
  handlers: { onload?: () => void; onerror?: () => void; verify?: () => boolean; timeoutMs?: number } = {},
  parent: HTMLElement = document.head || document.documentElement,
): HTMLScriptElement {
  const script = document.createElement('script');
  script.src = src;
  setup(script);
  const canFallBack = !!fallbackSrc && fallbackSrc !== src;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const verified = (): boolean => {
    if (!canFallBack || !handlers.verify) return true;
    try { return handlers.verify() === true; } catch { return false; }
  };
  const finish = (ok: boolean) => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    if (ok) { handlers.onload?.(); return; }
    if (canFallBack) {
      try { script.remove(); } catch { /* ignore */ }
      appendScriptWithFallback(fallbackSrc as string, null, setup, { onload: handlers.onload, onerror: handlers.onerror }, parent);
      return;
    }
    handlers.onerror?.();
  };
  script.onload = () => finish(verified());
  script.onerror = () => finish(false);
  if (canFallBack && handlers.timeoutMs && handlers.timeoutMs > 0) {
    // Still loading at the deadline: the usual host now, unless the module is already there.
    timer = setTimeout(() => finish(!!handlers.verify && verified()), handlers.timeoutMs);
  }
  parent.appendChild(script);
  return script;
}
