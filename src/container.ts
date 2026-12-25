/**
 * Container Script Manager
 * Loads and manages third-party tracking scripts and pixels
 */

import { storage } from './storage';
import { sha256Hex } from './utils';
import { DestinationPixelsLoader, destinationPrivacyOptOut, pixelIdFields } from './destination-pixels';
import type { DestinationPixelPlatform, PixelLoadStatus } from './destination-pixels';
import type { SdkRemoteConfig } from './config';
import { asOwnMetaCall, META_STANDARD_EVENTS } from './meta-watch';
import { appendScriptWithFallback, googleTagGatewayUrl } from './first-party';
import type { SendLogKind } from './send-log';
import { googleConversionAccounts, googleConversionParams } from './google-conversion';
import type { GoogleConversionConfig } from './google-conversion';

// Meta standard events: META_STANDARD_EVENTS in meta-watch.ts (reference verified
// 2026-09-15). PageView uses track in the base Pixel implementation as well.

/**
 * Shopify app pixels ("companion mode").
 *
 * Shopify's own sales-channel apps run the merchant's ad pixels as web pixels:
 *
 * - Facebook & Instagram (Meta): OPEN runtime, i.e. the top page. It loads
 *   fbevents.js into window.fbq, calls
 *   fbq('init', pixelId, {}, { agent: 'shopify_web_pixel' }) and sends
 *   PageView / ViewContent / AddToCart / InitiateCheckout / AddPaymentInfo /
 *   Search / Purchase with Shopify's event ids.
 * - Google & YouTube (apiClientId 1780363): OPEN runtime. It shares
 *   window.gtag / window.dataLayer, configures each id in
 *   configuration.config.google_tag_ids with send_page_view:false and sends its
 *   own page_view and commerce events with send_to.
 * - TikTok (apiClientId 4383523, configuration {"pixelCode"}): STRICT runtime,
 *   a web worker. Nothing of it is visible in the top page.
 *
 * If the container also initialized the same id and sent its own page event,
 * every page view would be counted twice. In companion mode the container
 * does not load or initialize that platform's tag and never sends its page
 * event. It mirrors the other dl.js events only through a single-destination
 * call on a tag the app already set up in the page (fbq trackSingle, gtag
 * send_to, ttq.instance), and skips the browser copy when there is none.
 */
export const SHOPIFY_FACEBOOK_APP_AGENT = 'shopify_web_pixel';
export const SHOPIFY_GOOGLE_APP_CLIENT_ID = 1780363;
export const SHOPIFY_TIKTOK_APP_CLIENT_ID = 4383523;
/** How long a mirrored event waits for the app's tag to have our id set up. */
const COMPANION_WAIT_MS = 10000;
const COMPANION_POLL_MS = 250;
/** Events allowed to wait at once; beyond this the browser copy is skipped (the server copy still sends). */
const COMPANION_MAX_PENDING = 50;
/** Upper bound on waiting for the HTML to finish parsing before deciding on companion mode. */
const COMPANION_DOM_WAIT_MS = 2000;

/** One entry of Shopify's inline webPixelsConfigList. */
export interface ShopifyWebPixelEntry {
  apiClientId?: number;
  runtimeContext?: string;
  /** Parsed `configuration` (Shopify serializes it as a JSON string). */
  configuration: any;
}

function parseJsonMaybe(value: unknown): any {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return undefined; }
}

/** Index of the `]` closing the array that starts at `start`, skipping string contents. */
function closingBracket(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
    } else if (c === '[') {
      depth++;
    } else if (c === ']') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Shopify's web pixel config for this page, read from the inline
 * `wpmLoader({ ..., webPixelsConfigList: [...] })` bootstrap in the
 * server-rendered HTML. It is present before any app pixel code has loaded,
 * which is what makes detection safe against the async load order.
 *
 * The list is JSON inside a JS object literal. If it ever stops parsing as
 * JSON, fall back to reading the `configuration` strings alone: apiClientId is
 * then unknown, so only the Meta check (keyed on pixel_type) still matches and
 * Google / TikTok conservatively keep their full behaviour.
 */
export function readShopifyWebPixelsConfig(doc?: Document): ShopifyWebPixelEntry[] {
  const entries: ShopifyWebPixelEntry[] = [];
  try {
    const root = doc || (typeof document !== 'undefined' ? document : undefined);
    if (!root) return entries;
    const scripts = root.getElementsByTagName('script');
    for (let i = 0; i < scripts.length; i++) {
      const script = scripts[i];
      if (script.src) continue;
      const text = script.text || script.textContent || '';
      const key = text.indexOf('webPixelsConfigList');
      if (key === -1) continue;
      const open = text.indexOf('[', key);
      const close = open === -1 ? -1 : closingBracket(text, open);
      const list = close === -1 ? undefined : parseJsonMaybe(text.slice(open, close + 1));
      if (Array.isArray(list)) {
        for (const entry of list) {
          if (!entry || typeof entry !== 'object') continue;
          entries.push({
            apiClientId: typeof entry.apiClientId === 'number' ? entry.apiClientId : undefined,
            runtimeContext: typeof entry.runtimeContext === 'string' ? entry.runtimeContext : undefined,
            configuration: parseJsonMaybe(entry.configuration),
          });
        }
        continue;
      }
      const pattern = /"configuration"\s*:\s*"((?:[^"\\]|\\.)*)"/g;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text)) !== null) {
        entries.push({ configuration: parseJsonMaybe(parseJsonMaybe(`"${match[1]}"`)) });
      }
    }
  } catch { /* DOM access failed: no signal */ }
  return entries;
}

/** Facebook & Instagram app: a facebook_pixel web pixel for this pixel id. */
export function shopifyPageConfiguresFacebookAppPixel(pixelId: string, doc?: Document, entries?: ShopifyWebPixelEntry[]): boolean {
  const wanted = String(pixelId || '').trim();
  if (!wanted) return false;
  return (entries || readShopifyWebPixelsConfig(doc)).some(({ configuration }) =>
    configuration?.pixel_type === 'facebook_pixel' && String(configuration.pixel_id ?? '').trim() === wanted);
}

/**
 * Facebook & Instagram app running a DIFFERENT pixel on this Shopify page. Its
 * trackShopify broadcasts to every pixel initialized on the shared window.fbq,
 * so our pixel would receive its events (with Shopify ids our CAPI never sends).
 */
export function shopifyPageConfiguresOtherFacebookAppPixel(pixelId: string, doc?: Document, entries?: ShopifyWebPixelEntry[]): boolean {
  const own = String(pixelId || '').trim();
  return (entries || readShopifyWebPixelsConfig(doc)).some(({ configuration }) => {
    if (configuration?.pixel_type !== 'facebook_pixel') return false;
    const id = String(configuration.pixel_id ?? '').trim();
    return id !== '' && id !== own;
  });
}

/** Google & YouTube app: our tag id is one of the ids it configures. */
export function shopifyPageConfiguresGoogleAppTag(tagId: string, doc?: Document, entries?: ShopifyWebPixelEntry[]): boolean {
  const wanted = String(tagId || '').trim();
  if (!wanted) return false;
  return (entries || readShopifyWebPixelsConfig(doc)).some(({ apiClientId, configuration }) => {
    if (apiClientId !== SHOPIFY_GOOGLE_APP_CLIENT_ID) return false;
    const inner = parseJsonMaybe(configuration?.config);
    const ids: unknown[] = Array.isArray(inner?.google_tag_ids) && inner.google_tag_ids.length > 0
      ? inner.google_tag_ids
      : [inner?.pixel_id];
    return ids.some((id) => String(id ?? '').trim() === wanted);
  });
}

/** TikTok app: its pixelCode is our pixel code. */
export function shopifyPageConfiguresTikTokAppPixel(pixelCode: string, doc?: Document, entries?: ShopifyWebPixelEntry[]): boolean {
  const wanted = String(pixelCode || '').trim();
  if (!wanted) return false;
  return (entries || readShopifyWebPixelsConfig(doc)).some(({ apiClientId, configuration }) =>
    apiClientId === SHOPIFY_TIKTOK_APP_CLIENT_ID && String(configuration?.pixelCode ?? '').trim() === wanted);
}

/** Array-like command queue entries (fbq.queue, dataLayer) as plain arrays. */
function queuedCalls(queue: any): unknown[][] {
  try {
    if (!queue || typeof queue.length !== 'number') return [];
    const calls: unknown[][] = [];
    for (let i = 0; i < queue.length; i++) {
      const entry = queue[i];
      if (entry && typeof entry === 'object' && typeof entry.length === 'number') {
        calls.push(Array.prototype.slice.call(entry));
      }
    }
    return calls;
  } catch {
    return [];
  }
}

/**
 * Pixel records fbevents exposes once it has loaded: `fbq.instance.pixelsByID`
 * and `fbq.getState().pixels` (checked against fbevents.js: each record has
 * `id` and the `agent` passed to init). Returns null when neither can be read.
 */
function fbqLoadedPixels(fbq: any): Array<Record<string, unknown>> | null {
  let pixels: Array<Record<string, unknown>> | null = null;
  try {
    const byId = fbq?.instance?.pixelsByID;
    if (byId && typeof byId === 'object') {
      pixels = Object.keys(byId).map((id) => ({ id, ...(byId[id] || {}) }));
    }
  } catch { /* internals changed */ }
  try {
    const state = typeof fbq?.getState === 'function' ? fbq.getState() : null;
    if (state && Array.isArray(state.pixels)) {
      pixels = (pixels || []).concat(state.pixels.filter((p: unknown) => p && typeof p === 'object'));
    }
  } catch { /* internals changed */ }
  return pixels;
}

/** Someone already initialized (or queued the init of) this pixel on fbq. */
function fbqHasPixel(fbq: any, pixelId: string): boolean {
  if (typeof fbq !== 'function') return false;
  const wanted = String(pixelId);
  if (queuedCalls(fbq.queue).some((call) => call[0] === 'init' && String(call[1]) === wanted)) return true;
  return !!fbqLoadedPixels(fbq)?.some((pixel) => String(pixel.id) === wanted);
}

/**
 * fbevents sends a PageView of its own, to every pixel on window.fbq, when the
 * address changes without a page load. Where the SDK sends one for each such
 * change it switches that off (disablePushState) on the fbq it created. The other
 * pixels on that fbq (the site's own tag, added later) still get theirs: see
 * sendOtherMetaPageViews. Kept on fbq: two SDK instances can share it.
 */
const SPA_STATE = '__dl_spa';
interface MetaSpaState {
  /** Pixels DATALYR sends page views to itself. */
  own: string[];
  /** The address the other pixels got their last page view for. */
  href: string;
  /** The site switched Meta's own page views off itself. */
  offBySite: boolean;
}

