# DEMO-GAME-042 merged database boot attempt

Date: 2026-12-18 (Windows x64)

## Setup

- Database: isolated clone of the acceptance MariaDB data directory, MariaDB 11.8.10, TCP port 3317.
- Target database: `kode_demo_merge_dest_20261218c`, the isolated destination that passed the merge tool's row and reference verification.
- Engine: Windows x64 KBEngine binaries from `D:\workspaces\kbengine\kbe\bin\server`.
- Runner: `scripts/run-demo-engine.bat start`, with `KBE_DEMO_DB_RESET=0` and the merged database selected. The demo assets were copied into a separate acceptance run directory.

## Result

The merge database accepted a TCP client query before engine startup. The nine-process runner did not reach a usable cluster:

- `machine.exe` failed to bind UDP `10.147.19.97:20086` with Winsock 10048.
- Interfaces' local poller failed to bind `localhost:30040` with Winsock 10048.
- Other components discovered registrations with the same component IDs at `192.168.160.1` and shut down as duplicate identities.
- No bots were started, so this run provides no login, entity-load, or gameplay acceptance evidence.

The process logs are in the external scratch directory `acceptance-challenge-run/engine-run-merge-accept/logs-proc/`; the database used for the attempt was a separate clone, and that MariaDB process was shut down afterwards. No existing engine process was stopped or modified.

The Windows runner's simultaneous-launch race was fixed later in commit `796a41db` by delaying the remaining components one second after `machine.exe`. This attempt predates that fix and does not verify it. A clean engine boot and login still require a host without the conflicting machine/poller ports or component registrations; DEMO-GAME-042 remains open.
