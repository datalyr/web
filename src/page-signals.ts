/**
 * Page signals (remote config key `page_signals`): how fast a page was and what the visitor
 * did on it, as ONE small summary per page view, sent when the visitor leaves or hides the
 * page. Not an event: it goes to the replay endpoint and is never billed.
 *
 *   lcp, fcp  ms until the largest / first content was shown (the page the visitor opened only)
 *   inp       ms, the slowest reaction to a tap, click or key
 *   cls       how much the layout jumped
 *   vis       ms the page was visible
 *   depth     deepest scroll, 0 to 1
 *   rage, dead, err   counts of repeated clicks, clicks nothing answered, script errors
 *
 * A figure the browser cannot measure is null, never 0 (LCP and INP need Safari 26.2, CLS
 * needs a Chromium browser). Nothing that was typed, clicked or shown is read.
 *
 * A visitor who hides the page and comes back sends the same page view again with a higher
 * `n` and the totals so far; the highest `n` counts.
 */
import { generateUUID, redactPath } from './utils';

// The click rules of the heatmap capture (replay/heat.ts), which is not part of dl.js.
export const SIGNAL_RAGE_CLICKS = 3;
export const SIGNAL_RAGE_WINDOW_MS = 1000;
export const SIGNAL_RAGE_RADIUS_PX = 30;
export const SIGNAL_DEAD_WAIT_MS = 2500;
export const SIGNAL_DEAD_REACT_MS = 100;

export const SIGNALS_SAMPLE_SALT = 'signals:';
const MAX_SENDS = 10;
const MEASURE_MS = 250;

export interface SignalsContext {
  workspaceId: string;
  sdkVersion: string;
  endpoint: string;
  visitorId: string;
  sessionId: string;
  /** A route change already happened: the load times belong to a page view that is over. */
  routed: boolean;
  /** Consent, read again at every send. */
  allowed(): boolean;
}

interface View {
  id: string;
  path: string;
  start: number; // performance.now() clock
  at: number; // the same moment, epoch ms: one value for every send of this view
  load: boolean;
  lcp: number | null;
  fcp: number | null;
  cls: number | null;
  shift: { sum: number; first: number; last: number };
  taps: Array<[id: number, ms: number]>;
  tapsBefore: number;
  visible: number;
  since: number | null; // visible since
  bottom: number;
  height: number;
  rage: number;
  dead: number;
  err: number;
  n: number;
}

const now = (): number => performance.now();
const tapCount = (): number => (performance as any).interactionCount || 0;
const whole = (n: number | null): number | null => (n === null ? null : Math.round(n));

export class PageSignals {
  private view!: View;
  private sent = false; // since the page was last visible
  private removers: Array<() => void> = [];
  private observers: Array<[PerformanceObserver, (entry: any) => void]> = [];
  private pending: Array<{ at: number; timer: ReturnType<typeof setTimeout> }> = [];
  private reactions: MutationObserver | null = null;
  private lastClick = { at: 0, x: 0, y: 0, n: 0 };
  private measureTimer: ReturnType<typeof setTimeout> | null = null;
  private activation = 0; // a prerendered page starts when it is shown
  private hiddenAt = Infinity;
  private types: readonly string[] = [];

  constructor(private readonly ctx: SignalsContext) {}

