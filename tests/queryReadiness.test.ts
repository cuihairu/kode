// IDXRECON-12(P3 查询收编 ①)ready/partial 两态接口等价断言:
//  - R4:查询 needs(composition-roots / python-index) → 索引回 ready | partial(缺哪层
//    显式声明);查询不再自证就绪。
//  - raceWithBudget 的 composition-roots/python-index 串联双等待退役:②③的等待共享
//    同一预算窗口(墙钟 = max 不是 sum,预算堆叠消除);等待是「就绪态探询」,不登记
//    hover-budget 超时记录(就绪态回答 ≠ 预算失败)。
//  - partial 语义等价(IDE-IDX-018):partial 不得当权威否定;既有短语口径
//    (「组合根等待超时…先返回已命中 / 无静态目标」)不变;SWR stale 快照仍算就绪
//    (stale 供答是 P2 既定语义,就绪 ≠ 新鲜)。
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { Uri } from './fake-vscode/core';
import { workspace as stubWorkspace } from './fake-vscode/workspaceState';
import { patternGlob } from './helpers/findPattern';
import { PythonClassIndex, type IndexLayerReadiness } from '../src/backend/pythonClassIndex';
import { clearRecentHoverTimeouts, getRecentHoverTimeouts } from '../src/hoverBudget';

type ReadinessProbe = {
  readinessFor: (needs?: { compositionRoots?: boolean; pythonIndex?: boolean }) => IndexLayerReadiness;
  resetRoots: (reason?: string, mode?: string) => void;
  rootsMap: unknown;
};

const asProbe = (index: PythonClassIndex): ReadinessProbe => index as unknown as ReadinessProbe;

