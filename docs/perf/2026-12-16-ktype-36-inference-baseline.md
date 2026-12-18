# KTYPE-36 type inference baseline

Captured 2026-12-18 on Windows x64. Machine: Intel Core i5-14400F, 16 logical processors, 32.0 GB RAM. Pyrefly is 1.5.2. The accepted baseline corpus is the canonical KBEngine demo template at `templates/assets/scripts`, containing 99 Python files. It is a repeatable demo fixture, not a production game workspace. The earlier 98-file count omitted two `config` scripts while also undercounting `base` by one; this run recounts the current checked-in fixture.

The fixture was copied once to a fresh temporary workspace, and each scenario used a fresh output directory. Timings use PowerShell `Stopwatch` around the Pyrefly process, so include process startup and stub generation. They exclude VS Code activation, file watching, extension scheduling and UI refresh. The first run is an observed first pass, not a controlled OS-cache-cold measurement. A second direct-from-checkout pass gave different timings under the sandbox, so use these as single-run local observations rather than stable performance claims.

## Corpus

| Script directory | Python files |
| --- | ---: |
| base | 30 |
| bots | 9 |
| cell | 13 |
| client | 8 |
| common | 28 |
| config | 2 |
| db | 1 |
| interface | 2 |
| interfaces | 1 |
| logger | 1 |
| login | 1 |
| user_type | 3 |
| **Total** | **98** |

## Measurements

| Scenario | Pyrefly targets | Generated stubs | Elapsed |
| --- | ---: | ---: | ---: |
| Full generation, Python 3.7 | 99 | 99 | 8945 ms |
| One changed source file (`base/Avatar.py`), Python 3.7 | 1 | 1 | 3748 ms |
| Full regeneration after Python target change to 3.8 | 99 | 99 | 7602 ms |

All three commands exited 0. These are single observations, not percentile claims. Each measurement ran on the same local machine and copied fixture, but the output directory was fresh per scenario; the target-change run benefits from filesystem/process cache state and is not directly comparable as a cold run. The one-file timing is direct Pyrefly execution; extension scheduling separately has KTYPE-21 regression coverage proving that a type-signature change selects one changed module, same-type value edits select zero, and an environment/configuration fingerprint change invalidates the full set. The timings are a local process-cost baseline, not an end-to-end extension latency promise.

The earlier 2026-12-17 measurement used a 120-file integration workspace assembled from this template plus the training overlay (1164/330/733 ms). That is a different corpus and is not the selected canonical baseline. A 2026-12-16 98-file observation (966/229/759 ms) also exists, but its command/copy conditions were not captured to the same standard; retain it only as historical context, not a directly comparable run.

## Expired responses

`TypeQueryService` uses a revision fence and exact document versions. The existing delayed-response regression resolves a newer version first, then resolves the old request and confirms that the old result returns `null` and cannot replace the newer fact. In that deliberately forced race, 1 of 2 replies is discarded as stale (one expired reply); without an overlapping edit the expected stale count is 0. The service does not currently maintain a production counter, so this is a deterministic race count, not a field telemetry rate.

## Reproduction

Run from the repository root in PowerShell. Copy `templates/assets/scripts` to a fresh temporary workspace once, then use a fresh output directory per scenario. Do not add the training overlay when reproducing this baseline.

```powershell
$root = Join-Path $env:TEMP ('kode-ktype36-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
$scripts = Join-Path $root 'scripts'
Copy-Item -LiteralPath (Resolve-Path 'templates/assets/scripts').Path -Destination $scripts -Recurse
$files = Get-ChildItem $scripts -Filter '*.py' -Recurse | ForEach-Object FullName
$output = Join-Path $root 'full-py37-out'
$timer = [Diagnostics.Stopwatch]::StartNew()
pyrefly stubgen --threads 1 --python-version 3.7 --include-private `
  --infer-return-types checked --output-dir $output `
  --search-path $scripts @files
$timer.Stop()
Get-ChildItem $output -Filter '*.pyi' -Recurse | Measure-Object
$timer.ElapsedMilliseconds
```

For the single-file case, pass only `(Join-Path $scripts 'base/Avatar.py')` as the target list while keeping the same `--search-path`. For the configuration-change case, use all files and change `--python-version 3.7` to `3.8`. Use a distinct fresh output directory each time and record the Pyrefly version, target count, stub count and elapsed milliseconds. Remove the temporary workspace after recording results.

## Limits and next baseline

The accepted fixture provides a repeatable local baseline but does not include production-scale configuration data or a real VS Code business workspace. End-to-end save-to-published-stub latency and real-world stale-reply rate still need capture in such a workspace. The 2026-12-18 timings were measured in the Codex sandbox and are notably slower than the 2026-12-17 local observations; do not compare absolute timings across execution environments or infer production speedups from these measurements.
