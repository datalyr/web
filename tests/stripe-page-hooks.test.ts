/**
 * The Stripe helpers on a busy page: streams are not read to the end, and links never
 * carry a visitor or an email that is no longer the current one.
 */

export {};

import { TextDecoder as NodeTextDecoder, TextEncoder as NodeTextEncoder } from 'util';
import { StripeSessionWatcher } from '../src/stripe-session';
import { datalyr } from '../src/index';

const SESSION = 'cs_live_a1B2c3D4e5F6g7H8i9J0';

/** A Response whose body arrives in chunks. `endless` keeps the last read waiting. */
function streamed(chunks: string[], type: string, endless = false) {
  const encoder = new NodeTextEncoder();
  const state = { reads: 0, cloned: 0, cancelled: false };
  const body = () => {
    let release: (() => void) | undefined;
    return {
      getReader: () => ({
        read: () => {
          const chunk = chunks[state.reads++];
          if (chunk !== undefined) return Promise.resolve({ done: false, value: encoder.encode(chunk) });
          if (!endless) return Promise.resolve({ done: true, value: undefined });
          return new Promise((resolve) => { release = () => resolve({ done: true, value: undefined }); });
        },
        cancel: () => { state.cancelled = true; release?.(); return Promise.resolve(); },
      }),
    };
  };
  const response = {
    headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? type : null) },
    clone: () => { state.cloned++; return { body: body(), text: () => { state.reads = Infinity; return Promise.resolve(chunks.join('')); } }; },
  } as unknown as Response;
  return { response, state };
}

describe('Stripe session capture: large and streamed answers', () => {
  const originalFetch = window.fetch;
  const originalDecoder = (global as any).TextDecoder;
  let watcher: StripeSessionWatcher;
  let seen: string[];

  beforeEach(() => {
    (global as any).TextDecoder = NodeTextDecoder;
    jest.useFakeTimers();
    seen = [];
    watcher = new StripeSessionWatcher();
  });

  afterEach(() => {
    watcher.stop();
    window.fetch = originalFetch;
    (global as any).TextDecoder = originalDecoder;
    jest.useRealTimers();
  });

  async function fetchIt(response: Response) {
    window.fetch = jest.fn().mockResolvedValue(response) as unknown as typeof fetch;
    watcher.start((id) => seen.push(id));
    await window.fetch('/api');
    await settle();
  }
  const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };

  test.each(['text/event-stream', 'application/x-ndjson'])('%s is not copied at all', async (type) => {
    const { response, state } = streamed(['data: 1\n'], type, true);
    await fetchIt(response);
    expect(state.cloned).toBe(0);
  });

  test('the answer of a Next.js server action is read', async () => {
    const { response } = streamed([`1:{"url":"https://checkout.stripe.com/c/pay/${SESSION}"}\n`], 'text/x-component');
    await fetchIt(response);
    expect(seen).toEqual([SESSION]);
  });

  test('a large body is read up to the limit, not to the end', async () => {
    const { response, state } = streamed(Array.from({ length: 100 }, () => 'x'.repeat(16_384)), 'text/html');
    await fetchIt(response);
    expect(state.reads).toBeLessThanOrEqual(5);
    expect(state.cancelled).toBe(true);
  });

  test('a body that never ends is let go after a few seconds', async () => {
    const { response, state } = streamed(['{"a":1'], 'application/json', true);
    await fetchIt(response);
    jest.advanceTimersByTime(6000);
    await settle();
    expect(state.cancelled).toBe(true);
  });

  test('an id split over two chunks is reported whole, once', async () => {
    const { response } = streamed([`{"url":"https://checkout.stripe.com/c/pay/${SESSION.slice(0, 18)}`, `${SESSION.slice(18)}#f"}`], 'application/json');
    await fetchIt(response);
    expect(seen).toEqual([SESSION]);
  });

  test('an id at the very end of the body is reported', async () => {
    const { response } = streamed([SESSION], 'text/plain');
    await fetchIt(response);
    expect(seen).toEqual([SESSION]);
  });
});

