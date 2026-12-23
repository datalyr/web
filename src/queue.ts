/**
 * Event Queue and Batching Module
 */

import { storage } from './storage';
import { generateUUID, calculateRetryDelay } from './utils';
import type { IngestEventPayload, IngestBatchPayload, NetworkStatus } from './types';

// Default critical events that bypass batching
export const DEFAULT_CRITICAL_EVENTS = ['purchase', 'signup', 'subscribe', 'lead', 'conversion'];

// Default high priority events that use faster batching
const DEFAULT_HIGH_PRIORITY_EVENTS = ['add_to_cart', 'begin_checkout', 'view_item', 'search'];

// Identity events. A critical event never leaves ahead of one of these still waiting in
// the live queue: ingest needs the identity (e.g. the email on `$identify`) on the profile
// before it forwards the conversion to an ad platform. See enqueue().
const IDENTITY_EVENTS = ['$identify', '$alias'];

// how long to stop sending after a 403 (origin not allowed). Long enough not to
// hammer a rejecting origin, short enough that a server-side config fix is picked up
// within the same visit. A 403 carries no Retry-After, so this is fixed.
const ORIGIN_REJECTED_BACKOFF_MS = 5 * 60 * 1000;

// 1.9.15 (services-b-135): a send that hangs used to hold the flush lock forever while the
// live queue grew behind it. After this long the request is aborted and takes the normal
// transient-failure path (fallback endpoint, backoff, then the offline queue).
const SEND_TIMEOUT_MS = 15_000;

// The largest body to send. Ingest refuses more than 1 MB, and a browser hides that refusal
// from the page (it looks like a network error), so the batch would be retried for ever.
const MAX_BODY_BYTES = 900_000;
// A single event cannot be split, so it may use nearly all of that limit.
const MAX_SINGLE_EVENT_BYTES = 1_040_000;

// Events kept in memory while nothing can be sent (rate limit, rejected origin, offline).
// A tab left open for hours must not grow without end.
const MAX_BLOCKED_EVENTS = 2000;
// The same while sending works, for a page that adds events faster than they can be sent.
const MAX_LIVE_EVENTS = 10_000;

// The longest pause taken from a Retry-After answer.
const MAX_RETRY_AFTER_S = 60 * 60;

/** Retry-After in seconds: a number or an HTTP date. 60 when absent or unreadable. */
function retryAfterSeconds(header: string | null): number {
  if (!header) return 60;
  let seconds = Number(header);
  if (!Number.isFinite(seconds)) seconds = (Date.parse(header) - Date.now()) / 1000;
  if (!Number.isFinite(seconds)) return 60;
  return Math.min(Math.max(Math.ceil(seconds), 1), MAX_RETRY_AFTER_S);
}

// 1.9.15: how many event ids this tab remembers as delivered or dropped, so merging with
// another tab's stored backlog never brings them back.
const MAX_SETTLED_IDS = 2000;

// An event sent as the page left (beacon, or a request that outlives the page) also stays
// in the stored backlog, because the page never learns whether it arrived. The next visit
// sends the stored copy again and ingest removes the repeat, but only for a limited time.
// A stored copy older than this is dropped instead of being counted twice.
const SENT_COPY_MAX_AGE_MS = 6 * 24 * 60 * 60 * 1000;

// Backpressure, not failure — routed to the offline queue WITHOUT retrying (which would
// storm an already-overloaded server) and gated behind rateLimitedUntil. Raised for a 429
// and also for a 403: both mean "not now", not "never". See sendBatch.
class RateLimitError extends Error {}

// A permanent (non-retryable) failure — a 4xx other than 403/408/429, i.e. an invalid
// event shape (400) or bad auth (401). Retrying or parking it just head-of-line-blocks
// the offline queue forever and hammers ingest. Tagged so the send paths DROP the batch
// instead of unshifting it back to the head. (Narrowed later: a 403 is
// server *configuration* state and does change, so it is no longer in this class.)
class PermanentError extends Error {
  constructor(public status: number, message?: string) {
    super(message || `HTTP ${status}`);
  }
}

export class EventQueue {
  private queue: IngestEventPayload[] = [];
  private offlineQueue: IngestEventPayload[] = [];
  private batchTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicFlushInterval: ReturnType<typeof setInterval> | null = null;
  private flushPromise: Promise<void> | null = null;
  private networkStatus: NetworkStatus;
  private config: {
    batchSize: number;
    flushInterval: number;
    maxRetries: number;
    retryDelay: number;
    endpoint: string;
    fallbackEndpoints: string[];
    workspaceId: string;
    debug: boolean;
    criticalEvents: string[];
    highPriorityEvents: string[];
    maxOfflineQueueSize: number;
  };
  private recentEventIds = new Set<string>();
  private MAX_RECENT_EVENT_IDS = 1000;
  private OFFLINE_QUEUE_KEY = 'dl_offline_queue';
  private flushLock = false; // FIXED (DATA-03): Mutex to prevent race conditions
  private offlineQueueLock = false; // FIXED (DATA-03): Separate lock for offline queue operations
  private offlineProcessing = false; // FIXED: re-entrancy guard for processOfflineQueue
  private sendThrough: IngestEventPayload | null = null; // flushAll: send up to this event, also without a full batch
  private inFlight: IngestEventPayload[] = []; // FIXED: batch currently in _flight's keepalive fetch — forceFlush must NOT re-beacon it
  private enabled = true; // FIXED (consent): when false (opt-out / withdrawn analytics consent) all enqueue/flush/drain is a no-op
  private held = false; // disabled only until the visitor answers: keep what is queued (in memory), send and store nothing new
  private pageEvents = new WeakSet<IngestEventPayload>(); // events queued by this page (not loaded from storage)
  private consentCheck?: () => boolean; // live consent gate re-evaluated at DRAIN time (not just the latched `enabled`)
  private rateLimitedUntil = 0; // FIXED (429): skip flush/drain until the server's Retry-After window passes
  // permanent drops used to be invisible — a debug-gated log line and
  // nothing else, so 11 days of 403s looked identical to a healthy queue. Counted
  // here and exposed via getStats() so a drop is at least observable.
  private droppedEventCount = 0;
  private lastDropStatus: number | null = null;
  // 1.9.15: events dropped (permanent rejection, backlog overflow) and not yet reported to
  // ingest. Sent as `dropped_since_last` on the next delivered batch, then cleared. Kept in
  // its own storage key so a drop at unload is still reported on the next load; the stored
  // backlog itself keeps the plain-array format older scripts read.
  private droppedSinceLast = 0;
  // browser_send_log: extra top-level batch keys (see setBatchExtra). null = none.
  private batchExtra: (() => { send_log?: object } | undefined) | null = null;
  private DROPPED_KEY = 'dl_offline_dropped';
  // { event_id: time } for stored events that were also sent as a page left. Kept apart
  // from the backlog, whose format older scripts read.
  private SENT_KEY = 'dl_offline_sent';
  // Events in a request the browser finishes even when the page goes away (keepalive).
  private onWire = new Set<string>();
  // Critical events whose own send is still running, retries included: the backlog drain
  // leaves them alone.
  private clears = 0; // how often clear() ran: a batch from before it is not sent again
  private criticalSending = new Set<string>();
  private unloadStored = false; // a terminal forceFlush stored the batch being sent as well
  // 1.9.15 (services-b-127): ids this tab delivered or dropped. The stored backlog is shared
  // by every tab of the origin, so each save merges with what is stored; these ids are left
  // out of the merge so a delivered event is not written back.
  private settledIds = new Set<string>();
  // 1.9.15: false while the last backlog save was refused by the browser (quota full).
  private offlinePersisted = true;

