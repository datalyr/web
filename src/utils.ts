import { IN_APP_HANDOFF_PARAM } from './in-app-handoff';
/**
 * Utility Functions
 */

/**
 * SHA-256 hex digest aligned with the worker's CAPI hashing (cloudflare/
 * postback/core/utils.js `sha256()`). Always lowercases + trims the input
 * before hashing — Meta's matching requires byte-for-byte identical hashes
 * on the Pixel side and the CAPI server side, and the worker uniformly
 * normalizes everything it hashes (em, ph, fn, ln, external_id, etc).
 *
 * Pixel-side hashes that don't match CAPI hashes silently fail to dedupe,
 * which is why this helper does the normalization for callers — easy to
 * forget, hard to debug after release. Returns null when Web Crypto isn't
 * available (very old browsers, non-secure contexts) so callers can
 * gracefully skip advanced matching rather than throwing.
 */
export async function sha256Hex(input: string): Promise<string | null> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return null;
  if (!input) return null;
  try {
    const bytes = new TextEncoder().encode(input.toLowerCase().trim());
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return null;
  }
}

/**
 * Generate UUID v4
 */
export function generateUUID(): string {
  // Use crypto.randomUUID if available
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  
  // Fallback implementation
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
}

/**
 * Get URL query parameter
 */
export function getQueryParam(name: string, search = window.location.search): string | null {
  try {
    if ('URLSearchParams' in window) {
      const params = new URLSearchParams(search);
      return params.get(name);
    }
  } catch {}
  
  // Manual fallback for older browsers
  const query = (search || '').replace(/^\?/, '').split('&');
  for (const part of query) {
    const [key, value = ''] = part.split('=');
    try {
      const decodedKey = decodeURIComponent((key || '').replace(/\+/g, ' '));
      if (decodedKey === name) {
        return decodeURIComponent((value || '').replace(/\+/g, ' '));
      }
    } catch {
      // Ignore bad encoding
    }
  }
  return null;
}

/**
 * Get all URL query parameters
 */
export function getAllQueryParams(search = window.location.search): Record<string, string> {
  const params: Record<string, string> = {};
  
  try {
    if ('URLSearchParams' in window) {
      const searchParams = new URLSearchParams(search);
      searchParams.forEach((value, key) => {
        params[key] = value;
      });
      return params;
    }
  } catch {}
  
  // Manual fallback
  const query = (search || '').replace(/^\?/, '').split('&');
  for (const part of query) {
    const [key, value = ''] = part.split('=');
    try {
      const decodedKey = decodeURIComponent((key || '').replace(/\+/g, ' '));
      const decodedValue = decodeURIComponent((value || '').replace(/\+/g, ' '));
      if (decodedKey) {
        params[decodedKey] = decodedValue;
      }
    } catch {
      // Ignore bad encoding
    }
  }
  
  return params;
}

// credential detection that matches whole TOKENS (after splitting a key on
// camelCase + separators), not substrings. The old substring regex deleted innocent
// keys — `author`/`authority` (contains 'auth'), `passenger_count`/`passport_number`
// (contains 'pass'), `session_type`/`cookie_consent` — silently dropping customer event
// properties. 'session' and 'cookie' are intentionally absent: they're not credentials.
// Single words that are unambiguous as whole tokens:
const SENSITIVE_KEY_WORDS = new Set([
  'pass', 'password', 'passwd', 'pwd',
  'secret', 'token', 'auth', 'authorization',
  'bearer', 'signature', 'cvv', 'cvc', 'ssn'
]);
// Compound credentials that tokenize into innocent-looking parts (api_key → api+key)
// — matched against the separator-stripped key so api_key / apiKey / access_token all hit.
const SENSITIVE_KEY_COMPOUNDS = [
  'apikey', 'accesskey', 'secretkey', 'privatekey', 'publickey',
  'accesstoken', 'refreshtoken', 'idtoken', 'clientsecret',
  'creditcard', 'cardnumber'
];

