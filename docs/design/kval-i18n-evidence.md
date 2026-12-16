# KVAL-01 localization evidence collection

Status: **waiting for a sanitized sample from a real project**. The repository contains a KBEngine demo fixture, but it does not contain an internationalization table or a language-ID lookup flow. Do not infer production names, ID types, fallback order, or placeholder syntax from this fixture.

## What the fixture confirms

- `tests/fixtures/kbengine-demo-assets/scripts/data/config/GameTables.py` contains generated `GAME_*` config constants and tables. The table keys shown there are Python integers (for example, item IDs and title IDs); none are language IDs.
- The demo spreadsheets under `tests/fixtures/kbengine-demo-assets/config_tables/` expose these headers:
  - `global`: `key`, `value`, `note`
  - `items`: `itemId`, `name`, `quality`, `stackMax`, `price`
  - `titles`: `titleId`, `name`, `attrKey`, `attrValue`
- The demo has no localized columns or language table. `Activity` forwards its already-formed banner text to clients; it does not resolve a language ID or perform placeholder substitution.

These are fixture facts only. They do not establish the shape used by the target game.

## Still unconfirmed for the real project

| Fact | Current status |
| --- | --- |
| Constant module and exported language-ID names | Unknown |
| Runtime/config language-ID value type and normalization | Unknown |
| Localization table(s), key column, and language columns | Unknown |
| Lookup direction and fallback order (for example, selected language then default) | Unknown |
| Placeholder form and substitution rules | Unknown |
| Whether missing keys, empty strings, and numeric IDs have special behavior | Unknown |

Keep each of these values configurable until source evidence is available. Do not add a guessed default binding.

## Sample needed to close collection

Please provide a sanitized excerpt (names and text may be replaced while preserving syntax) containing:

1. The language constants and their IDs.
2. One call site that chooses a language and reads a localized value, including any fallback branch.
3. The relevant table headers and one or two fake rows, preserving the ID cell's data type and placeholder form.

If these live outside the current workspace, provide the project-relative paths or paste those excerpts. No account data, credentials, or real player text is needed.
