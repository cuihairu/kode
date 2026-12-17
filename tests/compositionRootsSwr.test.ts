// IDXRECON-08/09/10（P2 组合根指纹复用 + stale-while-revalidate）等价断言:
//  08 指纹判定:赋值桥/元数据指纹未变 = 零重算直接复用 rootsMap(重推计数不动);
//              指纹变了 = 重推一次,结果真实更新。
//  09 stale-while-revalidate:输入变更(resetRoots)不再清空旧值——查询立刻由
//              上一代快照作答(stale 答,索引不停摆),后台重推完成后自动见新值;
//              真删除场景(全量 invalidate / removeRoot)仍硬清。
//  10 收敛:让位风暴下至多 2 次落地,末次快照落地 + rootsPromise 清理 + metrics
//      end 的 KR-AUD-26 语义保留;后续真实输入变更仍能纠正结果(SWR 的 stale
//      不得泄漏到真实失效之后)。
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { Uri } from './fake-vscode/core';
import { workspace as stubWorkspace } from './fake-vscode/workspaceState';
import { patternGlob } from './helpers/findPattern';
import { makeTextDocument } from './helpers/vscodeStub';
import { PythonClassIndex } from '../src/backend/pythonClassIndex';
import { rootsInputFingerprint } from '../src/backend/rootsFingerprint';
import { getActiveOperationCounts } from '../src/languageServiceMetrics';

type SwrInternals = {
  assignmentsToken: () => string;
  rootsMap: { roots: string[]; defMixins: Map<string, string[]> } | null;
  rootsByScope: Map<string, { roots: string[]; defMixins: Map<string, string[]> }>;
  rootsPromise: Promise<void> | null;
  rootsStale: boolean;
  rootsLandedFingerprint: string | null;
  rootsLandedMetaHashes: Map<string, string>;
  rootsLandedAssignments: string | null;
  compositionRootsLanded: number;
  compositionRootReuses: number;
  compositionRootFingerprintReuses: number;
  compositionRootLands: Array<{ landing: number; attempts: number }>;
  documents: Map<string, { getText(): string }>;
  rootsContentCache: Map<string, { mtimeMs: number; size: number; content: string }>;
  ensureCompositionRoots: () => Promise<void>;
  resetRoots: (reason?: 'assignments' | 'metadata' | 'other') => void;
  updateFile: (filePath: string, content: string, version: number) => void;
};

const asInternals = (index: PythonClassIndex): SwrInternals => index as unknown as SwrInternals;

const waitFor = async (probe: () => boolean, timeoutMs = 3000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (probe()) { return true; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return probe();
};

const makeRoot = (files: Record<string, string>): { dir: string; paths: Record<string, string>; cleanup: () => void } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-swr-'));
  const paths: Record<string, string> = {};
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    paths[name] = full;
  }
  return { dir, paths, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
};

const pointWorkspaceAt = (dir: string): void => {
  stubWorkspace.workspaceFolders = [{ uri: Uri.file(dir), name: 'ws', index: 0 }];
};

/** 一层实体:def 明 ROLE 接口;types.xml 提供一枚字段对象类。 */
const ENTITY_FILES: Record<string, string> = {
  'entities.xml': '<?xml version="1.0"?><entities><Avatar/></entities>',
  'types.xml': '<root><VECTOR3>FIXED_DICT<implementedBy>vector_impl</implementedBy><Properties><x>INT8</x></Properties></VECTOR3></root>',
  'Avatar.def': '<root><Interfaces><interface>ROLE</interface></Interfaces><Properties><vec><Type>VECTOR3</Type></vec></Properties></root>',
  'ROLE.def': '<root></root>',
  'Avatar.py': 'class Avatar:\n\tdef meth(self):\n\t\tpass\n',
  'ROLE.py': 'class ROLE:\n\tdef role_hook(self):\n\t\tpass\n',
  'bridge.py': 'instance = Avatar()\n'
};

const stubFindFiles = (routing: (pattern: string) => string[]): void => {
  stubWorkspace.findFiles = (async (raw?: unknown) =>
    routing(patternGlob(raw)).map(file => Uri.file(file))) as typeof stubWorkspace.findFiles;
};

