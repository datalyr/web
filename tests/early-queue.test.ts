/**
 * Early-call queue: calls queued on the README inline stub before the script
 * loaded are replayed after init(), consent first, then the rest in call order.
 * No stub = exactly the old behaviour.
 */
import { MAX_EARLY_CALLS, isEarlyCallStub, orderEarlyCalls, readEarlyCalls } from '../src/early-queue';

type SdkModule = typeof import('../src/index');

function loadSdk(): SdkModule {
  let sdk!: SdkModule;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    sdk = require('../src/index') as SdkModule;
  });
  return sdk;
}

/** The README stub, as a page would run it. */
function installStub(): any {
  const w = window as any;
  // Same shape as the README snippet.
  const d: any = (w.datalyr = { __dl_stub: 1, q: [] });
  ['init', 'track', 'page', 'identify', 'alias', 'group', 'screen', 'setConsent', 'optOut', 'optIn',
    'reset', 'setSuperProperties', 'unsetSuperProperty', 'trackAppDownloadClick', 'flush'].forEach((n) => {
    d[n] = function (...args: unknown[]) {
      if (!(d.q.length >= 100)) d.q.push([n, ...args]);
    };
  });
  return d;
}

const CONFIG = {
  workspaceId: 'workspace-early-queue-test',
  enableContainer: false,
  enableFingerprinting: false,
  enablePerformanceTracking: false,
  trackPageViews: false,
  trackSPA: false,
  stripePaymentLinks: false,
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  delete (window as any).datalyr;
  localStorage.clear();
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  try { (window as any).datalyr?.destroy?.(); } catch { /* ignore */ }
  delete (window as any).datalyr;
  jest.restoreAllMocks();
});

describe('without the stub (unchanged behaviour)', () => {
  it('an existing non-stub global is reused as before, even one with a q array', () => {
    const existing = { q: [['track', 'x']], marker: 'existing' };
    (window as any).datalyr = existing;
    const sdk = loadSdk();
    expect(sdk.datalyr).toBe(existing);
    expect((window as any).datalyr).toBe(existing);
  });

  it('a fresh page gets a plain instance with no early calls', () => {
    const sdk = loadSdk();
    expect((sdk.datalyr as any).earlyCalls).toBeNull();
  });

  it('a real SDK instance is never taken for a stub', () => {
    const sdk = loadSdk();
    const instance: any = sdk.createDatalyrInstance();
    instance.__dl_stub = 1;
    instance.q = [];
    expect(isEarlyCallStub(instance)).toBe(false);
  });
});

