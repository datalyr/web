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
const MAX_TRIES = 3;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SWITCH_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const SET_CONSENT_WAIT_MS = 3000;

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

/** One storage key per workspace, written only once the switch was seen on. */
interface State {
  /** When the config last said on, and how often a page asked again since without a send. */
  on?: number;
  asks?: number;
  /**
   * The refusal that was dealt with, until the visitor is tracked again: GPC and a store's
   * own answer meet the script again on every page. 1: analytics alone. 2: all there is to
   * record, or there was nothing to record it for.
   */
  done?: 1 | 2;
  /** The record the server has not confirmed yet. */
  event?: FinalConsentEvent;
  tries?: number;
}

// Plain syntax on purpose: `?.` and `??` are compiled to longer code, and every page of
// every site loads this (scripts/check-bundle.js holds its size).
export class FinalConsent {
  private readonly key: string;
  private tried?: string; // the event_id sent on this page
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly ws: string, private readonly endpoint: () => string) {
    this.key = 'dl_opt_out_record_' + ws;
  }

  get(): State {
    return storage.get(this.key, null) || {};
  }

  set(change: State): void {
    const state = { ...this.get(), ...change };
    if (state.on || state.done || state.event) storage.set(this.key, state);
    else storage.remove(this.key);
  }

  /** A new refusal: replaces any record still waiting. send() sends it. */
  keep(id: string, refusal: Refusal): void {
    this.set({
      done: refusal.marketing === false ? 2 : 1,
      tries: 0,
      event: {
        workspace_id: this.ws,
        event_id: generateUUID(),
        event_name: FINAL_CONSENT_EVENT,
        event_data: { consent_detected: refusal },
        source: 'web',
        timestamp: new Date().toISOString(),
        anonymous_id: id,
        visitor_id: id,
      },
    });
  }

  /** This refusal, or one that says at least as much, was dealt with already. */
  covers(refusal: Refusal): boolean {
    return this.get().done! >= (refusal.marketing === false ? 2 : 1); // undefined: false
  }

  /** A record waits. One that may not be sent any more is erased. */
  waiting(): boolean {
    const { event, tries } = this.get();
    if (!event) return false;
    const waits = tries! < MAX_TRIES && Date.now() - Date.parse(event.timestamp) < MAX_AGE_MS;
    if (!waits) this.set({ event: undefined });
    return waits;
  }

  /** The visitor is tracked again: the next refusal is a new one. */
  forget(): void {
    if (this.get().done) this.set({ done: undefined, event: undefined });
  }

  /** The config's answer about the switch. Off: a record still waiting is not sent any more. */
  noteSwitch(on: boolean): void {
    const { done, event } = this.get();
    this.set(on ? { on: Date.now(), asks: 0 } : { on: 0, done: event ? undefined : done, event: undefined });
  }

  /** Worth asking for the switch: on in a config of the last 30 days, and not asked in vain too often. */
  mayAsk(): boolean {
    const { on, asks } = this.get();
    return asks! < MAX_TRIES && Date.now() - on! < SWITCH_MAX_AGE_MS;
  }

  /** Closed: what still waits is for the next page. */
  stop(): void {
    clearTimeout(this.timer);
  }

  /** Sends the waiting record, once per page. */
  send(waited?: boolean): void {
    const { event, tries } = this.get();
    if (!event || this.tried === event.event_id) return;
    this.stop();
    // Some sites say setConsent({ analytics: false }) on every page until their banner has loaded.
    if (!waited && event.event_data.consent_detected.source === 'set_consent') {
      this.timer = setTimeout(() => this.send(true), SET_CONSENT_WAIT_MS);
      return;
    }
    this.tried = event.event_id;
    // The last try leaves no record behind.
    this.set({ asks: 0, tries: tries! + 1, event: tries! + 1 < MAX_TRIES ? event : undefined });
    fetch(this.endpoint(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [event] }),
      keepalive: true, // survives the banner reloading the page
      credentials: 'omit', // the server-set visitor cookie is neither read nor renewed
      referrerPolicy: 'origin', // ingest checks the origin; the page address stays here
    })
      .then(({ ok, status }) => {
        const now = this.get().event;
        // Same reading of a 4xx as the queue: 403, 408 and 429 mean "not now", the rest "never".
        // A newer refusal that has replaced this one meanwhile stays.
        if (now && now.event_id === event.event_id
          && (ok || (status >= 400 && status < 500 && ![403, 408, 429].includes(status)))) this.set({ event: undefined });
      })
      .catch(() => { /* not delivered: a later page tries again */ });
  }
}
