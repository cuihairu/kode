import { describe, expect, it } from 'vitest';
import { buildEngineApiViewIdentity, engineApiViewKey } from '../src/backend/engineApiView';
import type { ProcessApiSymbol } from '../src/backend/pythonProcess';

const symbols: ProcessApiSymbol[] = [
  { name: 'createEntity', kind: 'function', signature: 'createEntity(className: str) -> Entity' },
  { name: 'component', kind: 'variable', signature: 'component: str' }
];

describe('engine API view identity', () => {
  it('isolates root, version, role, and manifest while keeping presentation language out', () => {
    const base = buildEngineApiViewIdentity('C:/sdk/kbengine', 'fork-3.12', 'base', symbols);
    const key = engineApiViewKey(base);

    expect(engineApiViewKey(buildEngineApiViewIdentity('C:/other/kbengine', 'fork-3.12', 'base', symbols))).not.toBe(key);
    expect(engineApiViewKey(buildEngineApiViewIdentity('C:/sdk/kbengine', '3.12', 'base', symbols))).not.toBe(key);
    expect(engineApiViewKey(buildEngineApiViewIdentity('C:/sdk/kbengine', 'fork-3.12', 'cell', symbols))).not.toBe(key);
    expect(engineApiViewKey(buildEngineApiViewIdentity('C:/sdk/kbengine', 'fork-3.12', 'base', [
      ...symbols,
      { name: 'newApi', kind: 'function', signature: 'newApi() -> None' }
    ]))).not.toBe(key);

    // Language and translated documentation are display state and are not key inputs.
    expect(engineApiViewKey(buildEngineApiViewIdentity('C:/sdk/kbengine', 'fork-3.12', 'base', symbols))).toBe(key);
  });

  it('normalizes equivalent root spellings and ignores manifest ordering', () => {
    const left = buildEngineApiViewIdentity('C:/sdk/kbengine/', 'fork-3.12', 'base', symbols);
    const right = buildEngineApiViewIdentity('C:\\sdk\\kbengine', 'fork-3.12', 'base', [...symbols].reverse());
    expect(engineApiViewKey(left)).toBe(engineApiViewKey(right));
  });
});
