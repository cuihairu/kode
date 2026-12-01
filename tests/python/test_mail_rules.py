# -*- coding: utf-8 -*-
"""Pure-rule pin for the mailbox face (DEMO-GAME-037).

Runs against templates/assets/scripts/common/mail.py via the shared
pytest conftest path setup (same layout as test_arena_rules /
test_npc_rules).
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "..", "..", "templates", "assets", "scripts", "common"))
import mail  # noqa: E402


class MailStateTests(unittest.TestCase):
    def test_state_ladder_is_stable(self):
        # tbl_Mail.sm_mailState is a persisted UINT8; renumbering would
        # resurrect claimed attachments (a claimed row read as unread
        # pays out twice).
        self.assertEqual(mail.MAIL_STATE_UNREAD, 0)
        self.assertEqual(mail.MAIL_STATE_CLAIMED, 1)

    def test_op_codes_are_stable(self):
        # The bots drill counts these op codes in its evidence face.
        self.assertEqual(mail.MAIL_OP_SENT, 1)
        self.assertEqual(mail.MAIL_OP_CLAIMED, 2)
        self.assertEqual(mail.MAIL_OP_DELETED, 3)


class ValidateSendTests(unittest.TestCase):
    def test_plain_letter_ok(self):
        ok, reason = mail.validate_send("hello", "body text", [])
        self.assertTrue(ok)
        self.assertEqual(reason, "")

    def test_title_bounds(self):
        self.assertEqual(mail.validate_send("", "b", [])[1], "bad-title")
        self.assertEqual(
            mail.validate_send("x" * (mail.MAIL_TITLE_MAX + 1), "b", [])[1],
            "bad-title")
        ok, _ = mail.validate_send("x" * mail.MAIL_TITLE_MAX, "b", [])
        self.assertTrue(ok)

    def test_body_cap(self):
        self.assertEqual(
            mail.validate_send("t", "b" * (mail.MAIL_BODY_MAX + 1), [])[1],
            "bad-body")

    def test_attachment_count_cap(self):
        atts = [(1, 1)] * (mail.MAIL_ATTACH_MAX + 1)
        self.assertEqual(mail.validate_send("t", "b", atts)[1], "too-many-attach")
        ok, _ = mail.validate_send("t", "b", [(1, 1)] * mail.MAIL_ATTACH_MAX)
        self.assertTrue(ok)

    def test_attachment_member_shape(self):
        self.assertEqual(mail.validate_send("t", "b", [(0, 1)])[1], "bad-attach")
        self.assertEqual(mail.validate_send("t", "b", [(1, 0)])[1], "bad-attach")
        self.assertEqual(
            mail.validate_send("t", "b", [(1, mail.MAIL_ATTACH_COUNT_MAX + 1)])[1],
            "bad-attach")
        self.assertEqual(mail.validate_send("t", "b", [(1, "2")])[1], "bad-attach")


class ClaimGateTests(unittest.TestCase):
    def test_not_owner_denied(self):
        ok, reason = mail.can_claim(
            mail.MAIL_STATE_UNREAD, recipientDbid=7, callerDbid=9)
        self.assertFalse(ok)
        self.assertEqual(reason, "not-owner")

    def test_already_claimed_denied(self):
        ok, reason = mail.can_claim(
            mail.MAIL_STATE_CLAIMED, recipientDbid=7, callerDbid=7)
        self.assertFalse(ok)
        self.assertEqual(reason, "already-claimed")

    def test_owner_unread_ok(self):
        ok, reason = mail.can_claim(
            mail.MAIL_STATE_UNREAD, recipientDbid=7, callerDbid=7)
        self.assertTrue(ok)
        self.assertEqual(reason, "")

    def test_delete_owner_only_any_state(self):
        ok, reason = mail.can_delete(recipientDbid=7, callerDbid=8)
        self.assertFalse(ok)
        self.assertEqual(reason, "not-owner")
        for state in (mail.MAIL_STATE_UNREAD, mail.MAIL_STATE_CLAIMED):
            ok, reason = mail.can_delete(recipientDbid=7, callerDbid=7)
            self.assertTrue(ok)
            self.assertEqual(reason, "")


class RowDecoderTests(unittest.TestCase):
    def test_attachments_bytes_cells(self):
        # executeRawDatabaseCommand returns row cells as bytes
        # (DEMO-GAME-022 finding): the decoder must int() both columns.
        rows = [(b"1", b"3"), (b"2", b"1")]
        self.assertEqual(mail.attachments_of_rows(rows), [(1, 3), (2, 1)])

    def test_attachments_empty_and_ragged(self):
        self.assertEqual(mail.attachments_of_rows(None), [])
        self.assertEqual(mail.attachments_of_rows([]), [])
        self.assertEqual(mail.attachments_of_rows([None, (b"5", b"2")]), [(5, 2)])

    def test_header_bytes_decode(self):
        row = (b"12", "sender".encode("utf-8"), "title".encode("utf-8"), b"0")
        self.assertEqual(
            mail.header_of_row(row), (12, "sender", "title", 0))

    def test_header_short_row_is_none(self):
        self.assertIsNone(mail.header_of_row(None))
        self.assertIsNone(mail.header_of_row((b"1", b"s")))


class RecipientNameGateTests(unittest.TestCase):
    """2026-12-01 review fix: the recipient name feeds a SQL literal, so
    it is gated (normalize_recipient) AND escaped (sql_string) -- two
    independent layers."""

    def test_plain_name_passes_trimmed(self):
        self.assertEqual(mail.normalize_recipient("  bob "), ("bob", ""))

    def test_non_strings_denied(self):
        for bad in (None, 123, 1.5, ["bob"], (b"bob",), {"name": "bob"}):
            self.assertEqual(mail.normalize_recipient(bad), ("", "bad-recipient"), repr(bad))

    def test_empty_and_blank_denied(self):
        for bad in ("", " ", "\t\n"):
            self.assertEqual(mail.normalize_recipient(bad), ("", "bad-recipient"), repr(bad))

    def test_length_bound_is_the_def_database_length(self):
        # Avatar.def name <DatabaseLength> 64: no longer name can exist
        self.assertEqual(mail.RECIPIENT_NAME_MAX, 64)
        ok = "x" * mail.RECIPIENT_NAME_MAX
        self.assertEqual(mail.normalize_recipient(ok), (ok, ""))
        self.assertEqual(mail.normalize_recipient(ok + "x"), ("", "bad-recipient"))

    def test_control_characters_denied(self):
        for bad in ("a\x00b", "a\nb", "a\rb", "a\tb", "a\x1bb", "a\x7f", "\x00"):
            self.assertEqual(mail.normalize_recipient(bad), ("", "bad-recipient"), repr(bad))

    def test_quotes_are_not_control(self):
        # quotes pass the gate (names may hold them) -- the escape layer
        # owns them
        name, reason = mail.normalize_recipient("x' OR '1'='1' -- ")
        self.assertEqual(reason, "")
        self.assertEqual(name, "x' OR '1'='1' --")

    def test_unicode_name_passes(self):
        name, reason = mail.normalize_recipient("云中君")
        self.assertEqual((name, reason), ("云中君", ""))


class SqlLiteralTests(unittest.TestCase):
    """mysql literal escaping (default sql_mode): backslash doubles, the
    quote doubles ANSI-style ('') which also holds under
    NO_BACKSLASH_ESCAPES."""

    def test_plain(self):
        self.assertEqual(mail.sql_string("bob"), "'bob'")

    def test_quote_doubled(self):
        self.assertEqual(mail.sql_string("x' OR '1'='1' -- "), "'x'' OR ''1''=''1'' -- '")

    def test_backslash_doubled(self):
        # 'a\'b' would end the literal at the quote under default mode
        self.assertEqual(mail.sql_string("a\\'b"), "'a\\\\''b'")

    def test_double_quote_and_percent_untouched(self):
        self.assertEqual(mail.sql_string('say "hi" 100% _'), '\'say "hi" 100% _\'')

    def test_non_string_degrades_to_empty_literal(self):
        self.assertEqual(mail.sql_string(None), "''")
        self.assertEqual(mail.sql_string(123), "''")

    def test_mysql_round_trip(self):
        # decode the way MySQL does under default sql_mode: every hostile
        # name comes back as exactly itself -> nothing can break out
        def unquote(literal):
            body = literal[1:-1]
            out, i = [], 0
            while i < len(body):
                if body[i] == "\\" and i + 1 < len(body):
                    out.append(body[i + 1])
                    i += 2
                elif body[i:i + 2] == "''":
                    out.append("'")
                    i += 2
                else:
                    out.append(body[i])
                    i += 1
            return "".join(out)

        names = ["x' OR '1'='1' -- ", "a\\'b", "\\\\", "'; DROP TABLE tbl_Avatar; -- ",
                 "it's", "''", "\\' OR 1=1 -- ", "云中君"]
        for name in names:
            literal = mail.sql_string(name)
            self.assertEqual(unquote(literal), name, repr(name))

    def test_lookup_sql_is_one_escaped_literal(self):
        sql = mail.recipient_lookup_sql("x' OR '1'='1' -- ")
        self.assertEqual(
            sql, "SELECT id FROM tbl_Avatar WHERE sm_name='x'' OR ''1''=''1'' -- ' LIMIT 1")
        # the literal is closed exactly once at each end: no lone quote inside
        self.assertEqual(sql.count("'") % 2, 0)
        self.assertEqual(mail.recipient_lookup_sql("bob"),
                         "SELECT id FROM tbl_Avatar WHERE sm_name='bob' LIMIT 1")


class ClaimReserveSqlTests(unittest.TestCase):
    """The claim state flip is ONE conditional statement; the caller
    must read affected rows == 1 before granting."""

    def test_reserve_is_conditional_on_unread_and_owner(self):
        self.assertEqual(
            mail.claim_reserve_sql(77, 11),
            "UPDATE tbl_Mail SET sm_mailState=1 WHERE id=77 AND sm_recipientDbid=11 "
            "AND sm_mailState=0")

    def test_release_is_the_inverse(self):
        self.assertEqual(
            mail.claim_release_sql(77, 11),
            "UPDATE tbl_Mail SET sm_mailState=0 WHERE id=77 AND sm_recipientDbid=11 "
            "AND sm_mailState=1")

    def test_ids_coerce_to_numbers_only(self):
        # the def types are UINT64/UINT32: int() keeps the SQL numeric.
        # Numeric strings / bytes (engine-marshaled cells) coerce; a
        # hostile string or None can never reach the statement text.
        self.assertEqual(mail.claim_reserve_sql(2 ** 40, 5),
                         "UPDATE tbl_Mail SET sm_mailState=1 WHERE id=%i AND sm_recipientDbid=5 "
                         "AND sm_mailState=0" % 2 ** 40)
        self.assertEqual(mail.claim_reserve_sql("77", b"11"), mail.claim_reserve_sql(77, 11))
        for bad in (None, "77 OR 1=1", "77; DROP TABLE tbl_Mail", b"x", [77], object()):
            with self.assertRaises((TypeError, ValueError)):
                mail.claim_reserve_sql(bad, 11)
            with self.assertRaises((TypeError, ValueError)):
                mail.claim_release_sql(77, bad)

    def test_states_pin(self):
        self.assertEqual((mail.MAIL_STATE_UNREAD, mail.MAIL_STATE_CLAIMED), (0, 1))


class DrillSeedTests(unittest.TestCase):
    def test_drill_funds_two_attached_sends(self):
        # the send face takes real stacks now: the drill sends mail A and
        # mail B with one DEMO_DROP_ITEM_ID each
        self.assertEqual(mail.DRILL_MAIL_SEED_COUNT, 2)


if __name__ == "__main__":
    unittest.main()
