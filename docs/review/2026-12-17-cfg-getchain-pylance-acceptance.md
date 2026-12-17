# CFG-GETCHAIN-003 Pylance acceptance

Captured 2026-12-17 on Windows x64 with VS Code 1.151.0 and the locally installed Pylance extension 2026.4.1.

The real extension host opens a temporary workspace with a minimal KBEngine project marker (`scripts/entities.xml`), `kbengine.configData.schemas` declarations for `config.hp: int` and `config.name: str`, and `python.analysis.stubPath` set to `.kbengine/stubs`. The extension must materialize `.kbengine/stubs/config_gen.pyi`; the test checks its literal overload declarations and then asks the real Pylance hover provider for the result variables of `config.get("hp")` and `config["name"]`.

Observed: generated stub present; `hp_value` hover contains `int`; `name_value` hover contains `str`. The Mocha suite passed 1/1. This verifies the settings → managed stub → Pylance type result path. It does not validate any real project's manager module names or key declarations; those remain subject to KTYPE-11/12 evidence.

Reproduce after `pnpm run compile` and `pnpm exec tsc -p tsconfig.mocha.json`:

```powershell
node out/test/electron/runTest.js --pylance-config
```

The command requires Pylance installed under the current user's VS Code extensions directory. The isolated workspace and user-data directory prevent the check from changing the project or normal VS Code profile.