// The one SDK-owned key the word list would drop: the app-store click's
// server-signed IPv4 token (click-signals.ts). Kept only under exactly this key
// and only in the signed `v1.<payload>.<sig>` shape; any other value is dropped
// as before. Ingest never stores it.
const IP_V4_TOKEN_KEY = 'ip_v4_token';
const IP_V4_TOKEN_SHAPE = /^v1\.[A-Za-z0-9_-]{1,400}\.[A-Za-z0-9_-]{1,100}$/;

function isSensitiveKey(key: string): boolean {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s._\-]+/)
    .map(w => w.toLowerCase())
    .filter(Boolean);
  if (words.some(w => SENSITIVE_KEY_WORDS.has(w))) return true;
  const normalized = key.toLowerCase().replace(/[\s._\-]+/g, '');
  return SENSITIVE_KEY_COMPOUNDS.some(c => normalized.includes(c));
}

// The most values taken from one event. A page object passed by accident (window, a
// framework event) links to so many others that copying them all freezes the tab.
const MAX_EVENT_VALUES = 10_000;

interface CleanState {
  left: number; // values still allowed
  parents: any[]; // the objects around the current value, to spot a loop
  keepAll: boolean; // super properties: only make the values sendable
}

/**
 * Sanitize event data (remove sensitive keys, DOM elements, functions)
 */
export function sanitizeEventData(data: any, maxDepth = 5): any {
  return cleanValue(data, maxDepth, { left: MAX_EVENT_VALUES, parents: [], keepAll: false });
}

/**
 * Super properties as they can be sent: dates as text, no loops. Unlike sanitizeEventData
 * it removes no keys and shortens no text.
 */
export function sendableProperties(data: Record<string, any>): Record<string, any> {
  return cleanValue(data, 20, { left: MAX_EVENT_VALUES, parents: [], keepAll: true });
}

/** Browser objects: nothing in them is event data. */
function isPageObject(value: any): boolean {
  if (typeof value === 'function') return true;
  try {
    return (typeof Node !== 'undefined' && value instanceof Node) || value.window === value;
  } catch {
    return true; // another site's window refuses every read
  }
}

function cleanValue(data: any, depthLeft: number, state: CleanState): any {
  if (state.left-- <= 0) return '[Too large]';
  if (depthLeft <= 0) return '[Max depth reached]';
  if (data === null || data === undefined) return data;

  if (typeof data === 'bigint') return data.toString();
  if (typeof data === 'string') return state.keepAll ? data : cleanString(data);
  if (typeof data !== 'object' && typeof data !== 'function') return data;

  if (isPageObject(data)) return state.keepAll ? undefined : '[Removed]';
  if (Object.prototype.toString.call(data) === '[object Date]') {
    return Number.isFinite(+data) ? new Date(+data).toISOString() : null;
  }
  if (state.parents.includes(data)) return '[Circular]';

  state.parents.push(data);
  try {
    if (typeof Set !== 'undefined' && data instanceof Set) data = Array.from(data);
    else if (typeof Map !== 'undefined' && data instanceof Map) {
      const entries: Record<string, any> = {};
      data.forEach((value: any, key: any) => { entries[String(key)] = value; });
      data = entries;
    }

    if (Array.isArray(data)) {
      const list: any[] = [];
      for (let i = 0; i < data.length; i++) {
        list.push(cleanValue(data[i], depthLeft - 1, state));
        if (state.left <= 0 && i < data.length - 1) {
          list.push('[Too large]');
          break;
        }
      }
      return list;
    }

    const entries: Array<[string, any]> = [];
    for (const key in data) {
      if (entries.length >= state.left) break;
      if (!Object.prototype.hasOwnProperty.call(data, key)) continue;
      let value: any;
      try {
        value = data[key];
      } catch {
        continue; // a getter that throws
      }
      // Skip sensitive keys (whole-token match — see SENSITIVE_KEY_WORDS)
      if (!state.keepAll && isSensitiveKey(key) &&
          !(key === IP_V4_TOKEN_KEY && typeof value === 'string' && IP_V4_TOKEN_SHAPE.test(value))) continue;
      entries.push([key, value]);
    }
    // Plain values first, so a long list before `value` and `currency` cannot use up the
    // room for them. The order of the keys stays.
    const sanitized: Record<string, any> = {};
    for (const [key] of entries) sanitized[key] = undefined;
    for (const nested of [false, true]) {
      for (const [key, value] of entries) {
        if ((typeof value === 'object' && value !== null) === nested) sanitized[key] = cleanValue(value, depthLeft - 1, state);
      }
    }
    return sanitized;
  } finally {
    state.parents.pop();
  }
}

