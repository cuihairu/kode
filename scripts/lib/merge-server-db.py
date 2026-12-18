"""DEMO-GAME-042 server-merge (he-fu) DB planner: pure plan derivation over
the schema + row snapshot of every service group.

The live side (scripts/merge-server-db.py) only dumps the snapshot, runs this
planner and executes its statements; tests/mergeServerDb.test.ts drives the
same planner on fixtures with no MySQL.

Engine facts the policy is built on (probed against $KBE_ROOT/kbe/src):
  - tbl_<X>.id IS the entity DBID (write_entity_helper.h writes `where id=`)
    and it is engine-assigned (AUTO_INCREMENT). Two groups can and do both
    own id 1: there is no per-group id base to rely on.
  - child tables <X>_<y>: `id` PK, `parentID` = owner id. An UPDATE finds the
    child row by `id`, and the engine recovers children with
    `select id from <X>_<y> where parentID=<owner>`: a child id shared with
    another group's child is silently re-parented and the excess rows get
    deleted (sqlstatement.h / write_entity_helper.h).
  - writeEntityLog stores (entityDBID, entityType) with the engine-assigned
    id; a duplicate PK fails the insert. kbe_entitylog rows whose
    serverGroupID has no kbe_serverlog row are purged at dbmgr boot; a foreign
    serverGroupID makes logins fail (SERVER_ERR_ACCOUNT_LOGIN_ANOTHER_SERVER).
    So a merged database keeps the destination group's kbe_serverlog row only
    and is booted with reset=0: dbmgr then re-logs every entity as an entity
    of the destination group, which is what a merged realm needs.
  - kbe_accountinfos: accountName PK, email UNIQUE, entityDBID UNIQUE.
  - singleton tables (tbl_Server, tbl_Spaces) load as ONE R_CONSTANT entity:
    copy once (the destination's row wins).
Policy:
  - every id becomes a world id = group ordinal * ID_STRIDE + group-local id
    (<= ENTITY_ID): every group, including the destination, lands in its own
    band. An id shared by two groups cannot collide.
  - owner references (sm_ownerDbid / sm_ownerId) are remapped with their
    owner's group band. Name-only cache columns (sm_ownerName, sm_sectId,
    sm_dbid...) stay as stored; a cached dbid from another group can then
    name a row that no longer exists, which the server repairs on load.
  - sm_leaderDbid / sm_recipientDbid must name an avatar of their own group
    (rewritten through the band) or be empty; anything else is refused.
  - child rows whose owner was not merged are skipped and reported.
  - accountName duplicates are the same login: the destination's row wins.
    email collisions diverge to <local>+m<n>@<domain>; entityDBID follows
    the account entity's world id.
  - sm_autoLoad is reset to 0 on every row: a merged realm has one boot, and
    N groups of auto-loaded bots would all log in on it.
"""

import re
import struct

ENTITY_PREFIX = "tbl_"
SERVERLOG_TABLE = "kbe_serverlog"
ACCOUNT_TABLE = "kbe_accountinfos"
ENTITYLOG_TABLE = "kbe_entitylog"
EMAIL_VERIFICATION_TABLE = "kbe_email_verification"
# Manager rows (tbl_Spaces, tbl_ArenaMgr, tbl_RankMgr) are one world each:
# copied once.
# Columns whose value names a row of another table (by id). Only references
# inside one group are rewritten; a reference to another group's row is
# refused when that column's ids move (loud beats a silent re-aim).
REFERENCE_COLUMNS = {"sm_leaderDbid": "tbl_Avatar", "sm_recipientDbid": "tbl_Avatar"}
ID_COLUMNS = {"id", "parentID", "entityDBID", "sm_ownerDbid", "sm_ownerId", *REFERENCE_COLUMNS}
# Text columns compared across groups (accountName PK, email UNIQUE): an X'..'
# value is its UTF-8 bytes.
TEXT_ID_COLUMNS = {"accountName", "email"}
SINGLETON_TABLES = ["tbl_Server", "tbl_Spaces", "tbl_ArenaMgr", "tbl_RankMgr"]
DEFAULT_ENTITY_TABLES = ["tbl_Account", "tbl_Avatar"]
MAX_ENTITY_ID = 2 ** 31 - 1
# World id = group ordinal * ID_STRIDE + group-local id (see plan_merge).
ID_STRIDE = 100_000_000
ID_STRIDE_GROUPS = 2


