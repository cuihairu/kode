import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { deserializeTypeFact, isTypeFact } from '../src/backend/typeFact';
import { typeQueryKeyId } from '../src/backend/typeQueryKey';
import { PYTHON_PROCESSES, type PythonProcess } from '../src/backend/pythonProcess';

const SAMPLE_PATH = path.resolve(__dirname, '../crates/kode-protocol/tests/golden/type-query.json');
const sample = JSON.parse(fs.readFileSync(SAMPLE_PATH, 'utf8')) as {
  facts: unknown[];
  keys: Array<{
    workspaceRoot: string;
    assetsRoot: string;
    process: PythonProcess;
    moduleName: string;
    qualifiedSymbol: string;
  }>;
};

describe('Rust/TypeScript type query protocol sample', () => {
  it('round-trips recursive facts, explicit Any, unknown, conflict and None', () => {
    expect(sample.facts).toHaveLength(5);
    for (const value of sample.facts) {
      expect(isTypeFact(value)).toBe(true);
      expect(deserializeTypeFact(JSON.stringify(value))).toEqual(value);
    }
    const types = sample.facts.map(fact => (fact as { type: { kind: string } }).type.kind);
    expect(types).toEqual(['named', 'any', 'unknown', 'conflict', 'none']);
    expect((sample.facts[0] as { type: { args: unknown[] } }).type.args).toHaveLength(1);
  });

  it('round-trips all process roles as part of the qualified query key', () => {
    const decoded = JSON.parse(JSON.stringify(sample.keys));
    expect(decoded).toEqual(sample.keys);
    expect(sample.keys.map(key => key.process)).toEqual(PYTHON_PROCESSES);
    expect(new Set(sample.keys.map(typeQueryKeyId)).size).toBe(PYTHON_PROCESSES.length);
  });
});
