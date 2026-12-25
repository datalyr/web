/**
 * Early-call queue.
 *
 * A page can paste a tiny inline stub above the script tag so calls made
 * before dl.js has loaded are kept instead of lost (see README, "Calls before
 * the script loads"). The stub is a plain object on `window.datalyr` with
 * `__dl_stub: 1`, a `q` array and one function per method that pushes
 * `[methodName, ...args]` onto `q`.
 *
 * When the SDK starts and finds that stub, it creates the real instance in its
 * place, takes the queued calls (at most MAX_EARLY_CALLS) and replays them once
 * init() has run: consent calls first, then every other call in the order the
 * page made it (identify and reset are not moved). Unknown methods are dropped. Nothing here throws.
 *
 * No stub on the page = nothing in this file runs (the SDK behaves exactly as
 * before).
 */

export const MAX_EARLY_CALLS = 100;

/** Consent calls: replayed before anything else. */
const CONSENT_METHODS = new Set(['setConsent', 'optOut', 'optIn']);
/** Every method the stub may queue (besides init, handled separately). */
const REPLAYABLE_METHODS = new Set([
  'setConsent',
  'optOut',
  'optIn',
  'identify',
  'track',
  'page',
  'screen',
  'group',
  'alias',
  'reset',
  'setSuperProperties',
  'unsetSuperProperty',
  'trackAppDownloadClick',
  'experiment',
  'flush',
]);

export interface EarlyCall {
  method: string;
  args: unknown[];
}

export interface EarlyCallStub {
  __dl_stub?: unknown;
  q?: unknown;
  [key: string]: unknown;
}

/** True only for the documented stub, never for a real SDK instance. */
export function isEarlyCallStub(value: unknown): value is EarlyCallStub {
  try {
    if (!value || typeof value !== 'object') return false;
    const stub = value as EarlyCallStub;
    return !!stub.__dl_stub
      && Array.isArray(stub.q)
      && typeof (stub as any).getWorkspaceId !== 'function';
  } catch {
    return false;
  }
}

/**
 * Copy the stub's queued calls (first MAX_EARLY_CALLS, well-formed entries
 * only). `init` entries are kept so the caller can use the first one when no
 * script tag initialises the SDK.
 */
export function readEarlyCalls(stub: EarlyCallStub): EarlyCall[] {
  const calls: EarlyCall[] = [];
  try {
    const raw = stub.q as unknown[];
    for (let i = 0; i < raw.length && calls.length < MAX_EARLY_CALLS; i++) {
      const entry = raw[i];
      if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
      const method = entry[0];
      if (method !== 'init' && !REPLAYABLE_METHODS.has(method)) continue;
      calls.push({ method, args: entry.slice(1) });
    }
  } catch {
    // A malformed queue is ignored; the SDK still starts.
  }
  return calls;
}

/**
 * Replay order: consent calls first, then every other call in the order the
 * page made it. `init` entries are left out.
 */
export function orderEarlyCalls(calls: EarlyCall[]): EarlyCall[] {
  const consent: EarlyCall[] = [];
  const rest: EarlyCall[] = [];
  for (const call of calls) {
    if (call.method === 'init' || !REPLAYABLE_METHODS.has(call.method)) continue;
    if (CONSENT_METHODS.has(call.method)) consent.push(call);
    // Everything else exactly in the order the page made it: identify and reset
    // are not moved ahead of tracks, so a track made before identify stays anonymous.
    else rest.push(call);
  }
  return [...consent, ...rest];
}

/** Calls one queued method on the instance; never throws. */
export function replayEarlyCall(target: any, call: EarlyCall): void {
  try {
    if (!REPLAYABLE_METHODS.has(call.method)) return;
    const fn = target?.[call.method];
    if (typeof fn !== 'function') return;
    const result = fn.apply(target, call.args);
    if (result && typeof result.catch === 'function') {
      result.catch(() => undefined);
    }
  } catch {
    // One bad call must not stop the rest, nor the page.
  }
}

/**
 * After the takeover, a page script that kept a reference to the stub may
 * still push onto `stub.q`. Point the stub's queue at the real instance so
 * those calls are not lost (queued until init, then forwarded directly).
 */
export function forwardStubQueue(stub: EarlyCallStub, onCall: (call: EarlyCall) => void): void {
  try {
    stub.q = {
      length: 0,
      push: (...entries: unknown[]) => {
        for (const entry of entries) {
          try {
            if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
            onCall({ method: entry[0], args: entry.slice(1) });
          } catch {
            // ignore
          }
        }
        return 0;
      },
    };
  } catch {
    // A frozen stub keeps its array; nothing else to do.
  }
}
