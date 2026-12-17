# -*- coding: utf-8 -*-
# Client entity script (in a real project it lives in the client app; kept here for kode's
# scripts/{base,cell,client} convention chain).
class Avatar(object):
	def __init__(self):
		print("Avatar client entity created")

	def onHPChanged(self, hp):
		print("Avatar.onHPChanged: %i" % hp)

	def onLevelUp(self, newLevel):
		print("Avatar.onLevelUp: %i" % newLevel)

	def onRealmUp(self, realm):
		print("Avatar.onRealmUp: %i" % realm)

	def onPetAdopted(self, petDbid):
		print("Avatar.onPetAdopted: %s" % petDbid)

	def onTalismanGained(self, talismanDbid):
		print("Avatar.onTalismanGained: %s" % talismanDbid)

	def onBodySeized(self, a1, a2):
		"""Avatar client Client face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		pass

	def onBountyPosted(self, bountyDbid, posterName, description,
			rewardGold, status, killProgress):
		"""Add/update a server bounty-board row in the client snapshot."""
		board = getattr(self, "bountyBoard", {})
		if status == 4:
			board.pop(bountyDbid, None)
		else:
			board[bountyDbid] = {
				"posterName": posterName, "description": description,
				"rewardGold": rewardGold, "status": status,
				"killProgress": killProgress,
			}
		self.bountyBoard = board

	def onBountyResult(self, result, bountyDbid):
		self.lastBountyResult = (result, bountyDbid)

	def onBuyResult(self, a1, a2):
		"""Avatar client Client face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		pass

	def onChatMessage(self, msg):
		"""Chat push (DEMO-GAME-044, Social.def): channel-coded CHAT_MSG;
		senderDbid=0 rows are server-originated system/marquee notices."""
		print("[CHAT] ch=%s from=%s: %s" % (
			msg.get("channel"), msg.get("senderName") or "SERVER",
			msg.get("content")))

	def onCostumeGained(self, a1):
		"""Avatar client Client face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		pass

	def onDaoPartnerReply(self, proposalId, verdict):
		"""Dao outcome receipt correlated to the proposal token."""
		print("[DAO] reply proposal=%s ok=%s partner=%s" % (
			proposalId, verdict, self.partnerDbid))

	def onDaoProposal(self, proposalId, proposerDbid, proposerName):
		"""Incoming proposal prompt; retain proposalId for the reply call."""
		print("[DAO] proposal=%s from=%s dbid=%s" % (
			proposalId, proposerName, proposerDbid))

	def onDungeonReady(self, spaceIndex):
		"""Dungeon-open push (DEMO-GAME-049, Partier.def)."""
		print("[PARTY] dungeon ready (space %s)" % spaceIndex)

	def onFormationPlaced(self, a1, a2):
		"""Avatar client Client face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		pass

	def onMonsterNear(self, a1, a2, a3):
		"""Avatar client Client face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		pass

	def onPartyInvite(self, leaderDbid, leaderName, partyId):
		"""Party invite push (DEMO-GAME-049, Partier.def)."""
		print("[PARTY] invite from %s (party %s)" % (leaderName, partyId))

	def onPartyRoster(self, members):
		"""Party roster push (DEMO-GAME-049, Partier.def)."""
		print("[PARTY] roster %s" % ([(m.get("name"), m.get("role")) for m in members],))

	def onPartyStartVote(self, partyId):
		"""Start-vote push (DEMO-GAME-049, Partier.def)."""
		print("[PARTY] start vote open (party %s)" % partyId)

	def onRankedResult(self, won, points):
		"""Ranked round settlement receipt (DEMO-GAME-059)."""
		print("[RANKED] result=%s points=%s" % ("win" if won else "loss", points))

	def onRankedMatchFound(self, spaceId):
		"""Ranked queue paired this avatar into a spaceKind=2 arena."""
		print("[RANKED] match found space=%s" % spaceId)

	def onReincarnateStart(self, a1):
		"""Avatar client Client face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		pass

	def onSectChat(self, a1, a2):
		"""Avatar client Client face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		pass

	def onCaravanResult(self, result, taskDbid):
		print("[CARAVAN] result=%s task=%s" % (result, taskDbid))

	def onTaskAccepted(self, a1, a2):
		"""Quest push (DEMO-GAME-034, QuestTaker.def): accept receipt."""
		pass

	def onTaskProgress(self, a1, a2, a3):
		"""Quest push (DEMO-GAME-034, QuestTaker.def): progress/ready heartbeat."""
		pass

	def onTaskDelivered(self, a1, a2, a3, a4, a5):
		"""Quest push (DEMO-GAME-034, QuestTaker.def): delivery summary."""
		pass

	def onQuestBoardUpdated(self, a1):
		"""Quest push (DEMO-GAME-034, QuestTaker.def): sect board change."""
		pass

	def onNpcSeen(self, a1, a2):
		"""NPC presence push (DEMO-GAME-035, NpcTalker.def): entry scan relay."""
		pass

	def onNpcTalk(self, a1, a2):
		"""NPC dialogue push (DEMO-GAME-035, NpcTalker.def): catalog text body."""
		pass

	def onMailHeader(self, mailDbid, sender, title, state, hasAttach):
		"""Mailbox header push (DEMO-GAME-037, MailUser.def): one row per
		fetched mail."""
		print(f"Avatar.onMailHeader: {mailDbid} from={sender} title={title} state={state}")

	def onMailList(self, total, unread):
		"""Mailbox summary push (DEMO-GAME-037, MailUser.def): login pull
		+ drill poll beat."""
		print(f"Avatar.onMailList: total={total} unread={unread}")

	def onMailResult(self, op, mailDbid, ok, reason):
		"""Mailbox settlement push (DEMO-GAME-037, MailUser.def): sent /
		claimed / deleted receipts and honest DENY reasons."""
		print(f"Avatar.onMailResult: op={op} dbid={mailDbid} ok={ok} reason={reason}")

	def onContainerOpened(self, tier, capacity, slots, summary):
		"""Container open push (DEMO-GAME-038, ContainerKeeper.def): tier
		capacity + live slot count + compact per-slot summary."""
		print(f"Avatar.onContainerOpened: tier={tier} capacity={capacity} slots={slots} [{summary}]")

	def onContainerResult(self, op, tier, ok, reason):
		"""Container settlement push (DEMO-GAME-038, ContainerKeeper.def):
		opened / stored / taken receipts and honest DENY reasons."""
		print(f"Avatar.onContainerResult: op={op} tier={tier} ok={ok} reason={reason}")

	def onActivityAnnouncement(self, activityId, text):
		"""Activity banner relay (DEMO-GAME-040, ActivityGoer.def)."""
		print(f"Avatar.onActivityAnnouncement: id={activityId} {text}")

	def onActivityReward(self, activityId, gold):
		"""Activity close-time reward receipt (DEMO-GAME-040)."""
		print(f"Avatar.onActivityReward: id={activityId} gold={gold}")

	def onDayReset(self, dayIndex):
		"""Periodic reset relay (DEMO-GAME-071, ActivityGoer.def)."""
		print(f"Avatar.onDayReset: day={dayIndex}")

	def onWeekReset(self, weekIndex):
		"""Periodic reset relay (DEMO-GAME-071, ActivityGoer.def)."""
		print(f"Avatar.onWeekReset: week={weekIndex}")

	def onSeizeResult(self, a1):
		"""Avatar client Client face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		pass

	def onStrengthenResult(self, a1, a2):
		"""Avatar client Client face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		pass

	def onTitleGained(self, a1):
		"""Avatar client Client face declared in Avatar.def; implementation lands
		with its own DEMO-GAME batch (engine checkDefMethod needs
		the name and signature to exist)."""
		pass

	def onTradeEvent(self, tradeId, event, actorDbid, state, lockMask,
			confirmMask, initiatorOffers, acceptorOffers):
		"""Client snapshot for the active transient trade session."""
		self.tradeSnapshot = {
			"tradeId": tradeId, "event": event, "actorDbid": actorDbid,
			"state": state, "lockMask": lockMask, "confirmMask": confirmMask,
			"initiatorOffers": list(initiatorOffers),
			"acceptorOffers": list(acceptorOffers),
		}

	def onTradeInvite(self, a1, a2, a3):
		"""Remember the incoming invite for the client trade view."""
		self.pendingTradeInvite = {
			"tradeId": a1, "initiatorName": a2, "initiatorDbid": a3,
		}

	def onMazeMatchFound(self, spaceId, players):
		print("MAZE MATCH FOUND space=%i players=%i" % (spaceId, players))

	def onMazeResult(self, rank, gold):
		print("MAZE RESULT rank=%i gold=%i" % (rank, gold))

	def onChallengeStarted(self, mode, spaceId):
		print("CHALLENGE STARTED mode=%i space=%i" % (mode, spaceId))

	def onChallengeResult(self, mode, rank, reward, firstClear):
		print("CHALLENGE RESULT mode=%i rank=%i gold=%i first=%i" % (
			mode, rank, reward, firstClear))

	def onAchievementUnlocked(self, achievementId):
		print("ACHIEVEMENT UNLOCKED id=%i" % achievementId)

	def onAchievementBook(self, rows):
		print("ACHIEVEMENT BOOK count=%i" % len(rows))
		for row in rows:
			state = "x" if row["unlocked"] else " "
			print("  [%s] %s %i/%i gold=%i title=%i" % (
				state, row["name"], row["progress"], row["target"], row["gold"], row["titleId"]))

	def onFirstRechargeResult(self, ok, gold):
		print("FIRST RECHARGE ok=%i gold=%i" % (ok, gold))

	def onMonthlyCardResult(self, ok, untilDay):
		print("MONTHLY CARD ok=%i until=%i" % (ok, untilDay))

	def onMonthlyRewardResult(self, ok, gold):
		INFO_MSG("MONTHLY REWARD RESULT ok=%i gold=%i" % (ok, gold))
