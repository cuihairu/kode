# -*- coding: utf-8 -*-
"""Entity-flow pin for the mailbox and avatar-select faces
(DEMO-GAME-037 / DEMO-GAME-024, 2026-12-01 review fixes).

Loads the REAL base/Avatar.py, cell/Avatar.py, cell/Inventory.py and
base/Account.py under a fake KBEngine module (in-process, the
test_demo_hot_reload trick) and drives them through a scripted fake
database whose callbacks are DELIVERED ASYNC -- queued, drained by the
test one step at a time -- so every await boundary the review found is
reproduced:

  * an outgoing mail only carries stacks that LEFT the sender's bag
    (cell.mailTakeItems, all-or-nothing): nothing is minted;
  * the recipient lookup literal cannot be escaped (name gate + escape);
  * a claim flips the row CLAIMED through ONE conditional UPDATE whose
    affected rows are checked BEFORE the grant, one claim at a time PER
    ROW (a claim of another row is never behind it), and the reservation
    reverts when the grant cannot land;
  * the grant is all-or-nothing (cell.mailGrantItems replays it on a bag
    copy first): a bag without room for the WHOLE grant refuses it, the
    bag keeps its stacks, the row goes back to UNREAD and the client
    hears no-bag -- nothing is dropped on the floor anymore;
  * Account.reqSelectAvatar hands over only an Avatar provably owned.

Run: python3 -m pytest tests/python/test_mail_flows.py
"""
import importlib.util
import os
import re
import sys
import types
import unittest

sys.dont_write_bytecode = True

SCRIPTS = os.path.normpath(os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "..", "..", "templates", "assets", "scripts"))
COMMON = os.path.join(SCRIPTS, "common")
if SCRIPTS not in sys.path:
    sys.path.insert(0, SCRIPTS)
DATA = os.path.join(SCRIPTS, "data")
if DATA not in sys.path:
    sys.path.insert(0, DATA)
if COMMON not in sys.path:
    sys.path.insert(0, COMMON)

import mail  # noqa: E402
from DemoConsts import DEMO_BAG_CAPACITY, DEMO_DROP_ITEM_ID  # noqa: E402

ITEM = DEMO_DROP_ITEM_ID
OTHER_ITEM = DEMO_DROP_ITEM_ID + 1
AVATAR_DBID = 11
CELL_ID = 7

# the recipient lookup as ONE statement with ONE literal (the literal may
# hold '' pairs and backslash pairs, never a lone quote)
LOOKUP_RE = re.compile(r"^SELECT id FROM tbl_Avatar WHERE "
                       r"sm_name=('(?:[^'\\]|\\.|'')*') LIMIT 1$")
MAIL_ROW_RE = re.compile(r"^SELECT sm_recipientDbid, sm_mailState FROM tbl_Mail "
                         r"WHERE id=(\d+) LIMIT 1$")
RESERVE_RE = re.compile(r"^UPDATE tbl_Mail SET sm_mailState=(\d+) WHERE id=(\d+) "
                        r"AND sm_recipientDbid=(\d+) AND sm_mailState=(\d+)$")
ATTACH_RE = re.compile(r"^SELECT sm_itemId, sm_count FROM tbl_Mail_attachments "
                       r"WHERE parentID=(\d+)$")
FETCH_RE = re.compile(r"^SELECT id, sm_senderName, sm_title, sm_mailState FROM tbl_Mail "
                      r"WHERE sm_recipientDbid=(\d+) ORDER BY id$")
ATTACH_IDS_RE = re.compile(r"^SELECT DISTINCT parentID FROM tbl_Mail_attachments "
                           r"WHERE parentID IN \(([\d,]+)\)$")
DELETE_RE = re.compile(r"^DELETE FROM tbl_Mail WHERE id=(\d+) AND sm_recipientDbid=(\d+)$")
DELETE_ROW_RE = re.compile(r"^SELECT sm_recipientDbid FROM tbl_Mail WHERE id=(\d+) LIMIT 1$")
DELETE_ATTACH_RE = re.compile(r"^DELETE FROM tbl_Mail_attachments WHERE parentID=(\d+)$")
ROSTER_RE = re.compile(r"^SELECT sm_dbid, sm_name FROM tbl_Account_avatars "
                       r"WHERE parentID=(\d+)$")


def mysql_unquote(literal):
    """Test-side oracle for mail.sql_string: decode a single-quoted MySQL
    literal under the default sql_mode (backslash pair -> the escaped
    char, '' -> one quote)."""
    if literal[0] != "'" or literal[-1] != "'":
        raise AssertionError("not a quoted literal: " + literal)
    body = literal[1:-1]
    out, i = [], 0
    while i < len(body):
        ch = body[i]
        if ch == "\\" and i + 1 < len(body):
            out.append(body[i + 1])
            i += 2
        elif ch == "'" and body[i:i + 2] == "''":
            out.append("'")
            i += 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def loadScript(moduleName, relPath):
    """exec one demo script as its own module (the engine loads every
    entity script that way). The base dir sits on sys.path only while
    the script runs its imports, so `from Spaces import ...` resolves
    without leaking base/ into the other tests' import space."""
    basePath = os.path.join(SCRIPTS, "base")
    sys.path.insert(0, basePath)
    try:
        spec = importlib.util.spec_from_file_location(
            moduleName, os.path.join(SCRIPTS, relPath))
        module = importlib.util.module_from_spec(spec)
        sys.modules[moduleName] = module
        spec.loader.exec_module(module)
    finally:
        sys.path.remove(basePath)
    return module


def debugStub():
    """KBEDebug as the engine's real one: log sinks only."""
    stub = types.ModuleType("KBEDebug")
    for name in ("TRACE_MSG", "DEBUG_MSG", "INFO_MSG", "WARNING_MSG", "ERROR_MSG"):
        setattr(stub, name, lambda *args: None)
    return stub


class FakeEngine(types.ModuleType):
    """The KBEngine module as the entity scripts see it: the base
    classes, the entity registry, the three engine calls the mail faces
    make, and a callback queue standing in for the dbmgr round trip
    (callbacks fire only when the test pumps)."""

    def __init__(self):
        types.ModuleType.__init__(self, "KBEngine")
        self.Proxy = type("Proxy", (object,), {})
        self.Entity = type("Entity", (object,), {})
        self.EntityComponent = type("EntityComponent", (object,), {})
        self.entities = {}
        self.queue = []        # pending (cb, args): dbmgr / writeToDB callbacks
        self.created = []      # createEntityLocally (type, props) in order
        self.loaded = []       # createEntityFromDBID (type, dbid, cb)
        self.mails = []        # every FakeMail the factory built
        self.nextDbid = 6000
        self.nextItemUuid = 7000
        self.genUUID64 = self._genUUID64
        self.mailWriteFails = False
        self.db = None

    def _genUUID64(self):
        self.nextItemUuid += 1
        return self.nextItemUuid

    def createEntityLocally(self, entityType, props):
        self.created.append((entityType, dict(props)))
        if entityType != "Mail":
            return None
        entity = FakeMail(props, self)
        self.mails.append(entity)
        return entity

    def createEntityFromDBID(self, entityType, dbid, cb):
        self.loaded.append((entityType, dbid, cb))

    def executeRawDatabaseCommand(self, sql, cb):
        self.db.execute(sql, cb)

    def later(self, cb, *args):
        self.queue.append((cb, args))

    def step(self):
        """Deliver exactly one queued callback; False when idle."""
        if not self.queue:
            return False
        cb, args = self.queue.pop(0)
        cb(*args)
        return True

    def drain(self):
        while self.step():
            pass


