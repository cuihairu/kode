#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Export the demo config-table workbooks to a Python module (DEMO-GAME-068).

Source of truth: templates/assets/config_tables/*.xlsx (one sheet per book,
header row = column names). Output: templates/assets/scripts/data/config/GameTables.py
— a plain-data Python module in the canonical config package, with no xlsx
dependency at runtime. The generated file is committed to the repository; hand
edits to it are overwritten by the next export.

Usage:
    python3 scripts/export_game_tables.py            # regenerate
    python3 scripts/export_game_tables.py --check    # byte-compare, exit 1 on drift

Determinism contract (pinned by tests/python/test_game_tables.py): dict keys
are emitted sorted, row order follows the sheet order, values render through
repr(), and the banner/section order is fixed — the same workbooks always
produce byte-identical output.
"""

import argparse
import io
import os
import sys

try:
    import openpyxl
except ImportError:  # pragma: no cover - dev-machine dependency only
    print("export_game_tables: openpyxl is required (pip install openpyxl)", file=sys.stderr)
    sys.exit(2)

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
CONFIG_DIR = os.path.join(REPO_ROOT, "templates", "assets", "config_tables")
OUT_PATH = os.path.join(REPO_ROOT, "templates", "assets", "scripts", "data", "config", "GameTables.py")

BANNER = (
    "# -*- coding: utf-8 -*-\n"
    '"""Generated game tables (DEMO-GAME-068). DO NOT hand-edit.\n'
    "\n"
    "Source of truth: templates/assets/config_tables/*.xlsx. Regenerate with:\n"
    "    python3 scripts/export_game_tables.py\n"
    '"""\n'
)

# (xlsx file name, sheet name, GAME_* constant name, key column or mode)
# Modes: "key/value" renders a scalar {key: value} dict (consumers index
# bare values); an id column renders {id: row-dict}; None renders an
# ordered list of row-dicts.
TABLES = [
    ("global.xlsx", "global", "GAME_GLOBAL", "key/value"),
    ("items.xlsx", "items", "GAME_ITEMS", "itemId"),
    ("monsters.xlsx", "monsters", "GAME_MONSTERS", "monsterId"),
    ("mercenaries.xlsx", "mercenaries", "GAME_MERCENARIES", "mercId"),
    ("titles.xlsx", "titles", "GAME_TITLES", "titleId"),
    ("mall.xlsx", "mall", "GAME_MALL_GOODS", None),
]


def render_value(value):
    """Stable literal rendering: numbers keep their xlsx type, strings get repr."""
    if isinstance(value, str):
        return repr(value)
    return repr(value)


def render_table(const_name, key_column, headers, rows):
    """One GAME_* assignment; keyed tables sort by the key column."""
    lines = []
    header_keys = ["%s: " % render_value(h) for h in headers]
    if key_column == "key/value":
        # key/value sheets flatten to a scalar dict (2026-12-03 real-machine
        # finding: the row-list shape broke GAME_GLOBAL["goldPerKill"] in the
        # engine; consumers index bare values). The note column stays in the
        # workbook and does not reach the module.
        key_i, value_i = headers.index("key"), headers.index("value")
        scalars = {row[key_i]: row[value_i] for row in rows}
        lines.append("%s = {" % const_name)
        for key in sorted(scalars, key=repr):
            lines.append("    %s: %s," % (render_value(key), render_value(scalars[key])))
        lines.append("}")
    elif key_column is None:
        lines.append("%s = [" % const_name)
        for row in rows:
            record = ", ".join(k + render_value(v) for k, v in zip(header_keys, row))
            lines.append("    {%s}," % record)
        lines.append("]")
    else:
        keyed = {row[headers.index(key_column)]: row for row in rows}
        lines.append("%s = {" % const_name)
        for key in sorted(keyed):
            record = ", ".join(k + render_value(v) for k, v in zip(header_keys, keyed[key]))
            lines.append("    %s: {%s}," % (render_value(key), record))
        lines.append("}")
    return lines


def load_workbook_rows(path, sheet_name):
    book = openpyxl.load_workbook(path, read_only=True, data_only=True)
    try:
        sheet = book[sheet_name]
        rows = list(sheet.iter_rows(values_only=True))
    finally:
        book.close()
    if not rows:
        raise SystemExit("export_game_tables: empty sheet %s in %s" % (sheet_name, path))
    headers = [str(cell) for cell in rows[0]]
    data = []
    for raw in rows[1:]:
        if all(cell is None for cell in raw):
            continue
        data.append(list(raw))
    return headers, data


def build_module():
    out = io.StringIO()
    out.write(BANNER)
    out.write("\n")
    for file_name, sheet_name, const_name, key_column in TABLES:
        path = os.path.join(CONFIG_DIR, file_name)
        headers, rows = load_workbook_rows(path, sheet_name)
        out.write("# %s, sheet \"%s\"\n" % (file_name, sheet_name))
        for line in render_table(const_name, key_column, headers, rows):
            out.write(line + "\n")
        out.write("\n")
    return out.getvalue()


def main():
    parser = argparse.ArgumentParser(description="Export config-table xlsx to GameTables.py")
    parser.add_argument("--check", action="store_true", help="verify the committed module is up to date")
    args = parser.parse_args()

    content = build_module()
    if args.check:
        with open(OUT_PATH, "r", encoding="utf-8") as handle:
            committed = handle.read()
        if committed != content:
            print(
                "export_game_tables: --check drift — committed GameTables.py differs "
                "from the xlsx sources; run scripts/export_game_tables.py",
                file=sys.stderr,
            )
            sys.exit(1)
        print("export_game_tables: check ok")
        return
    with open(OUT_PATH, "w", encoding="utf-8") as handle:
        handle.write(content)
    print("export_game_tables: wrote %s" % os.path.relpath(OUT_PATH, REPO_ROOT))


if __name__ == "__main__":
    main()
