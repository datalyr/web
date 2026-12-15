#!/usr/bin/env node
'use strict';
/**
 * Release checks used by .github/workflows/publish.yml. Each command prints
 * why it refuses and exits 1; on success it exits 0.
 *
 *   node scripts/release-check.js version <expected>
 *       <expected> must be plain x.y.z (no pre-release) and equal package.json "version".
 *   node scripts/release-check.js changelog <version> [notes-out-file]
 *       CHANGELOG.md must have a non-empty "## <version>" section; the
 *       section body is written to notes-out-file for the GitHub release.
 *   node scripts/release-check.js ci <sha> < runs.json
 *       runs.json is the GitHub API answer for the CI workflow's runs. The
 *       newest run on exactly <sha> must have completed with success.
 */
const fs = require('fs');
const path = require('path');

// Plain x.y.z only: pre-releases are refused.
const VERSION_RE = /^\d+\.\d+\.\d+$/;

function checkVersion(expected, pkgVersion) {
  if (!VERSION_RE.test(expected || '')) return `"${expected}" is not a plain version like 1.2.3 (pre-releases are refused)`;
  if (expected !== pkgVersion) return `package.json says ${pkgVersion}, but ${expected} was requested`;
  return null;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Body of the "## <version>" section (heading may carry text after a space), or null. */
function changelogSection(text, version) {
  const lines = String(text).split(/\r?\n/);
  const heading = new RegExp(`^## ${escapeRe(version)}(?:\\s|$)`);
  const start = lines.findIndex((l) => heading.test(l));
  if (start === -1) return null;
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end === -1) end = lines.length;
  return lines.slice(start + 1, end).join('\n').trim();
}

/** null when the newest CI run on `sha` completed with success, else the reason. */
function ciVerdict(answer, sha) {
  const runs = Array.isArray(answer) ? answer : (answer && answer.workflow_runs) || [];
  const mine = runs.filter((r) => r && r.head_sha === sha);
  if (mine.length === 0) return `no CI run found for commit ${sha}`;
  mine.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const latest = mine[0];
  if (latest.status !== 'completed') return `the newest CI run on ${sha} is still ${latest.status}`;
  if (latest.conclusion !== 'success') return `the newest CI run on ${sha} concluded ${latest.conclusion}`;
  return null;
}

function main(argv) {
  const [cmd, arg, out] = argv;
  const root = path.join(__dirname, '..');
  let reason;
  if (cmd === 'version') {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    reason = checkVersion(arg, pkg.version);
  } else if (cmd === 'changelog') {
    const body = changelogSection(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), arg || '');
    if (body === null) reason = `CHANGELOG.md has no "## ${arg}" section`;
    else if (body === '') reason = `the "## ${arg}" section in CHANGELOG.md is empty`;
    else if (out) fs.writeFileSync(out, body + '\n');
  } else if (cmd === 'ci') {
    if (!/^[0-9a-f]{40}$/.test(arg || '')) reason = `"${arg}" is not a full commit sha`;
    else reason = ciVerdict(JSON.parse(fs.readFileSync(0, 'utf8')), arg);
  } else {
    reason = 'usage: release-check.js version|changelog|ci <arg>';
  }
  if (reason) {
    console.error(`Refusing to release: ${reason}`);
    return 1;
  }
  console.log(`ok: ${cmd} ${arg}`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { checkVersion, changelogSection, ciVerdict };
