/**
 * The built script in a real browser, against a pretend server on this machine.
 *
 *   npm run build
 *   npm install --no-save playwright && npx playwright install webkit
 *   node scripts/check-browser.mjs webkit       (or chromium, firefox)
 *
 * One visit, as on a customer's site: load, first page view, events, the next page, an
 * event sent while leaving, a visitor who refuses, blocked storage, and the version of an
 * A/B test with the summary of how the page did.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import * as playwright from 'playwright';

const name = process.argv[2] ?? 'chromium';
const bundle = readFileSync('dist/datalyr.min.js', 'utf8');
const received = [];
const signals = [];
const preflights = [];

const site = createServer((req, res) => {
  if (req.url === '/sdk.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(bundle);
  res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>shop</title><h1>Shop</h1><script src="/sdk.js"></script>');
});
const ingest = createServer((req, res) => {
  const cors = {
    'access-control-allow-origin': req.headers.origin ?? '*',
    'access-control-allow-credentials': 'true',
    'access-control-allow-headers': req.headers['access-control-request-headers'] ?? 'content-type',
  };
  if (req.method === 'OPTIONS') preflights.push(req.url);
  if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
  let body = '';
  req.on('data', (part) => { body += part; });
  req.on('end', () => {
    if (req.url.startsWith('/replay')) {
      signals.push({ url: req.url, type: req.headers['content-type'], ...JSON.parse(body) });
      return res.writeHead(204, cors).end();
    }
    if (req.url.includes('container-scripts')) {
      res.writeHead(200, { ...cors, 'content-type': 'application/json' });
      return res.end('{"scripts":[],"config":{"experiment_tracking":true,"page_signals":true}}');
    }
    received.push(...(JSON.parse(body).events ?? []));
    res.writeHead(200, { ...cors, 'content-type': 'application/json' }).end('{"success":true}');
  });
});
for (const server of [site, ingest]) await new Promise((r) => server.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${site.address().port}`;
const config = { workspaceId: 'example', endpoint: `http://127.0.0.1:${ingest.address().port}/`, enableContainer: false };

const browser = await playwright[name].launch();
const errors = [];
let failed = 0;

async function open(context, path, options) {
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(String(error)));
  await go(page, path, options);
  return page;
}
async function go(page, path, options = {}) {
  await page.goto(SITE + path);
  await page.evaluate(async (all) => { window.datalyr.init(all); await window.datalyr.ready(); }, { ...config, ...options });
}
const names = () => received.map((event) => event.event_name);
/** Waits until an event with this name arrived. */
async function arrives(wanted, seconds = 10) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
    const event = received.find((e) => e.event_name === wanted);
    if (event) return event;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`"${wanted}" did not arrive. Arrived: ${names().join(', ') || 'nothing'}`);
}
async function check(what, steps) {
  received.length = 0;
  errors.length = 0;
  const context = await browser.newContext();
  try {
    await steps(context);
    assert.deepEqual(errors, [], 'errors on the page');
    console.log(`ok   ${name}: ${what}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}: ${what}\n${error.stack}`);
  } finally {
    await context.close();
  }
}

await check('a visit over two pages is one visitor, with its source', async (context) => {
  const page = await open(context, '/?utm_source=newsletter&utm_campaign=spring');
  await page.evaluate(() => { window.datalyr.track('looked', { price: 5 }); return window.datalyr.flush(); });
  const looked = await arrives('looked');
  assert.equal(looked.event_data.price, 5);
  assert.match(JSON.stringify(looked), /newsletter/);
  await arrives('pageview');
  await go(page, '/next');
  await page.evaluate(() => { window.datalyr.track('again'); return window.datalyr.flush(); });
  const again = await arrives('again');
  assert.ok(again.anonymous_id);
  assert.equal(again.anonymous_id, looked.anonymous_id);
  assert.match(JSON.stringify(again), /newsletter/);
});

await check('an event just before leaving arrives', async (context) => {
  const page = await open(context, '/');
  await page.evaluate(() => { window.datalyr.track('leaving'); });
  await page.goto(`${SITE}/elsewhere`);
  await arrives('leaving');
});

