import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { PythonClassIndex, type PythonClassDef } from '../src/backend/pythonClassIndex';
import { Uri } from './fake-vscode/core';
import { workspace } from './fake-vscode/workspaceState';
import { makeTextDocument } from './helpers/vscodeStub';

// MRO 失效级联白盒回归（IDXRECON-03/04 新模型:版本戳惰性失效）。
// 新模型下写路径不删缓存,过期由「读时判据校验」表达:
//   - 缓存条目 = { mro, critFiles(途经文件->文件版本戳), critNames(名字->名字版本戳) }
//   - 条目过期 = critFiles/critNames 任一与当前版本戳失配(读时弃用+顺手删)
// 本文件钉新模型的失效行为;查询面语义等价由 tests/mroRedesign.equivalence.test.ts 钉
// (两种失效模型下同判据必绿)。场景集与旧版(写路径逐条删)一一对应。

type MroEntry = {
  mro: PythonClassDef[];
  critFiles: Map<string, number>;
  critNames: Map<string, number>;
};

type MroInternals = {
  mroCache: Map<string, MroEntry>;
  mroFileEpochs: Map<string, number>;
  mroNameVersions: Map<string, number>;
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
): Promise<{ cls: PythonClassDef; key: string; entry: MroEntry }> {
  const [cls] = await index.findClassesByName(className);
  if (!cls) { throw new Error(`${className} should be indexed before warming MRO`); }
  const key = state.classKey(cls);
  state.mroClasses(cls);
  const entry = state.mroCache.get(key);
  if (!entry) { throw new Error(`${className} MRO entry should be cached after warm`); }
  return { cls, key, entry };
}

/** 新模型判据: 条目对当前版本戳是否仍有效（= 读时校验的同一判据） */
function entryValid(state: MroInternals, entry: MroEntry): boolean {
  for (const [file, epoch] of entry.critFiles) {
    if ((state.mroFileEpochs.get(file) ?? 0) !== epoch) { return false; }
  }
  for (const [name, epoch] of entry.critNames) {
    if ((state.mroNameVersions.get(name) ?? 0) !== epoch) { return false; }
  }
  return true;
}

