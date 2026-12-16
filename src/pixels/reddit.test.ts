/**
 * Reddit Pixel module (p18 W2). The parity block reads
 * src/pixels/__fixtures__/reddit-parity-cases.json, byte-identical to
 * datalyr/datalyr infra/cloudflare/tests/fixtures/reddit-parity/cases.json
 * (postback/tests/reddit.test.js pins the same sha256), so a change on one
 * side fails both.
 */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  REDDIT_PIXEL_SCRIPT, RedditPixel, redditConversionId, redditEvent, redditPixelOnPage, redditTrackParameters,
} from './reddit';

const PARITY_FILE = join(__dirname, '__fixtures__', 'reddit-parity-cases.json');
const PARITY_SHA256 = '5b5ccfe0fce90d4492b05a330769ed85fb59535959c4a4bd33a0dbce11cdc564';
const PARITY = JSON.parse(readFileSync(PARITY_FILE, 'utf8'));

const PIXEL = 't2_pixel9';
const CONFIG = {
  enabled: true, pixel_id: PIXEL,
  events: { purchase: 'Purchase', demo: 'Demo Booked', signup: 'SignUp', pageview: 'PageVisit' },
  values: ['purchase'], purchases: ['purchase'], currencies: {}, page_visit: 'auto' as const,
};
const loadCtx = (allowed = true) => ({ readShopifyPixels: () => [], allowed: () => allowed, log: () => {} });
const trackCtx = { allowed: () => true, log: () => {} };
const calls = (): unknown[][] => Array.from(((window as any).rdt?.callQueue ?? []) as ArrayLike<ArrayLike<unknown>>).map((args) => Array.from(args));
/** pixel.js arriving: it sets rdt.sendEvent; recorded into the same queue. */
const pixelJsLoads = () => { const rdt = (window as any).rdt; rdt.sendEvent = (...args: unknown[]) => { rdt.callQueue.push(args); }; };

function reset(): void {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
  try { delete (window as any).rdt; } catch { (window as any).rdt = undefined; }
}

describe('Reddit Pixel: parity with the server sender (shared cases file)', () => {
  test('the pinned copy (same sha256 in datalyr/datalyr)', () => {
    expect(createHash('sha256').update(readFileSync(PARITY_FILE)).digest('hex')).toBe(PARITY_SHA256);
  });
  test.each(PARITY.conversion_ids.map((c: any) => [c.name, c]) as Array<[string, any]>)('conversionId: %s', (_name: string, c: any) => {
    expect(redditConversionId(c.event_id) ?? null).toBe(c.browser_conversion_id);
    // Whenever the pixel sends an id, it is the server's.
    if (c.browser_conversion_id !== null) expect(c.browser_conversion_id).toBe(c.conversion_id);
  });
  test.each(PARITY.event_types.map((c: any) => [JSON.stringify(c.rule_event), c]) as Array<[string, any]>)('event: %s', (_name: string, c: any) => {
    expect(redditEvent(c.rule_event)).toEqual(c.browser_event);
  });
});

describe('Reddit Pixel: loading', () => {
  beforeEach(() => { reset(); document.head.appendChild(document.createElement('script')); });
  afterEach(reset);

  test("loads like Reddit's base code: rdt stub, pixel.js, init with decimal values, then PageVisit when 'auto'", async () => {
    const pixel = new RedditPixel();
    expect(await pixel.load(CONFIG, loadCtx())).toBe('loaded');
    expect(Array.from(document.querySelectorAll('script[src]')).map((s) => (s as HTMLScriptElement).src)).toEqual([REDDIT_PIXEL_SCRIPT]);
    expect(calls()).toEqual([['init', PIXEL, { optOut: false, useDecimalCurrencyValues: true }], ['track', 'PageVisit']]);
  });

  test.each([['rule'], ['none']])("page_visit '%s': no PageVisit of the pixel's own", async (mode) => {
    await new RedditPixel().load({ ...CONFIG, page_visit: mode as any }, loadCtx());
    expect(calls()).toEqual([['init', PIXEL, { optOut: false, useDecimalCurrencyValues: true }]]);
  });

  test('no consent, disabled or a malformed pixel id: nothing loads', async () => {
    expect(await new RedditPixel().load(CONFIG, loadCtx(false))).toBe('retry');
    expect(await new RedditPixel().load({ ...CONFIG, enabled: false }, loadCtx())).toBe('blocked');
    expect(await new RedditPixel().load({ ...CONFIG, pixel_id: 'a b' }, loadCtx())).toBe('blocked');
    expect((window as any).rdt).toBeUndefined();
  });

  test("another install (its rdt, its pixel.js, its snippet or Shopify's pixel): companion, nothing loads", async () => {
    (window as any).rdt = () => {};
    expect(await new RedditPixel().load(CONFIG, loadCtx())).toBe('companion');
    reset();
    const script = document.createElement('script');
    script.src = REDDIT_PIXEL_SCRIPT;
    document.head.appendChild(script);
    expect(redditPixelOnPage(PIXEL)).toBe(true);
    reset();
    const inline = document.createElement('script');
    inline.type = 'text/plain'; // jsdom would run it; the detector reads the text either way
    inline.text = "!function(w,d){}(window,document);// https://www.redditstatic.com/ads/pixel.js\nrdt('init','t2_x');";
    document.head.appendChild(inline);
    expect(redditPixelOnPage(PIXEL)).toBe(true);
    reset();
    expect(redditPixelOnPage(PIXEL, [{ configuration: { pixelId: PIXEL } }])).toBe(true);
  });
});