await check('nothing is sent after opting out', async (context) => {
  const page = await open(context, '/');
  await arrives('pageview');
  await page.evaluate(() => { window.datalyr.optOut(); });
  received.length = 0;
  await page.evaluate(() => { window.datalyr.track('refused'); return window.datalyr.flush(); });
  await go(page, '/next');
  await page.evaluate(() => { window.datalyr.track('refused'); });
  await new Promise((r) => setTimeout(r, 7000)); // longer than the timer that sends what waits
  assert.deepEqual(names(), [], 'events were sent');
});

await check('works where storage is blocked', async (context) => {
  await context.addInitScript(() => {
    const blocked = { configurable: true, get() { throw new DOMException('blocked', 'SecurityError'); } };
    Object.defineProperty(window, 'localStorage', blocked);
    Object.defineProperty(window, 'sessionStorage', blocked);
    Object.defineProperty(Document.prototype, 'cookie', { ...blocked, set() { throw new DOMException('blocked', 'SecurityError'); } });
  });
  const page = await open(context, '/');
  assert.deepEqual(await page.evaluate(() => [() => localStorage, () => sessionStorage, () => document.cookie]
    .map((read) => { try { read(); return 'open'; } catch { return 'blocked'; } })), ['blocked', 'blocked', 'blocked']);
  await page.evaluate(() => { window.datalyr.track('blocked'); return window.datalyr.flush(); });
  await arrives('blocked');
});

await check('the first version of a test, and one summary when the page is left', async (context) => {
  await context.addInitScript((local) => {
    // Summaries leave out automated browsers, and go to this machine here.
    Object.defineProperty(Navigator.prototype, 'webdriver', { configurable: true, get: () => false });
    const agent = navigator.userAgent.replace('HeadlessChrome', 'Chrome');
    Object.defineProperty(Navigator.prototype, 'userAgent', { configurable: true, get: () => agent });
    const beacon = Navigator.prototype.sendBeacon;
    Navigator.prototype.sendBeacon = function (url, body) { return beacon.call(this, String(url).replace('https://replay.datalyr.com/', local), body); };
  }, config.endpoint);
  const container = { enableContainer: true };
  const page = await open(context, '/?dl_exp=hero.b', container);
  await page.evaluate(() => window.datalyr.flush());
  const seen = await arrives('$experiment_viewed');
  assert.deepEqual([seen.event_data.experiment, seen.event_data.variant, seen.event_data.experiment_source], ['hero', 'b', 'link']);
  await page.evaluate(() => { document.body.style.height = '4000px'; });
  await page.click('h1'); // answers nothing
  await page.waitForTimeout(3000);
  await page.evaluate(() => { window.scrollTo(0, 1500); window.dispatchEvent(new ErrorEvent('error', { message: 'x' })); });
  await page.waitForTimeout(500);
  await go(page, '/next?dl_exp=hero.a', container);
  for (let i = 0; i < 100 && signals.length === 0; i++) await page.waitForTimeout(50);
  assert.equal(signals.length, 1);
  const [summary] = signals;
  console.log(`     ${JSON.stringify(summary)}`);
  assert.equal(summary.url, '/replay?mode=signals');
  assert.match(summary.type, /^text\/plain/);
  assert.deepEqual(preflights.filter((url) => url.startsWith('/replay')), []);
  assert.equal(summary.v, seen.visitor_id);
  assert.deepEqual([summary.path, summary.nav, summary.n, summary.dead, summary.rage, summary.err], ['/', 'load', 1, 1, 0, 1]);
  assert.ok(summary.vis >= 3000 && summary.vis < 60000);
  assert.ok(summary.depth > 0.3 && summary.depth < 0.9);
  const can = await page.evaluate(() => PerformanceObserver.supportedEntryTypes);
  for (const [figure, type] of [['lcp', 'largest-contentful-paint'], ['cls', 'layout-shift'], ['inp', 'event']]) {
    assert.equal(summary[figure] !== null, can.includes(type), `${figure}: measured only where the browser can`);
  }
  await page.evaluate(() => window.datalyr.flush());
  assert.equal(names().filter((n) => n === '$experiment_viewed').length, 1, 'only the first version');
});

await browser.close();
site.close();
ingest.close();
if (failed > 0) process.exit(1);