  constructor(config: any) {
    // Coerce numeric config to sane values. The old `config.X || default` both turned a
    // legitimate 0 into the default AND let invalid values through — a NEGATIVE batchSize
    // made processOfflineQueue's `splice(0, -1)` loop forever and FREEZE the host tab.
    const clampInt = (v: any, def: number, min: number, max: number): number => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(Math.max(Math.floor(n), min), max) : def;
    };
    this.config = {
      batchSize: clampInt(config.batchSize, 10, 1, 1000),
      flushInterval: clampInt(config.flushInterval, 5000, 250, 3_600_000),
      maxRetries: clampInt(config.maxRetries, 5, 0, 20),
      retryDelay: clampInt(config.retryDelay, 1000, 0, 60_000),
      endpoint: config.endpoint || 'https://ingest.datalyr.com',
      fallbackEndpoints: Array.isArray(config.fallbackEndpoints) ? config.fallbackEndpoints : [],
      workspaceId: config.workspaceId,
      debug: config.debug || false,
      criticalEvents: config.criticalEvents || DEFAULT_CRITICAL_EVENTS,
      highPriorityEvents: config.highPriorityEvents || DEFAULT_HIGH_PRIORITY_EVENTS,
      maxOfflineQueueSize: clampInt(config.maxOfflineQueueSize, 100, 1, 100_000)
    };

    this.networkStatus = {
      isOnline: navigator.onLine !== false,
      lastOfflineAt: null,
      lastOnlineAt: null
    };

    this.loadOfflineQueue();
    const storedDropped = Number(storage.get(this.DROPPED_KEY, 0));
    this.droppedSinceLast = Number.isFinite(storedDropped) && storedDropped > 0 ? Math.floor(storedDropped) : 0;
    this.setupNetworkListeners();
    this.startPeriodicFlush();

