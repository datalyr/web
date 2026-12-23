/**
 * Stress test in a real Chrome against a pretend server on this machine. Nothing leaves it.
 *
 *   npm run build
 *   node stress/run.mjs dist/datalyr.min.js             all scenarios, one after another
 *   node stress/run.mjs dist/datalyr.min.js burst tabs  only these
 *
 * Prints one table. For every scenario: events that arrived, that still wait in the
 * browser when the test stops, and that are gone (dropped at a limit, or lost); also
 * requests, memory, queue sizes and script time. Default settings, unless it says so.
 * Needs Node 22 and Chrome (CHROME=/path/to/chrome if it is not found). No packages.
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const bundle = readFileSync(process.argv[2] ?? 'dist/datalyr.min.js', 'utf8');
const only = process.argv.slice(3); // scenarios by name; none = all
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_BODY = 1_048_576;

// ---- the pretend server -------------------------------------------------------------
let mode = 'ok';
let received; // event_id -> { n, times }
let requests, largest, refusedLarge;
const resetServer = () => { mode = 'ok'; received = new Map(); requests = 0; largest = 0; refusedLarge = 0; };
resetServer();

const site = createServer((req, res) => {
  if (req.url.startsWith('/sdk.js')) return res.writeHead(200, { 'content-type': 'text/javascript' }).end(bundle);
  res.writeHead(200, { 'content-type': 'text/html' }).end(
    '<!doctype html><title>shop</title><body><h1>Shop</h1><script src="/sdk.js"></script></body>');
});

const ingest = createServer((req, res) => {
  const cors = { 'access-control-allow-origin': req.headers.origin ?? '*', 'access-control-allow-credentials': 'true', 'access-control-allow-headers': '*, content-type, x-batch-size, x-sdk-version', 'access-control-expose-headers': 'retry-after', 'access-control-max-age': '600' };
  if (req.headers['access-control-request-headers']) cors['access-control-allow-headers'] = req.headers['access-control-request-headers'];
  if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
  const parts = [];
  let size = 0;
  req.on('data', (part) => { size += part.length; if (size <= MAX_BODY) parts.push(part); });
  req.on('end', async () => {
    requests += 1;
    largest = Math.max(largest, size);
    if (size > MAX_BODY) { refusedLarge += 1; return res.writeHead(413).end(); } // as a real server may: no CORS headers
    const answering = mode;
    if (answering === 'limited') return res.writeHead(429, { ...cors, 'retry-after': '2' }).end('{}');
    if (answering === 'broken') return res.writeHead(500, cors).end('{}');
    if (answering === 'slow') await sleep(1000);
    let body = {};
    try { body = JSON.parse(Buffer.concat(parts).toString()); } catch { /* not ours */ }
    for (const event of body.events ?? []) {
      const seen = received.get(event.event_id) ?? { n: event.event_data?.n, name: event.event_name, session: event.session_id ?? event.event_data?.session_id, times: 0 };
      seen.times += 1;
      received.set(event.event_id, seen);
    }
    res.writeHead(200, { ...cors, 'content-type': 'application/json' }).end('{"success":true}');
  });
  req.on('error', () => undefined);
});
await new Promise((r) => site.listen(0, '127.0.0.1', r));
await new Promise((r) => ingest.listen(0, '127.0.0.1', r));
const SITE = `http://127.0.0.1:${site.address().port}`;
const INGEST = `http://127.0.0.1:${ingest.address().port}/`;

