import { describe, expect, it } from 'vitest';
import {
  buildPythonConfigValueSnapshot,
  queryPythonConfigValue,
  type PythonConfigPathSegment
} from '../src/backend/pythonConfigValueIndex';

const source = `TABLE = {
    1: {"name": "numeric", "nested": {"value": 7}, "numbered": {0: "dict-zero"}, "rows": ["a", "b"], "dynamic": load_text()},
    "1": {"name": "string"},
}
`;

describe('Python config value index', () => {
  it('keeps integer and string primary keys distinct and indexes nested field paths', () => {
    const snapshot = buildPythonConfigValueSnapshot('D:/game', [{ file: 'scripts/data/config/lang.py', text: source }]);
    const table = 'scripts/data/config/lang.py#TABLE';
    const intName = queryPythonConfigValue(snapshot, table, { kind: 'int', value: 1 }, [{ kind: 'field', value: 'name' }]);
    const strName = queryPythonConfigValue(snapshot, table, { kind: 'str', value: '1' }, [{ kind: 'field', value: 'name' }]);
    const nested = queryPythonConfigValue(snapshot, table, { kind: 'int', value: 1 }, [
      { kind: 'field', value: 'nested' }, { kind: 'field', value: 'value' }
    ]);
    expect(intName?.value).toEqual({ kind: 'str', value: 'numeric' });
    expect(strName?.value).toEqual({ kind: 'str', value: 'string' });
    expect(nested?.value).toEqual({ kind: 'int', value: 7 });
    expect(intName?.fieldRange).toMatchObject({ line: 1, character: 8 });
    expect(intName?.valueRange).toMatchObject({ line: 1 });
    expect(queryPythonConfigValue(snapshot, table, { kind: 'int', value: 1 }, [{ kind: 'field', value: 'missing' }])).toBeNull();
  });

  it('distinguishes dictionary numeric field keys from list indexes and retains dynamic values as unknown', () => {
    const snapshot = buildPythonConfigValueSnapshot('D:/game', [{ file: 'cfg.py', text: source }]);
    const table = 'cfg.py#TABLE';
    const dictionaryPath: PythonConfigPathSegment[] = [
      { kind: 'field', value: 'nested' }, { kind: 'field', value: 'value' }
    ];
    const listPath: PythonConfigPathSegment[] = [{ kind: 'field', value: 'rows' }, { kind: 'index', value: 0 }];
    const numericFieldPath: PythonConfigPathSegment[] = [{ kind: 'field', value: 'numbered' }, { kind: 'field', value: 0 }];
    const dynamic = queryPythonConfigValue(snapshot, table, { kind: 'int', value: 1 }, [{ kind: 'field', value: 'dynamic' }]);
    const listItem = queryPythonConfigValue(snapshot, table, { kind: 'int', value: 1 }, listPath);
    expect(queryPythonConfigValue(snapshot, table, { kind: 'int', value: 1 }, dictionaryPath)?.value)
      .toEqual({ kind: 'int', value: 7 });
    expect(listItem?.value).toEqual({ kind: 'str', value: 'a' });
    expect(queryPythonConfigValue(snapshot, table, { kind: 'int', value: 1 }, numericFieldPath)?.value)
      .toEqual({ kind: 'str', value: 'dict-zero' });
    expect(dynamic).toMatchObject({ value: null, uri: 'cfg.py', valueRange: { line: 1 } });
    expect(snapshot.facts).toHaveLength(12);
  });

  it('scopes same-named tables to their workspace roots', () => {
    const file = { file: 'scripts/data/config/lang.py', text: source };
    const table = 'scripts/data/config/lang.py#TABLE';
    const left = buildPythonConfigValueSnapshot('D:/game-a', [file]);
    const right = buildPythonConfigValueSnapshot('D:/game-b', [
      { ...file, text: source.replace('"numeric"', '"other root"') }
    ]);
    const key = { kind: 'int' as const, value: 1 };
    const path: PythonConfigPathSegment[] = [{ kind: 'field', value: 'name' }];
    expect(queryPythonConfigValue(left, table, key, path)?.value).toEqual({ kind: 'str', value: 'numeric' });
    expect(queryPythonConfigValue(right, table, key, path)?.value).toEqual({ kind: 'str', value: 'other root' });
    expect(left.workspaceRoot).not.toBe(right.workspaceRoot);
  });

  it('retains duplicate typed keys as ambiguity instead of choosing the last row', () => {
    const snapshot = buildPythonConfigValueSnapshot('D:/game', [{
      file: 'cfg.py', text: 'TABLE = {1: {"name": "first"}, 1: {"name": "second"}}\n'
    }]);
    const result = queryPythonConfigValue(snapshot, 'cfg.py#TABLE', { kind: 'int', value: 1 }, [
      { kind: 'field', value: 'name' }
    ]);
    expect(result).toBeNull();
    expect(snapshot.facts.filter(fact => fact.fieldPath.length === 0)).toHaveLength(2);
  });
});
