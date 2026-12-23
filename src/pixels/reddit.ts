/**
 * Reddit Pixel, part of dl.pixels.<v>.js (never in dl.js). p18 W2.
 *
 * Loaded as Reddit's base code does: a queueing `rdt` stub, then
 * www.redditstatic.com/ads/pixel.js, then rdt('init', <pixel id>) and, when
 * ingest says so (`page_visit: 'auto'`), rdt('track', 'PageVisit').
 * Conversions go out as
 *   rdt('track', <Reddit event>, { conversionId, value, currency, itemCount, customEventName? })
 *
 * WHAT LOADING IT MEANS. Once loaded, Reddit's pixel does its own tracking
 * under Reddit's terms (its _rdt_uuid cookie, the page URL). It is loaded only
 * with marketing consent (Shopify Customer Privacy included), without a DNT /
 * GPC / US opt-out signal, and only for a workspace whose active reddit-ads
 * connection and the Reddit destination gate let ingest send `pixels.reddit`
 * (gate off today). Ingest leaves it out while any Reddit rule redacts URLs.
 *
 * WHAT DATALYR SENDS THROUGH IT (KEEP IN SYNC with the postback sender,
 * infra/cloudflare/postback/platforms/reddit-payload.js / reddit-events.js on
 * datalyr/datalyr claude/p17-reddit-sender):
 * - Only events with an active website Reddit rule, under that rule's Reddit
 *   event (ingest derives `events`; conditioned or redacting rules stay
 *   server-side). Reddit counts the two copies once only when the event name
 *   AND the conversion id match.
 * - conversionId: the DATALYR event_id the SDK generated for the event (the
 *   ingested copy's event_id, which the server sends as metadata.conversion_id),
 *   raw. Never an order id: Reddit drops an id reused on 100+ events.
 * - A value only where ingest says the server sends the event's own value
 *   (`values`), with the server's currency; a Purchase only with a value above 0.
 * - No personal data: no email, no phone, no external id.
 * - Never next to another Reddit Pixel install: checked before loading, and our
 *   stub flags any rdt() call the Container did not make (a site's own Reddit
 *   tag added later, e.g. through GTM); from then on the Container stops sending.
 * Shared cases: src/pixels/__fixtures__/reddit-parity-cases.json.
 */
import type { PixelEvent, PixelLoadContext, PixelLoadStatus, PixelTrackContext } from '../destination-pixels';
import { appLovinText, configurationStrings, serverCurrency, serverEventValue, waitForParsedDocument } from './applovin';
import { xContents } from './x';

export const REDDIT_PIXEL_SCRIPT = 'https://www.redditstatic.com/ads/pixel.js';

export interface RedditPixelConfig {
  enabled: boolean;
  /** The connection's Reddit pixel id (metadata.pixel_id). Public: it is in Reddit's base code. */
  pixel_id: string;
  /** DATALYR event name → the rule's Reddit event (Purchase, Lead, … or a custom name). */
  events?: Record<string, string>;
  /** DATALYR event names whose browser copy may carry a value. */
  values?: string[];
  /** DATALYR event names whose Reddit event is Purchase. */
  purchases?: string[];
  /** DATALYR event name → the rule's config.currency (the server's fallback before USD). */
  currencies?: Record<string, string>;
  /**
   * Reddit's page view: 'auto' the pixel's own PageVisit on load (no PageVisit
   * rule); 'rule' a website rule sends it through `events` with the shared id;
   * 'none' a PageVisit rule stays server-side, so the pixel sends none.
   */
  page_visit?: 'auto' | 'rule' | 'none';
}

const PIXEL_ID = /^[A-Za-z0-9_-]{1,64}$/;
const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Reddit's standard events (reddit-events.js REDDIT_STANDARD_EVENTS, browser names). */
const STANDARD_EVENTS: Record<string, string> = {
  purchase: 'Purchase', lead: 'Lead', signup: 'SignUp', addtocart: 'AddToCart',
  addtowishlist: 'AddToWishlist', pagevisit: 'PageVisit', viewcontent: 'ViewContent', search: 'Search',
};
const CUSTOM_NAME_MAX = 64;

