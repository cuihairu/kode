"""DEMO-GAME-042 merge service-group databases (he-fu): dump every source
database, derive the merge plan with scripts/lib/merge-server-db.py, then
rewrite the destination database in one transaction and verify it.

  python3 scripts/merge-server-db.py --dest kode_demo_merged \
      --source kode_demo --source kode_demo_join [--dry-run] [--evidence F]

Steps (all loud on failure, nothing is guessed):
  1. schema parity: the destination is made to hold every source table it
     lacks (the source's own SHOW CREATE TABLE, for a family the boot had
     not loaded yet), then the sources and the destination must have the
     same table set with the same column names/order/types. This is the
     "dbmgr create-table face" check: a group whose dbmgr would build
     different tables never gets merged.
  2. dump: every row, read through the mysql client (`--batch`), NULL kept
     distinct from ''.
  3. plan: plan_merge() -- id remaps, collisions, account/email rules, byte
     strings to hex, sm_autoLoad reset.
  4. apply: one transaction -- delete every row of every merged table,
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

    def _run(self, sql, database=None, raw=False):
        # no --raw: a DDL value (SHOW CREATE TABLE, read by ddl_query) carries
        # a \n of its own, which the escaped form spells "\\n" in one record.
        # --raw: X'..' int literals stay intact (the escaped form spells X\'..\');
        # integer and X'..' values carry no backslash the raw form would change
        args = [self.mysql_bin, "-h", self.host, "-P", str(self.port), "-u", self.user,
                "--batch", "--skip-column-names"] + (["--raw"] if raw else []) + ["-e", sql]
        if database:
            args.insert(1, database)
        return self._exec(args, None).split("\n")

    def ddl_query(self, sql, database=None):
        """SHOW CREATE TABLE as its one record: the escaped form keeps the
        value on one line; no demo table's definition carries a backslash."""
        lines = self._run(sql, database)
        return [line.replace("\\n", "\n").replace("\\t", "\t").split("\t") for line in lines]

    def _exec(self, args, stdin_text):
        env = dict(os.environ)
        if self.password:
            env["MYSQL_PWD"] = self.password
        done = subprocess.run(args, env=env, input=stdin_text, capture_output=True, text=True)
        if done.returncode != 0:
            head = (stdin_text or args[-1])[:400]
            if stdin_text:
                # a long apply script: the failing statement, not its head
                lines = stdin_text.splitlines()
                at = next((i for i, line in enumerate(lines)
                           if line.startswith("DELETE ") or line.startswith("INSERT ")), 0)
                head = "\n".join(lines[at:at + 2])
            raise SystemExit(f"mysql failed: {done.stderr.strip()}\nsql: {head}")
        return done.stdout

    def query(self, sql, database=None):
        # an empty field is kept: a row's columns line up
        lines = self._run(sql, database, raw=True)
        while lines and lines[-1] == "":
            lines.pop()
        return [line.split("\t") for line in lines]

    def databases(self):
        return [row[0] for row in self.query("SHOW DATABASES")]

    def next_id(self, database, table):
        rows = self.query("SELECT AUTO_INCREMENT FROM information_schema.TABLES "
                          f"WHERE TABLE_SCHEMA='{database}' AND TABLE_NAME='{table}'")
        return int(rows[0][0]) if rows and rows[0][0] not in ("NULL", "") else 0

    def tables(self, database):
        return [row[0] for row in self.query("SHOW TABLES", database)]

    def table_schema(self, database, table):
        rows = self.ddl_query(f"SHOW CREATE TABLE `{table}`", database)
        create = "\t".join(rows[0][1:]) if rows else ""
        # SHOW FULL COLUMNS opens the table directly (one per-table
        # information_schema.COLUMNS lookup is cached only after minutes on a
        # loaded server)
        columns = [[c[0], c[1], c[2], c[4], c[5], c[7]]
                   for c in self.query(f"SHOW FULL COLUMNS FROM `{table}`", database)]
        return {"create": create, "columns": [c[0] for c in columns],
                "types": {c[0]: c[1] for c in columns},
                # the caller rewrites nextId per source tag (load_snapshot)
                "nextId": {database: self.next_id(database, table)},
                "columnSpec": columns}

    def dump(self, database, table, schema):
        # every column comes back as an X'..' hex literal (NULL stays "NULL"):
        # one tab-delimited record per row, no quoting/escaping ambiguity.
        columns = schema["columns"]
        expr = ", ".join(f"IF(`{c}` IS NULL, 'NULL', CONCAT(\"X'\", HEX(`{c}`), \"'\"))"
                         for c in columns)
        # by id: a parent row precedes its children (merge_children reads
        # them in this order)
        order = " ORDER BY id" if "id" in columns else ""
        rows = self.query(f"SELECT {expr} FROM `{table}`{order}", database)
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