const waitFor = async (probe: () => boolean, timeoutMs = 3000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (probe()) { return true; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return probe();
};

const makeRoot = (files: Record<string, string>): { dir: string; paths: Record<string, string>; cleanup: () => void } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-ready-'));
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

const resetStub = (): void => {
  stubWorkspace.findFiles = undefined as unknown as typeof stubWorkspace.findFiles;
  stubWorkspace.workspaceFolders = [];
};

const FIXTURE: Record<string, string> = {
  'entities.xml': '<?xml version="1.0"?><entities><Avatar/></entities>',
  'Avatar.def': '<root></root>',
  'Avatar.py': 'class Avatar:\n\tdef meth(self):\n\t\tpass\n',
  'bridge.py': 'instance = Avatar()\n'
};

/** 双臂门闩路由:元数据 glob 与 .py 发现可各自卡门(never = 永不返回)。 */
const routedFindFiles = (options: { metadata: 'instant' | 'never' | 'delayed'; py: 'instant' | 'never'; delayMs?: number; paths: Record<string, string> }): void => {
  stubWorkspace.findFiles = (async (raw?: unknown) => {
    const glob = patternGlob(raw).replace(/\*\*\//, '');
    const isMeta = glob === 'entities.xml' || glob === 'types.xml' || glob.endsWith('.def');
    if (isMeta) {
      if (options.metadata === 'never') { return new Promise<never>(() => undefined); }
      if (options.metadata === 'delayed') {
        await new Promise(resolve => setTimeout(resolve, options.delayMs ?? 250));
      }
      return Object.keys(options.paths)
        .filter(name => name === 'entities.xml' || name === 'types.xml' || name.endsWith('.def'))
        .map(name => Uri.file(options.paths[name]));
    }
    if (options.py === 'never') { return new Promise<never>(() => undefined); }
    return Object.keys(options.paths)
      .filter(name => name.endsWith('.py'))
      .map(name => Uri.file(options.paths[name]));
  }) as typeof stubWorkspace.findFiles;
};

describe('IDXRECON-12 readinessFor:needs → ready|partial(缺哪层显式)', () => {
  it('冷启动元数据层缺 → partial 缺 composition-roots;收敛后 ready + 变更通知', async () => {
    const { dir, paths, cleanup } = makeRoot(FIXTURE);
    pointWorkspaceAt(dir);
    clearRecentHoverTimeouts();
    let release: (() => void) | null = null;
    const gate = new Promise<void>(resolve => { release = resolve; });
    stubWorkspace.findFiles = (async (raw?: unknown) => {
      const glob = patternGlob(raw).replace(/\*\*\//, '');
      const isMeta = glob === 'entities.xml' || glob === 'types.xml' || glob.endsWith('.def');
      if (isMeta) {
        await gate;
        return Object.keys(paths)
          .filter(name => name === 'entities.xml' || name.endsWith('.def'))
          .map(name => Uri.file(paths[name]));
      }
      return Object.keys(paths).filter(name => name.endsWith('.py')).map(name => Uri.file(paths[name]));
    }) as typeof stubWorkspace.findFiles;
    try {
      const index = new PythonClassIndex();
      const probe = asProbe(index);
      const events: number[] = [];
      const subscription = index.onReadinessChanged(() => { events.push(1); });
      // .py 层即时收敛、元数据门未开:缺哪层显式=composition-roots(python-index 不缺)
      await index.findClassesByName('Avatar'); // 驱动 .py 扫描收敛
      const cold = probe.readinessFor();
      expect(cold.state, '元数据未收敛 = partial').toBe('partial');
      expect(cold.missing, '缺哪层显式声明').toEqual(['composition-roots']);
      // 开门 → 起推落地 → 就绪态翻转通知 + ready
      release?.();
      await index.rootsContaining('Avatar');
      expect(await waitFor(() => probe.readinessFor().state === 'ready', 5000)).toBe(true);
      expect(probe.readinessFor().missing).toEqual([]);
      expect(events.length, '就绪态翻转应发变更通知(partial→ready)').toBeGreaterThan(0);
      subscription.dispose();
    } finally {
      release?.();
      resetStub();
      cleanup();
    }
  });

  it('SWR:stale 快照仍算就绪(stale 供答,就绪 ≠ 新鲜)', async () => {
    const { dir, paths, cleanup } = makeRoot(FIXTURE);
    pointWorkspaceAt(dir);
    routedFindFiles({ metadata: 'instant', py: 'instant', paths });
    try {
      const index = new PythonClassIndex();
      const probe = asProbe(index);
      await index.rootsContaining('Avatar');
      expect(probe.readinessFor()).toEqual({ state: 'ready', missing: [], reason: null, authoritative: true, budget: null });
      // 软失效(P2 SWR):旧快照保留供答 → 就绪态仍 ready(stale 不等于缺层)
      index.invalidate(paths['Avatar.def'], 'change');
      expect(probe.rootsMap, 'SWR:旧值保留').not.toBeNull();
      expect(probe.readinessFor(), 'stale 供答 = 就绪').toEqual({ state: 'ready', missing: [], reason: null, authoritative: true, budget: null });
    } finally {
      resetStub();
      cleanup();
    }
  });
});

describe('IDXRECON-12 预算堆叠消除:②③等待共享单预算窗口', () => {
  it('resolveMroMethodChains 双层挂起:总等待 ≈ 单预算(旧模型串行 2×)', async () => {
    const { dir, paths, cleanup } = makeRoot(FIXTURE);
    pointWorkspaceAt(dir);
    routedFindFiles({ metadata: 'never', py: 'never', paths });
    clearRecentHoverTimeouts();
    try {
      const index = new PythonClassIndex();
      const startedAt = Date.now();
      const chains = await index.resolveMroMethodChains(paths['Avatar.py'], 1, 'meth', undefined, undefined, 300);
      const elapsed = Date.now() - startedAt;
      // 旧模型:roots 300ms 串行 + scan 300ms = ≥600ms;新模型并联同窗 ≈300ms
      expect(elapsed, `双层挂起总等待应≈单预算(实测 ${elapsed}ms),不再 2× 叠加`).toBeLessThan(520);
      expect(elapsed, '等待确已发生(不是零等待早退)').toBeGreaterThanOrEqual(250);
      // 提示面口径:就绪层先用——①静态链照常给出,缺层只少链(不落空不冒充全量)
      expect(Array.isArray(chains)).toBe(true);
      // IDXRECON-17: the budget-waiting arm (two hung layers) records no hover-budget timeout either.
      expect(getRecentHoverTimeouts(), '双臂等待不入 hover-budget 超时记录').toEqual([]);
    } finally {
      resetStub();
      cleanup();
    }
  });

  it('resolveSelfMethodResolution 共享截止期:组合根慢落地 + 扫描挂起时总等待 ≈ 单预算', async () => {
    // 元数据 250ms 慢落地(组合根吃掉部分预算),.py 发现永不返回(扫描层挂起):
    // 旧模型 = roots 等待 + scan 各开全窗(250+400=650ms 量级);新模型共享截止期 ≈400ms
    const { dir, paths, cleanup } = makeRoot({
      'a.py': 'class Alpha:\n\tdef meth(self):\n\t\tpass\n',
      'b.py': 'class Beta(Alpha):\n\tdef run(self):\n\t\tself.meth()\n',
      'entities.xml': '<?xml version="1.0"?><entities></entities>'
    });
    pointWorkspaceAt(dir);
    routedFindFiles({ metadata: 'delayed', py: 'never', delayMs: 250, paths });
    clearRecentHoverTimeouts();
    try {
      const index = new PythonClassIndex();
      const startedAt = Date.now();
      const resolution = await index.resolveSelfMethodResolution(
        paths['b.py'], 2, 'meth', undefined, undefined, 400);
      const elapsed = Date.now() - startedAt;
      expect(elapsed, `共享截止期(实测 ${elapsed}ms),预算不叠加`).toBeLessThan(540);
      expect(elapsed, '等待确已发生').toBeGreaterThanOrEqual(350);
      // partial 语义等价:已命中的 ① 静态目标照常返回并标 partial(IDE-IDX-018)
      expect(resolution.partial).toBe(true);
      expect(resolution.candidates).toHaveLength(1);
      expect(resolution.candidates[0].className).toBe('Alpha');
    } finally {
      resetStub();
      cleanup();
    }
  });

  it('查询等待不入 hover-budget 超时记录(就绪态回答 ≠ 预算失败)', async () => {
    const { dir, paths, cleanup } = makeRoot(FIXTURE);
    pointWorkspaceAt(dir);
    routedFindFiles({ metadata: 'never', py: 'never', paths });
    clearRecentHoverTimeouts();
    try {
      const index = new PythonClassIndex();
      const resolution = await index.resolveSelfMethodResolution(
        paths['Avatar.py'], 1, 'meth', undefined, undefined, 120);
      expect(resolution.partial).toBe(true);
      const layers = getRecentHoverTimeouts().map(record => record.layer);
      expect(layers, 'definition/composition 等待是就绪态探询,不得登记预算超时')
        .not.toContain('definition:composition-roots');
      expect(layers).not.toContain('definition:python-index');
      expect(layers.filter(layer => layer.endsWith(':query-ready'))).toEqual([]);
      expect(getRecentHoverTimeouts(), '查询路径 hover-budget 记录整体归零').toEqual([]);
    } finally {
      resetStub();
      cleanup();
    }
  });
});