function cleanString(data: string): string {
  // Truncate very long strings
  if (data.length > 1000) {
    return data.slice(0, 1000) + '...[truncated]';
  }

  // redact only UNAMBIGUOUS JWTs — base64url '{"...' header always starts with
  // 'eyJ'. The old rules redacted ANY 3-dot-segment string ('www.google.com' → so every
  // 3-label referrer_host became '[Redacted]'; '1.7.1' semver too) and ANY 32+-char hex
  // string (md5/order IDs, pre-hashed emails, and — critically — 32-hex customer user
  // IDs on the $alias path, which silently wrote user_id='[Redacted]' into
  // visitor_user_links, collapsing those users). Credential-bearing KEYS are already
  // dropped above, so the bare-hex value heuristic was net-negative and is removed.
  if (/^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(data)) { // JWT
    return '[Redacted]';
  }

  return data;
}

// 9.A.4: query-param NAMES whose VALUES are secrets/PII — password-reset tokens,
// OAuth codes, magic-link sessions, emails/phones prefilled into URLs. Events ship
// `url` / `referrer` / `landingPage` with the FULL query string (sanitizeEventData
// only strips property KEYS, not URL param values), so /reset?token=…&email=… leaked
// verbatim into events and onward to ad platforms. Matched case-insensitively.
const REDACTED_URL_PARAMS = new Set([
  'token', 'access_token', 'refresh_token', 'id_token', 'auth', 'authorization',
  'password', 'pass', 'pwd', 'secret', 'api_key', 'apikey', 'key',
  'session', 'session_id', 'sid', 'email', 'e', 'phone', 'tel',
  'signature', 'sig', 'otp', 'reset', 'hash',
  // Klaviyo profile IDs are deterministic customer identifiers. Capture them
  // through the dedicated identity envelope, but never retain them in URLs,
  // referrers, first/last-touch records, or generic event properties.
  'dl_kprofile_id'
]);

// BATCH-2(e): `code` is CONDITIONAL, not in the always-redact set above. An OAuth
// authorization code (account-takeover-grade if it leaks to ad platforms) ALWAYS travels
// with an OAuth-flow marker in the same query/fragment — the response carries `code`+`state`
// (+`scope`/`session_state`/`iss`), the authorize request carries `client_id`/`redirect_uri`/
// `response_type`/`code_challenge`. A coupon/referral/product code (`?code=SUMMER20`) — a real
// attribution signal for the DTC/Shopify ICP — never does. So we redact `code` ONLY when a
// marker co-occurs in the same k=v string, preserving marketing codes. (A bare `code=` with no
// marker is syntactically indistinguishable from a coupon code and is kept; state-less OAuth
// flows are rare and CSRF-unsafe.) Markers are deliberately OAuth-specific to avoid redacting
// legitimate codes — `prompt`/`authuser` are excluded as too generic.
const OAUTH_CODE_CONTEXT_MARKERS = new Set([
  'state', 'client_id', 'redirect_uri', 'response_type', 'grant_type',
  'code_challenge', 'session_state', 'scope', 'iss',
  // Token family: the presence of any bearer/OAuth token means a bare `code` in the same
  // string is almost certainly an auth code, not a coupon — a marketing URL never carries
  // these. (These values are independently redacted too; this only governs `code`.)
  'access_token', 'id_token', 'refresh_token', 'token'
]);

const REDACTED_URL_VALUE = '__redacted__';