class FakeMail(object):
    """The base/Mail.py entity as the engine constructs it: props land
    as attributes, writeToDB answers through the callback queue and the
    row lands in the fake tables when the write succeeds."""

    def __init__(self, props, engine):
        self.engine = engine
        for key, value in props.items():
            setattr(self, key, value)
        engine.nextDbid += 1
        self.databaseID = engine.nextDbid
        self.isDestroyed = False

    def writeToDB(self, cb, *args):
        self.engine.later(self._land, cb)

    def _land(self, cb):
        ok = not self.engine.mailWriteFails
        if ok:
            db = self.engine.db
            db.mails[self.databaseID] = {
                "owner": self.recipientDbid, "state": self.mailState,
                "sender": self.senderName, "title": self.title,
            }
            if self.attachments:
                db.attachments[self.databaseID] = [
                    (int(a["itemId"]), int(a["count"])) for a in self.attachments]
        cb(ok, self)

    def destroy(self, *args, **kwargs):
        self.isDestroyed = True


class FakeDb(object):
    """Scripted tables behind executeRawDatabaseCommand. Every statement
    is answered WHEN IT EXECUTES (like dbmgr) and its callback is queued
    on the engine, so a stale SELECT never sees a later UPDATE and the
    test controls every await boundary. Rows are bytes, as the engine
    marshals them (DEMO-GAME-022 finding)."""

    def __init__(self, engine):
        self.engine = engine
        self.log = []            # statements in execution order
        self.avatars = {}        # name -> dbid (tbl_Avatar)
        self.mails = {}          # dbid -> {owner, state, sender, title}
        self.attachments = {}    # mail dbid -> [(itemId, count)]
        self.rosters = {}        # account dbid -> [(avatar dbid, name)]
        self.raceClaimsFirst = False  # another claimer wins between SELECT and UPDATE
        self.failUpdate = False  # the reserve UPDATE answers with an error
        self.failNext = False

    def execute(self, sql, cb):
        self.log.append(sql)
        if self.failNext:
            self.failNext = False
            result, affected = None, 0
        else:
            result, affected = self.answer(sql)
        self.engine.later(cb, result, affected, 0,
                          "fake db error" if result is None else None)

    def answer(self, sql):
        m = LOOKUP_RE.match(sql)
        if m:
            dbid = self.avatars.get(mysql_unquote(m.group(1)))
            return ([[str(dbid).encode()]] if dbid else []), 0
        m = MAIL_ROW_RE.match(sql)
        if m:
            row = self.mails.get(int(m.group(1)))
            return ([[str(row["owner"]).encode(), str(row["state"]).encode()]
                     ] if row else []), 0
        m = RESERVE_RE.match(sql)
        if m:
            new, dbid, owner, old = [int(g) for g in m.groups()]
            if self.failUpdate:
                self.failUpdate = False
                return None, 0
            if self.raceClaimsFirst:
                self.raceClaimsFirst = False
                self.mails[dbid]["state"] = new
            row = self.mails.get(dbid)
            if row and row["owner"] == owner and row["state"] == old:
                row["state"] = new
                return [], 1
            return [], 0
        m = ATTACH_RE.match(sql)
        if m:
            rows = self.attachments.get(int(m.group(1)), [])
            return ([[str(i).encode(), str(c).encode()] for i, c in rows]), 0
        m = FETCH_RE.match(sql)
        if m:
            owner = int(m.group(1))
            rows = [[str(dbid).encode(), row["sender"].encode(),
                     row["title"].encode(), str(row["state"]).encode()]
                    for dbid, row in sorted(self.mails.items()) if row["owner"] == owner]
            return rows, 0
        m = ATTACH_IDS_RE.match(sql)
        if m:
            ids = [int(x) for x in m.group(1).split(",")]
            return ([[str(dbid).encode()] for dbid in ids if self.attachments.get(dbid)]), 0
        m = DELETE_ROW_RE.match(sql)
        if m:
            row = self.mails.get(int(m.group(1)))
            return ([[str(row["owner"]).encode()]] if row else []), 0
        m = DELETE_RE.match(sql)
        if m:
            dbid, owner = int(m.group(1)), int(m.group(2))
            row = self.mails.get(dbid)
            if row and row["owner"] == owner:
                del self.mails[dbid]
                return [], 1
            return [], 0
        m = DELETE_ATTACH_RE.match(sql)
        if m:
            return [], len(self.attachments.pop(int(m.group(1)), []))
        m = ROSTER_RE.match(sql)
        if m:
            rows = self.rosters.get(int(m.group(1)), [])
            return ([[str(d).encode(), n.encode()] for d, n in rows]), 0
        raise AssertionError("fake db: unexpected statement: " + sql)


class Forwarder(object):
    """base.cell / cell.base stand-in: every attribute read reaches
    through to the live entity on the other side."""

    def __init__(self, target):
        self._target = target

    def __getattr__(self, name):
        return getattr(self._target, name)


class RecordingCell(object):
    """base.cell stand-in: records the base->cell mail calls in order
    (the channel order the drill relies on) and runs the REAL cell
    method behind each. defer=True queues the take / grant like a real
    base->cell entityCall (an async message), so a test can lose the
    cell while the receipt is still pending."""

    def __init__(self, cell, engine):
        self._cell = cell
        self._engine = engine
        self.calls = []
        self.defer = False

    def mailTakeItems(self, token, attachments):
        self.calls.append(("mailTakeItems", token))
        if self.defer:
            self._engine.later(self._cell.mailTakeItems, token, attachments)
        else:
            self._cell.mailTakeItems(token, attachments)

    def mailGrantItems(self, mailDbid, attachments):
        self.calls.append(("mailGrantItems", mailDbid))
        if self.defer:
            self._engine.later(self._cell.mailGrantItems, mailDbid, attachments)
        else:
            self._cell.mailGrantItems(mailDbid, attachments)

    def containerSeedItems(self, itemId, count):
        self.calls.append(("containerSeedItems", itemId))
        self._cell.containerSeedItems(itemId, count)


