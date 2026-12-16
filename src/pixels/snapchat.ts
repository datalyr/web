/**
 * Snap Pixel, part of dl.pixels.<v>.js (never in dl.js). V1.1 P18 (W5).
 *
 * Loaded as Snap's base code does: a queueing `snaptr` stub (handleRequest /
 * queue), sc-static.net/scevent.min.js, then snaptr('init', <pixel id>).
 * Conversions go out as
 *   snaptr('track', '<SNAP EVENT>', { client_dedup_id, transaction_id?, price?, currency? })
 * The base code's snaptr('track', 'PAGE_VIEW') is NOT sent on load: a page view
 * goes out only when a rule maps it, with its client_dedup_id, so it merges with
 * the server's PAGE_VIEW instead of counting twice.
 *
 * WHAT LOADING IT MEANS. Once loaded, Snap's pixel does its own tracking under
 * Snap's terms (its _scid cookie, the page URL). It is loaded only with
 * marketing consent (Shopify Customer Privacy included, never before it
 * resolves), without a DNT / GPC / US opt-out signal, and only for a workspace
 * whose active snapchat connection and the Snap Pixel gate
 * (SNAPCHAT_BROWSER_PIXEL_ENABLED, ingest/snapchat-pixel.js) let ingest send
 * `pixels.snapchat`.
 *
 * DEDUP (Snap's Deduplication page; KEEP IN SYNC with ingest's
 * infra/cloudflare/ingest/snapchat-pixel.js and the postback Snapchat sender,
 * infra/cloudflare/postback/platforms/snapchat.js):
 * - client_dedup_id = the DATALYR event_id the SDK generated (the ingested
 *   copy's event_id), which the sender sends as its top-level event_id. Snap
 *   compares the two byte for byte (same pixel id, same event_name, 48 h). No
 *   event id: nothing is sent (Snap would invent an unmatched one).
 * - The event name is the one ingest lists in `events`, which is the sender's
 *   `rule.platform_event_name || event.event_name`, never re-spelled here.
 * - PURCHASE also carries transaction_id = the sender's custom_data.order_id
 *   (first present of order_id, orderId, transaction_id, properties.order_id in
 *   the server copy's event_data).
 * - A value (price) only where ingest says the server sends the event's own
 *   value (`values`), read as the server reads it; a PURCHASE only with a value
 *   above 0 (the sender skips zero-value purchases). The currency the server
 *   sends; one the server would reject means nothing is sent.
 * - No personal data from the browser (no user_email / user_phone_number).
 * - Never next to another Snap Pixel install (theme code, GTM, a Shopify app),
 *   checked before loading and again before every send.
 * The shared cases: snapchat-parity.json (verbatim copy of the worker's
 * postback/tests/__fixtures__/snapchat-pixel-parity.json).
 *
 * DELIVERED. Snap's script attaches `handleRequest` to the stub when it runs;
 * until then calls wait in `snaptr.queue` (sent if the script arrives; blocked,
 * they never leave) and are not reported delivered.
 */
import type { PixelEvent, PixelLoadContext, PixelLoadStatus, PixelTrackContext } from '../destination-pixels';
import { appLovinText, configurationStrings, serverCurrency, serverEventValue, serverFromAny, waitForParsedDocument } from './applovin';

export const SNAP_PIXEL_SCRIPT = 'https://sc-static.net/scevent.min.js';

export interface SnapPixelConfig {
  enabled: boolean;
  /** The Snap Pixel id the server copy goes to. Public: it is in Snap's base code. */
  pixel_id: string;
  /** DATALYR event name → the Snap event name the sender sends (PURCHASE, SIGN_UP, ...). */
  events?: Record<string, string>;
  /** DATALYR event names whose browser copy may carry a value. */
  values?: string[];
  /** DATALYR event names whose Snap event is PURCHASE. */
  purchases?: string[];
  /** DATALYR event name → the rule's config.currency (the server's fallback before USD). */
  currencies?: Record<string, string>;
}

const PIXEL_ID = /^[A-Za-z0-9-]{1,64}$/;
/** Snap's standard pixel event spelling (ingest lists only these). */
const SNAP_EVENT = /^[A-Z][A-Z0-9_]{1,40}$/;
/** snapchat.js custom_data.order_id paths, in its order. */
const ORDER_ID_PATHS = ['order_id', 'orderId', 'transaction_id', 'properties.order_id'];
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** The Snap event name ingest lists for this DATALYR event, or null. */
export function snapEventNameFor(eventName: string, config: Pick<SnapPixelConfig, 'events'>): string | null {
  const events = config?.events && typeof config.events === 'object' ? config.events : {};
  if (!Object.prototype.hasOwnProperty.call(events, eventName)) return null;
  const raw = (events as Record<string, unknown>)[eventName];
  return typeof raw === 'string' && SNAP_EVENT.test(raw) ? raw : null;
}

