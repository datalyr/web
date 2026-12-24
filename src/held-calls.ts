/**
 * consent_tools: calls made while the visitor has not answered the page's consent
 * banner yet (index.ts, heldForAnswer). They stay here, in memory only, in the order
 * the page made them, and run once when the visitor says yes, as of the moment each
 * was made. A refusal, or leaving the page, drops them.
 */

export const MAX_HELD_CALLS = 100;

export type HeldMethod = 'track' | 'page' | 'screen' | 'group' | 'alias' | 'identifyAs' | 'viewExperiment';

/** Who the calls before a reset() belong to: their events must not join the next user. */
export interface HeldIds {
  anonymous_id: string;
  user_id: string | null;
  previous_user_id: string | null;
  provisional: boolean;
}

/** What the page and the visit looked like when the call was made. */
export interface CallMoment {
  time: number;
  href: string;
  /** Title and screen / viewport size, as in the event. */
  context: Record<string, unknown>;
  superProperties: Record<string, any>;
  /** The session's metrics; empty when no session was live. */
  session: Record<string, any>;
  /** Set when reset() ran after the call. */
  ids?: HeldIds;
}

export interface HeldCall {
  method: HeldMethod;
  args: any[];
  at: CallMoment;
  /** The automatic landing page view. */
  landing?: boolean;
}

/**
 * Copy arrays and plain objects, so a later change by the page does not reach a held call.
 * Each object is copied once: objects that link to each other must not multiply.
 */
export function copyArgument(value: any, depth = 0, copies: Map<any, any> = new Map()): any {
  if (!value || typeof value !== 'object' || depth > 10) return value;
  if (copies.has(value)) return copies.get(value);
  if (Array.isArray(value)) {
    const list: any[] = [];
    copies.set(value, list);
    for (const item of value) list.push(copyArgument(item, depth + 1, copies));
    return list;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && Object.getPrototypeOf(proto) !== null) return value; // Date, element, class instance
  const out: Record<string, any> = {};
  copies.set(value, out);
  for (const key of Object.keys(value)) {
    try {
      out[key] = copyArgument(value[key], depth + 1, copies);
    } catch {
      // a getter that throws: leave this property out
    }
  }
  return out;
}

/** Add a call; over the cap the oldest one goes, identity calls and critical events last. */
export function addHeldCall(calls: HeldCall[], call: HeldCall, criticalEvents: string[]): void {
  calls.push(call);
  if (calls.length <= MAX_HELD_CALLS) return;
  const ordinary = calls.findIndex((c) => c.method !== 'identifyAs' && c.method !== 'alias'
    && !(c.method === 'track' && criticalEvents.includes(c.args[0])));
  calls.splice(ordinary === -1 ? 0 : ordinary, 1);
}

/**
 * reset() is about to give this browser a new visitor: fix who each held call belongs
 * to, following the identify / alias calls among them. Returns the calls to keep.
 */
export function fixHeldIds(calls: HeldCall[], now: HeldIds, newVisitorId: () => string): HeldCall[] {
  let ids = now;
  return calls.filter((call) => {
    if (call.at.ids) return true;
    if (call.method === 'identifyAs' || call.method === 'alias') {
      const userId = call.args[0];
      const provisional = call.method === 'identifyAs' && call.args[2] === 'provisional';
      // As identify() does: a pre-login id never replaces a known user.
      if (provisional && ids.user_id && !ids.provisional) return false;
      if (userId) {
        const another = !!ids.user_id && ids.user_id !== userId && !ids.provisional;
        ids = {
          anonymous_id: another ? newVisitorId() : ids.anonymous_id,
          user_id: userId,
          previous_user_id: another ? null : ids.user_id,
          provisional,
        };
      }
    }
    call.at.ids = ids;
    return true;
  });
}
