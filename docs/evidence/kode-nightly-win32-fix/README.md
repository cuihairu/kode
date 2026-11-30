# KODE-NIGHTLY-009: win32 LSP smoke red fix (2026-11-30)

Task: run 46345021185, jobs "Verify win32-x64" (141608911304) and
"Verify win32-arm64" red at scripts/platform-vsix.mjs:82
`LSP lifecycle smoke failed: Content-Length: 438`; other five platforms green.

## Evidence-first diagnosis (no guessing)

Pulled the failed job's log — the error embeds the full server stdout, i.e. the
required dump of all three replies (job-141608911304-log.txt):

- id=1 initialize → `result.capabilities` present (serverInfo kode-server 0.2.0). OK.
- id=2 shutdown → `result: null`. OK — the `=== null` assertion is correct on
  Windows too; no tolerance change needed.
- id=3 definition →
  `"uri":"/D:/a/kode/kode/tests/fixtures/process-topology/ws/scripts/entity_defs/Avatar.def"`,
  range.start.line = 53 = the runtime-located declarationLine.

The task-book hypothesis (`file:///D:/...` with scheme) was **wrong in shape**:
the server returns a bare path **with a leading slash before the drive letter**
(`/D:/...`), no `file:` scheme. Expected side after the old
`probed.replaceAll('\\','/')` was `D:/...`. Mismatch = leading slash only.

## Fix (scripts/platform-vsix.mjs)

`normalizeUri()` — applied to both sides of the id=3 comparison:
1. `file://`-prefixed values: take `new URL(value).pathname` (future-proof).
2. Backslashes → forward slashes.
3. `/D:/...` → `D:/...` (drop leading slash before a drive letter).
4. Drive-letter paths compare case-insensitively (Windows path semantics);
   Linux paths stay case-sensitive.

Also tightened the guard to `typeof reply.result?.uri === 'string'` so a
missing uri can't coerce through `String(undefined)`.

No assertion skipped or deleted; id=1/id=2 checks unchanged (dump-verified).

## Verification

1. Normalization unit walk (uri-normalize-check.mjs): Linux bare path,
   `D:\...`, observed `/D:/...`, `file:///D:/...`, `file:///home/...` all
   normalize as expected — 5/5 OK.
2. Local Linux smoke end-to-end with the patched script:
   `cargo build -p kode-server -p kode-kbengine -p kode-mcp` then
   `smokeBinaries('target/debug', 'linux-x64')` → "Native executable smoke
   passed: linux-x64" (covers LSP lifecycle + CLI version + schema validate).
3. Windows shape: exercised via the normalization unit walk against the
   byte-exact uri observed in the CI dump.

## After

Nightly on commit f8d63c27a (fix included) →
**run 46352789625: success (2026-11-30)**:

- `Native platform packages / Verify win32-x64`: success (previously red, job
  141608911304 of run 46345021185).
- `Native platform packages / Verify win32-arm64`: success (previously red).
- No regressions: linux-x64 / linux-arm64 / darwin-x64 / darwin-arm64 /
  universal TS / wireshark x2 all green; publish step green.

This closes KODE-NIGHTLY-009: the definition probe now compares normalized
URIs (drive-letter, slash, scheme tolerant) instead of raw string equality,
so the Windows reply shape `/D:/...` matches the probed path.