/** Switch Meta's own page views off on an fbq the SDK created. */
function takeOverMetaPageViews(fbq: any): void {
  const state: MetaSpaState = { own: [], href: window.location.href, offBySite: false };
  // Read by fbevents at the pixel's first event. The setter: a site that sets it
  // sends its page views itself, so the SDK adds none for its pixels.
  Object.defineProperty(fbq, 'disablePushState', {
    configurable: true,
    enumerable: true,
    get: () => true,
    set: (value: unknown) => { state.offBySite = value === true; },
  });
  fbq[SPA_STATE] = state;
}

/** The address changed: the PageView fbevents would have sent to the site's other pixels. */
export function sendOtherMetaPageViews(): void {
  try {
    const fbq = (window as any).fbq;
    const state: MetaSpaState | undefined = fbq?.[SPA_STATE];
    if (!state || state.href === window.location.href) return; // another instance was first
    state.href = window.location.href;
    if (state.offBySite) return;
    const others = new Set<string>();
    for (const pixel of fbqLoadedPixels(fbq) || []) {
      const id = String(pixel.id);
      if (!state.own.includes(id) && pixel.trackSingleOnly !== true) others.add(id);
    }
    others.forEach((id) => asOwnMetaCall(() => fbq('trackSingle', id, 'PageView')));
  } catch { /* never in the page's way */ }
}

/**
 * Runtime signal (fallback when the page config is unavailable): the app has
 * already queued or performed its init of this pixel on window.fbq, which it
 * tags with agent "shopify_web_pixel", or has set its sandbox context for it.
 * Only visible once the app's pixel code has run.
 */
export function shopifyFacebookAppPixelRunning(fbq: any, pixelId: string): boolean {
  const wanted = String(pixelId || '').trim();
  if (!wanted || typeof fbq !== 'function') return false;
  for (const call of queuedCalls(fbq.queue)) {
    const [command, first, third, fourth] = [call[0], call[1], call[2], call[3]] as any[];
    if (command === 'init' && String(first) === wanted && fourth?.agent === SHOPIFY_FACEBOOK_APP_AGENT) return true;
    if (command === 'set' && first === 'shopifySandboxContext' && String(third?.pixelId) === wanted) return true;
  }
  const loaded = fbqLoadedPixels(fbq);
  return !!loaded?.some((pixel) => String(pixel.id) === wanted && pixel.agent === SHOPIFY_FACEBOOK_APP_AGENT);
}

/**
 * Whether a trackSingle for this pixel would be accepted right now: fbq exists
 * and the pixel's init is either queued ahead of us (stub) or done (loaded).
 * fbevents drops trackSingle for a pixel it has not initialized
 * (PIXEL_NOT_INITIALIZED). When its internals cannot be read, assume ready.
 */
function companionFbqReady(fbq: any, pixelId: string): boolean {
  if (typeof fbq !== 'function') return false;
  const wanted = String(pixelId);
  if (queuedCalls(fbq.queue).some((call) => call[0] === 'init' && String(call[1]) === wanted)) return true;
  if (typeof fbq.callMethod !== 'function') return false; // stub, init not queued yet
  const loaded = fbqLoadedPixels(fbq);
  return loaded === null || loaded.some((pixel) => String(pixel.id) === wanted);
}

/** The Google app's gtag has configured our tag id (so send_to reaches it). */
function companionGtagReady(tagId: string): boolean {
  const host = window as any;
  if (typeof host.gtag !== 'function') return false;
  try {
    if (host.google_tag_manager && host.google_tag_manager[tagId]) return true;
  } catch { /* ignore */ }
  return queuedCalls(host.dataLayer).some((call) => call[0] === 'config' && String(call[1]) === tagId);
}

/** A JSON round trip (what the server reads back), or {} when it cannot be serialised. */
/** consent_tools hold limits: per destination, and how long a held event stays sendable. */
export const MAX_HELD_EVENTS_PER_DESTINATION = 25;
export const HELD_EVENT_MAX_AGE_MS = 30 * 60 * 1000;
/** consent_rules key for the workspace's custom container scripts (default rule: marketing). */
export const CUSTOM_SCRIPTS_CONSENT_KEY = 'custom_scripts';

interface HeldPixelEvent {
  at: number;
  destinations: Set<string>;
  event: {
    name: string;
    properties: Record<string, unknown>;
    eventId?: string;
    options: { landing?: boolean; destinationPixels?: boolean; data?: Record<string, unknown> };
  };
}

function jsonSnapshot(value: unknown): Record<string, unknown> {
  try {
    const copy = JSON.parse(JSON.stringify(value ?? {}));
    return copy && typeof copy === 'object' && !Array.isArray(copy) ? copy : {};
  } catch {
    return {};
  }
}

function isPageEvent(eventName: string): boolean {
  const name = String(eventName).toLowerCase();
  return name === 'pageview' || name === 'page_view';
}

function waitForDomContentLoaded(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      if (timer !== undefined) clearTimeout(timer);
      document.removeEventListener('DOMContentLoaded', done);
      resolve();
    };
    document.addEventListener('DOMContentLoaded', done);
    timer = setTimeout(done, timeoutMs);
  });
}

/**
 * Identity snapshot read at the moment a third-party pixel initializes.
 * Aligns the browser Pixel's advanced matching with what CAPI sends server-side
 * (meta.js shovels all of {user_id, visitor_id, anonymous_id} into the CAPI
 * external_id array) — so any one of those hashes coincides between surfaces.
 *
 * `externalId` should be the SDK's distinct_id (user_id when identified, else
 * anonymous_id). `email` is only populated after identify(); when present, lets
 * the Pixel match on `em` too.
 */
export interface PixelIdentity {
  externalId?: string | null;
  email?: string | null;
}

export interface ContainerScript {
  id: string;
  name: string;
  type: 'inline' | 'external' | 'pixel';
  content: string; // Script content or URL
  trigger: 'page_load' | 'dom_ready' | 'window_load' | 'custom';
  frequency: 'always' | 'once_per_page' | 'once_per_session';
  enabled: boolean;
  conditions?: Array<{
    type: string;
    operator: string;
    value: any;
  }>;
  settings?: {
    async?: boolean;
    defer?: boolean;
    integrity?: string;
    crossorigin?: string;
  };
}

export interface PixelConfig {
  meta?: {
    enabled: boolean;
    pixel_id: string;
    enhanced_conversions?: boolean;
  };
  google?: {
    enabled: boolean;
    tag_id: string;
    enhanced_conversions?: boolean;
    /** Present only while ingest's google_browser_conversion_id flag is on and a
     *  website Google rule has a browser conversion target (./google-conversion). */
    conversions?: GoogleConversionConfig;
  };
  tiktok?: {
    enabled: boolean;
    pixel_id: string;
  };
  whop?: {
    enabled: boolean;
    company_id: string;
  };
  /** Present only for workspaces with an active AppLovin connection, and only
   *  where ingest allows it for this visitor (destination gate, country). The
   *  pixel itself lives in the lazily loaded dl.pixels.<v>.js. */
  applovin?: {
    enabled: boolean;
    event_key: string;
    account_type?: string;
    /** DATALYR event name → AppLovin name, from active website rules. */
    events?: Record<string, string>;
    /** DATALYR event names whose browser copy may carry a value. */
    values?: string[];
    /** DATALYR event name → the rule's currency (the server's fallback before USD). */
    currencies?: Record<string, string>;
    /** generate_lead triggers whose rules send a fixed value: that value. */
    fixed_values?: Record<string, number>;
  };
  /** Present only for workspaces with an active X connection while the X
   *  destination gate is on. The pixel lives in dl.pixels.<v>.js. */
  x?: {
    enabled: boolean;
    pixel_id: string;
    /** DATALYR event name → X Event ID, from active website X rules. */
    events?: Record<string, string>;
    values?: string[];
    /** DATALYR event names whose rule is an X PURCHASE. */
    purchases?: string[];
    currencies?: Record<string, string>;
  };
  /** Present only for workspaces with an active LinkedIn connection carrying an
   *  Insight Tag partner id while the LinkedIn destination gate is on. The tag
   *  lives in dl.pixels.<v>.js. */
  linkedin?: {
    enabled: boolean;
    partner_id: string;
    /** DATALYR event name → Insight Tag conversion id, from active website LinkedIn rules. */
    events?: Record<string, string>;
  };
  /** Registered ahead of their pixels. The Container ignores these keys
   *  until each platform's module and its start call land; ingest names them
   *  only once that destination's gate is on. Event maps: DATALYR event name →
   *  the platform's event name, from active website rules. */
  /** Pinterest Tag (src/pixels/pinterest.ts): DATALYR event name → Conversions API event_name. */
  pinterest?: { enabled: boolean; tag_id: string; events?: Record<string, string>; values?: string[]; currencies?: Record<string, string> };
  reddit?: {
    enabled: boolean;
    pixel_id: string;
    events?: Record<string, string>;
    values?: string[];
    purchases?: string[];
    currencies?: Record<string, string>;
    page_visit?: 'auto' | 'rule' | 'none';
  };
  /** Present only while the Microsoft destination gate is on (ingest
   *  microsoft-pixel.js, OFF) for an active microsoft-ads connection. The UET
   *  tag lives in dl.pixels.<v>.js. */
  microsoft?: {
    enabled: boolean;
    tag_id: string;
    /** DATALYR event name → the UET event action the server sends as eventName. */
    events?: Record<string, string>;
    values?: string[];
    currencies?: Record<string, string>;
  };
  ga4?: { enabled: boolean; measurement_id: string; events?: Record<string, string> };
  /** Present only for workspaces with an active Snapchat connection while the
   *  Snap Pixel gate (a server switch) is on. The pixel
   *  lives in dl.pixels.<v>.js. */
  snapchat?: {
    enabled: boolean;
    pixel_id: string;
    /** DATALYR event name → the Snap event name the server sends. */
    events?: Record<string, string>;
    values?: string[];
    /** DATALYR event names whose Snap event is PURCHASE. */
    purchases?: string[];
    currencies?: Record<string, string>;
  };
}