class ReceiptBase(object):
    """cell.base stand-in for the direct cell tests: records the
    onMailItemsTaken / onMailItemsGranted receipts only."""

    def __init__(self):
        self.receipts = []

    def onMailItemsTaken(self, token, ok):
        self.receipts.append(("taken", token, ok))

    def onMailItemsGranted(self, mailDbid, ok):
        self.receipts.append(("granted", mailDbid, ok))


class RecordingClient(object):
    """The avatar's client: every onMailResult push lands in order."""

    def __init__(self):
        self.results = []
        self.headers = []
        self.lists = []

    def onMailResult(self, op, mailDbid, ok, reason):
        self.results.append((op, mailDbid, ok, reason))

    def onMailHeader(self, *args):
        self.headers.append(args)

    def onMailList(self, total, unread):
        self.lists.append((total, unread))


class FakeAvatar(object):
    """A restored Avatar base entity as the account sees it in
    KBEngine.entities: autoloaded at boot, client-less and cell-less
    until an account selects it."""

    def __init__(self, entityId, dbid, name, client=None):
        self.className = "Avatar"
        self.id = entityId
        self.databaseID = dbid
        self.name = name
        self.client = client
        self.cell = None
        self.isDestroyed = False
        self.realm = 1
        self.experience = 0
        self.sectId = 0
        self.entered = 0

    def enterSpace(self, spaceIndex):
        self.entered += 1


class Harness(object):
    """A base Avatar and its cell Avatar wired both ways like a live
    pair: base.cell is a RecordingCell over the real cell entity (real
    Inventory bag), cell.base reaches the real base entity, so both
    directions of the mail faces run the shipped code."""

    def __init__(self):
        self.engine = FakeEngine()
        self.db = FakeDb(self.engine)
        self.engine.db = self.db
        sys.modules["KBEngine"] = self.engine
        sys.modules["KBEDebug"] = debugStub()
        self.baseAvatarModule = loadScript("kode_test_base_avatar", "base/Avatar.py")
        self.cellAvatarModule = loadScript("kode_test_cell_avatar", "cell/Avatar.py")
        self.inventoryModule = loadScript("kode_test_cell_inventory", "cell/Inventory.py")
        # Account.py does `from Avatar import DEMO_SPACE_INDEX`: hand it
        # the base avatar module already loaded (no second copy)
        prior = sys.modules.get("Avatar")
        sys.modules["Avatar"] = self.baseAvatarModule
        try:
            self.accountModule = loadScript("kode_test_base_account", "base/Account.py")
        finally:
            if prior is None:
                del sys.modules["Avatar"]
            else:
                sys.modules["Avatar"] = prior
        self.client = RecordingClient()
        self.timers = []
        self.destroyed = 0

        self.cell = self.cellAvatarModule.Avatar.__new__(self.cellAvatarModule.Avatar)
        self.cell.id = CELL_ID
        self.cell.bag = self.inventoryModule.Inventory.__new__(self.inventoryModule.Inventory)
        self.cell.bag.items = []
        self.cellProxy = RecordingCell(self.cell, self.engine)

        self.base = self._baseEntity()
        self.base.cell = self.cellProxy
        self.cell.base = Forwarder(self.base)

    def _baseEntity(self):
        base = self.baseAvatarModule.Avatar.__new__(self.baseAvatarModule.Avatar)
        base.id = 1
        base.name = "alice"
        base.databaseID = AVATAR_DBID
        base.client = self.client
        base.cell = None
        base.addTimer = lambda *args: self.timers.append(args)
        base.destroy = lambda *args, **kwargs: setattr(self, "destroyed", self.destroyed + 1)
        return base

    def bagCount(self, itemId):
        return sum(s["count"] for s in self.cell.bag.items if s["itemId"] == itemId)

    def seedMail(self, dbid, attachments, owner=AVATAR_DBID, state=mail.MAIL_STATE_UNREAD):
        self.db.mails[dbid] = {"owner": owner, "state": state, "sender": "bob", "title": "t"}
        if attachments:
            self.db.attachments[dbid] = list(attachments)

    def results(self, op):
        return [r for r in self.client.results if r[0] == op]


class HarnessTestCase(unittest.TestCase):
    def harness(self):
        return Harness()


