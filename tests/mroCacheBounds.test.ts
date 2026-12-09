import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { PythonClassIndex, type PythonClassDef } from '../src/backend/pythonClassIndex';
import { Uri } from './fake-vscode/core';
import { workspace } from './fake-vscode/workspaceState';
import { makeTextDocument } from './helpers/vscodeStub';

// IDXRECON-06: mroCache 惰性失效滞留条目的有界回收。
// 判据:容量上限 + LRU 溢出淘汰(写路径)+ 摊还有界压缩清扫(删判据失配的冷条目);
// 风暴期(编辑中连续写入)绝不触发全量清。对齐 defParser IDE-REV-031 量规口径。

type MroEntry = { mro: PythonClassDef[]; usedAtMs: number };
type MroInternals = {
  mroCache: Map<string, MroEntry>;
  classKey: (cls: PythonClassDef) => string;
  mroClasses: (cls: PythonClassDef) => PythonClassDef[];
  compactMroCache: () => void;
  evictMroOverflow: () => void;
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

function fixture(classCount: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-mro-lru-'));
  temporaryDirectories.push(root);
  const lines: string[] = [];
  for (let i = 0; i < classCount; i++) {
    lines.push(`class C${i}:`, `    def m${i}(self):`, '        pass', '');
  }
  const file = path.join(root, 'many.py');
  fs.writeFileSync(file, lines.join('\n'), 'utf8');
  workspace.findFiles = (async () => [Uri.file(file)]) as typeof workspace.findFiles;
  const index = new PythonClassIndex();
  return { file, index, state: internals(index) };
}

function setMaxForTest(index: PythonClassIndex, max: number): void {
  (index as unknown as { constructor: { MRO_CACHE_MAX_ENTRIES: number } }).constructor.MRO_CACHE_MAX_ENTRIES = max;
}

describe('mroCache 有界回收(IDXRECON-06)', () => {
  it('容量超限时 LRU 淘汰最旧,命中条目存活', async () => {
    const { index, state } = fixture(30);
    setMaxForTest(index, 10);
    const classes: PythonClassDef[] = [];
    for (let i = 0; i < 30; i++) {
      const [cls] = await index.findClassesByName(`C${i}`);
      classes.push(cls!);
    }
    // 逐个解析缓存,只碰前 3 条(模拟 LRU 热集)
    for (const cls of classes.slice(0, 3)) { state.mroClasses(cls); }
    for (const cls of classes.slice(3)) { state.mroClasses(cls); }
    // 再碰一次前 3 条(把它们推到 MRU)
    for (const cls of classes.slice(0, 3)) { state.mroClasses(cls); }
    // 新条目写入触发淘汰
    for (const cls of classes.slice(27)) { state.mroClasses(cls); }

    const gauge = (index as unknown as { getMroCacheGauge: () => { entries: number } }).getMroCacheGauge();
    expect(gauge.entries).toBeLessThanOrEqual(10);
    // MRU 三条必须存活
    for (const cls of classes.slice(0, 3)) {
      expect(state.mroCache.has(state.classKey(cls)), `热条目 ${cls.name} 不应被淘汰`).toBe(true);
    }
  });

  it('压缩清扫回收过期冷条目、保留有效条目', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-mro-compact-'));
    temporaryDirectories.push(root);
    const files: Record<string, string> = {
      'base.py': 'class Base:\n    def tick(self):\n        pass\n',
      'a.py': 'from base import Base\nclass A(Base):\n    def run(self):\n        pass\n',
      'b.py': 'from base import Base\nclass B(Base):\n    def run(self):\n        pass\n'
    };
    for (const [name, source] of Object.entries(files)) {
      fs.writeFileSync(path.join(root, name), source, 'utf8');
      files[name] = path.join(root, name);
    }
    workspace.findFiles = (async () => Object.values(files).map(f => Uri.file(f))) as typeof workspace.findFiles;
    const index = new PythonClassIndex();
    const state = internals(index);

    const [a] = await index.findClassesByName('A');
    const [b] = await index.findClassesByName('B');
    state.mroClasses(a!);
    state.mroClasses(b!);
    expect(state.mroCache.size).toBe(2);

    // base.py 结构变化 → 两条都过期;再把 B 读一次(重建有效),A 留作冷过期条目
    fs.writeFileSync(files['base.py'], 'class Base:\n    def fresh(self):\n        pass\n', 'utf8');
    index.syncDocumentParse(makeTextDocument('class Base:\n    def fresh(self):\n        pass\n', {
      fileName: files['base.py'], languageId: 'python', version: 2
    }));
    state.mroClasses(b!);
    expect(state.mroCache.size).toBe(2);

    state.compactMroCache();
    expect(state.mroCache.has(state.classKey(a!)), '冷过期条目应被清扫').toBe(false);
    expect(state.mroCache.has(state.classKey(b!)), '热有效条目应保留').toBe(true);

    const gauge = (index as unknown as { getMroCacheGauge: () => { sweptTotal: number } }).getMroCacheGauge();
    expect(gauge.sweptTotal).toBeGreaterThan(0);
  });

  it('风暴期连续写入只淘汰最旧,绝不全量清空(条目下限 1)', async () => {
    const { index, state } = fixture(50);
    setMaxForTest(index, 5);
    for (let i = 0; i < 50; i++) {
      const [cls] = await index.findClassesByName(`C${i}`);
      state.mroClasses(cls!);
      expect(state.mroCache.size).toBeLessThanOrEqual(5);
      expect(state.mroCache.size, '风暴期绝不清零').toBeGreaterThan(0);
    }
  });
});