/** The rule's Reddit event as the pixel sends it: [name, customEventName|null], or null. (reddit-events.js redditEvent) */
export function redditEvent(ruleEvent: unknown): [string, string | null] | null {
  const name = typeof ruleEvent === 'string' ? ruleEvent.trim() : '';
  if (!name) return null;
  const standard = STANDARD_EVENTS[name.toLowerCase().replace(/[^a-z0-9]/g, '')];
  if (standard) return [standard, null];
  return ['Custom', name.slice(0, CUSTOM_NAME_MAX).trim()];
}

/** conversionId: the SDK's event id, trimmed; undefined when blank (the pixel then sends nothing). */
export function redditConversionId(eventId: unknown): string | undefined {
  return appLovinText(eventId);
}

/**
 * The parameters of one rdt('track') call, or null when the event must not be
 * sent: a value with a currency the sender would reject, or a Purchase weaker than the
 * server copy. Never personal data.
 */
export function redditTrackParameters(properties: any, { purchase, sendValue, conversionId, ruleCurrency, customEventName, data }:
  { purchase: boolean; sendValue: boolean; conversionId: string; ruleCurrency?: unknown; customEventName?: string | null; data?: unknown }): Record<string, unknown> | null {
  const props = properties && typeof properties === 'object' ? properties : {};
  const source = data && typeof data === 'object' ? data : props;
  const raw = sendValue ? serverEventValue(source) : undefined;
  const value = raw !== undefined && raw >= 0 ? round2(raw) : undefined;
  // The currency rides only with a value, as on the server: no value, no currency check.
  const currency = value !== undefined ? serverCurrency(source, ruleCurrency) : undefined;
  if (value !== undefined && !currency) return null;
  if (purchase && !(value !== undefined && value > 0)) return null;
  const items = Math.round(xContents(props).reduce((sum, item) => sum + (Number(item.num_items) || 0), 0));
  const out: Record<string, unknown> = { conversionId };
  if (customEventName) out.customEventName = customEventName;
  if (value !== undefined) { out.value = value; out.currency = currency; }
  if (items > 0) out.itemCount = items;
  return out;
}

// ---------------------------------------------------------------------------
// Other Reddit Pixel installs on the page
// ---------------------------------------------------------------------------