/** client_dedup_id: the DATALYR event id exactly as generated (no trimming, no case change), or undefined. */
export function snapClientDedupId(eventId: unknown): string | undefined {
  return typeof eventId === 'string' && eventId.length > 0 ? eventId : undefined;
}

/** transaction_id: the sender's custom_data.order_id as text, or undefined. */
export function snapTransactionId(data: unknown): string | undefined {
  return appLovinText(serverFromAny(data, ORDER_ID_PATHS));
}

/**
 * The parameters of one snaptr('track') call, or null when the event must not
 * be sent: no shared id, or a PURCHASE that would be weaker than the server
 * copy (no value above 0 with a currency the server accepts). Never personal data.
 */
export function snapTrackParameters(event: Pick<PixelEvent, 'eventId' | 'properties' | 'data' | 'ids'>,
  { purchase, sendValue, ruleCurrency }: { purchase: boolean; sendValue: boolean; ruleCurrency?: unknown }): Record<string, unknown> | null {
  const clientDedupId = snapClientDedupId(event.eventId);
  if (!clientDedupId) return null;
  // The server copy's event_data (raw, merged) when given; else the raw id fields / properties.
  const source = event.data && typeof event.data === 'object' ? event.data
    : { ...(event.properties && typeof event.properties === 'object' ? event.properties : {}), ...(event.ids || {}) };
  const raw = sendValue ? serverEventValue(source) : undefined;
  let value = raw !== undefined && raw >= 0 ? round2(raw) : undefined;
  // The currency matters only next to a price: one the server would reject
  // drops the price (and so a PURCHASE), never a no-value event.
  const currency = value !== undefined ? serverCurrency(source, ruleCurrency) : undefined;
  if (value !== undefined && !currency) value = undefined;
  if (purchase && !(value !== undefined && value > 0)) return null;
  const out: Record<string, unknown> = { client_dedup_id: clientDedupId };
  if (purchase) {
    const transactionId = snapTransactionId(source);
    if (transactionId) out.transaction_id = transactionId;
  }
  if (value !== undefined) {
    out.price = value;
    out.currency = currency;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Other Snap Pixel installs on the page
// ---------------------------------------------------------------------------

const FOREIGN_SCRIPT_SELECTOR = 'script[src*="sc-static.net/scevent"]:not([data-datalyr-pixel])';
/** Snap's base code itself: its scevent URL and a snaptr init call, in one inline script. */
const SNIPPET_URL = /sc-static\.net\/scevent/;
const SNIPPET_CALL = /\bsnaptr\s*\(\s*["']init["']/;

/** Another Snap Pixel install is on the page (checked before loading ours). */
export function snapPixelOnPage(pixelId: string, shopifyPixels: unknown[] = [], doc?: Document): boolean {
  try {
    const host = typeof window !== 'undefined' ? (window as any) : undefined;
    if (host && host.snaptr && !host.snaptr.__datalyr) return true;
    const root = doc || (typeof document !== 'undefined' ? document : undefined);
    if (root) {
      if (root.querySelector(FOREIGN_SCRIPT_SELECTOR)) return true;
      const scripts = root.getElementsByTagName('script');
      for (let i = 0; i < scripts.length; i++) {
        const script = scripts[i];
        if (script.src || script.dataset?.datalyrPixel) continue;
        const text = script.text || script.textContent || '';
        if (SNIPPET_URL.test(text) && SNIPPET_CALL.test(text)) return true;
      }
    }
    const wanted = String(pixelId || '').trim().toLowerCase();
    if (wanted && shopifyPixels.some((entry: any) => configurationStrings(entry?.configuration)
      .some((value) => value.trim().toLowerCase() === wanted))) return true;
  } catch { /* DOM access failed: no signal */ }
  return false;
}

/** Snap's own snaptr once scevent.min.js has run: a function carrying handleRequest. */
function isSnapTr(value: any): boolean {
  return typeof value === 'function' && typeof value.handleRequest === 'function';
}

/**
 * Before every send. 'ours': window.snaptr is still the one we hold and nobody
 * else called it. 'replaced': scevent.min.js (loaded by us) put Snap's own
 * snaptr in place of our stub: adopt it and keep sending through it.
 * 'foreign': another install added scevent.js, someone else's code called our
 * stub (a later Snap base code reuses an existing snaptr: `if (e.snaptr)
 * return;`, so its init / track calls land on ours), or something other than
 * Snap's own code replaced it (any change after an adoption counts).
 */
export function snapTrState(ours: unknown, adopted = false): 'ours' | 'replaced' | 'foreign' {
  try {
    if (document.querySelector(FOREIGN_SCRIPT_SELECTOR)) return 'foreign';
    if ((ours as any)?.__datalyrForeign === true) return 'foreign';
    const current = (window as any).snaptr;
    if (current === ours) return 'ours';
    return !adopted && isSnapTr(current) ? 'replaced' : 'foreign';
  } catch {
    return 'foreign';
  }
}

/** Calls snaptr as the Container: the stub does not count it as someone else's call. */
function callAsContainer(snaptr: any, ...args: unknown[]): void {
  snaptr.__datalyrCalling = true;
  try { snaptr(...args); } finally { snaptr.__datalyrCalling = false; }
}

/** Commands that mean another install is using our stub. */
const FOREIGN_COMMANDS = new Set(['init', 'track']);

export class SnapPixel {
  private stub: any = null;
  private pixelId: string | null = null;
  private companion = false;
  /** window.snaptr is Snap's own (scevent.min.js replaced our stub). */
  private adopted = false;
  private queuedLogged = false;

  isCompanion(): boolean {
    return this.companion;
  }

  async load(config: SnapPixelConfig, ctx: PixelLoadContext): Promise<PixelLoadStatus> {
    if (this.stub) return 'loaded';
    const pixelId = typeof config?.pixel_id === 'string' ? config.pixel_id : '';
    if (!config || config.enabled !== true || !PIXEL_ID.test(pixelId)) return 'blocked';
    if (!ctx.allowed()) return 'retry';
    await waitForParsedDocument(2000);
    if (!ctx.allowed()) return 'retry';
    if (snapPixelOnPage(pixelId, ctx.readShopifyPixels())) {
      this.companion = true;
      ctx.log('Snap Pixel already on this page; the Container does not load a second one');
      return 'companion';
    }
    const host = window as any;
    // Snap's base code, unchanged in substance. Our script is marked so no later
    // check mistakes it for another install.
    (function (e: any, t: Document, n: string) {
      if (e.snaptr) return;
      const a: any = e.snaptr = function () {
        // An init / track the Container did not make: another install reuses
        // this stub. Flag it; every later send of ours stands down.
        // eslint-disable-next-line prefer-rest-params
        if (!a.__datalyrCalling && FOREIGN_COMMANDS.has(arguments[0])) a.__datalyrForeign = true;
        // eslint-disable-next-line prefer-rest-params
        a.handleRequest ? a.handleRequest.apply(a, arguments) : a.queue.push(arguments);
      };
      a.queue = [];
      a.__datalyr = true;
      const r = t.createElement('script');
      r.async = true;
      r.src = n;
      r.dataset.datalyrPixel = 'snapchat';
      const u = t.getElementsByTagName('script')[0];
      if (u?.parentNode) u.parentNode.insertBefore(r, u);
      else t.head.appendChild(r);
    })(host, document, SNAP_PIXEL_SCRIPT);
    callAsContainer(host.snaptr, 'init', pixelId);
    this.stub = host.snaptr;
    this.pixelId = pixelId;
    ctx.log('Snap Pixel initialized');
    return 'loaded';
  }

  async track(config: SnapPixelConfig, event: PixelEvent, ctx: PixelTrackContext): Promise<boolean> {
    if (!this.stub || !this.pixelId || this.companion || !ctx.allowed()) return false;
    const pixelId = typeof config?.pixel_id === 'string' ? config.pixel_id : '';
    if (pixelId !== this.pixelId) return false;
    const state = snapTrState(this.stub, this.adopted);
    if (state === 'foreign') {
      this.companion = true;
      ctx.log?.('Snap Pixel: another install uses or took window.snaptr, or added scevent.js; the Container stops sending');
      return false;
    }
    if (state === 'replaced') {
      ctx.log?.("Snap Pixel: window.snaptr was replaced by Snap's own code; sending through it");
      this.stub = (window as any).snaptr;
      this.adopted = true;
    }
    const name = snapEventNameFor(event.name, config);
    if (!name) return false;
    const purchase = name === 'PURCHASE' && Array.isArray(config.purchases) && config.purchases.includes(event.name);
    if (name === 'PURCHASE' && !purchase) return false;
    const sendValue = Array.isArray(config.values) && config.values.includes(event.name);
    const currencies = config.currencies && typeof config.currencies === 'object' ? config.currencies : {};
    const ruleCurrency = Object.prototype.hasOwnProperty.call(currencies, event.name) ? currencies[event.name] : undefined;
    const parameters = snapTrackParameters(event, { purchase, sendValue, ruleCurrency });
    if (!parameters) return false;
    callAsContainer(this.stub, 'track', name, parameters);
    if (!this.adopted && typeof this.stub.handleRequest !== 'function') {
      if (!this.queuedLogged) {
        this.queuedLogged = true;
        ctx.log?.('Snap Pixel: scevent.min.js has not run (yet); events wait in its queue and are not reported delivered');
      }
      return false;
    }
    return true;
  }
}
