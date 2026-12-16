/**
 * Pinterest Tag, part of dl.pixels.<v>.js (never in dl.js). V1.1 P18 W1,
 * paired with the Pinterest Conversions API sender (datalyr/datalyr
 * infra/cloudflare/postback/platforms/pinterest.js, P17 D1).
 *
 * Loaded as Pinterest's base code does: a queueing `pintrk` stub, then
 * s.pinimg.com/ct/core.js, then pintrk('load', <tag id>) and pintrk('page').
 * pintrk('page') is Pinterest's init ping, not a page-visit conversion
 * (Pinterest: only pintrk('track', 'pagevisit') dedups with a server
 * page_visit), so it cannot double count against a server page_visit rule.
 * LIVE-TEST CHECK at switch-on: Ads Manager shows no extra PageVisit events
 * from the Tag on a test site.
 *
 * Conversions go out as
 *   pintrk('track', <tag event>, { event_id, value, currency, order_id })
 * - Only events ingest names in `events` (active website Pinterest rules; rules
 *   with conditions, redaction or server-only money gates stay server-side).
 *   The name there is the Conversions API event_name the sender uses (shared
 *   function on the worker side); the Tag spells it without underscores
 *   (PINTEREST_TAG_EVENTS).
 * - event_id: the DATALYR event id the SDK generated for track() (the ingested
 *   copy's event_id, which the sender sends). Pinterest keeps the first copy.
 * - order_id only on checkout: the order reference read exactly as the server
 *   reads it (appLovinOrderReference = shared/ids.mjs orderReference).
 * - value + currency only where ingest says the server sends the event's own
 *   value (`values`), read as the server reads it; a checkout only when it can
 *   be as strong as the server copy (value allowed and above 0).
 * - No personal data from the browser (no em in pintrk('load')).
 * Parity cases: ./pinterest-parity.json (verbatim copy of the worker's
 * postback/tests/__fixtures__/pinterest-pixel-parity.json; sha256 pinned).
 *
 * Other installs: never next to another Pinterest Tag (theme code, GTM, a
 * Shopify app). Checked before loading, and before every send: another
 * core.js, a base-code snippet, or a call on our stub the Container did not
 * make (a later install reusing our window.pintrk) makes us stand down. When
 * core.js replaces our stub with Pinterest's own pintrk we keep sending
 * through it.
 */
import type { PixelEvent, PixelLoadContext, PixelLoadStatus, PixelTrackContext } from '../destination-pixels';
import { appLovinOrderReference, appLovinText, configurationStrings, serverCurrency, serverEventValue, waitForParsedDocument } from './applovin';

export const PINTEREST_TAG_SCRIPT = 'https://s.pinimg.com/ct/core.js';

export interface PinterestPixelConfig {
  enabled: boolean;
  /** The connection's Pinterest Tag ID (metadata.tag_id). Public: it is in Pinterest's base code. */
  tag_id: string;
  /** DATALYR event name → Conversions API event_name, from active website Pinterest rules. */
  events?: Record<string, string>;
  /** DATALYR event names whose browser copy may carry a value. */
  values?: string[];
  /** DATALYR event name → the rule's config.currency (the server's fallback before USD). */
  currencies?: Record<string, string>;
}

/** Conversions API event_name → the Tag's spelling (worker shared/pinterest-events.mjs PINTEREST_TAG_EVENT_NAMES). */
export const PINTEREST_TAG_EVENTS: Readonly<Record<string, string>> = Object.freeze({
  checkout: 'checkout', add_to_cart: 'addtocart', lead: 'lead', signup: 'signup',
  page_visit: 'pagevisit', view_category: 'viewcategory', search: 'search', custom: 'custom',
});

const TAG_ID = /^\d{1,30}$/;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const own = (object: unknown, key: string): boolean => !!object && typeof object === 'object' && Object.prototype.hasOwnProperty.call(object, key);

/** The Conversions API event_name ingest gave this DATALYR event, or null. */
export function pinterestEventNameFor(eventName: string, config: Pick<PinterestPixelConfig, 'events'>): string | null {
  const events = config?.events;
  if (!own(events, eventName)) return null;
  const name = appLovinText((events as Record<string, unknown>)[eventName]);
  return name && own(PINTEREST_TAG_EVENTS, name) ? name : null;
}

/**
 * The parameters of one pintrk('track') call, or null when the event must not
 * be sent: no shared id, a currency the server would reject, or a checkout
 * weaker than the server copy. `ids` are the RAW id fields (PixelEvent.ids).
 */
export function pinterestEventParameters(input: {
  name: string; eventId?: string; ids?: unknown; properties?: unknown; data?: unknown; sendValue: boolean; ruleCurrency?: unknown;
}): Record<string, unknown> | null {
  const eventId = appLovinText(input.eventId);
  if (!eventId) return null;
  const props = input.properties && typeof input.properties === 'object' ? input.properties : {};
  const source = input.data && typeof input.data === 'object' ? input.data : props;
  const raw = input.sendValue ? serverEventValue(source) : undefined;
  const value = raw !== undefined && raw >= 0 ? round2(raw) : undefined;
  const checkout = input.name === 'checkout';
  if (checkout && !(value !== undefined && value > 0)) return null;
  const params: Record<string, unknown> = { event_id: eventId };
  if (value !== undefined) {
    const currency = serverCurrency(source, input.ruleCurrency);
    if (!currency) return null;
    params.value = value;
    params.currency = currency;
  }
  if (checkout) {
    const orderId = appLovinOrderReference(input.ids ?? {});
    if (orderId) params.order_id = orderId;
  }
  return params;
}