// Redact denylisted keys in one `k=v&k=v` string (query OR fragment). Returns the
// re-encoded string and whether anything was rewritten (so the caller can preserve the
// exact original bytes when nothing matched).
function redactKvPairs(s: string): { out: string; mutated: boolean } {
  const params = new URLSearchParams(s);
  let mutated = false;
  const keysLower = Array.from(new Set(params.keys())).map(k => k.toLowerCase());
  // `code` co-occurrence check (BATCH-2e) — evaluated per-string, since an OAuth flow puts
  // `code` and its marker in the SAME query (or the SAME fragment).
  const hasOAuthMarker = keysLower.some(k => OAUTH_CODE_CONTEXT_MARKERS.has(k));
  // Snapshot the keys first — set() collapses duplicate keys mid-iteration.
  for (const key of Array.from(new Set(params.keys()))) {
    const lower = key.toLowerCase();
    // The in-app handoff token is ours, carries a visitor id, and is not part of the
    // merchant's URL: drop it entirely so page URLs / landing pages stay clean.
    if (lower === IN_APP_HANDOFF_PARAM) {
      params.delete(key);
      mutated = true;
      continue;
    }
    const sensitive = lower === 'code'
      ? hasOAuthMarker
      : REDACTED_URL_PARAMS.has(lower);
    if (sensitive) {
      params.set(key, REDACTED_URL_VALUE);
      mutated = true;
    }
  }
  return { out: params.toString(), mutated };
}

/**
 * Redact secret/PII param VALUES in a URL (9.A.4). The param NAME is kept
 * (value → `__redacted__`) so funnel steps that match on the param's presence still
 * work; every other param — click IDs (fbclid/gclid/…) and utm_* — survives untouched.
 * Both the query string AND a k=v fragment are rewritten: — OAuth-implicit /
 * Supabase magic links carry the session in the FRAGMENT (`/welcome#access_token=eyJ…`),
 * with no query string at all; the old code returned early on a missing `?` and reattached
 * the fragment verbatim, leaking the full JWT into `url` / `landingPage` / `dl_first_touch`
 * (90d) and onward to ad platforms. Non-k=v fragments (`#section`, `#/spa-route`) keep their
 * shape. Returns the input unchanged when nothing sensitive matched or on any parse
 * failure — redaction must never break tracking.
 */
// 1.9.15 (services-b-132): path segments that name a one-time secret follow one of these
// words (`/reset/<token>`, `/verify-email/<token>`, `/invite/<code>`).
const SECRET_PATH_MARKERS = new Set([
  'reset', 'reset-password', 'password-reset', 'resetpassword', 'password',
  'verify', 'verify-email', 'email-verification', 'verification', 'confirm', 'confirmation',
  'activate', 'activation', 'invite', 'invitation', 'magic', 'magic-link', 'magiclink',
  'token', 'auth', 'login', 'signin', 'unsubscribe', 'recover', 'recovery'
]);
const JWT_RE = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

function decodeSegment(seg: string): string {
  try { return decodeURIComponent(seg); } catch { return seg; }
}

/** A segment that looks like a generated secret: 16+ token characters with a digit and a letter. */
function looksLikeToken(seg: string): boolean {
  return seg.length >= 16 && /^[A-Za-z0-9._~=+-]+$/.test(seg) && /[0-9]/.test(seg) && /[A-Za-z]/.test(seg);
}

/**
 * 1.9.15 (services-b-132): redact path segments that carry personal data or one-time
 * secrets before they leave the browser. An email (`/u/jane@x.com`), a JWT anywhere, and
 * a token-shaped segment right after a secret marker (`/reset/<token>`) become
 * `__redacted__`. Product, article and order paths are left as they are.
 */
export function redactPath(path: string): string {
  if (!path || typeof path !== 'string') return path;
  const segments = path.split('/');
  let mutated = false;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!seg) continue;
    const decoded = decodeSegment(seg);
    const prev = i > 0 ? decodeSegment(segments[i - 1]).toLowerCase() : '';
    if (
      /[^\s@/]+@[^\s@/]+\.[^\s@/]+/.test(decoded) ||
      JWT_RE.test(decoded) ||
      (SECRET_PATH_MARKERS.has(prev) && looksLikeToken(decoded))
    ) {
      segments[i] = '__redacted__';
      mutated = true;
    }
  }
  return mutated ? segments.join('/') : path;
}

