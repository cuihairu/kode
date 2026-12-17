#!/usr/bin/env python3
"""Regenerate or verify the legacy demo fixture from template + training overlay."""

from __future__ import annotations

import argparse
import re
from pathlib import Path
import shutil
import sys


REPO_ROOT = Path(__file__).resolve().parents[1]
TEMPLATE_ROOT = (REPO_ROOT / "templates" / "assets").resolve()
OVERLAY_ROOT = (REPO_ROOT / "tests" / "fixtures" / "kbengine-demo-training-assets").resolve()
OUTPUT_ROOT = (REPO_ROOT / "tests" / "fixtures" / "kbengine-demo-assets").resolve()
FRAGMENT_NAME = "entities.fragment.xml"


def collect_files(root: Path, *, exclude: set[str] | None = None) -> dict[str, bytes]:
    excluded = exclude or set()
    return {
        path.relative_to(root).as_posix(): path.read_bytes()
        for path in root.rglob("*")
        if path.is_file()
        and "__pycache__" not in path.relative_to(root).parts
        and path.suffix != ".pyc"
        and path.relative_to(root).as_posix() not in excluded
    }


def generated_files() -> dict[str, bytes]:
    files = collect_files(TEMPLATE_ROOT)
    overlay = collect_files(OVERLAY_ROOT, exclude={FRAGMENT_NAME})
    duplicates = files.keys() & overlay.keys()
    if duplicates:
        raise ValueError(f"training overlay shadows template files: {sorted(duplicates)}")
    files.update(overlay)

    entities_path = "scripts/entities.xml"
    entities = files[entities_path].decode("utf-8")
    fragment = (OVERLAY_ROOT / FRAGMENT_NAME).read_text(encoding="utf-8")
    missing: list[str] = []
    for line in fragment.splitlines():
        match = re.search(r"<([A-Za-z_][A-Za-z0-9_]*)\b", line)
        if match and not re.search(rf"<{match.group(1)}(?:\s|>)", entities):
            missing.append(line)
    if missing:
        if "</root>" not in entities:
            raise ValueError("template scripts/entities.xml has no closing root element")
        eol = "\r\n" if "\r\n" in entities else "\n"
        entities = entities.replace("</root>", eol.join(missing) + eol + "</root>")
        files[entities_path] = entities.encode("utf-8")
    return files


def check(files: dict[str, bytes]) -> bool:
    actual = collect_files(OUTPUT_ROOT)
    expected_names = set(files)
    actual_names = set(actual)
    stale = sorted(actual_names - expected_names)
    missing = sorted(expected_names - actual_names)
    changed = sorted(name for name in expected_names & actual_names if files[name] != actual[name])
    if not (stale or missing or changed):
        print(f"demo fixture is synchronized ({len(files)} files)")
        return True
    for label, names in (("stale", stale), ("missing", missing), ("changed", changed)):
        for name in names:
            print(f"{label}: {name}", file=sys.stderr)
    return False


def sync(files: dict[str, bytes]) -> None:
    # Guard writes to the one intended generated directory before pruning files.
    expected_root = (REPO_ROOT / "tests" / "fixtures" / "kbengine-demo-assets").resolve()
    if OUTPUT_ROOT != expected_root or OUTPUT_ROOT.parent != (REPO_ROOT / "tests" / "fixtures").resolve():
        raise RuntimeError(f"refusing to write outside the demo fixture: {OUTPUT_ROOT}")
    OUTPUT_ROOT.mkdir(parents=True, exist_ok=True)
    for path in list(OUTPUT_ROOT.rglob("*")):
        if path.is_dir() and path.name == "__pycache__":
            shutil.rmtree(path)
        elif path.is_file() and path.suffix == ".pyc":
            path.unlink()
    actual = collect_files(OUTPUT_ROOT)
    for name in actual.keys() - files.keys():
        (OUTPUT_ROOT / name).unlink()
    for name, content in files.items():
        destination = OUTPUT_ROOT / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        if not destination.exists() or destination.read_bytes() != content:
            destination.write_bytes(content)
    for directory in sorted((p for p in OUTPUT_ROOT.rglob("*") if p.is_dir()), key=lambda p: len(p.parts), reverse=True):
        if not any(directory.iterdir()):
            directory.rmdir()
    print(f"generated demo fixture ({len(files)} files)")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail if the generated fixture is stale")
    args = parser.parse_args()
    files = generated_files()
    if args.check:
        return 0 if check(files) else 1
    sync(files)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
