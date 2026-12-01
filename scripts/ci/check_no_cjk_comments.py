#!/usr/bin/env python3
"""Anti-regression gate: no Chinese (CJK) text in source comments or
docstrings (C++/Lua/Python/TypeScript/JavaScript/Rust/Go).

Scans tracked source files; text inside string literals is NOT flagged —
Chinese user-facing copy (log / UI / error text, fixtures) is allowed by
design; comments and docstrings must be English.

A comment containing `i18n-allow` is exempt (rare, reviewed by hand).
Exit code 1 when any CJK comment text is found.

--count-only: per-file occurrence counts (largest first) instead of every hit.

Ratchet (while a drain campaign is in progress): a file listed in the
baseline keeps its existing occurrences grandfathered, so the gate fails only
on NEW Chinese comments; every drained file is pruned from the baseline and
the baseline is deleted once empty (then the plain gate applies).

    check_no_cjk_comments.py --write-baseline scripts/ci/cjk_comment_baseline.txt
    check_no_cjk_comments.py --ratchet scripts/ci/cjk_comment_baseline.txt
"""
from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

from cjk_comment_lexer import ALLOW_MARK, comment_spans, has_cjk, line_of_offset

EXTS = {
    "cpp", "cc", "cxx", "h", "hh", "hpp", "hxx", "inl", "ipp",  # C++
    "lua",
    "py",
    "ts", "tsx", "mts", "cts", "js", "mjs", "cjs",  # TypeScript / JavaScript
    "rs",
    "go",
}
_CODING_RE = re.compile(rb"^[ \t\f]*#.*?coding[:=][ \t]*([-\w.]+)", re.MULTILINE)


def _declared_codec(raw: bytes) -> str | None:
    """PEP 263 coding declaration; GBK files can be accidentally valid UTF-8
    once Chinese comments are replaced by ASCII, so honour the declared codec."""
    m = _CODING_RE.search(raw[:4096])
    if not m:
        return None
    name = m.group(1).decode("ascii", errors="replace").lower()
    if name in ("utf-8", "utf8"):
        return "utf-8"
    if name in ("gb2312", "gbk", "gb18030"):
        return "gb18030"
    if name in ("latin-1", "latin1", "iso-8859-1"):
        return "latin-1"
    return None


def read_source(path: str) -> str | None:
    """Read a source file, falling back to gb18030 for legacy-encoded
    files (several vendored KBEngine tools/mirrors are GBK, not UTF-8)."""
    try:
        raw = open(path, "rb").read()
    except OSError as e:
        print(f"error: cannot read {path}: {e}", file=sys.stderr)
        return None
    codec = _declared_codec(raw)
    try:
        return raw.decode(codec) if codec else raw.decode("utf-8")
    except UnicodeDecodeError:
        pass
    try:
        return raw.decode("gb18030")
    except UnicodeDecodeError:
        # latin-1 maps every byte 1:1; used for non-CJK encoding fixtures
        # (e.g. the latin-1 cookie.py corpus file).
        return raw.decode("latin-1")


def _opt(args: list[str], name: str) -> str | None:
    if name in args:
        i = args.index(name)
        value = args[i + 1]
        del args[i : i + 2]
        return value
    return None


def main() -> int:
    args = sys.argv[1:]
    count_only = "--count-only" in args
    args = [a for a in args if a != "--count-only"]
    write_baseline = _opt(args, "--write-baseline")
    ratchet = _opt(args, "--ratchet")
    if write_baseline:
        count_only = True  # the per-hit listing would be the whole campaign
    if ratchet and Path(ratchet).exists():
        baseline = {ln.strip() for ln in Path(ratchet).read_text(encoding="utf-8").splitlines() if ln.strip()}
    else:
        baseline = set()  # missing/empty baseline file = plain gate
    out = subprocess.run(
        ["git", "ls-files", *["*." + e for e in sorted(EXTS)]],
        capture_output=True, text=True, check=True,
    )
    files = [p for p in out.stdout.splitlines() if p]
    total = 0
    per_file: dict[str, int] = {}
    grand_files: dict[str, int] = {}
    for path in files:
        src = read_source(path)
        if src is None:
            total += 1
            continue
        grandfathered = path in baseline
        for start, end, kind in comment_spans(path, src):
            text = src[start:end]
            if has_cjk(text) and ALLOW_MARK not in text:
                if grandfathered:
                    grand_files[path] = grand_files.get(path, 0) + 1
                    continue
                total += 1
                per_file[path] = per_file.get(path, 0) + 1
                if count_only:
                    continue
                label = "docstring" if kind == "docstring" else "comment"
                print(f"{path}:{line_of_offset(src, start)}: CJK in {label}: {text.strip()[:120]}")
    all_files = dict(grand_files)
    for path, n in per_file.items():
        all_files[path] = all_files.get(path, 0) + n
    if write_baseline:
        Path(write_baseline).write_text(
            "".join(f"{p}\n" for p in sorted(all_files)), encoding="utf-8"
        )
        print(f"i18n baseline: {sum(all_files.values())} occurrence(s) in {len(all_files)} file(s) -> {write_baseline}")
        return 0
    note = (
        f" ({sum(grand_files.values())} grandfathered occurrence(s) in "
        f"{len(grand_files)} baseline file(s) still to drain)"
        if grand_files else ""
    )
    if total:
        if count_only:
            for path, n in sorted(per_file.items(), key=lambda kv: (-kv[1], kv[0])):
                print(f"{n:4d} {path}")
        print(f"\ni18n gate: {total} CJK comment occurrence(s) in {len(per_file)} file(s) — comments must be English.")
        return 1
    print(f"i18n gate: OK (no new CJK in comments){note}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
