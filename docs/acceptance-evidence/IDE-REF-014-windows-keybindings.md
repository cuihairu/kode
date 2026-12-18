# IDE-REF-014 Windows keybinding inspection

Date: 2026-12-18

## Environment inspected

- VS Code CLI reports version `1.150.0`, commit `c1c08d4bc39acf595a956a93846b9cd257d466af`, x64.
- Installed extension: `cuihairu.kode-kbengine@0.2.2`.
- The user keybindings file `C:\Users\admin\AppData\Roaming\Code\User\keybindings.json` is absent.
- Read the installed extension's `package.json` and scanned installed extension manifests plus VS Code built-in extension manifests for the read/write shortcut chord.

## Binding found

The installed Kode manifest contributes one match for `Ctrl+Alt+Shift+R`:

| Key | Command | When | Source |
|---|---|---|---|
| `ctrl+alt+shift+r` | `kbengine.findReferencesRW` | Editor focus and a reference provider, Python, or KBEngine DEF | `cuihairu.kode-kbengine-0.2.2/package.json`, `contributes.keybindings` |

No other installed extension or built-in extension manifest contributed that chord. The workspace manifest has the same binding at `package.json` (`kbengine.findReferencesRW`). No extension manifest contributed `Shift+F12` or `Shift+Alt+F12`.

## Remaining verification

This is manifest and user-profile evidence, not proof of the command selected by VS Code's live keyboard resolver. A physical-key/Keyboard Shortcuts Troubleshooting check was not possible: the Windows Computer Use helper failed initialization twice with `failed to write kernel assets: ... path not found`, including after a kernel reset. The active built-in keymap result and the exact command logged after pressing `Ctrl+Alt+Shift+R` remain unverified; keep IDE-REF-014 open until a live keypress confirms it.
