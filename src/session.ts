/**
 * Session Management Module
 */

import { storage } from './storage';
import { generateUUID } from './utils';
import type { SessionData, Attribution } from './types';

export class SessionManager {
  private sessionId: string | null = null;
  private sessionData: SessionData | null = null;
  private sessionTimeout: number;
  private lastActivity: number = Date.now();
  private SESSION_KEY = 'dl_session_data';
  private activityListeners: Array<{ event: string; handler: EventListener }> = [];
  private sessionCreationLock = false; // FIXED (DATA-02): Mutex to prevent race conditions
  // Fired after the session id changes (new session or rotation). Session replay uses it
  // to flush the old id's buffer and start the new id with a full snapshot.
  private sessionChangeListener: ((sessionId: string) => void) | null = null;
  private visitorIdProvider: (() => string | null) | null = null;
  private pageVisitorId: (() => string) | null = null;
  private debug: boolean;

  // cleanEventProperties (init option, read live). Off = the counters and metrics exactly as before.
  private cleanCounters: () => boolean;

  constructor(timeout = 30 * 60 * 1000, debug = false, cleanCounters: () => boolean = () => false) { // 30 minutes since last activity (1.9.4; GA4/Mixpanel/PostHog default)
    this.sessionTimeout = timeout;
    this.debug = debug;
    this.cleanCounters = cleanCounters;
    this.initSession();
    this.setupActivityMonitor();
  }

  /**
   * Initialize or restore session
   */
  private initSession(): void {
    const storedSession = storage.get(this.SESSION_KEY);
    const now = Date.now();

    if (storedSession && this.isSessionValid(storedSession, now)) {
      // Restore existing session
      this.sessionData = storedSession;
      this.sessionId = storedSession.id;
      this.lastActivity = now;
    } else {
      // Create new session
      this.createNewSession();
    }
  }

  /**
   * Check if session is still valid
   */
  private isSessionValid(session: SessionData, now: number): boolean {
    const timeSinceActivity = now - session.lastActivity;
    return timeSinceActivity < this.sessionTimeout && session.isActive;
  }

  /**
   * Create a new session
   *
   * FIXED (DATA-02): Added mutex lock to prevent race conditions
   */
  createNewSession(): string {
    // FIXED (DATA-02): Check if session creation already in progress
    if (this.sessionCreationLock) {
      // Wait for ongoing session creation
      this.log('Session creation already in progress, returning existing ID');
      return this.sessionId || '';
    }

    // Acquire lock
    this.sessionCreationLock = true;

    try {
      const now = Date.now();
      this.sessionId = `sess_${generateUUID()}`;

      this.sessionData = {
        id: this.sessionId,
        startTime: now,
        lastActivity: now,
        pageViews: 0,
        events: 0,
        duration: 0,
        isActive: true
      };

      this.saveSession();
      // Issue #25: Increment AFTER session created successfully
      this.incrementSessionCount();
      this.notifySessionChange();

      return this.sessionId;
    } finally {
      // Always release lock
      this.sessionCreationLock = false;
    }
  }

  /**
   * This page's copy of the session has expired. Another tab may have kept the visit going,
   * or started the next one: join that. Otherwise start a new one. (A plain new session here
   * overwrote the other tab's stored record, so its visit was split and counted twice.) A
   * session of another visitor is never joined: another tab may have logged out since.
   * True when the session is new.
   */
  private renewSession(): boolean {
    const stored = storage.get(this.SESSION_KEY);
    const visitorId = this.pageVisitorId?.() ?? null;
    if (stored && typeof stored.id === 'string' &&
        this.isSessionValid(stored, Date.now()) &&
        !(visitorId && stored.visitorId && stored.visitorId !== visitorId)) {
      const changed = stored.id !== this.sessionId;
      this.sessionData = stored;
      this.sessionId = stored.id;
      this.lastActivity = stored.lastActivity;
      if (changed) this.notifySessionChange();
      return false;
    }
    this.createNewSession();
    return true;
  }

