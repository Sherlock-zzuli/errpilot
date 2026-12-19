# Releasing errpilot

A release is a `v*` tag pushed to `main`. The [release workflow](../.github/workflows/release.yml)
runs the full check chain and publishes to npm when the repository has an `NPM_TOKEN` secret.

## Checklist

1. **Align the version.** `package.json` `"version"`, the root `"version"` and
   `packages[""].version` in `package-lock.json`, the `VERSION` constant in `src/cli.ts`, the
   version strings in `README.md` / `README.zh-CN.md` and the `CHANGELOG.md` heading must all
   agree. Move the `CHANGELOG.md` entry from *Unreleased* to the version and date.

2. **Verify the eval scripts and test wiring.** `package.json` already defines the eval scripts
   and `npm test` includes `tests/evals.test.ts`; confirm they are still present:

   ```jsonc
   // package.json
   "scripts": {
     "eval:mock": "node --import tsx evals/run.ts --mock",
     "eval:live": "node --import tsx evals/run.ts --live",
     "test": "node --import tsx --test ... tests/evals.test.ts"
   }
   ```

   `npm test` should report 326 tests across 39 test suites, and `npm run eval:mock` should pass
   all 8 cases.

3. **Check the package contents.** `package.json` already ships only the `files` whitelist
   (`["dist"]`); verify it has not changed and inspect the dry-run tarball:

   ```jsonc
   // package.json
   "files": ["dist"]
   ```

   ```bash
   npm ci
   npm run typecheck
   npm run build
   node dist/cli.js --version
   npm test
   npm run eval:mock
   npm pack --dry-run
   ```

   Confirm the dry run is named `errpilot-<version>.tgz` and lists `dist/cli.js` and
   `dist/cli.js.map` plus npm's always-included metadata (`package.json`, `README.md`,
   `README.zh-CN.md`, `LICENSE`) and nothing else. `evals/`, `tests/`, `docs/`, `scripts/` and
   `assets/` must not be in the tarball.

4. **Tag and push.**

   ```bash
   git tag v0.2.0
   git push origin v0.2.0
   ```

5. **Verify the publish.** The workflow runs `npm publish --provenance --access public` only when
   `secrets.NPM_TOKEN` is set; otherwise the publish step is skipped and the job still passes.
   Check the GitHub release run, then `npm view errpilot version`.

## Configuring the token

Create an *Automation* token on npmjs.com (it bypasses 2FA and does not invalidate when you change
password), and add it as the `NPM_TOKEN` secret in the repository settings. Publishing needs
provenance, which the workflow enables through `permissions.id-token: write`.