  start(): void {
    try {
      const entries = (type: string): any[] => performance.getEntriesByType?.(type) ?? [];
      this.types = typeof PerformanceObserver === 'undefined' ? [] : PerformanceObserver.supportedEntryTypes ?? [];
      this.activation = entries('navigation')[0]?.activationStart || 0;
      const hidden = entries('visibility-state').find((e) => e.name === 'hidden' && e.startTime >= this.activation);
      if (hidden) this.hiddenAt = hidden.startTime;
      else if (document.visibilityState === 'hidden') this.hiddenAt = 0;
      this.newView(!this.ctx.routed);

      this.on(document, 'click', (e) => this.click(e as MouseEvent));
      this.on(window, 'scroll', () => { this.reacted(true); this.measureSoon(MEASURE_MS); });
      // Text was selected. A plain click moves the caret, which is the same event and no answer.
      this.on(document, 'selectionchange', () => { if (document.getSelection()?.isCollapsed === false) this.reacted(true); });
      const failed = (): void => { this.view.err++; };
      this.on(window, 'error', failed, false); // not capture: a missing image is not a script error
      this.on(window, 'unhandledrejection', failed);
      this.on(document, 'visibilitychange', () => (document.visibilityState === 'hidden' ? this.leave() : this.back()));
      this.on(window, 'pagehide', () => this.leave());
      this.on(window, 'pageshow', () => this.back());

      this.observe('largest-contentful-paint', (e) => {
        if (this.view.load && e.startTime < this.hiddenAt) this.view.lcp = Math.max(0, e.startTime - this.activation);
      });
      this.observe('paint', (e) => {
        if (this.view.load && e.name === 'first-contentful-paint' && e.startTime < this.hiddenAt) this.view.fcp = Math.max(0, e.startTime - this.activation);
      });
      this.observe('layout-shift', (e) => this.shifted(e));
      if (this.types.includes('event')) {
        this.observe('event', (e) => this.tapped(e), { durationThreshold: 40 });
        this.observe('first-input', (e) => this.tapped(e)); // also when it was fast
      }
    } catch {
      // never break the page
    }
  }

  /** A route change: the page view on the old path is over. An anchor or a query change is not one. */
  routeChanged(): void {
    try {
      if (!this.view || this.path() === this.view.path) return;
      if (!this.sent) this.send(false);
      this.newView(false);
    } catch {
      // never break the page
    }
  }

  /** Consent withdrawn, or the instance is destroyed: nothing more is measured or sent. */
  stop(): void {
    for (const remove of this.removers.splice(0)) remove();
    for (const [observer] of this.observers.splice(0)) observer.disconnect();
    this.settleAll();
    if (this.measureTimer) clearTimeout(this.measureTimer);
    this.measureTimer = null;
  }

  private newView(load: boolean): void {
    this.settleAll();
    const start = load ? this.activation : now();
    const hidden = document.visibilityState === 'hidden';
    this.view = {
      id: generateUUID(), path: this.path(), start, at: Math.round(Date.now() - now() + start), load, lcp: null, fcp: null,
      cls: this.types.includes('layout-shift') ? 0 : null, shift: { sum: 0, first: 0, last: 0 },
      taps: [], tapsBefore: load ? 0 : tapCount(),
      visible: 0, since: hidden ? null : this.hiddenAt === Infinity ? start : now(),
      bottom: 0, height: 0, rage: 0, dead: 0, err: 0, n: 0,
    };
    this.sent = false;
    this.measureSoon(1000); // once the new page is drawn
  }

  private path(): string {
    return redactPath(window.location.pathname || '/').slice(0, 512);
  }

  private on(target: EventTarget, type: string, handler: (event: Event) => void, capture = true): void {
    const safe = (event: Event): void => { try { handler(event); } catch { /* never break the page */ } };
    const options = { capture, passive: true };
    target.addEventListener(type, safe, options);
    this.removers.push(() => target.removeEventListener(type, safe, options));
  }

  private observe(type: string, handler: (entry: any) => void, options: Record<string, unknown> = {}): void {
    if (!this.types.includes(type)) return;
    try {
      const observer = new PerformanceObserver((list) => list.getEntries().forEach(handler));
      observer.observe({ type, buffered: true, ...options } as PerformanceObserverInit);
      this.observers.push([observer, handler]);
    } catch {
      // not measured
    }
  }

  /** CLS: the worst burst of layout shifts (gaps under 1 s, at most 5 s), not those a tap caused. */
  private shifted(entry: any): void {
    const { view } = this;
    if (entry.hadRecentInput || entry.startTime < view.start) return;
    const { shift } = view;
    if (shift.sum && entry.startTime - shift.last < 1000 && entry.startTime - shift.first < 5000) shift.sum += entry.value;
    else { shift.sum = entry.value; shift.first = entry.startTime; }
    shift.last = entry.startTime;
    view.cls = Math.max(view.cls ?? 0, shift.sum);
  }

  /** INP: keep the ten slowest interactions; one interaction reports several entries. */
  private tapped(entry: any): void {
    const { view } = this;
    if (!entry.interactionId || entry.startTime < view.start) return;
    const same = view.taps.find((tap) => tap[0] === entry.interactionId);
    if (same) same[1] = Math.max(same[1], entry.duration);
    else view.taps.push([entry.interactionId, entry.duration]);
    view.taps.sort((a, b) => b[1] - a[1]).splice(10);
  }