export function redactUrl(url: string): string {
  if (!url || typeof url !== 'string') return url;
  const hashStart = url.indexOf('#');
  const qIdx = url.indexOf('?');
  // A query string exists only when '?' appears BEFORE the fragment — a '?' after '#' is
  // part of the fragment per the URL grammar (e.g. a SPA hash-route `#/reset?token=…`).
  const queryStart = (qIdx !== -1 && (hashStart === -1 || qIdx < hashStart)) ? qIdx : -1;
  try {
    const rawBase = url.slice(0, queryStart !== -1 ? queryStart : (hashStart !== -1 ? hashStart : url.length));
    // 1.9.15: redact the path part of the URL too (after the scheme and host, if any).
    const originMatch = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(rawBase);
    const origin = originMatch ? originMatch[0] : '';
    const pathPart = rawBase.slice(origin.length);
    const redactedPath = redactPath(pathPart);
    const base = origin + redactedPath;
    if (queryStart === -1 && hashStart === -1) return redactedPath === pathPart ? url : base;
    const query = queryStart === -1 ? '' : url.slice(queryStart + 1, hashStart === -1 ? url.length : hashStart);
    const rawFragment = hashStart === -1 ? '' : url.slice(hashStart + 1);

    let mutated = redactedPath !== pathPart;

    let queryOut = query;
    if (query) {
      const r = redactKvPairs(query);
      if (r.mutated) { queryOut = r.out; mutated = true; }
    }

    // redact the fragment when it carries k=v pairs. Two shapes: a pure implicit-flow
    // fragment (`#access_token=…&refresh_token=…`) and a SPA hash-route with its own query
    // (`#/reset?access_token=…`). Leave non-k=v fragments (`#section`, `#/route`) untouched.
    let fragmentOut = rawFragment;
    if (rawFragment) {
      const fragQ = rawFragment.indexOf('?');
      if (fragQ !== -1) {
        const r = redactKvPairs(rawFragment.slice(fragQ + 1));
        if (r.mutated) { fragmentOut = rawFragment.slice(0, fragQ + 1) + r.out; mutated = true; }
      } else if (/[\w-]+=/.test(rawFragment)) {
        const r = redactKvPairs(rawFragment);
        if (r.mutated) { fragmentOut = r.out; mutated = true; }
      }
    }

    if (!mutated) return url; // nothing sensitive matched → ship the exact original bytes

    return base
      + (queryStart === -1 ? '' : '?' + queryOut)
      + (hashStart === -1 ? '' : '#' + fragmentOut);
  } catch {
    return url; // malformed URL → ship as-is rather than drop/break the event
  }
}

/**
 * Deep merge objects
 */
export function deepMerge(target: any, ...sources: any[]): any {
  if (!sources.length) return target;
  const source = sources.shift();
  
  if (isObject(target) && isObject(source)) {
    for (const key in source) {
      if (isObject(source[key])) {
        if (!isObject(target[key])) Object.assign(target, { [key]: {} });
        deepMerge(target[key], source[key]);
      } else {
        Object.assign(target, { [key]: source[key] });
      }
    }
  }
  
  return deepMerge(target, ...sources);
}

function isObject(item: any): boolean {
  return item && typeof item === 'object' && !Array.isArray(item);
}

/**
 * Debounce function
 */
export function debounce<T extends (...args: any[]) => any>(
  func: T,
  wait: number
): (...args: Parameters<T>) => void {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  
  return function(...args: Parameters<T>) {
    if (timeout) clearTimeout(timeout);
    timeout = setTimeout(() => func(...args), wait);
  };
}

/**
 * Calculate retry delay with exponential backoff and jitter
 */
export function calculateRetryDelay(attempt: number, baseDelay = 1000): number {
  const maxDelay = 30000; // 30 seconds max
  const jitter = Math.random() * 0.1; // 10% jitter
  return Math.min(baseDelay * Math.pow(2, attempt) * (1 + jitter), maxDelay);
}

/**
 * Check if browser Do Not Track is enabled
 */
export function isDoNotTrackEnabled(): boolean {
  return navigator.doNotTrack === '1' || 
         (window as any).doNotTrack === '1' ||
         navigator.doNotTrack === 'yes';
}

