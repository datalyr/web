#!/usr/bin/env node
/**
 * Build-time bundle guard.
 *
 * The script served to websites is this package's dist plus the script-tag bootstrap
 * that starts `data-workspace-id` installs. A bundle without the bootstrap, or built
 * from old source, would silently stop tracking on every site that loads it.
 *
 * This script fails hard (exit 1) unless every target bundle contains BOTH:
 *   1. the `data-workspace-id` script-tag bootstrap, AND
 *   2. a current feature literal (`checkoutChampDomains`) — proves the bundle is built
 *      from current source, not a stale concatenation,
 * and unless the bundle's `sdk_version` matches package.json "version".
 *
 * Session replay (1.8.0): no bundle checked here may contain rrweb (the recorder is
 * the separate dl.replay.<v>.js, loaded on demand), and with --dist the freshly built
 * dist/datalyr.min.js + dist/datalyr.replay.min.js are checked too, with the replay
 * bundle's size reported.
 *
 * Usage:
 *   node scripts/check-bundle.js --dist     (this package's dist/ after `npm run build`)
 *   node scripts/check-bundle.js <file ...> (finished scripts, bootstrap included)
 */

const fs = require('fs');
const path = require('path');

const pkg = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')
);
const expectedVersion = pkg.version;

// Markers every healthy bundle must contain.
const REQUIRED_MARKERS = [
  'data-workspace-id',    // the script-tag bootstrap
  'checkoutChampDomains', // a current feature literal — proves it's built from current src
  'buy.stripe.com',       // Stripe Payment Link auto-decoration (1.7.4+)
  'dl_kprofile_id',       // Klaviyo deterministic profile binding (1.7.8+)
  'dl_ksource',           // additive Klaviyo source authority (1.7.10+)
  'dl_kmessage_id'        // additive Klaviyo message join (1.7.10+)
];

// rrweb fingerprints: rrweb's own serialized attribute names and its public API names.
// None of them may appear in dl.js; the replay bundle must contain them.
const RRWEB_MARKERS = ['rr_dataURL', 'rr_mediaState', 'takeFullSnapshot', 'addCustomEvent'];
// Heat mode (1.9.0): its snapshot serializer (rrweb-snapshot) and click capture must also
// stay out of dl.js; the replay bundle must carry them.
const HEAT_MARKERS = ['mode=heat', 'y_pct_max'];
// Destination pixels (AppLovin, X, ...): their code lives in dl.pixels.<v>.js, injected
// only for workspaces that configure one; none of it may be in dl.js.
const PIXELS_MARKERS = ['loader.iife.js', 's.axon.ai', 'static.ads-twitter.com', 'snap.licdn.com', 'sc-static.net', 'pixels_version', 's.pinimg.com', 'bat.bing.com'];
// measured 1.9.10 (AppLovin only): ~4 KB gz; 1.11.0 with Snap + Pinterest: 8299 B gz,
// and Reddit + Microsoft still to add (~1 KB gz each). The module loads only on
// sites with a destination pixel configured, never with the core bundle.
const MAX_PIXELS_GZIP_BYTES = 12 * 1024;
// Every page of every site loads this file. 1.12.0: ~60 KB gz.
const MAX_CORE_GZIP_BYTES = 64 * 1024;
const MAX_REPLAY_GZIP_BYTES = 40 * 1024; // measured 1.8.0: ~28 KB gz; 1.9.0 (+ rrweb-snapshot for heat mode): ~37 KB gz; 1.9.1 (privacy scrub): ~38.3 KB gz; 1.9.2 (click fidelity): ~39.3 KB gz

const args = process.argv.slice(2);
const distMode = args.includes('--dist');
const targets = args.filter(a => a !== '--dist');
const distDir = path.resolve(__dirname, '..', 'dist');
const files = distMode
  ? [path.join(distDir, 'datalyr.min.js'), ...targets]
  : targets;
if (files.length === 0) {
  console.error('Usage: node scripts/check-bundle.js --dist | <file ...>');
  process.exit(1);
}
// dist/datalyr.min.js is the raw rollup output: the script-tag bootstrap is only
// added when the served script is built, so it is not required there.
const bootstrapOptional = new Set(distMode ? [path.join(distDir, 'datalyr.min.js')] : []);

let failures = 0;

