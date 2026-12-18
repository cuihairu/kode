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

## Follow-up after the Windows startup fix

Commit `796a41db` added a one-second delay after `machine.exe`, but the first implementation used `timeout`, which prints `Input redirection is not supported` and exits immediately when the batch runs with redirected stdin. Commit `65cebc2e` replaced it with `powershell.exe -NoProfile -NonInteractive -Command "Start-Sleep -Milliseconds 1000"`; that command returned 0 under the same non-interactive launcher.

The isolated engine attempt was repeated after `65cebc2e`, with the Interfaces poller moved to port 31041. The startup redirection error and poller bind error were absent, but `machine.exe` still failed on UDP `10.147.19.97:20086` and the components still discovered duplicate registrations at `192.168.160.1`. The cluster exited before bots could start. This distinguishes the corrected local startup race from the remaining host-level port/component conflict; it does not constitute login acceptance. DEMO-GAME-042 remains open.
