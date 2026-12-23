'use strict';
// Run with: node --test scripts/*.test.js
const test = require('node:test');
const assert = require('node:assert');
const { checkVersion, changelogSection, npmVerdict, ciVerdict, environmentVerdict } = require('./release-check.js');

test('version must be plain and equal package.json', () => {
  assert.strictEqual(checkVersion('1.11.0', '1.11.0'), null);
  assert.match(checkVersion('1.11.1', '1.11.0'), /package.json says 1.11.0/);
  assert.match(checkVersion('v1.11.0', '1.11.0'), /not a plain version/);
  assert.match(checkVersion('1.11.0; rm -rf /', '1.11.0'), /not a plain version/);
  assert.match(checkVersion(undefined, '1.11.0'), /not a plain version/);
  assert.match(checkVersion('1.11.0-beta.1', '1.11.0-beta.1'), /pre-releases are refused/);
});

const CHANGELOG = [
  '# Changelog',
  '',
  '## Unreleased',
  '',
  '- pending',
  '',
  '## 1.10.0',
  '',
  '- first',
  '- second',
  '',
  '## 1.9.15 (never published; ships in 1.10.0)',
  '',
  '- older',
  '',
  '## 1.9.1',
  '',
].join('\n');

test('changelog section is found by exact version', () => {
  assert.strictEqual(changelogSection(CHANGELOG, '1.10.0'), '- first\n- second');
  assert.strictEqual(changelogSection(CHANGELOG, '1.9.15'), '- older');
  assert.strictEqual(changelogSection(CHANGELOG, '1.9.1'), '');
  assert.strictEqual(changelogSection(CHANGELOG, '1.10'), null);
  assert.strictEqual(changelogSection(CHANGELOG, '1.11.0'), null);
  // dots are literal, not regex wildcards
  assert.strictEqual(changelogSection('## 1x10x0\n- x', '1.10.0'), null);
});

test('version must be higher than everything on npm', () => {
  const published = ['1.9.9', '1.10.0', '1.11.1', '2.0.0-beta.1'];
  assert.strictEqual(npmVerdict(published, '1.11.2'), null);
  assert.strictEqual(npmVerdict(published, '1.12.0'), null);
  assert.match(npmVerdict(published, '1.11.1'), /already on npm/);
  assert.match(npmVerdict(published, '1.10.1'), /lower than 1.11.1/);
  assert.match(npmVerdict('1.0.0', '1.0.0'), /already on npm/);
  // an error answer is not "never published"
  assert.match(npmVerdict({ error: { code: 'E500' } }, '1.12.0'), /did not answer/);
  assert.match(npmVerdict([], '1.12.0'), /did not answer/);
});

const SHA = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const run = (head_sha, created_at, status, conclusion) => ({ head_sha, created_at, status, conclusion });

test('CI must have succeeded on exactly this commit', () => {
  assert.strictEqual(ciVerdict({ workflow_runs: [run(SHA, '2026-12-01T00:00:00Z', 'completed', 'success')] }, SHA), null);
  assert.match(ciVerdict({ workflow_runs: [run(OTHER, '2026-12-01T00:00:00Z', 'completed', 'success')] }, SHA), /no CI run/);
  assert.match(ciVerdict({ workflow_runs: [] }, SHA), /no CI run/);
  assert.match(ciVerdict({}, SHA), /no CI run/);
});

test('the newest run on the commit decides', () => {
  const failedAfterSuccess = [
    run(SHA, '2026-12-01T00:00:00Z', 'completed', 'success'),
    run(SHA, '2026-12-02T00:00:00Z', 'completed', 'failure'),
  ];
  assert.match(ciVerdict({ workflow_runs: failedAfterSuccess }, SHA), /concluded failure/);
  const successAfterFailure = [
    run(SHA, '2026-12-02T00:00:00Z', 'completed', 'success'),
    run(SHA, '2026-12-01T00:00:00Z', 'completed', 'failure'),
  ];
  assert.strictEqual(ciVerdict(successAfterFailure, SHA), null);
  const running = [run(SHA, '2026-12-03T00:00:00Z', 'in_progress', null), ...successAfterFailure];
  assert.match(ciVerdict(running, SHA), /still in_progress/);
});

test('environment: refuses unless a publish needs an approval and a chosen branch', () => {
  const good = {
    name: 'npm-publish',
    protection_rules: [{ type: 'required_reviewers', reviewers: [{ type: 'User' }] }, { type: 'branch_policy' }],
    deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
  };
  assert.equal(environmentVerdict(good, 'npm-publish'), null);
  assert.match(environmentVerdict({ message: 'Not Found', status: '404' }, 'npm-publish'), /does not exist/);
  assert.match(environmentVerdict({ ...good, protection_rules: [] }, 'npm-publish'), /no required reviewers/);
  assert.match(environmentVerdict({ ...good, protection_rules: [{ type: 'required_reviewers', reviewers: [] }] }, 'npm-publish'), /no required reviewers/);
  assert.match(environmentVerdict({ ...good, deployment_branch_policy: null }, 'npm-publish'), /not limited to chosen branches/);
  assert.match(environmentVerdict({ ...good, deployment_branch_policy: { protected_branches: true, custom_branch_policies: false } }, 'npm-publish'), /not limited/);
});
