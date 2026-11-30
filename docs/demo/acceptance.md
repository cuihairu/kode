# Acceptance evidence

Every accepted demo batch leaves a machine-written evidence file under
`docs/acceptance-evidence/evidence/`. Nothing on this site may claim a
feature works without one of these behind it.

## Demo-game evidence files

| File | Batch | What it proves |
| --- | --- | --- |
| `DEMO-GAME-022-evidence.log` | 022 | First real-machine acceptance: engine boots on the demo assets, login chain works, evidenceLog channel |
| `DEMO-GAME-023-evidence.log` | 023 | Headless bots complete the full gameplay loop (login → fight → loot → sect) |
| `DEMO-GAME-024-evidence.log` | 024 | DB roundtrip: MySQL persistence, DBID rebind on re-login, autoload restore |
| `DEMO-GAME-025-evidence.log` | 025 | Export chain on the live backend (schema export, missing-table probe) |
| `DEMO-GAME-026-walk.jsonl` | 026(+GAP-B/C) | 11-face editor walkthrough matrix, all green (see [walkthrough](./walkthrough)) |
| `DEMO-GAME-027-godot.json` | 027 | Godot client skeleton through the real login chain (protocol handshakes, component byte wire formats) |
| `DEMO-GAME-028-panel.json` | 028 | Stats panel bound to the property sync (`reqPractice` drives exp 0→20, 13 anchors) |
| `DEMO-GAME-029-view.json` | 029 | AOI object view: 13 anchors — 16 neighbors, 7 monsters, 17 markers, 19 enters, 2 leaves, 70 combat attacks, one in-view kill through the client→cell pipe |
| `DEMO-GAME-034-quests.json` | 034 | Quest system: accept→progress→deliver on normal (main/daily/side) and sect-board quests, rewards into the live cell bag (`bagGold` moves, exp on base), delivered rows removed from `tbl_Task` |
| `DEMO-GAME-035-npc.json` | 035 | NPCs: cell-only static presences talked to and quest-offered through the own-cell Exposed face; world offer delivered as a normal quest, hall offer posted to the sect board (`posterDbid=0`) and taken by a member through the board |
| `DEMO-GAME-036-arena.json` | 036 | Cross-server arena: two service groups (uid 1000 home / 1002 arena) sharing one MySQL database; custody arbitration denies home loads while the arena group holds the avatar (`kbe_entitylog.serverGroupID`), boss kill grants a win, avatar returns home with the persisted result |
| `DEMO-GAME-037-mail.json` | 037 | Mailbox: bots drill sends a self-mail with attachment (`tbl_Mail` + `tbl_Mail_attachments` rows via `writeToDB`), login fetch pushes unread headers, bogus claim denied, claim grants through the real cell bag (`Inventory.addItem`) and flips `sm_mailState`, delete clears main + child rows; one plain letter stays durable for the next boot's unread replay |
| `DEMO-GAME-038-containers.json` | 038 | Container item family: session 1 (db reset) creates all three tiers (`CONTAINER NEW` ×30, capacities 4/12/40), ring-over-total count denies `bad-count` at the base gate while the same count passes the bag gate to the honest `no-bag` cell deny, space+ring stores and ring take round-trip to empty; session 2 (no db reset) restores every row through the EntityAutoLoader with zero re-creates and replays session 1's space stack (`slots=1, rows from previous boots`) before its own put; `tbl_StorageBag`/`tbl_SpatialRing`/`tbl_StorageSpace` + `*_contents` child rows and the 30-row `tbl_Avatar_containerBar` match the receipts |
| `DEMO-GAME-039-skills.json` | 039 | Skill system: session 1 (db reset) learns flame lance + stone guard (`LEARN slots=1/2` ×10), casts hit `dmg=25 element=4 vs root=0` with the mana deduction `30→20→12`, recast denies `cooldown payload=5/6`, stone guard arms `duration=15.0 divisor=2`, `DONE hit=1 cooldown=1 mana=2 buff=1 slots=2` ×10; session 2 (no db reset) restores `skillSlots` from the child tables as real `weapon_skill_slot_list` instances (`START slots=2 shapes=[...]` ×10, zero re-learns) and re-runs every anchor; `tbl_Avatar_skillSlots` + `_slot_list` grandchild rows match the receipts |

Other evidence files in the same directory (`KB-GC-*`, `RW-REFS-*`,
`SWITCH-DEGRADE-*`, `COREDISCOVER-*`, `DEMO-GAME-004`) belong to
extension-side campaigns, not the demo game batches.

## What a batch must show before it counts

- The feature runs against the **real engine cluster** (not mocks):
  start the cluster, run the relevant runner or bot face, keep the
  JSONL/JSON/log output.
- Anchors are asserted, not eyeballed: each runner exits 0 only when
  every anchor passes, and the evidence file lists them individually.
- The repo test gates stay green (vitest, mocha, cargo for the
  corpus-touching crates, clippy) before commit+push.

## Regenerating evidence

Runners write to `/tmp` by default (see the commands in
[getting started](./getting-started)); accepted copies are committed
under `docs/acceptance-evidence/evidence/`. Re-running a runner with
the same account names overwrites `/tmp` output only — the committed
evidence stays until a new accepted run replaces it on purpose.
