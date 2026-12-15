import { describe, expect, it, vi } from 'vitest';
import { createEngineApiAdapter } from '../src/backend/engineApiAdapter';
import { filterKbeSymbols, getKbeSymbol } from '../src/kbeModuleIndex';

describe('read-only engine API adapter', () => {
  it('falls back to the established lookup when a reader throws', () => {
    const adapter = createEngineApiAdapter({
      getSymbol: () => { throw new Error('catalog unavailable'); },
      filterSymbols: () => { throw new Error('catalog unavailable'); }
    });

    const legacy = getKbeSymbol('createEntity', 'base')!;
    const resolved = adapter.getSymbol('createEntity', 'base')!;
    expect(resolved.signature).toBe(legacy.signature);
    expect(resolved.summary).toBe(legacy.summary);
    expect(resolved.summaryEn).toBe(legacy.summaryEn);
    expect(resolved.sourceFile).toBe(legacy.sourceFile);
    expect(resolved.sourceLine).toBe(legacy.sourceLine);
    expect(adapter.filterSymbols('createEntity', 'base').map(symbol => symbol.name))
      .toEqual(filterKbeSymbols('createEntity', 'base').map(symbol => symbol.name));
  });

  it('keeps successful role-aware answers and null visibility answers intact', () => {
    const getSymbol = vi.fn(getKbeSymbol);
    const filterSymbols = vi.fn(filterKbeSymbols);
    const adapter = createEngineApiAdapter({ getSymbol, filterSymbols });

    expect(adapter.getSymbol('createEntity', 'cell')?.signature).toContain('spaceID');
    expect(adapter.getSymbol('createEntity', 'bots')).toBeNull();
    expect(getSymbol).toHaveBeenCalledTimes(2);
  });
});