    // a previous session may have left events in the persisted offline queue.
    // The 'online' listener only fires on an offline→online TRANSITION, which never
    // happens for a visitor who returns already-online — so drain on startup too,
    // otherwise those events (incl. failed revenue conversions) just age out.
    if (this.networkStatus.isOnline && this.offlineQueue.length > 0) {
      setTimeout(() => this.processOfflineQueue(), 1000);
    }
  }

  /**
   * Add event to queue
   */
  enqueue(event: IngestEventPayload): void {
    // Consent gate: opt-out / withdrawn analytics consent stops all sending. (The SDK
    // also gates at track(), but this is the backstop for anything that reaches here.)
    if (!this.enabled) return;

    const eventName = event.event_name; // Use snake_case

    // Check for duplicates (within 500ms window)
    if (this.isDuplicateEvent(event)) {
      this.log('Duplicate event suppressed:', eventName);
      return;
    }

    this.pageEvents.add(event);

    // Critical events (purchase/signup/lead/…) send immediately, bypassing the batch.
    // persist the event to the offline queue BEFORE the first send and remove it
    // on confirmed delivery. Previously the event existed ONLY inside the sendBatch retry
    // closure during backoff (~31s) — not in any tracked queue — so a tab close mid-retry
    // (the most plausible moment after checkout) lost the purchase permanently: forceFlush
    // / destroy never saw it. Server-side event_id dedup makes the at-least-once re-send
    // safe.
    //
    // Identity first: an `$identify` / `$alias` tracked just before (identify(), then
    // track('signup')) is still waiting in the live queue for the flush timer, so the
    // critical event used to reach ingest first and was forwarded to Meta etc. without
    // the email. The queued events up to and including the last identity event now ride
    // in the SAME batch, ahead of the critical event and in their original order, so they
    // are delivered (or fail, or are parked) together. With no identity event queued the
    // batch is just [event], as before.
    if (this.config.criticalEvents.includes(eventName)) {
      this.log('Critical event, sending immediately:', eventName);

      const batch = [...this.takeQueuedIdentityPrefix(), event];
      if (batch.length > 1) {
        this.log(`Sending ${batch.length - 1} queued event(s) ahead of critical event (identity first):`, eventName);
      }
      // The events taken from the live queue are no longer in it, so an unload during the
      // send must find them in the offline queue, like the critical event.
      this.persistCriticalEvents(batch);
      const ids = batch.map(e => e.event_id);
      ids.forEach(id => this.criticalSending.add(id));
      const settled = () => ids.forEach(id => this.criticalSending.delete(id));

      this.sendBatch(batch)
        .then(() => {
          settled();
          // Delivered — drop the persisted copies so they aren't replayed next load.
          this.removeFromOfflineQueue(ids);
        })
        .catch((error) => {
          settled();
          if (error instanceof PermanentError) {
            this.log('Critical event permanently rejected, dropping:', eventName, error);
            this.recordDrop(batch.length, error.status);
            this.removeFromOfflineQueue(ids);
            return;
          }
          // Leave it persisted: the periodic drain + next-load drain retry it, and an
          // unload mid-retry can now beacon it (it's in the offline queue).
          this.log('Critical event send failed, retained in offline queue:', eventName, error);
        });

      return;
    }

    // Add to queue
    this.queue.push(event);
    this.capLive();
    this.log('Event queued:', eventName);

    // Check if we should flush
    if (this.shouldFlush(eventName)) {
      this.flush();
    }
  }

  /**
   * Check if event is duplicate
   * Fixed Issue #32: Use content-based hash instead of UUID
   */
  private isDuplicateEvent(event: IngestEventPayload): boolean {
    // Create content-based hash from eventName + timestamp + key properties
    const contentHash = this.createEventHash(event);

    if (this.recentEventIds.has(contentHash)) {
      return true;
    }

    this.recentEventIds.add(contentHash);

    // Clean up old event IDs
    if (this.recentEventIds.size > this.MAX_RECENT_EVENT_IDS) {
      const toDelete = this.recentEventIds.size - this.MAX_RECENT_EVENT_IDS;
      const iterator = this.recentEventIds.values();
      for (let i = 0; i < toDelete; i++) {
        const next = iterator.next();
        if (!next.done) {
          this.recentEventIds.delete(next.value);
        }
      }
    }

    return false;
  }

  /**
   * Create content-based hash for duplicate detection (Issue #32)
   */
  private createEventHash(event: IngestEventPayload): string {
    const content = [
      event.event_name, // Use snake_case
      event.timestamp,
      JSON.stringify(event.event_data || {}) // Use snake_case
    ].join('|');

    // Simple hash function
    let hash = 0;
    for (let i = 0; i < content.length; i++) {
      const char = content.charCodeAt(i);
      hash = ((hash << 5) - hash) + char;
      hash = hash & hash; // Convert to 32bit integer
    }
    return hash.toString(36);
  }

  /**
   * Check if we should flush the queue
   */
  private shouldFlush(eventName?: string): boolean {
    // Check queue size
    if (this.queue.length >= this.config.batchSize) {
      return true;
    }

    // Check for high priority events
    if (eventName && this.config.highPriorityEvents.includes(eventName)) {
      // Use faster flush for high priority
      if (this.batchTimer) {
        clearTimeout(this.batchTimer);
      }
      this.batchTimer = setTimeout(() => this.flush(), 1000);
      return false;
    }

    // Set normal batch timer if not already set
    if (!this.batchTimer) {
      this.batchTimer = setTimeout(() => this.flush(), this.config.flushInterval);
    }

    return false;
  }

  /**
   * Flush the queue
   * FIXED (DATA-03): Enhanced protection against concurrent flushes
   */
  async flush(): Promise<void> {
    if (!this.enabled) return;
    // FIXED (429): respect the server's Retry-After window instead of hammering it.
    if (Date.now() < this.rateLimitedUntil) return;
    // FIXED (DATA-03): Check both promise and lock for concurrent flush protection
    if (this.flushPromise || this.flushLock) {
      return this.flushPromise || Promise.resolve();
    }

    // Acquire lock
    this.flushLock = true;

    try {
      this.flushPromise = this.flushFullBatches();
      await this.flushPromise;
    } finally {
      this.flushPromise = null;
      this.flushLock = false;
    }
  }

  /**
   * One batch, then further ones while a full batch is waiting. One batch per flush left a
   * burst queued for minutes. Stops at the first batch that is not delivered: that one is in
   * the offline queue, and the drain retries it.
   */
  private async flushFullBatches(): Promise<void> {
    let more = true;
    while (more) {
      const delivered = await this._flush();
      more = delivered && this.enabled && this.networkStatus.isOnline &&
        (this.queue.length >= this.config.batchSize || (!!this.sendThrough && this.queue.includes(this.sendThrough))) &&
        Date.now() >= this.rateLimitedUntil;
    }
  }

  /** Send everything that waits now, also what does not fill a batch. */
  async flushAll(): Promise<void> {
    const last = this.queue[this.queue.length - 1] ?? null;
    this.sendThrough = last;
    try {
      await this.flush();
    } finally {
      if (this.sendThrough === last) this.sendThrough = null;
    }
  }

  /** Drop the oldest ordinary event when too many wait, never the batch being sent. */
  private capLive(): void {
    const blocked = !this.networkStatus.isOnline || Date.now() < this.rateLimitedUntil;
    if (this.queue.length - this.inFlight.length <= (blocked ? MAX_BLOCKED_EVENTS : MAX_LIVE_EVENTS)) return;
    for (const keepProtected of [true, false]) {
      for (let i = this.inFlight.length; i < this.queue.length; i++) {
        if (keepProtected && this.isProtectedEvent(this.queue[i])) continue;
        this.queue.splice(i, 1);
        this.recordDrop(1);
        return;
      }
    }
  }

  /**
   * Internal flush implementation
   * FIXED (CRITICAL-06): Don't remove events from queue until send succeeds
   */
  private async _flush(): Promise<boolean> {
    // Clear timer
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }

    // Check if we have events
    if (this.queue.length === 0) {
      return false;
    }

    // Check network status
    if (!this.networkStatus.isOnline) {
      this.log('Network offline, queuing events');
      this.moveToOfflineQueue();
      return false;
    }

    // CRITICAL FIX: Use slice() to COPY events, don't remove yet
    // Only remove after successful send to prevent data loss
    const batchSize = Math.min(this.config.batchSize, this.queue.length);
    const events = this.queue.slice(0, batchSize);

    // (HIGH-1): mark this batch as in-flight. sendBatch's fetch uses
    // keepalive:true, so it survives an unload that fires mid-flush — forceFlush
    // reads `inFlight` to avoid re-beaconing the very events this fetch is sending.
    // `inFlight` is always the FRONT `batchSize` of this.queue while flushLock holds
    // (enqueue only pushes to the back; flushLock serializes _flush bodies).
    this.inFlight = events;
    const clears = this.clears;

    try {
      await this.sendBatch(events);
      // SUCCESS: Now it's safe to remove events from queue (clear() may have done so)
      if (this.queue[0] === events[0]) this.queue.splice(0, batchSize);
      this.forgetUnloadCopies(events);
      this.log(`Successfully sent and removed ${batchSize} events from queue`);
      return true;
    } catch (error) {
      this.log('Failed to send batch:', error);
      if (clears !== this.clears) return false; // refused meanwhile: gone, whatever the answer
      // make the offline queue the SINGLE owner of these events. Previously
      // they stayed in the live queue AND were copied to the offline queue, so a
      // later success on both paths double-sent (relying on server-side dedup).
      // Remove the same slice from the live queue; the offline queue now drains on
      // every periodic tick, so they are still retried, not stranded.
      if (this.queue[0] === events[0]) this.queue.splice(0, batchSize);
      // don't park a permanently-rejected batch — it would never succeed and
      // would block the offline drain. Drop it.
      if (error instanceof PermanentError) {
        this.recordDrop(events.length, error.status);
        this.forgetUnloadCopies(events);
        // console.warn, not this.log: a silent drop is the failure mode that let the
        // 2026-07-13 outage run for 11 days. This must be visible without debug mode.
        console.warn(
          `[Datalyr Queue] Dropped ${events.length} events — permanent error ${error.status}. ` +
          `${this.droppedEventCount} dropped this session.`
        );
      } else {
        this.moveToOfflineQueue(events);
      }
      return false;
    } finally {
      this.inFlight = [];
      this.unloadStored = false;
    }
  }

  /**
   * The visitor may have answered while a batch waited for its next try. Refused: the
   * batch is gone (false), like everything clear() removed. Asked again: throws, and the
   * caller keeps the events until the answer.
   */
  private maySendAgain(clears: number): boolean {
    if (clears !== this.clears) return false;
    if (this.held) throw new Error('Waiting for the visitor\'s answer');
    return this.enabled;
  }

  /**
   * Send batch of events
   */
  private async sendBatch(events: IngestEventPayload[], retries = 0, endpointIndex = 0, clears = this.clears): Promise<void> {
    // 1.9.15: report events this browser had to drop since the last delivered batch.
    // Ingest ignores unknown batch-level keys, so this is safe before ingest reads it.
    const reportedDropped = this.droppedSinceLast;
    const batchPayload: IngestBatchPayload = {
      events,
      batchId: generateUUID(),
      timestamp: new Date().toISOString(),
      ...(reportedDropped > 0 ? { dropped_since_last: reportedDropped } : {}),
      ...this.takeBatchExtra()
    };

    // Get current endpoint (main or fallback)
    const endpoints = [this.config.endpoint, ...this.config.fallbackEndpoints];
    const currentEndpoint = endpoints[endpointIndex] || this.config.endpoint;

    const body = JSON.stringify(batchPayload);
    // keepalive requests share a 64KB in-flight quota (Fetch spec) — a larger
    // body fails INSTANTLY with a network error, then retries through every fallback +
    // backoff (all failing the same way) and parks in the offline queue, where it
    // head-of-line-blocks the drain forever. keepalive only matters for unload survival,
    // so only request it when the body is safely under the cap; oversized batches go via
    // a normal fetch (no cap) and succeed.
    const bodyBytes = new Blob([body]).size;
    const useKeepalive = bodyBytes <= 60000;
    if (events.length === 1) {
      if (bodyBytes > MAX_SINGLE_EVENT_BYTES) throw new PermanentError(413, 'Event too large');
    } else if (bodyBytes > MAX_BODY_BYTES) {
      return this.sendInHalves(events, endpointIndex, clears);
    }

    // First-party endpoint (the customer's own tracking host, never *.datalyr.com — set
    // by the script-origin auto-derive): send the cookie cross-subdomain so the edge can
    // read/refresh the server-set, ITP-durable visitor_id. Legacy datalyr.com endpoints
    // stay credential-less — unchanged behavior for every existing install.
    let firstPartyEndpoint = false;
    try {
      firstPartyEndpoint = !/(^|\.)datalyr\.com$/i.test(new URL(currentEndpoint).hostname);
    } catch {
      /* malformed endpoint — leave false */
    }

    let splitAfter413 = false;
    try {
      // 1.9.15 (services-b-135): abort a send that has not answered in SEND_TIMEOUT_MS.
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const timeout = controller ? setTimeout(() => controller.abort(), SEND_TIMEOUT_MS) : null;
      let response: Response;
      if (useKeepalive) for (const e of events) this.onWire.add(e.event_id);
      try {
        response = await fetch(currentEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Batch-Size': events.length.toString()
          },
          body,
          keepalive: useKeepalive,
          ...(firstPartyEndpoint ? { credentials: 'include' as RequestCredentials } : {}),
          ...(controller ? { signal: controller.signal } : {})
        });
      } finally {
        if (timeout) clearTimeout(timeout);
        for (const e of events) this.onWire.delete(e.event_id);
      }

      if (response.status === 413 && events.length > 1) {
        // 1.9.15 (services-b-125): a batch over ingest's size limit is not a bad batch.
        // Send it again in two halves (below, outside this catch) instead of dropping it.
        splitAfter413 = true;
      } else if (!response.ok) {
        // Handle rate limiting
        if (response.status === 429) {
          const retryAfter = retryAfterSeconds(response.headers.get('Retry-After'));
          // FIXED (429 retry-storm): honor Retry-After as a SINGLE backoff window. The
          // old code scheduled a flush AND let the throw fall into the generic
          // exponential-backoff retry below — firing ~6 requests inside the window the
          // server asked us to wait, amplifying an ingest overload. Now: record the
          // window and throw a RateLimitError (which the catch does NOT retry). The
          // events move to the offline queue and drain once the window passes.
          this.rateLimitedUntil = Date.now() + retryAfter * 1000;
          this.log(`Rate limited; backing off ${retryAfter}s`);
          throw new RateLimitError('Rate limited (429)');
        }

        // a 403 is NOT permanent — it is server *configuration* state, and it
        // changes. On 2026-07-13 an allowed_origins regression made ingest reject three
        // workspaces with 403; the config was fixed 11 days later, but every event sent
        // in between had already been dropped on the floor by rule below.
        // Eleven days of data, unrecoverable, with only a debug log to show for it.
        //
        // Treated like 429 instead: park the events offline behind a backoff window, so
        // we neither hammer a rejecting origin ('s real concern) nor discard data
        // that would have been accepted an hour later. The window is fixed because a 403
        // carries no Retry-After.
        if (response.status === 403) {
          this.rateLimitedUntil = Date.now() + ORIGIN_REJECTED_BACKOFF_MS;
          this.log(`Origin rejected (403); backing off ${ORIGIN_REJECTED_BACKOFF_MS / 1000}s and parking events`);
          throw new RateLimitError('Origin rejected (403)');
        }

        // a 4xx other than 403/408 (timeout) is PERMANENT — invalid event shape
        // (400) or auth (401). Retrying / parking it just blocks the queue and hammers
        // ingest forever. Tag it so the caller drops the batch.
        if (response.status >= 400 && response.status < 500 && response.status !== 408) {
          throw new PermanentError(response.status, `HTTP ${response.status}: ${response.statusText}`);
        }

        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      if (!splitAfter413) {
        this.log(`Batch sent successfully to ${currentEndpoint}: ${events.length} events`);
        if (reportedDropped > 0) this.clearReportedDrops(reportedDropped);
      }
    } catch (error) {
      // A 429 is deliberate backpressure and a 4xx is permanent — do NOT retry either
      // (neither fallback nor backoff). Propagate so the caller routes them correctly
      // (offline queue for 429, drop for permanent). This prevents the retry storm.
      if (error instanceof RateLimitError || error instanceof PermanentError) {
        throw error;
      }

      if (!this.maySendAgain(clears)) return;

      // Try next fallback endpoint if available
      if (endpointIndex < endpoints.length - 1) {
        this.log(`Failed on ${currentEndpoint}, trying fallback ${endpointIndex + 1}`);
        return this.sendBatch(events, 0, endpointIndex + 1, clears);
      }

      // Retry with exponential backoff on current endpoint
      if (retries < this.config.maxRetries) {
        const delay = calculateRetryDelay(retries, this.config.retryDelay);
        this.log(`Retrying batch in ${delay}ms (attempt ${retries + 1}/${this.config.maxRetries})`);
        
        await new Promise(resolve => setTimeout(resolve, delay));
        if (!this.maySendAgain(clears)) return;
        return this.sendBatch(events, retries + 1, endpointIndex, clears);
      }

      throw error;
    }

    if (splitAfter413) await this.sendInHalves(events, endpointIndex, clears);
  }

  private async sendInHalves(events: IngestEventPayload[], endpointIndex: number, clears: number): Promise<void> {
    const mid = Math.ceil(events.length / 2);
    this.log(`Batch of ${events.length} too large; sending as ${mid} + ${events.length - mid}`);
    for (const half of [events.slice(0, mid), events.slice(mid)]) {
      if (!this.maySendAgain(clears)) return;
      await this.sendSplitHalf(half, endpointIndex, clears);
    }
  }

  /**
   * Send one half of a batch that was too large. A half that is itself permanently
   * rejected (one event over the limit, a 400) is dropped and counted HERE, so the other
   * half still goes out and the caller sees the batch as handled. Any other failure
   * propagates: the caller parks the whole batch, and the half already delivered is sent
   * again later under the same event_ids (ingest dedupes on event_id).
   */
  private async sendSplitHalf(events: IngestEventPayload[], endpointIndex: number, clears: number): Promise<void> {
    try {
      await this.sendBatch(events, 0, endpointIndex, clears);
    } catch (error) {
      if (error instanceof PermanentError) {
        this.recordDrop(events.length, error.status);
        console.warn(
          `[Datalyr Queue] Dropped ${events.length} events — permanent error ${error.status}. ` +
          `${this.droppedEventCount} dropped this session.`
        );
        return;
      }
      throw error;
    }
  }

  /**
   * Count events this browser gave up on (permanent rejection, backlog overflow). They
   * are reported to ingest as `dropped_since_last` on the next delivered batch.
   */
  private recordDrop(count: number, status: number | null = null): void {
    if (count <= 0) return;
    this.droppedEventCount += count;
    if (status !== null) this.lastDropStatus = status;
    this.droppedSinceLast += count;
    storage.set(this.DROPPED_KEY, this.droppedSinceLast);
  }

  /** A batch carrying `dropped_since_last: n` was delivered: n drops are reported. */
  private clearReportedDrops(reported: number): void {
    this.droppedSinceLast = Math.max(0, this.droppedSinceLast - reported);
    if (this.droppedSinceLast === 0) storage.remove(this.DROPPED_KEY);
    else storage.set(this.DROPPED_KEY, this.droppedSinceLast);
  }

  private isProtectedEvent(event: IngestEventPayload): boolean {
    return this.config.criticalEvents.includes(event.event_name) || IDENTITY_EVENTS.includes(event.event_name);
  }

  /**
   * 1.9.15 (services-b-127): cap a backlog at maxOfflineQueueSize, dropping the OLDEST
   * ordinary events first. Critical events (purchase, lead, …) and the identity events that
   * travel with them are dropped only when nothing else is left to drop. Order is kept.
   */
  private capOffline(list: IngestEventPayload[]): { kept: IngestEventPayload[]; dropped: IngestEventPayload[] } {
    const excess = list.length - this.config.maxOfflineQueueSize;
    if (excess <= 0) return { kept: list, dropped: [] };
    const drop = new Set<number>();
    for (let i = 0; i < list.length && drop.size < excess; i++) {
      if (!this.isProtectedEvent(list[i])) drop.add(i);
    }
    for (let i = 0; i < list.length && drop.size < excess; i++) {
      drop.add(i);
    }
    const kept: IngestEventPayload[] = [];
    const dropped: IngestEventPayload[] = [];
    list.forEach((e, i) => (drop.has(i) ? dropped : kept).push(e));
    return { kept, dropped };
  }

  private markSettled(events: IngestEventPayload[]): void {
    for (const e of events) {
      if (!e || !e.event_id) continue;
      this.settledIds.delete(e.event_id);
      this.settledIds.add(e.event_id);
    }
    while (this.settledIds.size > MAX_SETTLED_IDS) {
      const oldest = this.settledIds.values().next();
      if (oldest.done) break;
      this.settledIds.delete(oldest.value);
    }
  }

  /** The stored backlog, as written by any tab (or an older script). */
  private readStoredOffline(): IngestEventPayload[] {
    const stored = storage.get(this.OFFLINE_QUEUE_KEY, []);
    return Array.isArray(stored) ? stored.filter(e => e && typeof e === 'object' && e.event_id) : [];
  }

  private readSentTimes(): Record<string, number> {
    const stored = storage.get(this.SENT_KEY, null);
    return stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  }

  /** Remember which stored events were also sent as this page left. Only ids still stored are kept. */
  private markSentAtUnload(ids: string[]): void {
    if (ids.length === 0) return;
    const before = this.readSentTimes();
    const now = Date.now();
    const sent = new Set(ids);
    const next: Record<string, number> = {};
    for (const e of this.readStoredOffline()) {
      if (typeof before[e.event_id] === 'number') next[e.event_id] = before[e.event_id];
      else if (sent.has(e.event_id)) next[e.event_id] = now;
    }
    if (Object.keys(next).length > 0) storage.set(this.SENT_KEY, next);
    else storage.remove(this.SENT_KEY);
  }

  /** Take stored copies out of the backlog that were sent too long ago for ingest to spot the repeat. */
  private dropOldSentCopies(): void {
    const sent = this.readSentTimes();
    const old = this.offlineQueue.filter(
      e => typeof sent[e.event_id] === 'number' && Date.now() - sent[e.event_id] > SENT_COPY_MAX_AGE_MS
    );
    if (old.length === 0) return;
    this.log(`Dropped ${old.length} stored event(s) already sent on an earlier visit`);
    this.removeFromOfflineQueue(old.map(e => e.event_id));
  }

  /**
   * A batch was delivered on a page that had already begun to leave and came back (back/forward
   * cache): its stored copies must not be sent again.
   */
  private forgetUnloadCopies(events: IngestEventPayload[]): void {
    if (!this.unloadStored) return;
    const ids = new Set(events.map(e => e.event_id));
    this.markSettled(events);
    this.offlineQueue = this.offlineQueue.filter(e => !ids.has(e.event_id));
    this.saveOfflineQueue();
  }

  /**
   * Setup network status listeners
   */
  private setupNetworkListeners(): void {
    window.addEventListener('online', () => {
      this.networkStatus.isOnline = true;
      this.networkStatus.lastOnlineAt = Date.now();
      this.log('Network connection restored');
      
      // Process offline queue
      setTimeout(() => this.processOfflineQueue(), 1000);
    });

    window.addEventListener('offline', () => {
      this.networkStatus.isOnline = false;
      this.networkStatus.lastOfflineAt = Date.now();
      this.log('Network connection lost');
    });

    // 1.9.15 (services-b-127): a terminal forceFlush (pagehide) persists the backlog and
    // empties memory. When the page comes back from the back/forward cache it is NOT
    // reloaded, so memory stayed empty and the persisted events waited for some later
    // page load. Reload them from storage and drain.
    window.addEventListener('pageshow', (e: PageTransitionEvent) => {
      if (!e || !e.persisted) return;
      this.reloadOfflineQueue();
    });
  }

  /**
   * Merge the stored backlog into memory (events this tab does not hold and has not
   * delivered or dropped), then drain. Used when a page returns from the bfcache.
   */
  reloadOfflineQueue(): void {
    if (!this.enabled) return;
    // Not the batch still being sent: it is settled when that request ends.
    const have = new Set([...this.offlineQueue, ...this.queue].map(e => e.event_id));
    for (const e of this.readStoredOffline()) {
      if (have.has(e.event_id) || this.settledIds.has(e.event_id)) continue;
      have.add(e.event_id);
      this.offlineQueue.push(e);
    }
    const stored = Number(storage.get(this.DROPPED_KEY, 0));
    if (Number.isFinite(stored) && stored > this.droppedSinceLast) this.droppedSinceLast = Math.floor(stored);
    if (this.networkStatus.isOnline && this.offlineQueue.length > 0) {
      setTimeout(() => this.processOfflineQueue(), 1000);
    }
  }

  /**
   * Start periodic flush timer
   */
  private startPeriodicFlush(): void {
    this.periodicFlushInterval = setInterval(() => {
      if (this.queue.length > 0) {
        this.flush();
      }
      // also drain persisted offline events (including failed critical
      // events that enqueue() parked here) on every tick — not only on an 'online'
      // transition that may never fire. This is what gives parked purchase/lead
      // events a retry path while the user stays online.
      if (this.networkStatus.isOnline && this.offlineQueue.length > 0) {
        this.processOfflineQueue();
      }
    }, this.config.flushInterval);
  }

  /**
   * Stop periodic flush timer
   */
  private stopPeriodicFlush(): void {
    if (this.periodicFlushInterval) {
      clearInterval(this.periodicFlushInterval);
      this.periodicFlushInterval = null;
    }
  }

  /**
   * Move events to offline queue
   * Fixed Issue #33: Enforce size limit when adding, not just when saving
   * FIXED (DATA-03): Added mutex lock to prevent race conditions
   * FIXED (CRITICAL-06): Can now accept specific events or move entire queue
   */
  private moveToOfflineQueue(events?: IngestEventPayload[]): void {
    // Consent leak fix: do NOT persist for a disabled queue. Without this, an
    // in-flight _flush (or critical-event send) that FAILS after optOut() has purged
    // the offline queue would re-write the PII-bearing event to storage AFTER the
    // purge. Gating here (a persistence sink, not just the send sinks) closes it.
    if (!this.enabled) {
      // Held for an answer: a failed batch goes back to memory, never to storage.
      if (this.held && events) this.queue.unshift(...events);
      return;
    }

    // This early return used to `return` outright — losing the batch, because
    // _flush() has ALREADY spliced these events out of the live queue before calling
    // here, so they would exist in neither queue.
    //
    // Verified 2026-07-25 that the loss is NOT currently reachable: this method is the
    // only user of offlineQueueLock, its critical section is fully synchronous (push,
    // splice, then a synchronous saveOfflineQueue → storage.set), and JS is
    // single-threaded — so the flag can never be observed set on entry. The path is
    // dead code today, and the review's "drops the batch on lock contention" is REFUTED
    // as a live loss path.
    //
    // It is kept and made safe anyway, because it is one `await` away from being live:
    // the moment saveOfflineQueue becomes async (IndexedDB, encrypted-at-rest storage,
    // anything), contention becomes real and silent data loss returns instantly.
    // Enqueue first, then bail — the events are never dropped either way.
    if (this.offlineQueueLock) {
      console.warn('[Datalyr Queue] Offline queue busy; buffering events without persisting');
      if (events) this.offlineQueue.push(...events);
      return;
    }

    // Acquire lock
    this.offlineQueueLock = true;

    try {
      if (events) {
        // Move specific events to offline queue
        this.offlineQueue.push(...events);
      } else {
        // Move entire queue to offline queue
        this.offlineQueue.push(...this.queue);
        this.queue = [];
      }

      // Issue #33: Enforce limit here, not just in saveOfflineQueue. 1.9.15: oldest
      // ordinary events go first; critical and identity events are kept while any
      // ordinary event is left to drop.
      this.trimOfflineMemory();

      this.saveOfflineQueue();
    } finally {
      // Always release lock
      this.offlineQueueLock = false;
    }
  }

  /**
   * Take the live-queue events that must leave no later than a critical event arriving
   * now: everything up to and including the last queued identity event, in order. Empty
   * when no identity event is queued. The in-flight batch at the front of the queue
   * (already on the wire in _flush) is left alone: _flush removes exactly that front
   * slice when its send settles, and forceFlush skips it.
   */
  private takeQueuedIdentityPrefix(): IngestEventPayload[] {
    const start = this.inFlight.length;
    for (let i = this.queue.length - 1; i >= start; i--) {
      if (IDENTITY_EVENTS.includes(this.queue[i].event_name)) {
        return this.queue.splice(start, i - start + 1);
      }
    }
    return [];
  }

  /**
   * Persist a critical event (and the identity events sent ahead of it) to the offline
   * queue BEFORE the immediate send, so they survive an unload during the send/backoff
   * window, in send order. Deduped on event_id so a re-enqueue can't double-store one.
   *
   */
  private persistCriticalEvents(events: IngestEventPayload[]): void {
    if (!this.enabled) return;
    for (const event of events) {
      if (this.offlineQueue.some(e => e.event_id === event.event_id)) continue;
      this.offlineQueue.push(event);
    }
    this.trimOfflineMemory();
    this.saveOfflineQueue();
  }

  /**
   * Cap the in-memory backlog (critical-first eviction, see capOffline). overflow
   * is data loss too, so it is counted and reported, not trimmed silently.
   */
  private trimOfflineMemory(): void {
    const { kept, dropped } = this.capOffline(this.offlineQueue);
    if (dropped.length === 0) return;
    this.offlineQueue = kept;
    this.markSettled(dropped);
    this.recordDrop(dropped.length);
    console.warn(`[Datalyr Queue] Offline queue full — dropped ${dropped.length} oldest event(s).`);
  }

  /**
   * Remove delivered/dropped events from the offline queue by event_id, and clear the
   * persisted copy when the queue empties.
   */
  private removeFromOfflineQueue(eventIds: string[]): void {
    const before = this.offlineQueue.length;
    const drop = new Set(eventIds);
    const removed = this.offlineQueue.filter(e => drop.has(e.event_id));
    this.offlineQueue = this.offlineQueue.filter(e => !drop.has(e.event_id));
    if (this.offlineQueue.length === before) return;
    this.markSettled(removed);
    // Merge-save: drops these ids from storage, keeps other tabs' events, and removes the
    // key when nothing is left.
    this.saveOfflineQueue();
  }

  /**
   * Load offline queue from storage
   */
  private loadOfflineQueue(): void {
    // readStoredOffline() leaves out entries that are not events: one would stop every save.
    this.offlineQueue = this.readStoredOffline();
    this.log(`Loaded ${this.offlineQueue.length} offline events`);
  }

  /**
   * Save offline queue to storage
   */
  private saveOfflineQueue(): void {
    // Defense-in-depth twin of the moveToOfflineQueue gate: never write PII to disk
    // for a disabled (opted-out) queue.
    if (!this.enabled) {
      // Held for an answer: nothing new is stored, but delivered events still leave
      // storage, or a later page would send them a second time.
      if (this.held) {
        const stored = this.readStoredOffline();
        const left = stored.filter(e => !this.settledIds.has(e.event_id));
        if (left.length === 0) storage.remove(this.OFFLINE_QUEUE_KEY);
        else if (left.length < stored.length) storage.set(this.OFFLINE_QUEUE_KEY, left);
      }
      return;
    }
    this.persistOffline(this.offlineQueue);
  }

  /**
   * 1.9.15 (services-b-127): write a backlog to storage without losing another tab's.
   *
   * Every tab of the origin shares one stored key. A plain overwrite let the last tab to
   * save erase the others' parked events. Now the write is the stored list (minus events
   * this tab delivered or dropped, and minus what `events` already holds) followed by
   * `events`, capped critical-first. The stored format is unchanged (a plain array of
   * events), so an older script still reads it after a rollback.
   *
   * A refused write (quota full) used to be ignored, so a "persisted" purchase could be
   * memory-only. Now it is retried with only critical and identity events, and
   * getStats().offlinePersisted reports the failure.
   */
  private persistOffline(events: IngestEventPayload[]): void {
    const mine = new Set(events.map(e => e.event_id));
    const others = this.readStoredOffline().filter(
      e => !mine.has(e.event_id) && !this.settledIds.has(e.event_id)
    );
    const { kept, dropped } = this.capOffline([...others, ...events]);
    // Events of this tab trimmed here stay in memory and are still sent this visit; only
    // another tab's events trimmed from storage are lost.
    const lostOthers = dropped.filter(e => !mine.has(e.event_id));
    if (lostOthers.length > 0) {
      this.markSettled(lostOthers);
      this.recordDrop(lostOthers.length);
    }
    if (kept.length === 0) {
      storage.remove(this.OFFLINE_QUEUE_KEY);
      storage.remove(this.SENT_KEY);
      this.offlinePersisted = true;
      return;
    }
    if (storage.set(this.OFFLINE_QUEUE_KEY, kept)) {
      this.offlinePersisted = true;
      return;
    }
    // Not everything fits: keep the events that carry money and identity.
    this.offlinePersisted = false;
    const protectedOnly = kept.filter(e => this.isProtectedEvent(e));
    if (protectedOnly.length > 0 && protectedOnly.length < kept.length) {
      storage.set(this.OFFLINE_QUEUE_KEY, protectedOnly);
    }
    console.warn(
      `[Datalyr Queue] Browser storage full — ${kept.length} unsent event(s) not fully saved; ` +
      'they are kept in memory and sent while this page stays open.'
    );
  }

  /**
   * Process offline queue
   */
  private async processOfflineQueue(): Promise<void> {
    // guard against re-entrancy. This is now driven from three places (the
    // 'online' listener, the periodic flush, and the on-load kick); without a guard
    // two of them could splice the same offlineQueue concurrently and double-send.
    if (!this.enabled) return;
    // re-check consent at DRAIN time. A returning DECLINED visitor whose consent
    // signal loads asynchronously (Shopify customerPrivacy) fires no visitorConsentCollected
    // event, so `enabled` stayed at its fail-open init value. If consent now says no, latch
    // off and PURGE the persisted backlog instead of draining it (a later grant re-enables
    // via setEnabled). Mirrors the withdrawal purge in optOut()/setConsent().
    if (this.consentCheck && this.consentCheck() === false) {
      this.enabled = false;
      if (!this.held) this.clearOffline();
      return;
    }
    if (Date.now() < this.rateLimitedUntil) return; // FIXED (429): honor Retry-After window
    if (this.offlineProcessing) return;
    if (this.offlineQueue.length === 0) return;
    if (!this.networkStatus.isOnline) return;
    this.dropOldSentCopies();
    if (this.offlineQueue.length === 0) return;

    this.offlineProcessing = true;
    try {
      this.log(`Processing ${this.offlineQueue.length} offline events`);

      while (this.offlineQueue.length > 0) {
        // Stop mid-drain if disabled (opt-out during an active drain) — otherwise the
        // unshift-on-failure below would re-persist a batch after optOut's purge.
        if (!this.enabled) break;
        const batch = this.offlineQueue
          .filter(e => !this.criticalSending.has(e.event_id))
          .slice(0, this.config.batchSize);
        if (batch.length === 0) break;
        const taken = new Set(batch);
        this.offlineQueue = this.offlineQueue.filter(e => !taken.has(e));
        const clears = this.clears;

        try {
          await this.sendBatch(batch);
          this.markSettled(batch);
          this.saveOfflineQueue();
        } catch (error) {
          if (clears !== this.clears) break; // refused meanwhile: gone, whatever the answer
          // a permanently-rejected (4xx) batch must NOT go back to the head —
          // that would block every event behind it forever and hammer ingest every tick.
          // Drop it (already spliced off the front) and keep draining the rest.
          if (error instanceof PermanentError) {
            // count and surface these too. Treating 403 as retryable has the effect to
            // PARK more batches offline, so the drain — not the live flush — is
            // where drops now predominantly happen. Counting only _flush left the
            // dominant loss path invisible, which is the exact failure mode the
            // counter was added to end.
            this.recordDrop(batch.length, error.status);
            this.markSettled(batch);
            console.warn(
              `[Datalyr Queue] Dropped ${batch.length} offline events — permanent error ${error.status}. ` +
              `${this.droppedEventCount} dropped this session.`
            );
            this.saveOfflineQueue();
            continue;
          }
          this.log('Failed to send offline batch:', error);
          // Transient/rate-limited: put the batch back at the head and stop this drain;
          // the next tick (after any rateLimitedUntil window) retries.
          this.offlineQueue.unshift(...batch);
          this.saveOfflineQueue();
          break;
        }
      }

      // Merge-save (removes the key when nothing is left, keeps other tabs' events).
      if (this.offlineQueue.length === 0) this.saveOfflineQueue();
    } finally {
      this.offlineProcessing = false;
    }
  }

  /**
   * Get queue size
   */
  getQueueSize(): number {
    return this.queue.length;
  }

  /**
   * Get offline queue size
   */
  getOfflineQueueSize(): number {
    return this.offlineQueue.length;
  }

  /**
   * queue health, including events the SDK gave up on.
   *
   * `droppedEvents` is the number this session discarded as permanently rejected
   * (a 400/401). It exists because a silent drop is precisely the failure mode
   * that let the 2026-07-13 `allowed_origins` outage run for eleven days looking
   * exactly like a healthy queue. A non-zero value here means data was lost.
   */
  getStats(): {
    queued: number;
    offline: number;
    droppedEvents: number;
    lastDropStatus: number | null;
    backoffUntil: number;
    droppedSinceLastReport: number;
    offlinePersisted: boolean;
  } {
    return {
      queued: this.queue.length,
      offline: this.offlineQueue.length,
      droppedEvents: this.droppedEventCount,
      lastDropStatus: this.lastDropStatus,
      backoffUntil: this.rateLimitedUntil,
      droppedSinceLastReport: this.droppedSinceLast,
      offlinePersisted: this.offlinePersisted,
    };
  }

  /**
   * Get network status
   */
  getNetworkStatus(): NetworkStatus {
    return { ...this.networkStatus };
  }

  /**
   * Build a batch payload from a set of events.
   */
  private buildBatch(events: IngestEventPayload[]): IngestBatchPayload {
    return {
      events,
      batchId: generateUUID(),
      timestamp: new Date().toISOString(),
      ...this.takeBatchExtra()
    };
  }

  /**
   * browser_send_log: a provider of extra top-level batch keys (`send_log`), asked
   * each time a batch body is built. null = none (the body is exactly as before).
   */
  setBatchExtra(provider: (() => { send_log?: object } | undefined) | null): void {
    this.batchExtra = provider;
  }

  /**
   * browser_send_log at a terminal unload: when no batch carried the armed log
   * (the queue was empty), beacon a body with no events and only the extra keys,
   * through the same endpoint. Ingest must treat an event-less batch as a no-op
   * (server draft); the body carries `workspace_id` at the top level, since it has
   * no event to read it from. Not while disabled or inside a 429 window. Never throws.
   */
  beaconExtraOnly(): boolean {
    try {
      if (!this.enabled || !this.batchExtra || Date.now() < this.rateLimitedUntil) return false;
      if (typeof navigator === 'undefined' || !navigator.sendBeacon) return false;
      const extra = this.takeBatchExtra();
      if (!extra.send_log) return false;
      // No events to carry the workspace: `workspace_id` (the events' key) at the top
      // level, so ingest can attribute it on the direct path too.
      const body = {
        events: [], batchId: generateUUID(), timestamp: new Date().toISOString(),
        workspace_id: this.config.workspaceId, ...extra,
      };
      return navigator.sendBeacon(this.config.endpoint, new Blob([JSON.stringify(body)], { type: 'application/json' }));
    } catch {
      return false;
    }
  }

  private takeBatchExtra(): { send_log?: object } {
    if (!this.batchExtra) return {};
    try {
      const extra = this.batchExtra();
      return extra && extra.send_log ? { send_log: extra.send_log } : {};
    } catch {
      return {};
    }
  }

  /**
   * Force flush. Called on visibilitychange:hidden (NON-terminal — an ordinary tab
   * switch / mobile background) and on pagehide (terminal unload).
   *
   * the old single path beaconed BOTH queues on EVERY visibilitychange and then
   * storage.remove()'d the persisted offline copy on sendBeacon()===true. But sendBeacon
   * true only means the browser ENQUEUED the request — not that it was delivered. The
   * offline queue exists precisely because earlier sends failed (ingest down / 5xx / 429);
   * a single alt-tab during that outage beaconed the whole backlog into the dead endpoint
   * and ERASED the persisted copy, so nothing replayed when ingest recovered. It also
   * ignored rateLimitedUntil, firing beacons straight into the Retry-After window.
   *
   * Now:
   *  - Non-terminal (tab switch): deliver the LIVE queue via a response-checked keepalive
   *    fetch (flush) and response-check-drain the offline backlog (processOfflineQueue) —
   *    neither erases the backlog on failure. The destructive beacon path is not used.
   *  - Terminal (unload): PERSIST everything first (live + the already-persisted offline
   *    backlog) and NEVER storage.remove() on a mere beacon enqueue. Beacon ONLY the LIVE
   *    queue best-effort — NOT the offline backlog: the backlog is already durable and
   *    the next-load drain delivers it exactly once, so beaconing it here too risked a
   *    delivered-now-AND-re-drained-next-load double-send that, when >6h apart, outlives
   *    ingest's dedup window → a duplicate purchase. The next page load's response-checked
   *    drain (normal fetch, no 64KB cap) is the source of truth and clears the copy.
   *  - Both paths honor rateLimitedUntil (don't beacon/flush into the backoff window).
   *
   * The batch _flush is sending is persisted too: the page never learns whether it
   * arrived. It is beaconed only when no request that outlives the page carries it now
   * (waiting to retry, or too large for keepalive). The queues are detached synchronously,
   * so a repeat unload event this lifecycle finds nothing to beacon again.
   */
  async forceFlush(isTerminal = false): Promise<void> {
    if (!this.enabled) return;

    if (!isTerminal) {
      // Non-terminal visibilitychange: the page is still alive, so use the
      // response-checked send paths (keepalive fetch) — they move failures to the
      // persisted offline queue rather than erasing it. Within the 429 window, leave
      // everything parked.
      if (Date.now() < this.rateLimitedUntil) return;
      // A phone may end a hidden tab without another event: leave nothing waiting.
      await this.flushAll();
      await this.processOfflineQueue();
      return;
    }

    // Terminal unload.
    const sending = this.unloadStored ? [] : this.queue.slice(0, this.inFlight.length);
    const queued = this.queue.slice(this.inFlight.length);
    const live = [...queued, ...sending.filter(e => !this.onWire.has(e.event_id))];
    // Requests that go on without the page: this batch, one of the stored backlog, or a
    // critical event's own send.
    const sent = [...this.onWire];
    const pending = [...sending, ...queued, ...this.offlineQueue];
    this.unloadStored = this.inFlight.length > 0;

    // Detach the IN-MEMORY queues synchronously so a second unload event this lifecycle
    // finds nothing to re-beacon (HIGH-2). The persisted STORAGE copy below is the
    // durable record and is deliberately NOT removed on a successful beacon.
    this.queue = this.queue.slice(0, this.inFlight.length);
    this.offlineQueue = [];

    if (pending.length === 0) {
      this.markSentAtUnload(sent);
      return;
    }

    // Persist the full backlog FIRST so it survives no matter what sendBeacon reports.
    // The next load's response-checked drain delivers + clears it (dedup-safe).
    // 1.9.15: merged with other tabs' stored events and capped critical-first; what the
    // cap leaves out is counted (it is lost once this page is gone).
    if (this.enabled) {
      const { kept, dropped } = this.capOffline(pending);
      if (dropped.length > 0) {
        this.markSettled(dropped);
        this.recordDrop(dropped.length);
        this.log(`Offline cap dropped ${dropped.length} oldest events at unload`);
      }
      this.persistOffline(kept);
    }

    // beacon ONLY the LIVE queue (never-persisted events from THIS session). The
    // offline backlog is already durable and the next-load drain delivers it once, so
    // beaconing it here would double-send it — and a stale backlog event (e.g. a purchase
    // parked during an outage) re-drained on a later day lands >6h from the beacon, past
    // ingest's dedup window. The live queue's beacon + its own next-load drain both land THIS
    // session (<6h), so dedup absorbs that pair.
    // Within the 429 window, don't beacon into it — the persisted copy drains next load.
    // No live events: only the backlog remained. No beacon API: the next load sends the copy.
    if (live.length === 0 || Date.now() < this.rateLimitedUntil || !navigator.sendBeacon) {
      this.markSentAtUnload(sent);
      return;
    }

    const MAX_BEACON_BYTES = 60000; // headroom under the browser's ~64KB cap

    // Greedily pack events into chunks bounded by BOTH batchSize and byte size.
    const chunks: IngestEventPayload[][] = [];
    let current: IngestEventPayload[] = [];
    let currentBytes = 2; // approx for the JSON array/object wrapper
    for (const ev of live) {
      // Byte length (not UTF-16 .length) so multibyte product names / emoji can't
      // under-count and overflow the cap.
      const evBytes = new Blob([JSON.stringify(ev)]).size + 1;
      if (evBytes > MAX_BEACON_BYTES) continue; // no beacon can carry it; the stored copy goes
      if (
        current.length > 0 &&
        (current.length >= this.config.batchSize || currentBytes + evBytes > MAX_BEACON_BYTES)
      ) {
        chunks.push(current);
        current = [];
        currentBytes = 2;
      }
      current.push(ev);
      currentBytes += evBytes;
    }
    if (current.length > 0) chunks.push(current);

    // Best-effort early delivery. We do NOT storage.remove() on success — the persisted
    // copy is the source of truth for the next load (sendBeacon true ≠ delivered).
    let beaconed = 0;
    for (const chunk of chunks) {
      const blob = new Blob([JSON.stringify(this.buildBatch(chunk))], {
        type: 'application/json'
      });
      if (!navigator.sendBeacon(this.config.endpoint, blob)) break;
      beaconed += chunk.length;
      sent.push(...chunk.map(e => e.event_id));
    }
    this.markSentAtUnload(sent);
    this.log(`forceFlush(terminal): beaconed ${beaconed}/${live.length} live events; backlog (${pending.length - live.length}) persisted for next-load drain`);
  }

  /**
   * Clear queue
   */
  clear(): void {
    this.clears++;
    this.queue = [];
    this.inFlight = []; // always the front of the queue
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
  }

  /**
   * Enable/disable all sending. Used by opt-out / withdrawn analytics consent so that
   * events persisted BEFORE opt-out aren't drained afterwards (the periodic drain and
   * the on-load drain both honor this).
   */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.held = false;
  }

  /**
   * Stop sending and storing until the visitor answers, keeping what is already
   * queued. setEnabled(true) sends it; a refusal clears it (clear / clearOffline).
   */
  hold(): void {
    this.enabled = false;
    this.held = true;
  }

  isHeld(): boolean {
    return this.held;
  }

  /** Run `update` on every unsent event this page queued (its consent may have changed since). */
  updatePageEvents(update: (event: IngestEventPayload) => void): void {
    for (const event of [...this.queue, ...this.offlineQueue]) if (this.pageEvents.has(event)) update(event);
  }

  /**
   * register a live consent predicate the offline drain re-evaluates at drain time.
   * `enabled` is latched at init to a fail-open value (Shopify's customerPrivacy loads
   * async), and a returning DECLINED visitor fires no visitorConsentCollected event — so
   * without this, their persisted backlog would drain before the decline is known.
   */
  setConsentCheck(fn: () => boolean): void {
    this.consentCheck = fn;
  }

  /**
   * Clear the offline queue and its persisted copy (used by opt-out to purge any
   * PII-bearing events that were parked before the user opted out).
   */
  clearOffline(): void {
    this.clears++;
    this.offlineQueue = [];
    storage.remove(this.OFFLINE_QUEUE_KEY);
    storage.remove(this.SENT_KEY);
    this.droppedSinceLast = 0;
    storage.remove(this.DROPPED_KEY);
  }

  /**
   * Debug logging
   */
  private log(...args: any[]): void {
    if (this.config.debug) {
      console.log('[Datalyr Queue]', ...args);
    }
  }

  /**
   * Cleanup resources
   */
  destroy(): void {
    this.stopPeriodicFlush();
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    // Save any remaining events to offline queue
    if (this.queue.length > 0) {
      this.moveToOfflineQueue();
    }
  }
}