describe('Stripe links follow the current visitor', () => {
  const sdk = datalyr as any;
  let visitor: string;

  beforeEach(() => {
    visitor = 'anon_first';
    sdk.config = { privacyMode: 'standard', debug: false };
    sdk.identity = { getAnonymousId: () => visitor };
    sdk.userProperties = { email: 'first@example.com' };
    sdk.queue = { flush: jest.fn() };
    sdk.stampedStripeIds?.clear();
    sdk.stampedStripeEmails?.clear();
  });

  afterEach(() => {
    sdk.stripeLinksDisposer?.();
    sdk.stripeLinksDisposer = undefined;
    document.body.innerHTML = '';
  });

  function link(href: string): HTMLAnchorElement {
    const a = document.createElement('a');
    a.setAttribute('href', href);
    a.addEventListener('click', (e) => e.preventDefault());
    document.body.appendChild(a);
    return a;
  }
  const params = (a: HTMLAnchorElement) => Object.fromEntries(new URL(a.href).searchParams);
  const click = (el: EventTarget) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));

  test('after a logout a link carries the new visitor and no email', () => {
    const a = link('https://buy.stripe.com/abc?utm_source=x');
    sdk.syncStripePaymentLinks([]);
    expect(params(a)).toEqual({ utm_source: 'x', client_reference_id: 'anon_first', prefilled_email: 'first@example.com' });

    visitor = 'anon_second';
    sdk.userProperties = {};
    click(a);
    expect(params(a)).toEqual({ utm_source: 'x', client_reference_id: 'anon_second' });
  });

  test('a copy the page made of a link follows too', () => {
    const a = link('https://buy.stripe.com/abc');
    sdk.syncStripePaymentLinks([]);
    const copy = a.cloneNode() as HTMLAnchorElement;
    document.body.appendChild(copy);
    visitor = 'anon_second';
    sdk.userProperties = {};
    click(copy);
    expect(params(copy)).toEqual({ client_reference_id: 'anon_second' });

    const second = copy.cloneNode() as HTMLAnchorElement;
    document.body.appendChild(second);
    sdk.disposeMarketingLinkDecorators();
    expect(params(second)).toEqual({});
  });

  test('a link inside an SVG stops nothing', () => {
    const svg = link('/chart');
    Object.defineProperty(svg, 'href', { value: { baseVal: '/chart' } }); // as in browsers
    const a = link('https://buy.stripe.com/abc');
    expect(() => sdk.syncStripePaymentLinks([])).not.toThrow();
    expect(params(a).client_reference_id).toBe('anon_first');
  });

  test('a link with the site\'s id and our email is written once', () => {
    const a = link('https://buy.stripe.com/abc?client_reference_id=order_1');
    sdk.syncStripePaymentLinks([]);
    expect(params(a)).toEqual({ client_reference_id: 'order_1', prefilled_email: 'first@example.com' });
    const write = jest.spyOn(HTMLAnchorElement.prototype, 'href', 'set');
    click(a);
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();
    sdk.userProperties = {};
    click(a);
    expect(params(a)).toEqual({ client_reference_id: 'order_1' });
  });

  test('embeds follow too', async () => {
    const table = document.createElement('stripe-pricing-table');
    document.body.appendChild(table);
    sdk.syncStripePaymentLinks([]);
    visitor = 'anon_second';
    link('https://example.com/new'); // any change on the page stamps again
    await new Promise((r) => setTimeout(r, 300));
    expect(table.getAttribute('client-reference-id')).toBe('anon_second');
  });

  test('values the site wrote stay, also after the visitor changes', () => {
    const a = link('https://buy.stripe.com/abc?client_reference_id=order_1&prefilled_email=own%40example.com');
    sdk.syncStripePaymentLinks([]);
    visitor = 'anon_second';
    sdk.userProperties = {};
    click(a);
    expect(params(a)).toEqual({ client_reference_id: 'order_1', prefilled_email: 'own@example.com' });
  });

  test('when consent is withdrawn our values leave the links, the site\'s stay', () => {
    const ours = link('https://buy.stripe.com/abc');
    const own = link('https://buy.stripe.com/def?client_reference_id=order_1');
    sdk.syncStripePaymentLinks([]);
    sdk.disposeMarketingLinkDecorators();
    expect(params(ours)).toEqual({});
    expect(params(own)).toEqual({ client_reference_id: 'order_1' });
  });

  test('a page restored from the back/forward cache still stamps', () => {
    sdk.syncStripePaymentLinks([]);
    window.dispatchEvent(new Event('pagehide'));
    const a = link('https://buy.stripe.com/abc');
    click(a);
    expect(params(a).client_reference_id).toBe('anon_first');
  });

  test('a click dispatched on document itself throws nothing', () => {
    sdk.syncStripePaymentLinks([]);
    const onError = jest.fn((e: Event) => e.preventDefault());
    window.addEventListener('error', onError);
    click(document);
    window.removeEventListener('error', onError);
    expect(onError).not.toHaveBeenCalled();
  });
});
