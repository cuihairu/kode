import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { PythonClassIndex, type PythonClassDef } from '../src/backend/pythonClassIndex';
import { Uri } from './fake-vscode/core';
import { workspace } from './fake-vscode/workspaceState';
import { makeTextDocument } from './helpers/vscodeStub';

// MRO index dependency-cascade regression: after a file commits, only the MRO entries that
// really depend on it are rebuilt. Covers: unrelated file, base-class file, missing-base
// completion, re-export intermediate, byName candidate-count change, body-only change,
// imports change, and transitive deps across two inheritance levels.

type MroInternals = {
  mroCache: Map<string, PythonClassDef[]>;
  mroDeps: Map<string, Set<string>>;
  mroIncomplete: Set<string>;
  mroNameDeps: Map<string, Set<string>>;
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-mro-deps-'));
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

async function warm(
  index: PythonClassIndex,
  state: MroInternals,
  className: string
): Promise<{ cls: PythonClassDef; key: string }> {
  const [cls] = await index.findClassesByName(className);
  if (!cls) { throw new Error(`${className} should be indexed before warming MRO`); }
  const key = state.classKey(cls);
  state.mroClasses(cls);
  return { cls, key };
}

describe('Python MRO 依赖级联', () => {
  it('无关文件变化不影响其他类的 MRO 缓存', async () => {
    const { files, index, state } = fixture({
      'base.py': 'class Base:\n    def tick(self):\n        pass\n',
      'avatar.py': 'from base import Base\nclass Avatar(Base):\n    def run(self):\n        self.tick()\n',
      'unrelated.py': 'class Unrelated:\n    def work(self):\n        pass\n'
    });
    const { key } = await warm(index, state, 'Avatar');
    const cached = state.mroCache.get(key);
    expect(cached, 'Avatar MRO 应先被缓存').toBeTruthy();

    commit(index, files['unrelated.py'],
      'class Unrelated:\n    def work(self):\n        x = 1\n', 2);

    expect(state.mroCache.get(key), '无关文件提交不得清掉 Avatar MRO').toBe(cached);
    expect(state.mroDeps.get(files['unrelated.py']), '无关文件不应登记为 MRO 依赖').toBeUndefined();
  });

  it('基类文件变化使依赖它的子类 MRO 失效并重建', async () => {
    const { files, index, state } = fixture({
      'base.py': 'class Base:\n    def tick(self):\n        pass\n',
      'avatar.py': 'from base import Base\nclass Avatar(Base):\n    def run(self):\n        self.tick()\n'
    });
    const { key } = await warm(index, state, 'Avatar');
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['base.py'], line: 1 });

    commit(index, files['base.py'],
      'class Base:\n    def fresh(self):\n        pass\n', 2);

    expect(state.mroCache.has(key), '基类变化应删掉子类 MRO 缓存').toBe(false);
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick')).toBeNull();
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'fresh'))
      .toMatchObject({ filePath: files['base.py'], line: 1 });
  });

  it('新文件补上此前缺失的 base 后，不完整 MRO 失效并重建', async () => {
    const { files, index, state } = fixture({
      'avatar.py': 'class Avatar(RunMixin):\n    def run(self):\n        self.tick()\n'
    });
    const { key } = await warm(index, state, 'Avatar');
    expect(state.mroIncomplete.has(key), 'base 未解析时应标记 incomplete').toBe(true);
    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick')).toBeNull();

    const mix = path.join(path.dirname(files['avatar.py']), 'mix.py');
    commit(index, mix, 'class RunMixin:\n    def tick(self):\n        pass\n', 1);

    expect(state.mroCache.has(key), '新类改变 byName 候选后应删掉不完整 MRO').toBe(false);
    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick'))
      .toMatchObject({ filePath: mix, line: 1 });
  });

  it('re-export 中间文件登记为依赖，改动后子类 MRO 重建', async () => {
    const { files, index, state } = fixture({
      'pkg/mix.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'pkg/alternate.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'pkg/__init__.py': 'from .mix import RunMixin\n',
      'pkg/avatar.py': 'from pkg import RunMixin\nclass Avatar(RunMixin):\n    def run(self):\n        self.tick()\n'
    });
    const { key } = await warm(index, state, 'Avatar');
    expect(await index.resolveSelfMethod(files['pkg/avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['pkg/mix.py'] });
    expect(state.mroDeps.get(files['pkg/__init__.py'])?.has(key),
      '__init__.py 是解析途经文件，应登记为 MRO 依赖').toBe(true);

    commit(index, files['pkg/__init__.py'], 'from .alternate import RunMixin\n', 2);

    expect(state.mroCache.has(key), 're-export 改动应删掉子类 MRO').toBe(false);
    expect(await index.resolveSelfMethod(files['pkg/avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['pkg/alternate.py'], line: 1 });
  });

  it('byName 唯一候选被增加/删除时，相关 MRO 失效并重新判定', async () => {
    const { files, index, state } = fixture({
      'mix.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'avatar.py': 'class Avatar(RunMixin):\n    def run(self):\n        self.tick()\n'
    });
    const { key } = await warm(index, state, 'Avatar');
    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick'))
      .toMatchObject({ filePath: files['mix.py'] });
    expect(state.mroNameDeps.get('RunMixin')?.has(key),
      '按名回退解析应登记名字依赖').toBe(true);

    const other = path.join(path.dirname(files['avatar.py']), 'other.py');
    commit(index, other, 'class RunMixin:\n    def tick(self):\n        pass\n', 1);

    expect(state.mroCache.has(key), '新增同名类应删掉依赖该名字的 MRO').toBe(false);
    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick')).toBeNull();

    commit(index, other, 'class Other:\n    pass\n', 2);

    expect(state.mroCache.has(key), '删除同名类应再次删掉相关 MRO').toBe(false);
    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick'))
      .toMatchObject({ filePath: files['mix.py'], line: 1 });
  });

  it('只改方法体且结构签名不变时保留 MRO 缓存', async () => {
    const { files, index, state } = fixture({
      'base.py': 'class Base:\n    def tick(self):\n        pass\n',
      'avatar.py': 'from base import Base\nclass Avatar(Base):\n    def run(self):\n        self.tick()\n'
    });
    const { key } = await warm(index, state, 'Avatar');
    const cached = state.mroCache.get(key);
    expect(cached).toBeTruthy();

    commit(index, files['base.py'],
      'class Base:\n    def tick(self):\n        x = 1\n', 2);

    expect(state.mroCache.get(key), '方法体变化不得清 MRO 缓存').toBe(cached);
    expect(state.mroDeps.get(files['base.py'])?.has(key)).toBe(true);
  });

  it('imports 变化但 base 文本不变时仍使 MRO 失效', async () => {
    const { files, index, state } = fixture({
      'a/mix.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'b/mix.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'avatar.py': 'from a.mix import RunMixin\nclass Avatar(RunMixin):\n    def run(self):\n        self.tick()\n'
    });
    const { key } = await warm(index, state, 'Avatar');
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['a/mix.py'] });
    expect(state.mroDeps.get(files['avatar.py'])?.has(key)).toBe(true);

    commit(index, files['avatar.py'],
      'from b.mix import RunMixin\nclass Avatar(RunMixin):\n    def run(self):\n        self.tick()\n', 2);

    expect(state.mroCache.has(key), 'imports 改变 base 解析目标，应删掉 MRO').toBe(false);
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['b/mix.py'], line: 1 });
  });

  it('跨两层继承的传递依赖：改祖先基类同时失效子类和父类 MRO', async () => {
    const { files, index, state } = fixture({
      'grand.py': 'class Grand:\n    def tick(self):\n        pass\n',
      'base.py': 'from grand import Grand\nclass Base(Grand):\n    def run(self):\n        self.tick()\n',
      'avatar.py': 'from base import Base\nclass Avatar(Base):\n    def run(self):\n        self.tick()\n'
    });
    const avatar = await warm(index, state, 'Avatar');
    const base = await warm(index, state, 'Base');
    expect(state.mroDeps.get(files['grand.py'])?.has(avatar.key)).toBe(true);
    expect(state.mroDeps.get(files['grand.py'])?.has(base.key)).toBe(true);

    commit(index, files['grand.py'],
      'class Grand:\n    def fresh(self):\n        pass\n', 2);

    expect(state.mroCache.has(avatar.key), '祖先变化应级联失效子类 MRO').toBe(false);
    expect(state.mroCache.has(base.key), '祖先变化应级联失效父类 MRO').toBe(false);
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick')).toBeNull();
    expect(await index.resolveSelfMethod(files['base.py'], 3, 'tick')).toBeNull();
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'fresh'))
      .toMatchObject({ filePath: files['grand.py'], line: 1 });
    expect(await index.resolveSelfMethod(files['base.py'], 3, 'fresh'))
      .toMatchObject({ filePath: files['grand.py'], line: 1 });
  });
});
