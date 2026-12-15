import { describe, expect, it } from 'vitest';
import { PYTHON_PROCESSES, processApiSymbols } from '../src/backend/pythonProcess';
import { filterKbeSymbols, getKbeSymbol } from '../src/kbeModuleIndex';

describe('role-aware engine symbol lookup', () => {
  it('preserves every role signature and filters symbols absent from that role', () => {
    const allNames = new Set(PYTHON_PROCESSES.flatMap(role => processApiSymbols(role).map(symbol => symbol.name)));

    for (const role of PYTHON_PROCESSES) {
      const roleSymbols = processApiSymbols(role);
      const roleNames = new Set(roleSymbols.map(symbol => symbol.name));
      const completions = filterKbeSymbols('', role);
      const expectedNames = new Set(roleNames);
      if (roleNames.has('Entity')) { expectedNames.add('KBEntity'); }
      expect(new Set(completions.map(symbol => symbol.name))).toEqual(expectedNames);

      for (const symbol of roleSymbols) {
        expect(getKbeSymbol(symbol.name, role)?.signature, `${role}.${symbol.name}`).toBe(symbol.signature);
        expect(filterKbeSymbols(symbol.name, role).find(entry => entry.name === symbol.name)?.signature,
          `${role}.${symbol.name} completion`).toBe(symbol.signature);
      }

      expect(getKbeSymbol('KBEntity', role)?.aliasOf ?? null).toBe(roleNames.has('Entity') ? 'Entity' : null);
      for (const name of allNames) {
        if (!roleNames.has(name)) {
          expect(getKbeSymbol(name, role), `${role} must not expose ${name}`).toBeNull();
        }
      }
    }
  });

  it('keeps the kode KBEntity alias and the non-module FixedDict model separate', () => {
    expect(getKbeSymbol('KBEntity')?.aliasOf).toBe('Entity');
    expect(getKbeSymbol('KBEntity', 'base')?.signature).toBe('class KBEntity(Entity)');
    expect(getKbeSymbol('FixedDict')?.kind).toBe('class');
    expect(getKbeSymbol('FixedDict', 'base')).toBeNull();
    expect(filterKbeSymbols('FixedDict', 'base')).toEqual([]);
  });
});
