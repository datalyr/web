/**
 * GA4 tag, part of dl.pixels.<v>.js (never in dl.js). V1.1 P18 W4, paired
 * with the GA4 Measurement Protocol sender (datalyr/datalyr
 * infra/cloudflare/postback/platforms/ga4.js, gated off).
 *
 * A separate destination (`pixels.ga4`) from the customer's Google tag
 * (`pixels.google`, container.ts initializeGoogleTag), which is unchanged.
 * gtag.js is never loaded twice: when any gtag.js is already on the page (the
 * Google tag the Container loads first, the site's own, a Shopify app) the
 * module reuses window.gtag / window.dataLayer and only adds its config; it
 * loads gtag.js itself only when none is there.
 *
 * WHAT LOADING IT MEANS. gtag('config', <G-…>, { groups: 'datalyr_ga4' }):
 * GA4 then counts this page view and sets its own cookies (_ga, _ga_<stream>),
 * whose ids the server sender reads to join its events to this visitor. The
 * page view is GA4's own count; the server sender never sends page_view, so it
 * is counted once. The `groups` setting keeps every gtag('event') without a
 * send_to (the Container's Google tag forwarding, the site's own calls) away
 * from this stream: only the calls below reach it. Loaded only with marketing
 * consent, without a DNT / GPC / US opt-out signal, and only while ingest
 * sends `pixels.ga4` (the GA4 destination gate, an active ga4 connection, no
 * rule or workspace redaction: GA4's tag collects page URLs).
 *
 * WHAT DATALYR SENDS THROUGH IT (KEEP IN SYNC with ga4-payload.js):
 * - Purchases only (ingest maps only purchase triggers): GA4 merges this copy
 *   and the server's by transaction_id = the order reference (ga4TransactionId,
 *   parity cases in ./ga4-parity.json). GA4 has no key for any other event,
 *   so those are sent by the server alone, once.
 * - A purchase without an order reference is not sent (an empty
 *   transaction_id would merge every purchase into one).
 * - A purchase only as strong as the server copy (as for X): its trigger is in
 *   `values` and its value is above 0; the currency the server sends.
 * - No personal data, no user_id.
 * - Never next to another config of the same measurement id (the site's own
 *   gtag snippet, a Shopify app, a later gtag('config') for it): that install
 *   counts its own purchases, and a second copy could count twice. Checked
 *   before loading and again before every send; the server copy still goes
 *   (deduplicated by transaction_id).
 */
import type { PixelEvent, PixelLoadContext, PixelLoadStatus, PixelTrackContext } from '../destination-pixels';
import { appLovinOrderReference, appLovinText, configurationStrings, serverCurrency, serverEventValue, waitForParsedDocument } from './applovin';
import { xContents } from './x';

export const GA4_GTAG_SCRIPT = 'https://www.googletagmanager.com/gtag/js';
/** The gtag group this module's config joins (events without send_to go to 'default', never here). */
export const GA4_GROUP = 'datalyr_ga4';

export interface Ga4PixelConfig {
  enabled: boolean;
  /** The connection's measurement id (metadata.measurement_id). Public: it is in the site's gtag snippet. */
  measurement_id: string;
  /** DATALYR event name → 'purchase', for active website GA4 purchase rules. */
  events?: Record<string, string>;
  /** DATALYR event names whose browser copy may carry a value. */
  values?: string[];
  /** DATALYR event name → the rule's config.currency (the server's fallback before USD). */
  currencies?: Record<string, string>;
}

const MEASUREMENT_ID = /^G-[A-Z0-9]{4,20}$/i;
const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * transaction_id (shared/ids.mjs ga4TransactionId on the server): a purchase →
 * its order reference from the RAW id fields; anything else → none.
 */
export function ga4TransactionId(input: { purchase: boolean; properties: unknown }): string | undefined {
  return input.purchase ? appLovinOrderReference(input.properties) : undefined;
}