class MailSendFlowTests(HarnessTestCase):
    def test_attachment_leaves_the_bag_before_the_row_is_created(self):
        h = self.harness()
        h.cell.bag.addItem(ITEM, 3)
        h.db.avatars["bob"] = 22
        h.base.reqSendMail("bob", "title", "body", ITEM, 1)
        # nothing moved before the recipient resolved: no minted stack
        self.assertEqual(h.bagCount(ITEM), 3)
        self.assertEqual(h.engine.created, [])
        self.assertEqual(h.db.log, [mail.recipient_lookup_sql("bob")])
        self.assertTrue(h.engine.step())  # recipient row -> base asks the cell to take
        self.assertEqual(h.cellProxy.calls, [("mailTakeItems", 1)])
        self.assertEqual(h.bagCount(ITEM), 2)  # the cell took exactly one
        self.assertEqual(len(h.engine.created), 1)
        entityType, props = h.engine.created[0]
        self.assertEqual(entityType, "Mail")
        self.assertEqual(
            [(a["itemId"], a["count"]) for a in props["attachments"]],
            [(ITEM, 1)],
        )
        self.assertGreater(props["attachments"][0]["uuid"], 0)
        self.assertEqual(props["recipientDbid"], 22)
        self.assertEqual(props["mailState"], mail.MAIL_STATE_UNREAD)
        self.assertEqual(h.client.results, [])  # no SENT before the row is durable
        h.engine.drain()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_SENT, 6001, 1, "sent")])
        self.assertTrue(h.engine.mails[0].isDestroyed)  # row kept, entity gone

    def test_plain_letter_needs_no_cell_and_no_bag(self):
        h = self.harness()
        h.db.avatars["bob"] = 22
        h.base.reqSendMail("bob", "title", "body", 0, 0)
        h.engine.drain()
        self.assertEqual(h.cellProxy.calls, [])  # the cell is never asked
        entityType, props = h.engine.created[0]
        self.assertEqual(entityType, "Mail")
        self.assertEqual(props["attachments"], [])
        self.assertEqual(h.client.results, [(mail.MAIL_OP_SENT, 6001, 1, "sent")])

    def test_short_bag_denies_no_bag_and_creates_nothing(self):
        h = self.harness()
        h.cell.bag.addItem(ITEM, 1)
        h.db.avatars["bob"] = 22
        h.base.reqSendMail("bob", "title", "body", ITEM, 2)
        h.engine.drain()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_SENT, 0, 0, "no-bag")])
        self.assertEqual(h.engine.created, [])
        self.assertEqual(h.bagCount(ITEM), 1)  # the short stack stayed
        self.assertEqual(h.base._mailSends, {})  # the token table drained

    def test_attachment_without_cell_denies_before_any_db_call(self):
        h = self.harness()
        h.base.cell = None
        h.base.reqSendMail("bob", "title", "body", ITEM, 1)
        self.assertEqual(h.client.results, [(mail.MAIL_OP_SENT, 0, 0, "no-cell")])
        self.assertEqual(h.db.log, [])

    def test_cell_vanishing_before_the_take_denies_no_cell(self):
        h = self.harness()
        h.cell.bag.addItem(ITEM, 3)
        h.db.avatars["bob"] = 22
        h.base.reqSendMail("bob", "title", "body", ITEM, 1)
        h.base.cell = None  # the cell dies while the lookup is in flight
        h.engine.drain()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_SENT, 0, 0, "no-cell")])
        self.assertEqual(h.engine.created, [])
        self.assertEqual(h.bagCount(ITEM), 3)

    def test_unknown_recipient_denies_no_recipient(self):
        h = self.harness()
        h.base.reqSendMail("nobody", "title", "body", ITEM, 1)
        h.engine.drain()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_SENT, 0, 0, "no-recipient")])
        self.assertEqual(h.engine.created, [])
        self.assertEqual(h.cellProxy.calls, [])

    def test_injection_name_cannot_escape_the_literal(self):
        h = self.harness()
        hostile = "x' OR '1'='1' -- "
        lookedUp = hostile.strip()  # the name gate trims before the lookup
        h.cell.bag.addItem(ITEM, 3)
        h.base.reqSendMail(hostile, "title", "body", ITEM, 1)
        sql = h.db.log[0]
        m = LOOKUP_RE.match(sql)
        self.assertIsNotNone(m, sql)  # still ONE statement, ONE literal
        self.assertEqual(mysql_unquote(m.group(1)), lookedUp)  # the db sees the exact name
        self.assertNotIn("OR '1'='1", sql)  # the payload's quotes are doubled
        h.engine.drain()
        # no avatar carries that name -> lookup miss, nothing taken
        self.assertEqual(h.client.results, [(mail.MAIL_OP_SENT, 0, 0, "no-recipient")])
        self.assertEqual(h.engine.created, [])
        self.assertEqual(h.bagCount(ITEM), 3)
        # the escape is faithful: an avatar really named so IS found
        h2 = self.harness()
        h2.cell.bag.addItem(ITEM, 3)
        h2.db.avatars[lookedUp] = 22
        h2.base.reqSendMail(hostile, "title", "body", ITEM, 1)
        h2.engine.drain()
        self.assertEqual(h2.client.results, [(mail.MAIL_OP_SENT, 6001, 1, "sent")])
        self.assertEqual(h2.engine.created[0][1]["recipientDbid"], 22)
        self.assertEqual(h2.engine.created[0][1]["recipientName"], lookedUp)

    def test_backslash_name_round_trips_through_the_literal(self):
        h = self.harness()
        tricky = "a\\'b"
        h.db.avatars[tricky] = 22
        h.base.reqSendMail(tricky, "title", "body", 0, 0)
        sql = h.db.log[0]
        m = LOOKUP_RE.match(sql)
        self.assertIsNotNone(m, sql)
        self.assertEqual(mysql_unquote(m.group(1)), tricky)
        h.engine.drain()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_SENT, 6001, 1, "sent")])

    def test_bad_recipient_names_are_rejected_before_any_db_call(self):
        h = self.harness()
        bad = ["", "   ", "x" * (mail.RECIPIENT_NAME_MAX + 1), "a\nb", "a\tb",
               "a\x00b", "a\x7fb", 123, None, ["bob"]]
        for name in bad:
            h.client.results = []
            h.base.reqSendMail(name, "title", "body", 0, 0)
            self.assertEqual(h.client.results, [(mail.MAIL_OP_SENT, 0, 0, "bad-recipient")], repr(name))
        self.assertEqual(h.db.log, [])
        # the max length itself passes, and surrounding whitespace is cut
        h.db.avatars["x" * mail.RECIPIENT_NAME_MAX] = 22
        h.base.reqSendMail("  " + "x" * mail.RECIPIENT_NAME_MAX + " ", "title", "body", 0, 0)
        h.engine.drain()
        self.assertEqual(h.db.log, [mail.recipient_lookup_sql("x" * mail.RECIPIENT_NAME_MAX)])
        self.assertEqual(h.client.results[-1], (mail.MAIL_OP_SENT, 6001, 1, "sent"))

    def test_write_failure_refunds_the_take_and_reports_send_failed(self):
        h = self.harness()
        h.cell.bag.addItem(ITEM, 3)
        h.db.avatars["bob"] = 22
        h.engine.mailWriteFails = True
        h.base.reqSendMail("bob", "title", "body", ITEM, 1)
        h.engine.drain()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_SENT, 0, 0, "send-failed")])
        self.assertEqual(h.bagCount(ITEM), 3)  # refunded through the grant face
        self.assertEqual([c[0] for c in h.cellProxy.calls], ["mailTakeItems", "mailGrantItems"])
        self.assertEqual(h.cellProxy.calls[1], ("mailGrantItems", 0))  # dbid 0 = not a claim
        self.assertTrue(h.engine.mails[0].isDestroyed)
        self.assertEqual(h.db.mails, {})  # the row never landed

    def test_cell_loss_strands_a_pending_take_as_no_cell(self):
        h = self.harness()
        h.cell.bag.addItem(ITEM, 3)
        h.db.avatars["bob"] = 22
        h.cellProxy.defer = True  # base->cell is an async entityCall in the engine
        h.base.reqSendMail("bob", "title", "body", ITEM, 1)
        h.engine.step()  # recipient row -> take asked, receipt pending
        self.assertEqual(list(h.base._mailSends), [1])
        self.assertEqual(h.bagCount(ITEM), 3)
        h.engine.queue = []  # the take message dies with the cell
        h.base.onLoseCell()
        self.assertEqual(h.base._mailSends, {})
        h.base.cell = None  # onLoseCell clears the real entity's cell ref
        h.base.onMailItemsTaken(1, 1)  # a late receipt is stale, not a send
        self.assertEqual(h.client.results, [(mail.MAIL_OP_SENT, 0, 0, "no-cell")])
        self.assertEqual(h.engine.created, [])
        self.assertEqual(h.bagCount(ITEM), 3)

    def test_cell_take_is_all_or_nothing(self):
        h = self.harness()
        h.cell.base = ReceiptBase()
        h.cell.bag.addItem(ITEM, 1)
        h.cell.mailTakeItems(1, [{"itemId": ITEM, "count": 1}, {"itemId": OTHER_ITEM, "count": 1}])
        self.assertEqual(h.cell.base.receipts, [("taken", 1, 0)])
        self.assertEqual(h.bagCount(ITEM), 1)  # put back
        h.cell.mailTakeItems(2, [{"itemId": ITEM, "count": 0}])
        h.cell.mailTakeItems(3, [{"itemId": ITEM, "count": -1}])
        self.assertEqual(h.cell.base.receipts[1:], [("taken", 2, 0), ("taken", 3, 0)])
        h.cell.mailTakeItems(4, [{"itemId": ITEM, "count": 2}])
        self.assertEqual(h.cell.base.receipts[3], ("taken", 4, 0))  # partial -> refunded
        self.assertEqual(h.bagCount(ITEM), 1)
        h.cell.bag.addItem(OTHER_ITEM, 1)
        h.cell.mailTakeItems(5, [{"itemId": ITEM, "count": 1}, {"itemId": OTHER_ITEM, "count": 1}])
        self.assertEqual(h.cell.base.receipts[4], ("taken", 5, 1))
        self.assertEqual(h.bagCount(ITEM), 0)
        self.assertEqual(h.bagCount(OTHER_ITEM), 0)

    def test_cell_grant_is_all_or_nothing(self):
        """2026-12-01 review fix: the claim grant used to loop addItem,
        whose overflow is dropped, while the row was already CLAIMED --
        a full bag lost the attachments for good. The grant is replayed
        on a copy first: any entry without room refuses the whole grant
        (ok=0, bag untouched); a fitting grant lands whole."""
        h = self.harness()
        h.cell.base = ReceiptBase()
        full = [{"itemId": OTHER_ITEM, "count": 99} for _ in range(DEMO_BAG_CAPACITY)]
        # the live bag holds copies: an in-place mutation by the grant
        # would not show through shared slot dicts
        h.cell.bag.items = [dict(slot) for slot in full]
        h.cell.mailGrantItems(1, [{"itemId": ITEM, "count": 1}])
        self.assertEqual(h.cell.base.receipts, [("granted", 1, 0)])
        self.assertEqual(h.cell.bag.items, full)  # untouched
        # room for the first entry only: still refused whole
        h.cell.bag.items = full[:-1] + [{"itemId": ITEM, "count": 98}]
        h.cell.mailGrantItems(2, [{"itemId": ITEM, "count": 1}, {"itemId": ITEM, "count": 5}])
        self.assertEqual(h.cell.base.receipts[-1], ("granted", 2, 0))
        self.assertEqual(h.bagCount(ITEM), 98)
        # bad entries refuse before the bag is consulted
        h.cell.mailGrantItems(3, [{"itemId": ITEM, "count": 0}])
        h.cell.mailGrantItems(4, [{"itemId": 0, "count": 1}])
        self.assertEqual(h.cell.base.receipts[2:], [("granted", 3, 0), ("granted", 4, 0)])
        # a fitting multi-slot grant lands whole
        h.cell.bag.items = []
        h.cell.mailGrantItems(5, [{"itemId": ITEM, "count": 150}, {"itemId": OTHER_ITEM, "count": 2}])
        self.assertEqual(h.cell.base.receipts[-1], ("granted", 5, 1))
        self.assertEqual(h.bagCount(ITEM), 150)
        self.assertEqual(h.bagCount(OTHER_ITEM), 2)
        self.assertEqual(len(h.cell.bag.items), 3)


