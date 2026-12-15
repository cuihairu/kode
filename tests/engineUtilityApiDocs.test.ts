import { describe, expect, it } from 'vitest';
import { PYTHON_PROCESSES, processApiSymbols } from '../src/backend/pythonProcess';
import { KBE_SYMBOLS, filterKbeSymbols, getKbeSymbol } from '../src/kbeModuleIndex';

const NAMES = ['debugTracing', 'genUUID64', 'kbassert', 'publish', 'scriptLogType'];

describe('engine utility API documentation', () => {
  it('documents utility behavior and checks each process registration boundary', () => {
    for (const name of NAMES) {
      const curated = KBE_SYMBOLS.find(symbol => symbol.name === name)!;
      expect(curated.summary).toBeTruthy();
      expect(curated.summaryEn).toBeTruthy();
    }

    for (const role of PYTHON_PROCESSES) {
      for (const name of NAMES) {
        const manifestEntry = processApiSymbols(role).find(symbol => symbol.name === name);
        const result = getKbeSymbol(name, role);
        if (manifestEntry) {
          expect(result?.signature).toBe(manifestEntry.signature);
        } else {
          expect(result, `${role} must not expose ${name}`).toBeNull();
        }
      }
    }

    expect(filterKbeSymbols('genUUID64').map(symbol => symbol.name)).toEqual(['genUUID64']);
    expect(filterKbeSymbols('debugTracing')).toEqual([]);
    expect(getKbeSymbol('debugTracing')?.summaryEn).toContain('non-zero counts');
    expect(getKbeSymbol('publish')?.summaryEn).toContain('debug');
  });
});