// ---------------------------------------------------------------------------
// Other Pinterest Tag installs on the page
// ---------------------------------------------------------------------------

const FOREIGN_SCRIPT_SELECTOR = 'script[src*="s.pinimg.com/ct/core.js"]:not([data-datalyr-pixel])';
const SNIPPET_URL = /s\.pinimg\.com\/ct\/core\.js/;
const SNIPPET_CALL = /\bpintrk\s*\(\s*["']load["']/;

/** Another Pinterest Tag install is on the page (checked before loading ours). */
export function pinterestTagOnPage(tagId: string, shopifyPixels: unknown[] = [], doc?: Document): boolean {
  try {
    const host = typeof window !== 'undefined' ? (window as any) : undefined;
    if (host && host.pintrk && !host.pintrk.__datalyr) return true;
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
    const wanted = String(tagId || '').trim();
    if (wanted && shopifyPixels.some((entry: any) => configurationStrings(entry?.configuration).includes(wanted))) return true;
  } catch { /* DOM access failed: no signal */ }
  return false;
}

export class PinterestTag {
  private stub: any = null;
  private tagId: string | null = null;
  private companion = false;
  private calling = false;
  private queuedLogged = false;

  isCompanion(): boolean {
    return this.companion;
  }

  /** One call through window.pintrk, marked as the Container's own. */
  private call(fn: any, ...args: unknown[]): void {
    this.calling = true;
    try { fn(...args); } finally { this.calling = false; }
  }

  async load(config: PinterestPixelConfig, ctx: PixelLoadContext): Promise<PixelLoadStatus> {
    if (this.stub) return 'loaded';
    const tagId = appLovinText(config?.tag_id) ?? '';
    if (!config || config.enabled !== true || !TAG_ID.test(tagId)) return 'blocked';
    if (!ctx.allowed()) return 'retry';
    await waitForParsedDocument(2000);
    if (!ctx.allowed()) return 'retry';
    if (pinterestTagOnPage(tagId, ctx.readShopifyPixels())) {
      this.companion = true;
      ctx.log('Pinterest Tag already on this page; the Container does not load a second one');
      return 'companion';
    }
    const host = window as any;
    if (!host.pintrk) {
      const self = this;
      // Pinterest's base code, plus one flag: a call the Container did not
      // make (another install reusing this stub) is noted, and we stand down.
      const stub: any = function (...args: unknown[]) {
        if (!self.calling) stub.__foreign = true;
        stub.queue.push(args);
      };
      stub.queue = [];
      stub.version = '3.0';
      stub.__datalyr = true;
      host.pintrk = stub;
      const script = document.createElement('script');
      script.async = true;
      script.src = PINTEREST_TAG_SCRIPT;
      script.dataset.datalyrPixel = 'pinterest';
      const first = document.getElementsByTagName('script')[0];
      if (first?.parentNode) first.parentNode.insertBefore(script, first);
      else document.head.appendChild(script);
    }
    this.stub = host.pintrk;
    this.call(host.pintrk, 'load', tagId);
    this.call(host.pintrk, 'page');
    this.tagId = tagId;
    ctx.log('Pinterest Tag initialized');
    return 'loaded';
  }

  /**
   * Before every send. 'ours': our stub, only our calls. 'replaced': core.js
   * put Pinterest's own pintrk in place: adopt it. 'foreign': another install
   * (its core.js, or a call on our stub we did not make).
   */
  private state(): 'ours' | 'replaced' | 'foreign' {
    try {
      if (document.querySelector(FOREIGN_SCRIPT_SELECTOR)) return 'foreign';
      const current = (window as any).pintrk;
      if (typeof current !== 'function') return 'foreign';
      if (current === this.stub) return current.__foreign ? 'foreign' : 'ours';
      // Our stub saw another caller before core.js replaced it.
      if (this.stub && this.stub.__datalyr && this.stub.__foreign) return 'foreign';
      return 'replaced';
    } catch {
      return 'foreign';
    }
  }

  async track(config: PinterestPixelConfig, event: PixelEvent, ctx: PixelTrackContext): Promise<boolean> {
    if (!this.stub || !this.tagId || this.companion || !ctx.allowed()) return false;
    if (appLovinText(config?.tag_id) !== this.tagId) return false;
    const state = this.state();
    if (state === 'foreign') {
      this.companion = true;
      ctx.log?.('Pinterest Tag: another install is on the page; the Container stops sending');
      return false;
    }
    if (state === 'replaced') this.stub = (window as any).pintrk;
    const name = pinterestEventNameFor(event.name, config);
    if (!name) return false;
    const currencies = config.currencies && typeof config.currencies === 'object' ? config.currencies : {};
    const parameters = pinterestEventParameters({
      name, eventId: event.eventId, ids: event.ids ?? {}, properties: event.properties, data: event.data,
      sendValue: Array.isArray(config.values) && config.values.includes(event.name),
      ruleCurrency: own(currencies, event.name) ? currencies[event.name] : undefined,
    });
    if (!parameters) return false;
    const pintrk = (window as any).pintrk;
    if (typeof pintrk !== 'function') return false;
    this.call(pintrk, 'track', PINTEREST_TAG_EVENTS[name], parameters);
    // Delivered only once core.js has replaced the stub; until then the call
    // waits in the queue (sent if core.js arrives; blocked, it never leaves).
    if (pintrk.__datalyr) {
      if (!this.queuedLogged) {
        this.queuedLogged = true;
        ctx.log?.('Pinterest Tag: core.js has not run (yet); events wait in its queue and are not reported delivered');
      }
      return false;
    }
    return true;
  }
}
