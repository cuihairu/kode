# KTYPE-36 type inference baseline

Captured 2026-12-16 on the local Windows x64 machine. Pyrefly is 1.5.2, Python target is 3.7 for the baseline and 3.8 for the configuration-change probe. Machine facts available to this process: Intel Core i5-14400F, 16 logical processors, 31.8 GB available memory. Each run used a fresh temporary output folder. Timings include the Pyrefly process start and stub generation; they exclude VS Code activation, file watching, extension scheduling and UI refresh.

## Corpus

The corpus is `tests/fixtures/kbengine-demo-assets/scripts`, copied to the OS temporary directory before each run. It contains 98 `.py` files across base (26), common (36, including nested training modules), cell (12), bots (7), client (6), user_type (3), data/config (2), db (1), interface (1), interfaces (1), logger (1), and login (1). It is an integration fixture, not a production game workspace. The fixture intentionally has no production-scale configuration data.

## Measurements

| Scenario | Pyrefly targets | Generated stubs | Elapsed |
| --- | ---: | ---: | ---: |
| Cold full generation, Python 3.7 | 98 | 98 | 966 ms |
| One changed source file (`base`), Python 3.7 | 1 | 1 | 229 ms |
| Full regeneration after Python target change to 3.8 | 98 | 98 | 759 ms |

These are single observations, not percentile claims. The warm OS file cache makes the target-change run faster than the initial cold run. The one-file timing is direct Pyrefly execution; the extension scheduler separately has KTYPE-21 regression coverage proving that a type-signature change selects one changed module, while same-type value edits select zero and an environment/configuration fingerprint change invalidates the full set. The timings therefore give a local process-cost baseline, not an end-to-end extension latency promise.

## Expired responses

`TypeQueryService` uses a revision fence and exact document versions. Its existing delayed-response regression resolves a newer version first, then resolves the old request and confirms that the old result returns `null` and cannot replace the newer fact. In that deliberately forced race, 1 of 2 replies is discarded as stale (one expired reply); without an overlapping edit the expected stale count is 0. The service does not currently maintain a production counter, so this is a deterministic race count, not a field telemetry rate.

## Reproduction

Copy the fixture scripts to a fresh temporary folder, then run the following command from PowerShell. For the single-file case, pass one modified `.py` file instead of `$files`; for the configuration probe, change `--python-version 3.7` to `3.8` and pass all files again. Use a fresh `--output-dir` for each measurement and count generated `.pyi` files under that directory.

```powershell
$files = Get-ChildItem $scripts -Filter '*.py' -Recurse | ForEach-Object FullName
Measure-Command {
  pyrefly stubgen --threads 1 --python-version 3.7 --include-private `
    --infer-return-types checked --output-dir $output `
    --search-path $scripts @files
}
```

## Limits and next baseline

The local workspace provides a representative role-split fixture but not the user's full game project or a running VS Code extension host. End-to-end save-to-published-stub latency and real-world stale-reply rate need a capture in that host. Keep this fixture baseline as the repeatable local comparison point; do not compare its absolute times with another machine or infer production speedups from it.
