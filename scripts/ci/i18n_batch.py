#!/usr/bin/env python3
"""Batch driver for the I18N-DRAIN campaign: plan a set of files, dump their
CJK comment spans, apply English replacements, re-check.

    i18n_batch.py plan <batch-dir> [--max-files N] [--max-occ N]
                               [--include GLOB,GLOB] [--exclude GLOB,GLOB]
                               [--min-occ N] [--dirty-skip]
        Pick tracked files that still carry CJK comment text (fewest
        occurrences first, path as tie-break), honouring fnmatch globs
        rooted at the repo root.  Writes <batch-dir>/spans.json and prints
        <batch-dir>/spans.txt: one block per span,

            ### <id> <path>:<line>
            <verbatim comment text>

        A span is one comment: a `//` line (to end of line) or a whole
        `/* ... */` block.  Consecutive `//` lines are separate spans.

    i18n_batch.py apply <batch-dir> <translations>
        Translations file: one block per span,

            ### <id>
            <replacement text>

        The replacement must be a comment of the same shape (`//...` or `#...`
        for a line comment, `/* ... */` for a block, a triple-quoted string
        for a docstring) and must contain no CJK.
        Spans are rewritten back to front so earlier offsets stay valid;
        every file is re-lexed afterwards and must have the same number of
        comment spans as before.  Then run check_no_cjk_comments.py and
        verify_comment_only.py (the latter proves code+strings are intact).

    i18n_batch.py status <batch-dir>
        Remaining CJK comment occurrences in the batch's files.

    i18n_batch.py prune-baseline scripts/ci/cjk_comment_baseline.txt
        Remove baseline entries for files that are now clean (after a batch
        lands) and lower kept entries to their current count ("<count> <path>"
        format, the gate's counting face); the baseline shrinks monotonically
        until it is deleted.

Run with PYTHONDONTWRITEBYTECODE=1 from the repo root.
"""
from __future__ import annotations

import fnmatch
import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from cjk_comment_lexer import (  # noqa: E402
    ALLOW_MARK,
    EXTS,
    comment_spans,
    has_cjk,
    line_of_offset,
    read_source,
)


def _git(*args: str) -> str:
    return subprocess.run(["git", *args], capture_output=True, text=True, check=True).stdout


def cjk_spans(path: str, src: str) -> list[tuple[int, int, str]]:
    return [s for s in comment_spans(path, src) if has_cjk(src[s[0] : s[1]]) and ALLOW_MARK not in src[s[0] : s[1]]]


def tracked_source_files() -> list[str]:
    out = _git("ls-files", *["*." + e for e in sorted(EXTS)]).splitlines()
    return [p for p in out if p and Path(p).exists()]


def _match(path: str, globs: list[str]) -> bool:
    return any(fnmatch.fnmatchcase(path, g) or path.startswith(g.rstrip("*")) for g in globs)


