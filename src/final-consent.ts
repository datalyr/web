/**
 * opt_out_record: the one record of a refusal.
 *
 * A visitor who says no is no longer tracked, and what was stored is erased. If DATALYR
 * already holds data of this visitor, the server also has to learn about the "no", or an
 * older "yes" stays the newest answer it knows. This sends that answer once: what was
 * refused, how, and the anonymous id it belongs to; nothing about the page, the session
 * or the user, and no cookies.
 *
 * It never goes through the event queue (which is closed and emptied by the refusal).
 * Until the server confirms it, the same record waits in storage, because banners often
 * reload the page on a refusal; it is tried at most MAX_TRIES times within MAX_AGE_MS, once
 * per page, with the same event_id (ingest dedupes on it).
 */
import { storage } from './storage';
import { generateUUID } from './utils';

export const FINAL_CONSENT_EVENT = '$consent_declined';
const STORAGE_KEY = 'dl_final_consent';
// What was recorded for this browser ("analytics" or "analytics,marketing"), until it is
// tracked again: GPC and a store's own answer meet the script again on every page.
const RECORDED_KEY = 'dl_final_consent_done';
// When the switch was last seen on, for the workspace.
const SWITCH_KEY = 'dl_opt_out_record';
const MAX_TRIES = 3;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SWITCH_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const SEND_TIMEOUT_MS = 15_000;

/** Only what was refused, never a "yes". `source` is the kind of "no". */
export interface Refusal {
  analytics: false;
  marketing?: false;
  source?: string;
}

interface FinalConsentEvent {
  workspace_id: string;
  event_id: string;
  event_name: typeof FINAL_CONSENT_EVENT;
  event_data: { consent_detected: Refusal };
  source: 'web';
  timestamp: string;
  distinct_id: string;
  anonymous_id: string;
  visitor_id: string;
  canonical_id: string;
  sdk_version: string;
  sdk_name: string;
  schema_version: number;
}

interface Waiting {
  event: FinalConsentEvent;
  tries: number;
}

export class FinalConsent {
  private triedThisPage = false;

  constructor(private readonly workspaceId: string, private readonly endpoint: () => string) {
    const waiting = storage.get(STORAGE_KEY, null) as Waiting | null;
    if (waiting && !(Date.now() - Date.parse(waiting.event?.timestamp) < MAX_AGE_MS)) this.dropWaiting();
  }

  /** A new refusal: replaces any record still waiting. */
  record(visitorId: string, refusal: Refusal): void {
    storage.set(RECORDED_KEY, refusal.marketing === false ? 'analytics,marketing' : 'analytics');
    this.send({
      tries: 0,
      event: {
        workspace_id: this.workspaceId,
        event_id: generateUUID(),
        event_name: FINAL_CONSENT_EVENT,
        event_data: { consent_detected: refusal },
        source: 'web',
        timestamp: new Date().toISOString(),
        distinct_id: visitorId,
        anonymous_id: visitorId,
        visitor_id: visitorId,
        canonical_id: visitorId,
        sdk_version: '__SDK_VERSION__',
        sdk_name: 'datalyr-web-sdk',
        schema_version: 1,
      },
    });
  }

  /** This refusal, or one that says at least as much, was recorded already. */
  covers(refusal: Refusal): boolean {
    const recorded = storage.get(RECORDED_KEY, null);
    return recorded === 'analytics,marketing' || (recorded === 'analytics' && refusal.marketing !== false);
  }

  isWaiting(): boolean {
    return storage.get(STORAGE_KEY, null) !== null;
  }

  /** The refusal still stands on a later page: try a record that was never confirmed again. */
  retry(): void {
    if (this.triedThisPage) return;
    const waiting = storage.get(STORAGE_KEY, null) as Waiting | null;
    if (!waiting) return;
    const ours = waiting.event?.event_name === FINAL_CONSENT_EVENT && waiting.event.workspace_id === this.workspaceId;
    if (!ours || !(waiting.tries < MAX_TRIES)) return this.dropWaiting();
    this.send(waiting);
  }

  /** The visitor is tracked again: the next refusal is a new one. */
  forget(): void {
    this.dropWaiting();
    if (storage.get(RECORDED_KEY, null) !== null) storage.remove(RECORDED_KEY);
  }

  /** The config's answer about the switch. Off: a record still waiting is not sent any more. */
  noteSwitch(on: boolean): void {
    if (on) storage.set(SWITCH_KEY, { ws: this.workspaceId, at: Date.now() });
    else {
      this.dropWaiting();
      if (storage.get(SWITCH_KEY, null) !== null) storage.remove(SWITCH_KEY);
    }
  }

  /** The switch was on in a config this browser saw in the last 30 days. */
  switchSeenOn(): boolean {
    const seen = storage.get(SWITCH_KEY, null) as { ws?: string; at?: number } | null;
    return seen?.ws === this.workspaceId && Date.now() - (seen.at ?? 0) < SWITCH_MAX_AGE_MS;
  }

  private dropWaiting(): void {
    if (this.isWaiting()) storage.remove(STORAGE_KEY);
  }

  private send({ event, tries }: Waiting): void {
    this.triedThisPage = true;
    const last = tries + 1 >= MAX_TRIES;
    if (last) this.dropWaiting();
    else storage.set(STORAGE_KEY, { event, tries: tries + 1 });
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), SEND_TIMEOUT_MS) : null;
    void (async () => {
      try {
        const response = await fetch(this.endpoint(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Batch-Size': '1' },
          body: JSON.stringify({ events: [event], batchId: generateUUID(), timestamp: new Date().toISOString() }),
          keepalive: true, // survives the banner reloading the page
          credentials: 'omit', // the server-set visitor cookie is neither read nor renewed
          referrerPolicy: 'origin', // ingest checks the origin; the page address stays here
          ...(controller ? { signal: controller.signal } : {}),
        });
        // Same reading of a 4xx as the queue: 403, 408 and 429 mean "not now", the rest "never".
        const rejected = response.status >= 400 && response.status < 500 && ![403, 408, 429].includes(response.status);
        if (response.ok || rejected) this.settled(event.event_id);
      } catch {
        // not delivered: a later page tries again
      } finally {
        if (timeout) clearTimeout(timeout);
      }
    })();
  }

  /** Erase the record, unless a newer refusal has replaced it meanwhile. */
  private settled(eventId: string): void {
    const waiting = storage.get(STORAGE_KEY, null) as Waiting | null;
    if (waiting?.event?.event_id === eventId) storage.remove(STORAGE_KEY);
  }
}