const FOREIGN_SCRIPT_SELECTOR = 'script[src*="redditstatic.com/ads/pixel.js"]:not([data-datalyr-pixel])';
const SNIPPET_URL = /redditstatic\.com\/ads\/pixel\.js/;
const SNIPPET_CALL = /\brdt\s*\(\s*["']init["']/;

/** Another Reddit Pixel install is on the page (checked before loading ours). */
export function redditPixelOnPage(pixelId: string, shopifyPixels: unknown[] = [], doc?: Document): boolean {
  try {
    const host = typeof window !== 'undefined' ? (window as any) : undefined;
    if (host && host.rdt && !host.rdt.__datalyr) return true;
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
    const wanted = String(pixelId || '').trim();
    if (wanted && shopifyPixels.some((entry: any) => configurationStrings(entry?.configuration).includes(wanted))) return true;
  } catch { /* DOM access failed: no signal */ }
  return false;
}

/** Reddit's own rdt once pixel.js has run on a stub of its own shape (sendEvent / callQueue). */
function isRedditRdt(value: any): boolean {
  return typeof value === 'function' && (typeof value.sendEvent === 'function' || Array.isArray(value.callQueue));
}

/**
 * Before every send. 'ours': window.rdt is still our stub and only the
 * Container called it. 'replaced': Reddit's own code put another rdt in place:
 * keep sending through it. 'foreign': someone else called our stub, replaced
 * it with something that is not Reddit's, or added another pixel.js.
 */
export function redditRdtState(ours: any): 'ours' | 'replaced' | 'foreign' {
  try {
    if (document.querySelector(FOREIGN_SCRIPT_SELECTOR)) return 'foreign';
    const current = (window as any).rdt;
    if (current === ours) return ours && ours.__foreignCall ? 'foreign' : 'ours';
    return isRedditRdt(current) && !current.__foreignCall ? 'replaced' : 'foreign';
  } catch {
    return 'foreign';
  }
}

export class RedditPixel {
  private stub: any = null;
  private pixelId: string | null = null;
  private companion = false;
  private calling = false;
  private queuedLogged = false;

  isCompanion(): boolean {
    return this.companion;
  }

  /** Every rdt() call the Container makes goes through here, so the stub can tell them apart. */
  private call(...args: unknown[]): void {
    const rdt = (window as any).rdt;
    if (typeof rdt !== 'function') return;
    this.calling = true;
    try { rdt(...args); } finally { this.calling = false; }
  }

  async load(config: RedditPixelConfig, ctx: PixelLoadContext): Promise<PixelLoadStatus> {
    if (this.stub) return 'loaded';
    const pixelId = typeof config?.pixel_id === 'string' ? config.pixel_id.trim() : '';
    if (!config || config.enabled !== true || !PIXEL_ID.test(pixelId)) return 'blocked';
    if (!ctx.allowed()) return 'retry';
    await waitForParsedDocument(2000);
    if (!ctx.allowed()) return 'retry';
    if (redditPixelOnPage(pixelId, ctx.readShopifyPixels())) {
      this.companion = true;
      ctx.log('Reddit Pixel already on this page; the Container does not load a second one');
      return 'companion';
    }
    const host = window as any;
    const containerCalling = (): boolean => this.calling;
    // Reddit's base code, unchanged in substance, plus a mark on every call the
    // Container did not make. Our script is marked so no later check mistakes
    // it for another install.
    const p: any = host.rdt = function () {
      if (!containerCalling()) p.__foreignCall = true;
      // eslint-disable-next-line prefer-rest-params
      p.sendEvent ? p.sendEvent.apply(p, arguments) : p.callQueue.push(arguments);
    };
    p.callQueue = [];
    p.__datalyr = true;
    const script = document.createElement('script');
    script.async = true;
    script.src = REDDIT_PIXEL_SCRIPT;
    script.dataset.datalyrPixel = 'reddit';
    const first = document.getElementsByTagName('script')[0];
    if (first?.parentNode) first.parentNode.insertBefore(script, first);
    else document.head.appendChild(script);
    this.stub = p;
    this.pixelId = pixelId;
    // useDecimalCurrencyValues: value is in currency units, as the server sends it.
    this.call('init', pixelId, { optOut: false, useDecimalCurrencyValues: true });
    if ((config.page_visit ?? 'none') === 'auto') this.call('track', 'PageVisit');
    ctx.log('Reddit Pixel initialized');
    return 'loaded';
  }

  async track(config: RedditPixelConfig, event: PixelEvent, ctx: PixelTrackContext): Promise<boolean> {
    if (!this.stub || !this.pixelId || this.companion || !ctx.allowed()) return false;
    const pixelId = typeof config?.pixel_id === 'string' ? config.pixel_id.trim() : '';
    if (pixelId !== this.pixelId) return false;
    const state = redditRdtState(this.stub);
    if (state === 'foreign') {
      this.companion = true;
      ctx.log?.('Reddit Pixel: another install called or took window.rdt; the Container stops sending');
      return false;
    }
    if (state === 'replaced') {
      ctx.log?.('Reddit Pixel: window.rdt was replaced by Reddit\'s own code; sending through it');
      this.stub = (window as any).rdt;
    }
    const events = config.events && typeof config.events === 'object' ? config.events : {};
    if (!Object.prototype.hasOwnProperty.call(events, event.name)) return false;
    const type = redditEvent(events[event.name]);
    if (!type) return false;
    // A page view goes out only when a website PageVisit rule owns it (else the pixel's own, or the server's).
    if (type[0] === 'PageVisit' && config.page_visit !== 'rule') return false;
    const conversionId = redditConversionId(event.eventId);
    if (!conversionId) return false;
    const sendValue = Array.isArray(config.values) && config.values.includes(event.name);
    const currencies = config.currencies && typeof config.currencies === 'object' ? config.currencies : {};
    const ruleCurrency = Object.prototype.hasOwnProperty.call(currencies, event.name) ? currencies[event.name] : undefined;
    const parameters = redditTrackParameters(event.properties, {
      purchase: type[0] === 'Purchase', sendValue, conversionId, ruleCurrency, customEventName: type[1], data: event.data,
    });
    if (!parameters) return false;
    this.call('track', type[0], parameters);
    // Delivered only once pixel.js runs (it sets rdt.sendEvent). Until then
    // the call waits in the queue; blocked, it never leaves.
    const rdt = (window as any).rdt;
    if (typeof rdt?.sendEvent !== 'function') {
      if (!this.queuedLogged) {
        this.queuedLogged = true;
        ctx.log?.('Reddit Pixel: pixel.js has not run (yet); events wait in its queue and are not reported delivered');
      }
      return false;
    }
    return true;
  }
}