describe('Reddit Pixel: sending', () => {
  let pixel: RedditPixel;
  beforeEach(async () => {
    reset();
    document.head.appendChild(document.createElement('script'));
    pixel = new RedditPixel();
    await pixel.load(CONFIG, loadCtx());
    pixelJsLoads();
  });
  afterEach(reset);
  const sent = () => calls().slice(2);

  test('a purchase: the SDK event id as conversionId, the server value and currency, the item count', async () => {
    const ok = await pixel.track(CONFIG, { name: 'purchase', eventId: 'evt-1', properties: { value: 63.32, currency: 'EUR', order_id: 'Ord-77',
      items: [{ id: 'a', quantity: 2 }, { id: 'b' }] } }, trackCtx);
    expect(ok).toBe(true);
    expect(sent()).toEqual([['track', 'Purchase', { conversionId: 'evt-1', value: 63.32, currency: 'EUR', itemCount: 3 }]]);
  });

  test('a custom event carries customEventName; no value unless ingest allows one', async () => {
    await pixel.track(CONFIG, { name: 'demo', eventId: 'evt-2', properties: { value: 5 } }, trackCtx);
    expect(sent()).toEqual([['track', 'Custom', { conversionId: 'evt-2', customEventName: 'Demo Booked' }]]);
  });

  test('not sent: an unmapped event, no event id, a $0 purchase, a page view the pixel already counted', async () => {
    expect(await pixel.track(CONFIG, { name: 'other', eventId: 'e', properties: {} }, trackCtx)).toBe(false);
    expect(await pixel.track(CONFIG, { name: 'signup', properties: {} }, trackCtx)).toBe(false);
    expect(await pixel.track(CONFIG, { name: 'purchase', eventId: 'e', properties: { value: 0 } }, trackCtx)).toBe(false);
    expect(await pixel.track(CONFIG, { name: 'pageview', eventId: 'e', properties: {} }, trackCtx)).toBe(false);
    expect(sent()).toEqual([]);
  });

  test("page_visit 'rule': the page view goes out with the shared id", async () => {
    await pixel.track({ ...CONFIG, page_visit: 'rule' }, { name: 'pageview', eventId: 'evt-pv', properties: {} }, trackCtx);
    expect(sent()).toEqual([['track', 'PageVisit', { conversionId: 'evt-pv' }]]);
  });

  test('a call the Container did not make (a site tag reusing our stub): the Container stands down', async () => {
    (window as any).rdt('init', 't2_someone_else');
    expect(await pixel.track(CONFIG, { name: 'signup', eventId: 'evt-3', properties: {} }, trackCtx)).toBe(false);
    expect(pixel.isCompanion()).toBe(true);
    expect(calls().filter((call) => call[0] === 'track' && call[1] === 'SignUp')).toEqual([]);
  });

  test("Reddit's own code replacing window.rdt is adopted; anything else stops the Container", async () => {
    const queue: unknown[][] = [];
    const replacement: any = (...args: unknown[]) => { queue.push(args); };
    replacement.sendEvent = () => {};
    (window as any).rdt = replacement;
    expect(await pixel.track(CONFIG, { name: 'signup', eventId: 'evt-4', properties: {} }, trackCtx)).toBe(true);
    expect(queue).toEqual([['track', 'SignUp', { conversionId: 'evt-4' }]]);
    (window as any).rdt = () => {};
    expect(await pixel.track(CONFIG, { name: 'signup', eventId: 'evt-5', properties: {} }, trackCtx)).toBe(false);
    expect(pixel.isCompanion()).toBe(true);
  });

  test('parameters: a value with a currency the server rejects sends nothing; without a value the currency is not read', () => {
    expect(redditTrackParameters({ value: 5, currency: 'euro' }, { purchase: false, sendValue: true, conversionId: 'e' })).toBeNull();
    expect(redditTrackParameters({ currency: 'euro' }, { purchase: false, sendValue: false, conversionId: 'e' })).toEqual({ conversionId: 'e' });
  });
});
