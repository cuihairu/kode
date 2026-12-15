import { describe, expect, it } from 'vitest';
import { PYTHON_PROCESSES, processApiSymbols } from '../src/backend/pythonProcess';
import { KBE_SYMBOLS, filterKbeSymbols, getKbeSymbol } from '../src/kbeModuleIndex';

describe('success and user-defined server errors', () => {
  it('preserves SERVER_SUCCESS and the project-owned meaning of USER1..USER10', () => {
    const values = new Map<string, number>([['SERVER_SUCCESS', 0]]);
    for (let index = 1; index <= 10; index += 1) {
      values.set(`SERVER_ERR_USER${index}`, 24 + index);
    }

    for (const [name, value] of values) {
      const curated = KBE_SYMBOLS.find(symbol => symbol.name === name)!;
      expect(curated.signature).toBe(`${name}: int = ${value}`);
      if (name.startsWith('SERVER_ERR_USER')) {
        expect(curated.summaryEn).toContain('defined by the project');
      } else {
        expect(curated.summaryEn).toContain('Success result code 0');
      }
      expect(filterKbeSymbols(name)).toEqual([]);

      for (const role of PYTHON_PROCESSES) {
        const manifestEntry = processApiSymbols(role).find(symbol => symbol.name === name);
        const result = getKbeSymbol(name, role);
        if (manifestEntry) {
          expect(result?.signature, `${role}.${name}`).toBe(manifestEntry.signature);
        } else {
          expect(result, `${role} must not expose ${name}`).toBeNull();
        }
      }
    }
  });
});
