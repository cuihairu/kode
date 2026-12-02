# KODE-NPM-E404: npm publish E404 is account-side, not repo-side (2026-12-03)

Task (fleetd j1796154261kode): CI failed on kode@0109ecf1a, run 46726850140
`Build and verify kode-mcp npm packages`, head failing job
"Publish verified tarballs to npm". Check the run, fix, push.

## Verdict

No repo-side fix exists for this run. The publish job fails because the npm
account behind the `NPM_TOKEN` repo secret has no publish grant for the
`@cuihairu` scope — npm answers a PUT for a scope you cannot publish to with
404 (it never leaks scope existence). The workflow, packaging script and
secret wiring are all correct. This re-confirms the 2026-12-02 adjudication
recorded in `lessons/codeql-dependabot-batch-2026-12-02.md`.

## Run timeline

| Run | Dispatched (UTC) | inputs.publish | Publish job | Result |
|---|---|---|---|---|
| 46607804480 | 2026-12-01 08:46 | false | skipped (0s) | success |
| 46639997522 | 2026-12-01 11:48 | false | skipped (0s) | success |
| **46726850140** | 2026-12-01 19:29 | **true** | **failed in 16s** | **failure** |
| 46931672830 | 2026-12-02 17:07 | false | skipped (0s) | success |

Only one npm.yml run has ever attempted a publish. There is no counter-
evidence that the token ever worked: no green publish job exists anywhere in
the workflow history.

## Evidence chain

1. Failure mode (publish-job-failed-log.txt): all 6 per-platform build jobs
   and "Verify complete package set" are green. The publish job dies on the
   first tarball (the launcher package) with
   `npm error 404 Not Found - PUT https://registry.npmjs.org/@cuihairu%2fkode-mcp`.
   No partial publish happened — the first PUT is the last action.
2. Registry state on 2026-12-03: `npm view @cuihairu/kode-mcp` and
   `npm view @cuihairu/mcp-linux-x64` both return E404 — the scope has never
   published a package.
3. Repo side verified correct:
   - `scripts/npm-package.mjs publish` runs `npm publish --access public <tarball>`
     behind the `KODE_NPM_PUBLISH=1` gate (scripts/npm-package.mjs:351-370).
   - The publish job sets `registry-url: 'https://registry.npmjs.org'` on
     setup-node so the .npmrc authToken is actually written
     (.github/workflows/npm.yml:170-180) — the request reached npm
     authenticated (ENEEDAUTH never fired).
   - `NPM_TOKEN` exists as a repo secret (gh secret list, updated 2026-11-12).
4. The dispatch SHA 0109ecf1a is an ancestor of origin/main (13d6897a8) —
   a stale re-report of a known-adjudicated failure, not a new regression.

## What unblocks it (user action, not a commit)

One of, on npmjs.com under the account that minted `NPM_TOKEN`:

- If the token is granular: edit/regenerate it with "Read and write" package
  permission covering `@cuihairu/*` (or all packages), then update the
  `NPM_TOKEN` repo secret; or
- If the npm username is not literally `cuihairu`, create an npm org named
  `cuihairu` and invite/grant the token's account publish access to it.

Then re-dispatch npm.yml with `publish=true`. Per the standing release red
line, the actual publish stays gated on the user's explicit go — nothing was
published by this seat.

## Why no fix commit

No code change can grant an npm token a scope permission. Masking the failure
(skip or continue-on-error on the publish job) would hide real publish
breakage behind a green run, which is exactly what the honest-evidence rules
forbid.