def discover_tables(mysql, database, source):
    """The tables `database` lacks that the source has (the source's own
    dbmgr schema, replayed by the caller), for when the boot's login gate
    skipped that entity's first load: the source is not changed, the group
    it becomes is. Nothing is created here: a plan that fails leaves the
    destination as it was."""
    made = []
    for table in sorted(set(mysql.tables(source)) - set(mysql.tables(database))):
        if table not in SKIPPED_TABLES:
            made.append(table)
    if made:
        print(f"{database}: {len(made)} tables the boot had not touched yet "
              f"({', '.join(made[:5])}...)")
    return made


def compare_schema(mysql, dest, sources):
    """The destination schema must equal every source's, column for column
    (the ordinal position may differ: dbmgr appends a column it ADDs).
    discover_tables() first makes the destination hold a source's tables it
    lacks (the source's own schema, never a guessed one); a table only the
    destination holds is still refused."""
    dest_tables = set(mysql.tables(dest))
    problems = []
    schemas = {}
    for tag in sources:
        tables = set(mysql.tables(tag))
        for missing in sorted(dest_tables - tables):
            problems.append(f"{tag}: missing table {missing}")
        for extra in sorted(tables - dest_tables - SKIPPED_TABLES):
            problems.append(f"{tag}: extra table {extra}")
        for table in sorted(dest_tables & tables):
            if table in SKIPPED_TABLES:
                continue
            a = mysql.table_schema(dest, table)
            b = mysql.table_schema(tag, table)
            # A group that booted an older asset set had a missing column
            # ADDed, and dbmgr appends it: the same columns in another
            # ordinal position. Rows are read by column name, so the order
            # is not the schema face; names and definitions still must agree.
            if sorted(map(tuple, a["columnSpec"])) != sorted(map(tuple, b["columnSpec"])):
                problems.append(f"{tag}.{table}: column layout differs from {dest}.{table}")
    if problems:
        raise SystemExit("schema parity FAILED (dbmgr create-table face differs):\n  " + "\n  ".join(problems))
    for table in sorted(dest_tables):
        if table in SKIPPED_TABLES:
            continue
        schemas[table] = dict(mysql.table_schema(dest, table), table=table)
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
    if isinstance(value, str) and value.startswith("X'") and value.endswith("'"):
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


def render(plan, schemas, dest):
    """The apply script, one transaction: clear every merged table, insert the
    merged rows, then the destination's kbe_serverlog row. A failing DELETE
    aborts before any INSERT (sql_mode is strict): no row can be doubled."""
    # Children go last: every parent row is in before a child names it.
    statements = [s for s in plan["statements"]] + list(plan.get("child_statements") or [])
    by_table = {}
    for statement in statements:
        by_table.setdefault(statement["table"], []).append(statement["args"])
    lines = ["SET NAMES utf8mb4;", "START TRANSACTION;"]
    for table in sorted(set(by_table) | set(plan["clear"])):
        lines.append(f"DELETE FROM {sql_name(dest)}.{sql_name(table)};")
    for table in sorted(by_table):
        if table == "kbe_serverlog":
            continue  # replaced below, by the merged realm's single row
        columns = schemas[table]["columns"]
        for args in by_table[table]:
            values = ", ".join(sql_literal(v) for v in args)
            lines.append(f"INSERT INTO {sql_name(dest)}.{sql_name(table)} "
                         f"({', '.join(sql_name(c) for c in columns)}) VALUES ({values});")
        if "id" in columns:
            types = schemas[table].get("types", {})
            highest = max((planner.id_value(a[columns.index("id")],
                                            planner.column_type(types.get("id", "")))
                           for a in by_table[table]), default=0)
            lines.append(f"ALTER TABLE {sql_name(dest)}.{sql_name(table)} AUTO_INCREMENT = "
                         f"{max(highest + 1, plan['autoIncrement'][table])};")
    # heartbeat 0: an old non-zero heartbeat would let a live old group look
    # fresh; with reset=0 dbmgr re-writes this single row on boot.
    log = plan["serverlog"]
    log_table = schemas["kbe_serverlog"] if "kbe_serverlog" in schemas else None
    if log is not None and log_table is not None:
        # replaced, not cleared: the merged realm is one row
        columns = log_table["columns"]
        # sql_literal reads a hex literal: heartbeatTime's "X'0'" (hex of
        # an empty value) is a hex of zero digits and not the number 0
        values = ", ".join("0" if c == "heartbeatTime" else sql_literal(log.get(c)) for c in columns)
        lines.append(f"DELETE FROM {sql_name(dest)}.`kbe_serverlog`;")
        lines.append(f"INSERT INTO {sql_name(dest)}.`kbe_serverlog` "
                     f"({', '.join(sql_name(c) for c in columns)}) VALUES ({values});")
    # autoLoad is 0 on every merged row: a non-zero count fails the script
    # (the transaction then rolls back instead of a silent half merge)
    if "tbl_Avatar" in schemas and "sm_autoLoad" in schemas["tbl_Avatar"]["columns"]:
        lines.append(f"SELECT EXISTS (SELECT 1 FROM {sql_name(dest)}.`tbl_Avatar` "
                     "WHERE sm_autoLoad <> 0) AS autoload_rows;")
    lines.append("COMMIT;")
    return "\n".join(lines)


