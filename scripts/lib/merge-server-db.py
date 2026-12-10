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
  - every id becomes a world id = band * ID_STRIDE + group-local id
    (<= ENTITY_ID): the destination (band 0) keeps its ids, the next group
    lands in band 1. An id shared by two groups cannot collide.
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
AVATAR_TABLE = "tbl_Avatar"
# rows whose id is their group's account id (an avatar's): a group merged
# into, then merged on, holds them in two bands (see banded() below)
TABLES_ANY_BAND = {ACCOUNT_TABLE, "tbl_Account"}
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
# World id = band * ID_STRIDE + group-local id (see plan_merge); the
# destination is band 0, so its ids are the plain group-local ones. A
# merged realm names its rows by 8-digit group-local numbers (a 9 the
# plan carries as 100000009 keeps its 9 for the children hung under it).
ID_STRIDE = 100_000_000
ID_MODULUS = 10 ** 8


def world_id(band, local_id):
    return band * ID_STRIDE + local_id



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
# A column with no rows, and a column of bytes (not a TEXT_ID_COLUMNS one),
# takes its declared type.
KIND_SQL = ("CASE WHEN COUNT(*) = 0 THEN 'empty' "
            "WHEN SUM(CONVERT(CAST(HEX(`{c}`) AS BINARY) USING utf8mb4) IS NULL) > 0 "
            "THEN 'binary' ELSE 'text' END")
BYTE_TYPES = {"tinyint", "smallint", "mediumint", "int", "integer", "bigint", "year"}
BLOB_TYPES = {"binary", "varbinary", "bit"}


def column_type(declared):
    """(kind, form) a column with no observable content, or whose content is
    bytes rather than text (columns other than the TEXT_ID_COLUMNS), takes
    from its type."""
    if isinstance(declared, tuple):
        # an already-read type (the adapter's probe output)
        return declared
    base = declared.split("(")[0].replace(" unsigned", "")
    if base in BLOB_TYPES:
        return ("hex", "t")
    if base in BYTE_TYPES:
        return ("hex", "i")
    if base in ("float", "double", "decimal"):
        return ("hex", "f")
    return ("hex", "t")


def probe_columns(schema, mysql, database):
    """table -> {column: (kind, form)} over every dumped column of one group
    (mysql.query(sql, database) -> [[value]]).

    "text" is only for a text-column PK/UNIQUE (accountName, email) whose
    content reads as UTF-8: those are compared across groups as text. Every other string column is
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
            if declared.get(column):
                # an id rendered as text (entityDBID): its content is a number
                types[table][column] = column_type(declared[column])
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


def _child_base(schema, table):
    """Deepest schema table `table` is a child of (tbl_A_b_c -> tbl_A_b):
    only a row with a `parentID` is someone's child."""
    info = schema[table]
    if "parentID" not in (info["columns"] if isinstance(info, dict) else info):
        return None
    bases = [t for t in schema if table.startswith(t + "_")]
    return max(bases, key=len) if bases else None