// ---- Chrome over its debugging protocol ---------------------------------------------
const chrome = [process.env.CHROME, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  .find((path) => path && existsSync(path));
if (!chrome) throw new Error('Chrome not found: set CHROME');
const profile = mkdtempSync(join(tmpdir(), 'stress-'));
const browser = spawn(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0',
  '--enable-precise-memory-info', '--js-flags=--expose-gc', `--user-data-dir=${profile}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((resolve, reject) => {
  let text = '';
  browser.stderr.on('data', (d) => { text += d; const m = /ws:\/\/\S+/.exec(text); if (m) resolve(m[0]); });
  browser.on('exit', () => reject(new Error(`Chrome ended: ${text.slice(-500)}`)));
});
const ws = new WebSocket(wsUrl);
await new Promise((r) => { ws.onopen = r; });
let nextId = 0;
const waiting = new Map();
ws.onmessage = ({ data }) => {
  const m = JSON.parse(data);
  if (!m.id) return;
  const w = waiting.get(m.id);
  waiting.delete(m.id);
  if (m.error) w?.reject(new Error(m.error.message)); else w?.resolve(m.result);
};
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++nextId;
  waiting.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});

/** One visitor's browser: its own storage and cookies. */
async function visitor() {
  const { browserContextId } = await send('Target.createBrowserContext');
  return {
    async tab({ init = {}, path = '/', before = '' } = {}) {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank', browserContextId });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      const tab = {
        async run(source) {
          const r = await send('Runtime.evaluate', { expression: `(async()=>{${source}})()`, awaitPromise: true, returnByValue: true }, sessionId);
          if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
          return r.result.value;
        },
        async open(to = path) {
          await send('Page.navigate', { url: SITE + to }, sessionId);
          for (let i = 0; i < 100; i++) {
            await sleep(50);
            if (await tab.run('return document.readyState === "complete" && location.origin !== "null" && !!window.datalyr').catch(() => false)) break;
          }
          return tab.run(`${before};
            const start = performance.now();
            datalyr.init(${JSON.stringify({ workspaceId: 'stress', endpoint: INGEST, enableContainer: false, trackPageViews: false, inAppHandoff: false, ...init })});
            const took = performance.now() - start;
            await datalyr.ready();
            window.sent = 0;
            window.burst = (count, data) => { const t = performance.now(); for (let i = 0; i < count; i++) datalyr.track('step', { n: window.tag + ':' + window.sent++, ...data }); return performance.now() - t; };
            window.tag = Math.random().toString(36).slice(2);
            return took;`);
        },
        offline: (offline) => send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, sessionId),
        heap: () => tab.run('gc(); await new Promise(r => setTimeout(r, 50)); gc(); return performance.memory.usedJSHeapSize / 1e6'),
        stats: () => tab.run('return datalyr.getQueueStats()'),
        stored: () => tab.run('return (localStorage.getItem("dl_dl_offline_queue") || "").length'),
        /** Until nothing waits any more, or the time is up. */
        async drained(seconds) {
          const end = Date.now() + seconds * 1000;
          while (Date.now() < end) {
            const s = await tab.stats();
            if (s.queued === 0 && s.offline === 0) break;
            await sleep(100);
          }
          await sleep(300);
          return tab.stats();
        },
        close: () => send('Target.closeTarget', { targetId }),
      };
      await send('Page.enable', {}, sessionId);
      await send('Network.enable', {}, sessionId);
      return tab;
    },
    close: () => send('Target.disposeBrowserContext', { browserContextId }),
  };
}

// A wrong set-up must not look like a result.
{
  const who = await visitor();
  const tab = await who.tab();
  await tab.open();
  await tab.run('burst(1); await datalyr.flush()');
  for (let i = 0; i < 50 && received.size === 0; i++) await sleep(100);
  if (received.size === 0) { console.error('No event reached the pretend server.'); browser.kill(); process.exit(1); }
  await who.close();
}

const rows = [];
function count(tracked, stats = {}) {
  const steps = [...received.values()].filter((e) => typeof e.n === 'string');
  const arrived = new Set(steps.map((e) => e.n)).size;
  const waiting = Math.min((stats.queued ?? 0) + (stats.offline ?? 0), tracked - arrived);
  return { tracked, arrived, waiting, gone: tracked - arrived - waiting,
    repeats: steps.filter((e) => e.times > 1).length, // same event id: the server counts it once
    secondId: steps.length - arrived }; // two ids for one event: would be counted twice
}
async function scenario(name, about, body) {
  if (only.length && !only.includes(name)) return;
  resetServer();
  const who = await visitor();
  const started = Date.now();
  let result;
  try {
    result = await Promise.race([body(who), sleep(90_000).then(() => ({ error: 'no end after 90 s' }))]);
  } catch (error) {
    result = { error: String(error.message).slice(0, 200) };
  }
  mode = 'ok';
  await who.close().catch(() => undefined);
  rows.push({ name, about, ...result, requests, seconds: Math.round((Date.now() - started) / 100) / 10 });
  if (result.error) process.exitCode = 1;
  console.error(name, JSON.stringify(rows.at(-1)));
}
const ms = (n) => Math.round(n * 10) / 10;

// ---- the scenarios --------------------------------------------------------------------
await scenario('start', 'load and init(), median of 10 pages', async (who) => {
  const loads = [], inits = [];
  for (let i = 0; i < 10; i++) {
    const tab = await who.tab();
    inits.push(await tab.open());
    loads.push(await tab.run(`const s = document.createElement('script'); s.textContent = await (await fetch('/sdk.js')).text();
      delete window.datalyr; const t = performance.now(); document.head.append(s); return performance.now() - t;`));
    await tab.close();
  }
  const median = (a) => ms(a.sort((x, y) => x - y)[5]);
  return { evaluateMs: median(loads), initMs: median(inits) };
});

await scenario('burst', '20,000 events in one go, good connection', async (who) => {
  const tab = await who.tab();
  await tab.open();
  const before = await tab.heap();
  const loopMs = ms(await tab.run(`window.longest = 0; new PerformanceObserver(l => l.getEntries().forEach(e => { window.longest = Math.max(window.longest, e.duration); })).observe({ type: 'longtask', buffered: false }); return burst(20000)`));
  const peakQueue = (await tab.stats()).queued;
  const heapFullMB = ms(await tab.heap() - before);
  const s = await tab.drained(40);
  return { ...count(20000, s), loopMs, peakQueue, heapFullMB, heapEndMB: ms(await tab.heap() - before) };
});

await scenario('steady', '50 events every 20 ms for 30 s (75,000)', async (who) => {
  const tab = await who.tab();
  await tab.open();
  const before = await tab.heap();
  let peakQueue = 0;
  await tab.run('window.timer = setInterval(() => { if (window.sent < 75000) burst(50); }, 20)');
  for (let i = 0; i < 40; i++) { await sleep(1000); peakQueue = Math.max(peakQueue, (await tab.stats()).queued); if (await tab.run('return window.sent') >= 75000) break; }
  await tab.run('clearInterval(window.timer)');
  const tracked = await tab.run('return window.sent');
  const heapFullMB = ms(await tab.heap() - before);
  const s = await tab.drained(30);
  return { ...count(tracked, s), peakQueue, heapFullMB, heapEndMB: ms(await tab.heap() - before) };
});

await scenario('slow', '200 events, every answer takes 1 s', async (who) => {
  const tab = await who.tab();
  await tab.open();
  mode = 'slow';
  await tab.run('burst(200)');
  const s = await tab.drained(40);
  return count(200, s);
});

for (const [name, answer, about] of [['limited', 'limited', '429 for 20 s, one event every 5 ms'], ['broken', 'broken', '500 for 20 s, one event every 5 ms']]) {
  await scenario(name, about, async (who) => {
    const tab = await who.tab();
    await tab.open();
    const before = await tab.heap();
    mode = answer;
    await tab.run('window.timer = setInterval(() => burst(1), 5)');
    let peakQueue = 0;
    for (let i = 0; i < 20; i++) { await sleep(1000); const s = await tab.stats(); peakQueue = Math.max(peakQueue, s.queued + s.offline); }
    await tab.run('clearInterval(window.timer)');
    const tracked = await tab.run('return window.sent');
    const whileRefused = requests;
    const heapGrowthMB = ms(await tab.heap() - before);
    const storedKB = ms(await tab.stored() / 1000);
    mode = 'ok';
    const s = await tab.drained(45);
    return { ...count(tracked, s), requestsWhileRefused: whileRefused, peakQueue, storedKB, heapFullMB: heapGrowthMB };
  });
}

for (const limit of [100, 1000]) await scenario('offline', `300 events with no connection, then the page is opened again; at most ${limit} stored${limit === 100 ? ' (the default)' : ''}`, async (who) => {
  const tab = await who.tab({ init: { maxOfflineQueueSize: limit } });
  await tab.open();
  await tab.offline(true);
  await tab.run('burst(300)');
  await sleep(4000);
  await tab.offline(false);
  await tab.open();
  const s = await tab.drained(20);
  return count(300, s);
});

await scenario('leave', '20 times: 60 events, then straight to the next page', async (who) => {
  const tab = await who.tab();
  await tab.open();
  for (let i = 0; i < 20; i++) {
    await tab.run('burst(60)');
    await tab.open(`/?page=${i}`);
  }
  const s = await tab.drained(20);
  return count(1200, s);
});

await scenario('tabs', '25 tabs of one visitor, 40 events in each, the server answers 500 for the first 4 s', async (who) => {
  const tabs = [];
  for (let i = 0; i < 25; i++) { const tab = await who.tab(); await tab.open(); tabs.push(tab); }
  mode = 'broken';
  await Promise.all(tabs.map((tab) => tab.run('burst(40)')));
  await sleep(4000);
  mode = 'ok';
  await Promise.all(tabs.map((tab) => tab.run('burst(1); await datalyr.flush()')));
  const all = await Promise.all(tabs.map((tab) => tab.drained(45)));
  const s = { queued: all.reduce((n, t) => n + t.queued, 0), offline: all.reduce((n, t) => n + t.offline, 0) };
  const visitors = new Set(await Promise.all(tabs.map((tab) => tab.run('return datalyr.getAnonymousId()')))).size;
  const sessions = new Set(await Promise.all(tabs.map((tab) => tab.run('return datalyr.getSessionId()')))).size;
  return { ...count(25 * 41, s), visitors, sessions };
});

await scenario('full', 'browser storage full, 500 events, the server answers 500 for the first 4 s', async (who) => {
  const tab = await who.tab({ before: `let size = 1 << 20; while (size > 0) { try { localStorage.setItem('fill' + size + Math.random(), 'x'.repeat(size)); } catch { size >>= 1; } }` });
  const initMs = ms(await tab.open());
  mode = 'broken';
  await tab.run('burst(500)');
  await sleep(4000);
  mode = 'ok';
  const s = await tab.drained(45);
  return { ...count(500, s), initMs };
});

await scenario('odd', '19 huge or strange values and 50 ordinary events: none may stop the rest', async (who) => {
  const tab = await who.tab();
  await tab.open();
  const outcome = await tab.run(`
    const cart = { id: 1 }; cart.self = cart;
    const nodes = Array.from({ length: 7 }, (_, i) => ({ i })); nodes.forEach((a) => nodes.forEach((b, i) => { a['k' + i] = b; }));
    const values = {
      loop: cart, linked: nodes[0], date: new Date(), big: 10n, set: new Set([1, 2]), map: new Map([['a', 1]]), fn: () => 1,
      element: document.body, window: window, event: new MouseEvent('click'), nan: NaN, deep: (() => { let d = {}; for (let i = 0; i < 5000; i++) d = { d }; return d; })(),
      text900k: Array.from({ length: 1000 }, () => 'x'.repeat(900)), text3m: Array.from({ length: 4000 }, () => 'x'.repeat(900)),
      list100k: Array.from({ length: 100000 }, (_, i) => i), keys50k: Object.fromEntries(Array.from({ length: 50000 }, (_, i) => ['k' + i, i])),
      broken: '\\ud800', empty: '', proto: JSON.parse('{"__proto__":{"x":1}}'),
    };
    const out = {};
    for (const [name, value] of Object.entries(values)) {
      const t = performance.now(); let error = '';
      try { datalyr.track('step', { n: name, value }); } catch (e) { error = 'throws ' + e.name; }
      out[name] = [Math.round(performance.now() - t), error];
    }
    burst(50);
    return out;`);
  const s = await tab.drained(30);
  const arrived = new Set([...received.values()].map((e) => e.n));
  const missing = Object.keys(outcome).filter((name) => !arrived.has(name));
  const slowest = Object.entries(outcome).sort((a, b) => b[1][0] - a[1][0])[0];
  return { ...count(Object.keys(outcome).length + 50, s), missing: missing.join(' ') || 'none', threw: Object.entries(outcome).filter(([, v]) => v[1]).map(([k]) => k).join(' ') || 'none', slowestMs: `${slowest[1][0]} (${slowest[0]})`, largestRequestKB: Math.round(largest / 1000), refusedTooLarge: refusedLarge };
});

await scenario('blocked', 'storage and cookies blocked (sandboxed frame)', async (who) => {
  const tab = await who.tab();
  await tab.open();
  await tab.run(`const f = document.createElement('iframe'); f.sandbox = 'allow-scripts';
    f.srcdoc = '<script src="${SITE}/sdk.js"><\\/script><script>datalyr.init({workspaceId:"stress",endpoint:"${INGEST}",enableContainer:false,trackPageViews:false,inAppHandoff:false});for(let i=0;i<50;i++)datalyr.track("step",{n:"f"+i})<\\/script>';
    document.body.append(f)`);
  await sleep(8000);
  return count(50);
});

// ---- the result -----------------------------------------------------------------------
browser.kill();
site.close(); ingest.close(); ingest.closeAllConnections(); site.closeAllConnections();
await sleep(500);
rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
for (const { name, about, ...figures } of rows) console.log(`${name.padEnd(8)} ${about}\n         ${Object.entries(figures).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify(rows, null, 2));
process.exit(process.exitCode ?? 0);
