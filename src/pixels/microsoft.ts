/**
 * Microsoft Advertising UET tag, part of dl.pixels.<v>.js (never in dl.js).
 * V1.1 P18 (scope row W3).
 *
 * Loaded exactly as Microsoft's base code does: a `uetq` queue, bat.bing.com/bat.js,
 * and on load `uetq = new UET({ ti: <tag id>, q: uetq })` + push('pageLoad'),
 * which is the tag's page view. Conversions go out as
 *   uetq.push('event', <event action>, { event_id, revenue_value, currency })
 *
 * WHAT LOADING IT MEANS. Once loaded, the UET tag does its own tracking under
 * Microsoft's terms (page loads, its _uetsid / _uetvid cookies, the page URL).
 * It is loaded only with marketing consent, without a DNT / GPC / US opt-out
 * signal, and only for a workspace whose active microsoft-ads connection and
 * the Microsoft destination gate let ingest send `pixels.microsoft` (OFF).
 * Ingest also withholds it while any Microsoft rule carries its own field
 * filter (the tag would collect page URLs the server strips).
 *
 * WHAT DATALYR SENDS THROUGH IT (KEEP IN SYNC with the postback sender,
 * infra/cloudflare/postback/platforms/microsoft.js and lib/microsoft-uet.js
 * in datalyr/datalyr): Microsoft counts a conversion once when the tag and
 * the Conversions API send the same tag id, eventId and eventName.
 * - Only events with an active website Microsoft rule, under that rule's event
 *   action (ingest's `events`, built by the server's own microsoftEventName).
 *   Page views are never sent as events: push('pageLoad') counts them.
 * - event_id = the DATALYR event id the SDK generated for the event (the
 *   ingested copy's event_id, the server's eventId). No id, no send.
 * - A value only where ingest says the server sends the event's own value
 *   (`values`), read as the server reads it; a purchase only when its value is
 *   above 0 (the server skips a $0 purchase). No order id, no personal data.
 * - Never next to another UET install (theme code, GTM, a Shopify app): checked
 *   before loading and before every send. A call on our queue that the
 *   Container did not make (another install reusing it) makes us stand down.
 *
 * Parity cases: src/pixels/__fixtures__/microsoft-event-id-parity.json, a
 * byte-identical copy of the server's (sha256 pinned on both sides).
 */
import type { PixelEvent, PixelLoadContext, PixelLoadStatus, PixelTrackContext } from '../destination-pixels';
import { appLovinText, configurationStrings, serverCurrency, serverEventValue, waitForParsedDocument } from './applovin';

export const MICROSOFT_UET_SCRIPT = 'https://bat.bing.com/bat.js';

export interface MicrosoftPixelConfig {
  enabled: boolean;
  /** The connection's UET tag id (metadata.pixel_id). Public: it is in the UET base code. */
  tag_id: string;
  /** DATALYR event name → UET event action, from active website Microsoft rules. */
  events?: Record<string, string>;
  /** DATALYR event names whose browser copy may carry a value. */
  values?: string[];
  /** DATALYR event name → the rule's config.currency (the server's fallback before USD). */
  currencies?: Record<string, string>;
}

const TAG_ID = /^\d{1,20}$/;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const PURCHASE_ACTIONS = new Set(['purchase', 'order_completed', 'order_paid', 'checkout.session.completed',
  'invoice.payment_succeeded', 'subscription_started', 'trial_converted']);

/** The event's UET action from ingest's map (already the server's eventName), or null. */
export function microsoftActionFor(eventName: string, config: Pick<MicrosoftPixelConfig, 'events'>): string | null {
  const events = config?.events && typeof config.events === 'object' ? config.events : {};
  if (!Object.prototype.hasOwnProperty.call(events, eventName)) return null;
  return appLovinText(events[eventName]) ?? null;
}

/**
 * The parameters of one push('event') call, or null when it must not be sent:
 * no shared id, a currency the server would reject, or a purchase weaker than
 * the server copy. Never personal data, never an order id.
 */