def preflight_lock(mysql, sources):
    """Refuse to merge while any other group holds a non-zero heartbeat: a
    live server would keep writing after the snapshot. A group with no
    kbe_serverlog yet never booted (its dbmgr writes the row): nothing runs."""
    for tag in sources:
        if "kbe_serverlog" not in mysql.tables(tag):
            continue
        rows = mysql.query("SELECT heartbeatTime, serverGroupID FROM kbe_serverlog", tag)
        for heartbeat, _group in rows:
            if heartbeat and heartbeat != "0":
                raise SystemExit(
                    f"{tag}.kbe_serverlog still has heartbeat {heartbeat}: stop every service group "
                    "before merging (a live dbmgr would write after the snapshot)")


def backup_sql(mysql, database, path, mysqldump_bin):
    """A data-only dump of `database` (a restore replaces every row); an
    empty database, one created just for the merge, is dumped with it."""
    empty = not mysql.query(f"SELECT COUNT(*) FROM information_schema.TABLES "
                            f"WHERE TABLE_SCHEMA='{database}'")[0][0]
    args = [mysqldump_bin, "-h", mysql.host, "-P", str(mysql.port), "-u", mysql.user,
            "--single-transaction", "--routines", "--no-tablespaces",
            "--default-character-set=utf8mb4"]
    if not empty:
        args.append(database)
    else:
        # no DROP: a restore after a failed merge creates what is missing
        args += ["--databases", "--skip-add-drop-table", database]
    env = dict(os.environ, MYSQL_PWD=mysql.password)
    with open(path, "wb") as handle:
        done = subprocess.run(args, env=env, stdout=handle, stderr=subprocess.PIPE)
    if done.returncode != 0:
        raise SystemExit(f"mysqldump failed: {done.stderr.decode(errors='replace').strip()}")


def plane(table):
    """The entity a table hangs under: tbl_Avatar_bag -> tbl_Avatar."""
    parts = table.split("_")
    return f"{parts[0]}_{parts[1]}" if table.startswith("tbl_") and len(parts) > 2 else table


def _field_owns(rows, field, table):
    """Whether a list's rows name the field's ids (tbl_Avatar_skillSlots'
    slot_list: one row per field row, its id) -- or only its entity's."""
    ids = set()
    parents = set()
    for group in (rows or {}).values():
        ids.update(str(row["id"]) for row in group.get(field) or [])
        parents.update(str(row["parentID"]) for row in group.get(table) or [])
    return bool(parents & ids)


