import { describe, expect, it } from 'vitest';
import { typeQueryKeyId, type TypeQueryKey } from '../src/backend/typeQueryKey';

const base: TypeQueryKey = {
  workspaceRoot: 'D:/project',
  assetsRoot: 'D:/project/assets',
  process: 'base',
  moduleName: 'Avatar',
  qualifiedSymbol: 'Avatar.getItems'
};

describe('type query key', () => {
  it('isolates workspace and assets roots', () => {
    expect(typeQueryKeyId(base)).not.toBe(typeQueryKeyId({ ...base, workspaceRoot: 'D:/other' }));
    expect(typeQueryKeyId(base)).not.toBe(typeQueryKeyId({ ...base, assetsRoot: 'D:/project/other-assets' }));
  });

  it('isolates process role, module and qualified symbol', () => {
    expect(typeQueryKeyId(base)).not.toBe(typeQueryKeyId({ ...base, process: 'cell' }));
    expect(typeQueryKeyId(base)).not.toBe(typeQueryKeyId({ ...base, moduleName: 'Other' }));
    expect(typeQueryKeyId(base)).not.toBe(typeQueryKeyId({ ...base, qualifiedSymbol: 'Avatar.other' }));
  });

  it('normalizes equivalent root spellings and encodes delimiter characters safely', () => {
    expect(typeQueryKeyId(base)).toBe(typeQueryKeyId({ ...base, workspaceRoot: 'D:\\project\\.' }));
    expect(typeQueryKeyId({ ...base, moduleName: 'a|b', qualifiedSymbol: 'c' }))
      .not.toBe(typeQueryKeyId({ ...base, moduleName: 'a', qualifiedSymbol: 'b|c' }));
  });
});
