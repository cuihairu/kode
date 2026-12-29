import { expect, it } from 'vitest';
import { parsePythonAst } from '../src/backend/pythonAst';
import { pythonStatements } from '../src/backend/pythonParser';
import { getPythonMaskPassCountForTests, maskPythonNonCode, resetPythonMaskPassCountForTests } from '../src/backend/pythonLexicalMask';

const source = 'class Player:\n    pass\n' + '# comment\n'.repeat(65);

it('同源码复用语法树，编辑时换树，超过容量淘汰旧树', () => {
  const first = parsePythonAst(source);
  expect(parsePythonAst(source).tree).toBe(first.tree);
  expect(parsePythonAst(source.replace('Player', 'Seller')).tree).not.toBe(first.tree);
  for (let i = 0; i < 8; i++) {
    parsePythonAst(source + i);
  }
  expect(parsePythonAst(source).tree).not.toBe(first.tree);
});

it('同源码语句缓存不共享可变结果，修改文本后重算', () => {
  const first = pythonStatements(source);
  first[0].text = 'modified';
  first.pop();
  const second = pythonStatements(source);
  expect(second).toHaveLength(2);
  expect(second[0].text).toContain('Player');
  second[0].line = 9;
  expect(pythonStatements(source)[0].line).toBe(0);
  expect(pythonStatements(source.replace('Player', 'Seller'))[0].text).toContain('Seller');
});

it('重复请求共用词法掩码，等长文本编辑也会失效', () => {
  resetPythonMaskPassCountForTests();
  const before = maskPythonNonCode(source);
  expect(maskPythonNonCode(source)).toBe(before);
  expect(getPythonMaskPassCountForTests()).toBe(1);
  expect(maskPythonNonCode(source.replace('Player', 'Seller'))).toContain('Seller');
  expect(getPythonMaskPassCountForTests()).toBe(2);
});