def cmd_plan(batch_dir: str, argv: list[str]) -> int:
    max_files, max_occ, min_occ = 40, 10_000, 1
    include: list[str] = []
    exclude: list[str] = []
    skip_dirty = False
    it = iter(argv)
    for a in it:
        if a == "--max-files":
            max_files = int(next(it))
        elif a == "--max-occ":
            max_occ = int(next(it))
        elif a == "--min-occ":
            min_occ = int(next(it))
        elif a == "--include":
            include.extend(g.strip() for g in next(it).split(",") if g.strip())
        elif a == "--exclude":
            exclude.extend(g.strip() for g in next(it).split(",") if g.strip())
        elif a == "--dirty-skip":
            skip_dirty = True
    dirty = set(_git("status", "--porcelain").splitlines())
    dirty_paths = {line[3:].strip() for line in dirty}

    rows: list[tuple[int, str, list[tuple[int, int, str]]]] = []
    for path in tracked_source_files():
        if include and not _match(path, include):
            continue
        if exclude and _match(path, exclude):
            continue
        if skip_dirty and path in dirty_paths:
            continue
        src = read_source(path) or ""
        spans = cjk_spans(path, src)
        if not spans or len(spans) < min_occ:
            continue
        rows.append((len(spans), path, spans))
    rows.sort(key=lambda r: (r[0], r[1]))

    picked = rows[:max_files]
    occ = sum(r[0] for r in picked)
    i = 0
    while picked and occ > max_occ and len(picked) > 1:
        n, path, _ = picked.pop()
        occ -= n
        i += 1

    spans_out = []
    for n, path, spans in picked:
        src = read_source(path) or ""
        for start, end, kind in spans:
            spans_out.append(
                {
                    "id": len(spans_out) + 1,
                    "path": path,
                    "start": start,
                    "end": end,
                    "kind": kind,
                    "text": src[start:end],
                }
            )
    bdir = Path(batch_dir)
    bdir.mkdir(parents=True, exist_ok=True)
    (bdir / "spans.json").write_text(json.dumps(spans_out, ensure_ascii=False, indent=0), encoding="utf-8")
    lines = []
    for s in spans_out:
        src_line = line_of_offset(read_source(s["path"]) or "", s["start"])
        lines.append(f'### {s["id"]} {s["path"]}:{src_line}')
        lines.append(s["text"].rstrip("\r\n"))
    (bdir / "spans.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    files = len({s["path"] for s in spans_out})
    print(f"plan: {files} file(s), {len(spans_out)} span(s) -> {batch_dir}/spans.txt")
    for n, path, _ in picked:
        print(f"{n:4d} {path}")
    return 0


def _valid_replacement(old: str, new: str) -> bool:
    """Same comment shape as the original, non-empty, no CJK left.

    Shapes: ``//`` line, ``/* */`` block, ``#`` line (python/shell) and
    triple-quoted docstrings (kept as strings of the same quote style).
    """
    if not new or has_cjk(new):
        return False
    if old[:3] in ('"""', "'''"):
        stripped = new.rstrip()
        return stripped.startswith(old[:3]) and stripped.endswith(old[:3]) and len(stripped) >= 6
    if old.startswith("#"):
        return new.startswith("#") and "\n" not in new
    if old.startswith("/*"):
        return new.startswith("/*") and new.rstrip().endswith("*/")
    return new.startswith("//") and "\n" not in new


def _parse_translations(text: str) -> dict[int, str]:
    out: dict[int, str] = {}
    cur_id, buf = None, []
    for line in text.splitlines():
        if line.startswith("### "):
            if cur_id is not None:
                out[cur_id] = "\n".join(buf).rstrip()
            head = line[4:].strip()
            cur_id = int(head.split()[0])
            buf = []
        elif cur_id is not None:
            buf.append(line)
    if cur_id is not None:
        out[cur_id] = "\n".join(buf).rstrip()
    return out


def cmd_apply(batch_dir: str, translations: str) -> int:
    spans = json.loads((Path(batch_dir) / "spans.json").read_text(encoding="utf-8"))
    tr = _parse_translations(Path(translations).read_text(encoding="utf-8"))
    missing = [s["id"] for s in spans if s["id"] not in tr]
    if missing:
        print(f"apply: missing translation for id(s): {missing[:20]}{' ...' if len(missing) > 20 else ''}")
        return 1
    bad = 0
    for s in spans:
        if not _valid_replacement(s["text"], tr[s["id"]]):
            bad += 1
            print(f"apply: bad replacement for #{s['id']} {s['path']}: {tr[s['id']][:80]!r}")
    if bad:
        return 1

    by_path: dict[str, list[dict]] = {}
    for s in spans:
        by_path.setdefault(s["path"], []).append(s)
    for path, items in by_path.items():
        p = Path(path)
        src = p.read_text(encoding="utf-8")
        before_count = len(comment_spans(path, src))
        # back to front so earlier offsets stay valid
        for s in sorted(items, key=lambda s: -s["start"]):
            new = tr[s["id"]]
            src = src[: s["start"]] + new + src[s["end"] :]
        after_spans = comment_spans(path, src)
        if len(after_spans) != before_count:
            print(f"apply: {path}: comment span count changed {before_count} -> {len(after_spans)}")
            bad += 1
            continue
        p.write_text(src, encoding="utf-8")
    if bad:
        return 1
    print(f"apply: {len(spans)} span(s) rewritten in {len(by_path)} file(s)")
    return 0


def cmd_status(batch_dir: str) -> int:
    spans = json.loads((Path(batch_dir) / "spans.json").read_text(encoding="utf-8"))
    paths = sorted({s["path"] for s in spans})
    total = 0
    for path in paths:
        src = read_source(path) or ""
        n = len(cjk_spans(path, src))
        if n:
            total += n
            print(f"{n:4d} {path}")
    print(f"status: {total} CJK comment occurrence(s) left in {len(paths)} batch file(s)")
    return 1 if total else 0


def _gate_cjk_lines(path: str) -> int:
    """CJK comment-line count in the ratchet gate's exact counting face.

    The gate (check_no_cjk_comments.py) counts lines matching a comment
    marker and containing CJK, over ts/rs/js/mjs files only.  Reusing its
    regexes keeps prune-baseline and the gate on one counting convention.
    """
    if path.rsplit(".", 1)[-1].lower() not in {"ts", "rs", "js", "mjs"}:
        return -1  # outside the gate's face: keep the entry untouched
    from check_no_cjk_comments import CJK as GATE_CJK, COMMENT as GATE_COMMENT

    try:
        lines = Path(path).read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return 0
    return sum(1 for line in lines if GATE_CJK.search(line) and GATE_COMMENT.match(line))


def cmd_prune_baseline(baseline: str) -> int:
    """Drop baseline entries whose files no longer carry CJK comments (never adds).

    Baseline lines are "<count> <path>" (the gate's --write-baseline format).
    A bare path is tolerated as a legacy entry.  Kept in-face entries are
    rewritten with their current count, so the baseline only ever shrinks.
    """
    p = Path(baseline)
    rows: list[tuple[int | None, str]] = []
    for ln in p.read_text(encoding="utf-8").splitlines():
        ln = ln.strip()
        if not ln:
            continue
        head, _, path = ln.partition(" ")
        rows.append((int(head), path.strip()) if head.isdigit() else (None, ln))
    out: list[str] = []
    dropped = 0
    for n, path in rows:
        if not Path(path).exists():
            dropped += 1
            continue
        cur = _gate_cjk_lines(path)
        if cur == 0:
            dropped += 1
            continue
        if cur > 0 and n is not None:
            out.append(f"{min(cur, n)} {path}")  # never raise a baseline count
        else:
            out.append(f"{n} {path}" if n is not None else path)
    body = "".join(f"{e}\n" for e in out)
    p.write_text(body, encoding="utf-8")
    print(f"prune-baseline: removed {dropped}, kept {len(out)}")
    if not out:
        p.unlink()
        print("prune-baseline: baseline empty, file removed (plain gate applies)")
    return 0


def main() -> int:
    if len(sys.argv) < 3:
        print(__doc__)
        return 2
    cmd, batch_dir = sys.argv[1], sys.argv[2]
    if cmd == "prune-baseline":
        return cmd_prune_baseline(batch_dir)
    if cmd == "plan":
        return cmd_plan(batch_dir, sys.argv[3:])
    if cmd == "apply":
        if len(sys.argv) < 4:
            print("apply needs a translations file")
            return 2
        return cmd_apply(batch_dir, sys.argv[3])
    if cmd == "status":
        return cmd_status(batch_dir)
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main())
