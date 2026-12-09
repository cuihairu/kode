import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { PythonClassIndex, type PythonClassDef } from '../src/backend/pythonClassIndex';
import { Uri } from './fake-vscode/core';
import { workspace } from './fake-vscode/workspaceState';
import { makeTextDocument } from './helpers/vscodeStub';

// IDXRECON-03 P1 等价断言（先钉后改）：MRO 语义只看**查询面结果**——
// resolveSelfMethod / mroClasses 的命中、miss、顺序（C3 线性化序）。
// 不断言任何缓存内部结构（mroCache.has/mroDeps 等），因此本文件在
// 「写路径逐条删缓存」（现状）与「版本戳惰性失效」（目标）两种模型下
// 必须逐例同时通过——这就是重构的语义等价判据。
// 语义来源（现状行为快照）：tests/pythonMroDependencyCascade.test.ts 的
// 七个级联场景 + C3 顺序，全部翻译为查询面断言。

type MroInternals = {
  classKey: (cls: PythonClassDef) => string;
  mroClasses: (cls: PythonClassDef) => PythonClassDef[];
};

const originalFind = workspace.findFiles;
const temporaryDirectories: string[] = [];

afterEach(() => {
  workspace.findFiles = originalFind;
  workspace.textDocuments = [];
  for (const dir of temporaryDirectories.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function internals(index: PythonClassIndex): MroInternals {
  return index as unknown as MroInternals;
}

function fixture(sources: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-mro-equiv-'));
  temporaryDirectories.push(root);
  const files: Record<string, string> = {};
  for (const [name, source] of Object.entries(sources)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source, 'utf8');
    files[name] = file;
  }
  workspace.findFiles = (async (glob: string) => Object.values(files)
    .filter(file => glob.endsWith('.py') ? file.endsWith('.py') : false)
    .map(file => Uri.file(file))) as typeof workspace.findFiles;
  const index = new PythonClassIndex();
  return { files, index, state: internals(index) };
}

function commit(index: PythonClassIndex, file: string, content: string, version: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  index.syncDocumentParse(makeTextDocument(content, {
    fileName: file,
    languageId: 'python',
    version
  }));
}

async function cls(index: PythonClassIndex, className: string): Promise<PythonClassDef> {
  const [found] = await index.findClassesByName(className);
  if (!found) { throw new Error(`${className} should be indexed`); }
  return found;
}

/** 查询面断言：MRO 线性化顺序 = 类名序列 */
function mroNames(state: MroInternals, target: PythonClassDef): string[] {
  return state.mroClasses(target).map(item => item.name);
}

describe('MRO 语义等价断言（查询面，新旧失效模型同判据）', () => {
  it('C3 线性化顺序稳定:菱形继承顺序 = [子, 左基, 右基, 共同祖先]（Python 左优先）', async () => {
    const { index, state } = fixture({
      'grand.py': 'class Grand:\n    def tick(self):\n        pass\n',
      'left.py': 'from grand import Grand\nclass Left(Grand):\n    def leftOnly(self):\n        pass\n',
      'right.py': 'from grand import Grand\nclass Right(Grand):\n    def rightOnly(self):\n        pass\n',
      'sub.py': 'from left import Left\nfrom right import Right\nclass Sub(Left, Right):\n    def run(self):\n        pass\n'
    });
    const sub = await cls(index, 'Sub');
    expect(mroNames(state, sub)).toEqual(['Sub', 'Left', 'Right', 'Grand']);
  });

  it('无关文件提交后查询结果不变', async () => {
    const { files, index } = fixture({
      'base.py': 'class Base:\n    def tick(self):\n        pass\n',
      'avatar.py': 'from base import Base\nclass Avatar(Base):\n    def run(self):\n        self.tick()\n',
      'unrelated.py': 'class Unrelated:\n    def work(self):\n        pass\n'
    });
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['base.py'], line: 1 });

    commit(index, files['unrelated.py'], 'class Unrelated:\n    def work(self):\n        x = 1\n', 2);

    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['base.py'], line: 1 });
  });

  it('基类方法变化后查询反映新基类（旧方法 miss、新方法 hit）', async () => {
    const { files, index } = fixture({
      'base.py': 'class Base:\n    def tick(self):\n        pass\n',
      'avatar.py': 'from base import Base\nclass Avatar(Base):\n    def run(self):\n        self.tick()\n'
    });
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['base.py'], line: 1 });

    commit(index, files['base.py'], 'class Base:\n    def fresh(self):\n        pass\n', 2);

    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick')).toBeNull();
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'fresh'))
      .toMatchObject({ filePath: files['base.py'], line: 1 });
  });

  it('新文件补上缺失 base 后由 miss 转 hit', async () => {
    const { files, index } = fixture({
      'avatar.py': 'class Avatar(RunMixin):\n    def run(self):\n        self.tick()\n'
    });
    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick')).toBeNull();

    const mix = path.join(path.dirname(files['avatar.py']), 'mix.py');
    commit(index, mix, 'class RunMixin:\n    def tick(self):\n        pass\n', 1);

    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick'))
      .toMatchObject({ filePath: mix, line: 1 });
  });

  it('re-export 中间文件改动后解析目标切换', async () => {
    const { files, index } = fixture({
      'pkg/mix.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'pkg/alternate.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'pkg/__init__.py': 'from .mix import RunMixin\n',
      'pkg/avatar.py': 'from pkg import RunMixin\nclass Avatar(RunMixin):\n    def run(self):\n        self.tick()\n'
    });
    expect(await index.resolveSelfMethod(files['pkg/avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['pkg/mix.py'] });

    commit(index, files['pkg/__init__.py'], 'from .alternate import RunMixin\n', 2);

    expect(await index.resolveSelfMethod(files['pkg/avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['pkg/alternate.py'], line: 1 });
  });

  it('byName 候选数变化:唯一→歧义 miss→再唯一 hit', async () => {
    const { files, index } = fixture({
      'mix.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'avatar.py': 'class Avatar(RunMixin):\n    def run(self):\n        self.tick()\n'
    });
    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick'))
      .toMatchObject({ filePath: files['mix.py'] });

    const other = path.join(path.dirname(files['avatar.py']), 'other.py');
    commit(index, other, 'class RunMixin:\n    def tick(self):\n        pass\n', 1);
    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick')).toBeNull();

    commit(index, other, 'class Other:\n    pass\n', 2);
    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick'))
      .toMatchObject({ filePath: files['mix.py'], line: 1 });
  });

  it('只改方法体:查询结果与 MRO 顺序均不变', async () => {
    const { files, index, state } = fixture({
      'base.py': 'class Base:\n    def tick(self):\n        pass\n',
      'avatar.py': 'from base import Base\nclass Avatar(Base):\n    def run(self):\n        self.tick()\n'
    });
    const avatar = await cls(index, 'Avatar');
    const before = mroNames(state, avatar);

    commit(index, files['base.py'], 'class Base:\n    def tick(self):\n        x = 1\n', 2);

    expect(mroNames(state, avatar)).toEqual(before);
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['base.py'] });
  });

  it('imports 变化但 base 文本不变:解析目标切换', async () => {
    const { files, index } = fixture({
      'a/mix.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'b/mix.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'avatar.py': 'from a.mix import RunMixin\nclass Avatar(RunMixin):\n    def run(self):\n        self.tick()\n'
    });
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['a/mix.py'] });

    commit(index, files['avatar.py'],
      'from b.mix import RunMixin\nclass Avatar(RunMixin):\n    def run(self):\n        self.tick()\n', 2);

    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['b/mix.py'], line: 1 });
  });

  it('跨两层继承传递:祖先变化后父子两级查询都反映新祖先', async () => {
    const { files, index } = fixture({
      'grand.py': 'class Grand:\n    def tick(self):\n        pass\n',
      'base.py': 'from grand import Grand\nclass Base(Grand):\n    def run(self):\n        self.tick()\n',
      'avatar.py': 'from base import Base\nclass Avatar(Base):\n    def run(self):\n        self.tick()\n'
    });
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['grand.py'] });
    expect(await index.resolveSelfMethod(files['base.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['grand.py'] });

    commit(index, files['grand.py'], 'class Grand:\n    def fresh(self):\n        pass\n', 2);

    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick')).toBeNull();
    expect(await index.resolveSelfMethod(files['base.py'], 3, 'tick')).toBeNull();
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'fresh'))
      .toMatchObject({ filePath: files['grand.py'], line: 1 });
    expect(await index.resolveSelfMethod(files['base.py'], 3, 'fresh'))
      .toMatchObject({ filePath: files['grand.py'], line: 1 });
  });

  it('miss(负缓存)语义:不存在的方法稳定 miss，相关文件变化后重新判定', async () => {
    const { files, index } = fixture({
      'base.py': 'class Base:\n    def tick(self):\n        pass\n',
      'avatar.py': 'from base import Base\nclass Avatar(Base):\n    def run(self):\n        self.tick()\n'
    });
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'nope')).toBeNull();
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'nope')).toBeNull();

    commit(index, files['base.py'], 'class Base:\n    def tick(self):\n        pass\n    def nope(self):\n        pass\n', 2);

    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'nope'))
      .toMatchObject({ filePath: files['base.py'] });
  });
});