const assetRouting = (paths: Record<string, string>) => (pattern: string): string[] => {
  const glob = pattern.replace(/\*\*\//, '');
  if (glob === 'entities.xml') { return paths['entities.xml'] ? [paths['entities.xml']] : []; }
  if (glob === 'types.xml') { return paths['types.xml'] ? [paths['types.xml']] : []; }
  if (glob.endsWith('.def')) {
    return Object.keys(paths).filter(name => name.endsWith('.def')).map(name => paths[name]);
  }
  if (glob.includes('*.py')) {
    return Object.keys(paths).filter(name => name.endsWith('.py')).map(name => paths[name]);
  }
  return [];
};

describe('IDXRECON-08 合根输入指纹:未变零重算,变了才重推', () => {
  it('元数据失效但内容未变 → 指纹复用(零重算);内容真变 → 重推一次', async () => {
    const { dir, paths, cleanup } = makeRoot(ENTITY_FILES);
    pointWorkspaceAt(dir);
    stubFindFiles(assetRouting(paths));
    try {
      const index = new PythonClassIndex();
      await index.findClassesByName('Avatar'); // 预热全量扫描
      expect(await index.rootsContaining('Avatar')).toContain('Avatar');
      expect(await index.rootsContaining('ROLE')).toContain('Avatar');
      const internals = asInternals(index);
      expect(internals.compositionRootsLanded).toBe(1);
      expect(internals.rootsLandedFingerprint, '落地即记录输入指纹').not.toBeNull();
      expect(internals.rootsLandedAssignments).not.toBeNull();

      //  源文件被通知失效,但磁盘内容纹丝不动 → 指纹未变,零重算直接复用
      index.invalidate(paths['Avatar.def'], 'change');
      expect(await index.rootsContaining('Avatar')).toContain('Avatar');
      expect(internals.compositionRootsLanded, '指纹未变不得重推').toBe(1);
      expect(internals.compositionRootFingerprintReuses).toBeGreaterThan(0);

      // ② 数据内容真实变化 → 重推一次,新值生效
      fs.writeFileSync(paths['entities.xml'],
        '<?xml version="1.0"?><entities><Avatar/><Avatar2/></entities>', 'utf8');
      paths['Avatar2.def'] = path.join(dir, 'Avatar2.def');
      fs.writeFileSync(paths['Avatar2.def'], '<root></root>', 'utf8');
      index.invalidate(paths['entities.xml'], 'change');
      await vi.waitFor(async () => {
        expect(await index.rootsContaining('Avatar2')).toContain('Avatar2');
      }, { timeout: 5000, interval: 20 });
      expect(internals.compositionRootsLanded).toBe(2);
    } finally {
      stubWorkspace.findFiles = undefined as unknown as typeof stubWorkspace.findFiles;
      stubWorkspace.workspaceFolders = [];
      cleanup();
    }
  });

  it('纯 py 编辑风暴(赋值桥未变)→ 合根 0 次重推', async () => {
    const { dir, paths, cleanup } = makeRoot(ENTITY_FILES);
    pointWorkspaceAt(dir);
    stubFindFiles(assetRouting(paths));
    try {
      const index = new PythonClassIndex();
      await index.findClassesByName('Avatar');
      expect(await index.rootsContaining('Avatar')).toContain('Avatar');
      const internals = asInternals(index);
      const landedBefore = internals.compositionRootsLanded;
      const version = index.getIndexVersion('compositionRoots');

      // 方法体/方法集编辑风暴:类结构动、赋值桥纹丝不动 → 赋值桥快速通道零重算
      for (let i = 1; i <= 5; i += 1) {
        index.syncDocumentParse(makeTextDocument(
          `class Avatar:\n\tdef meth(self):\n\t\tpass\n\tdef extra${i}(self):\n\t\treturn ${i}\n`,
          { fileName: paths['Avatar.py'], languageId: 'python', version: i }
        ) as never);
        expect(await index.rootsContaining('Avatar')).toContain('Avatar');
      }
      expect(internals.compositionRootsLanded, '纯 py 暴 0 次重推').toBe(landedBefore);
      expect(internals.compositionRootReuses, '风暴期查询全部走复用').toBeGreaterThanOrEqual(5);
      // IDXRECON-18 honest boundary: a non-assignment .py edit soft-resets the
      // bridge, and these queries are answered by the fresh-snapshot path
      // without becoming stale; the fingerprint (landed token + landed
      // metadata hashes) is unchanged, so they are the same "no input moved"
      // outcome the Rust ParseCache gives (unchanged key -> no re-parse).
      expect(internals.compositionRootFingerprintReuses, '无 stale 可判,指纹复用只在 stale 路径计数').toBe(0);
      expect(internals.rootsLandedFingerprint).toBe(
        rootsInputFingerprint(internals.rootsLandedAssignments ?? '', [...internals.rootsLandedMetaHashes]));
      expect(index.getIndexVersion('compositionRoots'), '版本轴不动(未失效)').toBe(version);
    } finally {
      stubWorkspace.findFiles = undefined as unknown as typeof stubWorkspace.findFiles;
      stubWorkspace.workspaceFolders = [];
      cleanup();
    }
  });
});

describe('IDXRECON-09 stale-while-revalidate:输入变更旧值先供,重推后原子换新', () => {
  it('编辑 .def 期间查询不停摆(stale 可答),重推落地后自动见新值', async () => {
    const { dir, paths, cleanup } = makeRoot(ENTITY_FILES);
    pointWorkspaceAt(dir);
    // 元数据 glob 可阻塞:用门闩控制重推进度,断言 stale 口
    let gate: Promise<void> | null = null;
    let release: (() => void) | null = null;
    let blockDiscovery = false;
    stubWorkspace.findFiles = (async (raw?: unknown) => {
      const glob = patternGlob(raw);
      if (blockDiscovery && glob.replace(/\*\*\//, '') === 'entities.xml') {
        gate ??= new Promise<void>(resolve => { release = resolve; });
        await gate;
      }
      return assetRouting(paths)(glob).map(file => Uri.file(file));
    }) as typeof stubWorkspace.findFiles;
    try {
      const index = new PythonClassIndex();
      await index.findClassesByName('Avatar');
      expect(await index.rootsContaining('Avatar')).toContain('Avatar');
      const internals = asInternals(index);

      // ① 实元数据失效 + 重推被卡住:查询立刻由上一代快照作答,不停摆
      blockDiscovery = true;
      fs.writeFileSync(paths['entities.xml'],
        '<?xml version="1.0"?><entities><Avatar/><Avatar2/></entities>', 'utf8');
      paths['Avatar2.def'] = path.join(dir, 'Avatar2.def');
      fs.writeFileSync(paths['Avatar2.def'], '<root></root>', 'utf8');
      index.invalidate(paths['entities.xml'], 'change');
      expect(internals.rootsStale, '失效即标记过期待重推').toBe(true);
      expect(internals.rootsMap, '旧值保留供答').not.toBeNull();
      const staleHits = await index.rootsContaining('Avatar');
      expect(staleHits, 'stale 窗口内旧值可答(查询不停摆)').toContain('Avatar');
      expect(staleHits, 'stale 值尚未见新根').not.toContain('Avatar2');

      // ② 重推完成后原子切换:查询自动见新值,stale 标记清零
      release?.();
      expect(await waitFor(() => !internals.rootsStale, 5000)).toBe(true);
      expect(await index.rootsContaining('Avatar2')).toContain('Avatar2');
    } finally {
      release?.();
      stubWorkspace.findFiles = undefined as unknown as typeof stubWorkspace.findFiles;
      stubWorkspace.workspaceFolders = [];
      cleanup();
    }
  });

  it('真删除场景(全量失效 / removeRoot)仍硬清,不留 stale 旧值', async () => {
    const { dir, paths, cleanup } = makeRoot(ENTITY_FILES);
    pointWorkspaceAt(dir);
    stubFindFiles(assetRouting(paths));
    try {
      const index = new PythonClassIndex();
      const internals = asInternals(index);
      await index.findClassesByName('Avatar');
      expect(await index.rootsContaining('Avatar')).toContain('Avatar');

      // 全量失效:硬清 + 无 stale 快照
      index.invalidate();
      expect(internals.rootsMap, '全量失效硬清').toBeNull();
      expect(internals.rootsStale).toBe(false);

      // removeRoot:重建后再摘除该根 → 仍硬清
      expect(await index.rootsContaining('Avatar')).toContain('Avatar');
      expect(index.removeRoot(dir)).toBeGreaterThan(0);
      expect(internals.rootsMap, 'removeRoot 硬清').toBeNull();
      expect(internals.rootsStale).toBe(false);
    } finally {
      stubWorkspace.findFiles = undefined as unknown as typeof stubWorkspace.findFiles;
      stubWorkspace.workspaceFolders = [];
      cleanup();
    }
  });
});

describe('IDXRECON-10 让位风暴收敛 ≤2 次落地 + KR-AUD-26 收尾语义保留', () => {
  it('赋值桥逐次注入仍至多 2 次落地,末次快照落地 + rootsPromise 清理 + metrics end', async () => {
    const { dir, paths, cleanup } = makeRoot(ENTITY_FILES);
    pointWorkspaceAt(dir);
    stubFindFiles(assetRouting(paths));
    try {
    const index = new PythonClassIndex();
    const internals = asInternals(index);
    // 注入:每次读取赋值桥都变 → 每次尝试的起手快照与落地复核必不同(让位)
    const originalToken = internals.assignmentsToken.bind(index);
    let calls = 0;
    internals.assignmentsToken = (): string => `storm-${calls++}`;
    try {
      const roleRoots = await index.rootsContaining('ROLE');
      expect(roleRoots, '让位风暴结束后按最后快照落地').toContain('Avatar');
      expect(internals.rootsMap, 'rootsMap 落地').toBeTruthy();
      expect(internals.rootsMap?.roots.length ?? 0).toBeGreaterThan(0);
      expect(internals.rootsPromise, 'rootsPromise 清理').toBeNull();
      expect(getActiveOperationCounts()['python-composition-roots'] ?? 0,
        'metrics end(不留活动任务)').toBe(0);
      expect(internals.compositionRootsLanded, '至多 2 次落地(IDXRECON-10)')
        .toBeLessThanOrEqual(2);
      expect(internals.compositionRootsLanded).toBeGreaterThan(0);
    } finally {
      internals.assignmentsToken = originalToken;
    }
    // KR-AUD-26 末段:输入稳定后查询正常;真实赋值变更仍能纠正结果
    // (SWR 的 stale 不得泄漏到真实失效之后)。构造:types.xml 的
    // implementedBy 号 vector_impl 是实现对象名——模块级
    // `vector_impl = VectorImpl()` 值桥把它重命名到真实类,重推后
    // roots 含 VectorImpl(首推时桥未建,只有裸符号名 vector_impl)。
    expect(await index.rootsContaining('VectorImpl')).toEqual([]);
    index.syncDocumentParse(makeTextDocument(
      'instance = Avatar()\nvector_impl = VectorImpl()\n',
      { fileName: paths['bridge.py'], languageId: 'python', version: 2 }) as never);
    expect(await index.rootsContaining('VectorImpl'),
      '真实失效后 SWR 的 stale 不得泄漏(重推纠正)').toContain('VectorImpl');
    } finally {
      stubWorkspace.findFiles = undefined as unknown as typeof stubWorkspace.findFiles;
      stubWorkspace.workspaceFolders = [];
      cleanup();
    }
  });

  it('让位后按最后一次输入落地:第 N 次尝试落地 N≤2(缺口臂 807 口径)', async () => {
    const { dir, paths, cleanup } = makeRoot(ENTITY_FILES);
    pointWorkspaceAt(dir);
    stubFindFiles(assetRouting(paths));
    try {
    const index = new PythonClassIndex();
    const internals = asInternals(index);
    let mutation = 0;
    stubWorkspace.findFiles = (async (raw?: unknown) => {
      const glob = patternGlob(raw);
      if (glob.includes('entities.xml')) {
        // 每次派生尝试的发现阶段都改变赋值桥输入 → 输入指纹变化 → 让位
        mutation += 1;
        internals.documents.set(paths['bridge.py'], {
          getText: () => `instance = Cls${mutation}()\n`
        });
        return [Uri.file(paths['entities.xml'])];
      }
      return assetRouting(paths)(glob).map(file => Uri.file(file));
    }) as typeof stubWorkspace.findFiles;
    await index.rootsContaining('Avatar');
    expect(internals.rootsMap?.roots).toContain('Avatar');
    expect(mutation).toBeGreaterThanOrEqual(1);
    const lands = internals.compositionRootLands;
    expect(lands.length, '至少一次落地').toBeGreaterThan(0);
    for (const land of lands) {
      expect(land.attempts, '每次落地的尝试轮数 ≤2(IDXRECON-10)').toBeLessThanOrEqual(2);
    }
    expect(internals.compositionRootsLanded).toBeLessThanOrEqual(2);
    } finally {
      stubWorkspace.findFiles = undefined as unknown as typeof stubWorkspace.findFiles;
      stubWorkspace.workspaceFolders = [];
      cleanup();
    }
  });
});