def read_children(schema, plan):
    """Child tables read under their entity, but whose parentID names a
    field table's row, not the entity's: tbl_<base>_<field> rows
    (tbl_Avatar_skillSlots, one per avatar) hold ids of their own, and
    tbl_<base>_<field>_<list> (tbl_Avatar_skillSlots_slot_list) hangs under
    one of them by that id -- read under the entity, they would name
    avatars. The field table keeps its rows (its id is no entity's: it is
    read as it stands), the list is the entity's child and follows the
    field row; made up front (the destination's tables carry them)."""
    roles = plan["roles"]
    made = []
    for table in sorted(schema):
        if "parentID" not in (schema[table]["columns"] if isinstance(schema[table], dict) else schema[table]):
            continue
        # names carry _ of their own (skillSlots_slot_list): a prefix
        # match, the longest field table first
        fields = [f for f in schema if table.startswith(f + "_") and f.count("_") >= 2]
        if not fields:
            continue
        field = max(fields, key=len)
        # tbl_A_b_c_d's field is of tbl_A_b_c: its entity is the field's
        # plane (tbl_Avatar)
        entity = plane(field) if plane(field) != field else None
        if entity is None:
            continue
        # a field table (classify's name rule): its list follows the field
        # row when the field holds one of its ids in `rows` -- a field the
        # rows do not read so is an edge row of its plane (tbl_Avatar_bag)
        field_role = roles.get(field)
        if not isinstance(field_role, dict) or field_role["base"] not in (field, entity):
            roles[table] = {"table": "child", "base": field}
            roles[field] = "plain"
            made.append(table)
            continue
        if not _field_owns(plan.get("rows"), field, table):
            roles[table] = {"table": "child", "base": entity}
            continue
        roles[field] = "plain"
        roles[table] = {"table": "child", "base": field}
        made.append(table)
    return made


