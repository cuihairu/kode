import { describe, expect, it } from 'vitest';
import { PYTHON_PROCESSES, processApiSymbols } from '../src/backend/pythonProcess';
import { KBE_SYMBOLS, filterKbeSymbols, getKbeSymbol } from '../src/kbeModuleIndex';

describe('database engine API documentation', () => {
  it('documents the command and aliases bilingually without collapsing role signatures', () => {
    for (const name of ['executeRawDatabaseCommand', 'DatabaseCommandCallback', 'DatabaseCommandResult']) {
      const entry = KBE_SYMBOLS.find(symbol => symbol.name === name);
      expect(entry?.summary, `${name} Chinese summary`).toBeTruthy();
      expect(entry?.summaryEn, `${name} English summary`).toBeTruthy();
    }

    const commandSignatures = new Set<string>();
    for (const role of PYTHON_PROCESSES) {
      const manifestEntry = processApiSymbols(role).find(symbol => symbol.name === 'executeRawDatabaseCommand');
      if (!manifestEntry) { continue; }
      const entry = getKbeSymbol('executeRawDatabaseCommand', role)!;
      expect(entry.signature).toBe(manifestEntry.signature);
      expect(entry.summaryEn).toContain('dbmgr');
      commandSignatures.add(entry.signature);
    }
    expect(commandSignatures.size).toBe(3);

    expect(getKbeSymbol('DatabaseCommandCallback', 'interfaces')?.summaryEn).toContain('affected-row count');
    expect(getKbeSymbol('DatabaseCommandResult', 'interfaces')?.summaryEn).toContain('bytes');
    expect(getKbeSymbol('DatabaseCommandCallback', 'dbmgr')).toBeNull();
    expect(getKbeSymbol('DatabaseCommandResult', 'base')).toBeNull();
    expect(filterKbeSymbols('executeRawDatabaseCommand')).toEqual([]);
    expect(filterKbeSymbols('executeRawDatabaseCommand', 'base').map(symbol => symbol.name))
      .toEqual(['executeRawDatabaseCommand']);
  });
});
