import { describe, expect, it } from 'vitest';
import {
  MATH_STUB_PATH,
  buildMathStubDocument,
  buildMathStubUriString,
  filterMathSymbols,
  getMathAliases,
  getMathFromImportCompletionPrefix,
  getMathImportedBindings,
  getMathSymbol,
  isMathStubPath,
  resolveMathAccessAtPosition,
  resolveMathImportedSymbolAtPosition
} from '../src/mathModuleIndex';

describe('built-in Math module index', () => {
  it('recognizes explicit Math imports without matching standard-library math', () => {
    expect(getMathAliases('import Math\nimport Math as M\n')).toEqual(new Set(['Math', 'M']));
    expect(getMathAliases('import os, Math as Geometry\n')).toEqual(new Set(['Geometry']));
    expect(getMathAliases('import math\nimport MathExtra\nfrom Math import Vector3\n')).toEqual(new Set());
    expect(getMathAliases('# import Math\ntext = "import Math"\n')).toEqual(new Set());
  });

  it('exports only the three vector classes registered by the engine', () => {
    expect(filterMathSymbols('').map(entry => entry.name)).toEqual(['Vector2', 'Vector3', 'Vector4']);
    expect(filterMathSymbols('vector3').map(entry => entry.name)).toEqual(['Vector3']);
    expect(getMathSymbol('Vector3')?.signature).toBe('class Vector3');
    expect(getMathSymbol('floor')).toBeNull();
    expect(getMathSymbol('vector3')).toBeNull();
  });

  it('resolves imported aliases and rejects member pseudo-accesses', () => {
    const aliases = getMathAliases('import Math as M\n');
    const line = 'value = M.Vector3(1, 2, 3)';
    const start = line.indexOf('Vector3');
    expect(resolveMathAccessAtPosition(line, start + 2, aliases)).toEqual({
      alias: 'M',
      symbol: 'Vector3',
      symbolStart: start,
      symbolEnd: start + 'Vector3'.length
    });
    expect(resolveMathAccessAtPosition(line, line.indexOf('M') + 1, aliases)).toBeNull();
    const nested = 'value = self.M.Vector3()';
    expect(resolveMathAccessAtPosition(nested, nested.indexOf('Vector3') + 2, aliases)).toBeNull();
    const comment = '# M.Vector3()';
    expect(resolveMathAccessAtPosition(comment, comment.indexOf('Vector3') + 2, aliases)).toBeNull();
  });

  it('tracks from-import bindings including aliases and multiline imports', () => {
    const source = [
      'from Math import Vector2, Vector3 as V',
      'from Math import (',
      '    Vector4 as Four,',
      ')',
      '# from Math import Vector1'
    ].join('\n');
    expect(getMathImportedBindings(source)).toEqual(new Map([
      ['Vector2', 'Vector2'],
      ['V', 'Vector3'],
      ['Four', 'Vector4']
    ]));
  });

  it('resolves import tokens and unambiguous imported usages', () => {
    const source = 'from Math import Vector3 as V\nvalue = V()';
    const importLine = 'from Math import Vector3 as V';
    expect(resolveMathImportedSymbolAtPosition(source, importLine, importLine.indexOf('Vector3') + 2)?.symbol).toBe('Vector3');
    expect(resolveMathImportedSymbolAtPosition(source, importLine, importLine.indexOf(' as V') + 4)?.symbol).toBe('Vector3');
    const usage = 'value = V()';
    expect(resolveMathImportedSymbolAtPosition(source, usage, usage.indexOf('V') + 1)).toEqual({
      symbol: 'Vector3',
      localName: 'V',
      symbolStart: usage.indexOf('V'),
      symbolEnd: usage.indexOf('V') + 1
    });
    const classLine = 'class Position(V)';
    expect(resolveMathImportedSymbolAtPosition(source, classLine, classLine.indexOf('V'))?.symbol).toBe('Vector3');
  });

  it('does not take over local or parameter bindings of an imported name', () => {
    const parameterSource = 'from Math import Vector3\ndef convert(Vector3):\n    return Vector3';
    const usage = '    return Vector3';
    expect(resolveMathImportedSymbolAtPosition(parameterSource, usage, usage.indexOf('Vector3') + 2)).toBeNull();
    const importLine = 'from Math import Vector3';
    expect(resolveMathImportedSymbolAtPosition(parameterSource, importLine, importLine.indexOf('Vector3') + 2)?.symbol).toBe('Vector3');

    const assignmentSource = 'from Math import Vector3\nVector3 = make_vector()\nvalue = Vector3()';
    const assignmentUsage = 'value = Vector3()';
    expect(resolveMathImportedSymbolAtPosition(assignmentSource, assignmentUsage, assignmentUsage.indexOf('Vector3') + 2)).toBeNull();
  });

  it('filters from-import member completion by the typed prefix', () => {
    expect(getMathFromImportCompletionPrefix('from Math import ')).toBe('');
    expect(getMathFromImportCompletionPrefix('from Math import Vector2, Vec')).toBe('Vec');
    expect(getMathFromImportCompletionPrefix('from Math import Vector3 as ')).toBeNull();
    expect(getMathFromImportCompletionPrefix('from math import ')).toBeNull();
  });

  it('builds a virtual stub whose navigation lines contain each shared re-export', () => {
    const stub = buildMathStubDocument();
    for (const name of ['Vector2', 'Vector3', 'Vector4'] as const) {
      expect(stub.content.split('\n')[stub.symbolLines[name]]).toContain(`${name} as ${name}`);
    }
    expect(stub.content).toContain('from _kbengine_shared._vectors import (');
    expect(stub.content).not.toMatch(/^class Vector[234]:/m);
    expect(buildMathStubUriString()).toBe(`kbe-stub:${MATH_STUB_PATH}`);
    expect(isMathStubPath('/math.pyi')).toBe(true);
    expect(isMathStubPath('/KBEngine.pyi')).toBe(false);
  });
});
