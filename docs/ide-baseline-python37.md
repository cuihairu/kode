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