for (const file of files) {
  if (!fs.existsSync(file)) {
    console.error(`✗ ${file} — NOT FOUND`);
    failures++;
    continue;
  }

  const content = fs.readFileSync(file, 'utf8');
  const problems = [];

  for (const marker of REQUIRED_MARKERS) {
    if (marker === 'data-workspace-id' && bootstrapOptional.has(file)) continue;
    if (!content.includes(marker)) {
      problems.push(`missing required marker "${marker}"`);
    }
  }

  // sdk_version must match package.json (handles `sdk_version: "x"` and minified
  // `sdk_version:"x"`).
  const versionMatch = content.match(/sdk_version\s*[:=]\s*["']([^"']+)["']/);
  if (!versionMatch) {
    problems.push('no sdk_version literal found');
  } else if (versionMatch[1] !== expectedVersion) {
    problems.push(`sdk_version "${versionMatch[1]}" !== package.json "${expectedVersion}"`);
  }

  const rrweb = RRWEB_MARKERS.concat(HEAT_MARKERS).filter(m => content.includes(m));
  if (rrweb.length > 0) {
    problems.push(`contains rrweb code (${rrweb.join(', ')}) — the recorder must stay in dl.replay.<v>.js`);
  }

  const pixelCode = PIXELS_MARKERS.filter(m => content.includes(m));
  if (pixelCode.length > 0) {
    problems.push(`contains destination pixel code (${pixelCode.join(', ')}) — it must stay in dl.pixels.<v>.js`);
  }

  if (problems.length > 0) {
    console.error(`✗ ${path.basename(file)} — ${problems.join('; ')}`);
    failures++;
  } else {
    console.log(`✓ ${path.basename(file)} — ${bootstrapOptional.has(file) ? 'markers present' : 'bootstrap present'}, sdk_version ${expectedVersion}, no rrweb, no destination pixels`);
  }
}

if (distMode) {
  const replayFile = path.join(distDir, 'datalyr.replay.min.js');
  if (!fs.existsSync(replayFile)) {
    console.error(`✗ ${replayFile} — NOT FOUND`);
    failures++;
  } else {
    const content = fs.readFileSync(replayFile, 'utf8');
    const problems = [];
    const versionMatch = content.match(/replay_version\s*[:=]\s*["']([^"']+)["']/);
    if (!versionMatch) problems.push('no replay_version literal found');
    else if (versionMatch[1] !== expectedVersion) problems.push(`replay_version "${versionMatch[1]}" !== package.json "${expectedVersion}"`);
    const missing = RRWEB_MARKERS.concat(HEAT_MARKERS).filter(m => !content.includes(m));
    if (missing.length > 0) problems.push(`rrweb markers missing (${missing.join(', ')})`);
    if (!content.startsWith('/*!') || !content.slice(0, 300).includes('THIRD-PARTY-NOTICES.md')) problems.push('the comment that names the licenses of the bundled code is missing');
    const raw = Buffer.byteLength(content);
    const gz = require('zlib').gzipSync(content, { level: 9 }).length;
    if (gz > MAX_REPLAY_GZIP_BYTES) problems.push(`gzip ${gz} B > ${MAX_REPLAY_GZIP_BYTES} B budget`);
    if (problems.length > 0) {
      console.error(`✗ ${path.basename(replayFile)} — ${problems.join('; ')}`);
      failures++;
    } else {
      console.log(`✓ ${path.basename(replayFile)} — replay_version ${expectedVersion}, ${raw} B min / ${gz} B gzip`);
    }
    const pixelsFile = path.join(distDir, 'datalyr.pixels.min.js');
    if (!fs.existsSync(pixelsFile)) {
      console.error(`✗ ${pixelsFile} — NOT FOUND`);
      failures++;
    } else {
      const pixels = fs.readFileSync(pixelsFile, 'utf8');
      const pixelProblems = [];
      const pv = pixels.match(/pixels_version\s*[:=]\s*["']([^"']+)["']/);
      if (!pv) pixelProblems.push('no pixels_version literal found');
      else if (pv[1] !== expectedVersion) pixelProblems.push(`pixels_version "${pv[1]}" !== package.json "${expectedVersion}"`);
      const missingPixels = PIXELS_MARKERS.filter(m => !pixels.includes(m));
      if (missingPixels.length > 0) pixelProblems.push(`markers missing (${missingPixels.join(', ')})`);
      const pgz = require('zlib').gzipSync(pixels, { level: 9 }).length;
      if (pgz > MAX_PIXELS_GZIP_BYTES) pixelProblems.push(`gzip ${pgz} B > ${MAX_PIXELS_GZIP_BYTES} B budget`);
      if (pixelProblems.length > 0) {
        console.error(`✗ ${path.basename(pixelsFile)} — ${pixelProblems.join('; ')}`);
        failures++;
      } else {
        console.log(`✓ ${path.basename(pixelsFile)} — pixels_version ${expectedVersion}, ${Buffer.byteLength(pixels)} B min / ${pgz} B gzip`);
      }
    }
    const dl = path.join(distDir, 'datalyr.min.js');
    if (fs.existsSync(dl)) {
      const dlContent = fs.readFileSync(dl);
      const size = require('zlib').gzipSync(dlContent, { level: 9 }).length;
      console.log(`  datalyr.min.js — ${dlContent.length} B min / ${size} B gzip`);
      if (size > MAX_CORE_GZIP_BYTES) {
        console.error(`✗ datalyr.min.js — gzip ${size} B > ${MAX_CORE_GZIP_BYTES} B budget`);
        failures++;
      }
    }
  }
}

if (failures > 0) {
  console.error(`\nBundle guard FAILED for ${failures} file(s). Do NOT deploy.`);
  console.error('If dl.dev.js lost the bootstrap, restore it (do NOT cp dist over dl.dev.js).');
  process.exit(1);
}

console.log(`\nBundle guard passed for ${files.length + (distMode ? 2 : 0)} file(s).`);
