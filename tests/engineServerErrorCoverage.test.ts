import { describe, expect, it } from 'vitest';
import { processApiSymbols } from '../src/backend/pythonProcess';
import { KBE_SYMBOLS, getKbeSymbol } from '../src/kbeModuleIndex';

describe('server result code documentation coverage', () => {
  it('documents every runtime result code while keeping the MAX sentinel out of the curated API', () => {
    const interfaceCodes = processApiSymbols('interfaces')
      .filter(symbol => symbol.name === 'SERVER_SUCCESS' || symbol.name.startsWith('SERVER_ERR_'));
    expect(interfaceCodes).toHaveLength(39); // 38 result codes plus SERVER_ERR_MAX.

    for (const manifestEntry of interfaceCodes) {
      if (manifestEntry.name === 'SERVER_ERR_MAX') {
        expect(KBE_SYMBOLS.some(symbol => symbol.name === manifestEntry.name)).toBe(false);
        continue;
      }

      const curated = getKbeSymbol(manifestEntry.name);
      expect(curated?.signature, manifestEntry.name).toBe(manifestEntry.signature);
      expect(curated?.summary.trim(), manifestEntry.name).not.toBe('');
      expect(curated?.summaryEn.trim(), manifestEntry.name).not.toBe('');
    }
  });
});
