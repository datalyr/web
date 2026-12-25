/**
 * page_signals: one summary per page view, sent when the page is hidden or left. A figure
 * the browser cannot measure is null, never 0.
 */
import {
  PageSignals, SIGNAL_DEAD_REACT_MS, SIGNAL_DEAD_WAIT_MS, SIGNAL_LATE_MS, SIGNAL_RAGE_CLICKS, SIGNAL_RAGE_RADIUS_PX, SIGNAL_RAGE_WINDOW_MS,
} from '../src/page-signals';
import * as heat from '../src/replay/heat';

let entries: Record<string, any[]>;
let supported: string[];
let observers: Array<{ type: string; emit: (list: any[]) => void; queued: any[] }>;
let beacon: jest.Mock;
let visibility: 'visible' | 'hidden';
let clock: number;
let interactions: number;
let running: PageSignals | null;

class FakeObserver {
  static get supportedEntryTypes(): string[] { return supported; }
  private mine: { type: string; emit: (list: any[]) => void; queued: any[] } | null = null;
  constructor(private readonly callback: (list: any) => void) {}
  observe(options: { type: string }): void {
    this.mine = { type: options.type, queued: [], emit: (list) => this.callback({ getEntries: () => list }) };
    observers.push(this.mine);
    if (entries[options.type]) this.mine.emit(entries[options.type]);
  }
  takeRecords(): any[] { return this.mine ? this.mine.queued.splice(0) : []; }
  disconnect(): void { observers = observers.filter((o) => o !== this.mine); }
}

const ALL = ['largest-contentful-paint', 'paint', 'layout-shift', 'event', 'first-input'];
const emit = (type: string, ...list: any[]): void => observers.filter((o) => o.type === type).forEach((o) => o.emit(list));
const sent = (): any[] => beacon.mock.calls.map((call) => JSON.parse(call[1]));
function show(state: 'visible' | 'hidden'): void {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange'));
}
function pass(ms: number): void {
  clock += ms;
  jest.advanceTimersByTime(ms);
}
function start(context: Record<string, unknown> = {}): PageSignals {
  running = new PageSignals({
    workspaceId: 'ws_1', sdkVersion: '9.9.9', endpoint: 'https://replay.example/replay',
    ids: () => ['anon_1', 'sess_1'], routed: false, hiddenAt: Infinity, allowed: () => true, ...context,
  } as any);
  running.start();
  return running;
}
const click = (selector: string, x = 10, y = 10): void => {
  document.querySelector(selector)!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: x, clientY: y }));
};

beforeEach(() => {
  jest.useFakeTimers();
  entries = {};
  supported = ALL;
  observers = [];
  visibility = 'visible';
  clock = 2000;
  interactions = 0;
  running = null;
  beacon = jest.fn(() => true);
  (globalThis as any).PerformanceObserver = FakeObserver;
  jest.spyOn(performance, 'now').mockImplementation(() => clock);
  Object.defineProperty(performance, 'getEntriesByType', { configurable: true, value: (type: string) => entries[type] ?? [] });
  Object.defineProperty(performance, 'interactionCount', { configurable: true, get: () => interactions });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: 3000 });
  Object.defineProperty(window, 'scrollY', { configurable: true, writable: true, value: 0 });
  Object.defineProperty(navigator, 'sendBeacon', { configurable: true, value: beacon });
  (window as any).innerHeight = 750;
  document.body.innerHTML = '<div id="box">x</div><a id="link" href="#">y</a><input id="field">';
  history.replaceState(null, '', '/pricing?email=a@example.com#top');
});

afterEach(() => {
  running?.stop();
  jest.useRealTimers();
  jest.restoreAllMocks();
  delete (globalThis as any).PerformanceObserver;
  delete (performance as any).getEntriesByType;
  delete (performance as any).interactionCount;
  delete (document as any).visibilityState;
});

test('the click rules are those of the heatmap capture', () => {
  expect([SIGNAL_RAGE_CLICKS, SIGNAL_RAGE_WINDOW_MS, SIGNAL_RAGE_RADIUS_PX, SIGNAL_DEAD_WAIT_MS, SIGNAL_DEAD_REACT_MS])
    .toEqual([heat.RAGE_CLICKS, heat.RAGE_WINDOW_MS, heat.RAGE_RADIUS_PX, heat.DEAD_WAIT_MS, heat.DEAD_SCROLL_SELECT_MS]);
});

