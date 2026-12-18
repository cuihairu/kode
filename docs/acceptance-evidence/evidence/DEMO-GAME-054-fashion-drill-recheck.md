# DEMO-GAME-053/054 fashion drill recheck

Date: 2026-12-18 (Windows x64)

## Trigger and code change

The existing Windows run at `D:\workspaces\kbengine\build\presets\acceptance-win\demo-run\evidence.log` contained repeated `FASHION DRILL ARMED` entries for the same Avatar and many repeated `FASHION DRILL GAVE UP` entries alongside successful `DONE` entries. Inspection found that `bots/Avatar.onEnterWorld()` armed the drill without a per-client guard. Each request replaced `_fashionDrillTimerId` while leaving the previous periodic timer active.

Commit `839cc3d6` adds a bot-side one-shot guard and a base-side idempotency guard. The focused wiring tests passed: `python -m pytest tests/python/test_fashion_drill_wiring.py -q` (2 passed).

## Isolated engine recheck

- Copied the existing MariaDB data directory into the repository's temporary `.tmp-fashion-acceptance` directory. The source data on D: was not modified.
- Started MariaDB 11.8.10 on `127.0.0.1:3317`; a query confirmed the server version and that its data directory was the temporary workspace copy.
- Ran `scripts/run-demo-engine.bat start D:\workspaces\kbengine` with `KBE_DEMO_NIC=127.0.0.1`, database `fashion_accept`, and the temporary run directory. The runner reset only that isolated database and reported nine processes starting.
- The processes did not remain available for the drill. A foreground machine launch using the generated run configuration failed with `Machine::initNetwork: Failed to bind UDP-socket to '10.147.19.97:20086'. errorno=10048.` The generated XML had `machine.internalInterface=127.0.0.1`; the engine's broadcast discovery still selected `10.147.19.97`.
- No bots login or fashion drill runtime verification was completed. The isolated MariaDB copy was shut down normally. No engine process remained running.

The code-level duplicate-start regression is fixed and covered by tests. The engine recheck remains open until the machine broadcast port/interface conflict is resolved and the drill can be observed without repeated `ARMED`/`GAVE UP` output.
