# -*- coding: utf-8 -*-
"""Mailbox pure rule face (DEMO-GAME-037).

A mail is a base-only persistent Mail entity: creating it and calling
writeToDB lands one tbl_Mail row (plus a tbl_Mail_attachments child
row per ARRAY<ITEM_INFO> element, the engine nested-table shape proven
live in DEMO-GAME-035 as tbl_Sect_questBoard id/parentID/sm_*). The
live Mail entity destroys right after the write lands: destroy()
defaults to deleteFromDB=False, so the row outlives the entity and the
mailbox is the database itself. Recipients interact with rows through
executeRawDatabaseCommand (fetch/claim/delete) -- the same admin face
the arena referee uses. This module holds the validation rules, the
state machine and the row decoders so the entity scripts stay thin;
pinned by tests/python/test_mail_rules.py.
"""

# tbl_Mail.sm_mailState (UINT8)
MAIL_STATE_UNREAD = 0   # attachment not claimed yet
MAIL_STATE_CLAIMED = 1  # attachments granted into the bag

# Send validation caps (demo scale; honest DENY beyond)
MAIL_TITLE_MIN = 1
MAIL_TITLE_MAX = 32
MAIL_BODY_MAX = 256
MAIL_ATTACH_MAX = 4
MAIL_ATTACH_COUNT_MAX = 99

# Drill pacing (bots acceptance drill, same shape as the quest drill)
DRILL_MAIL_POLL_SECS = 1.5
DRILL_MAIL_TRIES = 20
# Drill seed (2026-12-01 review fix): the send face takes attachments out
# of the real bag, so the drill funds its own two attached sends first
# (one stack each: mail A claimed+deleted, mail B stays in the box)
DRILL_MAIL_SEED_COUNT = 2

# onMailResult op codes (client push; flat UINT8 so bots can count)
MAIL_OP_SENT = 1
MAIL_OP_CLAIMED = 2
MAIL_OP_DELETED = 3


def validate_send(title, body, attachments):
    """Return (ok, reason) for a send request.

    reasons: bad-title / bad-body / bad-attach / too-many-attach.
    attachments = [(itemId, count)] tuples already normalized by the
    caller (the exposed face takes flat ids and builds them)."""
    title = (title or "").strip()
    body = (body or "").strip()
    if not (MAIL_TITLE_MIN <= len(title) <= MAIL_TITLE_MAX):
        return False, "bad-title"
    if len(body) > MAIL_BODY_MAX:
        return False, "bad-body"
    if attachments is None:
        attachments = []
    if len(attachments) > MAIL_ATTACH_MAX:
        return False, "too-many-attach"
    for item in attachments:
        itemId, count = item
        if not isinstance(itemId, int) or itemId <= 0:
            return False, "bad-attach"
        if not isinstance(count, int) or not (1 <= count <= MAIL_ATTACH_COUNT_MAX):
            return False, "bad-attach"
    return True, ""


# Recipient addressing (2026-12-01 review fix): the lookup splices the
# name into a SELECT literal, so the name is gated BEFORE the DB call and
# the literal is escaped as defence in depth. The project has no
# avatar-name regex at creation (base/Account.reqCreateAvatar stores the
# raw string); the only name constraint in the defs is Avatar.def name
# DatabaseLength 64 (tbl_Avatar.sm_name VARCHAR(64)) -- a longer name can
# never be a stored avatar, so it is refused without a query.
RECIPIENT_NAME_MAX = 64


def normalize_recipient(name):
    """Return (recipient, reason): the name to look up, or "" and a deny
    reason (bad-recipient). Strips surrounding whitespace like the
    title/body faces; refuses non-strings, control characters, empty and
    over-long names."""
    if not isinstance(name, str):
        return "", "bad-recipient"
    name = name.strip()
    if not name or len(name) > RECIPIENT_NAME_MAX:
        return "", "bad-recipient"
    for ch in name:
        if ord(ch) < 0x20 or ord(ch) == 0x7F:
            return "", "bad-recipient"
    return name, ""


def sql_string(value):
    """Escape a str into a single-quoted MySQL literal for the raw-command
    face (it has no bind parameters). Backslash doubles first; the quote
    doubles ANSI-style ('') which holds under both default and
    NO_BACKSLASH_ESCAPES sql_mode. Non-strings degrade to ''."""
    if not isinstance(value, str):
        value = ""
    out = []
    for ch in value:
        if ch == "\\":
            out.append("\\\\")
        elif ch == "'":
            out.append("''")
        else:
            out.append(ch)
    return "'%s'" % "".join(out)


def recipient_lookup_sql(recipient):
    """The recipient dbid query for an already normalized name."""
    return f"SELECT id FROM tbl_Avatar WHERE sm_name={sql_string(recipient)} LIMIT 1"


def can_claim(state, recipientDbid, callerDbid):
    """Claim gate: the row must belong to the caller and still hold the
    attachment (state unread). reasons: not-owner / already-claimed."""
    if recipientDbid != callerDbid:
        return False, "not-owner"
    if state != MAIL_STATE_UNREAD:
        return False, "already-claimed"
    return True, ""


def can_delete(recipientDbid, callerDbid):
    """Delete gate: owner only, allowed in any state. reason: not-owner."""
    if recipientDbid != callerDbid:
        return False, "not-owner"
    return True, ""


def claim_reserve_sql(mailDbid, callerDbid):
    """The claim state flip as ONE conditional statement (2026-12-01 review
    fix: the grant used to precede this write, so two claims racing on one
    row both granted). Only an UNREAD row owned by the caller flips to
    CLAIMED; the caller must read affectedRows == 1 BEFORE granting -- 0
    means another claim (or a delete) won the row and nothing may be
    granted. int() keeps the def-typed UINT64 ids numeric (a non-number
    raises instead of splicing)."""
    return ("UPDATE tbl_Mail SET sm_mailState=%i WHERE id=%i "
            "AND sm_recipientDbid=%i AND sm_mailState=%i"
            % (MAIL_STATE_CLAIMED, int(mailDbid), int(callerDbid),
               MAIL_STATE_UNREAD))


def claim_release_sql(mailDbid, callerDbid):
    """The revert for a reservation whose grant cannot happen (no cell /
    bad attachment rows): only a CLAIMED row owned by the caller flips
    back to UNREAD, so the mail stays claimable instead of wedged."""
    return ("UPDATE tbl_Mail SET sm_mailState=%i WHERE id=%i "
            "AND sm_recipientDbid=%i AND sm_mailState=%i"
            % (MAIL_STATE_UNREAD, int(mailDbid), int(callerDbid),
               MAIL_STATE_CLAIMED))


def attachments_of_rows(rows):
    """Decode tbl_Mail_attachments SELECT rows into (itemId, count)
    tuples. Row cells arrive as bytes through executeRawDatabaseCommand
    (DEMO-GAME-022 finding), so both columns go through int()."""
    out = []
    for row in rows or []:
        if row is None or len(row) < 2:
            continue
        out.append((int(row[0]), int(row[1])))
    return out


def header_of_row(row):
    """Decode one tbl_Mail SELECT row (id, sm_senderName, sm_title,
    sm_mailState) into flat push fields; bytes cells go through
    int()/bytes decode like attachments_of_rows."""
    if row is None or len(row) < 4:
        return None
    sender = row[1]
    if isinstance(sender, bytes):
        sender = sender.decode("utf-8", "replace")
    title = row[2]
    if isinstance(title, bytes):
        title = title.decode("utf-8", "replace")
    return int(row[0]), sender, title, int(row[3])