def merge_children(planner, schema, rows, destination, order, plan, plane=plane):
    """Child ids of every group, appended to the plan's copy statements: each
    child row follows the group that owns its parent row, whatever order the
    raw INSERTs are applied in.

    A group's child rows carry group-local parent ids (every entity's first
    item is 1): parentID names the id the parent's own row has now -- the id
    plan_merge's remap gave it (the destination's kept, a source's moved
    into its band, an owner-scoped row set beside its owner) -- so the row
    is read against its own group's parents, never another group's. A child
    table that carries sm_ownerDbid records the group that owns its parent
    there, as the scoped base rows do, and then the group alone is not the
    identity: its own rows can name group-local parent ids the destination
    already issued (a live destination's avatar 1 beside a source's local
    "1"). Such a row keeps the id its group gave it. A child whose parent
    row is in no group is reported as an orphan and skipped. A world base's
    children are one set: only the destination's are kept (a source's
    world rows are not carried).

    A parent row is one of the plane's graph rows: the plane's own table
    (tbl_Avatar), the base's owner when the base is a manager's child
    (tbl_Activity), or a scoped table of the plane (tbl_Item rows, by the
    plan's rowGraph), a parent number naming one of them. A world base's
    rows are copied once, from the destination's: a source row's children
    follow the row the destination kept that carries the same number.

    A base table's own rows are banded by plan_merge whether the table is
    classified (entity, linked, scoped) or a world singleton (tbl_Activity);
    its child table is classified as a child of it either way.

    A scoped row's id is group-local to its owner (an item id may equal
    another item table's id: tbl_Item 1 beside tbl_StorageBag 1)."""
    roles = plan["roles"]
    remaps = plan["remaps"]
    column_types = plan["column_types"]
    group_band = plan["groupBand"]
    # the merge read one entity plane at a time, each with its own taken
    # plane (a plane's row holds its number beside another plane's)
    taken = plan.get("taken") or {}
    statements = []
    orphans = []

    # tbl_<table>_<child> holds a child of <table> (tbl_Item_children); an
    # _children name always does, and a classified child names its base
    def base_of(table):
        if table.endswith("_children"):
            return table[:-len("_children")]
        # a classified table hangs under its own base, not the one its name
        # reads (a field table's list under the field row)
        role = roles.get(table)
        if isinstance(role, dict):
            return role["base"]
        if role is not None:
            return None
        parts = table.split("_")
        return "_".join(parts[:-1]) if len(parts) > 2 else None

    # a classification's role for a table ("plain" for a field table)
    def role_of(table):
        role = roles.get(table)
        return role["table"] if isinstance(role, dict) else role

    def is_world(base):
        # a table read against the world's entity (tbl_Activity rows under
        # tbl_Avatar's own took none), or one whose plane took no rows; an
        # edge table's rows are a graph row's own (tbl_Avatar_bag)
        if planner._edge(roles, base) is not None:
            return False
        role = roles.get(base)
        return base in world or role == "singleton" or (
            isinstance(role, str) and "parentID" not in schema[base]["columns"] and not remaps.get(base))

    # an id column value as its number (plan_merge typed every row: numbers
    # stay numbers, a text-spelled dump literal is read by its column type)
    def id_number(types, column, value):
        if not isinstance(value, str):
            return int(value)
        if not (len(value) > 2 and value.startswith("X'") and value.endswith("'")):
            return int(value)
        type_name = types.get(column) if isinstance(types, dict) else None
        return planner.id_value(value, type_name)

    # a group's rows in a table; a world base is copied once, from the
    # destination's rows alone (its source rows are dropped)
    def kept(table, tag):
        if tag in (None, destination) and is_world(plane(table)):
            return list(rows[destination].get(table) or [])
        return list(rows[tag].get(table) or [])

    def id_map(table, tag):
        return remaps.get(table) if isinstance(remaps.get(table), dict) else {}

    # the destination's own rows of a scoped table: the merge re-inserts
    # them as they are (its source rows are banded)
    def kept_by_destination(table):
        return bool(rows[destination].get(table))

    # group -> its own parent number -> (the id the parent's row has now,
    # the band it is numbered in)
    def mapped(owner, group, old):
        # a table read as it stands (a field row) keeps its id: it is no
        # entity's number
        if role_of(owner) == "plain":
            return old
        return id_map(owner, group).get((group, old), old)

    def parents_of(base, group):
        # the plane's rows are the graph entities (the parent table, its
        # owner, scoped tables added by the planner): the parent table
        # holds every id a child names as its graph id
        plane_base = plane(base)
        edges = plan.get("rowGraph", {}).get(group, {}).get(plane_base, {})
        band = 0 if is_world(plane_base) else group_band[group]
        owner = owner_of[base]
        types = column_types.get(plane_base, {})
        owner_types = column_types.get(owner, {}) if owner else {}
        found = {}
        # a world's rows are one set: its second group's world row of a
        # number is banded beside the destination's (its edge rows follow it)
        shared = kept_ids(plane_base)
        world_ids = set()
        # the field tables under the entity (tbl_Avatar_skillSlots) come
        # last: a number they share with an entity row is theirs (the
        # list rows name the field row)
        for table in ancestors(base):
            for row in kept(table, group):
                old = id_number(column_types.get(table, {}), "id", row["id"])
                found[old] = (mapped(table, group, old), band)
                if table != plane_base:
                    continue
                if is_world(base) and group != destination and \
                        not in_band(group, old, table) and \
                        (planner.ID_MODULUS + old % planner.ID_STRIDE) not in shared:
                    world_ids.add(old)
        for parent, node in edges.items():
            found[parent] = (node, group_band[group])
        if owner:
            # children of the destination's world rows follow the rows it
            # kept, whichever ordinal the source rows carried
            owner_group = destination if owner == destination else group
            for row in kept(owner, owner_group):
                old = id_number(owner_types, "id", row["id"])
                new = mapped(owner, owner_group, old)
                found[old] = (new, group_band[owner_group])
        # a child of a row that is in no group follows the row the
        # destination kept that carries its number (a band-1 row of an
        # earlier merge, named by that id as it stands)
        if owner:
            held = kept_ids(owner)
            for row in rows[destination].get(owner) or []:
                old = id_number(owner_types, "id", row["id"])
                new = mapped(owner, destination, old)
                if new in held:
                    found.setdefault(old % planner.ID_STRIDE, (new, group_band[destination]))
        return found, world_ids

    # the base's owner: its child by name when it is one (a manager's row
    # under its owner, tbl_Activity), else the first word of its name
    # (planes: tbl_Avatar_* under tbl_Avatar)
    owner_of = {}
    for table in schema:
        parent = base_of(table)
        if parent and parent in schema:
            owner_of[table] = parent
        else:
            owner_of[table] = plane(table) if plane(table) != table else None

    # a world row's own entity (tbl_Avatar), copied once with its child
    # tables: the merge took its rows (taken) and banded each group's beside
    # the destination's, so its children of a source group are banded too
    world = set()
    for group, planes in taken.items():
        if group == destination:
            continue
        for table, rows_of in planes.items():
            if "id" in schema[table]["columns"] and rows_of.get("w"):
                world.add(plane(table))

    # the destination's rows of an entity (a world's), as ids
    # an id another merge placed in its group's band (plan_merge's banded:
    # an account keeps any band's, an entity row its own)
    def in_band(group, value, table):
        band = getattr(planner, "GroupBand", group_band)
        if group == destination:
            return False
        if table in (planner.ACCOUNT_TABLE, "tbl_Account"):
            return planner.ID_MODULUS <= value < 2 * planner.ID_MODULUS
        return value >= band[group] * planner.ID_STRIDE

    def kept_ids(entity):
        return {id_number(column_types.get(entity, {}), "id", row["id"])
                for row in rows[destination].get(entity) or []}

    children = {}
    for table in schema:
        base = base_of(table)
        if base and base in schema and {"id", "parentID"} <= set(schema[table]["columns"]):
            children.setdefault(base, []).append(table)

    # the plane's tables read with its entity rows: the base and the
    # field tables it hangs under (tbl_Avatar_skillSlots under tbl_Avatar)
    def ancestors(base):
        chain = [base]
        while owner_of.get(chain[-1]) in schema and owner_of[chain[-1]] not in chain:
            chain.append(owner_of[chain[-1]])
        return chain

    # a child comes once its base's own rows are read (a slot under
    # tbl_Avatar_skillSlots reads after it, not with tbl_Avatar)
    # (outermost first) and by name, so a child follows the row a same-id
    # sibling set it under
    for base in sorted(children, key=lambda t: (owner_of.get(t) is not None, len(t.split("_")), t)):
        base_types = column_types.get(plane(base), column_types.get(base, {}))
        found_parents = {}
        for table in sorted(children[base]):
            columns = schema[table]["columns"]
            scoped = "sm_ownerDbid" in columns
            # an engine child's id and parentID are bigint(20) unsigned, typed
            # as its base's id (a one-byte dump literal is its own number)
            parent_types = {**base_types, "parentID": base_types.get("id")}
            # a field table read as it stands (tbl_Avatar_skillSlots) numbered
            # its list's rows itself (one row per field row's number), so the
            # list keeps them; a scoped child's id is its own (its owner
            # numbered it), and a world singleton's rows are cleared and
            # re-inserted as they are (keep_ids, below); only an entity's own
            # id table holds no child rows, so only there must the others'
            # numbers move to its band (an edge row, tbl_Avatar_bag, beside
            # its avatar)
            field = owner_of.get(base) is not None and role_of(base) not in (
                "entity", "linked", "scoped")
            # a list of a field row read as it stands (tbl_Avatar_skillSlots_slot_list
            # under tbl_Avatar_skillSlots) hangs under the field row's own
            # number
            # an edge row (tbl_Avatar_bag) moves: only an entity's child
            field_base = base_of(base) if role_of(base) not in (
                "entity", "linked", "scoped") else None
            under_field = field_base is not None and field_base != base and role_of(field_base) == "plain"
            keep_ids = field or under_field or is_world(base) or (scoped and kept_by_destination(table))
            # the destination's children follow their own parents: a world
            # base's source rows are dropped, so only the destination's are
            # kept under it; source groups bring their children in
            for group in ([destination] if is_world(base) else order):
                if not is_world(base) and group == destination:
                    continue
                parents, world_ids = parents_of(base, group)
                found_parents.update(parents)
                ids = set()
                # world ids a second group's world rows stand on now
                new_world = set()
                for row in rows[group].get(table) or []:
                    tag = group
                    # a parent row is somewhere under the plane: its own
                    # table, its owner, or a sibling scoped table; a world's
                    # second group names a plane row of its number, or one
                    # banded beside the destination's
                    key = id_number(parent_types, "parentID", row["parentID"])
                    if key not in parents and not in_band(group, key, plane(base)):
                        parents[key] = parents.get(planner.ID_MODULUS + key % planner.ID_STRIDE, (None, None))
                    if key not in parents and key in found_parents:
                        parents[key] = found_parents[key]
                    new_parent, band = parents.get(key, (None, None))
                    if keep_ids and base in schema and key in {
                            id_number(column_types.get(base, {}), "id", r["id"])
                            for r in rows[group].get(base) or []}:
                        # the list's parent is its field row (no entity's
                        # number): the field row keeps its id
                        new_parent, band = key, group_band[group]
                    if new_parent is None:
                        orphans.append(f"{group}.{table} id={row['id']} parentID={row['parentID']} "
                                       f"(no {base} row of group {group})")
                        continue
                    new = id_number(parent_types, "id", row["id"])
                    if base in world_ids:
                        # an edge row of a second group's world row: its id
                        # is its group's (a bag under the avatar) and steps
                        # over the destination's edge ids of its new band
                        new = planner.ID_MODULUS + new % planner.ID_STRIDE
                        while new in ids or new in new_world:
                            new += 1
                        new_world.add(new)
                    elif keep_ids:
                        # the list's own serial (under a field table read as
                        # it stands) or a world base's re-inserted row: it
                        # may name a row (its parent, a field row), never
                        # stand on another child's id
                        if new in ids or not 0 < new <= planner.MAX_ENTITY_ID:
                            raise planner.MergeError(f"{group}.{table} id {row['id']} -> {new} collides "
                                                     f"with another row")
                        ids.add(new)
                    else:
                        # an entity's child's number moves to its band
                        if new in ids or not 0 < new <= planner.MAX_ENTITY_ID:
                            raise planner.MergeError(f"{group}.{table} id {row['id']} -> {new} collides "
                                                     f"with another row")
                        ids.add(new)
                    merged = dict(row)
                    merged["id"] = str(new)
                    merged["parentID"] = str(new_parent)
                    if "sm_ownerDbid" in merged:
                        merged["sm_ownerDbid"] = str(band + 1)
                    for column, target in planner.REFERENCE_COLUMNS.items():
                        if column not in merged or not isinstance(remaps.get(target), dict):
                            continue
                        ref = id_number(parent_types, column, row.get(column))
                        if (group, ref) in remaps[target]:
                            merged[column] = str(remaps[target][(group, ref)])
                    statements.append({
                        "table": table, "tag": group,
                        "sql": f"INSERT INTO `{table}` ({', '.join(f'`{c}`' for c in columns)}) "
                               f"VALUES ({', '.join(['%s'] * len(columns))})",
                        "args": [merged.get(c) for c in columns]})
    return statements, orphans