describe('Python MRO 依赖级联(版本戳惰性失效)', () => {
  it('无关文件变化不影响其他类的 MRO 缓存(条目存活且判据仍有效)', async () => {
    const { files, index, state } = fixture({
      'base.py': 'class Base:\n    def tick(self):\n        pass\n',
      'avatar.py': 'from base import Base\nclass Avatar(Base):\n    def run(self):\n        self.tick()\n',
      'unrelated.py': 'class Unrelated:\n    def work(self):\n        pass\n'
    });
    const { key, entry } = await warm(index, state, 'Avatar');

    commit(index, files['unrelated.py'],
      'class Unrelated:\n    def work(self):\n        x = 1\n', 2);

    expect(state.mroCache.get(key), '无关文件提交不得使 Avatar MRO 条目过期').toBe(entry);
    expect(entryValid(state, entry), '无关文件不在判据集里,判据不失配').toBe(true);
    expect(entry.critFiles.has(files['unrelated.py']), '无关文件不应进入 MRO 判据').toBe(false);
  });

  it('基类文件结构变化使依赖它的子类 MRO 判据失配(读时过期重建)', async () => {
    const { files, index, state } = fixture({
      'base.py': 'class Base:\n    def tick(self):\n        pass\n',
      'avatar.py': 'from base import Base\nclass Avatar(Base):\n    def run(self):\n        self.tick()\n'
    });
    const { key, entry } = await warm(index, state, 'Avatar');
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['base.py'], line: 1 });

    commit(index, files['base.py'],
      'class Base:\n    def fresh(self):\n        pass\n', 2);

    expect(entryValid(state, entry), '基类文件版本戳已 bump,判据应失配').toBe(false);
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick')).toBeNull();
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'fresh'))
      .toMatchObject({ filePath: files['base.py'], line: 1 });
    // 读时弃用+重建:新条目判据有效
    const rebuilt = state.mroCache.get(key);
    expect(rebuilt, '重建后条目应重新缓存').toBeTruthy();
    expect(rebuilt).not.toBe(entry);
    expect(entryValid(state, rebuilt!)).toBe(true);
  });

  it('新文件补上此前缺失的 base 后,不完整 MRO 经名字版本戳过期', async () => {
    const { files, index, state } = fixture({
      'avatar.py': 'class Avatar(RunMixin):\n    def run(self):\n        self.tick()\n'
    });
    const { key, entry } = await warm(index, state, 'Avatar');
    expect(entry.critNames.has('RunMixin'), 'base 未解析:名字进判据(等价旧 incomplete 语义)').toBe(true);
    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick')).toBeNull();

    const mix = path.join(path.dirname(files['avatar.py']), 'mix.py');
    commit(index, mix, 'class RunMixin:\n    def tick(self):\n        pass\n', 1);

    expect(entryValid(state, entry), '新类出现 bump RunMixin 名字版本戳,判据失配').toBe(false);
    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick'))
      .toMatchObject({ filePath: mix, line: 1 });
    expect(state.mroCache.get(key)).not.toBe(entry);
  });

  it('re-export 中间文件进判据(途经候选),改动后判据失配', async () => {
    const { files, index, state } = fixture({
      'pkg/mix.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'pkg/alternate.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'pkg/__init__.py': 'from .mix import RunMixin\n',
      'pkg/avatar.py': 'from pkg import RunMixin\nclass Avatar(RunMixin):\n    def run(self):\n        self.tick()\n'
    });
    const { entry } = await warm(index, state, 'Avatar');
    expect(await index.resolveSelfMethod(files['pkg/avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['pkg/mix.py'] });
    expect(entry.critFiles.has(files['pkg/__init__.py']),
      '__init__.py 是解析途经文件,应进判据').toBe(true);

    commit(index, files['pkg/__init__.py'], 'from .alternate import RunMixin\n', 2);

    expect(entryValid(state, entry), 're-export 改动 bump 途经文件版本戳,判据失配').toBe(false);
    expect(await index.resolveSelfMethod(files['pkg/avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['pkg/alternate.py'], line: 1 });
  });

  it('byName 唯一候选被增加/删除时,名字判据失配并重新判定', async () => {
    const { files, index, state } = fixture({
      'mix.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'avatar.py': 'class Avatar(RunMixin):\n    def run(self):\n        self.tick()\n'
    });
    const { key, entry } = await warm(index, state, 'Avatar');
    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick'))
      .toMatchObject({ filePath: files['mix.py'] });
    expect(entry.critNames.has('RunMixin'), '按名回退解析:名字进判据').toBe(true);
    expect(entry.critNames.get('RunMixin'), '判据值 = 计算时的名字版本戳')
      .toBe(state.mroNameVersions.get('RunMixin'));

    const other = path.join(path.dirname(files['avatar.py']), 'other.py');
    commit(index, other, 'class RunMixin:\n    def tick(self):\n        pass\n', 1);

    expect(entryValid(state, entry), '新增同名类 bump 名字版本戳,判据失配').toBe(false);
    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick')).toBeNull();

    commit(index, other, 'class Other:\n    pass\n', 2);

    expect(await index.resolveSelfMethod(files['avatar.py'], 2, 'tick'))
      .toMatchObject({ filePath: files['mix.py'], line: 1 });
    expect(state.mroCache.get(key), '再次判定后重建条目').toBeTruthy();
  });

  it('只改方法体且结构签名不变时条目存活且判据有效', async () => {
    const { files, index, state } = fixture({
      'base.py': 'class Base:\n    def tick(self):\n        pass\n',
      'avatar.py': 'from base import Base\nclass Avatar(Base):\n    def run(self):\n        self.tick()\n'
    });
    const { key, entry } = await warm(index, state, 'Avatar');

    commit(index, files['base.py'],
      'class Base:\n    def tick(self):\n        x = 1\n', 2);

    expect(state.mroCache.get(key), '方法体变化不得使 MRO 条目过期').toBe(entry);
    expect(entryValid(state, entry), '签名门未内提交不 bump 文件版本戳').toBe(true);
  });

  it('imports 变化但 base 文本不变:bump 文件版本戳,判据失配', async () => {
    const { files, index, state } = fixture({
      'a/mix.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'b/mix.py': 'class RunMixin:\n    def tick(self):\n        pass\n',
      'avatar.py': 'from a.mix import RunMixin\nclass Avatar(RunMixin):\n    def run(self):\n        self.tick()\n'
    });
    const { entry } = await warm(index, state, 'Avatar');
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['a/mix.py'] });

    commit(index, files['avatar.py'],
      'from b.mix import RunMixin\nclass Avatar(RunMixin):\n    def run(self):\n        self.tick()\n', 2);

    expect(entryValid(state, entry), 'imports 变化在签名门内,bump 文件版本戳').toBe(false);
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick'))
      .toMatchObject({ filePath: files['b/mix.py'], line: 1 });
  });

  it('跨两层继承的传递依赖:改祖先基类同时使子类和父类 MRO 判据失配', async () => {
    const { files, index, state } = fixture({
      'grand.py': 'class Grand:\n    def tick(self):\n        pass\n',
      'base.py': 'from grand import Grand\nclass Base(Grand):\n    def run(self):\n        self.tick()\n',
      'avatar.py': 'from base import Base\nclass Avatar(Base):\n    def run(self):\n        self.tick()\n'
    });
    const avatar = await warm(index, state, 'Avatar');
    const base = await warm(index, state, 'Base');
    expect(avatar.entry.critFiles.has(files['grand.py'])).toBe(true);
    expect(base.entry.critFiles.has(files['grand.py'])).toBe(true);

    commit(index, files['grand.py'],
      'class Grand:\n    def fresh(self):\n        pass\n', 2);

    expect(entryValid(state, avatar.entry), '祖先变化:子类判据失配').toBe(false);
    expect(entryValid(state, base.entry), '祖先变化:父类判据失配').toBe(false);
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'tick')).toBeNull();
    expect(await index.resolveSelfMethod(files['base.py'], 3, 'tick')).toBeNull();
    expect(await index.resolveSelfMethod(files['avatar.py'], 3, 'fresh'))
      .toMatchObject({ filePath: files['grand.py'], line: 1 });
    expect(await index.resolveSelfMethod(files['base.py'], 3, 'fresh'))
      .toMatchObject({ filePath: files['grand.py'], line: 1 });
  });
});