/**
 * Check if Global Privacy Control is enabled
 */
export function isGlobalPrivacyControlEnabled(): boolean {
  return (navigator as any).globalPrivacyControl === true ||
         (window as any).globalPrivacyControl === true;
}

// Common two-part TLDs (country-specific registries) where the registrable domain is
// the last THREE labels (e.g. shop.example.co.uk → example.co.uk). Not a full public
// suffix list, but covers the markets we see; CookieStorage.getAutoDomain() probes
// dynamically for the rest.
const TWO_PART_TLDS = new Set([
  // United Kingdom
  'co.uk', 'org.uk', 'net.uk', 'ac.uk', 'gov.uk', 'me.uk',
  // Australia
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  // New Zealand
  'co.nz', 'net.nz', 'org.nz', 'govt.nz',
  // Japan
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp',
  // India
  'co.in', 'net.in', 'org.in', 'gov.in', 'ac.in',
  // South Africa
  'co.za', 'net.za', 'org.za', 'gov.za',
  // Brazil
  'com.br', 'net.br', 'org.br', 'gov.br', 'edu.br',
  // South Korea
  'co.kr', 'ne.kr', 'or.kr', 'go.kr', 'ac.kr',
  // China
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
  // Other Asia-Pacific
  'co.id', 'co.th', 'com.sg', 'com.my', 'com.ph', 'com.vn',
  'com.tw', 'com.hk',
  // Latin America
  'com.mx', 'com.ar', 'com.co', 'com.pe', 'com.cl',
  // Europe
  'co.il', 'co.at', 'co.hu', 'co.pl',
  // Hosting platforms: each customer has a name below these, and browsers refuse a cookie
  // for all of them together.
  'myshopify.com', 'vercel.app', 'netlify.app', 'pages.dev', 'workers.dev', 'web.app', 'firebaseapp.com',
  'github.io', 'webflow.io', 'framer.app', 'framer.website', 'herokuapp.com', 'onrender.com', 'fly.dev'
]);

// The same second level under any other country domain: .com.tr, .com.ua, .co.ke, .org.ng …
const COUNTRY_SECOND_LEVEL_RE = /^(co|com|net|org|gov|edu|ac)\.[a-z]{2}$/;

/**
 * Registrable domain (eTLD+1) for a hostname, honoring two-part ccTLDs.
 *   shop.example.co.uk → example.co.uk
 *   www.example.com    → example.com
 *   localhost / IPs    → returned unchanged
 * Returns a bare host (no leading dot) — getRootDomain() adds the cookie-domain dot.
 * (same-site referrer classification must use this, not naive last-two-labels.)
 */