class MailClaimFlowTests(HarnessTestCase):
    def setUp(self):
        self.h = self.harness()
        self.h.seedMail(77, [(ITEM, 2)])

    def test_double_claim_grants_once_and_the_second_is_busy(self):
        h = self.h
        h.base.reqClaimMail(77)
        h.base.reqClaimMail(77)
        # the busy guard is synchronous: one SELECT, one deny, nothing awaited
        self.assertEqual(h.results(mail.MAIL_OP_CLAIMED), [(mail.MAIL_OP_CLAIMED, 77, 0, "busy")])
        self.assertEqual(len(h.db.log), 1)
        self.assertEqual(h.bagCount(ITEM), 0)
        h.engine.drain()
        self.assertEqual(h.results(mail.MAIL_OP_CLAIMED)[-1], (mail.MAIL_OP_CLAIMED, 77, 1, "claimed"))
        self.assertEqual(h.bagCount(ITEM), 2)
        self.assertEqual([c[0] for c in h.cellProxy.calls], ["mailGrantItems"])
        self.assertEqual(h.db.mails[77]["state"], mail.MAIL_STATE_CLAIMED)
        # the row is CLAIMED now: a third claim pays nothing
        h.base.reqClaimMail(77)
        h.engine.drain()
        self.assertEqual(h.results(mail.MAIL_OP_CLAIMED)[-1][2:], (0, "already-claimed"))
        self.assertEqual(h.bagCount(ITEM), 2)
        self.assertEqual([c[0] for c in h.cellProxy.calls], ["mailGrantItems"])

    def test_reserve_update_precedes_the_grant(self):
        h = self.h
        h.base.reqClaimMail(77)
        self.assertTrue(h.engine.step())  # row SELECT -> reserve UPDATE issued
        self.assertEqual(h.db.log, [
            "SELECT sm_recipientDbid, sm_mailState FROM tbl_Mail WHERE id=77 LIMIT 1",
            mail.claim_reserve_sql(77, AVATAR_DBID)])
        self.assertEqual(h.bagCount(ITEM), 0)
        self.assertTrue(h.engine.step())  # UPDATE affected 1 -> attachment SELECT
        self.assertEqual(h.db.mails[77]["state"], mail.MAIL_STATE_CLAIMED)
        self.assertEqual(h.bagCount(ITEM), 0)  # reserved, still nothing granted
        self.assertTrue(h.engine.step())  # attachment rows -> grant lands
        self.assertEqual(h.bagCount(ITEM), 2)
        h.engine.drain()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_CLAIMED, 77, 1, "claimed")])
        self.assertFalse(h.base._claimHeld(77))

    def test_lost_race_grants_nothing_and_reverts_nothing(self):
        h = self.h
        h.db.raceClaimsFirst = True
        h.base.reqClaimMail(77)
        h.engine.drain()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_CLAIMED, 77, 0, "claim-failed")])
        self.assertEqual(h.bagCount(ITEM), 0)
        self.assertEqual(h.cellProxy.calls, [])
        updates = [s for s in h.db.log if s.startswith("UPDATE")]
        self.assertEqual(updates, [mail.claim_reserve_sql(77, AVATAR_DBID)])  # no release: nothing reserved
        self.assertFalse(h.base._claimHeld(77))

    def test_reserve_db_error_denies_claim_failed(self):
        h = self.h
        h.db.failUpdate = True
        h.base.reqClaimMail(77)
        h.engine.drain()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_CLAIMED, 77, 0, "claim-failed")])
        self.assertEqual(h.bagCount(ITEM), 0)
        self.assertFalse(h.base._claimHeld(77))

    def test_no_cell_denies_before_the_reserve(self):
        h = self.h
        h.base.cell = None
        h.base.reqClaimMail(77)
        h.engine.drain()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_CLAIMED, 77, 0, "no-cell")])
        self.assertEqual(h.db.log, ["SELECT sm_recipientDbid, sm_mailState FROM tbl_Mail WHERE id=77 LIMIT 1"])
        self.assertEqual(h.db.mails[77]["state"], mail.MAIL_STATE_UNREAD)

    def test_reservation_reverts_when_the_cell_vanishes_before_the_grant(self):
        h = self.h
        h.base.reqClaimMail(77)
        h.engine.step()
        h.engine.step()  # reserved CLAIMED
        self.assertEqual(h.db.mails[77]["state"], mail.MAIL_STATE_CLAIMED)
        h.base.cell = None
        h.engine.drain()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_CLAIMED, 77, 0, "no-cell")])
        self.assertEqual(h.db.log[-1], mail.claim_release_sql(77, AVATAR_DBID))
        self.assertEqual(h.db.mails[77]["state"], mail.MAIL_STATE_UNREAD)  # claimable again
        self.assertEqual(h.bagCount(ITEM), 0)
        self.assertFalse(h.base._claimHeld(77))
        # the cell is back: the same mail claims normally
        h.base.cell = h.cellProxy
        h.base.reqClaimMail(77)
        h.engine.drain()
        self.assertEqual(h.client.results[-1], (mail.MAIL_OP_CLAIMED, 77, 1, "claimed"))
        self.assertEqual(h.bagCount(ITEM), 2)

    def test_bad_attachments_release_the_reservation(self):
        h = self.h
        h.db.attachments[77] = []
        h.base.reqClaimMail(77)
        h.engine.drain()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_CLAIMED, 77, 0, "bad-attach")])
        self.assertEqual(h.db.mails[77]["state"], mail.MAIL_STATE_UNREAD)
        self.assertEqual(h.db.log[-1], mail.claim_release_sql(77, AVATAR_DBID))
        self.assertEqual(h.cellProxy.calls, [])

    def test_cell_loss_mid_claim_releases_and_ignores_the_late_rows(self):
        """The loss itself answers the pending claim (the grant receipt
        that would have answered it died with the cell), and the late
        attachment rows grant nothing even when a new cell already
        exists: the row is UNREAD again, so a grant would mint the
        attachments and leave a claimable mail behind (a second claim
        would grant twice)."""
        h = self.h
        h.base.reqClaimMail(77)
        h.engine.step()
        h.engine.step()  # reserved, attachment SELECT in flight
        h.base.onLoseCell()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_CLAIMED, 77, 0, "no-cell")])
        self.assertEqual(h.db.log[-1], mail.claim_release_sql(77, AVATAR_DBID))
        h.base.cell = h.cellProxy  # a respawned cell exists when the rows arrive
        h.engine.drain()  # the attachment rows arrive after the release
        self.assertEqual(h.client.results, [(mail.MAIL_OP_CLAIMED, 77, 0, "no-cell")])  # answered ONCE
        self.assertEqual(h.db.log[-1], mail.claim_release_sql(77, AVATAR_DBID))  # released ONCE
        self.assertEqual(h.db.mails[77]["state"], mail.MAIL_STATE_UNREAD)
        self.assertEqual(h.cellProxy.calls, [])
        h.base.onMailItemsGranted(77, 1)  # a grant that never happened
        self.assertEqual(len(h.client.results), 1)
        self.assertEqual(h.bagCount(ITEM), 0)
        self.assertFalse(h.base._claimHeld(77))

    def test_cell_loss_after_the_grant_was_sent_answers_the_pending_claim(self):
        """The grant left for the cell but its receipt never comes back
        (the cell died processing it): the loss releases the row and
        answers the claim no-cell -- the client used to wait forever."""
        h = self.h
        h.cellProxy.defer = True
        h.base.reqClaimMail(77)
        for _ in range(3):
            self.assertTrue(h.engine.step())  # row, reserve, attachment rows -> grant queued
        self.assertEqual(h.cellProxy.calls, [("mailGrantItems", 77)])
        self.assertEqual(h.client.results, [])
        self.assertEqual(h.db.mails[77]["state"], mail.MAIL_STATE_CLAIMED)
        h.base.onLoseCell()
        h.base.cell = None
        self.assertEqual(h.client.results, [(mail.MAIL_OP_CLAIMED, 77, 0, "no-cell")])
        self.assertEqual(h.db.log[-1], mail.claim_release_sql(77, AVATAR_DBID))
        self.assertEqual(h.db.mails[77]["state"], mail.MAIL_STATE_UNREAD)
        self.assertFalse(h.base._claimHeld(77))
        # the queued grant still runs in the harness (the real cell is gone
        # by now): its receipt finds no reservation and changes nothing
        h.engine.drain()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_CLAIMED, 77, 0, "no-cell")])
        self.assertEqual(h.db.mails[77]["state"], mail.MAIL_STATE_UNREAD)

    def test_pending_probe_lookup_does_not_block_another_row(self):
        """2026-12-01 real-machine finding: the drill fires a bogus
        reqClaimMail(4242424242) (not-found anchor) and then claims its
        real mail; dbmgr answers on a thread pool, so the probe's row can
        come back AFTER the real claim started. The guard is per row, so
        the real claim proceeds while the probe is still pending."""
        h = self.h
        h.base.reqClaimMail(4242424242)  # the probe: its SELECT is in flight
        h.base.reqClaimMail(77)  # NOT busy: another row
        self.assertEqual(h.results(mail.MAIL_OP_CLAIMED), [])
        self.assertTrue(h.base._claimHeld(4242424242))
        self.assertTrue(h.base._claimHeld(77))
        # deliver the real row first, the probe's row lands last
        h.engine.queue.append(h.engine.queue.pop(0))
        h.engine.step()  # row 77 -> reserve UPDATE
        h.engine.step()  # probe row -> not-found deny (77 still held)
        self.assertEqual(h.results(mail.MAIL_OP_CLAIMED),
                         [(mail.MAIL_OP_CLAIMED, 4242424242, 0, "not-found")])
        self.assertFalse(h.base._claimHeld(4242424242))
        self.assertTrue(h.base._claimHeld(77))
        h.engine.drain()
        self.assertEqual(h.results(mail.MAIL_OP_CLAIMED)[-1], (mail.MAIL_OP_CLAIMED, 77, 1, "claimed"))
        self.assertEqual(h.bagCount(ITEM), 2)
        self.assertFalse(h.base._claimHeld(77))
        # a second claim of the probe row is free again too
        h.base.reqClaimMail(4242424242)
        h.engine.drain()
        self.assertEqual(h.results(mail.MAIL_OP_CLAIMED)[-1][2:], (0, "not-found"))

    def test_stray_grant_receipts_are_not_claims(self):
        h = self.h
        h.base.onMailItemsGranted(0, 1)  # the send-failure refund rides this face
        h.base.onMailItemsGranted(77, 1)
        h.base.onMailItemsGranted(78, 0)  # a refused refund with nothing in flight
        self.assertEqual(h.client.results, [])
        self.assertFalse(h.base._claimHeld(0) or h.base._claimHeld(77))  # nothing armed

    def test_foreign_or_claimed_rows_refuse_before_any_update(self):
        h = self.h
        h.seedMail(78, [(ITEM, 1)], owner=99)
        h.seedMail(79, [(ITEM, 1)], state=mail.MAIL_STATE_CLAIMED)
        for dbid in (78, 79):
            h.base.reqClaimMail(dbid)
            h.engine.drain()
            self.assertEqual(h.results(mail.MAIL_OP_CLAIMED)[-1][2:],
                             (0, "not-owner" if dbid == 78 else "already-claimed"))
        self.assertEqual([s for s in h.db.log if s.startswith("UPDATE")], [])
        self.assertEqual(h.cellProxy.calls, [])
        self.assertEqual(h.bagCount(ITEM), 0)

    def test_full_bag_refuses_the_claim_and_the_mail_stays_claimable(self):
        """2026-12-01 review fix: the grant used to drop overflow while
        the row was already CLAIMED -- a full bag ate the mail. Now the
        cell refuses the grant whole (ok=0), the base reverts the row to
        UNREAD and the deny says no-bag; with room the same mail claims."""
        h = self.h
        full = [{"itemId": OTHER_ITEM, "count": 99} for _ in range(DEMO_BAG_CAPACITY)]
        h.cell.bag.items = list(full)
        h.base.reqClaimMail(77)
        h.engine.drain()
        self.assertEqual(h.client.results, [(mail.MAIL_OP_CLAIMED, 77, 0, "no-bag")])
        self.assertEqual([c[0] for c in h.cellProxy.calls], ["mailGrantItems"])
        self.assertEqual(h.cell.bag.items, full)  # nothing dropped in, nothing lost
        self.assertEqual(h.db.mails[77]["state"], mail.MAIL_STATE_UNREAD)  # claimable again
        self.assertEqual(h.db.log[-1], mail.claim_release_sql(77, AVATAR_DBID))
        self.assertFalse(h.base._claimHeld(77))
        # room again: the same mail claims normally
        h.cell.bag.items = full[:-1]
        h.base.reqClaimMail(77)
        h.engine.drain()
        self.assertEqual(h.client.results[-1], (mail.MAIL_OP_CLAIMED, 77, 1, "claimed"))
        self.assertEqual(h.bagCount(ITEM), 2)
        self.assertEqual(h.db.mails[77]["state"], mail.MAIL_STATE_CLAIMED)