export function microsoftEventParameters(properties: unknown, { action, eventId, sendValue, ruleCurrency, data }:
  { action: string; eventId?: string; sendValue: boolean; ruleCurrency?: unknown; data?: unknown }): Record<string, unknown> | null {
  const id = appLovinText(eventId);
  if (!id) return null;
  const props = properties && typeof properties === 'object' ? properties : {};
  const source = data && typeof data === 'object' ? data : props;
  const raw = sendValue ? serverEventValue(source) : undefined;
  const value = raw !== undefined && raw >= 0 ? round2(raw) : undefined;
  if (PURCHASE_ACTIONS.has(action.trim().toLowerCase()) && !(value !== undefined && value > 0)) return null;
  const parameters: Record<string, unknown> = { event_id: id };
  if (value !== undefined) {
    const currency = serverCurrency(source, ruleCurrency);
    if (!currency) return null;
    parameters.revenue_value = value;
    parameters.currency = currency;
  }
  return parameters;
}

// ---------------------------------------------------------------------------
// Other UET installs on the page
// ---------------------------------------------------------------------------

const FOREIGN_SCRIPT_SELECTOR = 'script[src*="bat.bing.com/bat.js"]:not([data-datalyr-pixel])';
const SNIPPET_URL = /bat\.bing\.com\/bat\.js/;

/**
 * A window.uetq that a consent banner made and that holds only Microsoft
 * consent-mode calls (flat: 'consent', mode, settings), as Microsoft tells
 * sites to place before the tag. Not another install: the Container adopts it.
 */
export function microsoftConsentOnlyQueue(q: unknown): q is unknown[] {
  // Non-empty: `window.uetq = window.uetq || []` is the first line of every
  // other UET install, so an empty array is another install.
  if (!Array.isArray(q) || (q as any).__datalyr || q.length === 0 || q.length % 3 !== 0) return false;
  for (let i = 0; i < q.length; i += 3) if (q[i] !== 'consent') return false;
  return true;
}

/** Another UET install is on the page (checked before loading ours). */
export function microsoftTagOnPage(tagId: string, shopifyPixels: unknown[] = [], doc?: Document): boolean {
  try {
    const host = typeof window !== 'undefined' ? (window as any) : undefined;
    if (host && host.uetq && !host.uetq.__datalyr && !microsoftConsentOnlyQueue(host.uetq)) return true;
    const root = doc || (typeof document !== 'undefined' ? document : undefined);
    if (root) {
      if (root.querySelector(FOREIGN_SCRIPT_SELECTOR)) return true;
      const scripts = root.getElementsByTagName('script');
      for (let i = 0; i < scripts.length; i++) {
        const script = scripts[i];
        if (script.src || script.dataset?.datalyrPixel) continue;
        if (SNIPPET_URL.test(script.text || script.textContent || '')) return true;
      }
    }
    const wanted = String(tagId || '').trim();
    if (wanted && shopifyPixels.some((entry: any) => configurationStrings(entry?.configuration).includes(wanted))) return true;
  } catch { /* DOM access failed: no signal */ }
  return false;
}

export class MicrosoftUetTag {
  /** What window.uetq should be: our queue, then the UET object bat.js built from it. */
  private current: any = null;
  private tagId: string | null = null;
  private companion = false;
  private foreignCall = false;
  private sending = false;
  private queuedLogged = false;

  isCompanion(): boolean {
    return this.companion;
  }