def world_id(group_ordinal, local_id):
    return group_ordinal * ID_STRIDE + local_id


class MergeError(ValueError):
    pass


# -- column typing -------------------------------------------------------
# The schema gives types; every dump value is hex with no type of its own,
# and two encoding facts follow from the column's type and content:
#   kind: "hex" -- the bytes ARE the value, written back as X'..' (binary
#         columns, and text columns holding non-UTF-8 bytes such as 0x32);
#         "text" -- the bytes are UTF-8 text, written back as a quoted string
#         so the column's own type decodes them.
#   form: "i" int, "f" float or "t" text: only an aligned single-byte integer
#         column (a boolean like sm_autoLoad) can hold its value packed into
#         hex digits ("X'1'" is 1, not 0x1); every other column maps one hex
#         byte per value byte.
# A column with no rows takes its declared type.
KIND_SQL = ("CASE WHEN COUNT(*) = 0 THEN 'empty' "
            "WHEN SUM(CONVERT(CAST(HEX(`{c}`) AS BINARY) USING utf8mb4) IS NULL) > 0 "
            "THEN 'binary' ELSE 'text' END")
BYTE_TYPES = {"tinyint", "smallint", "mediumint", "int", "integer", "bigint", "year"}
BLOB_TYPES = {"binary", "varbinary", "bit"}


def column_type(declared):
    """(kind, form) a column with no observable content takes from its type."""
    base = declared.split("(")[0].replace(" unsigned", "")
    if base in BYTE_TYPES:
        return ("hex", "i")
    if base in ("float", "double", "decimal"):
        return ("hex", "f")
    return ("hex", "t")


def probe_columns(schema, mysql, database):
    """table -> {column: (kind, form)} over every dumped column of one group
    (mysql.query(sql, database) -> [[value]]).

    kind "text" is only for a text-column PK/UNIQUE (accountName, email):
    those are compared across groups as text. Every other string column is
    "hex": its bytes are replayed as stored, and the column's own type decodes
    them exactly as before (even ASCII bytes in a text column stay text:
    0x32 is '2' to the server)."""
    types = {}
    for table, info in schema.items():
        types[table] = {}
        declared = info.get("types", {})
        for column in info["columns"]:
            if column not in TEXT_ID_COLUMNS:
                types[table][column] = column_type(declared.get(column, ""))
                continue
            # decoded only when readable: non-UTF-8 bytes stay a raw literal
            probe = {row[0] for row in mysql.query(
                f"SELECT {KIND_SQL.format(c=column)} FROM `{table}`", database)} - {"empty"}
            if len(probe) > 1:
                raise SystemExit(f"{table}.{column}: rows mix text and non-UTF-8 bytes; "
                                 "cannot type the column")
            types[table][column] = ("hex" if probe == {"binary"} else "text", "t")
    return types


def typed_value(type_name, digits):
    kind, form = type_name
    if kind == "text":
        return bytes.fromhex(digits).decode("utf-8")
    if form == "i":
        return int(digits or "0", 16)
    if form == "f":
        return struct.unpack(">f", bytes.fromhex(digits))[0] if len(digits) == 8 else float(int(digits or "0", 16))
    return "X'" + digits + "'"


def source(tag, label=None, singleton_tables=None):
    """One source group. singleton_tables overrides SINGLETON_TABLES for this
    source (world rows it would duplicate, e.g. tbl_Activity)."""
    return {"tag": tag, "label": label or tag, "singleton_tables": singleton_tables}


def _table_named(tables, expected):
    """Find a table by MySQL identifier semantics, preserving its stored name."""
    folded = expected.casefold()
    return next((table for table in tables if table.casefold() == folded), None)


def _child_base(schema, table):
    """Deepest schema table `table` is a child of (tbl_A_b_c -> tbl_A_b)."""
    folded = table.casefold()
    bases = [t for t in schema if folded.startswith(t.casefold() + "_")]
    return max(bases, key=len) if bases else None