export class ContainerManager {
  private scripts: ContainerScript[] = [];
  private loadedScripts = new Set<string>();
  private sessionLoadedScripts = new Set<string>();
  private pixels: PixelConfig | null = null;
  /** SDK runtime config from the /container-scripts `config` envelope (the
   *  dashboard sdk_config + server-computed defaults). undefined if the server
   *  doesn't send it — caller then falls back to built-in defaults. */
  private remoteConfig?: SdkRemoteConfig;
  private workspaceId: string;
  private endpoint: string;
  private debug: boolean;
  private initialized = false;
  private disposed = false;
  private sandboxedIframes: HTMLIFrameElement[] = []; // FIXED (ISSUE-02): Track iframes for cleanup
  private iframeCleanupTimeouts = new Map<HTMLIFrameElement, number>(); // FIXED (ISSUE-02): Track cleanup timeouts
  private messageHandler: ((event: MessageEvent) => void) | null = null; // FIXED (ISSUE-02): Track message listener
  // Lazy identity getter so the Pixel can read the SDK's distinct_id / email at
  // the moment of fbq('init'), after the /container-scripts roundtrip has
  // resolved and after any pre-init identify() has updated user state. Reading
  // through a callback avoids snapshotting stale identity at construction.
  private getIdentity?: () => PixelIdentity | undefined;
  private canForward?: () => boolean;
  /** Receives the dashboard config as soon as it is read, BEFORE any pixel
   *  loads, so the SDK can fold in privacyMode / DNT / GPC and the canForward
   *  gate below sees them. */
  private onRemoteConfig?: (config: SdkRemoteConfig | undefined) => void;
  /** Install platform (data-platform). */
  private platform?: string;
  /** In-flight or completed init(); trackToPixels waits on it so events tracked
   *  while the container is still initializing are forwarded, not dropped. */
  private initPromise: Promise<void> | null = null;
  /** Shopify's own app runs this platform's tag for the same id on this page. */
  private companion = { meta: false, google: false, tiktok: false };
  /** Destination pixels (dl.pixels.<v>.js): the module loader and each
   *  platform's one-time load decision. */
  private destinationPixels: DestinationPixelsLoader;
  private destinationLoads = new Map<DestinationPixelPlatform, Promise<PixelLoadStatus>>();
  private companionWaits = new Map<string, { promise: Promise<any>; resolve: (value: any) => void; timer: ReturnType<typeof setInterval> }>();
  private companionPending = 0;
  /** consent_tools: per-destination consent rule (true = may load / receive events).
   *  Absent = no per-destination gate (today's behaviour). */
  private destinationGate?: (destination: string) => boolean;
  /** Destinations whose load waited for their consent rule. */
  private deferredInits = new Set<string>();
  /** Events waiting for a destination's consent rule (capped; see holdEvent). */
  private heldEvents: HeldPixelEvent[] = [];
  private releasing: Promise<void> = Promise.resolve();
  /** consent_tools: custom-script triggers skipped while their rule (key `custom_scripts`) was not met. */
  private deferredScriptTriggers = new Set<string>();
  private onSendLog?: (destination: string, kind: SendLogKind, n?: number) => void;
  private droppedBot?: () => boolean;
  private tracksSpa?: () => boolean;

  constructor(options: {
    workspaceId: string;
    endpoint?: string;
    debug?: boolean;
    getIdentity?: () => PixelIdentity | undefined;
    canForward?: () => boolean;
    onRemoteConfig?: (config: SdkRemoteConfig | undefined) => void;
    platform?: string;
    /** dl.js version: picks the matching dl.pixels.<v>.js. */
    sdkVersion?: string;
    /** consent_tools: whether a destination key's consent rule is met now. */
    destinationGate?: (destination: string) => boolean;
    /** browser_send_log: count hook (destination key, what happened, how many). */
    onSendLog?: (destination: string, kind: SendLogKind, n?: number) => void;
    /** browser_bot_drop: this visitor is an automated browser whose events are dropped. */
    droppedBot?: () => boolean;
    /** The SDK sends a page view for every address change without a page load. */
    tracksSpa?: () => boolean;
  }) {
    this.workspaceId = options.workspaceId;
    // Container scripts use the same endpoint as tracking (ingest)
    this.endpoint = options.endpoint || 'https://ingest.datalyr.com';
    this.debug = options.debug || false;
    this.getIdentity = options.getIdentity;
    this.canForward = options.canForward;
    this.onRemoteConfig = options.onRemoteConfig;
    this.destinationGate = options.destinationGate;
    this.onSendLog = options.onSendLog;
    this.droppedBot = options.droppedBot;
    this.tracksSpa = options.tracksSpa;
    this.platform = options.platform;
    this.destinationPixels = new DestinationPixelsLoader(options.sdkVersion || 'latest');

    // Load session scripts from storage
    const sessionScripts = storage.get('dl_session_scripts', []);
    this.sessionLoadedScripts = new Set(sessionScripts);

    // FIXED (ISSUE-02): Set up postMessage listener for iframe cleanup
    this.messageHandler = (event: MessageEvent) => {
      if (event.data && event.data.type === 'datalyr_script_complete') {
        const scriptId = event.data.scriptId;
        this.log('Received script completion signal:', scriptId);

        // Find and clean up the corresponding iframe
        const iframe = this.sandboxedIframes.find(
          iframe => iframe.dataset.datalyrScript === scriptId
        );

        if (iframe) {
          this.cleanupIframe(iframe);
        }
      }
    };

    window.addEventListener('message', this.messageHandler);
  }

  /**
   * Initialize container and load scripts
   */
  private forwardingAllowed(): boolean {
    if (this.disposed) return false;
    try { return this.canForward ? this.canForward() === true : true; }
    catch { return false; }
  }

