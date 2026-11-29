# IDE baseline: Python 3.7.3 extension pin and highest VS Code version

Date: 2026-11-29
Scope: walkthrough / acceptance machines for the KBEngine demo assets
(`templates/assets/scripts`, written against KBEngine's last embedded Python, 3.7.3).

## Why a pin exists

KBEngine upstream stopped at Python 3.7.3. The demo asset scripts target that
runtime, so the IDE-side plugin stack must be pinned to versions that still
support Python 3.7 as an interpreter (run / lint / debug). Every newer plugin
release assumes Python 3.8+ and degrades the walkthrough face.

This repo's own facts that constrain the same machines:

- our extension manifest: `engines.vscode: ^1.82.0` (package.json)
- inference default: `kbengine.infer.pythonVersion: "3.7"` (package.json)
- the engine fork's own build line (vcpkg) uses Python 3.12.13 — that is the
  engine-embedded interpreter, independent of the asset-side 3.7 pin above.

## The pinned stack (all facts verified 2026-11-29)

Versions were confirmed by downloading each historical VSIX from the VS Code
Marketplace (`.../vsextensions/<name>/<version>/vspackage`) and reading
`extension/package.json`, and by the upstream release notes.

| Component | Pinned version | Released | `engines.vscode` | Python 3.7 relevance |
| --- | --- | --- | --- | --- |
| ms-python.python | **2023.16.0** | 2023-09-11 | `^1.82.0-20230830` | Last release supporting Python 3.7. Support was dropped in **v2023.18.0** (2023-10-05, PR #21962). |
| ms-python.vscode-pylance | **2023.10.20** | 2023-10-11 | `^1.78.0` | The release 2023.16.0's `extensionPack` pulls pylance; pin keeps the pairing contemporaneous. Pylance's analysis target is independent of the interpreter version. |
| debugpy (library, bundled) | **1.7.0** | 2023-09-07 | — | Last debugpy able to **debug Python 3.7 targets**; debugpy 1.8.0 (2023-09-12) dropped 3.7 ("use debugpy v1.7.0 if you need to debug Python 3.7"). The 2023.16.0 release (2023-09-11) predates 1.8.0 by one day, so its vendored `pythonFiles/lib/python/debugpy` is a 1.7.x copy. |
| ms-python.debugpy (extension) | **do not install** on the 3.7 face | first standalone release 2024.0.0 (2024-03), engine `^1.78.0` | `^1.78.0` | Its bundled debugpy is 1.8+ (cannot target 3.7). On the pinned face, debugging stays inside ms-python.python 2023.16.0 (debugger type `python`, bundled debugpy 1.7.x). |

## Highest VS Code version

Binding constraints, evaluated on `engines.vscode` semver ranges read from the
actual VSIX packages:

| Constraint | Floor |
| --- | --- |
| our extension | `^1.82.0` |
| ms-python.python 2023.16.0 | `^1.82.0-20230830` |
| ms-python.vscode-pylance 2023.10.20 | `^1.78.0` |
| ms-python.debugpy 2024.0.0 (if ever installed) | `^1.78.0` |

Every range is open-ended (`^1.x` accepts anything `< 2.0.0`), and the
Marketplace still serves all pinned versions today (each one was downloaded on
2026-11-29 while writing this document). Therefore:

- **Floor: VS Code 1.82** (September 2023) — set jointly by our own manifest and
  ms-python.python 2023.16.0; nothing in the pin allows anything older.
- **Verified highest: the current stable, 1.148.0** (per
  `https://update.code.visualstudio.com/api/releases/stable`, read 2026-11-29)
  satisfies all pinned ranges and can run the full pin.

Recommended baselines for walkthroughs:

1. Acceptance baseline: VS Code **1.82.x** — the only version contemporaneous
   with the entire pin (September 2023). Use this when reporting walkthrough
   results so the environment is reproducible.
2. Feature work: current stable (1.148.0 at writing) with the same pinned
   extension versions. Engine ranges permit it; Microsoft does not test
   old-extension/new-IDE combinations, so if a pinned combo misbehaves under a
   future 1.x, walk the IDE minor back and record a judgment entry.
3. Never "upgrade" ms-python.python past 2023.16.x on a 3.7 acceptance machine:
   2023.18.0 is where 3.7 support ends, and the debugpy extension split
   (2024.3+) carries debugpy 1.8+, which cannot attach to 3.7 targets.

## Feature-planning consequence

Because the floor equals our own `engines.vscode` floor, every feature our
extension ships is usable on the pinned baseline. Conversely: features that
need VS Code APIs newer than 1.82 must not be used unguarded — raising
`engines.vscode` above 1.82 would exclude the pinned 3.7 acceptance baseline.
If a feature truly requires a newer API, gate it at runtime (`vscode.version`
/ API presence check) instead of moving the manifest floor.

## Feature surface above the 1.82 floor

Verified 2026-11-29. "First stable version" = first appearance of the symbol in
`@types/vscode` type definitions (npm d.ts sweep 1.83→1.106), cross-checked
against the local 1.82 baseline (`node_modules/@types/vscode`); a symbol
already present in 1.82 is excluded. Symbols that look new but are already in
1.82 (verified, so do not appear above): `TreeItem.checkboxState` /
`TreeItemCheckboxState`, `registerInlineCompletionItemProvider`,
`createTelemetryLogger`, `registerDocumentDropEditProvider` / `DataTransfer`,
QuickPick item buttons. Pure host-UI milestones (Copilot UI and similar) are
intentionally not listed — no first-release evidence was checked for them.

### Extension APIs above the floor

| API (stable) | First stable | Our face | Our status |
| --- | --- | --- | --- |
| `window.createChatParticipant` (chat participants) | 1.90 | none | not wired; gate same way when needed |
| `lm.selectChatModels` (Language Model chat) | 1.90 | `src/ai/aiClient.ts` | **feature-detect in place** (`listLanguageModels` returns `[]` on old hosts, aiClient.ts:88-99) |
| `TestCoverage` / `FileCoverage` (Test Explorer coverage) | 1.92 | test/coverage faces | not wired |
| Terminal `shellIntegration` API | 1.93 | console / REPL faces (python-ext Smart Send 2024.4+ depends on the host's shell integration) | not wired |
| `lm.registerTool` (Language Model Tools) | 1.95 | AI tool faces | not wired |
| `lm.registerMcpServerDefinitionProvider` + `McpStdioServerDefinition` (native MCP) | 1.101 | `src/kodeMcpHost.ts` | **feature-detect in place** (local minimal type shape + `typeof` probe, kodeMcpHost.ts:16-46; old hosts silently keep the built-in MCP toggle) |
| secondary sidebar view container (manifest face) | 1.106 | `src/diagnosticsSidebar.ts` | **`vscode.version` gate in place** (diagnosticsSidebar.ts:8-13) |
| `workspace.findFiles2` | still proposed through 1.101 | file scanning | stable surface unusable at any floor we support — stay on `workspace.findFiles` |

### Gating pattern (decided 2026-11-29, mandatory)

Detect capability first; compare version numbers only when there is nothing to
probe.

1. **Probe the API, not the version** — if the surface is a callable, presence
   is the question and a `typeof` probe covers every host build:

   ```ts
   // src/ai/aiClient.ts:90 — probe the function
   if (!lm || typeof lm.selectChatModels !== 'function') return [];
   // src/kodeMcpHost.ts:43 — probe class + function pair
   typeof lm?.registerMcpServerDefinitionProvider === 'function'
     && typeof ctor === 'function';
   ```

2. **Compare versions only for manifest faces** — contribution points
   (containers, views) have nothing callable to probe; parse
   `vscode.version` (src/diagnosticsSidebar.ts:10).

Every gated face needs a designed fallback, decided before the feature is
built ("what does this face degrade to on 1.82?" must have an answer). The
three in-repo tiers:

| Tier | Precedent | Old-host behavior |
| --- | --- | --- |
| Equivalent self-built face | native MCP (1.101) | skip the native registration; the built-in MCP host + status-bar toggle keep working |
| Empty set / honest absence | Language Model chat (1.90) | `listLanguageModels()` returns `[]`; the AI face reports the host has no models instead of failing |
| Container ignored by old hosts | secondary sidebar (1.106) | unknown container is ignored by the host; we skip provider registration; the existing main-sidebar face stays |

Red lines:

- never raise `engines.vscode` to unlock a feature — it excludes the pinned
  3.7 acceptance baseline;
- never ship a proposed API (e.g. `findFiles2` was still proposed at 1.101);
- never bypass the @types 1.82 wall with a cast and no runtime probe — that
  crashes activation on old hosts.

The three existing gates are inline on purpose (standing ruling: collect
remnants, do not build abstractions); revisit a shared gate helper only when
more gates appear and start drifting.

### What the pinned plugin stack does not get

- ms-python.python >2023.16: the 3.7 drop itself (2023.18), isort removal
  (2023.20), REPL Smart Shift+Enter (2023.20), create-env inside
  select-interpreter (2024.0), Smart Send GA + Hatch/`.python-version` support
  (2024.4), the debugpy extension split (2024.3+; ms-python.debugpy is off the
  3.7 face anyway), and later environment-manager work (pixi/conda/hatch).
  Interpreter-path picking covers most of the env-manager delta manually.
- ms-python.vscode-pylance >2023.10.20: ongoing analysis improvements and
  Copilot-context integration. Soft loss: pylance's analysis target is
  independent of the interpreter pin. On VS Code ≥1.107 a modern pylance can
  be floated (its engine floor is `^1.107`; `extensionDependencies` on
  ms-python.python is unversioned, so it does not drag the pinned python-ext
  forward). The pylance pin only binds on the 1.82 acceptance baseline, where
  the python-ext `extensionPack` pulls the last pylance whose engine accepts
  1.82.
- debugpy (library) >1.7.0: the 1.8.x line is actively maintained (1.8.22,
  2026-09; newer interpreter and architecture support, PEP 768 remote attach)
  but cannot target Python 3.7 by design.

## Verified scope (honest boundary)

- Verified: extension engine ranges (from VSIX manifests), 3.7 support drop
  points (upstream release notes), Marketplace availability of pinned versions,
  current stable VS Code version (update API), and semver install compatibility.
- Not verified here: a live GUI install of the pinned stack on 1.148.0 (this
  document was produced on a headless Linux machine). The 1.82.x acceptance
  baseline remains the supported pairing until a desktop walkthrough confirms a
  newer pairing.

## Reproduction commands

```sh
# extension metadata (versions + engines) from the Marketplace gallery API
curl -s -X POST 'https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json;api-version=3.0-preview.1' \
  -d '{"filters":[{"criteria":[{"filterType":7,"value":"ms-python.python"}],"pageNumber":1,"pageSize":1}],"flags":950}'

# exact engine range of one historical version, from the VSIX itself
curl -sL -H "Accept: application/octet-stream" \
  'https://marketplace.visualstudio.com/_apis/public/gallery/publishers/ms-python/vsextensions/python/2023.16.0/vspackage' \
  | gunzip | python3 -c "import zipfile,sys,json; z=zipfile.ZipFile(sys.stdin.buffer); print(json.loads(z.read('extension/package.json'))['engines'])"

# current stable VS Code versions, newest first
curl -s 'https://update.code.visualstudio.com/api/releases/stable' | head -c 120
```
