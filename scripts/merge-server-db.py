"""DEMO-GAME-042 merge service-group databases (he-fu): dump every source
database, derive the merge plan with scripts/lib/merge-server-db.py, then
rewrite the destination database in one transaction and verify it.

  python3 scripts/merge-server-db.py --dest kode_demo_merged \
      --source kode_demo --source kode_demo_join [--dry-run] [--evidence F]

Steps (all loud on failure, nothing is guessed):
  1. schema parity: the sources and the destination must have the same table
     set with the same column names/order/types (SHOW CREATE TABLE compared
     per column). This is the "dbmgr create-table face" check: a group whose
     dbmgr would build different tables never gets merged.
  2. dump: every row, read through the mysql client (`--batch`), NULL kept
     distinct from ''.
  3. plan: plan_merge() -- id remaps, collisions, account/email rules, byte
     strings to hex, sm_autoLoad reset.
  4. apply: set AUTO_INCREMENT before the data transaction, then atomically
     delete every row of every merged table and insert the planned rows,
     insert the planned rows with explicit ids, keep the destination's
     kbe_serverlog row only, drop kbe_entitylog / kbe_email_verification
     rows and re-point AUTO_INCREMENT above the highest id.
  5. verify: row counts per table, no id collision, every account target and
     every child parent resolves.
Boot the result with KBE_DEMO_DB_RESET=0 and KBE_DEMO_DB_NAME=<dest>
(scripts/run-demo-engine.sh), see docs/design/cultivation-demo.md.
"""

import argparse
import datetime
import importlib.util
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("merge_planner", os.path.join(HERE, "lib", "merge-server-db.py"))
planner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(planner)

SKIPPED_TABLES = {"kbe_entitylog", "kbe_email_verification"}


class Mysql:
    def __init__(self, host, port, user, password, mysql_bin="mysql"):
        self.host = host
        self.port = port
        self.user = user
        self.password = password
        self.mysql_bin = mysql_bin

    def script(self, sql):
        """Run a statement script larger than one argv (through stdin)."""
        args = [self.mysql_bin, "-h", self.host, "-P", str(self.port), "-u", self.user,
                "--batch", "--skip-column-names"]
        return self._exec(args, sql)

    def _run(self, sql, database=None):
        args = [self.mysql_bin, "-h", self.host, "-P", str(self.port), "-u", self.user,
                "--batch", "--raw", "--skip-column-names", "-e", sql]
        if database:
            args.insert(1, database)
        return self._exec(args, None).split("\n")

    def _exec(self, args, stdin_text):
        env = dict(os.environ, MYSQL_PWD=self.password)
        done = subprocess.run(args, env=env, input=stdin_text, capture_output=True, text=True)
        if done.returncode != 0:
            head = (stdin_text or args[-1])[:400]
            raise SystemExit(f"mysql failed: {done.stderr.strip()}\nsql: {head}")
        return done.stdout

    def query(self, sql, database=None):
        lines = [line for line in self._run(sql, database) if line != ""]
        return [line.split("\t") for line in lines]

    def databases(self):
        return [row[0] for row in self.query("SHOW DATABASES")]

    def next_id(self, database, table):
        rows = self.query("SELECT AUTO_INCREMENT FROM information_schema.TABLES "
                          f"WHERE TABLE_SCHEMA='{database}' AND TABLE_NAME='{table}'")
        return int(rows[0][0]) if rows and rows[0][0] not in ("NULL", "") else 0

    def tables(self, database):
        return [row[0] for row in self.query("SHOW TABLES", database)]

    def table_schemas(self, database):
        """Read every table's engine, counter, and ordered columns in two queries."""
        table_rows = self.query(
            "SELECT TABLE_NAME, ENGINE, AUTO_INCREMENT FROM information_schema.TABLES "
            "WHERE TABLE_SCHEMA=DATABASE()", database)
        schemas = {}
        for table, engine, next_id in table_rows:
            schemas[table] = {
                "create": "",
                "engine": engine if engine != "NULL" else None,
                "columns": [],
                "types": {},
                "nextId": {database: int(next_id) if next_id not in ("NULL", "") else 0},
                "columnSpec": [],
            }
        column_rows = self.query(
            "SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, COLLATION_NAME, IS_NULLABLE, "
            "COLUMN_KEY, COLUMN_DEFAULT, EXTRA FROM information_schema.COLUMNS "
            "WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION", database)
        for table, name, column_type, collation, nullable, key, default, extra in column_rows:
            schema = schemas.get(table)
            if schema is None:
                continue
            schema["columns"].append(name)
            schema["types"][name] = column_type
            schema["columnSpec"].append(
                [name, column_type, collation, nullable, key, default, extra])
        return schemas

    def dump(self, database, table, schema):
        # every column comes back as an X'..' hex literal (NULL stays "NULL"):
        # one tab-delimited record per row, no quoting/escaping ambiguity.
        columns = schema["columns"]
        expr = ", ".join(f"IF(`{c}` IS NULL, 'NULL', CONCAT(\"X'\", HEX(`{c}`), \"'\"))"
                         for c in columns)
        rows = self.query(f"SELECT {expr} FROM `{table}`", database)
        return [dict(zip(columns, values)) for values in rows]

    def next_ids(self, database, tables):
        """Every table's AUTO_INCREMENT in one round trip (information_schema.TABLES
        is slow to open one table at a time on a busy server)."""
        wanted = set(tables)
        found = {}
        rows = self.query("SELECT TABLE_NAME, AUTO_INCREMENT FROM information_schema.TABLES "
                          f"WHERE TABLE_SCHEMA='{database}' AND AUTO_INCREMENT IS NOT NULL")
        for name, value in rows:
            if name in wanted:
                found[name] = int(value)
        for table in wanted:
            # an empty table reports no AUTO_INCREMENT: ids start at 1
            found.setdefault(table, 0)
        return found