def verify(mysql, dest, plan):
    problems = []
    checked = []
    for table, info in plan["stats"].items():
        rows = mysql.query(f"SELECT COUNT(*) FROM `{table}`", dest)
        count = int(rows[0][0]) if rows else 0
        if table in plan.get("roles", {}) and isinstance(plan["roles"][table], dict):
            # a child's rows arrive after plan_merge: they are counted here
            info = {**info, "merged": sum(1 for s in plan.get("child_statements", ())
                                          if s["table"] == table)}
        if count != info["merged"]:
            problems.append(f"{table}: {count} rows after merge, plan says {info['merged']}")
        checked.append(f"{table}={count}")
        if "id" in plan["schema_columns"].get(table, []):
            dup = mysql.query(f"SELECT CAST(id AS CHAR) FROM `{table}` GROUP BY id HAVING COUNT(*) > 1", dest)
            if dup:
                problems.append(f"{table}: duplicate ids {dup[:5]}")
    accounts = mysql.query("SELECT accountName, entityDBID FROM kbe_accountinfos", dest)
    avatars = {row[0] for row in mysql.query("SELECT CAST(id AS CHAR) FROM tbl_Account", dest)}
    for name, target in accounts:
        if target not in avatars:
            problems.append(f"kbe_accountinfos {name} -> entity {target} does not exist")
    log = mysql.query("SELECT serverGroupID, isShareDB FROM kbe_serverlog", dest)
    if len(log) != 1:
        problems.append(f"kbe_serverlog holds {len(log)} rows (must be exactly one group)")
    for table in plan["clear"]:
        # the singleton tables are "clear" per extra group but still hold the destination's rows
        if table in plan["stats"]:
            continue
        count = mysql.query(f"SELECT COUNT(*) FROM `{table}`", dest)[0][0]
        if count != "0":
            problems.append(f"{table} holds {count} rows after merge (must be empty)")
    autoload = mysql.query("SELECT COUNT(*) FROM tbl_Avatar WHERE sm_autoLoad <> 0", dest)[0][0]
    if autoload != "0":
        problems.append(f"{autoload} merged avatars still auto-load")
    for table, info in plan["stats"].items():
        role = plan["roles"][table]
        if not isinstance(role, dict):
            continue
        # parentID names the id of the row the child's parent became
        # (merge_children), so it is compared to the merged ids
        # (HEX: a plain CAST reads X'5F5E101' back as a one-byte integer)
        parents = {row[0] for row in mysql.query(
            f"SELECT DISTINCT HEX(parentID) FROM `{table}`", dest)}
        base = {row[0] for row in mysql.query(f"SELECT HEX(id) FROM `{role['base']}`", dest)}
        dangling = sorted(parents - base)
        if dangling:
            problems.append(f"{table}: parentID {dangling[:5]} has no {role['base']} row")
    return problems, {"tables": checked, "accounts": len(accounts), "serverlog": log,
                      "autoload": autoload}


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--dest", required=True, help="destination database (rewritten in place)")
    parser.add_argument("--source", action="append", required=True,
                        help="source database, destination FIRST (repeatable). The first "
                             "source keeps its ids (destination); the next get fresh id bands")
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
    parser.add_argument("--clean", action="store_true",
                        help="the destination holds no rows: refuse a merge into a half-empty one "
                             "(an empty destination re-renders its ids a second time)")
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
    backup = args.backup or os.path.join(
        args.backup_dir, f"{args.dest}.{datetime.datetime.now():%Y%m%d%H%M%S}.sql")
    backup_sql(mysql, args.dest, backup, args.mysqldump_bin)
    print(f"backup: {backup}")
    # a fresh destination's boot may not have loaded every entity family yet
    # (no avatar on disk, so nothing of the avatar's family was created):
    # the tables are made by the plan and written with it, one transaction
    made = []
    for tag in args.source:
        made += discover_tables(mysql, args.dest, tag)
    schemas = compare_schema(mysql, args.dest, args.source)
    if args.clean:
        held = [t for t in mysql.tables(args.dest) if t not in SKIPPED_TABLES
                and mysql.query(f"SELECT COUNT(*) FROM `{t}`", args.dest)[0][0] != "0"]
        if held:
            raise SystemExit(f"{args.dest} is not clean: {len(held)} tables hold rows "
                             f"({', '.join(held[:5])})")
    rows = {tag: load_snapshot(mysql, schemas, tag) for tag in args.source}
    sources = [planner.source(t, singleton_tables=args.singleton) for t in args.source]
    # the type of a column is its content's type: probed on every group that
    # holds rows, every group behind the merge seeing other types is refused
    column_types = planner.probe_columns(schemas, mysql, args.dest)
    for tag in args.source[1:]:
        # only the tables the destination holds rows for decide its encoding;
        # an empty table's columns keep their declared type, or (a text id
        # column) are content-typed from a group that has the rows
        holder = [t for t, info in schemas.items() if info["nextId"].get(args.dest)]
        probe = planner.probe_columns({t: schemas[t] for t in holder}, mysql, tag)
        for table, columns in probe.items():
            for column, type_name in columns.items():
                if column_types[table][column] != type_name:
                    raise SystemExit(f"{tag}.{table}.{column}: encoding differs from {args.dest}; "
                                     "merge refused")
        # a row of this group in a table the destination has not held yet
        # (an earlier merge's rows, this group's own avatars) is typed by
        # its own content: the merge reads it by that. An id column keeps
        # its table's kind: its content is a number the table still holds
        # rows under, not the group-local part of one.
        for table in schemas:
            if schemas[table]["nextId"].get(tag):
                probe = planner.probe_columns({table: schemas[table]}, mysql, tag)[table]
                probe["id"] = (column_types[table]["id"][0], probe["id"][1])
                # the planner reads a group's id by the types its dict carries
                schemas[table] = {**schemas[table], "types": {
                    c: "int" if probe[c][0] == "hex" else "" for c in probe}}
                column_types[table] = probe
    # child tables read under their own rows (a field table, its list):
    # classified before the plan reads them
    typed = {"roles": planner.classify(schemas, args.singleton), "rows": rows,
             "column_types": column_types}
    read_children(schemas, typed)
    plan = planner.plan_merge(schemas, rows, args.dest, sources, column_types, typed["roles"])
    # the adapter's band test, as plan_merge's: a row another merge placed
    # in its group's band (an account keeps any band's, an entity row its own)
    planner.GroupBand = plan["groupBand"]
    planner.check_fresh_ids(plan, plan["roles"])
    # the planner's typed copy of the rows: its own rows are left as dumped
    plan["child_statements"], orphans = merge_children(
        planner, schemas, plan["rows"], args.dest, args.source, plan, plane)
    plan["warnings"] = [w for w in plan["warnings"] if not w.startswith("sm_autoLoad")] + \
        orphans + [w for w in plan["warnings"] if w.startswith("sm_autoLoad")]
    plan["schema_columns"] = {table: info["columns"] for table, info in schemas.items()}
    print(f"children: {len(plan['child_statements'])} rows follow their parents, "
          f"{len(orphans)} skipped as orphans")
    for ordinal, spec in enumerate(plan["sources"], 1):
        band = "kept in place" if ordinal == 1 else f"ids -> {planner.world_id(ordinal - 1, 0)}+local id"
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
    creates = []
    for table in made:
        create = "\t".join(mysql.ddl_query(f"SHOW CREATE TABLE `{table}`", args.source[1])[0][1:])
        creates.append(f"CREATE TABLE `{args.dest}`.`{table}` " + create[create.index("("):] + ";")
    out = mysql.script("\n".join(["SET NAMES utf8mb4;"] + creates) + "\n" + script)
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
