# Releasing @datalyr/web

Releases are published from GitHub Actions, never from a laptop, so every npm
version has a matching `v<version>` tag and GitHub release.

1. Merge a release PR to `main` that sets `version` in `package.json` and adds a
   `## <version>` section to `CHANGELOG.md` (move the "Unreleased" lines into it).
2. Wait for CI to pass on that commit of `main`.
3. Actions > **Publish** > Run workflow, branch `main`, and type the same version.

The workflow refuses, before publishing anything, when: it is not run from
`main`; the version is not plain `x.y.z`; the typed version differs from `package.json`; tag `v<version>` already
exists; npm already has the version; `CHANGELOG.md` has no non-empty
`## <version>` section; or the newest CI run on that exact commit did not
succeed. It then runs the tests and build, publishes with npm provenance, pushes
the tag and creates the release with the changelog section as notes.

Setup (once), by a person with admin rights: create the GitHub environment
`npm-publish` (Settings > Environments) with deployment branches limited to
`main`, and add the secret `NPM_TOKEN` there (an npm automation token that may
publish `@datalyr/web`). Do not add it as a repository secret: the environment
is what stops a branch with an edited copy of the workflow from reaching it.
Later upgrade: npm trusted publishing (OIDC from this workflow), which removes
the token altogether.

Only plain `x.y.z` versions are published; pre-releases are refused.

If the publish succeeded but tagging failed, do not re-run (npm refuses the
same version twice). Tag the published commit by hand:
`git tag v<version> <sha> && git push origin v<version>`, then
`gh release create v<version> --verify-tag --notes-file <notes>`.

The checks live in `scripts/release-check.js` (tests: `node --test scripts/*.test.js`).
