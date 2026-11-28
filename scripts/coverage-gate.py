#!/usr/bin/env python3
"""Two-tier Rust coverage gate (consumed by the CI rust-coverage job).

Contract: lcov DA line counts (cargo-llvm-cov --lcov, already excluding files per its ignore rules
tests/examples/benches and *_tests.rs). Aggregate per crate:

- Tier 1 (hard gate): core crates kode-server / kode-kbengine / kode-python
  Line coverage each >= 98.0%; any lower means exit code 1 (red job).
- Tier 2 (baseline unchanged): repo-wide totals are reported only, no gate — no new repo-wide fail-under,
  Keep the existing upload contract (task brief 2026-11-19, original text "repo-wide baseline unchanged").

Usage: coverage-gate.py <lcov.info path> [core crate names ...]
"""

import sys
from collections import defaultdict

# Core crate list (tier one); overridable via argv for targeted local verification.
CORE_CRATES = ["kode-server", "kode-kbengine", "kode-python"]
CORE_MIN_LINES = 98.0


def parse_lcov(path):
    """Aggregate DA line hits by SF record; return {crate: (hit, total)} plus the repo-wide total."""
    per = defaultdict(lambda: [0, 0])
    cur = None
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            if line.startswith("SF:"):
                path_str = line[3:].strip()
                parts = path_str.split("/crates/")
                # /crates/<crate>/src/... -> crate; files at the repo root become "(root)".
                cur = parts[1].split("/")[0] if len(parts) > 1 else "(root)"
            elif line.startswith("DA:") and cur is not None:
                count = int(line[3:].split(",")[1])
                per[cur][1] += 1
                if count > 0:
                    per[cur][0] += 1
    return per


def main():
    if len(sys.argv) < 2:
        print(__doc__, file=sys.stderr)
        return 2
    lcov_path = sys.argv[1]
    core = sys.argv[2:] or CORE_CRATES

    per = parse_lcov(lcov_path)
    total_hit = sum(h for h, _ in per.values())
    total_lines = sum(t for _, t in per.values())

    print(f"{'crate':<28}{'lines':>10}{'miss':>8}{'cover':>9}")
    for crate in sorted(per):
        hit, total = per[crate]
        if total == 0:
            continue
        print(f"{crate:<28}{total:>10}{total - hit:>8}{100.0 * hit / total:>8.2f}%")
    if total_lines == 0:
        print("coverage gate: no DA lines found in lcov — malformed input?", file=sys.stderr)
        return 2
    print(
        f"{'(workspace)':<28}{total_lines:>10}{total_lines - total_hit:>8}"
        f"{100.0 * total_hit / total_lines:>8.2f}%  (第二档:只报数,不设门)"
    )

    failed = []
    for crate in core:
        if crate not in per:
            print(f"coverage gate: core crate {crate} missing from lcov", file=sys.stderr)
            failed.append(crate)
            continue
        hit, total = per[crate]
        pct = 100.0 * hit / total
        if pct < CORE_MIN_LINES:
            print(
                f"coverage gate: {crate} lines {pct:.2f}% < {CORE_MIN_LINES}%"
                f" ({hit}/{total})",
                file=sys.stderr,
            )
            failed.append(crate)

    if failed:
        return 1
    print(f"coverage gate: core crates {', '.join(core)} all >= {CORE_MIN_LINES}% lines — OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
