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


if __name__ == "__main__":
    unittest.main()
