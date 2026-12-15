/**
 * Meta pixel watch (remote config key `meta_pixel_watch`): DETECT ONLY.
 *
 * Counts fbq('track' | 'trackCustom' | 'trackSingle' | 'trackSingleCustom', ...)
 * calls on the page that DATALYR's container did not make (another tool, the
 * theme, a tag manager), per Meta event name. Every call goes through to the
 * real fbq unchanged: nothing is blocked, altered, delayed or reordered.
 *
 * How: window.fbq is replaced by a Proxy of itself whose apply trap counts and
 * then calls the original with the same this and arguments; every property
 * (queue, callMethod, loaded, version, push, ...) reads and writes through to
 * the original. An fbq created later is wrapped when it is assigned (an
 * accessor on window.fbq), or, where that cannot be installed, by a short poll
 * (every 500 ms, 30 s). Calls already in fbq.queue when the watch starts are
 * counted once. The container marks its own calls with asOwnMetaCall().
 * Nothing here throws.
 */
const TRACK_METHODS: Record<string, number> = { track: 1, trackCustom: 1, trackSingle: 2, trackSingleCustom: 2 };
const MAX_NAMES = 50;

// Meta Pixel standard events (reference verified 2026-09-15:
// https://developers.facebook.com/documentation/meta-pixel/reference).
// Also used by container.ts.
export const META_STANDARD_EVENTS = new Set([
  'PageView', 'AddPaymentInfo', 'AddToCart', 'AddToWishlist', 'CompleteRegistration',
  'Contact', 'CustomizeProduct', 'Donate', 'FindLocation', 'InitiateCheckout',
  'Lead', 'Purchase', 'Schedule', 'Search', 'StartTrial', 'SubmitApplication',
  'Subscribe', 'ViewContent',
]);
/** Every non-standard event name counts here: free text never leaves the page (no PII). */
export const META_CUSTOM_BUCKET = 'custom';
export const META_WATCH_POLL_MS = 500;
export const META_WATCH_POLL_FOR_MS = 30 * 1000;

let ownDepth = 0;

/** Run fn as a call made by DATALYR itself (not counted by the watch). */
export function asOwnMetaCall<T>(fn: () => T): T {
  ownDepth++;
  try { return fn(); } finally { ownDepth--; }
}

function eventName(args: ArrayLike<unknown>): string | null {
  const at = TRACK_METHODS[String(args[0])];
  if (!at) return null;
  const name = args[at];
  if (typeof name !== 'string' || !name) return null;
  return META_STANDARD_EVENTS.has(name) ? name : META_CUSTOM_BUCKET;
}

export class MetaPixelWatch {
  private counts: Record<string, number> = {};
  private proxies = new WeakSet<object>();
  private targets = new WeakMap<object, unknown>();
  private accessor = false;
  private value: unknown = undefined;
  private poll: ReturnType<typeof setInterval> | null = null;
  private started = false;

  /** Other tools' Meta pixel calls so far, per event name. */
  snapshot(): Record<string, number> {
    return { ...this.counts };
  }

  private record(args: ArrayLike<unknown>): void {
    const name = eventName(args);
    if (!name) return;
    if (!(name in this.counts) && Object.keys(this.counts).length >= MAX_NAMES) return;
    this.counts[name] = (this.counts[name] || 0) + 1;
  }

  private wrap(fbq: unknown): unknown {
    if (typeof fbq !== 'function' || this.proxies.has(fbq as object) || typeof Proxy === 'undefined') return fbq;
    try {
      const queue = (fbq as any).queue;
      if (queue && typeof queue.length === 'number') {
        for (let i = 0; i < queue.length; i++) if (queue[i]) this.record(queue[i]);
      }
    } catch { /* counting only */ }
    const proxy = new Proxy(fbq as (...args: unknown[]) => unknown, {
      apply: (target, thisArg, args) => {
        if (ownDepth === 0) { try { this.record(args); } catch { /* never in the way */ } }
        return Reflect.apply(target, thisArg, args);
      },
    });
    this.proxies.add(proxy);
    this.targets.set(proxy, fbq);
    return proxy;
  }

  start(): void {
    if (this.started || typeof window === 'undefined' || typeof Proxy === 'undefined') return;
    this.started = true;
    const host = window as any;
    try {
      const current = host.fbq;
      if (typeof current === 'function') {
        host.fbq = this.wrap(current);
        return;
      }
      const own = Object.getOwnPropertyDescriptor(window, 'fbq');
      if (own && !own.configurable) throw new Error('fbq not configurable');
      this.value = current;
      Object.defineProperty(window, 'fbq', {
        configurable: true,
        enumerable: true,
        get: () => this.value,
        set: (next: unknown) => { this.value = this.wrap(next); },
      });
      this.accessor = true;
    } catch {
      this.startPoll();
    }
  }

  private startPoll(): void {
    const host = window as any;
    const until = Date.now() + META_WATCH_POLL_FOR_MS;
    this.poll = setInterval(() => {
      try {
        const current = host.fbq;
        if (typeof current === 'function' && !this.proxies.has(current)) {
          host.fbq = this.wrap(current);
        }
        if (typeof current === 'function' || Date.now() > until) this.stopPoll();
      } catch {
        this.stopPoll();
      }
    }, META_WATCH_POLL_MS);
  }

  private stopPoll(): void {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
  }

  /** Leave window.fbq as a plain property holding what the page last assigned (unwrapped). */
  stop(): void {
    this.stopPoll();
    if (!this.started) return;
    this.started = false;
    try {
      const host = window as any;
      const unwrap = (value: unknown) => (value && this.proxies.has(value as object) ? this.targets.get(value as object) : value);
      if (this.accessor) {
        const value = unwrap(this.value);
        this.accessor = false;
        Object.defineProperty(window, 'fbq', { configurable: true, enumerable: true, writable: true, value });
      } else if (this.proxies.has(host.fbq)) {
        host.fbq = unwrap(host.fbq);
      }
    } catch { /* leave as is */ }
  }
}
