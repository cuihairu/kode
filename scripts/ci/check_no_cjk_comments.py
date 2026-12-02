#!/usr/bin/env python3
"""Upgrade the CJK comment gate from file-level to count-level ratchet.

File-level: a file listed in the baseline is fully exempt, so NEW Chinese
comments added to an old file slip through. Count-level: every file's CJK
comment occurrence count is tracked individually; any file whose count
grows beyond its baseline count fails the gate, and draining a file below
its recorded count is the signal to lower it.
"""
import argparse
import re
import sys
from pathlib import Path

CJK = re.compile(r'[\u4e00-\u9fff]')
COMMENT = re.compile(r'^\s*(//|/\*|\*|\*/)')


def count_occurrences(root: Path):
    """Return {relpath: cjk_comment_line_count} over tracked ts/rs source files."""
    import subprocess
    files = subprocess.run(
        ['git', 'ls-files', '*.ts', '*.rs', '*.js', '*.mjs'],
        cwd=root, capture_output=True, text=True, check=True,
    ).stdout.split()
    counts = {}
    for rel in files:
        try:
            lines = (root / rel).read_text(encoding='utf-8', errors='replace').splitlines()
        except OSError:
            continue
        n = sum(1 for l in lines if CJK.search(l) and COMMENT.match(l))
        if n:
            counts[rel] = n
    return counts


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ratchet', help='baseline file: "<count> <path>" lines (required unless --write-baseline)')
    ap.add_argument('--write-baseline', dest='write_baseline', help='regenerate baseline at this path')
    args = ap.parse_args()
    if not args.write_baseline and not args.ratchet:
        ap.error('--ratchet is required unless --write-baseline is given')

    root = Path.cwd()
    counts = count_occurrences(root)

    if args.write_baseline:
        body = ''.join(f'{n} {p}\n' for p, n in sorted(counts.items()))
        Path(args.write_baseline).write_text(body, encoding='utf-8')
        print(f'i18n baseline: {sum(counts.values())} line(s) in {len(counts)} file(s) -> {args.write_baseline}')
        return 0

    baseline = {}
    bp = Path(args.ratchet)
    if bp.exists():
        for line in bp.read_text(encoding='utf-8').splitlines():
            if not line.strip():
                continue
            n, _, p = line.partition(' ')
            baseline[p.strip()] = int(n)

    regressed = {p: (baseline.get(p, 0), n) for p, n in counts.items() if n > baseline.get(p, 0)}
    drained = [p for p, n in baseline.items() if counts.get(p, 0) < n]

    if regressed:
        print('i18n gate: NEW CJK comments in previously-clean or under-baseline files:')
        for p, (b, n) in sorted(regressed.items())[:40]:
            print(f'  {p}: {b} -> {n} (+{n - b})')
        if len(regressed) > 40:
            print(f'  ...and {len(regressed) - 40} more file(s)')
        print(f'i18n gate: FAIL ({len(regressed)} file(s) regressed). Comments must be English.')
        return 1

    msg = f'i18n gate: OK (count-level ratchet, {len(baseline)} file(s) tracked'
    if drained:
        msg += f'; {len(drained)} file(s) drained, lower them in the baseline'
    print(msg + ')')
    return 0


if __name__ == '__main__':
    sys.exit(main())
