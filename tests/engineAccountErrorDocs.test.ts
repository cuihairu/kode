import { describe, expect, it } from 'vitest';
import { PYTHON_PROCESSES, processApiSymbols } from '../src/backend/pythonProcess';
import { KBE_SYMBOLS, filterKbeSymbols, getKbeSymbol } from '../src/kbeModuleIndex';

const EXPECTED: Record<string, { value: number; meaning: string }> = {
  SERVER_ERR_ACCOUNT_CREATE_FAILED: { value: 7, meaning: 'account creation failed' },
  SERVER_ERR_ACCOUNT_LOGIN_ANOTHER: { value: 9, meaning: 'logged in elsewhere' },
  SERVER_ERR_ACCOUNT_IS_ONLINE: { value: 10, meaning: 'already logged in' },
  SERVER_ERR_ACCOUNT_LOCK: { value: 15, meaning: 'account is locked' },
  SERVER_ERR_ACCOUNT_DEADLINE: { value: 16, meaning: 'account has expired' },
  SERVER_ERR_ACCOUNT_NOT_ACTIVATED: { value: 17, meaning: 'not activated' },
  SERVER_ERR_ACCOUNT_REGISTER_NOT_AVAILABLE: { value: 21, meaning: 'registration is not available' },
  SERVER_ERR_ACCOUNT_RESET_PASSWORD_NOT_AVAILABLE: { value: 36, meaning: 'password reset is not available' },
  SERVER_ERR_ACCOUNT_LOGIN_ANOTHER_SERVER: { value: 37, meaning: 'another server' }
};

describe('account server error documentation', () => {
  it('records source-backed meanings, numeric values, signatures, and visible roles', () => {
    for (const [name, expected] of Object.entries(EXPECTED)) {
      const curated = KBE_SYMBOLS.find(symbol => symbol.name === name)!;
      expect(curated.summaryEn, name).toContain(expected.meaning);
      expect(curated.signature).toBe(`${name}: int = ${expected.value}`);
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

    expect(getKbeSymbol('SERVER_ERR_ACCOUNT_LOGIN_ANOTHER')?.summaryEn)
      .not.toBe(getKbeSymbol('SERVER_ERR_ACCOUNT_LOGIN_ANOTHER_SERVER')?.summaryEn);
  });
});