def classify(schema, singleton_tables=None):
    """table -> role. Unknown id-keyed tables raise: an entity table with no
    merge role would keep colliding ids after the merge."""
    # None: the default world tables; a list is the whole set for this group
    singleton_tables = SINGLETON_TABLES if singleton_tables is None else singleton_tables
    roles = {}
    for table in schema:
        info = schema[table]
        columns = set(info["columns"] if isinstance(info, dict) else info)
        if table == SERVERLOG_TABLE:
            roles[table] = "serverlog"
        elif table in (ENTITYLOG_TABLE, EMAIL_VERIFICATION_TABLE):
            roles[table] = "drop"
        elif table in singleton_tables:
            roles[table] = "singleton"
        elif table == ACCOUNT_TABLE:
            roles[table] = "account"
        elif table in DEFAULT_ENTITY_TABLES:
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
    # a child's own children after it (tbl_Avatar_skillSlots' list after it)
    for table, role in sorted(roles.items(), key=lambda item: (item[0].count("_"), item[0])):
        if role == "child":
            # a field table (tbl_Avatar_skillSlots under tbl_Avatar): read as
            # it stands, its rows the entity's; the adapter reads which field
            # still owns a list (read_children, its rows)
            if _under_the_entity(roles, table) and not {
                    "sm_ownerDbid", "sm_ownerId"} & _columns(schema, table) and \
                    not _edge_named(schema, table):
                roles[table] = "plain"
                continue
            # a child of a child sits under the deepest id-keyed ancestor
            base = _child_base(schema, table)
            if base is not None and roles.get(base) == "plain" and _under_the_entity(roles, base):
                # a list of a field row read as it stands: it follows that
                # row, not the entity
                roles[table] = {"table": "child", "base": base}
                continue
            while _role(roles, base) in ("plain", "drop"):
                base = _child_base(schema, base)
                if base is None:
                    raise MergeError(f"{table}: child of a table without ids")
            if _role(roles, base) == "child":
                # the ancestor's tables are classified before its children
                base = roles[base]["base"]
            roles[table] = {"table": "child", "base": base}
    return roles


def _columns(schema, table):
    info = schema[table]
    return set(info["columns"] if isinstance(info, dict) else info)


def _edge_named(schema, table):
    """A three-part name under an entity (tbl_Avatar_bag) -- an edge row of
    its plane, unless the data reads it as a field row (read_children)."""
    parts = table.split("_")
    return len(parts) == 3 and "_".join(parts[:2]) in schema


def _under_the_entity(roles, table):
    """A table read as it stands (plain) under an entity (a field table,
    tbl_Avatar_skillSlots): its rows are the entity's, its list's are its
    own."""
    parts = table.split("_")
    return len(parts) > 2 and _role(roles, "_".join(parts[:2])) in ("entity", "linked", "scoped")


def _field_of(roles, table):
    """The entity a field table sits under (tbl_Avatar_skillSlots ->
    tbl_Avatar), or None for a table read as it stands on its own."""
    if table in roles and _role(roles, table) != "plain" or not _under_the_entity(roles, table):
        return None
    return "_".join(table.split("_")[:2])


def _role(roles, table):
    role = roles[table]
    return role["table"] if isinstance(role, dict) else role


def _edge(roles, table):
    parts = table.split("_")
    base = "_".join(parts[:2]) if len(parts) == 3 else None
    return base if base in roles and _role(roles, base) == "entity" else None


def int_len(digits):
    return (len(digits) + 1) // 2


# X'..' around one or more hex digits, every pair but the last even for an
# odd number of digits (HEX() of a one-byte int 7 is "7")
_LITERAL = re.compile(r"X'[0-9A-Fa-f]+'")


def _is_literal(value):
    """Exactly what Mysql.dump() writes: X'..' around a run of hex digits
    (an odd last digit is the high nibble of a one-byte value: X'7' is 7)."""
    return isinstance(value, str) and _LITERAL.fullmatch(value) is not None


def id_value(value, type_name=None):
    """An id column value as its number. A dump literal holds the number in
    its bytes (text "576" -> 576, hex "5F5E101" -> 100000001, X'' -> 0); a
    one-byte integer column holds it packed ("X'1'" is 1)."""
    if not isinstance(value, str):
        return int(value)
    if not (len(value) > 2 and value.startswith("X'") and value.endswith("'")):
        # the planner's own rows spell a number plainly; a dump literal is
        # X'..' (below)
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