/** GA4 items (ga4-payload.js ga4Items: X's contents, renamed). */
export function ga4Items(properties: unknown): Array<Record<string, unknown>> {
  return xContents(properties).map((content) => {
    const item: Record<string, unknown> = {};
    if (content.content_id !== undefined) item.item_id = content.content_id;
    if (content.content_name !== undefined) item.item_name = content.content_name;
    if (content.content_type !== undefined) item.item_category = content.content_type;
    if (content.content_price !== undefined) item.price = content.content_price;
    if (content.num_items !== undefined) item.quantity = content.num_items;
    return item;
  }).slice(0, 200);
}

/** The purchase parameters, or null when this copy must not be sent. */
export function ga4PurchaseParameters(properties: unknown, { transactionId, sendValue, ruleCurrency, data, measurementId }:
  { transactionId: string | undefined; sendValue: boolean; ruleCurrency?: unknown; data?: unknown; measurementId: string }): Record<string, unknown> | null {
  if (!transactionId) return null;
  const source = data && typeof data === 'object' ? data : properties;
  const currency = serverCurrency(source, ruleCurrency);
  if (!currency || !sendValue) return null;
  const raw = serverEventValue(source);
  if (raw === undefined || !(raw > 0)) return null;
  const items = ga4Items(properties);
  return {
    send_to: measurementId,
    transaction_id: transactionId,
    value: round2(raw),
    currency,
    ...(items.length ? { items } : {}),
  };
}

// ---------------------------------------------------------------------------
// Another config of the same measurement id on the page
// ---------------------------------------------------------------------------

/** A gtag call in window.dataLayer (an `arguments` object or an array). */
function asCall(entry: unknown): unknown[] | null {
  if (!entry || typeof entry !== 'object' || typeof (entry as any).length !== 'number') return null;
  try { return Array.prototype.slice.call(entry); } catch { return null; }
}

/** A gtag('config', id, …) in dataLayer that is not ours (`ours`: our config's params object). */
export function foreignGa4Config(measurementId: string, ours: unknown): boolean {
  try {
    const layer = (window as any).dataLayer;
    if (!Array.isArray(layer)) return false;
    const wanted = measurementId.toUpperCase();
    for (const entry of layer) {
      const call = asCall(entry);
      if (!call || call[0] !== 'config' || String(call[1] || '').toUpperCase() !== wanted) continue;
      if (ours === undefined || call[2] !== ours) return true;
    }
  } catch { /* no signal */ }
  return false;
}

/** Another install of this measurement id is on the page (checked before loading). */
export function ga4ConfiguredOnPage(measurementId: string, shopifyPixels: unknown[] = [], doc?: Document): boolean {
  try {
    const host = window as any;
    if (host.google_tag_manager && host.google_tag_manager[measurementId]) return true;
    if (foreignGa4Config(measurementId, undefined)) return true;
    const root = doc || document;
    const escaped = measurementId.replace(/[^A-Za-z0-9-]/g, '');
    if (root.querySelector(`script[src^="${GA4_GTAG_SCRIPT}?id=${escaped}"]:not([data-datalyr-pixel])`)) return true;
    const scripts = root.getElementsByTagName('script');
    const call = new RegExp(`gtag\\s*\\(\\s*["']config["']\\s*,\\s*["']${escaped}["']`, 'i');
    for (let i = 0; i < scripts.length; i++) {
      const script = scripts[i];
      if (script.src || script.dataset?.datalyrPixel) continue;
      if (call.test(script.text || script.textContent || '')) return true;
    }
    if (shopifyPixels.some((entry: any) => configurationStrings(entry?.configuration).includes(measurementId))) return true;
  } catch { /* DOM access failed: no signal */ }
  return false;
}

export class Ga4Tag {
  private measurementId: string | null = null;
  /** Our config's params object: identifies our own config call in dataLayer. */
  private ownConfig: Record<string, unknown> | null = null;
  private companion = false;
  private pendingLogged = false;

  isCompanion(): boolean {
    return this.companion;
  }

  /**
   * Our own gtag commands. Always pushed to window.dataLayer as an `arguments`
   * object, exactly as Google's snippet does: gtag.js acts on `arguments`
   * entries only, and a page's window.gtag (the Container's Google tag stub, a
   * consent tool) may push plain Arrays, which gtag.js ignores. gtag.js reads
   * the dataLayer however window.gtag is defined, and applies consent mode itself.
   */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  private command(_name: string, _target: unknown, _params?: unknown): void {
    const host = window as any;
    host.dataLayer = host.dataLayer || [];
    // eslint-disable-next-line prefer-rest-params
    host.dataLayer.push(arguments);
  }

