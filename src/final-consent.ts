/**
 * consent_tools: the one record of a refusal.
 *
 * A consent banner that refuses analytics stops tracking and erases what was stored.
 * If DATALYR may already hold data of this visitor, the server also has to learn about
 * the "no", or an older "yes" stays the newest answer it knows. This sends that answer
 * once: the consent state and the anonymous id it belongs to, nothing about the page,
 * the session or the user, and no cookies.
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
const MAX_TRIES = 3;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SEND_TIMEOUT_MS = 15_000;

interface FinalConsentEvent {
  workspace_id: string;
  event_id: string;
  event_name: typeof FINAL_CONSENT_EVENT;
  event_data: { consent_detected: { analytics: false; marketing: false; source?: string } };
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
    if (waiting && !(Date.now() - Date.parse(waiting.event?.timestamp) < MAX_AGE_MS)) this.forget();
  }

  /** A new refusal: replaces any record still waiting. */
  record(visitorId: string, source: string | undefined): void {
    this.send({
      tries: 0,
      event: {
        workspace_id: this.workspaceId,
        event_id: generateUUID(),
        event_name: FINAL_CONSENT_EVENT,
        event_data: { consent_detected: { analytics: false, marketing: false, ...(source ? { source } : {}) } },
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

  /** The refusal still stands on a later page: try a record that was never confirmed again. */
  retry(): void {
    if (this.triedThisPage) return;
    const waiting = storage.get(STORAGE_KEY, null) as Waiting | null;
    if (!waiting) return;
    const ours = waiting.event?.event_name === FINAL_CONSENT_EVENT && waiting.event.workspace_id === this.workspaceId;
    if (!ours || !(waiting.tries < MAX_TRIES)) return this.forget();
    this.send(waiting);
  }

  /** The refusal no longer stands (accepted, or the switch is off). */
  forget(): void {
    if (storage.get(STORAGE_KEY, null) !== null) storage.remove(STORAGE_KEY);
  }

  private send({ event, tries }: Waiting): void {
    this.triedThisPage = true;
    const last = tries + 1 >= MAX_TRIES;
    if (last) this.forget();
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
