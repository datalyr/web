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
  anonymous_id: string;
  visitor_id: string;
}

interface Waiting {
  event: FinalConsentEvent;
  tries: number;
}

export class FinalConsent {
  private triedThisPage = false;

  constructor(private readonly workspaceId: string, private readonly endpoint: () => string) {}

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
        anonymous_id: visitorId,
        visitor_id: visitorId,
      },
    });
  }

  /** This refusal, or one that says at least as much, was recorded already. */
  covers(refusal: Refusal): boolean {
    const recorded = storage.get(RECORDED_KEY, null);
    return recorded === 'analytics,marketing' || (recorded === 'analytics' && refusal.marketing !== false);
  }

  /** The record that was never confirmed, or null. One that may not be sent any more is erased. */
  waiting(): Waiting | null {
    const waiting = storage.get(STORAGE_KEY, null) as Waiting | null;
    if (!waiting) return null;
    if (waiting.event?.workspace_id === this.workspaceId && waiting.tries < MAX_TRIES
      && Date.now() - Date.parse(waiting.event.timestamp) < MAX_AGE_MS) return waiting;
    storage.remove(STORAGE_KEY);
    return null;
  }

  /** The refusal still stands on a later page: try that record again. */
  retry(): void {
    const waiting = this.waiting();
    if (waiting && !this.triedThisPage) this.send(waiting);
  }

  /** The visitor is tracked again: the next refusal is a new one. */
  forget(): void {
    storage.remove(STORAGE_KEY);
    storage.remove(RECORDED_KEY);
  }

  /** The config's answer about the switch. Off: a record still waiting is not sent any more. */
  noteSwitch(on: boolean): void {
    if (on) storage.set(SWITCH_KEY, { ws: this.workspaceId, at: Date.now() });
    else {
      storage.remove(STORAGE_KEY);
      storage.remove(SWITCH_KEY);
    }
  }

  /** The switch was on in a config this browser saw in the last 30 days. */
  switchSeenOn(): boolean {
    const seen = storage.get(SWITCH_KEY, null) as { ws?: string; at?: number } | null;
    return seen?.ws === this.workspaceId && Date.now() - (seen.at ?? 0) < SWITCH_MAX_AGE_MS;
  }

  private send({ event, tries }: Waiting): void {
    this.triedThisPage = true;
    // The last try leaves nothing behind.
    if (tries + 1 < MAX_TRIES) storage.set(STORAGE_KEY, { event, tries: tries + 1 });
    else storage.remove(STORAGE_KEY);
    fetch(this.endpoint(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [event] }),
      keepalive: true, // survives the banner reloading the page
      credentials: 'omit', // the server-set visitor cookie is neither read nor renewed
      referrerPolicy: 'origin', // ingest checks the origin; the page address stays here
    })
      .then(({ ok, status }) => {
        // Same reading of a 4xx as the queue: 403, 408 and 429 mean "not now", the rest "never".
        const settled = ok || (status >= 400 && status < 500 && ![403, 408, 429].includes(status));
        // Erase it, unless a newer refusal has replaced it meanwhile.
        if (settled && this.waiting()?.event.event_id === event.event_id) storage.remove(STORAGE_KEY);
      })
      .catch(() => { /* not delivered: a later page tries again */ });
  }
}