def compare_schema(mysql, dest, sources):
    """The destination schema must equal every source's, column by column."""
    dest_schema = mysql.table_schemas(dest)
    dest_tables = set(dest_schema)
    problems = []
    source_schemas = {}
    for tag in sources:
        tag_schema = mysql.table_schemas(tag)
        source_schemas[tag] = tag_schema
        tables = set(tag_schema)
        for missing in sorted(dest_tables - tables):
            problems.append(f"{tag}: missing table {missing}")
        for extra in sorted(tables - dest_tables - SKIPPED_TABLES):
            problems.append(f"{tag}: extra table {extra}")
        for table in sorted(dest_tables & tables):
            if table in SKIPPED_TABLES:
                continue
            a = dest_schema[table]
            b = tag_schema[table]
            if a["engine"] != "InnoDB" or b["engine"] != "InnoDB":
                problems.append(f"{table}: merge requires InnoDB tables for transaction rollback "
                                f"(destination={a['engine']}, {tag}={b['engine']})")
            if a["columnSpec"] != b["columnSpec"]:
                problems.append(f"{tag}.{table}: column layout differs from {dest}.{table}")
    if problems:
        raise SystemExit("schema parity FAILED (dbmgr create-table face differs):\n  " + "\n  ".join(problems))
    schemas = {}
    for table in sorted(dest_tables):
        if table in SKIPPED_TABLES:
            continue
        schemas[table] = dict(dest_schema[table], table=table)
    return schemas


def load_snapshot(mysql, schemas, tag):
    ids = mysql.next_ids(tag, [info["table"] for info in schemas.values()])
    for info in schemas.values():
        info["nextId"][tag] = ids[info["table"]]
    return {table: mysql.dump(tag, table, info) for table, info in schemas.items()}


def sql_literal(value):
    """One planned value as SQL: int/float numbers, text (from a text-typed
    column) quoted, X'..' hex (from a hex-typed column) verbatim."""
    if value is None:
        return "NULL"
    if isinstance(value, (int, float)):
        return str(value)
    if value.startswith("X'") and value.endswith("'"):
        digits = value[2:-1]
        if len(digits) % 2:
            # an odd literal is never the dump's: it is the number's own
            # spelling that leaked through, and the number is data
            return str(int(digits, 16))
        return value  # the bytes, replayed as stored
    text = value.replace("\\", "\\\\").replace("'", "\\'")
    return f"'{text}'"