  async load(config: MicrosoftPixelConfig, ctx: PixelLoadContext): Promise<PixelLoadStatus> {
    if (this.current) return 'loaded';
    const tagId = typeof config?.tag_id === 'string' ? config.tag_id.trim() : '';
    if (!config || config.enabled !== true || !TAG_ID.test(tagId)) return 'blocked';
    if (!ctx.allowed()) return 'retry';
    await waitForParsedDocument(2000);
    if (!ctx.allowed()) return 'retry';
    if (microsoftTagOnPage(tagId, ctx.readShopifyPixels())) {
      this.companion = true;
      ctx.log('UET tag already on this page; the Container does not load a second one');
      return 'companion';
    }
    const host = window as any;
    // The queue bat.js will adopt. Every push not made by the Container (another
    // install's snippet reusing window.uetq) is flagged: we stand down.
    // A consent banner's consent-only queue is adopted: its calls go first, and
    // its later consent calls are not another install.
    // Otherwise the queue opens with consent granted: the Container loads only
    // with marketing consent.
    const queue: any = microsoftConsentOnlyQueue(host.uetq) ? (host.uetq as unknown[]).slice()
      : ['consent', 'default', { ad_storage: 'granted' }];
    const push = Array.prototype.push;
    queue.push = (...args: unknown[]) => {
      if (!this.sending && args[0] !== 'consent') this.foreignCall = true;
      return push.apply(queue, args);
    };
    queue.__datalyr = true;
    host.uetq = queue;
    this.current = queue;
    this.tagId = tagId;
    const script = document.createElement('script');
    script.async = true;
    script.src = MICROSOFT_UET_SCRIPT;
    script.dataset.datalyrPixel = 'microsoft';
    script.onload = () => {
      // Microsoft's base code: replace the queue with the UET object, which
      // replays it, then count this page.
      try {
        if (host.uetq !== queue || typeof host.UET !== 'function') return;
        const uet = new host.UET({ ti: tagId, q: queue });
        // The same flag on the UET object: a push the Container did not make
        // (GTM or theme code reusing window.uetq) makes us stand down.
        const send = typeof uet.push === 'function' ? uet.push.bind(uet) : null;
        if (send) {
          uet.push = (...args: unknown[]) => {
            if (!this.sending && args[0] !== 'consent') this.foreignCall = true;
            return send(...args);
          };
        }
        host.uetq = uet;
        this.current = uet;
        this.sending = true;
        try { uet.push('pageLoad'); } finally { this.sending = false; }
      } catch { /* bat.js changed shape: sends stay queued, never reported delivered */ }
    };
    const anchor = document.getElementsByTagName('script')[0];
    if (anchor?.parentNode) anchor.parentNode.insertBefore(script, anchor);
    else document.head.appendChild(script);
    ctx.log('UET tag initialized');
    return 'loaded';
  }

  /**
   * Before every send. 'ours': window.uetq is still what the Container put
   * there (our onload does bat.js's swap itself). Anything else is 'foreign',
   * even a UET object for our own tag id: that is another install of the same
   * tag, whose own sends we would double.
   */
  private state(): 'ours' | 'foreign' {
    try {
      if (this.foreignCall || document.querySelector(FOREIGN_SCRIPT_SELECTOR)) return 'foreign';
      return (window as any).uetq === this.current ? 'ours' : 'foreign';
    } catch {
      return 'foreign';
    }
  }

  async track(config: MicrosoftPixelConfig, event: PixelEvent, ctx: PixelTrackContext): Promise<boolean> {
    if (!this.current || !this.tagId || this.companion || !ctx.allowed()) return false;
    const tagId = typeof config?.tag_id === 'string' ? config.tag_id.trim() : '';
    if (tagId !== this.tagId) return false;
    const state = this.state();
    if (state === 'foreign') {
      this.companion = true;
      ctx.log?.('UET tag: another install used window.uetq or added bat.js; the Container stops sending');
      return false;
    }
    const action = microsoftActionFor(event.name, config);
    if (!action) return false;
    const sendValue = Array.isArray(config.values) && config.values.includes(event.name);
    const currencies = config.currencies && typeof config.currencies === 'object' ? config.currencies : {};
    const ruleCurrency = Object.prototype.hasOwnProperty.call(currencies, event.name) ? currencies[event.name] : undefined;
    const parameters = microsoftEventParameters(event.properties, { action, eventId: event.eventId, sendValue, ruleCurrency, data: event.data });
    if (!parameters) return false;
    this.sending = true;
    try {
      this.current.push('event', action, parameters);
    } finally {
      this.sending = false;
    }
    // Delivered only once bat.js has built the UET object; until then the call
    // waits in the queue (sent if bat.js arrives); blocked, it never leaves.
    if (Array.isArray(this.current)) {
      if (!this.queuedLogged) {
        this.queuedLogged = true;
        ctx.log?.('UET tag: bat.js has not run (yet); events wait in its queue and are not reported delivered');
      }
      return false;
    }
    return true;
  }
}