test('one summary when the page is hidden: every figure, the path only, plain text', () => {
  entries = {
    'largest-contentful-paint': [{ startTime: 900 }, { startTime: 1450.6 }],
    paint: [{ name: 'first-paint', startTime: 600 }, { name: 'first-contentful-paint', startTime: 700.4 }],
    'layout-shift': [
      { startTime: 800, value: 0.05 }, { startTime: 1200, value: 0.05 }, // one burst
      { startTime: 1900, value: 0.4, hadRecentInput: true }, // the visitor's own tap
      { startTime: 1950, value: 0.02 }, // still the first burst
      { startTime: 3500, value: 0.07 }, { startTime: 3600, value: 0.02 }, // another one, smaller
    ],
    'first-input': [{ interactionId: 7, startTime: 1500, duration: 16 }],
  };
  start();
  interactions = 2;
  emit('event', { interactionId: 7, startTime: 1500, duration: 48 }, { interactionId: 9, startTime: 1800, duration: 180 }, { interactionId: 0, startTime: 1800, duration: 999 });
  (window as any).scrollY = 1500;
  window.dispatchEvent(new Event('scroll'));
  pass(8000);
  (window as any).scrollY = 0; // back at the top: the deepest point stays
  window.dispatchEvent(new ErrorEvent('error', { message: 'x is not defined' }));
  window.dispatchEvent(new ErrorEvent('error', { message: 'ResizeObserver loop completed with undelivered notifications.' }));
  show('hidden');
  window.dispatchEvent(new Event('pagehide')); // the same leave

  expect(beacon).toHaveBeenCalledTimes(1);
  expect(beacon.mock.calls[0][0]).toBe('https://replay.example/replay?mode=signals');
  expect(typeof beacon.mock.calls[0][1]).toBe('string');
  const [body] = sent();
  expect(body).toEqual({
    w: 'ws_1', v: 'anon_1', s: 'sess_1', p: expect.any(String), n: 1, sv: '9.9.9', t: expect.any(Number), path: '/pricing', nav: 'load',
    lcp: 1451, fcp: 700, inp: 180, cls: 0.12, vis: 10000, depth: 0.75, rage: 0, dead: 0, err: 1,
  });
  expect(beacon.mock.calls[0][1]).not.toMatch(/example\.com|email|#top/);
});

test('what the browser cannot measure is null; a measured zero is 0', () => {
  supported = ['paint'];
  start();
  show('hidden');
  expect(sent()[0]).toMatchObject({ lcp: null, fcp: null, inp: null, cls: null });
  running!.stop();
  visibility = 'visible';
  supported = ALL;
  start();
  show('hidden');
  expect(sent()[1]).toMatchObject({ lcp: null, inp: null, cls: 0 });
});

test('load times are left out when the page was opened in the background', () => {
  entries = { 'visibility-state': [{ name: 'hidden', startTime: 0 }], 'largest-contentful-paint': [{ startTime: 1200 }], paint: [{ name: 'first-contentful-paint', startTime: 1100 }] };
  start();
  pass(500);
  show('hidden');
  expect(sent()[0]).toMatchObject({ lcp: null, fcp: null, vis: 500 }); // seen only since the script knows
});

test('hidden before the script started, in a browser that keeps no record of it', () => {
  entries = { 'largest-contentful-paint': [{ startTime: 500 }, { startTime: 1200 }], paint: [{ name: 'first-contentful-paint', startTime: 1100 }] };
  clock = 300_000;
  start({ hiddenAt: 1000 });
  pass(500);
  show('hidden');
  expect(sent()[0]).toMatchObject({ lcp: 500, fcp: null, vis: 500 }); // not the five minutes before
});

test('a browser with its own record is believed over the script', () => {
  entries = { 'visibility-state': [{ name: 'visible', startTime: 0 }], 'largest-contentful-paint': [{ startTime: 1200 }] };
  start({ hiddenAt: 0 }); // a prerendered page counts as hidden until it is shown
  show('hidden');
  expect(sent()[0]).toMatchObject({ lcp: 1200, vis: 2000 });
});

test('a prerendered page is measured from when it is shown; one never shown sends nothing', () => {
  (document as any).prerendering = true;
  visibility = 'hidden';
  const signals = start({ hiddenAt: 0 });
  window.dispatchEvent(new Event('pagehide'));
  signals.routeChanged();
  expect(sent()).toHaveLength(0);
  pass(8000);
  delete (document as any).prerendering;
  visibility = 'visible';
  entries = {
    navigation: [{ activationStart: 10_000 }],
    'visibility-state': [{ name: 'hidden', startTime: 0 }, { name: 'visible', startTime: 10_000 }],
    'largest-contentful-paint': [{ startTime: 10_300 }],
  };
  document.dispatchEvent(new Event('prerenderingchange'));
  pass(1000);
  show('hidden');
  expect(sent()).toEqual([expect.objectContaining({ nav: 'load', lcp: 300, vis: 1000 })]);
});

test('nothing thrown while sending reaches the page', () => {
  const before = global.fetch;
  global.fetch = (() => undefined) as any; // wrapped by the site
  beacon.mockReturnValue(false);
  start();
  history.pushState(null, '', '/signup');
  running!.routeChanged();
  expect(() => pass(SIGNAL_LATE_MS)).not.toThrow();
  beacon.mockImplementation(() => { throw new TypeError('blocked'); });
  history.pushState(null, '', '/thanks');
  running!.routeChanged();
  expect(() => pass(SIGNAL_LATE_MS)).not.toThrow();
  global.fetch = before;
  expect(beacon).toHaveBeenCalledTimes(2);
});

test('a visitor who comes back sends the same page view again, with the totals', () => {
  start();
  show('hidden');
  pass(60_000); // not visible
  show('visible');
  pass(3000);
  window.dispatchEvent(new Event('pagehide'));
  const [first, second] = sent();
  expect(second.p).toBe(first.p);
  expect([first.n, second.n]).toEqual([1, 2]);
  expect(second.t).toBe(first.t);
  expect([first.vis, second.vis]).toEqual([2000, 5000]);
  for (let i = 0; i < 30; i++) { show('visible'); show('hidden'); }
  expect(sent()).toHaveLength(10);
});

test('a route change ends the page view; an anchor or a query does not', () => {
  entries = { 'largest-contentful-paint': [{ startTime: 1000 }] };
  const signals = start();
  history.pushState(null, '', '/pricing?plan=2#faq');
  signals.routeChanged();
  expect(sent()).toHaveLength(0);
  history.pushState(null, '', '/signup');
  signals.routeChanged();
  emit('largest-contentful-paint', { startTime: 2500 });
  emit('event', { interactionId: 3, startTime: 1500, duration: 400 }); // the tap that changed the page, reported after it
  pass(1500);
  emit('event', { interactionId: 4, startTime: 1600, duration: 900 }); // too late: the page before is sent
  show('hidden');
  const [first, second] = sent();
  expect(first).toMatchObject({ path: '/pricing', nav: 'load', lcp: 1000, inp: 400, vis: 2000 });
  expect(second).toMatchObject({ path: '/signup', nav: 'route', lcp: null, inp: null, vis: 1500, n: 1 });
  expect(second.p).not.toBe(first.p);
});

test('the script started after a route change: no load times for this view', () => {
  entries = { 'largest-contentful-paint': [{ startTime: 1000 }] };
  start({ routed: true });
  show('hidden');
  expect(sent()[0]).toMatchObject({ nav: 'route', lcp: null });
});

describe('a site that reports its pages itself', () => {
  let reported: string;
  const go = (path: string, tell: boolean): void => {
    history.pushState(null, '', path);
    if (!tell) return;
    reported = path;
    running!.routeChanged();
  };
  const begin = (path = '/pricing'): void => {
    reported = path;
    start({ reported: () => location.pathname === reported });
  };
  afterEach(() => { delete (window as any).navigation; });

  const browser = (): EventTarget => Object.assign(new EventTarget(), { currentEntry: {} });
  test.each([
    ['the browser tells', browser()], ['looked at every second', undefined],
    ['an element is called navigation', document.createElement('nav')], ['a variable is', { items: [] }],
  ])('a page it does not report counts for no page (%s)', (_label, navigation: any) => {
    const api = !!navigation?.currentEntry;
    (window as any).navigation = navigation;
    begin();
    pass(3000);
    go('/account/7', false);
    if (api) navigation.dispatchEvent(new Event('currententrychange'));
    else pass(1000);
    click('#box', 300, 300);
    pass(60000);
    window.dispatchEvent(new ErrorEvent('error', { message: 'x' }));
    show('hidden');
    show('visible');
    expect(sent()).toEqual([expect.objectContaining({ path: '/pricing', dead: 0, err: 0, vis: api ? 5000 : 6000 })]);
    go('/docs', true);
    pass(2000);
    show('hidden');
    expect(sent().slice(1)).toEqual([expect.objectContaining({ path: '/docs', nav: 'route', vis: 2000 })]);
  });

  test('a page reported a moment after the address changed is measured from its start', () => {
    const navigation = browser();
    (window as any).navigation = navigation;
    begin();
    go('/docs', false);
    navigation.dispatchEvent(new Event('currententrychange'));
    pass(500);
    reported = '/docs';
    running!.routeChanged();
    pass(1500);
    show('hidden');
    expect(sent().map((s) => [s.path, s.vis])).toEqual([['/pricing', 2000], ['/docs', 2000]]);
  });

  test('an idle tab does not read the session', () => {
    const ids = jest.fn((): [string, string] => ['anon_1', 'sess_1']);
    start({ reported: () => true, ids });
    ids.mockClear();
    pass(3600000);
    expect(ids).not.toHaveBeenCalled();
  });

  test('nothing is sent for a page that is never reported, and stop() ends the watching', () => {
    begin('/other');
    pass(5000);
    show('hidden');
    expect(sent()).toEqual([]);
    running!.stop();
    expect(jest.getTimerCount()).toBe(0);
  });
});

test('rage and dead clicks', async () => {
  start();
  click('#box'); click('#box', 20, 20); click('#box'); click('#box'); // the 3rd and 4th
  document.querySelector('#box')!.textContent = 'opened';
  await Promise.resolve(); // the change answers the first two
  pass(SIGNAL_DEAD_WAIT_MS + 1);
  click('#box', 300, 300);
  pass(SIGNAL_DEAD_WAIT_MS + 1); // nothing happened
  click('#box', 500, 500);
  pass(50);
  window.dispatchEvent(new Event('scroll')); // it scrolled
  pass(SIGNAL_DEAD_WAIT_MS + 1);
  click('#box', 550, 50);
  document.dispatchEvent(new Event('selectionchange')); // the caret moved: no answer
  pass(SIGNAL_DEAD_WAIT_MS + 1);
  click('#box', 650, 50);
  getSelection()!.selectAllChildren(document.querySelector('#box')!);
  document.dispatchEvent(new Event('selectionchange')); // text was selected
  pass(SIGNAL_DEAD_WAIT_MS + 1);
  click('#link', 700, 700);
  click('#field', 900, 900);
  pass(SIGNAL_DEAD_WAIT_MS + 1);
  click('#box', 100, 600);
  show('hidden'); // left before we could know
  pass(SIGNAL_DEAD_WAIT_MS + 1);
  expect(sent()[0]).toMatchObject({ rage: 2, dead: 2 });
});

test('not dead: a form field, a label, a player, editable text, and a component with an inside of its own', () => {
  start();
  const box = document.querySelector('#box')!;
  box.innerHTML = '<select></select><textarea></textarea><label><b>x</b></label><video></video><p contenteditable>x</p><x-card><span>Buy</span></x-card>';
  box.querySelector('x-card')!.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot>';
  ['select', 'textarea', 'label b', 'video', 'p', 'x-card', 'x-card span'].forEach((part, i) => {
    click(`#box ${part}`, i * 100, 0);
    pass(SIGNAL_DEAD_WAIT_MS + 1);
  });
  show('hidden');
  expect(sent()[0]).toMatchObject({ dead: 0 });
});

test('a click on a label is one click, not also the one the browser makes on its field', () => {
  start();
  document.querySelector('#box')!.innerHTML = '<label><b>x</b><input type="checkbox"></label>';
  click('#box b'); // jsdom clicks the checkbox as well, as browsers do
  click('#box b');
  document.querySelector('#box')!.innerHTML = '<label><a>terms</a></label>';
  pass(SIGNAL_RAGE_WINDOW_MS + 1);
  for (let i = 0; i < SIGNAL_RAGE_CLICKS; i++) click('#box a', 200, 200); // a link in a label is clicked once
  show('hidden');
  expect(sent()[0]).toMatchObject({ rage: 1, dead: 0 });
});

test('a button that sends a form is not dead while the next page loads', () => {
  start();
  document.querySelector('#box')!.innerHTML = '<form><button>x</button></form>';
  document.querySelector('form')!.addEventListener('submit', (event) => event.preventDefault());
  click('#box button');
  pass(SIGNAL_DEAD_WAIT_MS + 1);
  show('hidden');
  expect(sent()[0]).toMatchObject({ dead: 0 });
});

test('the page is watched for changes only while a click waits', () => {
  const observe = jest.spyOn(MutationObserver.prototype, 'observe');
  const disconnect = jest.spyOn(MutationObserver.prototype, 'disconnect');
  start();
  expect(observe).not.toHaveBeenCalled();
  click('#box');
  expect(observe).toHaveBeenCalledTimes(1);
  pass(SIGNAL_DEAD_WAIT_MS + 1);
  expect(disconnect).toHaveBeenCalledTimes(1);
});

test('the slowest interaction, leaving one out for every 50', () => {
  start();
  interactions = 120;
  emit('event', ...Array.from({ length: 12 }, (_, i) => ({ interactionId: i + 1, startTime: 1000 + i, duration: 100 + i * 10 })));
  show('hidden');
  expect(sent()[0].inp).toBe(190); // 210, 200, 190
});

test('no consent at the moment of sending: nothing is sent; stopped: nothing is left behind', () => {
  let allowed = true;
  const signals = start({ allowed: () => allowed });
  allowed = false;
  show('hidden');
  expect(beacon).not.toHaveBeenCalled();
  allowed = true;
  show('visible');
  signals.stop();
  show('hidden');
  window.dispatchEvent(new Event('pagehide'));
  expect(beacon).not.toHaveBeenCalled();
  expect(observers).toHaveLength(0);
  expect(jest.getTimerCount()).toBe(0);
});

test('a refused beacon goes out as a request that needs no preflight', () => {
  beacon.mockReturnValue(false);
  const request = jest.fn(async () => ({}));
  const before = global.fetch;
  global.fetch = request as any;
  start();
  show('hidden');
  global.fetch = before;
  expect(request).toHaveBeenCalledWith('https://replay.example/replay?mode=signals', expect.objectContaining({ keepalive: true, mode: 'no-cors', method: 'POST' }));
});

test('left right after a route change: both page views are sent, each with its own entries', () => {
  start();
  history.pushState(null, '', '/signup');
  running!.routeChanged();
  pass(300);
  observers.find((o) => o.type === 'event')!.queued.push(
    { interactionId: 1, startTime: 1900, duration: 250 }, { interactionId: 2, startTime: 2100, duration: 90 },
  );
  window.dispatchEvent(new Event('pagehide'));
  expect(sent().map((b) => [b.path, b.inp, b.vis])).toEqual([['/pricing', 250, 2000], ['/signup', 90, 300]]);
  pass(SIGNAL_LATE_MS * 2);
  expect(sent()).toHaveLength(2);
});

test('a scroll just before a route change never measures the new page', () => {
  start();
  pass(1000); // drawn and measured: 750 of 3000
  (window as any).scrollY = 2250;
  window.dispatchEvent(new Event('scroll'));
  history.pushState(null, '', '/signup');
  running!.routeChanged();
  pass(300);
  (window as any).scrollY = 0;
  pass(5000);
  show('hidden');
  expect(sent().map((b) => b.depth)).toEqual([0.25, 0.25]);
});

test('a page view belongs to who saw it; another visitor on the same page starts another one', () => {
  let ids: [string, string] | null = ['anon_1', 'sess_1'];
  start({ ids: () => ids });
  ids = ['anon_1', 'sess_2']; // the session rolled over while the page stayed open
  running!.routeChanged();
  show('hidden');
  show('visible');
  ids = ['anon_2', 'sess_3']; // a logout
  running!.routeChanged();
  pass(500);
  show('hidden');
  ids = null; // the next session is outside the sample
  show('visible');
  history.pushState(null, '', '/signup');
  running!.routeChanged();
  pass(5000);
  show('hidden');
  expect(sent().slice(0, 1).map((b) => [b.v, b.s, b.path])).toEqual([['anon_1', 'sess_1', '/pricing']]);
  expect(new Set(sent().map((b) => `${b.v} ${b.s} ${b.path}`))).toEqual(new Set(['anon_1 sess_1 /pricing', 'anon_2 sess_3 /pricing']));
});
