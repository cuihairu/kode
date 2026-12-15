import { describe, expect, it } from 'vitest';
import { PYTHON_PROCESSES, processApiSymbols } from '../src/backend/pythonProcess';
import { KBE_SYMBOLS, filterKbeSymbols, getKbeSymbol } from '../src/kbeModuleIndex';

const RESPONSES = ['accountLoginResponse', 'createAccountResponse', 'chargeResponse'];

describe('interfaces response API documentation', () => {
  it('documents parameter order and keeps the three responses interfaces-only', () => {
    for (const name of RESPONSES) {
      const curated = KBE_SYMBOLS.find(symbol => symbol.name === name)!;
      expect(curated.summary).toBeTruthy();
      expect(curated.summaryEn).toBeTruthy();
      expect(filterKbeSymbols(name)).toEqual([]);
      expect(filterKbeSymbols(name, 'interfaces').map(symbol => symbol.name)).toEqual([name]);
    }

    for (const role of PYTHON_PROCESSES) {
      for (const name of RESPONSES) {
        const manifestEntry = processApiSymbols(role).find(symbol => symbol.name === name);
        const entry = getKbeSymbol(name, role);
        if (role === 'interfaces') {
          expect(entry?.signature).toBe(manifestEntry?.signature);
        } else {
          expect(entry, `${role}.${name}`).toBeNull();
        }
      }
    }

    expect(getKbeSymbol('accountLoginResponse')?.signature)
      .toMatch(/commitName.*realAccountName.*extraDatas.*errorCode/);
    expect(getKbeSymbol('createAccountResponse')?.summaryEn).toContain('does not forward');
    expect(getKbeSymbol('chargeResponse')?.summaryEn).toContain('SERVER_ERR_MAX');
  });
});
