import { describe, expect, it } from 'vitest';
import type { PythonSymbolCall, PythonSymbolMethod, PythonSymbolsRustResult } from '../src/backend/pythonCallGraphRust';
import { parsePythonMethodBlocks, rustSymbolsToIndexedMethodLocations } from '../src/entityMapping';

// C-20: lock the Rust 0-based symbol → indexed method location conversion to
// TS parser semantics using a small source fixture whose line ledger is local
// and explicit (demo scripts evolve independently of this conversion contract).
const sym = (
  name: string,
  line: number,
  character: number,
  endLine: number,
  calls: Array<[string, number, number]> = []
): PythonSymbolMethod => ({
  name,
  line,
  character,
  isAsync: false,
  decorators: [],
  params: [],
  endLine,
  calls: calls.map(([methodName, callLine, callCharacter]): PythonSymbolCall => ({
    methodName,
    line: callLine,
    character: callCharacter
  }))
});

const fileSymbols = (filePath: string, methods: PythonSymbolMethod[]): PythonSymbolsRustResult => [
  {
    filePath,
    lineCount: 1,
    classes: [
      {
        name: 'Demo',
        qualifiedName: 'Demo',
        bases: [],
        startLine: 0,
        endLine: methods.length ? methods[methods.length - 1].endLine : 0,
        decorators: [],
        methods,
        attributes: []
      }
    ],
    functions: [],
    imports: [],
    errors: []
  }
];

const normalized = (methods: ReturnType<typeof parsePythonMethodBlocks>) =>
  methods
    .map(method => ({
      methodName: method.methodName,
      line: method.line,
      character: method.character,
      endLine: method.endLine,
      calls: [...method.calls]
        .map(call => ({ methodName: call.methodName, line: call.line, character: call.character }))
        .sort((a, b) => a.line - b.line || a.character - b.character || a.methodName.localeCompare(b.methodName))
    }))
    .sort((a, b) => a.line - b.line || a.methodName.localeCompare(b.methodName));

describe('rustSymbolsToIndexedMethodLocations', () => {
  it('maps a decorator-led method and self call to TS line/column/endLine semantics', () => {
    const path = '/scripts/cell/Demo.py';
    const text = [
      'class Demo:',
      '\tdef caller(self):',
      '\t\tself.target()',
      '',
      '\t@staticmethod',
      '\tdef target(value):',
      '\t\treturn value',
      ''
    ].join('\n');
    // Rust reports the decorator line for target and the call expression's
    // `self` column; mapping must locate def target and shift the call by 5.
    const symbols = fileSymbols(path, [
      sym('caller', 1, 1, 2, [['target', 2, 2]]),
      sym('target', 4, 1, 6)
    ]);
    const rust = rustSymbolsToIndexedMethodLocations([{ path, text }], symbols);
    expect(normalized(rust)).toEqual(normalized(parsePythonMethodBlocks(text, path)));
    expect(rust.map(method => [method.line, method.character, method.endLine])).toEqual([
      [2, 5, 4],
      [6, 5, 8]
    ]);
    expect(rust[0].calls).toEqual([{ methodName: 'target', line: 3, character: 7, filePath: path }]);
  });

  it('self(...) without a method chain is omitted to match the TS parser', () => {
    const path = '/scripts/cell/Weird.py';
    const text = ['class Weird:', '\tdef go(self):', '\t\tself()'].join('\n');
    const symbols = fileSymbols(path, [sym('go', 1, 1, 2, [['self', 2, 2]])]);
    const rust = rustSymbolsToIndexedMethodLocations([{ path, text }], symbols);
    expect(normalized(rust)).toEqual(normalized(parsePythonMethodBlocks(text, path)));
  });

  it('returns no methods when files and Rust symbols are out of sync', () => {
    const rust = rustSymbolsToIndexedMethodLocations(
      [{ path: '/a.py', text: 'class A:\n\tdef x(self):\n\t\tpass' }],
      []
    );
    expect(rust).toEqual([]);
  });
});
