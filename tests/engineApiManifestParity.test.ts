import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { PYTHON_PROCESSES, processApiSymbols } from '../src/backend/pythonProcess';

const typingsRoot = path.resolve(__dirname, '../typings');

describe('engine process API manifest parity', () => {
  it('keeps all eight role catalogs in sync with their public KBEngine re-exports', () => {
    expect([...PYTHON_PROCESSES].sort()).toEqual([
      'base', 'bots', 'cell', 'client', 'dbmgr', 'interfaces', 'logger', 'loginapp'
    ]);

    let combinations = 0;
    for (const role of PYTHON_PROCESSES) {
      const symbols = processApiSymbols(role);
      const names = symbols.map(symbol => symbol.name);
      expect(new Set(names).size, `${role} manifest contains duplicate names`).toBe(names.length);

      const initStub = fs.readFileSync(path.join(typingsRoot, role, 'KBEngine', '__init__.pyi'), 'utf8');
      const publicExports = [...initStub.matchAll(/\bas ([A-Za-z_]\w*)/g)].map(match => match[1]);
      const moduleExports = [...initStub.matchAll(/^from \._module import ([A-Za-z_]\w*) as \1$/gm)]
        .map(match => match[1]);
      const manifestNames = new Set(names);
      const exportNames = new Set(publicExports);

      expect(names.filter(name => !exportNames.has(name)), `${role} manifest entries missing from __init__.pyi`)
        .toEqual([]);
      expect(moduleExports.filter(name => !manifestNames.has(name)), `${role} unlisted _module exports`)
        .toEqual([]);
      combinations += names.length;
    }

    expect(combinations).toBe(502);
  });
});