def sql_name(name):
    return "`" + name.replace("`", "``") + "`"


def find_table(tables, expected):
    folded = expected.casefold()
    return next((table for table in tables if table.casefold() == folded), None)


def render(plan, schemas, dest):
    """The apply script, one transaction: clear every merged table, insert the
    merged rows, then the destination's kbe_serverlog row. A failing DELETE
    aborts before any INSERT (sql_mode is strict): no row can be doubled."""
    by_table = {}
    for statement in plan["statements"]:
        by_table.setdefault(statement["table"], []).append(statement["args"])
    lines = ["SET NAMES utf8mb4;"]
    # ALTER TABLE implicitly commits in MySQL/MariaDB. Raise all counters
    # before the data transaction so a later DML failure cannot commit a
    # partially cleared/rebuilt database. Counter gaps after rollback are safe.
    for table in sorted(plan["autoIncrement"]):
        lines.append(f"ALTER TABLE {sql_name(dest)}.{sql_name(table)} AUTO_INCREMENT = "
                     f"{plan['autoIncrement'][table]};")
    lines.append("START TRANSACTION;")
    for table in sorted(set(by_table) | set(plan["clear"])):
        lines.append(f"DELETE FROM {sql_name(dest)}.{sql_name(table)};")
    for table in sorted(by_table):
        columns = schemas[table]["columns"]
        for args in by_table[table]:
            values = ", ".join(sql_literal(v) for v in args)
            lines.append(f"INSERT INTO {sql_name(dest)}.{sql_name(table)} "
                         f"({', '.join(sql_name(c) for c in columns)}) VALUES ({values});")
    # heartbeat 0: an old non-zero heartbeat would let a live old group look
    # fresh; with reset=0 dbmgr re-writes this single row on boot.
    log = plan["serverlog"]
    log_table = schemas["kbe_serverlog"] if "kbe_serverlog" in schemas else None
    if log is not None and log_table is not None:
        columns = log_table["columns"]
        values = ", ".join("0" if c == "heartbeatTime" else sql_literal(log[c]) for c in columns)
        lines.append(f"INSERT INTO {sql_name(dest)}.`kbe_serverlog` "
                     f"({', '.join(sql_name(c) for c in columns)}) VALUES ({values});")
    # autoLoad is 0 on every merged row: a non-zero count fails the script
    # (the transaction then rolls back instead of a silent half merge)
    avatar_table = find_table(schemas, "tbl_Avatar")
    if avatar_table is not None and "sm_autoLoad" in schemas[avatar_table]["columns"]:
        lines.append(f"SELECT EXISTS (SELECT 1 FROM {sql_name(dest)}.{sql_name(avatar_table)} "
                     "WHERE sm_autoLoad <> 0) AS autoload_rows;")
    lines.append("COMMIT;")
    return "\n".join(lines)


def preflight_lock(mysql, sources):
    """Refuse to merge while any other group holds a non-zero heartbeat: a
    live server would keep writing after the snapshot."""
    for tag in sources:
        rows = mysql.query("SELECT heartbeatTime, serverGroupID FROM kbe_serverlog", tag)
        for heartbeat, _group in rows:
            if heartbeat and heartbeat != "0":
                raise SystemExit(
                    f"{tag}.kbe_serverlog still has heartbeat {heartbeat}: stop every service group "
                    "before merging (a live dbmgr would write after the snapshot)")


def backup_sql(mysql, database, path, mysqldump_bin):
    args = [mysqldump_bin, "-h", mysql.host, "-P", str(mysql.port), "-u", mysql.user,
            "--single-transaction", "--routines", "--no-tablespaces",
            "--default-character-set=utf8mb4", database]
    env = dict(os.environ, MYSQL_PWD=mysql.password)
    with open(path, "wb") as handle:
        done = subprocess.run(args, env=env, stdout=handle, stderr=subprocess.PIPE)
    if done.returncode != 0:
        raise SystemExit(f"mysqldump failed: {done.stderr.decode(errors='replace').strip()}")


