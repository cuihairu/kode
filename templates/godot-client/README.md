# KBE Demo Godot Client (skeleton)

DEMO-GAME-027 deliverable: a minimal GDScript TCP client that walks the same
login chain as the demo bots (DEMO-023) against the demo KBEngine server.

**Scope today (honest):** login chain + entity view only. No input, no cell
method calls, no scene rendering beyond a status label. Later demo items
(DEMO-GAME-028/029) build panels on top of this skeleton.

## What it implements

- `scripts/kb/kb_socket.gd` — KBEngine message framing
  (`u16 msgID [+ u16 len [+ u32 realLen]]`; fixed-length messages carry no
  length field), TCP partial-read safety, length-escape at 65535.
- `scripts/kb/packet_reader.gd` / `packet_writer.gd` — little-endian scalars,
  NUL-terminated UTF-8 strings, u32-prefixed blobs.
- `scripts/kb/message_ids.gd` — the only hardcoded ids: the JS SDK static
  bootstrap set (5/207/208/518). Everything else resolves **by name** from
  the server-driven 518 import tables.
- `scripts/kb/datatypes.gd` — 519 alias-section registry; builtin codecs +
  recursive ARRAY/FIXED_DICT. PYTHON family raises loudly (no demo property
  uses it on a client-visible face).
- `scripts/kb/protocol_import.gd` — 518 message-table and 519
  alias+module-section parsers, field-for-field mirror of the JS SDK reader
  in `templates/kbe/res/sdk_templates/client/js/kbengine.js` (alias-only
  property/method key indexing included).
- `scripts/kb/client_app.gd` — the chain: loginapp connect → import(5) → 518
  → hello + importServerErrorsDescr + login → onLoginSuccessfully(502) →
  baseapp redirect → import(207) → 518 → hello + importClientEntityDef(208)
  → 519 → loginBaseapp → onCreatedProxies(504) → server-pushed
  `onLoginOK` client method → `reqSelectAvatar("")` (base method via
  Entity_onRemoteMethodCall) → Avatar onEntityEnterWorld(507) + property
  updates (511, plain and optimized), buffered create-entity props, entity
  id alias list, heartbeats, kick/login-failure fail paths.
- `scenes/Main.tscn` + `scripts/main.gd` — minimal status-label view.
- `scripts/acceptance_runner.gd` — headless `SceneTree` runner with the
  bots-loop anchor set; writes a JSONL evidence log, exit code 0/1.

## Run

Interactive view (needs a display or X):

```sh
godot --path templates/godot-client
```

Headless acceptance against the demo engine (start it first with
`bash scripts/run-demo-engine.sh start`):

```sh
godot --headless --path templates/godot-client \
  --script res://scripts/acceptance_runner.gd \
  -- --evidence=/abs/path/DEMO-GAME-027-godot.log \
     --account=godot001 --password=pwd123456
```

Anchors asserted (mirroring the bots loop): loginapp connected → 518
imported → helloCB → login OK → baseapp redirect → 518 imported → entity
defs imported → loginBaseapp → proxies created → `onLoginOK` →
`reqSelectAvatar` sent → Avatar entered world → avatar props visible.

Server versions pinned at the demo engine build (KBEngine 2.5.10,
`loginapp` 20013 / `baseapp` 20015). The engine does not gate login on the
version or on the entity-def digest (empty digest stream = check skipped,
same as the JS SDK).

## Real-machine acceptance evidence

`docs/acceptance-evidence/evidence/DEMO-GAME-027-godot.log` (written by the
runner during the DEMO-GAME-027 walkthrough).
