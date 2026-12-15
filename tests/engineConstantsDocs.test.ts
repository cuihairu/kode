import { describe, expect, it } from 'vitest';
import { PYTHON_PROCESSES, processApiSymbols } from '../src/backend/pythonProcess';
import { KBE_SYMBOLS, filterKbeSymbols, getKbeSymbol } from '../src/kbeModuleIndex';

const NAMES = [
  'LOG_ON_ACCEPT', 'LOG_ON_REJECT', 'LOG_ON_WAIT_FOR_DESTROY',
  'LOG_TYPE_NORMAL', 'LOG_TYPE_INFO', 'LOG_TYPE_ERR', 'LOG_TYPE_DBG', 'LOG_TYPE_WAR', 'NEXT_ONLY'
];

describe('engine login, logging, and control constants', () => {
  it('documents all nine constants and mirrors their manifest role coverage', () => {
    for (const name of NAMES) {
      const entry = KBE_SYMBOLS.find(symbol => symbol.name === name)!;
      expect(entry.kind).toBe('variable');
      expect(entry.summary).toBeTruthy();
      expect(entry.summaryEn).toBeTruthy();

      const expectedRoles = PYTHON_PROCESSES.filter(role =>
        processApiSymbols(role).some(symbol => symbol.name === name)
      );
      for (const role of PYTHON_PROCESSES) {
        const symbol = getKbeSymbol(name, role);
        if (expectedRoles.includes(role)) {
          expect(symbol?.signature).toBe(`${name}: int`);
        } else {
          expect(symbol, `${role} must not expose ${name}`).toBeNull();
        }
      }
    }

    expect(getKbeSymbol('LOG_ON_ACCEPT')?.summaryEn).toContain('replace the existing connection');
    expect(getKbeSymbol('LOG_ON_WAIT_FOR_DESTROY')?.summaryEn).toContain('does not queue');
    expect(getKbeSymbol('NEXT_ONLY')?.summaryEn).toContain('next scheduled pass');
    expect(filterKbeSymbols('LOG_TYPE_INFO').map(symbol => symbol.name)).toEqual(['LOG_TYPE_INFO']);
    expect(filterKbeSymbols('LOG_ON_ACCEPT')).toEqual([]);
  });
});
