/**
 * Page signals (remote config key `page_signals`): how fast a page was and what the visitor
 * did on it, as ONE small summary per page view, sent when the visitor leaves or hides the
 * page. Not an event: it goes to the replay endpoint.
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

// The click times and distances of the heatmap capture (replay/heat.ts), which is not part of dl.js.
export const SIGNAL_RAGE_CLICKS = 3;
export const SIGNAL_RAGE_WINDOW_MS = 1000;
export const SIGNAL_RAGE_RADIUS_PX = 30;
export const SIGNAL_DEAD_WAIT_MS = 2500;
export const SIGNAL_DEAD_REACT_MS = 100;

const LABELLED = 'a, input, select, textarea, button';
const ANSWERED_BY_BROWSER = 'a, input, select, textarea, video, audio, [contenteditable]';

export const SIGNALS_SAMPLE_SALT = 'signals:';
const MAX_SENDS = 10;
const MEASURE_MS = 250;
/** A browser reports a tap only after the next paint, often after the route change it caused. */
export const SIGNAL_LATE_MS = 1000;
export type SignalIds = [visitor: string, session: string];

export interface SignalsContext {
  workspaceId: string;
  sdkVersion: string;
  endpoint: string;
  /** The visitor and session now; null = a session outside the sample. */
  ids(): SignalIds | null;
  /** A route change already happened: the load times belong to a page view that is over. */
  routed: boolean;
  /** When the page was first hidden, Infinity = never: used where the browser keeps no record. */
  hiddenAt: number;
  /** Consent, read again at every send. */
  allowed(): boolean;
  /** Only for a site that reports its pages itself (trackSPA: false): was the page in the address reported? */
  reported?(): boolean;
}

interface View {
  id: string;
  ids: SignalIds | null; // whose view it is, whatever happens after
  path: string;
  unreported: boolean; // not a page the site reports: never sent
  start: number; // performance.now() clock
  at: number; // the same moment, epoch ms: one value for every send of this view
  load: boolean;
  lcp: number | null;
  fcp: number | null;
  cls: number | null;
  shift: { sum: number; first: number; last: number };
  taps: Array<[id: number, ms: number]>;
  tapsBefore: number;
  tapsAfter: number | null; // null until the view is over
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

/** The path the browser opened: a router may have moved on before the SDK started. */
export function openedPath(): string {
  try {
    return new URL(performance.getEntriesByType('navigation')[0].name).pathname;
  } catch {
    return window.location.pathname;
  }
}

export class PageSignals {
  private view!: View;
  private last: View | null = null; // over, waiting for its late entries
  private lastTimer: ReturnType<typeof setTimeout> | undefined;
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
      // Loaded ahead of a visit that may never come: the page view starts when it is shown.
      if ((document as any).prerendering) {
        this.on(document, 'prerenderingchange', () => { this.stop(); this.start(); });
        return;
      }
      const entries = (type: string): any[] => performance.getEntriesByType?.(type) ?? [];
      this.types = typeof PerformanceObserver === 'undefined' ? [] : PerformanceObserver.supportedEntryTypes ?? [];
      this.activation = entries('navigation')[0]?.activationStart || 0;
      const states = entries('visibility-state'); // Chromium only
      const hidden = states.find((e) => e.name === 'hidden' && e.startTime >= this.activation);
      if (hidden) this.hiddenAt = hidden.startTime;
      else if (!states.length && this.ctx.hiddenAt < Infinity) this.hiddenAt = this.ctx.hiddenAt;
      else if (document.visibilityState === 'hidden') this.hiddenAt = 0;
      this.newView(!this.ctx.routed);

      this.on(document, 'click', (e) => this.click(e as MouseEvent));
      this.on(document, 'submit', () => this.settleAll()); // the next page may take its time
      this.on(window, 'scroll', () => { this.reacted(true); this.measureSoon(MEASURE_MS); });
      // Text was selected. A plain click moves the caret, which is the same event and no answer.
      this.on(document, 'selectionchange', () => { if (document.getSelection()?.isCollapsed === false) this.reacted(true); });
      // Not capture: a missing image is not a script error. Nor is the browser's own ResizeObserver notice.
      this.on(window, 'error', (e) => { if (!/^ResizeObserver/.test((e as ErrorEvent).message)) this.view.err++; }, false);
      this.on(window, 'unhandledrejection', () => { this.view.err++; });
      this.on(document, 'visibilitychange', () => (document.visibilityState === 'hidden' ? this.leave() : this.back()));
      this.on(window, 'pagehide', () => this.leave());
      this.on(window, 'pageshow', () => this.back());
      if (this.ctx.reported) {
        // The site may leave for a page it does not report: nobody tells the SDK, and that page is not measured.
        // Only the path is compared: reading the ids would keep a session alive in an idle tab.
        const moved = (): void => { if (this.path() !== this.view.path) this.routeChanged(); };
        const { navigation } = window as any;
        // currentEntry: a page can have an element or a variable of the same name.
        if (navigation?.currentEntry && navigation.addEventListener) this.on(navigation, 'currententrychange', moved);
        else {
          const timer = setInterval(moved, 1000);
          this.removers.push(() => clearInterval(timer));
        }
      }

