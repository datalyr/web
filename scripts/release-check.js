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
 *   node scripts/release-check.js npm <version> < versions.json
 *       versions.json is the answer of "npm view <name> versions --json". <version>
 *       must be higher than every plain version in it.
 *   node scripts/release-check.js ci <sha> < runs.json
 *       runs.json is the GitHub API answer for the CI workflow's runs. The
 *       newest run on exactly <sha> must have completed with success.
 *   node scripts/release-check.js environment <name> < environment.json
 *       environment.json is the GitHub API answer for the environment the publish job
 *       runs in. It must have required reviewers and a limit on branches. (GitHub creates
 *       a missing environment by itself, with neither.)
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

/** Below 0 when a < b, for plain x.y.z versions. */
function compareVersions(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/** null when `version` is higher than everything published, else the reason. */
function npmVerdict(answer, version) {
  const all = typeof answer === 'string' ? [answer] : answer; // one version: a plain string
  if (!Array.isArray(all) || all.length === 0) return 'npm did not answer with a list of versions';
  if (!VERSION_RE.test(version || '')) return `"${version}" is not a plain version like 1.2.3`;
  if (all.includes(version)) return `${version} is already on npm`;
  const highest = all.filter((v) => VERSION_RE.test(v)).sort(compareVersions).pop();
  if (highest && compareVersions(version, highest) < 0) return `${version} is lower than ${highest}, which is on npm`;
  return null;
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

/** null when a publish needs an approval and a protected branch, else the reason. */
function environmentVerdict(answer, name) {
  const setUp = 'see "Setup" in RELEASING.md';
  if (!answer || answer.name !== name) return `the environment "${name}" does not exist; ${setUp}`;
  const approval = (answer.protection_rules || []).find((r) => r && r.type === 'required_reviewers');
  if (!approval || !(approval.reviewers || []).length) return `the environment "${name}" has no required reviewers; ${setUp}`;
  // "Protected branches only" accepts every branch while no branch has a classic protection rule.
  if (!(answer.deployment_branch_policy || {}).custom_branch_policies) return `the environment "${name}" is not limited to chosen branches; ${setUp}`;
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
  } else if (cmd === 'npm') {
    reason = npmVerdict(JSON.parse(fs.readFileSync(0, 'utf8')), arg);
  } else if (cmd === 'ci') {
    if (!/^[0-9a-f]{40}$/.test(arg || '')) reason = `"${arg}" is not a full commit sha`;
    else reason = ciVerdict(JSON.parse(fs.readFileSync(0, 'utf8')), arg);
  } else if (cmd === 'environment') {
    reason = environmentVerdict(JSON.parse(fs.readFileSync(0, 'utf8')), arg);
  } else {
    reason = 'usage: release-check.js version|changelog|npm|ci|environment <arg>';
  }
  if (reason) {
    console.error(`Refusing to release: ${reason}`);
    return 1;
  }
  console.log(`ok: ${cmd} ${arg}`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { checkVersion, changelogSection, npmVerdict, ciVerdict, environmentVerdict };