  async load(config: Ga4PixelConfig, ctx: PixelLoadContext): Promise<PixelLoadStatus> {
    if (this.ownConfig) return 'loaded';
    if (this.companion) return 'companion';
    const measurementId = typeof config?.measurement_id === 'string' ? config.measurement_id.trim() : '';
    if (!config || config.enabled !== true || !MEASUREMENT_ID.test(measurementId)) return 'blocked';
    if (!ctx.allowed()) return 'retry';
    await waitForParsedDocument(2000);
    if (!ctx.allowed()) return 'retry';
    if (ga4ConfiguredOnPage(measurementId, ctx.readShopifyPixels())) {
      this.companion = true;
      ctx.log('GA4: this measurement id is already configured on the page; the Container does not add a second one');
      return 'companion';
    }
    const host = window as any;
    host.dataLayer = host.dataLayer || [];
    const gtagLoaded = !!document.querySelector(`script[src^="${GA4_GTAG_SCRIPT}"]`);
    // The standard gtag queue function for the page, only when it has none.
    // Our own commands never go through window.gtag (see command()).
    if (typeof host.gtag !== 'function') {
      host.gtag = function gtag() {
        // eslint-disable-next-line prefer-rest-params
        host.dataLayer.push(arguments);
      };
    }
    if (!gtagLoaded) {
      this.command('js', new Date());
      const script = document.createElement('script');
      script.async = true;
      script.src = `${GA4_GTAG_SCRIPT}?id=${encodeURIComponent(measurementId)}`;
      script.dataset.datalyrPixel = 'ga4';
      document.head.appendChild(script);
    }
    const params: Record<string, unknown> = { groups: GA4_GROUP };
    this.command('config', measurementId, params);
    this.ownConfig = params;
    this.measurementId = measurementId;
    ctx.log('GA4 tag initialized', measurementId, gtagLoaded ? '(reusing the page\'s gtag.js)' : '');
    return 'loaded';
  }

  async track(config: Ga4PixelConfig, event: PixelEvent, ctx: PixelTrackContext): Promise<boolean> {
    if (!this.ownConfig || !this.measurementId || this.companion || !ctx.allowed()) return false;
    const measurementId = typeof config?.measurement_id === 'string' ? config.measurement_id.trim() : '';
    if (measurementId !== this.measurementId) return false;
    // A config of the same id added after ours (a GTM tag, a late snippet):
    // that install counts its own purchases. Stand down for the page.
    if (foreignGa4Config(measurementId, this.ownConfig)) {
      this.companion = true;
      ctx.log?.('GA4: another config of this measurement id appeared on the page; the Container stops sending');
      return false;
    }
    const events = config.events && typeof config.events === 'object' ? config.events : {};
    if (!Object.prototype.hasOwnProperty.call(events, event.name) || appLovinText(events[event.name]) !== 'purchase') return false;
    const transactionId = ga4TransactionId({ purchase: true, properties: event.ids ?? {} });
    const sendValue = Array.isArray(config.values) && config.values.includes(event.name);
    const currencies = config.currencies && typeof config.currencies === 'object' ? config.currencies : {};
    const ruleCurrency = Object.prototype.hasOwnProperty.call(currencies, event.name) ? currencies[event.name] : undefined;
    const parameters = ga4PurchaseParameters(event.properties, { transactionId, sendValue, ruleCurrency, data: event.data, measurementId });
    if (!parameters) return false;
    this.command('event', 'purchase', parameters);
    // Delivered once gtag.js has run (it registers google_tag_manager); until
    // then the call waits in dataLayer and is not reported delivered.
    if (!(window as any).google_tag_manager) {
      if (!this.pendingLogged) {
        this.pendingLogged = true;
        ctx.log?.('GA4: gtag.js has not run (yet); events wait in dataLayer and are not reported delivered');
      }
      return false;
    }
    return true;
  }
}
