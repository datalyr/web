/**
 * Sessions with several tabs open: a forgotten tab must not start visits by itself,
 * nor split the visit another tab is in.
 */

export {};

import { SessionManager } from '../src/session';
import { storage } from '../src/storage';

const MINUTE = 60_000;
const START = 1_800_000_000_000;

describe('sessions across tabs', () => {
  const originalFetch = global.fetch;
  const tabs: SessionManager[] = [];

  beforeEach(() => {
    localStorage.clear();
    jest.useFakeTimers();
    jest.setSystemTime(START);
  });

  afterEach(() => {
    tabs.splice(0).forEach((tab) => tab.destroy());
    global.fetch = originalFetch;
    jest.useRealTimers();
    localStorage.clear();
  });

  function openTab(visitorId: string | null = null): SessionManager {
    const tab = new SessionManager();
    if (visitorId) (tab.setVisitorIdProvider as any)(() => visitorId, () => visitorId);
    tabs.push(tab);
    return tab;
  }

  /** Time passes with nobody touching this browser. */
  const idle = (minutes: number) => jest.advanceTimersByTime(minutes * MINUTE);

  test('a tab left open overnight starts no sessions', () => {
    openTab();
    idle(10 * 60);
    expect(storage.get('dl_session_count')).toBe(1);
  });

  test('coming back after the timeout starts exactly one new session', () => {
    const tab = openTab();
    const first = tab.getSessionId();
    idle(10 * 60);
    tab.updateActivity('pageview');
    expect(tab.getSessionId()).not.toBe(first);
    expect(storage.get('dl_session_count')).toBe(2);
  });

  test('an old tab joins the visit going on in another tab', () => {
    const old = openTab();
    idle(29);
    const active = openTab(); // same session, kept alive here
    active.updateActivity('pageview');
    idle(20); // the old tab's copy has expired, the visit has not
    active.updateActivity('pageview');
    const visit = active.getSessionId();

    old.updateActivity('pageview');
    expect(old.getSessionId()).toBe(visit);
    expect(storage.get('dl_session_data').id).toBe(visit);
    expect(storage.get('dl_session_count')).toBe(1);
  });

  test('an old tab joins the session another tab started later, and its event counts there', () => {
    const old = openTab();
    idle(40);
    const active = openTab();
    active.updateActivity('pageview');
    const changed = jest.fn();
    old.onSessionChange(changed);

    old.updateActivity('pageview');
    expect(old.getSessionId()).toBe(active.getSessionId());
    expect(old.getMetrics().session_page_views).toBe(2);
    expect(changed).toHaveBeenCalledWith(active.getSessionId());
  });

  test('a session of another visitor is not joined', () => {
    const old = openTab('anon_a');
    idle(40);
    const other = openTab('anon_b');
    other.updateActivity('pageview');
    old.updateActivity('pageview');
    expect(old.getSessionId()).not.toBe(other.getSessionId());
  });

  test('after a logout in another tab, an old tab does not join the new visitor', () => {
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => '' })) as unknown as typeof fetch;
    const page = (): any => {
      let sdk: any;
      jest.isolateModules(() => { sdk = require('../src/index').createDatalyrInstance(); });
      sdk.init({
        workspaceId: 'ws-tabs', enablePerformanceTracking: false, enableContainer: false, trackPageViews: false,
        trackSPA: false, stripePaymentLinks: false, stripeCheckoutSessions: false, inAppHandoff: false,
      });
      tabs.push({ destroy: () => sdk.destroy() } as SessionManager);
      return sdk;
    };
    const old = page();
    idle(40);
    const other = page();
    other.reset(); // logout: a new visitor
    other.track('pageview');
    expect(other.getAnonymousId()).not.toBe(old.getAnonymousId());

    old.track('add_to_cart');
    expect(old.getSessionId()).not.toBe(other.getSessionId());
  });

  test('only moving the mouse after a long break starts a new session, but does not keep one going', () => {
    const tab = openTab();
    const first = tab.getSessionId();
    const changed = jest.fn();
    tab.onSessionChange(changed);
    idle(20);
    window.dispatchEvent(new Event('mousemove'));
    expect(changed).not.toHaveBeenCalled();
    idle(11); // 31 minutes after the last real activity
    window.dispatchEvent(new Event('mousemove'));
    expect(changed).toHaveBeenCalledTimes(1);
    expect(tab.getSessionId()).not.toBe(first);
  });

  test('createNewSession() (logout) always starts a new session', () => {
    const tab = openTab();
    openTab().updateActivity('pageview');
    const before = tab.getSessionId();
    expect(tab.createNewSession()).not.toBe(before);
  });

  test('destroy() stops listening', () => {
    const tab = openTab();
    const activity = jest.spyOn(tab, 'updateActivity');
    tab.destroy();
    jest.setSystemTime(START + 5000);
    window.dispatchEvent(new Event('scroll'));
    expect(activity).not.toHaveBeenCalled();
  });
});
