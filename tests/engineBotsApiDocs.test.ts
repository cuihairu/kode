import { describe, expect, it } from 'vitest';
import { PYTHON_PROCESSES, processApiSymbols } from '../src/backend/pythonProcess';
import { KBE_SYMBOLS, buildKbeStubDocument, filterKbeSymbols, getKbeSymbol } from '../src/kbeModuleIndex';

const NAMES = ['addBots', 'bots', 'disconnect', 'fireEvent', 'player'];

describe('bots/client engine API documentation', () => {
  it('documents these APIs bilingually and preserves their role boundaries', () => {
    for (const name of NAMES) {
      const entry = KBE_SYMBOLS.find(symbol => symbol.name === name)!;
      expect(entry.summary).toBeTruthy();
      expect(entry.summaryEn).toBeTruthy();
      expect(filterKbeSymbols(name)).toEqual([]);
    }

    for (const role of PYTHON_PROCESSES) {
      const allowed = role === 'bots' ? NAMES : ['disconnect', 'fireEvent', 'player'];
      for (const name of NAMES) {
        const manifestEntry = processApiSymbols(role).find(symbol => symbol.name === name);
        const visible = getKbeSymbol(name, role);
        if (allowed.includes(name)) {
          expect(visible?.signature).toBe(manifestEntry?.signature);
        } else {
          expect(visible, `${role} must not expose ${name}`).toBeNull();
        }
      }
    }

    expect(getKbeSymbol('addBots')?.summaryEn).toContain('rate-limited');
    expect(getKbeSymbol('player')?.summaryEn).toContain('controlled entity');
    expect(buildKbeStubDocument('bots').content).toContain('PyBots = Any');
  });
});