  private click(event: MouseEvent): void {
    const at = Date.now();
    const { clientX: x, clientY: y } = event;
    const last = this.lastClick;
    const again = at - last.at < SIGNAL_RAGE_WINDOW_MS
      && Math.abs(x - last.x) <= SIGNAL_RAGE_RADIUS_PX && Math.abs(y - last.y) <= SIGNAL_RAGE_RADIUS_PX;
    this.lastClick = { at, x, y, n: again ? last.n + 1 : 1 };
    if (this.lastClick.n >= SIGNAL_RAGE_CLICKS) {
      this.view.rage++;
      return;
    }
    const target = event.target as Element | null;
    if (!target?.closest || target.closest('a, input') || typeof MutationObserver === 'undefined') return;
    // Dead: nothing on the page changed, scrolled or was selected. The page is watched only while a click waits.
    // Clicks wait equally long, so the first one waiting is the one whose time is up.
    this.pending.push({ at, timer: setTimeout(() => {
      this.pending.shift();
      this.view.dead++;
      if (!this.pending.length) this.settleAll();
    }, SIGNAL_DEAD_WAIT_MS) });
    if (!this.reactions) {
      this.reactions = new MutationObserver(() => this.settleAll());
      this.reactions.observe(document, { childList: true, subtree: true, attributes: true, characterData: true });
    }
  }

  /** A scroll or a selection answers only the clicks made just before it. */
  private reacted(recent: boolean): void {
    const from = recent ? Date.now() - SIGNAL_DEAD_REACT_MS : 0;
    this.pending = this.pending.filter((click) => {
      if (click.at < from) return true;
      clearTimeout(click.timer);
      return false;
    });
    if (!this.pending.length) {
      this.reactions?.disconnect();
      this.reactions = null;
    }
  }

  private settleAll(): void {
    this.reacted(false);
  }

  private measureSoon(ms: number): void {
    if (this.measureTimer) return;
    this.measureTimer = setTimeout(() => { this.measureTimer = null; this.measure(); }, ms);
  }

  private measure(): void {
    try {
      const { view } = this;
      if (this.path() !== view.path) return; // already the next page
      view.bottom = Math.max(view.bottom, (window.scrollY || 0) + (window.innerHeight || 0));
      view.height = Math.max(document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0);
    } catch {
      // not measured
    }
  }

  private back(): void {
    if (document.visibilityState === 'hidden') return;
    if (this.view.since === null) this.view.since = now();
    this.sent = false;
  }

  private leave(): void {
    if (this.sent) return;
    this.settleAll();
    this.send(true);
    this.hiddenAt = Math.min(this.hiddenAt, now());
  }

  private send(measure: boolean): void {
    const { view, ctx } = this;
    for (const [observer, handler] of this.observers) observer.takeRecords().forEach(handler);
    if (view.since !== null) view.visible += now() - view.since;
    view.since = null;
    this.sent = true;
    if (view.n >= MAX_SENDS || !ctx.allowed()) return;
    if (measure) this.measure();
    // The slowest interaction, leaving one out for every 50.
    const tap = view.taps[Math.min(view.taps.length - 1, Math.floor((tapCount() - view.tapsBefore) / 50))];
    const body = JSON.stringify({
      w: ctx.workspaceId, v: ctx.visitorId, s: ctx.sessionId, p: view.id, n: ++view.n, sv: ctx.sdkVersion,
      t: view.at, path: view.path, nav: view.load ? 'load' : 'route',
      lcp: whole(view.lcp), fcp: whole(view.fcp), inp: tap ? whole(tap[1]) : null,
      cls: view.cls === null ? null : Math.round(view.cls * 1e4) / 1e4,
      vis: Math.round(view.visible),
      depth: view.height > 0 ? Math.round(Math.min(1, view.bottom / view.height) * 1e4) / 1e4 : null,
      rage: view.rage, dead: view.dead, err: view.err,
    });
    const url = `${ctx.endpoint}?mode=signals`;
    // A plain text body needs no preflight request, so it survives the page.
    if (navigator.sendBeacon?.(url, body)) return;
    fetch(url, { method: 'POST', body, keepalive: true, mode: 'no-cors' }).catch(() => undefined);
  }
}
