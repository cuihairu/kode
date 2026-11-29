# -*- coding: utf-8 -*-
import KBEngine
from KBEDebug import *


class Mail(KBEngine.Entity):
	"""Mail row carrier (DEMO-GAME-037).

	The entity is the schema writer: the sender's Avatar creates it
	locally with the mail payload, writeToDB (with the sender's
	callback, the reqCreateSect shape -- the engine has no default
	onDBWrite hook) lands the tbl_Mail row plus the tbl_Mail_attachments
	child rows, and the callback destroys it -- destroy() defaults to
	deleteFromDB=False, so the row outlives the entity and the mailbox
	is the database itself. Recipients never load this entity; they act
	on rows through executeRawDatabaseCommand (Avatar base faces)."""

	def __init__(self):
		KBEngine.Entity.__init__(self)
		msg = (f"Mail[{self.id}] created sender={self.senderName}({self.senderDbid}) "
			   f"recipient={self.recipientName}({self.recipientDbid}) "
			   f"attachments={list(self.attachments)}")
		evidenceLog(msg)

	def onDestroy(self):
		DEBUG_MSG(f"Mail[{self.id}].onDestroy dbid={self.databaseID}")
