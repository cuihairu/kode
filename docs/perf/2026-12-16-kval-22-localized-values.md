# KVAL-22 localized value lookup baseline

Date: 2026-12-16

## Environment and workload

- Windows x64, Node.js 24.22.0, Vitest 5.1.0.
- Synthetic workspace with 5,000 `ITEMS` rows and 5,000 `LANG` rows.
- 30,000 indexed config facts total. Each item points to one language record; every record contains an integer ID and English/Chinese text.
- Measurements are in-process wall time (`performance.now`) and heap delta (`process.memoryUsage().heapUsed`). Heap delta is an approximate retained process delta, not an isolated heap snapshot.

## Results

| Operation | Result |
| --- | ---: |
| Build config value snapshot (cold) | 228 ms |
| First reference index plus 200 distinct visible lookups | 71 ms |
| 200 distinct visible lookups | 27.28 ms (0.136 ms/query) |
| Repeat the same 200 cached lookups | 0.10 ms total |
| Switch selected language and resolve first query | 0.72 ms |
| Retained process heap delta | 83.0 MB |
| Additional snapshot fact-index builds after warm-up | 0 |

The initial run before optimizing language-table validation took about 96.5 seconds for the 200 visible queries. Validation filtered all facts once for every row. It now builds a row/field index in one pass, while reference queries reuse a snapshot-level lookup index and cache per source record.

## Limits and repeatability

The benchmark is synthetic because the available KBEngine demo fixture has no localization tables. It measures the implemented parser/index/query path, not end-to-end VS Code render scheduling or a production game's memory profile. Run it with:

```powershell
npx vitest run tests/localizedValuePerformance.test.ts --reporter=dot
```

The test also asserts 200 distinct lookups are computed once each and that no additional snapshot fact index is built after warm-up. A future production acceptance should repeat this with a sanitized real language table and project-sized row counts.