def dumped_value(column, value, type_name):
    """One dumped column value as the plan holds it."""
    if isinstance(value, (int, float)):
        return value  # already typed (plan_merge runs on whole-row copies)
    if isinstance(value, bytes):
        return value.decode("utf-8")
    if not _is_literal(value):
        return int(value) if column in ID_COLUMNS and value.isdigit() else value
    kind, form = type_name
    digits = value[2:-1]
    if kind == "hex" and form == "i":
        # a byte column holds the number of its hex digits (an int id:
        # 0x6B170E39), never those digits as text
        return int(digits or "0", 16)
    if column in ID_COLUMNS and form != "i":
        # an id rendered as text (entityDBID) keeps its literal: the remap
        # stage needs to know whether the number was packed into the digits
        return value
    # A literal is only re-emitted for data that is not text: it can never
    # sit next to a bare integer in one VALUES().
    return typed_value((kind, form), digits)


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


def plan_merge(schema, rows, destination, sources=None, column_types=None, roles=None):
    """Return the merge plan.

    schema:  {table: {"columns": [...], "create": sql, "primary": [...]}}
    rows:    {tag: {table: [dict column -> value]}} for every tag incl. the
             destination. Values are ints, None (NULL) or text (bytes whose
             text form would be ambiguous arrive as X'..' literals).
    sources: [source(tag)] (the order fixes each group's ordinal); when omitted
             the tags of `rows` are used.
    column_types: probe_columns() output ({table: {column: (kind, form)}});
             when omitted every value is read as text-form hex.
    roles:   a classification the caller holds over these (the adapter's:
             a field table read as its entity's, a list as its child); when
             omitted classify() each source.
    stats[table]["nextId"] is the destination's AUTO_INCREMENT as the caller
    read it. schema[table] may carry "types" {column: COLUMN_TYPE}.
    Returns {"rows" (the typed copy it read), "roles", "sources", "remaps", "rowGraph",
             "groupBand",
             "stats", "clear", "columns",
             "autoIncrement",
             "warnings", "checks", "serverlog", "statements"}
    """
    # a bare column list stands for its table's info (a field table the
    # schema did not describe: its columns are what it carries); an info
    # is read, not held: its "columns" is a list, never a column of it
    schema = {table: ({"columns": list(info)} if not isinstance(info, dict)
                      else info)
              for table, info in schema.items()}
    tags = list(rows)
    if destination not in tags:
        raise MergeError(f"destination {destination} is not among the sources")
    if sources is None:
        sources = [source(t) for t in tags]
    if roles is None:
        class_roles = {spec["tag"]: classify(schema, spec.get("singleton_tables") or [])
                       for spec in sources}
        # a family is a world row of a group when any group classifies it so
        # (a group may declare a table one it did not boot: --singleton tbl_Activity)
        roles = {table: class_roles[destination][table] for table in schema}
        for tag, tag_roles in class_roles.items():
            for table, role in tag_roles.items():
                if _role(roles, table) == "singleton" and role not in ("singleton", "child") \
                        and not isinstance(role, dict):
                    roles[table] = role
    order = [destination] + [t for t in tags if t != destination]
    if sources[0]["tag"] != destination:
        raise MergeError("the destination must be the first source (it is band 0)")
    # One world id = <band * ID_STRIDE> + <group-local id> for every source
    # but the destination (the first, band 0): its rows are not rewritten and
    # keep their ids.
    group_band = {spec["tag"]: i for i, spec in enumerate(sources)}

    # A row is banded by what its id names: an id's local part (its number
    # under the stride) is what the row's own group issued (a source row
    # already in its band, one of a merge run again, keeps it); the
    # destination's rows are not rewritten and keep their ids -- the rows of
    # one realm name each other by them.
    def band(tag, local_id):
        return local_id if tag == destination else world_id(group_band[tag], local_id % ID_STRIDE)

    # a row another merge placed in its group's band (no smaller number
    # wraps into it: the group-local part of its id stays under the stride).
    # An account's id is its group's avatar id, and a group merged twice
    # holds accounts of two bands: unlike an entity row (one band), an
    # account keeps any banded id, written back as its number
    def banded(tag, local_id, table=None):
        if tag == destination:
            return False
        if table in TABLES_ANY_BAND and local_id < ID_MODULUS + ID_STRIDE:
            # an account of a group merged twice keeps a band-2 id (a join
            # folded in earlier); a row of another plane's band (2 at 2 *
            # the stride) is folded in again
            return local_id >= ID_STRIDE
        return local_id >= group_band[tag] * ID_STRIDE

    if len(sources) > 2:
        raise MergeError("at most 2 groups per merged realm")
    if group_band[destination] != 0:
        raise MergeError("the destination must be the first group")

    if column_types is None:
        # the planner's own rows are numbers: name a declared int column as
        # one so the adapter reads a text-spelled id (X'7') as the number 7
        # (a byte form packs a short column's value in its bytes)
        def stub(declared):
            if not isinstance(declared, str):
                return tuple(declared)
            return ("hex", "i") if declared else ("text", "t")
        column_types = {t: {c: stub(info.get("types", {}).get(c, "")) for c in info["columns"]}
                        for t, info in schema.items()}
    # Row values: a dump value is an "X'..'" literal; a fixture may pass
    # plain int/text instead, and its literal may even carry the literal form
    # of the column ("X'31'" for the one-byte int 1) -- the plan reads the
    # NUMBER both spellings carry (see id_column_value).
    rows = {tag: {table: [dict(row) for row in table_rows]
                  for table, table_rows in (rows[tag] or {}).items()} for tag in tags}
    for tag in tags:
        for table in rows[tag]:
            row_types = column_types.get(table, {})
            for row in rows[tag].get(table, []) or []:
                for column, value in row.items():
                    row[column] = dumped_value(column, value, row_types.get(column, ("text", "t")))
    for table in schema:
        if "id" in schema[table]["columns"] and column_types.get(table, {}).get("id", ("text",))[0] != "hex":
            raise MergeError(f"{table}.id is typed {column_types[table]['id']!r}: every id column "
                             "is a number and is read from its bytes")
    # rows with an id of their own (children carry theirs in child_remaps)
    id_tables = [t for t in schema if _role(roles, t) in ("entity", "linked", "scoped")]
    # a world's own rows band beside the destination's too (merge_children
    # numbers them); a world's entity (tbl_Avatar) is plane_base's own
    band_tables = id_tables + [t for t in schema if _role(roles, t) == "singleton"]
    remaps = {t: {} for t in band_tables}
    # every id of the destination's band taken there, a group's rows read
    # in turn (a source row already banded names its own id: not a clash)
    fresh = {t: set() for t in schema}
    # A world row's own table (tbl_Activity) holds no id space: its rows
    # band with its numbers, beside the destination's (merge_children
    # numbers them; a by_number read of them names the row of that number)
    by_number = {t: {}
                 for t in schema if _role(roles, t) == "singleton"}
    # One id space per group: the rows of one avatar (its items, its tasks)
    # are named by the numbers of the avatar's own rows (an avatar's 1, an
    # item 1), so a number must be one row's in a group. A row banded by
    # this merge takes its number (a 9 as 100000009 still names 9); a row
    # already in a band names the number of another plane's world row
    # (100000007 beside the avatar 7).
    plane_base = {}
    for table in id_tables:
        if _role(roles, table) == "scoped" and table.count("_") > 1:
            plane_base[table] = f"tbl_{table.split('_')[1]}"
        else:
            plane_base[table] = table
    for table in band_tables:
        plane_base.setdefault(table, table)

    # One id space per group, each table, each group's rows read in turn: a
    # row of a plane holds a number there (its own table's rows name it by
    # the row's world id, a sibling scoped table's rows by the number). A
    # row another merge banded keeps its world id (its children name it by
    # that); a row this merge bands must not be banded onto one already
    # held, and a row it leaves as it stood names a number of its own.
    taken_plane = {tag: {} for tag in tags}
    fields = {t for t in schema if _field_of(roles, t)}
    id_tables.extend(sorted(fields))
    for table in band_tables:
        # an avatar's account row carries the avatar's id: a group's avatar
        # rows claim the plane's numbers, its account rows follow them
        ent_table = AVATAR_TABLE if table == ACCOUNT_TABLE else table
        # a graph row's own edge table (tbl_Avatar_bag of tbl_Avatar) holds
        # its number, beside the plane's row, not an id space of its own
        if _edge(roles, table) is not None:
            continue
        for tag in order:
            types = column_types.get(table, {})
            id_type = types.get("id")
            ent_type = column_types.get(ent_table, {}).get("id")
            seen = set()
            plane = taken_plane[tag].setdefault(plane_base[table], {})
            rows_of = plane.setdefault(table, {"w": set(), "n": set()})
            ids, numbers = rows_of["w"], rows_of["n"]
            # a group-local number -> the rows of its entity table that hold
            # it (an avatar row and an account row of one number share a
            # world id)
            holders = {}
            if table not in by_number and not _edge(roles, table) and \
                    (tag == destination or table == ent_table):
                for row in rows[tag].get(ent_table, []) or []:
                    old = row["id"] if type(row["id"]) is int else id_value(row["id"], ent_type)
                    number = old % ID_MODULUS
                    if old in seen:
                        raise MergeError(f"{tag}.{ent_table} id {old} appears twice")
                    # a sibling scoped table's rows on the plane name a row of
                    # this one by its group-local number
                    holder = next((other for other, other_rows in plane.items()
                                   if other != ent_table and number in other_rows.get("n", ())), ent_table)
                    if holder != ent_table:
                        raise MergeError(f"{tag}.{ent_table} id {old} collides with a row of "
                                         f"{holder} in one group (they share one id space)")
                    holders.setdefault(number, []).append(old)
                    seen.add(old)
            # A number is one row's: two rows of one number refuse each other
            # -- unless a kept row holds it and a row of another band sits
            # beside it, which goes a number on (folds), its rows moved along.
            # A row in band 1 of another merge's is a kept row; a row folded
            # in twice (band 2) takes this merge's band.
            typed = {number: [o for o in olds if o >= ID_STRIDE]
                     for number, olds in holders.items()}
            world_of = {}
            world_by_number = {}
            folds = []
            for number, olds in sorted(holders.items()):
                olds.sort(key=lambda o: o < ID_MODULUS or o >= ID_MODULUS + ID_STRIDE)
                here = [o for o in olds if ID_MODULUS <= o < ID_MODULUS + ID_STRIDE]
                stand = [o for o in typed[number] if o >= ID_MODULUS + ID_STRIDE]
                if tag == destination or table != ent_table:
                    # a table's own rows all stand beside the plane's row
                    # (its number): each keeps its own id, or goes a band on
                    # where the row it comes from is not there
                    kept_row = [o for o in olds if o not in typed[number]]
                    joins = sorted([o for o in olds if o in typed[number]], reverse=True)
                    if len(olds) > 1 and kept_row:
                        # a kept row of the group's own band, a join beside
                        # it: the kept row stands, the join goes a band on
                        old = kept_row[0]
                        if joins and not banded(tag, joins[0], table):
                            new = ID_MODULUS + joins[0] % ID_STRIDE
                            while new in ids:
                                new += 1
                            ids.add(new)
                            remaps[table][(tag, joins[0])] = new
                        elif joins:
                            # an account row of a join standing in band 2
                            # beside the kept row: it goes this merge's band
                            new = ID_MODULUS + joins[0] % ID_STRIDE
                            while new in ids:
                                new += 1
                            ids.add(new)
                            fresh[table].add(new)
                            remaps[table][(tag, joins[0])] = new
                    else:
                        old = olds[0]
                elif stand and len(olds) == 2 and olds[0] >= ID_MODULUS:
                    # a join folded in twice beside a row of another merge's
                    # band 1: the join stands (it keeps band 2), the band-1
                    # row goes a number on
                    old = stand[0]
                    folds.append(olds[0])
                elif len(olds) > 1 and (not here or any(o < ID_MODULUS for o in olds)):
                    # (a linked table's rows of one number are one row's
                    # world row, e.g. an item; its own avatar row beside one
                    # and an account row are refused)
                    if len(olds) > 2 or (here and not _role(roles, table) == "linked"):
                        raise MergeError(f"{tag}.{table} ids {olds} of the number {number} "
                                         "refuse each other (they share one id space)")
                    old = next(o for o in olds if o < ID_MODULUS)
                    folds.append(next(o for o in olds if o != old))
                else:
                    old = olds[0]
                if not banded(tag, old, table):
                    new = band(tag, old)
                    first = new
                    while new in ids:
                        # a kept row holds this one's world id (its avatar
                        # row): this one goes a number on, and its account
                        # row is moved along (its number the kept row's: no
                        # clash of its own)
                        new = ID_MODULUS + (new - ID_MODULUS + 1) % ID_STRIDE
                        if new == first:
                            raise MergeError(f"{tag}.{table} id {old}: no id free on its plane")
                elif ID_MODULUS <= old < ID_MODULUS + ID_STRIDE:
                    # a kept banded row: its children name it by its id
                    new = old
                else:
                    # folded in twice (band 2): banded again in this merge's
                    # band, its account row moved along with its avatar row
                    new = ID_MODULUS + old % ID_STRIDE
                kept = new == old
                if not 0 < new <= MAX_ENTITY_ID:
                    raise MergeError(f"{tag}.{table} id {old} maps outside ENTITY_ID")
                if new in ids:
                    raise MergeError(f"{tag}.{table} id {old} -> {new} collides with a row of "
                                     f"its plane ({table}) in one group (they share one id space)")
                # a row banded onto the number of a kept row's world row
                if number in numbers and not kept and table not in by_number:
                    raise MergeError(f"{tag}.{table} id {old} -> {new} collides with a row of "
                                     f"its plane ({table}) in one group (they share one id space)")
                ids.add(new)
                numbers.add(number)
                if table in by_number:
                    by_number[table][(tag, old)] = new
                world_of[number] = new
                world_of[old % ID_STRIDE] = new
                # rows of one plane name each other by their world ids (an
                # avatar job and its avatar), not by avatar numbers: a kept
                # band-1 row is the one its group's other rows follow
                if ID_MODULUS <= old < ID_MODULUS + ID_STRIDE and \
                        (table == ent_table or table == AVATAR_TABLE):
                    world_by_number.setdefault(number, new)
                remaps[table][(tag, old)] = new
                # the world id the destination's band holds for the group's
                # row (the destination's own id is a number as it stands; a
                # kept banded row keeps its world id)
                fresh[table].add(new if tag == destination or new > ID_MODULUS else new % ID_MODULUS)
            # A row folded in twice beside a kept row of its number follows
            # the kept row: the same row of one number (an avatar's two
            # joins), its own id goes and its rows move with the kept row.
            for old in folds:
                held = next((olds[0] for olds in holders.values()
                             if old in olds and len(olds) == 2 and old == olds[1]), None)
                if held is None:
                    continue
                remaps[table][(tag, old)] = remaps[table][(tag, held)]
            if ACCOUNT_TABLE not in schema or (table == ent_table and tag == destination) \
                    or table in by_number:
                continue
            # An account row either stands on a row of the group's entity
            # table (an avatar row, an entity row's own account) or was
            # folded in by a merge of its own: it follows the row of its
            # number, or a whole band on for a row folded in twice.
            for row in rows[tag].get(table, []) or []:
                old = row["id"] if type(row["id"]) is int else id_value(row["id"], id_type)
                seen.add(old)
                if (tag, old) in remaps[table]:
                    continue
                if tag == destination:
                    if old not in holders.get(old % ID_MODULUS, ()):
                        raise MergeError(f"{tag}.{table} id {old} names no avatar row of its group")
                    continue
                if (old in holders.get(old % ID_MODULUS, ())
                        and (old in remaps[table] or len(holders[old % ID_MODULUS]) == 1)
                        and (id_type is None or old < ID_MODULUS + ID_STRIDE)):
                    # the number's row: this row's own, or a kept row of the
                    # same number it follows (a row folded in twice keeps its
                    # band and its number is taken by the kept row it stood
                    # beside)
                    own_row = next((remaps[table][(tag, o)] for o in holders[old % ID_MODULUS]
                                    if (tag, o) in remaps[table]), None)
                    new = (own_row if len(holders[old % ID_MODULUS]) > 1 and own_row is not None
                           else world_of[old % ID_STRIDE])
                    # its own earlier merge's row: this row is that world
                    # row's (a kept band-1 row keeps its account half's id)
                    if ID_MODULUS <= new < ID_MODULUS + ID_STRIDE:
                        new = world_by_number.setdefault(new % ID_STRIDE, new)
                    remaps[table][(tag, old)] = new
                    continue
                if not banded(tag, old, table):
                    raise MergeError(f"{tag}.{table} id {old} names no avatar row of its group "
                                     "(an account merged in beside one)")
                # a row banded onto a number a kept row holds goes a
                # number on
                new = ID_MODULUS + old % ID_STRIDE
                while new in ids or new % ID_STRIDE in numbers:
                    new += 1
                    if new == ID_MODULUS + ID_STRIDE:
                        raise MergeError(f"{tag}.{table} id {old}: no id free on its plane")
                if new in ids:
                    raise MergeError(f"{tag}.{table} id {old} -> {new} collides with a row of "
                                     "its plane in one group")
                ids.add(new)
                fresh[table].add(new)
                remaps[table][(tag, old)] = new
            # an avatar row's account row (tbl_Account) carries its id
            if table == ent_table:
                acct_type = column_types.get("tbl_Account", {}).get("id")
                for row in rows[tag].get("tbl_Account", []) or []:
                    old = id_value(row["id"], acct_type)
                    row = next((o for o in holders.get(old % ID_MODULUS, ()) if (tag, o) in remaps[table]),
                               None)
                    if row is not None:
                        remaps["tbl_Account"][(tag, old)] = remaps[table][(tag, row)]

    # Each group's parent number -> its row's id now, per plane entity
    # table (a scoped table's rows hang under it: tbl_Item 1 beside
    # tbl_StorageBag 1): a child names its parent by its own graph id.
    row_graph = {}
    for tag in order:
        row_graph[tag] = {}
        for table in id_tables:
            if _role(roles, table) != "scoped" or not rows[tag].get(table):
                continue
            types = column_types.get(table, {})
            parent = remaps[table][(tag, id_value(rows[tag][table][0]["id"], types.get("id")))]
            row_graph[tag].setdefault(plane_base[table], {})[table] = parent

    # The owner reference rewrite (sm_leaderDbid -> tbl_Avatar): the id a
    # reference names must be the one the target row keeps -- the
    # destination's own, a source's world id.
    world = {table: {(tag, old): new
                     for (tag, old), new in remaps.get(table, {}).items()} for table in id_tables}

    # The field tables read as they stand (tbl_Avatar_skillSlots under
    # tbl_Avatar): their rows are the entity's, their ids stand in the
    # plane's set beside its own number (they share no numbering: a slot
    # row is 14, not "the 14th avatar").
    # Every child table; plan_merge does not merge them itself: their ids
    # follow the rows their parents are found in once the plan is applied, so
    # the adapter derives them in merge_children().
    child_tables = [t for t in schema if _role(roles, t) == "child"]
    child_remaps, orphans = {}, []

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
    if ACCOUNT_TABLE in schema:
        for tag in order:
            for row in rows[tag].get(ACCOUNT_TABLE, []):
                entry = dict(row)
                old_target = id_value(entry["entityDBID"],
                                      column_types.get(ACCOUNT_TABLE, {}).get("entityDBID"))
                if (tag, old_target) not in remaps["tbl_Account"]:
                    raise MergeError(f"{tag}.{ACCOUNT_TABLE} {entry['accountName']} points at "
                                     f"entity {old_target} absent from that group's tbl_Account")
                entry["entityDBID"] = str(remaps["tbl_Account"][(tag, old_target)])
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
                kept[ACCOUNT_TABLE][order.index(tag)].append((tag, entry))

    for table in schema:
        role = _role(roles, table)
        if role in ("drop", "serverlog", "account", "child"):
            continue
        if role == "singleton":
            # the destination's world row is the world: another group's copy
            # would be a second row of the same world (its children follow
            # whichever row they hang under, merge_children)
            members = by_number.get(table, {})
            for row in rows[destination].get(table, []):
                new_row = dict(row)
                if (destination, row["id"]) in members:
                    new_row["id"] = str(members[(destination, row["id"])])
                if row.get("sm_autoLoad") not in (None, 0, "0", b"", "X''"):
                    new_row["sm_autoLoad"] = "0"
                    autoload_reset += 1
                kept[table][0].append((destination, new_row))
            continue
        for index, tag in enumerate(order):
            for row in rows[tag].get(table, []):
                new_row = dict(row)
                if row.get("sm_autoLoad") not in (None, 0, "0", b"", "X''"):
                    new_row["sm_autoLoad"] = "0"
                    autoload_reset += 1
                row_types = column_types.get(table, {})
                if role in ("entity", "linked", "scoped"):
                    new_row["id"] = str(remaps[table][(tag, id_value(row["id"], row_types.get("id")))])
                for column in REFERENCE_COLUMNS:
                    if column not in new_row:
                        continue
                    base = REFERENCE_COLUMNS[column]
                    value = new_row[column]
                    if value in (None, "", "0") or base not in world:
                        continue
                    ref_type = column_types.get(table, {}).get(column)
                    mapped = world[base].get((tag, id_value(value, ref_type)))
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
    def _world_planes(tag):
        # a table read against the world's own entity (tbl_Activity rows):
        # the rows the merge took, as its plane's (a world's own entity has
        # no planes of its own: a row of it is kept beside the world's)
        found = {}
        for table, members in by_number.items():
            # the destination's own world row keeps its id (band 0)
            by_table = {new for (group, old), new in members.items() if group == tag
                        and (tag != destination or old < ID_STRIDE)}
            numbers = {old % ID_STRIDE for (group, old) in members if group == tag}
            if by_table:
                found[table] = {"w": by_table, "n": numbers}
        return found
    return {
        "rows": rows,
        "roles": roles,
        "sources": sources,
        "remaps": {**remaps, **child_remaps},  # table -> {(tag, group-local id): id}
        # the group ordinal each row was banded by: merge_children numbers
        # rows by it and a child names its parent's row id in parentID
        "groupBand": group_band,
        # per group: its plane's (tbl_Avatar's) id tables -> the world ids
        # and numbers the merge took there (a world's own entity took none)
        "taken": {tag: {**taken_plane.get(tag, {}),
                        **(_world_planes(tag) if tag in taken_plane else {})}
                  for tag in tags},
        # a plane's scoped rows (tbl_Item under tbl_Avatar): parent number ->
        # row id, so a child names the row its parent became
        "rowGraph": row_graph,
        "stats": stats,
        # kbe_serverlog is not cleared: render() replaces its single row;
        # the children are appended by the adapter (merge_children)
        # a singleton (tbl_Activity) is cleared like the children: world rows
        # are copied once, their children under them
        "clear": sorted(t for t in schema if _role(roles, t) in ("drop", "child", "singleton")),
        "column_types": column_types,
        "columns": {t: info["columns"] for t, info in schema.items()},
        "autoIncrement": auto_increment,
        "warnings": warnings,
        "checks": checks,
        "serverlog": serverlog[0] if serverlog else None,
        "statements": statements,
    }