  /**
   * Rotate session ID (security measure)
   *
   * FIXED (DATA-05): Called when user identifies to prevent session fixation attacks
   * Keeps session data but generates new session ID
   */
  rotateSessionId(): string {
    const now = Date.now();
    const oldSessionId = this.sessionId;

    // Generate new session ID
    this.sessionId = `sess_${generateUUID()}`;

    // Preserve session data but update ID
    if (this.sessionData) {
      this.sessionData.id = this.sessionId;
      this.sessionData.lastActivity = now;
      this.saveSession();

      // Clean up old session data
      if (oldSessionId) {
        storage.remove(`dl_session_${oldSessionId}_attribution`);
      }

      this.log(`Rotated session ID from ${oldSessionId} to ${this.sessionId}`);
      this.notifySessionChange();
    } else {
      // No existing session, create new one
      this.createNewSession();
    }

    return this.sessionId;
  }

  /** Register the single session-change listener (null removes it). */
  onSessionChange(listener: ((sessionId: string) => void) | null): void {
    this.sessionChangeListener = listener;
  }

  private notifySessionChange(): void {
    const listener = this.sessionChangeListener;
    const id = this.sessionId;
    if (!listener || !id) return;
    try { listener(id); } catch { /* a listener must never break session handling */ }
  }

  /**
   * Get current session ID
   */
  getSessionId(): string {
    if (!this.sessionId || !this.isSessionActive()) {
      this.renewSession();
    }
    return this.sessionId!;
  }

  /**
   * Get session data
   */
  getSessionData(): SessionData | null {
    return this.sessionData;
  }

  /**
   * Update session activity
   * FIXED (CRITICAL-04): Check session validity BEFORE updating lastActivity
   * This ensures sessions actually timeout after the configured period
   */
  updateActivity(eventType?: string): void {
    const now = Date.now();

    // CRITICAL FIX: Check session validity BEFORE updating lastActivity
    // If we update lastActivity first, sessions will never timeout!
    if ((!this.sessionData || !this.isSessionValid(this.sessionData, now)) && this.renewSession()) {
      // cleanEventProperties: the tracked event that opened the session counts toward it
      // (before, the landing event of a mid-page session read 0). An activity tick
      // (no eventType) still only opens the session.
      if (this.cleanCounters() && eventType !== undefined && this.sessionData) {
        this.countEvent(eventType);
        this.saveSession();
      }
      return;
    }
    if (!this.sessionData) return;

    // Session is valid - update activity timestamp
    this.lastActivity = now;
    this.sessionData.lastActivity = now;
    this.sessionData.duration = now - this.sessionData.startTime;

    // Update counters (only if session is valid). cleanEventProperties: an activity tick
    // (mousedown/keydown/scroll/touchstart, no eventType) refreshes lastActivity above but
    // is not an event, so it no longer increments session_events.
    if (this.cleanCounters()) {
      if (eventType !== undefined) this.countEvent(eventType);
    } else {
      if (eventType === 'pageview' || eventType === 'page_view') {
        this.sessionData.pageViews++;
      }
      this.sessionData.events++;
    }

    this.saveSession();
  }

  private countEvent(eventType: string): void {
    if (!this.sessionData) return;
    if (eventType === 'pageview' || eventType === 'page_view') {
      this.sessionData.pageViews++;
    }
    this.sessionData.events++;
  }

  /**
   * Check if session is active
   */
  isSessionActive(): boolean {
    if (!this.sessionData) return false;
    
    const now = Date.now();
    return this.isSessionValid(this.sessionData, now);
  }

  /**
   * End the current session
   * Fixed Issue #23: Stop activity monitor when session ends
   */
  endSession(): void {
    if (this.sessionData) {
      this.sessionData.isActive = false;
      this.saveSession();
    }
    this.sessionId = null;
    this.sessionData = null;
    // Issue #23: Clean up activity monitor when session ends
    this.destroy();
  }

  /**
   * Save session to storage
   */
  private saveSession(): void {
    if (this.sessionData) {
      // The stored record carries the visitor id so IdentityManager can
      // recover it when the browser drops the visitor id but keeps this
      // record. Not written while the id must not persist.
      const { visitorId: _stale, ...data } = this.sessionData;
      const visitorId = this.visitorIdProvider?.() ?? null;
      storage.set(this.SESSION_KEY, visitorId ? { ...data, visitorId } : data);
    }
  }

  /**
   * Stamp the current visitor id onto the stored session record from now on,
   * starting with the record already in storage. `provider` answers null while the id
   * must not be stored; `pageVisitorId` is always the visitor this page sends as.
   */
  setVisitorIdProvider(provider: () => string | null, pageVisitorId?: () => string): void {
    this.visitorIdProvider = provider;
    this.pageVisitorId = pageVisitorId ?? null;
    this.saveSession();
  }