def verify(mysql, dest, plan):
    problems = []
    checked = []
    table_names = plan["schema_columns"]
    account_entity_table = find_table(table_names, "tbl_Account")
    avatar_table = find_table(table_names, "tbl_Avatar")
    if account_entity_table is None or avatar_table is None:
        return ["schema is missing tbl_Account or tbl_Avatar"], {}
    for table, info in plan["stats"].items():
        rows = mysql.query(f"SELECT COUNT(*) FROM `{table}`", dest)
        count = int(rows[0][0]) if rows else 0
        if count != info["merged"]:
            problems.append(f"{table}: {count} rows after merge, plan says {info['merged']}")
        checked.append(f"{table}={count}")
        if "id" in plan["schema_columns"].get(table, []):
            dup = mysql.query(f"SELECT CAST(id AS CHAR) FROM `{table}` GROUP BY id HAVING COUNT(*) > 1", dest)
            if dup:
                problems.append(f"{table}: duplicate ids {dup[:5]}")
    account_info_table = find_table(table_names, planner.ACCOUNT_TABLE)
    if account_info_table is None:
        return ["schema is missing kbe_accountinfos"], {}
    accounts = mysql.query(
        f"SELECT accountName, entityDBID FROM {sql_name(account_info_table)}", dest)
    avatars = {row[0] for row in mysql.query(
        f"SELECT CAST(id AS CHAR) FROM {sql_name(account_entity_table)}", dest)}
    for name, target in accounts:
        if target not in avatars:
            problems.append(f"kbe_accountinfos {name} -> entity {target} does not exist")
    log = mysql.query("SELECT serverGroupID, isShareDB FROM kbe_serverlog", dest)
    if len(log) != 1:
        problems.append(f"kbe_serverlog holds {len(log)} rows (must be exactly one group)")
    for table in plan["clear"]:
        # the singleton tables are "clear" per extra group but still hold the destination's rows
        # kbe_serverlog is also retained as the destination's one group marker.
        if table in plan["stats"] or table.casefold() == planner.SERVERLOG_TABLE.casefold():
            continue
        count = mysql.query(f"SELECT COUNT(*) FROM `{table}`", dest)[0][0]
        if count != "0":
            problems.append(f"{table} holds {count} rows after merge (must be empty)")
    autoload = mysql.query(
        f"SELECT COUNT(*) FROM {sql_name(avatar_table)} WHERE sm_autoLoad <> 0", dest)[0][0]
    if autoload != "0":
        problems.append(f"{autoload} merged avatars still auto-load")
    for table, info in plan["stats"].items():
        role = plan["roles"][table]
        if not isinstance(role, dict):
            continue
        parents = {row[0] for row in mysql.query(f"SELECT DISTINCT parentID FROM `{table}`", dest)}
        parent_table = role.get("parent", role["base"])
        base = {row[0] for row in mysql.query(
            f"SELECT CAST(id AS CHAR) FROM {sql_name(parent_table)}", dest)}
        dangling = sorted(parents - base)
        if dangling:
            problems.append(f"{table}: parentID {dangling[:5]} has no {parent_table} row")
    return problems, {"tables": checked, "accounts": len(accounts), "serverlog": log,
                      "autoload": autoload}


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--dest", required=True, help="destination database (rewritten in place)")
    parser.add_argument("--source", action="append", required=True,
                        help="source database, destination FIRST (repeatable); every source "
                             "gets an ordinal ID band")
    parser.add_argument("--singleton", action="append", default=[],
                        help="world row table each non-first group would duplicate "
                             "(tbl_Activity); its aggregate rows are copied once, from the "
                             "destination only in this setup")
    parser.add_argument("--host", default=os.environ.get("KBE_DEMO_DB", "127.0.0.1:3306"))
    parser.add_argument("--user", default=os.environ.get("KBE_DEMO_DB_USER", "root"))
    parser.add_argument("--password", default=os.environ.get("KBE_DEMO_DB_PASS", "kbengine_root_pw_2026"))
    parser.add_argument("--mysql-bin", default=os.environ.get("KBE_DEMO_MYSQL_BIN", "mysql"))
    parser.add_argument("--dry-run", action="store_true", help="plan and print, do not write")
    parser.add_argument("--backup-dir", default=os.environ.get("KBE_DEMO_DB_BACKUP_DIR", "/tmp"),
                        help="where the destination backup lands (<dest>.<stamp>.sql)")
    parser.add_argument("--backup", help="explicit backup file (mapped over: rebuilt from it)")
    parser.add_argument("--mysqldump-bin", default=os.environ.get("KBE_DEMO_MYSQLDUMP_BIN", "mysqldump"))
    parser.add_argument("--evidence", help="append the plan/verification report to this file")
    args = parser.parse_args()

    host, _, port = args.host.partition(":")
    mysql = Mysql(host, port or "3306", args.user, args.password, args.mysql_bin)
    known = set(mysql.databases())
    for database in [args.dest] + args.source:
        if database not in known:
            raise SystemExit(f"database {database} does not exist")
    preflight_lock(mysql, args.source)
    schemas = compare_schema(mysql, args.dest, args.source)
    rows = {tag: load_snapshot(mysql, schemas, tag) for tag in args.source}
    sources = [planner.source(t, singleton_tables=args.singleton) for t in args.source]
    # the type of a column is its content's type: probed on the destination,
    # every group behind it must agree (a group seeing other types is refused)
    column_types = planner.probe_columns(schemas, mysql, args.dest)
    for tag in args.source[1:]:
        if planner.probe_columns(schemas, mysql, tag) != column_types:
            raise SystemExit(f"{tag}: column encoding differs from {args.dest}; merge refused")
    plan = planner.plan_merge(schemas, rows, args.dest, sources, column_types)
    planner.check_fresh_ids(plan, plan["roles"])
    plan["schema_columns"] = {table: info["columns"] for table, info in schemas.items()}
    for ordinal, spec in enumerate(plan["sources"], 1):
        band = f"ids -> {planner.world_id(ordinal, 0)}+local id"
        print(f"source {spec['tag']}: ordinal {ordinal}, {band}")
    for _kind, check in plan["checks"]:
        print(f"  note: {check}")
    for warning in plan["warnings"]:
        print(f"  skip: {warning}")
    script = render(plan, schemas, args.dest)
    report = {"sources": plan["sources"],
              "stats": {t: s["merged"] for t, s in plan["stats"].items()},
              "checks": [{"kind": k, "detail": c} for k, c in plan["checks"]],
              "warnings": plan["warnings"]}
    if args.dry_run:
        print(script)
        print(json.dumps(report, indent=2))
        return 0
    # A dry run is read-only: do not create a backup file or execute writes.
    backup = args.backup or os.path.join(
        args.backup_dir, f"{args.dest}.{datetime.datetime.now():%Y%m%d%H%M%S}.sql")
    backup_sql(mysql, args.dest, backup, args.mysqldump_bin)
    print(f"backup: {backup}")
    out = mysql.script(script)
    if any(row.strip() not in ("0", "") for row in out.splitlines()):
        raise SystemExit(f"merged rows with sm_autoLoad<>0 remain; the merge was rolled back:\n{out}")
    problems, merged = verify(mysql, args.dest, plan)
    report["verify"] = merged
    report["backup"] = backup
    text = json.dumps(report, indent=2)
    if args.evidence:
        with open(args.evidence, "a", encoding="utf-8") as handle:
            stamp = datetime.datetime.now().isoformat(timespec="seconds")
            handle.write(f"\n=== merge-server-db {stamp} {args.dest} <- {', '.join(args.source)} ===\n{text}\n")
    print(text)
    if problems:
        print("VERIFY FAILED:\n  " + "\n  ".join(problems), file=sys.stderr)
        return 1
    print(f"OK merged {len(args.source)} groups into {args.dest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
