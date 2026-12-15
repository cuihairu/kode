import { describe, expect, it } from 'vitest';
import { PYTHON_PROCESSES, processApiSymbols } from '../src/backend/pythonProcess';
import { filterKbeSymbols, getKbeSymbol } from '../src/kbeModuleIndex';

describe('urlopen engine API documentation', () => {
  it('documents callback shape and preserves all four overloads in every role', () => {
    const entry = getKbeSymbol('urlopen')!;
    expect(entry.summary).toContain('状态码');
    expect(entry.summaryEn).toContain('success flag');
    expect(filterKbeSymbols('urlopen').map(symbol => symbol.name)).toEqual(['urlopen']);

    for (const role of PYTHON_PROCESSES) {
      const manifestEntry = processApiSymbols(role).find(symbol => symbol.name === 'urlopen')!;
      const result = getKbeSymbol('urlopen', role)!;
      expect(result.signature).toBe(manifestEntry.signature);
      expect(result.signature.split('\ndef urlopen(')).toHaveLength(4);
      expect(result.signature).toContain('Callable[[int, str, str, bool, str], Any]');
      expect(result.signature).toContain('__postData: bytes, __headers: Dict[str, str]');
    }
  });
});