  private async readConfiguration(purpose?: 'pixel_forwarding'): Promise<any> {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Bound headers AND body even when a fetch wrapper ignores AbortSignal.
    // Late responses cannot resume callers after the deadline has rejected.
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('Container configuration deadline exceeded'));
        controller?.abort();
      }, 3000);
    });
    try {
      return await Promise.race([
        (async () => {
          const response = await fetch(`${this.endpoint}/container-scripts`, {
            method: 'POST', cache: 'no-store',
            headers: { 'Content-Type': 'application/json', 'X-Container-Version': '1.0' },
            body: JSON.stringify({ workspaceId: this.workspaceId, ...(purpose ? { purpose } : {}) }),
            signal: controller?.signal,
          });
          if (!response.ok) throw new Error(`Failed to fetch container scripts: ${response.status}`);
          return await response.json();
        })(),
        deadline,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Initialize the container. Concurrent calls share one run, so the Meta pixel
   * is never initialized twice; a run that did not complete (policy read
   * failed, consent withdrawn) can be retried by a later call.
   */
  init(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    if (this.initialized || !this.forwardingAllowed()) return Promise.resolve();
    const run = this.runInit().finally(() => {
      if (!this.initialized && this.initPromise === run) this.initPromise = null;
    });
    this.initPromise = run;
    return run;
  }

  private async runInit(): Promise<void> {
    try {
      const data = await this.readConfiguration();
      this.remoteConfig = (data?.config && typeof data.config === 'object') ? data.config : undefined;
      // Hand the dashboard config to the SDK first: a dashboard privacyMode
      // 'strict', respectDoNotTrack or respectGlobalPrivacyControl must be in
      // force before the gate below decides whether any pixel may load.
      try { this.onRemoteConfig?.(this.remoteConfig); } catch (error) { this.log('Remote config hook failed:', error); }
      if (!this.forwardingAllowed()) return;
      
      // Store scripts and pixels.
      this.scripts = data.scripts || [];
      this.pixels = data.pixels || null;
      
      // Initialize pixels if configured. Awaited so advanced-matching hashes
      // are resolved before the first dl.track() flushes through trackToPixels
      // (otherwise fbq('init') would lag fbq('track') in fast-path tracks).
      if (this.pixels) {
        await this.initializePixels();
      }
      
      if (!this.forwardingAllowed()) return;
      // Load scripts based on trigger
      this.loadScriptsByTrigger('page_load');
      
      // Setup DOM ready listener
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
          this.loadScriptsByTrigger('dom_ready');
        });
      } else {
        this.loadScriptsByTrigger('dom_ready');
      }
      
      // Setup window load listener
      window.addEventListener('load', () => {
        this.loadScriptsByTrigger('window_load');
      });
      
      this.initialized = true;
      this.log('Container manager initialized with', this.scripts.length, 'scripts');
      
    } catch (error) {
      this.log('Error initializing container:', error);
    }
  }

  /** The config of a second read. Starts and changes nothing here. */
  async readRemoteConfigAgain(): Promise<SdkRemoteConfig | undefined> {
    return this.disposed ? undefined : (await this.readConfiguration())?.config;
  }

  /**
   * The SDK runtime config delivered by /container-scripts, or undefined if the
   * response omitted it. The SDK merges this under explicit init() options.
   */
  getRemoteConfig(): SdkRemoteConfig | undefined {
    return this.remoteConfig;
  }

  /**
   * Load scripts by trigger type
   */
  private loadScriptsByTrigger(trigger: string): void {
    if (!this.forwardingAllowed()) return;
    // consent_tools: custom scripts follow the marketing rule (key `custom_scripts`);
    // held triggers run when releaseHeldDestinations() finds the rule met.
    if (!this.gateOpen(CUSTOM_SCRIPTS_CONSENT_KEY)) {
      this.deferredScriptTriggers.add(trigger);
      return;
    }
    const scriptsToLoad = this.scripts.filter(script => 
      script.enabled && 
      script.trigger === trigger &&
      this.shouldLoadScript(script)
    );
    
    scriptsToLoad.forEach(script => this.loadScript(script));
  }

  /**
   * Check if script should be loaded based on frequency and conditions
   */
  private shouldLoadScript(script: ContainerScript): boolean {
    // Check frequency
    if (script.frequency === 'once_per_page' && this.loadedScripts.has(script.id)) {
      return false;
    }
    
    if (script.frequency === 'once_per_session' && this.sessionLoadedScripts.has(script.id)) {
      return false;
    }
    
    // Check conditions
    if (script.conditions && script.conditions.length > 0) {
      return this.evaluateConditions(script.conditions);
    }
    
    return true;
  }

  /**
   * Evaluate script conditions
   */
  private evaluateConditions(conditions: any[]): boolean {
    return conditions.every(condition => {
      try {
        const { type, operator, value } = condition;
        
        switch (type) {
          case 'url_path':
            return this.evaluateStringCondition(window.location.pathname, operator, value);
          case 'url_host':
            return this.evaluateStringCondition(window.location.hostname, operator, value);
          case 'url_parameter':
            const params = new URLSearchParams(window.location.search);
            return this.evaluateStringCondition(params.get(condition.parameter) || '', operator, value);
          case 'referrer':
            return this.evaluateStringCondition(document.referrer, operator, value);
          case 'device_type':
            const isMobile = /Mobile|Android|iPhone|iPad/i.test(navigator.userAgent);
            return this.evaluateStringCondition(isMobile ? 'mobile' : 'desktop', operator, value);
          default:
            return true;
        }
      } catch {
        return false;
      }
    });
  }

  /**
   * Evaluate string condition
   */
  private evaluateStringCondition(actual: string, operator: string, expected: string): boolean {
    switch (operator) {
      case 'equals':
        return actual === expected;
      case 'not_equals':
        return actual !== expected;
      case 'contains':
        return actual.includes(expected);
      case 'not_contains':
        return !actual.includes(expected);
      case 'starts_with':
        return actual.startsWith(expected);
      case 'ends_with':
        return actual.endsWith(expected);
      case 'matches_regex':
        try {
          return new RegExp(expected).test(actual);
        } catch {
          return false;
        }
      default:
        return false;
    }
  }

  /**
   * Load a single script
   */
  private loadScript(script: ContainerScript): void {
    try {
      switch (script.type) {
        case 'inline':
          this.loadInlineScript(script);
          break;
        case 'external':
          this.loadExternalScript(script);
          break;
        case 'pixel':
          this.loadPixel(script);
          break;
      }
      
      // Mark as loaded
      this.loadedScripts.add(script.id);
      
      // Update session scripts if needed
      if (script.frequency === 'once_per_session') {
        this.sessionLoadedScripts.add(script.id);
        storage.set('dl_session_scripts', Array.from(this.sessionLoadedScripts));
      }
      
      this.log('Loaded script:', script.name);
      
    } catch (error) {
      this.log('Error loading script:', script.name, error);
    }
  }

  /**
   * Load inline JavaScript in sandboxed iframe
   * SECURITY: User-provided scripts run in isolated context to prevent XSS
   * FIXED (ISSUE-02): Added cleanup mechanism to prevent memory leaks
   */
  private loadInlineScript(script: ContainerScript): void {
    // SECURITY FIX: Run in sandboxed iframe instead of main page context
    // This prevents access to parent window, cookies, and localStorage

    const iframe = document.createElement('iframe');
    iframe.style.display = 'none';
    iframe.setAttribute('sandbox', 'allow-scripts'); // Minimal permissions
    iframe.dataset.datalyrScript = script.id;

    // FIXED (ISSUE-02): Track iframe for cleanup
    this.sandboxedIframes.push(iframe);

    // Create isolated script context with completion signal
    const iframeDoc = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="UTF-8">
        </head>
        <body>
          <script>
            // User-provided script runs here in isolation
            try {
              ${script.content}
            } catch (error) {
              console.error('[Datalyr Container] Script execution error:', error);
            }

            // FIXED (ISSUE-02): Signal completion for cleanup
            // Scripts have 5 seconds to execute before iframe is removed
            setTimeout(function() {
              try {
                parent.postMessage({ type: 'datalyr_script_complete', scriptId: '${script.id}' }, '*');
              } catch (e) {
                // Ignore postMessage errors from sandbox
              }
            }, 5000);
          </script>
        </body>
      </html>
    `;

    document.body.appendChild(iframe);

    // Write content to iframe (safe because sandbox prevents parent access)
    if (iframe.contentDocument) {
      iframe.contentDocument.open();
      iframe.contentDocument.write(iframeDoc);
      iframe.contentDocument.close();
    }

    // FIXED (ISSUE-02): Remove iframe after execution (30 seconds max as fallback)
    // If script completes in 5s, postMessage will trigger early cleanup
    const timeoutId = window.setTimeout(() => {
      this.cleanupIframe(iframe);
    }, 30000);

    // Store timeout ID for cleanup
    this.iframeCleanupTimeouts.set(iframe, timeoutId);

    this.log('Loaded inline script in sandbox:', script.id);
  }

  /**
   * Clean up a sandboxed iframe
   * FIXED (ISSUE-02): Prevents memory leaks from iframe accumulation
   */
  private cleanupIframe(iframe: HTMLIFrameElement): void {
    try {
      // FIXED (ISSUE-02): Clear pending timeout to prevent duplicate cleanup
      const timeoutId = this.iframeCleanupTimeouts.get(iframe);
      if (timeoutId) {
        clearTimeout(timeoutId);
        this.iframeCleanupTimeouts.delete(iframe);
      }

      // Remove from tracking array
      const index = this.sandboxedIframes.indexOf(iframe);
      if (index > -1) {
        this.sandboxedIframes.splice(index, 1);
      }

      // Remove from DOM
      if (iframe.parentNode) {
        iframe.parentNode.removeChild(iframe);
        this.log('Cleaned up sandboxed iframe:', iframe.dataset.datalyrScript);
      }
    } catch (error) {
      this.log('Error cleaning up iframe:', error);
    }
  }

  /**
   * Clean up all sandboxed iframes
   * FIXED (ISSUE-02): Called on SDK destroy to prevent memory leaks
   */
  public cleanupAllIframes(): void {
    // Cancel pending policy decisions as well as sandboxed scripts.
    this.disposed = true;
    // Release events waiting for a Shopify app tag; they are not sent.
    Array.from(this.companionWaits.keys()).forEach((key) => this.finishCompanionWait(key, null));
    // Clean up all iframes
    const iframes = [...this.sandboxedIframes]; // Copy array since we're modifying it
    iframes.forEach(iframe => this.cleanupIframe(iframe));

    // FIXED (ISSUE-02): Remove message listener to prevent memory leak
    if (this.messageHandler) {
      window.removeEventListener('message', this.messageHandler);
      this.messageHandler = null;
    }

    // Clear any remaining timeouts
    this.iframeCleanupTimeouts.forEach(timeoutId => clearTimeout(timeoutId));
    this.iframeCleanupTimeouts.clear();

    this.log(`Cleaned up ${iframes.length} sandboxed iframes`);
  }

  /**
   * Load external JavaScript with SRI validation
   * SECURITY: SRI is REQUIRED for external scripts
   */
  private loadExternalScript(script: ContainerScript): void {
    // Validate URL before loading
    if (!this.isValidScriptUrl(script.content)) {
      this.log('Blocked invalid script URL:', script.content);
      return;
    }

    // SECURITY FIX: Require SRI (Subresource Integrity) for external scripts
    if (!script.settings?.integrity) {
      console.error(
        `[Datalyr Container] SECURITY: External script "${script.id}" blocked - missing SRI hash.\n` +
        `All external scripts MUST include an integrity hash to prevent CDN compromise attacks.\n` +
        `Generate SRI hash at: https://www.srihash.org/\n` +
        `Example: { integrity: "sha384-..." }`
      );
      return;
    }

    const scriptElement = document.createElement('script');
    scriptElement.src = script.content;
    scriptElement.dataset.datalyrScript = script.id;

    // Apply settings
    if (script.settings) {
      scriptElement.integrity = script.settings.integrity; // REQUIRED
      scriptElement.crossOrigin = script.settings.crossorigin || 'anonymous'; // Required for SRI

      if (script.settings.async !== false) scriptElement.async = true;
      if (script.settings.defer) scriptElement.defer = true;
    } else {
      // This should never happen now that integrity is required
      scriptElement.async = true;
    }

    document.head.appendChild(scriptElement);
  }

  /**
   * Load tracking pixel
   */
  private loadPixel(script: ContainerScript): void {
    const img = new Image();
    img.src = script.content;
    img.style.display = 'none';
    img.dataset.datalyrPixel = script.id;
    document.body.appendChild(img);
  }

  /** Initialize configured third-party pixels in the merchant's page context. */
  private async initializePixels(only?: Set<string>): Promise<void> {
    if (!this.pixels || !this.forwardingAllowed()) return;

    // Shopify's own apps may already run these tags for the same ids.
    const shopifyPixels = await this.readShopifyAppPixels();
    if (!this.pixels || !this.forwardingAllowed()) return;

    // Initialize Meta Pixel
    if (this.pixels.meta?.enabled && this.pixels.meta.pixel_id && this.initAllowed('meta', only)) {
      const pixelId = String(this.pixels.meta.pixel_id);
      if (shopifyPageConfiguresFacebookAppPixel(pixelId, undefined, shopifyPixels)
        || shopifyFacebookAppPixelRunning((window as any).fbq, pixelId)) {
        // Loading fbevents, init or our own PageView would double-count; events
        // are mirrored through the app's fbq instead (see trackToPixels).
        this.companion.meta = true;
        this.log('Meta Pixel companion mode: Shopify Facebook & Instagram app runs pixel', pixelId);
      } else {
        await this.initializeMetaPixel(this.pixels.meta);
      }
    }

    if (!this.forwardingAllowed()) return;
    // Initialize Google Tag
    if (this.pixels.google?.enabled && this.pixels.google.tag_id && this.initAllowed('google', only)) {
      if (shopifyPageConfiguresGoogleAppTag(String(this.pixels.google.tag_id), undefined, shopifyPixels)) {
        // No gtag.js load and no config (config sends page_view); events are
        // mirrored with send_to through the app's gtag.
        this.companion.google = true;
        this.log('Google Tag companion mode: Shopify Google & YouTube app runs tag', this.pixels.google.tag_id);
      } else {
        this.initializeGoogleTag(this.pixels.google);
      }
    }

    // Initialize TikTok Pixel
    if (this.pixels.tiktok?.enabled && this.pixels.tiktok.pixel_id && this.initAllowed('tiktok', only)) {
      if (shopifyPageConfiguresTikTokAppPixel(String(this.pixels.tiktok.pixel_id), undefined, shopifyPixels)) {
        // No ttq.load / ttq.page(); the app sends the page view from its worker.
        this.companion.tiktok = true;
        this.log('TikTok Pixel companion mode: Shopify TikTok app runs pixel', this.pixels.tiktok.pixel_id);
      } else {
        this.initializeTikTokPixel(this.pixels.tiktok);
      }
    }

    // The Whop Pixel needs only the merchant's public company ID. Loading it
    // here lets Whop link this external-site visitor to a later hosted or
    // embedded Whop checkout without a Datalyr visitor_id in checkout metadata.
    if (this.pixels.whop?.enabled && this.pixels.whop.company_id && this.initAllowed('whop', only)) {
      // browser_bot_drop: the Whop pixel counts a visit on load; not for a dropped bot.
      if (!this.isDroppedBot()) this.initializeWhopPixel(this.pixels.whop);
    }

    // AppLovin lives in the lazily loaded destination pixels module and decides
    // on its own clock (it may wait for the page's HTML to see another
    // install), so the other pixels are not held for it.
    if (this.pixels.applovin?.enabled === true && this.pixels.applovin.event_key && this.initAllowed('applovin', only)) {
      this.startDestinationPixel('applovin', this.pixels.applovin);
    }
    // The X Pixel: same module, same gates; twq('config') sends X's page view.
    if (this.pixels.x?.enabled === true && this.pixels.x.pixel_id && this.initAllowed('x', only)) {
      this.startDestinationPixel('x', this.pixels.x);
    }
    // The LinkedIn Insight Tag: same module, same gates; insight.min.js counts LinkedIn's page view.
    if (this.pixels.linkedin?.enabled === true && this.pixels.linkedin.partner_id && this.initAllowed('linkedin', only)) {
      this.startDestinationPixel('linkedin', this.pixels.linkedin);
    }
    // The Snap Pixel: same module, same gates; no page view on load (a mapped one carries its dedup id).
    if (this.pixels.snapchat?.enabled === true && this.pixels.snapchat.pixel_id && this.initAllowed('snapchat', only)) {
      this.startDestinationPixel('snapchat', this.pixels.snapchat);
    }
    // The Pinterest Tag: same module, same gates; pintrk('page') is its init ping.
    if (this.pixels.pinterest?.enabled === true && this.pixels.pinterest.tag_id && this.initAllowed('pinterest', only)) {
      this.startDestinationPixel('pinterest', this.pixels.pinterest);
    }
    // The Reddit Pixel: same module, same gates; its own PageVisit only when ingest says 'auto'.
    if (this.pixels.reddit?.enabled === true && this.pixels.reddit.pixel_id && this.initAllowed('reddit', only)) {
      this.startDestinationPixel('reddit', this.pixels.reddit);
    }
    // The Microsoft UET tag: same module, same gates; push('pageLoad') counts the page view.
    if (this.pixels.microsoft?.enabled === true && this.pixels.microsoft.tag_id && this.initAllowed('microsoft', only)) {
      this.startDestinationPixel('microsoft', this.pixels.microsoft);
    }
  }

  /** consent_tools: a destination's consent rule (no gate = met). Never throws. */
  private gateOpen(destination: string): boolean {
    if (!this.destinationGate) return true;
    try { return this.destinationGate(destination) === true; } catch { return false; }
  }

  /**
   * Whether initializePixels may load this destination now. `only` (a release of
   * held destinations) limits the run to those keys. A destination whose consent
   * rule is not met is remembered and loaded by releaseHeldDestinations().
   */
  private initAllowed(destination: string, only?: Set<string>): boolean {
    if (only && !only.has(destination)) return false;
    if (!this.gateOpen(destination)) {
      this.deferredInits.add(destination);
      return false;
    }
    return true;
  }

  /** Keep an event for destinations whose rule is not met yet (capped per destination). */
  private holdEvent(destinations: string[], event: HeldPixelEvent['event']): void {
    const now = Date.now();
    this.heldEvents = this.dropExpired(this.heldEvents.filter((held) => held.destinations.size > 0), now);
    const room = destinations.filter((key) =>
      this.heldEvents.filter((held) => held.destinations.has(key)).length < MAX_HELD_EVENTS_PER_DESTINATION);
    for (const key of destinations) this.countSend(key, room.includes(key) ? 'held_consent' : 'filtered');
    if (room.length === 0) return;
    this.heldEvents.push({ at: now, destinations: new Set(room), event });
    this.log('Pixel event held for consent:', event.name, room);
  }

  /**
   * consent_tools: the consent picture changed. Load each destination whose
   * rule is now met and that waited, then send it the events it was held from,
   * in order. Events older than the hold limit are dropped. Serialised: a
   * second call runs after the first finishes. No gate = nothing to do.
   */
  releaseHeldDestinations(): Promise<void> {
    if (!this.destinationGate) return Promise.resolve();
    this.releasing = this.releasing.then(() => this.runRelease()).catch(() => undefined);
    return this.releasing;
  }

  private async runRelease(): Promise<void> {
    if (this.disposed || !this.forwardingAllowed()) return;
    const ready = [...this.deferredInits].filter((key) => this.gateOpen(key));
    if (ready.length > 0 && this.pixels) {
      // Still listed as deferred while loading, so an event arriving meanwhile is
      // held (and sent after the load) instead of reaching a pixel not yet set up.
      await this.initializePixels(new Set(ready));
      for (const key of ready) if (this.gateOpen(key)) this.deferredInits.delete(key);
    }
    if (this.deferredScriptTriggers.size > 0 && this.gateOpen(CUSTOM_SCRIPTS_CONSENT_KEY)) {
      const triggers = [...this.deferredScriptTriggers];
      this.deferredScriptTriggers.clear();
      for (const trigger of triggers) this.loadScriptsByTrigger(trigger);
    }
    this.heldEvents = this.dropExpired(this.heldEvents, Date.now());
    for (const held of [...this.heldEvents]) {
      const open = [...held.destinations].filter((key) => this.gateOpen(key));
      if (open.length === 0) continue;
      for (const key of open) held.destinations.delete(key);
      if (held.destinations.size === 0) this.heldEvents = this.heldEvents.filter((h) => h !== held);
      const { name, properties, eventId, options } = held.event;
      await this.trackToPixels(name, properties, eventId, { ...options, only: open }).catch(() => []);
    }
  }

  /**
   * consent_tools switched off: held events are dropped, never sent (they were
   * captured under the banner's rules). Destinations and custom scripts still
   * waiting load on the next releaseHeldDestinations() under today's gates.
   */
  dropHeldEvents(): void {
    for (const held of this.heldEvents) for (const key of held.destinations) this.countSend(key, 'filtered');
    this.heldEvents = [];
  }

  /** Held events past the age limit leave the hold (counted as filtered). */
  private dropExpired(events: HeldPixelEvent[], now: number): HeldPixelEvent[] {
    return events.filter((held) => {
      if (now - held.at <= HELD_EVENT_MAX_AGE_MS) return true;
      for (const key of held.destinations) this.countSend(key, 'filtered');
      return false;
    });
  }

  /** browser_bot_drop: this visitor's events are dropped (never throws; false when unset). */
  private isDroppedBot(): boolean {
    try { return this.droppedBot?.() === true; } catch { return false; }
  }

  /** browser_send_log hook; never throws. */
  private countSend(destination: string, kind: SendLogKind, n = 1): void {
    try { this.onSendLog?.(destination, kind, n); } catch { /* counting only */ }
  }

  /** Destinations currently waiting for consent (for tests and the send log). */
  heldDestinations(): { deferred: string[]; events: Record<string, number> } {
    const events: Record<string, number> = {};
    for (const held of this.heldEvents) for (const key of held.destinations) events[key] = (events[key] || 0) + 1;
    return { deferred: [...this.deferredInits], events };
  }

  /** Marketing consent (the container gate) and no DNT / GPC / US opt-out. */
  private destinationAllowed(): boolean {
    return this.forwardingAllowed() && !destinationPrivacyOptOut();
  }

  /**
   * One platform's load decision, once per page. The module is fetched only
   * here, i.e. only for a site whose config names one of its platforms and
   * only for a visitor the gate allows. A decision taken while consent was
   * missing ('retry') is dropped so a later event decides again.
   */
  private startDestinationPixel(platform: DestinationPixelPlatform, config: unknown): Promise<PixelLoadStatus> {
    const existing = this.destinationLoads.get(platform);
    if (existing) return existing;
    if (!this.destinationAllowed()) return Promise.resolve('retry');
    // browser_bot_drop: these pixels count a page view on load; not for a dropped bot.
    if (this.isDroppedBot()) return Promise.resolve('blocked');
    const decision = (async (): Promise<PixelLoadStatus> => {
      const module = await this.destinationPixels.get();
      if (!module) return 'blocked';
      if (!this.destinationAllowed()) return 'retry';
      return module.load(platform, config, {
        readShopifyPixels: () => readShopifyWebPixelsConfig(),
        allowed: () => this.destinationAllowed(),
        log: (...args: unknown[]) => this.log(...args),
      });
    })().catch((error): PixelLoadStatus => {
      this.log(`Error loading the ${platform} pixel:`, error);
      return 'blocked';
    }).then((status) => {
      if (status === 'retry' && this.destinationLoads.get(platform) === decision) this.destinationLoads.delete(platform);
      return status;
    });
    this.destinationLoads.set(platform, decision);
    return decision;
  }

  /** A platform's load decision on this page, if one was started. */
  destinationPixelStatus(platform: DestinationPixelPlatform): Promise<PixelLoadStatus> | undefined {
    return this.destinationLoads.get(platform);
  }

  /** Send one event through a destination pixel the Container loaded itself. */
  private async trackToDestinationPixel(platform: DestinationPixelPlatform, config: unknown, eventName: string,
    properties: Record<string, unknown>, eventId: string | undefined,
    extra: { landing?: boolean; ids?: Record<string, string | number>; data?: Record<string, unknown> }): Promise<boolean> {
    const status = await this.startDestinationPixel(platform, config);
    if (status !== 'loaded' || !this.destinationAllowed()) return false;
    const module = await this.destinationPixels.get();
    if (!module) return false;
    return module.track(platform, config, {
      name: eventName, properties, eventId, email: this.getIdentity?.()?.email ?? null,
      landing: extra.landing === true, ids: extra.ids, data: extra.data,
    }, { allowed: () => this.destinationAllowed(), log: (...args: unknown[]) => this.log(...args) });
  }

  /** Initialize Whop's official first-party attribution pixel. */
  private initializeWhopPixel(config: { company_id: string }): void {
    try {
      const host = window as any;
      if (!host.whop) {
        const queue: any = host.whop = {
          q: [],
          t: Date.now(),
          s: [],
          o: 'https://t.whop.tw',
          track: function(...args: any[]) {
            queue.q.push([Date.now(), ...args]);
          },
          setScope: function(...args: any[]) {
            queue.s = args.filter((value: unknown) => typeof value === 'string');
            queue.q.push([Date.now(), 'setScope', ...queue.s]);
          },
          scope: function(...scope: any[]) {
            return {
              track: function(...args: any[]) {
                queue.q.push([Date.now(), ...args, { __scope: scope }]);
              },
            };
          },
        };
        const script = document.createElement('script');
        script.async = true;
        script.src = 'https://t.whop.tw/s.js';
        const firstScript = document.getElementsByTagName('script')[0];
        firstScript?.parentNode?.insertBefore(script, firstScript);
        if (!firstScript) document.head.appendChild(script);
      }

      if (typeof host.whop?.setScope !== 'function') {
        throw new Error('Existing window.whop does not expose setScope');
      }
      host.whop.setScope(config.company_id);
      this.log('Whop Pixel initialized:', config.company_id);
    } catch (error) {
      this.log('Error initializing Whop Pixel:', error);
    }
  }

  /**
   * Initialize Meta (Facebook) Pixel
   *
   * Async because we resolve SHA-256 hashes for advanced matching (Meta's
   * `external_id` / `em`) before calling fbq('init'). Aligning the hashes the
   * browser Pixel sends with what CAPI sends (meta.js shovels user_id /
   * visitor_id / anonymous_id into external_id[], and `em` is sha256 of the
   * lowercased email) is the dedup-quality lift the CAPI side can't fix alone.
   */
  private async initializeMetaPixel(config: any): Promise<void> {
    try {
      const pixelId = String(config.pixel_id);
      // Build advanced-matching object. Skipped silently if Web Crypto isn't
      // available — Pixel still initializes, just without advanced matching.
      // Anonymous_id is stable across the session and always present, so we
      // never need to re-init on identify(): CAPI carries both anonymous_id
      // AND user_id in its external_id[] array, so either side matching one
      // hash slot is enough to dedupe.
      const advancedMatching: Record<string, string> = {};
      const identity = this.getIdentity?.();
      if (identity?.externalId) {
        const hash = await sha256Hex(String(identity.externalId));
        if (hash) advancedMatching.external_id = hash;
      }
      if (identity?.email) {
        const hash = await sha256Hex(String(identity.email).toLowerCase().trim());
        if (hash) advancedMatching.em = hash;
      }

      if (!this.forwardingAllowed()) return;
      // A pixel someone else (theme code, a tag manager) already initialized is
      // theirs as much as ours: leave its broadcast behaviour alone.
      const initializedByOthers = fbqHasPixel((window as any).fbq, pixelId);
      const createsFbq = !(window as any).fbq;
      // Load Meta Pixel script
      (function(f: any, b: any, e: any, v: any, n?: any, t?: any, s?: any) {
        if (f.fbq) return;
        n = f.fbq = function() {
          n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments);
        };
        if (!f._fbq) f._fbq = n;
        n.push = n;
        n.loaded = !0;
        n.version = '2.0';
        n.queue = [];
        t = b.createElement(e);
        t.async = !0;
        t.src = v;
        s = b.getElementsByTagName(e)[0];
        s.parentNode.insertBefore(t, s);
      })(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');

      // An fbq the page made itself is left alone.
      if (this.tracksSpa?.()) {
        try {
          if (createsFbq) takeOverMetaPageViews((window as any).fbq);
          (window as any).fbq[SPA_STATE]?.own.push(pixelId);
        } catch { /* a locked fbq: the pixel still starts, Meta keeps its own page views */ }
      }

      // Turn off Meta's automatic event detection (button clicks, page
      // metadata) for this pixel. Those browser events carry no eventID, so
      // they can never dedupe against CAPI. Must be queued BEFORE init.
      (window as any).fbq('set', 'autoConfig', false, pixelId);

      // Initialize pixel only — do NOT fire PageView here. The SDK's own pageview
      // tracking (track('pageview')) routes through trackToPixels and fires a single
      // mapped PageView with a shared eventID. Firing it again here produced TWO
      // PageViews per load (one un-deduped). Note: if the host app disables pageview
      // tracking entirely, no PageView is sent — which is the correct outcome.
      if (Object.keys(advancedMatching).length > 0) {
        (window as any).fbq('init', pixelId, advancedMatching);
        this.log('Meta Pixel initialized with advanced matching:', pixelId, Object.keys(advancedMatching));
      } else {
        (window as any).fbq('init', pixelId);
        this.log('Meta Pixel initialized (no advanced matching):', pixelId);
      }

      // fbevents sends a plain fbq('track') — and a Shopify app's
      // trackShopify — to EVERY pixel initialized on window.fbq, skipping only
      // pixels marked trackSingleOnly (accepted only after init). Mark ours only
      // where another pixel shares this fbq: a Shopify Facebook & Instagram app
      // running a different pixel id. Set everywhere, it also silenced a merchant's
      // own tag for this pixel when GTM or a plugin inits it after us (fbevents
      // ignores the duplicate init, so the flag stays). Our own events always go
      // out with trackSingle.
      if (!initializedByOthers && shopifyPageConfiguresOtherFacebookAppPixel(pixelId)) {
        (window as any).fbq('set', 'trackSingleOnly', true, pixelId);
      }
    } catch (error) {
      this.log('Error initializing Meta Pixel:', error);
    }
  }

  /**
   * Shopify web pixel config for this page. On a Shopify storefront whose HTML
   * is still parsing (a synchronous install placed above Shopify's header
   * scripts), wait briefly so the config script has been parsed.
   */
  private async readShopifyAppPixels(): Promise<ShopifyWebPixelEntry[]> {
    const entries = readShopifyWebPixelsConfig();
    if (entries.length > 0 || typeof document === 'undefined' || document.readyState !== 'loading') return entries;
    if (!this.isShopifyStorefront()) return entries;
    await waitForDomContentLoaded(COMPANION_DOM_WAIT_MS);
    return readShopifyWebPixelsConfig();
  }

  /** data-platform="shopify", or a Shopify storefront reached by a plain snippet. */
  private isShopifyStorefront(): boolean {
    if (this.platform === 'shopify') return true;
    try { return Boolean((window as any).Shopify); } catch { return false; }
  }

  /** True when the Meta pixel is owned by Shopify's Facebook & Instagram app on this page. */
  isMetaCompanionMode(): boolean {
    return this.companion.meta;
  }

  /** Which platforms run in companion mode (Shopify's own app owns the tag). */
  getCompanionModes(): { meta: boolean; google: boolean; tiktok: boolean } {
    return { ...this.companion };
  }

  /**
   * Resolve `probe()` once it returns a value, or null after COMPANION_WAIT_MS.
   * Waiting events for one platform share one poller.
   */
  private awaitCompanion<T>(key: string, probe: () => T | null): Promise<T | null> {
    const now = probe();
    if (now) return Promise.resolve(now);
    const existing = this.companionWaits.get(key);
    if (existing) return existing.promise;
    let ticks = 0;
    const maxTicks = Math.ceil(COMPANION_WAIT_MS / COMPANION_POLL_MS);
    let resolve!: (value: any) => void;
    const promise = new Promise<T | null>((done) => { resolve = done; });
    const timer = setInterval(() => {
      ticks++;
      const value = this.disposed ? null : probe();
      if (value || this.disposed || ticks >= maxTicks) this.finishCompanionWait(key, value);
    }, COMPANION_POLL_MS);
    this.companionWaits.set(key, { promise, resolve, timer });
    return promise;
  }

  private finishCompanionWait(key: string, value: any): void {
    const wait = this.companionWaits.get(key);
    if (!wait) return;
    clearInterval(wait.timer);
    this.companionWaits.delete(key);
    wait.resolve(value);
  }

  /**
   * Companion mode: deliver one event to our id through the Shopify app's tag.
   *
   * - The page event is never sent: the app already sends it for this id.
   * - Delivery is single-destination (fbq trackSingle, gtag send_to): the
   *   app's tag may carry other ids that never get our server copy.
   * - When the app's tag (or its setup of our id) is not there yet, wait a
   *   bounded time rather than drop: the app loads after page load, so an
   *   event tracked early would otherwise never get a browser copy. After the
   *   wait the browser copy is skipped; the server event is unaffected. A late
   *   browser copy is harmless: it carries our event id.
   * - The workspace policy was re-read before the wait; consent is re-checked
   *   after it.
   */
  private async mirrorToCompanion<T>(
    key: string,
    probe: () => T | null,
    send: (tag: T) => void,
  ): Promise<boolean> {
    if (this.companionPending >= COMPANION_MAX_PENDING) return false;
    this.companionPending++;
    let tag: T | null;
    try {
      tag = await this.awaitCompanion(key, probe);
    } finally {
      this.companionPending--;
    }
    if (!tag || !this.forwardingAllowed()) {
      if (!tag) this.log(`${key} companion mode: app tag not ready; browser copy skipped`);
      return false;
    }
    try {
      send(tag);
      return true;
    } catch (error) {
      this.log(`Error mirroring event to the Shopify ${key} app tag:`, error);
      return false;
    }
  }

  /**
   * Initialize Google Tag
   */
  private initializeGoogleTag(config: any): void {
    try {
      // Load Google Tag script
      const googleSrc = `https://www.googletagmanager.com/gtag/js?id=${config.tag_id}`;
      // google_tag_gateway: through the customer's own domain (/gtg/<ID>/?id=<ID>) when
      // dl.js came from it, falling back once to googletagmanager.com. Off = as before.
      const gatewaySrc = googleTagGatewayUrl(config.tag_id);
      if (gatewaySrc) {
        // Falls back once when the gateway errors or answers with something that is
        // not gtag.js (no Google tag registered). Never on a timer (no double load).
        const host = window as any;
        const before = !!host.google_tag_manager;
        const tagId = String(config.tag_id).trim().toUpperCase();
        appendScriptWithFallback(gatewaySrc, googleSrc, (s) => { s.async = true; }, {
          verify: () => {
            const gtm = host.google_tag_manager;
            return !!gtm && (gtm[tagId] !== undefined || !before);
          },
        }, document.head);
      } else {
        const script = document.createElement('script');
        script.async = true;
        script.src = googleSrc;
        document.head.appendChild(script);
      }
      
      // Initialize gtag
      (window as any).dataLayer = (window as any).dataLayer || [];
      // gtag.js processes only `arguments` objects on the dataLayer (a plain
      // Array is ignored), so push `arguments` exactly as Google's snippet does.
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      function gtag(..._args: any[]) {
        // eslint-disable-next-line prefer-rest-params
        (window as any).dataLayer.push(arguments);
      }
      (window as any).gtag = gtag;
      gtag('js', new Date());
      gtag('config', config.tag_id, {
        allow_enhanced_conversions: config.enhanced_conversions !== false,
        // browser_bot_drop: no automatic page_view for a dropped bot (key absent otherwise).
        ...(this.isDroppedBot() ? { send_page_view: false } : {}),
      });
      // Google Ads accounts the browser conversions report to (only with
      // `conversions` in the config, and never for a DNT / GPC / US opt-out
      // visitor): each needs its own config on the page. No page_view to it.
      if (!destinationPrivacyOptOut()) {
        for (const account of googleConversionAccounts(config.conversions)) {
          if (account !== config.tag_id) {
            gtag('config', account, { allow_enhanced_conversions: config.enhanced_conversions !== false, send_page_view: false });
          }
        }
      }
      
      this.log('Google Tag initialized:', config.tag_id);
    } catch (error) {
      this.log('Error initializing Google Tag:', error);
    }
  }

  /**
   * Initialize TikTok Pixel
   */
  private initializeTikTokPixel(config: any): void {
    try {
      // Load TikTok Pixel script
      (function(w: any, _d: any, t: any) {
        w.TiktokAnalyticsObject = t;
        var ttq = w[t] = w[t] || [];
        ttq.methods = ['page', 'track', 'identify', 'instances', 'debug', 'on', 'off', 'once', 'ready', 'alias', 'group', 'enableCookie', 'disableCookie'];
        ttq.setAndDefer = function(t: any, e: any) {
          t[e] = function() {
            t.push([e].concat(Array.prototype.slice.call(arguments, 0)));
          };
        };
        for (var i = 0; i < ttq.methods.length; i++) ttq.setAndDefer(ttq, ttq.methods[i]);
        ttq.instance = function(t: any) {
          for (var e = ttq._i[t] || [], n = 0; n < ttq.methods.length; n++) ttq.setAndDefer(e, ttq.methods[n]);
          return e;
        };
        ttq.load = function(e: any, n?: any) {
          var i = 'https://analytics.tiktok.com/i18n/pixel/events.js';
          ttq._i = ttq._i || {};
          ttq._i[e] = [];
          ttq._o = ttq._o || {};
          ttq._o[e] = n || {};
          var o = document.createElement('script');
          o.type = 'text/javascript';
          o.async = true;
          o.src = i + '?sdkid=' + e + '&lib=' + t;
          var a = document.getElementsByTagName('script')[0];
          a.parentNode?.insertBefore(o, a);
        };
      })(window, document, 'ttq');
      
      // Initialize pixel
      (window as any).ttq.load(config.pixel_id);
      // browser_bot_drop: no TikTok page view for a dropped bot.
      if (!this.isDroppedBot()) (window as any).ttq.page();
      
      this.log('TikTok Pixel initialized:', config.pixel_id);
    } catch (error) {
      this.log('Error initializing TikTok Pixel:', error);
    }
  }

  /**
   * Whether the Meta Pixel is configured AND loaded (fbq present) — i.e. a Purchase
   * co-fire via trackToPixels() would actually reach Meta rather than silently no-op.
   * Used by the CC purchase-pixel dedup so its once-per-order guard isn't burned before
   * the pixel is live.
   */
  hasMetaPixel(): boolean {
    return !!(this.pixels?.meta?.enabled && (window as any).fbq);
  }

  /**
   * Track event to all initialized pixels
   */
  async trackToPixels(eventName: string, properties: any = {}, eventId?: string,
    options: {
      /** The landing page view of this page load (claimLandingPageView). */
      landing?: boolean;
      /** false: Meta / Google / TikTok / Whop only (a pixel-only co-fire no server sender mirrors). */
      destinationPixels?: boolean;
      /** The server copy's event_data (super properties + properties), for the destination pixels. */
      data?: Record<string, unknown>;
      /** Internal (consent_tools release): send to these destination keys only. */
      only?: string[];
    } = {}): Promise<string[]> {
    if (!this.forwardingAllowed() || eventName.startsWith('$')) return [];
    // browser_bot_drop: no pixel event (PageView included) for a dropped bot.
    if (this.isDroppedBot()) return [];
    // Snapshot before awaiting: caller mutations must not change the queued event.
    const sanitizedEventName = this.sanitizeEventName(eventName);
    const sanitizedProperties = this.sanitizeProperties(properties);
    // The destination pixels read value, currency and dedup ids from the data
    // the server copy carries, as JSON and NOT display-sanitised: sanitising
    // could alter an order id or turn "EUR<br>" into a valid "EUR".
    const destinationData = jsonSnapshot(options.data ?? properties);
    const ids = pixelIdFields(destinationData);
    const destinationProperties = options.data ? this.sanitizeProperties(destinationData) : sanitizedProperties;
    // An event tracked while init() is still running (e.g. the pageview released
    // when Shopify consent resolves right after the container was created) is
    // forwarded once the pixels are initialized instead of being dropped.
    if (this.initPromise && !this.initialized) {
      await this.initPromise;
      // The config that just arrived can turn browser_bot_drop on.
      if (!this.forwardingAllowed() || this.isDroppedBot()) return [];
    }
    const initialized = this.pixels;
    if (!initialized) return [];
    // Authorization is request-scoped, never a positive cached decision. Do not
    // execute newly returned scripts or initialize a new destination here.
    const pixels: PixelConfig = { whop: initialized.whop };
    const platforms = ['meta', 'google', 'tiktok', 'applovin', 'x', 'linkedin', 'snapchat', 'pinterest', 'reddit', 'microsoft'] as const;
    if (platforms.some(platform => initialized[platform]?.enabled === true)) {
      try {
        const data = await this.readConfiguration('pixel_forwarding');
        if (!this.forwardingAllowed()) return [];
        for (const platform of platforms) {
          const prior = initialized[platform];
          const current = data?.pixels?.[platform];
          const id = platform === 'google' ? 'tag_id' : platform === 'applovin' ? 'event_key'
            : platform === 'linkedin' ? 'partner_id' : (platform === 'pinterest' || platform === 'microsoft') ? 'tag_id' : 'pixel_id';
          if (prior?.enabled === true && current?.enabled === true
            && typeof current[id] === 'string' && current[id].length > 0
            && current[id] === (prior as any)[id]) {
            (pixels as any)[platform] = current;
          }
        }
      } catch {
        this.log('Pixel forwarding withheld: current policy unavailable');
        return [];
      }
    }
    if (!this.forwardingAllowed()) return [];
    // consent_tools: a destination whose consent rule is not met is held, not
    // dropped (releaseHeldDestinations sends it later). Every configured key
    // counts, so destinations added later are gated without a change here.
    if (this.destinationGate || options.only) {
      const held: string[] = [];
      for (const key of Object.keys(pixels)) {
        if ((pixels as any)[key]?.enabled !== true) continue;
        if (options.only && !options.only.includes(key)) { delete (pixels as any)[key]; continue; }
        // Not loaded yet (its rule was not met at load): held until the release loads it first.
        if (!this.gateOpen(key) || this.deferredInits.has(key)) { held.push(key); delete (pixels as any)[key]; }
      }
      if (held.length > 0) {
        const rest = { ...options };
        delete rest.only;
        this.holdEvent(held, {
          name: eventName, properties: jsonSnapshot(properties), eventId,
          options: { ...rest, ...(rest.data ? { data: jsonSnapshot(rest.data) } : {}) },
        });
        if (held.some((key) => this.gateOpen(key))) void this.releaseHeldDestinations();
      }
    }
    const host = window as any;
    const delivered = new Set<string>();
    // Companion deliveries may wait for a Shopify app's tag. They run without
    // blocking the other destinations and are awaited before returning.
    const companionDeliveries: Array<Promise<void>> = [];
    const mirror = (platform: string, delivery: Promise<boolean>) => {
      companionDeliveries.push(delivery.catch(() => false).then((ok) => { if (ok) delivered.add(platform); }));
    };

    // Track to Meta Pixel
    if (pixels?.meta?.enabled) {
      try {
        const pixelId = String(pixels.meta.pixel_id);
        const metaEvent = this.resolveMetaEventName(pixels.meta, eventName, sanitizedEventName);
        // Custom names use Meta's custom-event API. This selects the correct
        // transport call; it does not establish eligibility or rename the event.
        // Single-pixel calls only: a plain fbq('track') reaches every pixel on
        // window.fbq, including ones (a Shopify app's) that never get our CAPI copy.
        const method = META_STANDARD_EVENTS.has(metaEvent) ? 'trackSingle' : 'trackSingleCustom';
        // Keep the same event name and ID as CAPI for deduplication.
        // asOwnMetaCall: meta_pixel_watch does not count DATALYR's own calls.
        const send = (fbq: any) => asOwnMetaCall(() => {
          if (eventId) {
            fbq(method, pixelId, metaEvent, sanitizedProperties, { eventID: eventId });
          } else {
            fbq(method, pixelId, metaEvent, sanitizedProperties);
          }
        });
        if (this.companion.meta) {
          // Shopify's Facebook & Instagram app owns the pixel and sends PageView itself.
          if (metaEvent !== 'PageView') {
            mirror('meta', this.mirrorToCompanion('meta',
              () => (companionFbqReady(host.fbq, pixelId) ? host.fbq : null), send));
          }
        } else if (host.fbq) {
          send(host.fbq);
          delivered.add('meta');
        }
      } catch (error) {
        this.log('Error tracking Meta Pixel event:', error);
      }
    }

    // Track to Google Tag
    if (pixels?.google?.enabled) {
      try {
        if (this.companion.google) {
          // Shopify's Google & YouTube app configured this tag and sends
          // page_view itself; send_to keeps our events off its other ids.
          const tagId = String(pixels.google.tag_id);
          if (!isPageEvent(eventName)) {
            mirror('google', this.mirrorToCompanion('google',
              () => (companionGtagReady(tagId) ? host.gtag : null),
              (gtag: any) => gtag('event', sanitizedEventName, { ...sanitizedProperties, send_to: tagId })));
          }
        } else if (host.gtag) {
          const conversions = pixels.google.conversions;
          if (googleConversionAccounts(conversions).length > 0) {
            // An Ads account is configured on the page for the conversions:
            // keep the usual event on the main tag only.
            host.gtag('event', sanitizedEventName, { ...sanitizedProperties, send_to: String(pixels.google.tag_id) });
          } else {
            host.gtag('event', sanitizedEventName, sanitizedProperties);
          }
          delivered.add('google');
          // The Google Ads conversion with the server upload's transaction id
          // (./google-conversion). Only for events a server sender mirrors, and
          // never for a DNT / GPC / US opt-out visitor (as the destination pixels).
          const conversion = options.destinationPixels === false || destinationPrivacyOptOut() ? null
            : googleConversionParams(conversions, { name: eventName, data: destinationData });
          if (conversion) host.gtag('event', 'conversion', conversion);
        }
      } catch (error) {
        this.log('Error tracking Google Tag event:', error);
      }
    }

    // Track to TikTok Pixel
    if (pixels?.tiktok?.enabled) {
      try {
        const tiktokEvent = this.resolveTikTokEventName(pixels.tiktok, eventName, sanitizedEventName);
        // Keep the same event name AND event_id as the Events API copy. TikTok
        // dedupes a Pixel event against an Events API event only when both the
        // event and event_id parameters are identical (48h window, first copy
        // wins), so without this the browser and server copies of every
        // conversion were counted twice. The id is the SDK's per-event uuid,
        // which reaches the server as the event's event_id, the value it sends
        // to TikTok as `event_id`.
        // Third positional arg per TikTok's Pixel SDK: ttq.track(event, properties, { event_id }).
        const send = (target: any) => {
          if (eventId) {
            target.track(tiktokEvent, sanitizedProperties, { event_id: eventId });
          } else {
            target.track(tiktokEvent, sanitizedProperties);
          }
        };
        if (this.companion.tiktok) {
          // Shopify's TikTok app runs this pixel in a sandboxed worker, so the
          // top page normally has no ttq holding it. Mirror only when one does
          // (e.g. theme code loaded the same pixel), through its single-pixel
          // instance. No wait: the app's own ttq never appears in this page.
          const code = String(pixels.tiktok.pixel_id);
          const ttq = host.ttq;
          if (!isPageEvent(eventName) && ttq && typeof ttq.instance === 'function' && ttq._i && ttq._i[code]) {
            send(ttq.instance(code));
            delivered.add('tiktok');
          }
        } else if (host.ttq) {
          send(host.ttq);
          delivered.add('tiktok');
        }
      } catch (error) {
        this.log('Error tracking TikTok Pixel event:', error);
      }
    }

    // Whop records checkout and payment events server-side. Datalyr only sends
    // page views here, including SPA navigations, so purchases are never doubled.
    if (
      pixels?.whop?.enabled &&
      host.whop &&
      (eventName === 'pageview' || eventName === 'page_view')
    ) {
      try {
        host.whop.track('page');
        delivered.add('whop');
      } catch (error) {
        this.log('Error tracking Whop Pixel page:', error);
      }
    }
    // AppLovin: only through the pixel the Container loaded itself (never
    // through another install's), and only the events the module's map names.
    // Page views: the landing one once, SPA ones only when AppLovin's pixel
    // will not send them (the module decides; src/pixels/applovin.ts).
    const destinations = options.destinationPixels !== false;
    if (destinations && pixels?.applovin?.enabled === true) {
      mirror('applovin', this.trackToDestinationPixel('applovin', pixels.applovin, eventName, destinationProperties, eventId,
        { landing: options.landing, ids, data: destinationData }));
    }
    // X: conversions only (twq('config') already counted the page view).
    if (destinations && pixels?.x?.enabled === true && !isPageEvent(eventName)) {
      mirror('x', this.trackToDestinationPixel('x', pixels.x, eventName, destinationProperties, eventId, { ids, data: destinationData }));
    }
    // LinkedIn: conversions only (insight.min.js already counted the page view).
    if (destinations && pixels?.linkedin?.enabled === true && !isPageEvent(eventName)) {
      mirror('linkedin', this.trackToDestinationPixel('linkedin', pixels.linkedin, eventName, destinationProperties, eventId,
        { ids, data: destinationData }));
    }
    // Snap: only the events ingest maps (page views too, when a rule maps one),
    // each with client_dedup_id = the event id the server sends.
    if (destinations && pixels?.snapchat?.enabled === true) {
      mirror('snapchat', this.trackToDestinationPixel('snapchat', pixels.snapchat, eventName, destinationProperties, eventId,
        { ids, data: destinationData }));
    }
    // Pinterest: only the events ingest maps (a page view only under a page_visit rule).
    if (destinations && pixels?.pinterest?.enabled === true) {
      mirror('pinterest', this.trackToDestinationPixel('pinterest', pixels.pinterest, eventName, destinationProperties, eventId,
        { ids, data: destinationData }));
    }
    // Reddit: only the events ingest maps (page views only when a website PageVisit rule owns them).
    if (destinations && pixels?.reddit?.enabled === true) {
      mirror('reddit', this.trackToDestinationPixel('reddit', pixels.reddit, eventName, destinationProperties, eventId, { ids, data: destinationData }));
    }
    // Microsoft: conversions only (push('pageLoad') already counted the page
    // view), each with event_id = the eventId the Conversions API sender sends.
    if (destinations && pixels?.microsoft?.enabled === true && !isPageEvent(eventName)) {
      mirror('microsoft', this.trackToDestinationPixel('microsoft', pixels.microsoft, eventName, destinationProperties, eventId,
        { ids, data: destinationData }));
    }
    if (companionDeliveries.length > 0) await Promise.all(companionDeliveries);
    if (this.onSendLog) for (const platform of delivered) this.countSend(platform, 'sent');
    return ['meta', 'google', 'tiktok', 'whop', 'applovin', 'x', 'linkedin', 'snapchat', 'pinterest', 'reddit', 'microsoft'].filter((platform) => delivered.has(platform));
  }

  /**
   * TikTok event name for one of our events: the workspace rule map first,
   * then the static default map, then the sanitized raw name.
   *
   * Source of truth is the rule map (tiktok.event_mappings from
   * /container-scripts, keyed by the exact trigger event name), because the
   * Events API sender resolves the name the same way: the rule's
   * platform event name, else the event's own name.
   * TikTok dedupes on event_name AND event_id, so a rule renamed off the static
   * default below would double-count if the browser ignored the map. Same
   * ordering, and the same reason, as resolveMetaEventName.
   */
  private resolveTikTokEventName(tiktokConfig: any, eventName: string, sanitizedEventName: string): string {
    // Map our event names to TikTok's standard vocabulary. BUG FIX (TikTok-dead):
    // this map was keyed on Meta-standard names ('Purchase') but looked up with the
    // sanitized RAW event ('purchase'), so EVERY standard event missed and fired as
    // a literal custom event (e.g. "purchase" instead of "CompletePayment") — all
    // TikTok conversions were mis-categorized. Now keyed on the lowercased raw name
    // and looked up the same way the Meta block does, with a workspace rule map first.
    const tiktokEventMap: Record<string, string> = {
      view_content: 'ViewContent', product_viewed: 'ViewContent', view_item: 'ViewContent',
      search: 'Search',
      add_to_wishlist: 'AddToWishlist',
      add_to_cart: 'AddToCart', product_added: 'AddToCart',
      initiate_checkout: 'InitiateCheckout', begin_checkout: 'InitiateCheckout', checkout_started: 'InitiateCheckout',
      add_payment_info: 'AddPaymentInfo',
      purchase: 'CompletePayment', order_completed: 'CompletePayment', order_paid: 'CompletePayment',
      place_an_order: 'PlaceAnOrder',
      contact: 'Contact',
      download: 'Download',
      lead: 'SubmitForm', submit_form: 'SubmitForm',
      complete_registration: 'CompleteRegistration', sign_up: 'CompleteRegistration', signup: 'CompleteRegistration',
      subscribe: 'Subscribe', subscription_created: 'Subscribe',
    };
    const tiktokRuleMap = tiktokConfig?.event_mappings as Record<string, string> | undefined;
    return tiktokRuleMap?.[eventName]
      || tiktokEventMap[String(eventName).toLowerCase()]
      || sanitizedEventName;
  }

  /**
   * Meta event name for one of our events. Source of truth is the workspace's
   * Meta conversion-rule map, then the static default map, then the sanitized
   * raw name. Shared by the normal and companion paths so both send the name
   * the server-side CAPI sends.
   */
  private resolveMetaEventName(metaConfig: any, eventName: string, sanitizedEventName: string): string {
    // Map our event name to Meta's standard event vocabulary so the browser
    // Pixel fires e.g. "Purchase", not "purchase". This MUST match the
    // platform_standard_event the server sends, or Meta
    // won't dedupe (dedup = event_name + event_id). These defaults mirror the
    // server-side auto-detect map; custom rule choices may not line up.
    const metaEventMap: Record<string, string> = {
      page_view: 'PageView', pageview: 'PageView',
      view_content: 'ViewContent', product_viewed: 'ViewContent', view_item: 'ViewContent',
      add_to_cart: 'AddToCart', product_added: 'AddToCart',
      add_to_wishlist: 'AddToWishlist',
      initiate_checkout: 'InitiateCheckout', begin_checkout: 'InitiateCheckout', checkout_started: 'InitiateCheckout',
      add_payment_info: 'AddPaymentInfo',
      purchase: 'Purchase', order_completed: 'Purchase', order_paid: 'Purchase',
      lead: 'Lead',
      complete_registration: 'CompleteRegistration', sign_up: 'CompleteRegistration', signup: 'CompleteRegistration',
      search: 'Search',
      subscribe: 'Subscribe', subscription_created: 'Subscribe',
      start_trial: 'StartTrial', trial_started: 'StartTrial',
      contact: 'Contact',
      schedule: 'Schedule',
    };
    // Source of truth: the workspace's Meta conversion-rule map (from
    // /container-scripts, keyed by the exact trigger event name) — this is what
    // the server-side CAPI sends, so it guarantees event_name dedup alignment.
    // Fall back to the static default map, then the sanitized raw name.
    const ruleEventMap = metaConfig?.event_mappings as Record<string, string> | undefined;
    return ruleEventMap?.[eventName]
      || metaEventMap[String(eventName).toLowerCase()]
      || sanitizedEventName;
  }

  /**
   * Manually trigger a custom script
   */
  triggerCustomScript(scriptId: string): void {
    if (!this.forwardingAllowed() || !this.gateOpen(CUSTOM_SCRIPTS_CONSENT_KEY)) return;
    const script = this.scripts.find(s => s.id === scriptId && s.trigger === 'custom');
    if (script && this.shouldLoadScript(script)) {
      this.loadScript(script);
    }
  }

  /**
   * Get loaded scripts
   */
  getLoadedScripts(): string[] {
    return Array.from(this.loadedScripts);
  }

  /**
   * SECURITY MODEL:
   *
   * Inline scripts run in sandboxed iframes with 'allow-scripts' only.
   * This prevents:
   * - Access to parent window/document
   * - Access to cookies and localStorage
   * - Cross-origin requests
   * - Popup creation
   * - Form submission
   *
   * External scripts MUST have SRI (Subresource Integrity) hashes.
   * This prevents:
   * - CDN compromise attacks
   * - Man-in-the-middle script injection
   * - Unauthorized script modifications
   *
   * Previous regex-based validation was removed because it's trivially bypassable.
   * Sandboxing provides defense-in-depth regardless of script content.
   */

  /**
   * Validate script URL
   */
  private isValidScriptUrl(url: string): boolean {
    try {
      const parsed = new URL(url);
      
      // Only allow HTTPS in production (allow HTTP for localhost)
      if (parsed.protocol !== 'https:' && !parsed.hostname.includes('localhost')) {
        return false;
      }
      
      // Block data: and javascript: protocols
      if (['data:', 'javascript:', 'file:'].includes(parsed.protocol)) {
        return false;
      }
      
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sanitize event name - whitelist alphanumeric, underscore, dollar sign
   */
  private sanitizeEventName(eventName: string): string {
    if (typeof eventName !== 'string') {
      return 'unknown_event';
    }
    // Allow alphanumeric, underscore, dollar sign, and spaces
    return eventName.replace(/[^a-zA-Z0-9_$ ]/g, '').substring(0, 100);
  }

  /**
   * Recursively sanitize properties object
   */
  private sanitizeProperties(properties: any): any {
    if (properties === null || properties === undefined) {
      return {};
    }

    if (typeof properties !== 'object') {
      return this.sanitizeValue(properties);
    }

    if (Array.isArray(properties)) {
      return properties.map(item => this.sanitizeValue(item));
    }

    const sanitized: Record<string, any> = {};
    for (const [key, value] of Object.entries(properties)) {
      // Sanitize key
      const sanitizedKey = key.replace(/[^a-zA-Z0-9_]/g, '').substring(0, 100);
      if (sanitizedKey) {
        sanitized[sanitizedKey] = this.sanitizeValue(value);
      }
    }

    return sanitized;
  }

  /**
   * Sanitize individual value
   */
  private sanitizeValue(value: any): any {
    if (value === null || value === undefined) {
      return value;
    }

    if (typeof value === 'string') {
      // Remove markup. (Values go to the pixels' own functions, never into the page.)
      return value
        .replace(/<script[^>]*>.*?<\/script>/gi, '')
        .replace(/<[^>]+>/g, '')
        .replace(/javascript:/gi, '')
        .substring(0, 1000);
    }

    if (typeof value === 'number' || typeof value === 'boolean') {
      return value;
    }

    if (typeof value === 'object') {
      return this.sanitizeProperties(value);
    }

    return String(value).substring(0, 1000);
  }

  /**
   * Debug logging
   */
  private log(...args: any[]): void {
    if (this.debug) {
      console.log('[Datalyr Container]', ...args);
    }
  }
}
