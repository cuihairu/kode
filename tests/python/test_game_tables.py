# -*- coding: utf-8 -*-
"""Config-table pipeline pins (DEMO-GAME-068).

The committed xlsx workbooks are the source of truth; the committed
GameTables.py module must be byte-identical to a fresh export of those
workbooks (golden lockstep), the numeric core must keep the legacy
DemoConsts values (behavior-preserving migration), and the migrated
consumption faces must read the tables (migration lockstep source pins).
"""

import importlib
import io
import os
import subprocess
import sys

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
COMMON_DIR = os.path.join(REPO_ROOT, "templates", "assets", "scripts", "common")
DATA_DIR = os.path.join(REPO_ROOT, "templates", "assets", "scripts", "data")
CONFIG_PKG = os.path.join(DATA_DIR, "config")

# DemoConsts lives in common/ (bare `import DemoConsts`). GameTables lives in
# data/config/ (the canonical config package) — reachable as the top-level
# module `config` because the engine puts data/ on sys.path (see engine
# common.cpp getComponentPythonPaths: user_scripts_path + "data"). Install
# common/ (for the bare DemoConsts import) and data/ (for `import config`).
sys.path.insert(0, COMMON_DIR)
sys.path.insert(0, DATA_DIR)


def _import_game_tables():
    return importlib.import_module("config.GameTables")


def test_exporter_check_mode_passes_against_committed_module():
    """A fresh export byte-matches the committed GameTables.py (golden lockstep)."""
    result = subprocess.run(
        [sys.executable, os.path.join(REPO_ROOT, "scripts", "export_game_tables.py"), "--check"],
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
    )
    assert result.returncode == 0, result.stdout + result.stderr


def test_exporter_is_deterministic():
    """Two in-memory exports render byte-identical output (no dict-order drift)."""
    sys.path.insert(0, os.path.join(REPO_ROOT, "scripts"))
    export_mod = importlib.import_module("export_game_tables")
    first = export_mod.build_module()
    second = export_mod.build_module()
    assert first == second


def test_game_tables_imports_clean_and_shapes_hold():
    tables = _import_game_tables()
    # keyed tables keyed by their id column, list tables are ordered catalogs;
    # GAME_GLOBAL flattens key/value rows to a scalar dict (consumers index
    # bare values; 2026-12-03 real-machine finding on the row-list shape).
    assert isinstance(tables.GAME_GLOBAL, dict)
    assert set(tables.GAME_GLOBAL) == {
        "attackRange", "avatarDamage", "attackCooldown", "levelUpStep",
        "respawnDelay", "spawnProtectSeconds", "goldPerKill", "xpPerKill",
        "dropItemId", "dropItemCount",
    }
    assert set(tables.GAME_ITEMS) == {1, 2, 3, 10, 11, 100, 101, 3001}
    assert set(tables.GAME_MONSTERS) == {1001, 1002, 1003, 1004}
    assert set(tables.GAME_MERCENARIES) == {1, 2, 3}
    assert {row["realm"] for row in tables.GAME_MERCENARIES.values()} == {1, 2}
    assert set(tables.GAME_TITLES) == {1, 2, 3}
    assert [row["goodsId"] for row in tables.GAME_MALL_GOODS] == [1, 2, 3, 4]


def _global_value(tables, key):
    assert key in tables.GAME_GLOBAL, key
    return tables.GAME_GLOBAL[key]


def test_global_numeric_core_keeps_legacy_democonsts_values():
    """The migration is behavior-preserving: every migrated value equals the
    legacy DemoConsts constant it replaced."""
    tables = _import_game_tables()
    legacy = importlib.import_module("DemoConsts")
    pairs = [
        ("attackRange", "DEMO_ATTACK_RANGE"),
        ("avatarDamage", "DEMO_AVATAR_DAMAGE"),
        ("attackCooldown", "DEMO_ATTACK_COOLDOWN"),
        ("levelUpStep", "DEMO_LEVEL_UP_STEP"),
        ("respawnDelay", "DEMO_RESPAWN_DELAY"),
        ("spawnProtectSeconds", "DEMO_SPAWN_PROTECT_SECONDS"),
        ("goldPerKill", "DEMO_GOLD_PER_KILL"),
        ("xpPerKill", "DEMO_XP_PER_KILL"),
        ("dropItemId", "DEMO_DROP_ITEM_ID"),
        ("dropItemCount", "DEMO_DROP_ITEM_COUNT"),
    ]
    for table_key, const_name in pairs:
        assert _global_value(tables, table_key) == getattr(legacy, const_name), table_key


def test_kill_settlement_face_reads_game_tables():
    """Migration lockstep: the Monster kill-reward face and the Avatar
    level-up face must read the config tables (source-level pin — the cell
    script imports KBEngine, so the pytest tree pins the face textually)."""
    monster_src = open(
        os.path.join(REPO_ROOT, "templates", "assets", "scripts", "cell", "Monster.py"),
        encoding="utf-8",
    ).read()
    assert "from config.GameTables import GAME_GLOBAL" in monster_src
    assert 'GAME_GLOBAL["goldPerKill"]' in monster_src
    assert 'GAME_GLOBAL["xpPerKill"]' in monster_src
    assert 'GAME_GLOBAL["dropItemId"]' in monster_src
    assert 'GAME_GLOBAL["dropItemCount"]' in monster_src
    assert "DEMO_GOLD_PER_KILL" not in monster_src

    avatar_src = open(
        os.path.join(REPO_ROOT, "templates", "assets", "scripts", "base", "Avatar.py"),
        encoding="utf-8",
    ).read()
    assert 'GAME_GLOBAL["xpPerKill"]' in avatar_src
    assert 'GAME_GLOBAL["levelUpStep"]' in avatar_src


def test_generated_module_has_no_xlsx_runtime_dependency():
    """The generated module is plain data (生成物入仓): no imports at all."""
    src = open(os.path.join(CONFIG_PKG, "GameTables.py"), encoding="utf-8").read()
    assert "\nimport " not in src
    assert "\nfrom " not in src
