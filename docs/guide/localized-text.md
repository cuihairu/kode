# Game text localization

Localization lookup is opt-in because projects use different table names, language IDs, columns, and constant modules. The extension does not infer these values from the VS Code UI language.

## Defaults

- `kbengine.localization.enabled`: `false` (all localization lookup is off)
- `inlayHints` and `hover`: `true` when localization is enabled
- table name, ID column, language mapping, selected language, fallback list, constant module allowlist, and call bindings: empty
- an empty selected language or empty call binding list produces no localized inlay hints
- changing the selected game language refreshes hints; it does not change the extension UI language or restart engine indexing/Pyrefly

## Example settings

This is a self-contained settings shape with illustrative project names. Replace the table, fields, language IDs, and module path with values from your game. The repository demo has no localization table, so these names are not KBEngine defaults.

For this example, the allowlisted module defines the ID and the selected table contains the matching typed ID:

```python
# scripts/game/i18n_ids.py
ERR_INVALID_TARGET = 10001
```

```python
# scripts/data/game_text.py
GAME_TEXT = {
    0: {"id": 10001, "englishText": "Invalid target", "chineseText": "目标无效"},
}
```

```python
# In an entity script, assuming sendError is your configured game API:
sendError(ERR_INVALID_TARGET)
```

```json
{
  "kbengine.localization.enabled": true,
  "kbengine.localization.inlayHints": true,
  "kbengine.localization.hover": true,
  "kbengine.localization.tableName": "GAME_TEXT",
  "kbengine.localization.idColumn": "id",
  "kbengine.localization.languages": [
    { "id": "en", "column": "englishText" },
    { "id": "zh-CN", "column": "chineseText" }
  ],
  "kbengine.localization.selectedLanguageId": "zh-CN",
  "kbengine.localization.fallbackLanguageIds": ["en"],
  "kbengine.localization.constantModules": ["scripts/game/i18n_ids.py"],
  "kbengine.localization.callBindings": [
    { "functionName": "sendError", "argumentIndex": 0 }
  ]
}
```

The configured table must be a statically indexed top-level Python dictionary. Its configured ID and language columns must be present and unambiguous. `constantModules` is a workspace-relative allowlist. `callBindings` restricts inlay hints to the listed function, optional receiver, and argument position. To bind an instance method, set `receiver`, for example `"self"`.

Language IDs may be strings or numbers; their types are preserved. Fallback IDs are tried in listed order. Dynamic text is not evaluated. Unsupported or incomplete project data produces no guessed translation.

## Verify setting names

The contribution keys and defaults live in `package.json`. English and Simplified Chinese setting descriptions are in `package.nls.json` and `package.nls.zh-cn.json`.