def classify(schema, singleton_tables=None):
    """table -> role. Unknown id-keyed tables raise: an entity table with no
    merge role would keep colliding ids after the merge."""
    singleton_tables = SINGLETON_TABLES if singleton_tables is None else singleton_tables
    singletons = {table.casefold() for table in singleton_tables}
    roles = {}
    for table in schema:
        columns = set(schema[table]["columns"])
        folded = table.casefold()
        if folded == SERVERLOG_TABLE.casefold():
            roles[table] = "serverlog"
        elif folded in {ENTITYLOG_TABLE.casefold(), EMAIL_VERIFICATION_TABLE.casefold()}:
            roles[table] = "drop"
        elif folded in singletons:
            roles[table] = "singleton"
        elif folded == ACCOUNT_TABLE.casefold():
            roles[table] = "account"
        elif folded in {name.casefold() for name in DEFAULT_ENTITY_TABLES}:
            roles[table] = "entity"
        elif _child_base(schema, table) is not None:
            roles[table] = "child"
        elif {"sm_ownerDbid", "sm_ownerId"} & columns:
            # owner-scoped rows (tasks, items, pets, equipment, storage...):
            # not entities, so their ids cannot collide across groups; the
            # owner reference is the group-local dbid (see plan_merge).
            roles[table] = "scoped"
        elif "id" in columns:
            # rows named by an avatar dbid column (mail, sect) are entities in
            # their own right: they keep unique ids and references can land
            # on either group's rows.
            roles[table] = "linked"
        else:
            roles[table] = "plain"
    for table, role in roles.items():
        if role == "child":
            # a child of a child sits under the deepest id-keyed ancestor
            parent = _child_base(schema, table)
            base = parent
            while roles[base] in ("plain", "drop"):
                base = _child_base(schema, base)
                if base is None:
                    raise MergeError(f"{table}: child of a table without ids")
            while isinstance(roles[base], dict):
                base = roles[base]["base"]
            roles[table] = {"table": "child", "base": base, "parent": parent}
    return roles


def _role(roles, table):
    role = roles[table]
    return role["table"] if isinstance(role, dict) else role


def remapped_tables(roles):
    """Every table whose ids the plan maps (entities, linked and owner-scoped
    rows, children)."""
    return {t for t in roles if _role(roles, t) in ("entity", "linked", "scoped", "child")}


def int_len(digits):
    return (len(digits) + 1) // 2


def id_value(value, type_name=None):
    """An id column value as its number. A dump literal holds the number in
    its bytes (text "576" -> 576, hex "5F5E101" -> 100000001, X'' -> 0); a
    one-byte integer column holds it packed ("X'1'" is 1)."""
    if not isinstance(value, str):
        return int(value)
    digits = value[2:-1]
    if type_name is None:
        return int(digits or "0", 16)  # untyped: the fixture's own spelling
    if len(digits) % 2:
        # odd hex never comes from HEX(): the fixture spelled the number
        return int(digits, 16)
    raw = bytes.fromhex(digits)
    if type_name[1] == "i" and len(raw) == 1 and raw[0] < 0x80:
        return raw[0]  # a one-byte int's byte IS its number (X'01' is 1)
    return int.from_bytes(raw, "big") if raw else 0


def check_fresh_ids(plan, roles):
    """Every planned row must carry a positive id where its table has one: a
    row without one would let the AUTO_INCREMENT hand out an id that some
    other merged row already holds (silent overwrite of a PK).

    An id is a positive int, a digit string (the planner writes the mapped id
    as text) or a dump literal for an id taken over verbatim."""
    columns = plan["columns"]
    for statement in plan["statements"]:
        table = statement["table"]
        if "id" not in columns[table]:
            continue
        value = statement["args"][columns[table].index("id")]
        number = id_value(value) if isinstance(value, str) and value.startswith("X'") else value
        if not (isinstance(number, int) or str(number).isdigit()) or int(number) <= 0:
            raise MergeError(f"{statement['tag']}.{table}: planned id {value!r} is not a positive "
                             "integer (an id column must map every row)")