export function getRegistrableDomain(hostname: string): string {
  if (!hostname) return hostname;
  const lower = hostname.toLowerCase();

  // Handle localhost and IP addresses
  if (lower === 'localhost' ||
      /^[0-9]{1,3}(\.[0-9]{1,3}){3}$/.test(lower) || // IPv4
      /^\[?[0-9a-fA-F:]+\]?$/.test(lower)) { // IPv6
    return hostname;
  }

  const parts = lower.split('.');
  if (parts.length < 2) return hostname;

  const lastTwo = parts.slice(-2).join('.');
  if ((TWO_PART_TLDS.has(lastTwo) || COUNTRY_SECOND_LEVEL_RE.test(lastTwo)) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}

/**
 * Get root domain for cross-subdomain tracking (cookie-domain form, with leading dot).
 */
export function getRootDomain(): string {
  const hostname = window.location.hostname;

  // Handle localhost and IP addresses — never set a cookie domain for these.
  if (hostname === 'localhost' ||
      hostname.match(/^[0-9]{1,3}\./) || // IPv4
      hostname.match(/^\[?[0-9a-fA-F:]+\]?$/)) { // IPv6
    return hostname;
  }

  const parts = hostname.split('.');
  if (parts.length < 2) return hostname;

  return '.' + getRegistrableDomain(hostname);
}

/** A URL (or a bare `?query`) without the query parameters `drop` matches; otherwise unchanged. */
export function dropQueryParams(url: string, drop: (name: string) => boolean): string {
  const parts = /^([^?#]*)\?([^#]*)(#[\s\S]*)?$/.exec(url);
  if (!parts) return url;
  const all = parts[2].split('&');
  const kept = all.filter((pair) => {
    const raw = pair.split('=')[0];
    let name = raw;
    try { name = decodeURIComponent(raw.replace(/\+/g, ' ')); } catch { /* as written */ }
    return !drop(name);
  });
  if (kept.length === all.length) return url;
  return parts[1] + (kept.length > 0 ? `?${kept.join('&')}` : '') + (parts[3] ?? '');
}

/**
 * Get referrer data
 */
export function getReferrerData(): Record<string, any> {
  const referrer = document.referrer;
  if (!referrer) return {};

  try {
    const url = new URL(referrer);
    // 9.A.4: the referrer can be our own /reset?token=… or an OAuth callback —
    // redact secret/PII param values before they're stamped onto the event.
    return {
      referrer: redactUrl(referrer),
      referrer_host: url.hostname,
      referrer_path: url.pathname,
      referrer_search: redactUrl(url.search),
      referrer_source: detectReferrerSource(url.hostname)
    };
  } catch {
    return { referrer: redactUrl(referrer) };
  }
}

/**
 * True when `host` is `domain` or one of its subdomains (case-insensitive).
 * `isHostOrSubdomain('mobile.twitter.com', 'twitter.com')` is true;
 * `isHostOrSubdomain('xbox.com', 'x.com')` is false.
 */
export function isHostOrSubdomain(host: string, domain: string): boolean {
  const h = (host || '').toLowerCase().replace(/\.$/, '');
  const d = domain.toLowerCase();
  return h === d || h.endsWith('.' + d);
}

const REFERRER_SOURCES: Record<string, string[]> = {
  facebook: ['facebook.com', 'fb.com'],
  twitter: ['twitter.com', 't.co', 'x.com'],
  linkedin: ['linkedin.com', 'lnkd.in'],
  instagram: ['instagram.com'],
  youtube: ['youtube.com', 'youtu.be'],
  tiktok: ['tiktok.com'],
  reddit: ['reddit.com'],
  pinterest: ['pinterest.com', 'pinterest.com.au', 'pinterest.com.mx'],
  bing: ['bing.com'],
  yahoo: ['yahoo.com'],
  duckduckgo: ['duckduckgo.com'],
  baidu: ['baidu.com']
};

// google.com, google.de, google.co.uk, google.com.au, and Google's Android apps
// (referrer android-app://com.google.android.…).
const GOOGLE_HOST_RE = /(^|\.)google\.([a-z]{2,3}|com?\.[a-z]{2})$|^com\.google\.android\./;

/**
 * Detect referrer source. Domains are matched as the exact host or a subdomain: as a
 * substring, `t.co` matched reddit.com and `bing.com` matched climbing.com.
 */
export function detectReferrerSource(hostname: string): string {
  const host = (hostname || '').toLowerCase();
  for (const [source, domains] of Object.entries(REFERRER_SOURCES)) {
    if (domains.some((domain) => isHostOrSubdomain(host, domain))) return source;
  }
  return GOOGLE_HOST_RE.test(host) ? 'google' : 'other';
}

// Payment pages and sign-in pages a visitor returns from. The visit was going on before,
// so they are never where it came from.
const RETURN_HOSTS = [
  'checkout.stripe.com', 'buy.stripe.com', 'pay.stripe.com', 'billing.stripe.com', 'invoice.stripe.com',
  'hooks.stripe.com', 'link.com', 'paypal.com',
  'checkout.shopify.com', 'shop.app', 'myshopify.com', 'pay.google.com', 'checkout.paddle.com', 'buy.paddle.com',
  'accounts.google.com', 'accounts.youtube.com', 'appleid.apple.com', 'login.microsoftonline.com',
  'login.live.com', 'auth0.com', 'oauth.telegram.org'
];

/** True for a payment or sign-in host (see RETURN_HOSTS). */
export function isReturnHost(hostname: string): boolean {
  return RETURN_HOSTS.some((domain) => isHostOrSubdomain(hostname, domain));
}