describe('with the stub', () => {
  it('replaces the stub with the real instance', () => {
    const stub = installStub();
    const sdk = loadSdk();
    expect(sdk.datalyr).not.toBe(stub);
    expect((window as any).datalyr).toBe(sdk.datalyr);
    expect(typeof sdk.datalyr.getWorkspaceId).toBe('function');
  });

  it('replays consent first, then every other call in its original order', async () => {
    const stub = installStub();
    stub.track('first_click', { a: 1 });
    stub.identify('user_1', { plan: 'pro' });
    stub.page({ title: 'x' });
    stub.setConsent({ analytics: true, marketing: false });
    stub.optIn();
    stub.track('second_click');
    const sdk = loadSdk();
    const instance = sdk.datalyr as any;
    const order: string[] = [];
    for (const m of ['track', 'identify', 'page', 'setConsent', 'optIn']) {
      const original = instance[m].bind(instance);
      jest.spyOn(instance, m).mockImplementation((...args: unknown[]) => {
        order.push(`${m}:${typeof args[0] === 'string' ? args[0] : ''}`);
        return original(...args);
      });
    }

    instance.init(CONFIG);
    await tick();

    // Leave out the SDK's own track() calls ($identify, pageview) made by identify()/page().
    expect(order.filter((o) => o !== 'track:$identify' && o !== 'track:pageview')).toEqual([
      'setConsent:',
      'optIn:',
      'track:first_click',
      'identify:user_1',
      'page:',
      'track:second_click',
    ]);
    // Consent was recorded before init() read it.
    expect(instance.consent).toEqual({ analytics: true, marketing: false });
  });

  it('a queued optOut stops tracking before the first page view', async () => {
    const stub = installStub();
    stub.optOut();
    stub.track('should_not_send');
    const sdk = loadSdk();
    const instance = sdk.datalyr as any;
    instance.init({ ...CONFIG, trackPageViews: true });
    expect(instance.isOptedOut()).toBe(true);
    await instance.ready();
    expect(instance.getQueueStats()?.queued ?? 0).toBe(0);
  });

  it('a queued optOut is in force before the landing capture: no touch, no _fbp/_fbc written', async () => {
    window.history.replaceState({}, '', '/?fbclid=fb1&utm_source=news');
    const stub = installStub();
    stub.optOut();
    const sdk = loadSdk();
    const instance = sdk.datalyr as any;
    instance.init(CONFIG);
    await instance.ready();
    expect(localStorage.getItem('dl_dl_first_touch')).toBeNull();
    expect(localStorage.getItem('dl_dl_last_touch')).toBeNull();
    expect(document.cookie).not.toMatch(/(^|; )_fb[pc]=/);
    expect(document.cookie).toMatch(/__dl_opt_out=true/);
    for (const k of ['__dl_opt_out', '_fbp', '_fbc', '_dl_fbclid_at']) {
      document.cookie = `${k}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
    }
    window.history.replaceState({}, '', '/');
  });

  it('identify and reset keep their place among the other calls (logout then login)', () => {
    const stub = installStub();
    stub.identify('user_a');
    stub.track('between');
    stub.reset();
    stub.identify('user_b');
    const sdk = loadSdk();
    const instance = sdk.datalyr as any;
    const order: string[] = [];
    for (const m of ['identify', 'reset', 'track']) {
      jest.spyOn(instance, m).mockImplementation((...args: unknown[]) => {
        order.push(`${m}:${typeof args[0] === 'string' ? args[0] : ''}`);
      });
    }
    instance.init(CONFIG);
    expect(order).toEqual(['identify:user_a', 'track:between', 'reset:', 'identify:user_b']);
  });

  it('calls not yet replayed move to the fresh instance when the bootstrap replaces a failed one', () => {
    const stub = installStub();
    stub.track('kept');
    const sdk = loadSdk();
    const first = sdk.datalyr as any;
    first.destroy(); // what the bootstrap does after a failed init()
    const fresh = sdk.createDatalyrInstance() as any;
    (window as any).datalyr = fresh;
    const trackSpy = jest.spyOn(fresh, 'track');
    fresh.init(CONFIG);
    expect(trackSpy).toHaveBeenCalledWith('kept');
    stub.track('later'); // a kept stub reference reaches the new global
    expect(trackSpy).toHaveBeenCalledWith('later');
  });

  it('drops unknown methods and malformed entries, keeps at most 100 calls, never throws', () => {
    const stub = installStub();
    stub.q.push(['eval', 'alert(1)'], ['getVisitorId'], 'junk', [42], null);
    for (let i = 0; i < 150; i++) stub.q.push(['track', `e${i}`]);
    const calls = readEarlyCalls(stub);
    expect(calls.length).toBe(MAX_EARLY_CALLS);
    expect(calls.every((c) => c.method === 'track')).toBe(true);
    expect(calls[0].args).toEqual(['e0']);
    expect(orderEarlyCalls([{ method: 'eval', args: [] }, { method: 'init', args: [{}] }])).toEqual([]);

    expect(() => loadSdk()).not.toThrow();
  });

  it('a queued call that throws does not stop the others', async () => {
    const stub = installStub();
    stub.track('a');
    stub.track('b');
    const sdk = loadSdk();
    const instance = sdk.datalyr as any;
    const seen: string[] = [];
    jest.spyOn(instance, 'track').mockImplementation((name: unknown) => {
      seen.push(String(name));
      if (name === 'a') throw new Error('boom');
    });
    expect(() => instance.init(CONFIG)).not.toThrow();
    expect(seen).toEqual(['a', 'b']);
  });

  it('uses the first queued init() when nothing else initialises the SDK', async () => {
    const stub = installStub();
    stub.init(CONFIG);
    stub.track('queued_event');
    const sdk = loadSdk();
    const instance = sdk.datalyr as any;
    const trackSpy = jest.spyOn(instance, 'track');
    expect(instance.getWorkspaceId()).toBeNull();
    await tick();
    expect(instance.getWorkspaceId()).toBe(CONFIG.workspaceId);
    expect(trackSpy).toHaveBeenCalledWith('queued_event');
  });

  it('a queued init() is ignored when the script tag already initialised the SDK', async () => {
    const stub = installStub();
    stub.init({ ...CONFIG, workspaceId: 'other-workspace' });
    const sdk = loadSdk();
    const instance = sdk.datalyr as any;
    instance.init(CONFIG); // what the script-tag bootstrap does
    await tick();
    expect(instance.getWorkspaceId()).toBe(CONFIG.workspaceId);
  });

  it('calls pushed through a kept stub reference after the takeover still arrive', async () => {
    const stub = installStub();
    const sdk = loadSdk();
    const instance = sdk.datalyr as any;
    const trackSpy = jest.spyOn(instance, 'track');
    stub.track('before_init'); // page code holding the old stub object
    instance.init(CONFIG);
    expect(trackSpy).toHaveBeenCalledWith('before_init');
    stub.track('after_init');
    expect(trackSpy).toHaveBeenCalledWith('after_init');
  });
});