def plan_merge(schema, rows, destination, sources=None, column_types=None):
    """Return the merge plan.

    schema:  {table: {"columns": [...], "create": sql, "primary": [...]}}
    rows:    {tag: {table: [dict column -> value]}} for every tag incl. the
             destination. Values are ints, None (NULL) or text (bytes whose
             text form would be ambiguous arrive as X'..' literals).
    sources: [source(tag)] (the order fixes each group's ordinal); when omitted
             the tags of `rows` are used.
    column_types: probe_columns() output ({table: {column: (kind, form)}});
             when omitted every value is read as text-form hex.
    stats[table]["nextId"] is the destination's AUTO_INCREMENT as the caller
    read it. schema[table] may carry "types" {column: COLUMN_TYPE}.
    Returns {"roles", "sources", "remaps", "stats", "clear", "columns",
             "autoIncrement",
             "warnings", "checks", "serverlog", "statements"}
    """
    tags = list(rows)
    if destination not in tags:
        raise MergeError(f"destination {destination} is not among the sources")
    if sources is None:
        sources = [source(t) for t in tags]
    singletons = set(SINGLETON_TABLES)
    for spec in sources:
        singletons |= set(spec.get("singleton_tables") or [])
    roles = classify(schema, singletons)
    order = [destination] + [t for t in tags if t != destination]
    if sources[0]["tag"] != destination:
        raise MergeError("the destination must be the first source (ordinal 1)")
    avatar_table = _table_named(schema, "tbl_Avatar")
    account_entity_table = _table_named(schema, "tbl_Account")
    account_info_table = _table_named(schema, ACCOUNT_TABLE)
    if avatar_table is None or account_entity_table is None or account_info_table is None:
        raise MergeError("schema must contain tbl_Avatar, tbl_Account and kbe_accountinfos")
    # One world id = <group ordinal * ID_STRIDE> + <group-local id>: entities
    # and owner-scoped rows share it, so a display-only sm_ownerDbid stays
    # resolvable while the server-side sm_ownerId (UINT64 on both sides)
    # carries the same world id. The destination also moves into ordinal 1's band.
    group_ordinal = {spec["tag"]: i + 1 for i, spec in enumerate(sources)}
    if len(sources) > ID_STRIDE_GROUPS:
        raise MergeError(f"at most {ID_STRIDE_GROUPS} groups per merged realm")
    if group_ordinal[destination] != 1:
        raise MergeError("the destination must be the first group")

    if column_types is None:
        column_types = {t: {c: ("text", "t") for c in info["columns"]} for t, info in schema.items()}
    # Row values: a dump value is an "X'..'" literal; a fixture may pass
    # plain int/text instead, and its literal may even carry the literal form
    # of the column ("X'31'" for the one-byte int 1) -- the plan reads the
    # NUMBER both spellings carry (see id_column_value).
    for tag in tags:
        for table in rows[tag]:
            row_types = column_types.get(table, {})
            for row in rows[tag].get(table, []):
                for column, value in list(row.items()):
                    if not (isinstance(value, str) and value.startswith("X'") and value.endswith("'")):
                        if column in ID_COLUMNS and isinstance(value, str) and value.isdigit():
                            row[column] = int(value)
                        elif isinstance(value, bytes):
                            row[column] = value.decode("utf-8")
                        continue
                    if column in ID_COLUMNS:
                        # ids keep their literal: the remap stage needs to know
                        # whether the number was packed into the digits
                        row[column] = value
                        continue
                    # A literal is only re-emitted for data that is not text:
                    # it can never sit next to a bare integer in one VALUES().
                    kind, form = row_types.get(column, ("text", "t"))
                    row[column] = typed_value((kind, form), value[2:-1])
    id_tables = [t for t in schema if _role(roles, t) in ("entity", "linked", "scoped")]
    remaps = {t: {} for t in id_tables}
    taken = {t: set() for t in schema}
    for tag in order:
        for table in id_tables:
            types = column_types.get(table, {})
            id_type = types.get("id")
            parent_type = types.get("parentID")
            seen = set()
            for row in rows[tag].get(table, []):
                old = id_value(row["id"], id_type)
                if old in seen:
                    raise MergeError(f"{tag}.{table} id {old} appears twice")
                new = world_id(group_ordinal[tag], old)
                if not 0 < new <= MAX_ENTITY_ID:
                    raise MergeError(f"{tag}.{table} id {old} maps outside ENTITY_ID")
                if new in taken[table]:
                    raise MergeError(f"{tag}.{table} id {old} -> {new} collides inside one group")
                taken[table].add(new)
                remaps[table][(tag, old)] = new
                seen.add(old)

    # avatar world ids per group: the owner reference rewrite.
    avatar_of = {}
    avatar_type = column_types.get(avatar_table, {}).get("id")
    avatars = {tag: {id_value(a["id"], avatar_type):
                     remaps[avatar_table][(tag, id_value(a["id"], avatar_type))]
                     for a in rows[tag].get(avatar_table, [])} for tag in order}
    for tag in order:
        for old, new in avatars[tag].items():
            avatar_of[(tag, old)] = new

    # -- child ids + orphans ------------------------------------------------
    child_remaps = {}
    orphans = []
    child_tables = sorted((table for table in schema if _role(roles, table) == "child"),
                          key=lambda table: (table.count("_"), table.casefold()))
    for table in child_tables:
        base = roles[table]["base"]
        parent = roles[table].get("parent", base)
        child_types = column_types.get(table, {})
        parent_role = _role(roles, parent)
        if parent_role not in ("entity", "linked", "scoped", "child"):
            # children of a world row (tbl_Activity_participants): the parent
            # is copied once, so only the destination's children are, with
            # their ids untouched. A world row is not copied from its own
            # link rows (they would be the destination's again).
            child_remaps[table] = {(destination, id_value(row["id"], child_types.get("id"))):
                                   id_value(row["id"], child_types.get("id"))
                                   for row in rows[destination].get(table, [])}
            continue
        base_map = (child_remaps[parent] if parent_role == "child" else remaps[parent])
        if any(id_value(r["id"], child_types.get("id")) > MAX_ENTITY_ID
               for r in rows[destination].get(table, [])):
            raise MergeError(f"{destination}.{table}: child id above ENTITY_ID")
        child_remaps[table] = {}
        for tag in order:
            for row in rows[tag].get(table, []):
                parent_id = id_value(row["parentID"], child_types.get("parentID"))
                if (tag, parent_id) not in base_map:
                    orphans.append(f"{tag}.{table} id={row['id']} parentID={row['parentID']} "
                                   f"({base} row not merged: another group's child)")
                    continue
                old = id_value(row["id"], child_types.get("id"))
                if (tag, old) in child_remaps[table]:
                    raise MergeError(f"{tag}.{table} id {old} appears twice")
                new = world_id(group_ordinal[tag], old)
                if not 0 < new <= MAX_ENTITY_ID:
                    raise MergeError(f"{tag}.{table} id {old} maps outside a child id")
                child_remaps[table][(tag, old)] = new

    # -- accounts, rows -----------------------------------------------------
    statements = []
    stats = {}
    warnings = list(orphans)
    checks = []
    email_owner = {}
    name_owner = {}
    # kept[t] = [per-source row list]; a colliding account resolves to the
    # destination's row, so the other group's copy is not carried over
    kept = {t: [[] for _ in order] for t in schema}
    autoload_reset = 0
    if account_info_table in schema:
        for tag in order:
            for row in rows[tag].get(account_info_table, []):
                entry = dict(row)
                old_target = id_value(entry["entityDBID"],
                                      column_types.get(ACCOUNT_TABLE, {}).get("entityDBID"))
                if (tag, old_target) not in remaps[account_entity_table]:
                    raise MergeError(f"{tag}.{ACCOUNT_TABLE} {entry['accountName']} points at "
                                     f"entity {old_target} absent from that group's tbl_Account")
                entry["entityDBID"] = str(remaps[account_entity_table][(tag, old_target)])
                name = entry["accountName"]
                if name in name_owner:
                    checks.append(("account_duplicate", f"{tag}.{ACCOUNT_TABLE} {name}: duplicate "
                                   f"of {name_owner[name]}, the destination's account row wins "
                                   "(identical account names are the same login)"))
                    continue
                name_owner[name] = tag
                email = entry.get("email") or ""
                new_email = email
                n = 1
                while new_email in email_owner:
                    local, _, domain = email.partition("@")
                    new_email = f"{local}+m{n}@{domain}" if domain else f"{email}+m{n}"
                    n += 1
                email_owner[new_email] = name
                if new_email != email:
                    checks.append(("email_renamed", f"{tag}.{ACCOUNT_TABLE} {name}: email {email} "
                                   f"-> {new_email} (email is UNIQUE)"))
                    entry["email"] = new_email
                kept[account_info_table][order.index(tag)].append((tag, entry))

    for table in schema:
        role = _role(roles, table)
        if role in ("drop", "serverlog", "account"):
            continue
        if role == "singleton":
            tag = next((t for t in order if rows[t].get(table)), None)
            if tag is not None:
                kept[table][0].extend((tag, dict(row)) for row in rows[tag][table])
            continue
        for index, tag in enumerate(order):
            for row in rows[tag].get(table, []):
                new_row = dict(row)
                if row.get("sm_autoLoad") in (1, "1", "X'1'", "X'31'", "X'01'"):
                    new_row["sm_autoLoad"] = "0"
                    autoload_reset += 1
                row_types = column_types.get(table, {})
                if role in ("entity", "linked", "scoped"):
                    new_row["id"] = str(remaps[table][(tag, id_value(row["id"], row_types.get("id")))])
                elif role == "child":
                    old_id = id_value(row["id"], row_types.get("id"))
                    if (tag, old_id) not in child_remaps[table]:
                        # parent not merged: skipped (reported above)
                        continue
                    new_row["id"] = str(child_remaps[table][(tag, old_id)])
                    parent = roles[table].get("parent", roles[table]["base"])
                    old_parent = id_value(row["parentID"], row_types.get("parentID"))
                    parent_role = _role(roles, parent)
                    if parent_role == "child":
                        parent_id_map = child_remaps[parent]
                    elif parent_role in ("entity", "linked", "scoped"):
                        parent_id_map = remaps[parent]
                    else:
                        parent_id_map = None
                    if parent_id_map is not None:
                        new_row["parentID"] = str(parent_id_map[(tag, old_parent)])
                for column in ("sm_ownerDbid", "sm_ownerId"):
                    if column not in new_row or new_row[column] in (None, "", "0"):
                        continue
                    old_owner = id_value(new_row[column], row_types.get(column))
                    if old_owner == 0:
                        continue
                    mapped_owner = avatar_of.get((tag, old_owner))
                    if mapped_owner is None:
                        raise MergeError(
                            f"{tag}.{table}.{column}={new_row[column]} names no Avatar row "
                            "from the same group")
                    new_row[column] = str(mapped_owner)
                for column in REFERENCE_COLUMNS:
                    if column not in new_row:
                        continue
                    base = REFERENCE_COLUMNS[column]
                    base_table = _table_named(remaps, base)
                    value = new_row[column]
                    if value in (None, "", "0") or base_table is None:
                        continue
                    ref_type = column_types.get(table, {}).get(column)
                    mapped = (avatar_of.get((tag, id_value(value, ref_type)))
                              if base_table == avatar_table else None)
                    if mapped is None:
                        raise MergeError(
                            f"{tag}.{table}.{column} {column}={value} names no {base} row of the "
                            f"group (references of other groups are refused: id {value} is "
                            f"another group's row after the merge)")
                    new_row[column] = str(mapped)
                kept[table][index].append((tag, new_row))

    for table in schema:
        if _role(roles, table) in ("drop", "serverlog"):
            continue
        columns = schema[table]["columns"]
        for rows_of_source in kept[table]:
            for tag, row in rows_of_source:
                statements.append({
                    "table": table,
                    "tag": tag,
                    "sql": f"INSERT INTO `{table}` ({', '.join(f'`{c}`' for c in columns)}) "
                           f"VALUES ({', '.join(['%s'] * len(columns))})",
                    "args": [row.get(c) for c in columns],
                })
        stats[table] = {"merged": sum(len(rows_of_source) for rows_of_source in kept[table]),
                        "sources": {tag: len(rows[tag].get(table, [])) for tag in order},
                        "nextId": int(schema[table].get("nextId", {}).get(destination, 0))}

    # AUTO_INCREMENT must sit above every id any merged row got, every id a
    # source ever issued (a restored backup's counter is past them) and the
    # destination's own counter: an InnoDB counter never drops below a value
    # it held, so a lower ALTER silently keeps the old one.
    auto_increment = {}
    for table, info in stats.items():
        if "id" not in schema.get(table, {}).get("columns", []):
            continue
        id_type = column_types.get(table, {}).get("id")
        issued = [id_value(r["id"], id_type) for tag in order for r in rows[tag].get(table, [])]
        highest = max(issued + [int(info.get("nextId", 0)) - 1])
        auto_increment[table] = highest + 1
    serverlog = rows[destination].get(SERVERLOG_TABLE) or []
    if len(serverlog) > 1:
        raise MergeError(f"{destination}.{SERVERLOG_TABLE} holds more than one server group")
    warnings.append(f"sm_autoLoad reset to 0 on {autoload_reset} rows: the merged rows replay "
                    "through reqSelectAvatar (bots) or the clients' own select, not a boot wave")
    return {
        "roles": roles,
        "sources": sources,
        "remaps": {**remaps, **child_remaps},  # table -> {(tag, group-local id): id}
        "stats": stats,
        "clear": sorted(t for t in schema if _role(roles, t) in ("drop", "serverlog")),
        "columns": {t: info["columns"] for t, info in schema.items()},
        "autoIncrement": auto_increment,
        "warnings": warnings,
        "checks": checks,
        "serverlog": serverlog[0] if serverlog else None,
        "statements": statements,
    }
