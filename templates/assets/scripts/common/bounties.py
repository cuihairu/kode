"""Rules for the DEMO-GAME-061 gold-escrowed monster bounty board."""

MAX_DESCRIPTION_LENGTH = 120
MAX_REWARD_GOLD = 0xFFFFFFFF
TARGET_KILLS = 1


def validate_post(description, reward):
	if not isinstance(description, str):
		return False, "bad-description"
	description = description.strip()
	if (not description
			or len(description.encode("utf-8")) > MAX_DESCRIPTION_LENGTH):
		return False, "bad-description"
	if (isinstance(reward, bool) or not isinstance(reward, int)
			or not 1 <= reward <= MAX_REWARD_GOLD):
		return False, "bad-reward"
	return True, description


def can_accept(status, poster_dbid, acceptor_dbid, accepted_bounty_id, acceptance_pending=False):
	if acceptance_pending:
		return False, "acceptance-pending"
	if status != 0:
		return False, "not-open"
	if poster_dbid == acceptor_dbid:
		return False, "self-accept"
	if accepted_bounty_id:
		return False, "already-accepted"
	return True, ""