      this.observe('largest-contentful-paint', (e) => {
        const view = this.viewAt(e);
        if (view?.load && e.startTime < this.hiddenAt) view.lcp = Math.max(0, e.startTime - this.activation);
      });
      this.observe('paint', (e) => {
        const view = this.viewAt(e);
        if (view?.load && e.name === 'first-contentful-paint' && e.startTime < this.hiddenAt) view.fcp = Math.max(0, e.startTime - this.activation);
      });
      this.observe('layout-shift', (e) => this.shifted(e));
      if (this.types.includes('event')) {
        this.observe('event', (e) => this.tapped(e), { durationThreshold: 16 });
        this.observe('first-input', (e) => this.tapped(e)); // also when it was fast
      }
    } catch {
      // never break the page
    }
  }

  /**
   * A route change, or another visitor on this page (a logout): the page view is over. An
   * anchor or a query change is not one. It is sent a moment later, with its last tap.
   */
  routeChanged(): void {
    try {
      const { view } = this;
      if (!view) return;
      if (this.path() === view.path && this.ctx.ids()?.[0] === view.ids?.[0]) {
        if (view.unreported) view.unreported = this.unreported();
        return;
      }
      this.flush();
      if (!this.sent) {
        this.close();
        view.tapsAfter = tapCount();
        this.last = view;
        this.lastTimer = setTimeout(() => this.flush(), SIGNAL_LATE_MS);
      }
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
    clearTimeout(this.lastTimer);
    this.last = null;
  }

  private unreported(): boolean {
    return this.ctx.reported?.() === false;
  }

  private newView(load: boolean): void {
    this.settleAll();
    if (this.measureTimer) clearTimeout(this.measureTimer); // it would measure the new page where the old one was scrolled to
    this.measureTimer = null;
    const start = load ? this.activation : now();
    const hidden = document.visibilityState === 'hidden';
    this.view = {
      id: generateUUID(), ids: this.ctx.ids(), path: this.path(), unreported: this.unreported(), start, at: Math.round(Date.now() - now() + start), load, lcp: null, fcp: null,
      cls: this.types.includes('layout-shift') ? 0 : null, shift: { sum: 0, first: 0, last: 0 },
      taps: [], tapsBefore: load ? 0 : tapCount(), tapsAfter: null,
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
      const observer = new PerformanceObserver((list) => { try { list.getEntries().forEach(handler); } catch { /* never break the page */ } });
      observer.observe({ type, buffered: true, ...options } as PerformanceObserverInit);
      this.observers.push([observer, handler]);
    } catch {
      // not measured
    }
  }

  /** The page view an entry belongs to, by when it happened. */
  private viewAt(entry: any): View | null {
    if (entry.startTime >= this.view.start || this.view.load) return this.view;
    return this.last && entry.startTime >= this.last.start ? this.last : null;
  }

  /** CLS: the worst burst of layout shifts (gaps under 1 s, at most 5 s), not those a tap caused. */
  private shifted(entry: any): void {
    const view = this.viewAt(entry);
    if (!view || entry.hadRecentInput || entry.startTime < view.start) return;
    const { shift } = view;
    if (shift.sum && entry.startTime - shift.last < 1000 && entry.startTime - shift.first < 5000) shift.sum += entry.value;
    else { shift.sum = entry.value; shift.first = entry.startTime; }
    shift.last = entry.startTime;
    view.cls = Math.max(view.cls ?? 0, shift.sum);
  }

  /** INP: keep the ten slowest interactions; one interaction reports several entries. */
  private tapped(entry: any): void {
    const view = this.viewAt(entry);
    if (!view || !entry.interactionId || entry.startTime < view.start) return;
    const same = view.taps.find((tap) => tap[0] === entry.interactionId);
    if (same) same[1] = Math.max(same[1], entry.duration);
    else view.taps.push([entry.interactionId, entry.duration]);
    view.taps.sort((a, b) => b[1] - a[1]).splice(10);
  }

  private click(event: MouseEvent): void {
    const target = event.target as Element | null;
    // The browser clicks a label's field as well, at the same place: that second click counts.
    if (target?.closest?.('label') && !target.closest(LABELLED)) return;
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
    // Not counted: what the browser itself answers without a change to the page, and a component whose inside is not watched.
    if (!target?.closest || target.closest(ANSWERED_BY_BROWSER) || typeof MutationObserver === 'undefined'
      || event.composedPath?.().some((part) => (part as Element).shadowRoot)) return;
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
    this.close();
    this.flush();
    this.measure();
    this.send(this.view);
    this.hiddenAt = Math.min(this.hiddenAt, now());
  }

  /** The visitor stops looking at the page view. */
  private close(): void {
    const { view } = this;
    this.drain();
    if (view.since !== null) view.visible += now() - view.since;
    view.since = null;
    this.sent = true;
  }

  private drain(): void {
    for (const [observer, handler] of this.observers) observer.takeRecords().forEach(handler);
  }

  /** Send the page view that is over. Also runs from a timer. */
  private flush(): void {
    clearTimeout(this.lastTimer);
    if (!this.last) return;
    const view = this.last;
    try {
      this.drain();
    } catch {
      // its late entries are missing
    }
    this.last = null;
    this.send(view);
  }

  private send(view: View): void {
    try {
      this.post(view);
    } catch {
      // never break the page
    }
  }

  private post(view: View): void {
    const { ctx } = this;
    if (!view.ids || view.unreported || view.n >= MAX_SENDS || !ctx.allowed()) return;
    // The slowest interaction, leaving one out for every 50.
    const tap = view.taps[Math.min(view.taps.length - 1, Math.floor(((view.tapsAfter ?? tapCount()) - view.tapsBefore) / 50))];
    const body = JSON.stringify({
      w: ctx.workspaceId, v: view.ids[0], s: view.ids[1], p: view.id, n: ++view.n, sv: ctx.sdkVersion,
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