class MailDrillFlowTests(HarnessTestCase):
    def test_drill_seeds_the_bag_then_takes_it_back_twice(self):
        h = self.harness()
        h.db.avatars["alice"] = AVATAR_DBID
        h.base.reqMailDrill()
        # the seed is the FIRST base->cell call, ahead of the two takes
        # (those follow the recipient lookups, which are async)
        self.assertEqual(h.cellProxy.calls, [("containerSeedItems", ITEM)])
        self.assertEqual(h.bagCount(ITEM), mail.DRILL_MAIL_SEED_COUNT)
        self.assertEqual(h.db.log[0], "SELECT sm_recipientDbid, sm_mailState FROM tbl_Mail WHERE id=4242424242 LIMIT 1")
        h.engine.drain()
        # channel order: seed, the two takes, then mail A's claim grant
        self.assertEqual([c[0] for c in h.cellProxy.calls],
                         ["containerSeedItems", "mailTakeItems", "mailTakeItems", "mailGrantItems"])
        # the drill walks send -> fetch -> claim -> delete -> verify
        self.assertTrue(h.base._mailDrillDone)
        self.assertFalse(h.base._mailDrillGaveUp)
        self.assertEqual(h.bagCount(ITEM), 1)  # 2 seeded - 2 sent + 1 claimed back
        self.assertEqual(len(h.db.mails), 1)  # letter B stays, mail A deleted
        self.assertEqual(len(h.results(mail.MAIL_OP_SENT)), 2)
        self.assertEqual([r[2:] for r in h.results(mail.MAIL_OP_SENT)], [(1, "sent"), (1, "sent")])
        self.assertEqual([r[2:] for r in h.results(mail.MAIL_OP_CLAIMED)], [(0, "not-found"), (1, "claimed")])
        self.assertEqual([r[2:] for r in h.results(mail.MAIL_OP_DELETED)], [(1, "deleted")])

    def test_drill_survives_a_late_probe_row(self):
        """2026-12-01 real-machine finding (bot2011): the drill's bogus
        probe row came back from dbmgr AFTER the drill asked its real
        claim, and the avatar-wide busy guard denied that real claim ->
        GAVE UP at the claim stage, the drill mail stayed UNREAD. The
        guard is per row now: the real claim proceeds regardless."""
        h = self.harness()
        h.db.avatars["alice"] = AVATAR_DBID
        h.base.reqMailDrill()
        probe = h.engine.queue.pop(0)  # the probe's not-found row, held back
        real = h.base.reqClaimMail

        def lateProbe(mailDbid):
            if mailDbid != 4242424242:
                # the real claim is being asked: the probe's row lands now
                h.engine.queue.append(probe)
            return real(mailDbid)

        h.base.reqClaimMail = lateProbe
        h.engine.drain()
        self.assertTrue(h.base._mailDrillDone)
        self.assertFalse(h.base._mailDrillGaveUp)
        self.assertEqual(h.results(mail.MAIL_OP_CLAIMED)[-1][2:], (1, "claimed"))
        self.assertEqual([r[2:] for r in h.results(mail.MAIL_OP_CLAIMED)],
                         [(0, "not-found"), (1, "claimed")])
        self.assertEqual(len(h.db.mails), 1)  # letter B stays, mail A deleted
        self.assertEqual([row["title"] for row in h.db.mails.values()], ["letter-alice"])

    def test_drill_targets_its_own_mail_whatever_the_id_order(self):
        """2026-12-01 real-machine finding (bot7/bot10): the two sends'
        recipient lookups come back from the dbmgr thread pool in any
        order, so the letter can land with the LOWER id; picking the
        first UNREAD row by id then deleted the letter and left the
        drill mail behind. The drill finds its own mail by title."""
        h = self.harness()
        h.db.avatars["alice"] = AVATAR_DBID
        h.base.reqMailDrill()
        # queue: probe row, drill lookup, letter lookup -> answer the
        # letter first, so the letter takes the lower dbid
        probe, drill, letter = h.engine.queue[:3]
        h.engine.queue[:3] = [probe, letter, drill]
        h.engine.drain()
        self.assertTrue(h.base._mailDrillDone)
        self.assertFalse(h.base._mailDrillGaveUp)
        [(letterDbid, letter)] = list(h.db.mails.items())
        self.assertEqual(letter["title"], "letter-alice")  # the drill mail went
        claimed = [r[1] for r in h.results(mail.MAIL_OP_CLAIMED) if r[2]]
        deleted = [r[1] for r in h.results(mail.MAIL_OP_DELETED)]
        self.assertEqual(claimed, deleted)  # the row claimed is the row deleted
        self.assertGreater(deleted[0], letterDbid)  # ...and it is NOT the lower id

    def test_drill_without_cell_gives_up_honestly(self):
        h = self.harness()
        h.base.cell = None
        h.db.avatars["alice"] = AVATAR_DBID
        h.base.reqMailDrill()
        self.assertEqual(h.cellProxy.calls, [])
        for _ in range(mail.DRILL_MAIL_TRIES + 2):
            h.base._mailDrillPoll()
        h.engine.drain()
        self.assertTrue(h.base._mailDrillGaveUp)
        self.assertEqual(h.engine.created, [])
        self.assertEqual([r[3] for r in h.results(mail.MAIL_OP_SENT)], ["no-cell", "no-cell"])


