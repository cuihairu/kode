#!/usr/bin/env python3
"""Anti-regression gate: no Chinese (CJK) text in C++/Lua/Python comments
or docstrings.

Scans tracked source files; text inside string literals is NOT flagged —
Chinese user-facing copy (log / UI / error text, fixtures) is allowed by
design; comments and docstrings must be English.

A comment containing `i18n-allow` is exempt (rare, reviewed by hand).
Exit code 1 when any CJK comment text is found.
"""
from __future__ import annotations

import re
import subprocess
import sys

from cjk_comment_lexer import ALLOW_MARK, comment_spans, has_cjk, line_of_offset

EXTS = {"cpp", "cc", "cxx", "h", "hh", "hpp", "hxx", "inl", "ipp", "lua", "py"}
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


def main() -> int:
    out = subprocess.run(
        ["git", "ls-files", "*.cpp", "*.cc", "*.cxx", "*.h", "*.hh", "*.hpp",
         "*.hxx", "*.inl", "*.ipp", "*.lua", "*.py"],
        capture_output=True, text=True, check=True,
    )
    files = [p for p in out.stdout.splitlines() if p]
    total = 0
    for path in files:
        src = read_source(path)
        if src is None:
            total += 1
            continue
        for start, end, kind in comment_spans(path, src):
            text = src[start:end]
            if has_cjk(text) and ALLOW_MARK not in text:
                total += 1
                label = "docstring" if kind == "docstring" else "comment"
                print(f"{path}:{line_of_offset(src, start)}: CJK in {label}: {text.strip()[:120]}")
    if total:
        print(f"\ni18n gate: {total} CJK comment occurrence(s) found — comments must be English.")
        return 1
    print("i18n gate: OK (no CJK in comments)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