  /**
   * Re-write the stored record now, so a consent change takes effect on it
   * immediately: the visitor id is added on a grant and removed on a
   * withdrawal / opt-out (the provider answers null then).
   */
  refreshStoredRecord(): void {
    this.saveSession();
  }

  /**
   * Get session timeout
   */
  getTimeout(): number {
    return this.sessionTimeout;
  }

  /**
   * Set session timeout
   */
  setTimeout(timeout: number): void {
    this.sessionTimeout = timeout;
  }

  /**
   * Store session attribution
   * Fixed Issue #24: Use single key instead of one per session
   */
  storeAttribution(attribution: Attribution): void {
    storage.set('dl_current_session_attribution', {
      ...attribution,
      sessionId: this.sessionId,
      timestamp: Date.now()
    });
  }

  /**
   * Get session attribution
   * Fixed Issue #24: Use single key instead of one per session
   * FIXED (CRITICAL-04): Verify session is still active before returning attribution
   */
  getAttribution(): Attribution | null {
    if (!this.sessionId) return null;

    // CRITICAL FIX: Verify session is still active
    if (!this.isSessionActive()) {
      return null;
    }

    const data = storage.get('dl_current_session_attribution');
    // Only return if it matches current session
    if (data && data.sessionId === this.sessionId) {
      return data;
    }
    return null;
  }

  /**
   * Get session metrics
   */
  getMetrics(): Record<string, any> {
    if (!this.sessionData) return {};

    if (this.cleanCounters()) {
      // session_duration left out: it equals time_since_session_start.
      return {
        session_id: this.sessionId,
        session_page_views: this.sessionData.pageViews,
        session_events: this.sessionData.events,
        session_start: this.sessionData.startTime,
        time_since_session_start: Date.now() - this.sessionData.startTime
      };
    }

    return {
      session_id: this.sessionId,
      session_duration: this.sessionData.duration,
      session_page_views: this.sessionData.pageViews,
      session_events: this.sessionData.events,
      session_start: this.sessionData.startTime,
      time_since_session_start: Date.now() - this.sessionData.startTime
    };
  }

  /**
   * Setup activity monitor for automatic session timeout
   */
  private setupActivityMonitor(): void {
    // Monitor user activity
    const activityEvents = ['mousedown', 'keydown', 'scroll', 'touchstart'];
    
    const handleActivity = () => {
      const now = Date.now();
      if (this.sessionData && now - this.lastActivity > 1000) { // Debounce 1 second
        this.updateActivity();
      }
    };

    activityEvents.forEach(event => {
      window.addEventListener(event, handleActivity, { passive: true, capture: true });
      this.activityListeners.push({ event, handler: handleActivity });
    });
    // Moving the mouse means the visitor is back, but does not keep a session going. The
    // replay recorder does count it, and must not record under the session that ended.
    const handleReturn = () => {
      if (this.sessionData && Date.now() - this.lastActivity > this.sessionTimeout) this.updateActivity();
    };
    window.addEventListener('mousemove', handleReturn, { passive: true, capture: true });
    this.activityListeners.push({ event: 'mousemove', handler: handleReturn });
    // No timer: an expired session is renewed by the next event, read or activity. A timer
    // started a new session every 30 minutes in every tab left open, with nobody there.
  }

  /**
   * Cleanup listeners
   */
  destroy(): void {
    // Remove activity listeners
    this.activityListeners.forEach(({ event, handler }) => {
      window.removeEventListener(event, handler, { capture: true }); // as added, or it stays
    });
    this.activityListeners = [];
  }

  /**
   * Get session number (count of sessions)
   */
  getSessionNumber(): number {
    const count = storage.get('dl_session_count', 0);
    return count + 1;
  }

  /**
   * Increment session count
   */
  private incrementSessionCount(): void {
    const count = storage.get('dl_session_count', 0);
    storage.set('dl_session_count', count + 1);
  }

  /**
   * Debug logging (only with `debug: true` in the SDK config)
   */
  private log(...args: any[]): void {
    if (this.debug) {
      console.log('[Datalyr Session]', ...args);
    }
  }
}
