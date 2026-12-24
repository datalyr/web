# Releasing @datalyr/web

Releases are published from GitHub Actions, so every npm version has a matching
`v<version>` tag and GitHub release.

1. Merge a release PR to `main` that sets `version` in `package.json` (and in
   `package-lock.json`) and adds a `## <version>` section to `CHANGELOG.md`.
2. Wait for CI to pass on that commit of `main`.
3. Actions > **Publish** > Run workflow, branch `main`, and type the same version.
4. The packed version now waits. Take `package.tgz` from the run's artifact `package`,
   upload the two files it loads by version, `dist/datalyr.pixels.min.js` as
   `dl.pixels.<version>.js` and `dist/datalyr.replay.min.js` as `dl.replay.<version>.js`,
   to the CDN, and try the package on a real site.
5. Approve the `npm-publish` step, within 30 days.

The workflow refuses, before publishing anything, when:

- it is not run from `main`;
- the version is not plain `x.y.z` (pre-releases are refused), or differs from `package.json`;
- the tag `v<version>` exists;
- the version is not higher than every version on npm, or npm cannot be read;
- `CHANGELOG.md` has no text under `## <version>`;
- the newest CI run on that exact commit did not succeed;
- the `npm-publish` environment has no required reviewers, or is not limited to
  chosen branches.

It then tests, builds and packs once. After the approval it refuses when one of the two
files from step 4 is missing from the CDN or differs from the package; otherwise it
publishes exactly the file it packed. Wait for `npm install @datalyr/web@<version>` to
work before announcing a version: npm lists it a few minutes earlier.

## Setup, once, by someone with admin rights

In this order: the environment is what makes a publish need an approval.

1. GitHub, Settings > Environments: create `npm-publish`, add the people who may
   approve a publish as required reviewers, turn on "Prevent self-review" if there is
   more than one, and under deployment branches choose
   "Selected branches" with `main` only (not "Protected branches only").
2. npmjs.com, `@datalyr/web` > Settings > Trusted publisher > GitHub Actions:
   organisation `datalyr`, repository `web`, workflow `publish.yml`, environment
   `npm-publish`. No npm token is stored anywhere.
3. After the first good publish, npmjs.com, the same page > Publishing access: disallow
   tokens, so that nothing is published around these checks.

## If something fails

- Before "Publish it": nothing was published. Fix it and run again; for a missing CDN
  file, re-run only the failed `publish` job and approve it.
- After it: npm has the version, and refuses it a second time. Re-run only the failed
  `release` job. Or by hand: `gh release create v<version> --target <sha> --notes-file <notes>`.

The checks are in `scripts/release-check.js` (tests: `node --test scripts/*.test.js`).
