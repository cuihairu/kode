# KODE-NIGHTLY-008: nightly six-platform packaging red fix (2026-11-30)

Task: run 46259752191 (Daily Build nightly) all six platform packages red,
single root cause — three `viewsContainers` icons in package.json used the
codicon literal syntax `"$(tools)"` / `"$(graph)"` / `"$(type-hierarchy)"`.
`viewsContainers.icon` requires a real file path; the packaging validation
(scripts/vsix-assets.mjs `assertRuntimeAssets`) collects those icons and asserts
they exist as `extension/<path>` in the VSIX ZIP → `Missing runtime asset:
extension/$(tools)` (introduced by 181e64700, 11-28).

Note: a parallel seat's commit a456cbc6d later added a validator-side filter
that tolerates `$(...)` icons (CI went green, but the container icons still
render empty in VS Code — viewsContainers.icon does not resolve codicon
references). This fix goes the other way: the icons become real SVG assets,
which both satisfies the strict validator and actually renders.

## Fix

- `resources/icons/tools.svg`, `resources/icons/graph.svg`,
  `resources/icons/type-hierarchy.svg` — codicon-style 16x16 SVGs fetched from
  the MIT-licensed microsoft/vscode-codicons release.
- `package.json` — the three `contributes.viewsContainers.*.icon` entries now
  reference the SVG paths. `contributes.views.*.icon` and `command.icon`
  entries still use codicon literals (legal there — untouched).

## Verification

Local: `pnpm run package` → `kode-kbengine-0.2.0.vsix` (1362 files); opened the
ZIP, confirmed the three SVGs ship as
`extension/resources/icons/{tools,graph,type-hierarchy}.svg`, then ran
`assertRuntimeAssets(manifest, entries)` against the real ZIP entries — PASS.

Note: running `node scripts/vsix-assets.mjs` alone is a no-op (pure ESM export
module); the assertion must be exercised via `verify-platform-vsix.mjs` against
a packaged ZIP, or directly as done here.

## Red lines

No smoke skipped or assertions weakened; only the three icon entries + three
new SVG assets changed.

## After

`gh workflow run "Daily Build (nightly)"` on commit f8d63c27a →
**run 46352789625: success — all 13 jobs green (2026-11-30)**:

- Seven platform packages all green: Verify linux-x64 / linux-arm64 /
  darwin-x64 / darwin-arm64 / win32-x64 / win32-arm64 / universal pure TS.
- Wireshark plugin (linux-x64 + windows-x64) green.
- `Publish nightly after all seven packages pass` green (publish step ran only
  because every package verify passed).
- `Verify no version tags` green (release red line respected: nightly tag only,
  no version tags created).
- `Existing full correctness gate` green.

This closes KODE-NIGHTLY-008: the packaged vsix now contains the real
viewsContainers SVG icons and passes the asset assertions on every platform.
