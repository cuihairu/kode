# Duplicate dispatch appendix — kode-i18n seat (fleetd j1796154264kode-i18n, 2026-12-03)

The scheduler re-dispatched the same failing run to this seat:

- Run: https://github.com/cuihairu/kode/actions/runs/46726850140
  (`Build and verify kode-mcp npm packages` @ 0109ecf1a, failing job
  "Publish verified tarballs to npm"), task "Check the run, fix, push".

Independent re-verification on 2026-12-03 confirms the verdict of
[README.md](README.md): the publish PUT `@cuihairu/kode-mcp@0.2.1` fails
with npm E404 because the account behind `NPM_TOKEN` has no publish grant
for the `@cuihairu` scope; all build and verify jobs were green; the
registry still has no `@cuihairu/kode-mcp`. The newer run 46931672830
(2026-12-02) was validate-only — its publish job was skipped, so its green
status is not evidence of a working publish path.

Closed with zero code changes. The unblock remains a user-side npm action
(scope publish grant + `NPM_TOKEN` update, then dispatch npm.yml with
`publish=true`); per the release red line, publishing stays gated on the
user's explicit go. Seat-side records:
`~/.claude/kb/kode-i18n/lessons/dupe-dispatch-already-adjudicated.md`.