class AccountSelectFlowTests(HarnessTestCase):
    def setUp(self):
        self.h = self.harness()
        self.given = []
        self.account = self.h.accountModule.Account.__new__(self.h.accountModule.Account)
        self.account.id = 1
        self.account.databaseID = AVATAR_DBID
        self.account.avatars = []
        self.account.client = object()
        self.account.giveClientTo = lambda avatar: self.given.append(avatar)
        self.account.reqCreateAvatar = lambda name, race: self.created.append((name, race))
        self.created = []
        # race drill state a real __init__ sets (DEMO-GAME-069); a held
        # drill select skips the regular create
        self.account._raceDrillArmed = False
        self.account._raceDrillName = ""

    def test_held_drill_select_skips_the_regular_create(self):
        # DEMO-GAME-069: the drill account keeps its select held (no
        # regular avatar); the drill creates its own named row instead
        self.account._raceDrillArmed = True
        self.account.reqSelectAvatar("")
        self.h.engine.drain()
        self.assertEqual(self.created, [])

    def test_select_hands_over_only_an_owned_restored_avatar(self):
        owned = FakeAvatar(1, 55, "alice")
        foreign = FakeAvatar(2, 66, "mallory")
        self.h.engine.entities = {1: owned, 2: foreign}
        self.h.db.rosters[AVATAR_DBID] = [(55, "alice")]
        self.account.reqSelectAvatar("alice")
        self.assertEqual(self.h.db.log, [
            "SELECT sm_dbid, sm_name FROM tbl_Account_avatars WHERE parentID=%i" % AVATAR_DBID])
        self.assertEqual(self.given, [])  # nothing handed over before the proof
        self.h.engine.drain()
        self.assertEqual(self.given, [owned])
        self.assertEqual(owned.entered, 1)  # the restored avatar gets its cell
        self.assertEqual(foreign.client, None)
        self.assertEqual(foreign.entered, 0)
        self.assertEqual(self.h.engine.loaded, [])
        self.assertEqual(self.created, [])

    def test_account_without_roster_rows_never_adopts_a_restored_avatar(self):
        foreign = FakeAvatar(2, 66, "mallory")
        self.h.engine.entities = {2: foreign}
        self.account.reqSelectAvatar("")
        self.h.engine.drain()
        self.assertEqual(self.given, [])
        self.assertEqual(foreign.entered, 0)
        self.assertEqual(self.h.engine.loaded, [])
        self.assertEqual(self.created, [("bot1", 1)])  # a true miss creates

    def test_named_miss_creates_under_the_requested_name(self):
        self.h.engine.entities = {}
        self.h.db.rosters[AVATAR_DBID] = [(55, "alice")]
        self.account.reqSelectAvatar("bob")
        self.h.engine.drain()
        self.assertEqual(self.given, [])
        self.assertEqual(self.h.engine.loaded, [])
        self.assertEqual(self.created, [("bob", 1)])

    def test_owned_row_not_in_the_world_is_read_from_db(self):
        self.h.engine.entities = {}
        self.h.db.rosters[AVATAR_DBID] = [(55, "alice"), (56, "bob")]
        self.account.reqSelectAvatar("bob")
        self.h.engine.drain()
        self.assertEqual([(t, d) for t, d, _cb in self.h.engine.loaded], [("Avatar", 56)])
        self.assertEqual(self.given, [])
        self.assertEqual(self.created, [])
        # empty name = first roster row (the roster rule)
        self.account.reqSelectAvatar("")
        self.h.engine.drain()
        self.assertEqual([(t, d) for t, d, _cb in self.h.engine.loaded], [("Avatar", 56), ("Avatar", 55)])

    def test_failed_roster_query_fails_closed(self):
        foreign = FakeAvatar(2, 66, "mallory")
        self.h.engine.entities = {2: foreign}
        self.h.db.failNext = True
        self.account.reqSelectAvatar("mallory")
        self.h.engine.drain()
        self.assertEqual(self.given, [])
        self.assertEqual(self.h.engine.loaded, [])
        self.assertEqual(self.created, [("mallory", 1)])

    def test_roster_hit_reads_from_db_without_the_roster_query(self):
        self.account.avatars = [{"name": "alice", "dbid": 55}]
        self.account.reqSelectAvatar("alice")
        self.assertEqual(self.h.db.log, [])
        self.assertEqual([(t, d) for t, d, _cb in self.h.engine.loaded], [("Avatar", 55)])


class MailItemInfoWireTests(unittest.TestCase):
    def test_base_mail_array_boundaries_include_item_info_uuid(self):
        with open(os.path.join(SCRIPTS, "base", "Avatar.py"), encoding="utf-8") as f:
            source = f.read()
        self.assertGreaterEqual(source.count("cultivation.make_item_info("), 4)
        self.assertIn("KBEngine.genUUID64", source)


if __name__ == "__main__":
    unittest.main()
