import { describe, expect, it } from 'vitest';
import { comparePythonTypeFingerprints, pythonTypeFingerprints } from '../src/backend/pythonTypeFingerprints';

describe('Python type/value fingerprints', () => {
  it('ignores same-type literal value edits but detects a type-shape change', () => {
    const one = pythonTypeFingerprints('PRICE = 100\n');
    const two = pythonTypeFingerprints('PRICE = 200\n');
    const text = pythonTypeFingerprints("PRICE = '100'\n");
    expect(one.signature).toBe(two.signature);
    expect(one.values).not.toBe(two.values);
    expect(one.signature).not.toBe(text.signature);
  });

  it('keeps explicit Literal values in the signature and literal dependency fingerprint', () => {
    const one = pythonTypeFingerprints('PRICE: Literal[100] = 100\n');
    const two = pythonTypeFingerprints('PRICE: Literal[200] = 200\n');
    expect(one.signature).not.toBe(two.signature);
    expect(one.literals).not.toBe(two.literals);
  });

  it('reports only modules whose type signature changed', () => {
    const previous = new Map([
      ['Avatar.py', pythonTypeFingerprints('PRICE = 100\n')],
      ['Shop.py', pythonTypeFingerprints('def buy():\n    return 1\n')]
    ]);
    const current = new Map([
      ['Avatar.py', pythonTypeFingerprints("PRICE = '100'\n")],
      ['Shop.py', pythonTypeFingerprints('def buy():\n    return 2\n')]
    ]);
    expect(comparePythonTypeFingerprints(previous, current).signatureChanged).toEqual(['Avatar.py']);
  });
});
