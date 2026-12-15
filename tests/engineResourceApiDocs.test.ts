import { describe, expect, it } from 'vitest';
import { PYTHON_PROCESSES, processApiSymbols } from '../src/backend/pythonProcess';
import { KBE_SYMBOLS, filterKbeSymbols, getKbeSymbol } from '../src/kbeModuleIndex';

const NAMES = ['getResFullPath', 'hasRes', 'listPathRes', 'matchPath', 'open'];

describe('resource engine API documentation', () => {
  it('documents resource behavior and retains role signatures and return types', () => {
    for (const name of NAMES) {
      const curated = KBE_SYMBOLS.find(symbol => symbol.name === name)!;
      expect(curated.summary).toBeTruthy();
      expect(curated.summaryEn).toBeTruthy();
      expect(filterKbeSymbols(name).map(symbol => symbol.name)).toEqual([name]);

      const signatures = new Set<string>();
      for (const role of PYTHON_PROCESSES) {
        const manifestEntry = processApiSymbols(role).find(symbol => symbol.name === name)!;
        expect(getKbeSymbol(name, role)?.signature).toBe(manifestEntry.signature);
        signatures.add(manifestEntry.signature);
      }
      expect(signatures.size, `${name} signature drift across process roles`).toBe(1);
    }

    expect(getKbeSymbol('getResFullPath')?.summaryEn).toContain('returns None');
    expect(getKbeSymbol('open')?.summaryEn).toContain('encoding argument');
    expect(getKbeSymbol('listPathRes')?.signature).toContain('Sequence[str]');
  });
});
