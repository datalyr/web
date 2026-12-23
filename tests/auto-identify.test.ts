/**
 * Auto-identify (opt-in): it must not disturb the page's requests, nor take somebody
 * else's email for the visitor's.
 */

export {};

import { AutoIdentifyManager } from '../src/auto-identify';

const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const json = (data: unknown) => {
  const response = { ok: true, headers: { get: () => 'application/json' }, clone: () => response, json: async () => data };
  return response as unknown as Response;
};

describe('AutoIdentifyManager', () => {
  const originalFetch = window.fetch;
  const originalOpen = XMLHttpRequest.prototype.open;
  let manager: AutoIdentifyManager;
  let found: string[];

  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = '';
    found = [];
  });

  afterEach(() => {
    manager?.destroy();
    window.fetch = originalFetch;
    jest.useRealTimers();
  });

  async function start(config: Record<string, unknown>): Promise<void> {
    manager = new AutoIdentifyManager({ captureFromForms: false, captureFromShopify: false, ...config });
    await manager.initialize((email) => { found.push(email); });
  }

  describe('API requests', () => {
    async function answer(data: unknown): Promise<string[]> {
      window.fetch = jest.fn(async () => json(data)) as unknown as typeof fetch;
      await start({ captureFromAPI: true });
      await window.fetch('/api/x');
      for (let i = 0; i < 5; i++) { await settle(); await new Promise((r) => setTimeout(r, 0)); }
      return found;
    }

    test('an answer about one person identifies them', async () => {
      expect(await answer({ user: { email: 'jane@shop.io' }, billing: { email: 'Jane@shop.io' } })).toEqual(['jane@shop.io']);
    });

    test('a client that keeps fetch on its own object still works', async () => {
      const calledOn: unknown[] = [];
      window.fetch = function (this: unknown) { calledOn.push(this); return Promise.resolve(json({})); } as unknown as typeof fetch;
      await start({ captureFromAPI: true });
      const client = { fetch: window.fetch };
      await client.fetch('/api/x');
      expect(calledOn[0] === window).toBe(true); // a browser refuses any other
    });

    test('an answer about several people identifies nobody', async () => {
      expect(await answer({ team: [{ email: 'jane@shop.io' }, { email: 'joe@shop.io' }] })).toEqual([]);
    });

    test('a kept reference to fetch works after destroy()', async () => {
      const response = json({});
      window.fetch = jest.fn(async () => response) as unknown as typeof fetch;
      await start({ captureFromAPI: true });
      const kept = window.fetch;
      manager.destroy();
      await expect(kept('/api/x')).resolves.toBe(response);
    });

    test('a wrapper another script put around fetch stays', async () => {
      window.fetch = jest.fn(async () => json({})) as unknown as typeof fetch;
      await start({ captureFromAPI: true });
      const ours = window.fetch;
      const theirs = ((...args: Parameters<typeof fetch>) => ours(...args)) as typeof fetch;
      window.fetch = theirs;
      manager.destroy();
      expect(window.fetch).toBe(theirs);
    });

    test('a request is sent once, also when it fails', async () => {
      const page = jest.fn(async () => { throw new TypeError('offline'); });
      window.fetch = page as unknown as typeof fetch;
      await start({ captureFromAPI: true });
      await expect(window.fetch('/api/x', { method: 'POST', body: '{}' })).rejects.toThrow('offline');
      expect(page).toHaveBeenCalledTimes(1);
    });

    test('destroy() puts XMLHttpRequest back', async () => {
      await start({ captureFromAPI: true });
      expect(XMLHttpRequest.prototype.open).not.toBe(originalOpen);
      manager.destroy();
      expect(XMLHttpRequest.prototype.open).toBe(originalOpen);
    });
  });

  describe('forms', () => {
    const own = '<input type="email" name="email" value="jane@shop.io">';

    async function submit(inputs: string): Promise<string[]> {
      document.body.innerHTML = `<form>${inputs}</form>`;
      await start({ captureFromForms: true });
      document.querySelector('form')!.dispatchEvent(new Event('submit'));
      for (let i = 0; i < 5; i++) { await settle(); await new Promise((r) => setTimeout(r, 0)); }
      return found;
    }

    test.each([
      ['a hidden list id next to it', `${own}<input type="hidden" name="email_list_id" value="7">`],
      ['a newsletter checkbox next to it', `${own}<input type="checkbox" name="email_marketing">`],
      ['the only email field is hidden', '<input type="hidden" name="email" value="jane@shop.io">'],
      ['a field named preferred_email', '<input type="email" name="preferred_email" value="jane@shop.io">'],
    ])('%s: the visitor is identified', async (_label, inputs) => {
      expect(await submit(inputs)).toEqual(['jane@shop.io']);
    });

    test('an address that only ends in "test" before the @ is a real one', async () => {
      expect(await submit('<input type="email" name="email" value="latest@shop.io">')).toEqual(['latest@shop.io']);
    });

    test.each(['recipient_email', 'friend_email', 'refer_email', 'email_to', 'gift-email', 'signupReferrerEmail', 'shopReferralEmail', 'emailToAddress'])('%s is somebody else', async (name) => {
      expect(await submit(`<input type="email" name="${name}" value="joe@shop.io">`)).toEqual([]);
    });

    test('many page changes cause one scan', async () => {
      await start({ captureFromForms: true });
      const scan = jest.spyOn(manager as any, 'scanForEmailForms');
      for (let i = 0; i < 20; i++) {
        document.body.appendChild(document.createElement('p'));
        await settle();
      }
      await new Promise((r) => setTimeout(r, 300));
      expect(scan).toHaveBeenCalledTimes(1);
    });
  });
});
