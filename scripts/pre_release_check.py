#!/usr/bin/env python3
"""Pre-release version identity gate.

Run this before tagging/publishing a release:

    python scripts/pre_release_check.py            # checks package.json version
    python scripts/pre_release_check.py 0.2.3      # also asserts the version

Checks that every version-bearing surface agrees on one number:
  1. package.json version (the publish.yml source of truth)
  2. Cargo.toml workspace.package.version
  3. Cargo.lock kode-* crate versions
  4. git tag v<version> exists, points at the bump commit, and that
     commit's package.json carries <version> (publish.yml checks out the tag)
  5. local tag == origin tag (unless --offline)
  6. README.md / README.zh.md marketplace badge + versioning section
  7. docs workflow examples (kode-mcp-enablement, en/zh)
  8. working tree clean, HEAD pushed to origin/main

WARN (does not fail the gate): CHANGELOG.md has no section for the version
(0.2.x releases have historically shipped without changelog entries).

Exit code: 0 = all gates pass, 1 = at least one FAIL.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

FAILS: list[str] = []
WARNS: list[str] = []


def fail(msg: str) -> None:
    FAILS.append(msg)


def warn(msg: str) -> None:
    WARNS.append(msg)


def run(*args: str, check: bool = True) -> str:
    proc = subprocess.run(
        args, cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace"
    )
    if check and proc.returncode != 0:
        raise RuntimeError(f"{args} failed: {proc.stderr.strip() or proc.stdout.strip()}")
    return proc.stdout.strip()


def read(path: str) -> str:
    return (ROOT / path).read_text(encoding="utf-8")


def package_version() -> str:
    data = json.loads(read("package.json"))
    return data["version"]


def check_cargo(version: str) -> None:
    m = re.search(r"\[workspace\.package\][^\[]*?version\s*=\s*\"([^\"]+)\"", read("Cargo.toml"))
    if not m:
        fail("Cargo.toml: [workspace.package] version not found")
    elif m.group(1) != version:
        fail(f"Cargo.toml workspace version {m.group(1)} != {version}")

    lock = read("Cargo.lock")
    for name, ver in re.findall(r'name = "(kode[^"]*)"\nversion = "([^"]+)"', lock):
        if ver != version:
            fail(f"Cargo.lock {name}: {ver} != {version}")


def check_tag(version: str, offline: bool) -> None:
    tag = f"v{version}"
    tags = run("git", "tag", "-l", tag, check=False).splitlines()
    if tag not in tags:
        fail(f"tag {tag} missing (create it on the version-bump commit, then push)")
        return

    # package.json as recorded on the tag itself -- publish.yml validates this.
    try:
        tagged_pkg = run("git", "show", f"{tag}:package.json")
        tagged_ver = json.loads(tagged_pkg)["version"]
        if tagged_ver != version:
            fail(f"tag {tag} points at package.json {tagged_ver} != {version} (retag the bump commit)")
    except (RuntimeError, json.JSONDecodeError) as exc:
        fail(f"cannot read package.json on tag {tag}: {exc}")

    head = run("git", "rev-parse", "HEAD")
    tag_commit = run("git", "rev-list", "-n", "1", tag)
    if tag_commit != head:
        warn(f"tag {tag} is not on HEAD ({tag_commit[:8]} vs {head[:8]})")

    if not offline:
        remote = run(
            "git", "ls-remote", "origin", f"refs/tags/{tag}", check=False
        ).split()
        if not remote:
            fail(f"tag {tag} not pushed to origin")
        elif remote[0] != tag_commit:
            fail(f"origin tag {tag} = {remote[0][:8]} != local {tag_commit[:8]} (push --force the retag)")


def check_readme(version: str) -> None:
    for path in ("README.md", "README.zh.md"):
        text = read(path)
        if f"marketplace-v{version}-blue" not in text:
            fail(f"{path}: marketplace badge is not v{version}")
        if f"v{version}" not in text:
            fail(f"{path}: versioning section does not mention v{version}")


def check_docs_examples(version: str) -> None:
    for path in (
        "docs/guide/kode-mcp-enablement.md",
        "docs/zh/guide/kode-mcp-enablement.md",
    ):
        for example in re.findall(r"version:\s+(\d+\.\d+\.\d+)", read(path)):
            if example != version:
                fail(f"{path}: workflow example version {example} != {version}")


def check_changelog(version: str) -> None:
    if not re.search(rf"^## \[{re.escape(version)}\]", read("CHANGELOG.md"), re.M):
        warn(f"CHANGELOG.md has no [{version}] section (known 0.2.x debt)")


def check_git_state() -> None:
    dirty = run("git", "status", "--porcelain")
    if dirty:
        fail("working tree not clean:\n" + dirty)

    branch = run("git", "rev-parse", "--abbrev-ref", "HEAD")
    if branch == "HEAD":
        warn("detached HEAD")
        return
    counts = run("git", "rev-list", "--left-right", "--count", f"origin/{branch}...HEAD", check=False)
    if counts:
        behind, ahead = counts.split()
        if behind != "0":
            fail(f"HEAD is behind origin/{branch} by {behind} commit(s) -- pull first")
        if ahead != "0":
            warn(f"HEAD is ahead of origin/{branch} by {ahead} commit(s) -- push before tagging")


def main() -> int:
    parser = argparse.ArgumentParser(description="Pre-release version identity gate")
    parser.add_argument("version", nargs="?", help="expected version (default: package.json)")
    parser.add_argument("--offline", action="store_true", help="skip network (origin) checks")
    args = parser.parse_args()

    version = package_version()
    if args.version and args.version.lstrip("v") != version:
        fail(f"requested {args.version} != package.json {version}")

    check_cargo(version)
    check_tag(version, args.offline)
    check_readme(version)
    check_docs_examples(version)
    check_changelog(version)
    check_git_state()

    for msg in WARNS:
        print(f"WARN  {msg}")
    for msg in FAILS:
        print(f"FAIL  {msg}")

    if FAILS:
        print(f"\npre-release check FAILED: {len(FAILS)} error(s), {len(WARNS)} warning(s)")
        return 1
    print(f"\npre-release check PASSED for v{version} ({len(WARNS)} warning(s))")
    return 0


if __name__ == "__main__":
    sys.exit(main())
