/**
 * meta_pixel_watch: detect only. Other tools' fbq track calls are counted;
 * every call reaches the real fbq unchanged; fbq.queue / callMethod / loaded /
 * version behave exactly as without the watch.
 */
import { MetaPixelWatch, asOwnMetaCall, META_WATCH_POLL_FOR_MS } from '../src/meta-watch';

/** Meta's base code (the stub), as a site pastes it. */
function metaBaseCode(): void {
  const f: any = window;
  if (f.fbq) return;
  const n: any = f.fbq = function(...args: unknown[]) {
    // eslint-disable-next-line prefer-rest-params
    n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments);
    void args;
  };
  if (!f._fbq) f._fbq = n;
  n.push = n;
  n.loaded = true;
  n.version = '2.0';
  n.queue = [];
}

let watch: MetaPixelWatch | undefined;
afterEach(() => {
  watch?.stop();
  watch = undefined;
  delete (window as any).fbq;
  delete (window as any)._fbq;
  jest.useRealTimers();
});

describe('Meta pixel watch', () => {
  test('only Meta standard event names are kept; anything else counts as custom', () => {
    metaBaseCode();
    watch = new MetaPixelWatch();
    watch.start();
    const fbq = (window as any).fbq;
    fbq('track', 'user@example.com');
    fbq('trackCustom', 'order_12345_jane');
    fbq('track', 'Purchase', { value: 1 });
    expect(watch.snapshot()).toEqual({ custom: 2, Purchase: 1 });
  });

  test('wraps an fbq already on the page; counts queued and later calls by event name', () => {
    metaBaseCode();
    const original = (window as any).fbq;
    original('init', '123');
    original('track', 'PageView');
    watch = new MetaPixelWatch();
    watch.start();
    const fbq = (window as any).fbq;
    expect(fbq).not.toBe(original);
    fbq('track', 'Lead', { value: 1 });
    fbq('trackCustom', 'Quiz');
    fbq('trackSingle', '123', 'Purchase', { value: 5 });
    fbq('trackSingleCustom', '123', 'Quiz');
    fbq('set', 'autoConfig', false, '123');
    // Custom names are never kept (could carry anything): one 'custom' bucket.
    expect(watch.snapshot()).toEqual({ PageView: 1, Lead: 1, custom: 2, Purchase: 1 });
    // Every call went to the real fbq, unchanged and in order.
    const queued = original.queue.map((a: IArguments) => Array.from(a));
    expect(queued).toEqual([
      ['init', '123'], ['track', 'PageView'], ['track', 'Lead', { value: 1 }], ['trackCustom', 'Quiz'],
      ['trackSingle', '123', 'Purchase', { value: 5 }], ['trackSingleCustom', '123', 'Quiz'], ['set', 'autoConfig', false, '123'],
    ]);
  });

  test("DATALYR's own calls are not counted", () => {
    metaBaseCode();
    watch = new MetaPixelWatch();
    watch.start();
    asOwnMetaCall(() => (window as any).fbq('trackSingle', '123', 'PageView', {}, { eventID: 'e1' }));
    expect(watch.snapshot()).toEqual({});
    expect((window as any).fbq.queue).toHaveLength(1);
  });

  test('queue, callMethod, loaded and version read and write through to the real fbq', () => {
    metaBaseCode();
    const original = (window as any).fbq;
    watch = new MetaPixelWatch();
    watch.start();
    const fbq = (window as any).fbq;
    expect(fbq.queue).toBe(original.queue);
    expect(fbq.loaded).toBe(true);
    expect(fbq.version).toBe('2.0');
    expect(fbq.push).toBe(original);
    // fbevents.js arriving sets callMethod on the global: the stub now calls it.
    const callMethod = jest.fn();
    fbq.callMethod = callMethod;
    expect(original.callMethod).toBe(callMethod);
    fbq('track', 'ViewContent', { a: 1 });
    expect(callMethod).toHaveBeenCalledWith('track', 'ViewContent', { a: 1 });
    expect(watch.snapshot()).toEqual({ ViewContent: 1 });
  });

  test('an fbq created after the watch started is wrapped when assigned', () => {
    watch = new MetaPixelWatch();
    watch.start();
    expect((window as any).fbq).toBeUndefined();
    metaBaseCode();
    (window as any).fbq('track', 'PageView');
    expect(watch.snapshot()).toEqual({ PageView: 1 });
    expect((window as any)._fbq.queue).toHaveLength(1);
    watch.stop();
    // After stop: a plain property again, holding the page's own fbq.
    expect((window as any).fbq).toBe((window as any)._fbq);
    const desc = Object.getOwnPropertyDescriptor(window, 'fbq');
    expect(desc && 'value' in desc).toBe(true);
  });

  test('where the accessor cannot be installed, a capped poll wraps fbq', () => {
    jest.useFakeTimers();
    let spy = jest.spyOn(Object, 'defineProperty').mockImplementationOnce(() => { throw new TypeError('not configurable'); });
    watch = new MetaPixelWatch();
    watch.start();
    spy.mockRestore();
    const stub: any = jest.fn();
    (window as any).fbq = stub;
    jest.advanceTimersByTime(600);
    (window as any).fbq('track', 'Lead');
    expect(stub).toHaveBeenCalledWith('track', 'Lead');
    expect(watch.snapshot()).toEqual({ Lead: 1 });
    expect(jest.getTimerCount()).toBe(0);
    watch.stop();
    expect((window as any).fbq).toBe(stub);

    delete (window as any).fbq;
    spy = jest.spyOn(Object, 'defineProperty').mockImplementationOnce(() => { throw new TypeError('not configurable'); });
    watch = new MetaPixelWatch();
    watch.start();
    spy.mockRestore();
    jest.advanceTimersByTime(META_WATCH_POLL_FOR_MS + 1000);
    expect(jest.getTimerCount()).toBe(0);
  });
});
