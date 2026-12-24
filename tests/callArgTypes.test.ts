/**
 * KODE-CALLARG-001 core: def signature + call-site argument extraction.
 *
 * prove-red perturbations (restore after each run):
 *   R1: drop def-signature recognition in analyzeCallArgTypesFile →
 *       cases 1/2/5 (functions discovered with parameter facts) fail.
 *   R2: drop per-argument type inference (type always null) →
 *       cases 1/2/4 (argument types) fail.
 *   R3: drop keyword-argument detection → case 3 fails (keyword mapped as
 *       positional / keyword lost).
 */
import { describe, expect, it } from 'vitest';
import { analyzeCallArgTypesFile } from '../src/backend/callArgTypesCore';

const FILE = '/demo/scripts/cell/lib.py';

describe('KODE-CALLARG-001 core extraction', () => {
  it('1. module def + literal call args: names, positions, inferred types', () => {
    const text = 'def parse(x, y):\n    return x\n\nparse(1, "s")\n';
    const analysis = analyzeCallArgTypesFile(text, FILE);
    expect(analysis.functions).toHaveLength(1);
    const fn = analysis.functions[0];
    expect(fn.name).toBe('parse');
    expect(fn.className).toBeNull();
    expect(fn.params.map(param => param.name)).toEqual(['x', 'y']);
    expect(fn.positional.map(param => param.name)).toEqual(['x', 'y']);
    expect(fn.params[0].line).toBe(0);
    expect(fn.params[0].nameStart).toBe(10);
    expect(fn.params[0].nameEnd).toBe(11);
    const call = analysis.calls.find(site => site.callee === 'parse');
    expect(call).toBeDefined();
    expect(call!.args.map(arg => arg.type)).toEqual(['int', 'str']);
    expect(call!.args.map(arg => arg.line)).toEqual([3, 3]);
  });

  it('2. multi-line signature and multi-line call parse the same as single-line', () => {
    const text = [
      'def foo(',
      '    x,',
      '    y="s",',
      '):',
      '    return x',
      '',
      'foo(',
      '    1.5,',
      '    "t"',
      ')'
    ].join('\n');
    const analysis = analyzeCallArgTypesFile(text, FILE);
    const fn = analysis.functions[0];
    expect(fn.params.map(param => param.name)).toEqual(['x', 'y']);
    expect(fn.params[1].hasDefault).toBe(true);
    expect(fn.params[1].line).toBe(2);
    const call = analysis.calls.find(site => site.callee === 'foo');
    expect(call!.args.map(arg => arg.type)).toEqual(['float', 'str']);
    expect(call!.args.map(arg => arg.line)).toEqual([7, 8]);
  });

  it('3. keyword arguments carry their keyword name; non-literal args stay unknown', () => {
    const text = 'def f(a, b):\n    pass\n\nf(a=1, b=compute())\nf(2, "x")\n';
    const analysis = analyzeCallArgTypesFile(text, FILE);
    const keywordCall = analysis.calls.find(site => site.args.some(arg => arg.keyword === 'a'));
    expect(keywordCall).toBeDefined();
    expect(keywordCall!.args[0]).toMatchObject({ keyword: 'a', type: 'int' });
    expect(keywordCall!.args[1]).toMatchObject({ keyword: 'b', type: null });
    const positional = analysis.calls.find(site => site.args[0]?.type === 'int' && site !== keywordCall);
    expect(positional).toBeDefined();
  });

  it('4. method defs flag self; self/cls and variadics leave the positional list', () => {
    const text = [
      'class A:',
      '    def m(self, x, *args, **kwargs):',
      '        return x',
      '',
      '    def call(self):',
      '        self.m(1, "extra")'
    ].join('\n');
    const analysis = analyzeCallArgTypesFile(text, FILE);
    const fn = analysis.functions[0];
    expect(fn.className).toBe('A');
    expect(fn.params[0].selfParam).toBe(true);
    expect(fn.params[2].variadic).toBe(true);
    expect(fn.params[3].variadic).toBe(true);
    expect(fn.positional.map(param => param.name)).toEqual(['x']);
    const call = analysis.calls.find(site => site.callee === 'self.m');
    expect(call).toBeDefined();
    expect(call!.args.map(arg => arg.type)).toEqual(['int', 'str']);
  });

  it('5. annotated params are flagged; keyword-only params are not positional', () => {
    const text = 'def f(a: int, *, b, c="x"):\n    pass\n';
    const analysis = analyzeCallArgTypesFile(text, FILE);
    const fn = analysis.functions[0];
    expect(fn.params[0].annotated).toBe(true);
    expect(fn.params[1].keywordOnly).toBe(true);
    expect(fn.params[2].keywordOnly).toBe(true);
    // annotated params still receive positional args (only the inference
    // face skips them); keyword-only params never do
    expect(fn.positional.map(param => param.name)).toEqual(['a']);
  });

  it('6. unpacking calls are marked; control keywords never become call sites', () => {
    const text = 'def f(a):\n    pass\n\nf(*items)\nfor i in range(3):\n    if f(i):\n        pass\n';
    const analysis = analyzeCallArgTypesFile(text, FILE);
    const unpacking = analysis.calls.find(site => site.args.some(arg => arg.unpacking));
    expect(unpacking).toBeDefined();
    expect(unpacking!.callee).toBe('f');
    expect(analysis.calls.some(site => site.callee === 'if')).toBe(false);
    expect(analysis.calls.some(site => site.callee === 'for')).toBe(false);
    expect(analysis.calls.some(site => site.callee === 'def')).toBe(false);
  });
});
