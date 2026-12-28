// SCAN-RESUME-001 扫描断点续扫(2026-11-18 用户令「扫描一半可以关闭
// 重新打开可以继续扫描」):
// 纯核面:序列化投影往返(Map 重建)/版本门/损坏弃用/恢复计划指纹匹配/
// 清场/写失败静默。
// 索引面七钉子:①中途断(第二块失败)重开→第一块 16 文件直取采纳(计数断言)
// ②漂移文件不采纳照扫 ③全量零失败→断点清场 ④kode 版本门作废
// ⑤采纳只发生在扫描内部(查询面 loading/partial 口径不动,不提前开放)
// ⑥progress.json 损坏→等同无断点全扫不 crash ⑦无控制器兼容(正常路径不受断点逻辑影响)。
//
// 夹具口径:20 个 py 文件(块大小 16 → 块0=16 文件,块1=4 文件);
// 第 N 块失败调度器模拟「扫描一半中断」;断点目录 = mkdtemp 真盘(指纹要真 stat)。

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PythonClassIndex } from '../src/backend/pythonClassIndex';
import { patternGlob } from './helpers/findPattern';
import { IndexScheduler, type IndexTaskHandle, type IndexTaskSpec } from '../src/backend/indexScheduler';
import { parsePythonFile } from '../src/backend/pythonParser';
import {
  clearScanProgressDir,
  defaultScanProgressIo,
  parsedPythonFileEqualsRoundtrip,
  planResume,
  planResumeAsync,
  readScanProgress,
  readScanProgressAsync,
  restoreSerializedParsedPythonFile,
  SCAN_PROGRESS_DIR_NAME,
  SCAN_PROGRESS_SCHEMA_VERSION,
  ScanProgressController,
  serializeParsedPythonFile,
  setScanProgressYieldForTests,
  type ScanProgressEntry,
  type ScanProgressIo,
  type ScanProgressMetaFile
} from '../src/backend/scanProgress';
import { Uri, workspace as stubWorkspace } from './helpers/vscodeStub';
import {
  clearRecentJumpLogs,
  getRecentJumpLogs,
  setJumpLogEnabled
} from '../src/navigationLog';

const p = (root: string, ...segments: string[]) => path.join(root, ...segments);

const makeProgressDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'kode-scan-progress-'));

const PY_FILE_COUNT = 20;
const pyFilePath = (root: string, n: number): string => p(root, 'scripts', `mod${String(n).padStart(2, '0')}.py`);
const pyFileContent = (n: number): string =>
  `import KBEngine\n\n\nclass Mod${String(n).padStart(2, '0')}(object):\n    def onTick${n}(self):\n        return ${n}\n`;

interface Fixture {
  root: string;
  files: string[];
  cleanup(): void;
}

const makeFixture = (): Fixture => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-scan-resume-'));
  const files: string[] = [];
  for (let n = 0; n < PY_FILE_COUNT; n += 1) {
    fs.mkdirSync(path.dirname(pyFilePath(root, n)), { recursive: true });
    fs.writeFileSync(pyFilePath(root, n), pyFileContent(n), 'utf8');
    files.push(pyFilePath(root, n));
  }
  return {
    root,
    files,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true })
  };
};

const pointWorkspaceAt = (root: string, files: string[]): void => {
  stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'resume', index: 0 }];
  const original = stubWorkspace.findFiles;
  stubWorkspace.findFiles = (async (raw?: unknown) => {
    const glob = patternGlob(raw);
    return glob.includes('*.py') ? files.map(file => Uri.file(file)) : [];
  }) as typeof stubWorkspace.findFiles;
  void original;
};

/** 第 N 个 full-reindex 任务注入失败:模拟「扫描一半中断」(其余块照常完成) */
class FailNthChunkScheduler extends IndexScheduler {
  private fullReindexCount = 0;

  constructor(private readonly failAt: number) {
    super();
  }

  override enqueue(spec: IndexTaskSpec): IndexTaskHandle {
    if (spec.kind !== 'full-reindex') { return super.enqueue(spec); }
    this.fullReindexCount += 1;
    if (this.fullReindexCount === this.failAt) {
      return super.enqueue({ ...spec, run: async () => { throw new Error('chunk cancelled'); } });
    }
    return super.enqueue(spec);
  }
}

/** 等待扫描收敛(fileCache 计数到位) */
const waitFor = async (predicate: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 500; i += 1) {
    if (predicate()) { return; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`timeout waiting: ${what}`);
};

const fileCacheSize = (index: PythonClassIndex): number =>
  (index as unknown as { fileCache: Map<string, unknown> }).fileCache.size;

let fixture: Fixture;
let progressDir: string;
const originalWorkspaceFolders = stubWorkspace.workspaceFolders;

beforeEach(() => {
  fixture = makeFixture();
  progressDir = makeProgressDir();
});

afterEach(() => {
  fixture.cleanup();
  fs.rmSync(progressDir, { recursive: true, force: true });
  stubWorkspace.workspaceFolders = originalWorkspaceFolders;
  setJumpLogEnabled(false);
  clearRecentJumpLogs();
});

describe('SCAN-RESUME-001 纯核(零 vscode)', () => {
  /** 真盘源文件(recordChunk 指纹自查盘,幽灵路径=无指纹不入断点) */
  const realPy = (): { file: string; parsed: ReturnType<typeof parsePythonFile> } => {
    const file = p(fixture.root, 'plain.py');
    fs.writeFileSync(file, 'class Plain(object):\n    def tick(self):\n        pass\n', 'utf8');
    return { file, parsed: parsePythonFile('class Plain(object):\n    def tick(self):\n        pass\n', file) };
  };

  it('序列化投影往返:methods/imports Map 重建逐字节等价,可选字段保形', () => {
    const content = 'import KBEngine\nfrom x import y\n\n\nclass A(object):\n    def m(self):\n        pass\n';
    const parsed = parsePythonFile(content, '/ws/a.py');
    expect(parsed.classes.length).toBeGreaterThan(0);
    const restored = restoreSerializedParsedPythonFile(serializeParsedPythonFile(parsed));
    expect(restored.classes[0].methods).toBeInstanceOf(Map);
    expect(parsedPythonFileEqualsRoundtrip(parsed, restored)).toBe(true);
    // 无 import 源码:解析面给空 Map,投影保形(空表→空 Map,不臆造 undefined)
    const bare = parsePythonFile('class B:\n    pass\n', '/ws/b.py');
    const bareRestored = restoreSerializedParsedPythonFile(serializeParsedPythonFile(bare));
    expect(bareRestored.imports?.size ?? 0).toBe(0);
    expect(parsedPythonFileEqualsRoundtrip(bare, bareRestored)).toBe(true);
  });

  it('readScanProgress:版本门(schema 不符 → null);引擎版本解耦(2fe69ff3 形态旧断点照读);meta 损坏 → null;'
    + 'meta 列了但分块文件缺失/损坏 → 整体弃用不部分采纳', () => {
    const io = defaultScanProgressIo;
    const real = realPy();
    const controller = new ScanProgressController(progressDir, 'v1');
    controller.recordChunk(0, [{ path: real.file, version: 1, parsed: real.parsed }]);
    return controller.settle().then(() => {
      const expected = { schemaVersion: SCAN_PROGRESS_SCHEMA_VERSION, kodeVersion: 'v1' };
      expect(readScanProgress(progressDir, expected, io)).not.toBeNull();
      // 扩展版本号滚动 → 断点仍可用(「一直在扫」病根:它曾是淘汰键)
      expect(readScanProgress(progressDir, { ...expected, kodeVersion: 'v2' }, io)).not.toBeNull();
      // 2fe69ff3 形态旧断点(meta 带 engineMajor 键且值任意)照读——引擎版本
      // 与 kode 能否解析自己的缓存无关(2026-11-18 拍板),遗留键忽略不白扫
      const legacyMeta = JSON.parse(fs.readFileSync(p(progressDir, 'progress.json'), 'utf8'));
      legacyMeta.engineMajor = '9';
      fs.writeFileSync(p(progressDir, 'progress.json'), JSON.stringify(legacyMeta), 'utf8');
      expect(readScanProgress(progressDir, expected, io)).not.toBeNull();
      // schema 格式常量不符(唯一淘汰键)→ 弃用重扫
      expect(readScanProgress(progressDir, { ...expected, schemaVersion: 'scan-progress/9' }, io)).toBeNull();
      // meta 损坏
      fs.writeFileSync(p(progressDir, 'progress.json'), '{not json', 'utf8');
      expect(readScanProgress(progressDir, expected, io)).toBeNull();
      // 恢复 meta 但删分块文件(半截)
      const meta: ScanProgressMetaFile = {
        schema: SCAN_PROGRESS_SCHEMA_VERSION, kodeVersion: 'v1', chunks: [0], chunksDone: 1
      };
      fs.writeFileSync(p(progressDir, 'progress.json'), JSON.stringify(meta), 'utf8');
      fs.unlinkSync(p(progressDir, 'chunk-0.json'));
      expect(readScanProgress(progressDir, expected, io)).toBeNull();
    });
  });

  /**
   * 读写侧容错臂(2026-11-21 补,默认 io 真实 fs):stat 失败/空提交/非对象
   * 条目/chunks 非数组/索引非整数。判例:断点只是加速,任何一侧读失败或
   * 形状畸形只让该侧缺席/整体弃用,绝不抛错、不写半截。
   */
  it('recordChunk:幽灵路径 stat 失败 → 不入断点 → 全空不写 meta', () => {
    const controller = new ScanProgressController(progressDir, 'v1');
    controller.recordChunk(0, [{ path: p(fixture.root, 'ghost.py'), version: 1, parsed: realPy().parsed }]);
    return controller.settle().then(() => {
      expect(fs.existsSync(p(progressDir, 'chunk-0.json'))).toBe(false);
      expect(fs.existsSync(p(progressDir, 'progress.json'))).toBe(false);
    });
  });

  it('recordChunk:空提交臂 → 零写入', () => {
    const controller = new ScanProgressController(progressDir, 'v1');
    controller.recordChunk(0, []);
    return controller.settle().then(() => {
      expect(fs.existsSync(p(progressDir, 'chunk-0.json'))).toBe(false);
    });
  });

  const expected = { schemaVersion: SCAN_PROGRESS_SCHEMA_VERSION, kodeVersion: 'v1' };

  it('readScanProgress:分块含非对象条目 → 整体弃用(不部分采纳)', () => {
    const meta: ScanProgressMetaFile = {
      schema: SCAN_PROGRESS_SCHEMA_VERSION, kodeVersion: 'v1', chunks: [0], chunksDone: 1
    };
    fs.writeFileSync(p(progressDir, 'progress.json'), JSON.stringify(meta), 'utf8');
    fs.writeFileSync(p(progressDir, 'chunk-0.json'), JSON.stringify([null]), 'utf8');
    expect(readScanProgress(progressDir, expected, defaultScanProgressIo)).toBeNull();
  });

  it('readScanProgress:meta.chunks 非数组 → null', () => {
    fs.writeFileSync(
      p(progressDir, 'progress.json'),
      JSON.stringify({ schema: SCAN_PROGRESS_SCHEMA_VERSION, kodeVersion: 'v1', chunks: {}, chunksDone: 0 }),
      'utf8'
    );
    expect(readScanProgress(progressDir, expected, defaultScanProgressIo)).toBeNull();
  });

  it('readScanProgress:chunks 索引非整数 → null', () => {
    fs.writeFileSync(
      p(progressDir, 'progress.json'),
      JSON.stringify({ schema: SCAN_PROGRESS_SCHEMA_VERSION, kodeVersion: 'v1', chunks: ['a'], chunksDone: 1 }),
      'utf8'
    );
    expect(readScanProgress(progressDir, expected, defaultScanProgressIo)).toBeNull();
  });

  it('planResume:指纹匹配采纳/漂移照扫/新增照扫/已删文件不复用/stat 不可得照扫', () => {
    const entry = (file: string, mtimeMs: number, size: number): ScanProgressEntry => ({
      path: file, mtimeMs, size, version: 1,
      parsed: serializeParsedPythonFile(parsePythonFile('class A:\n    pass\n', file))
    });
    const stats = new Map<string, { mtimeMs: number; size: number } | null>([
      ['/a.py', { mtimeMs: 1, size: 10 }],
      ['/b.py', { mtimeMs: 2, size: 20 }],        // 漂移:指纹是旧值
      // '/c.py' stat 不可得(null)
      ['/d.py', { mtimeMs: 4, size: 40 }]
    ]);
    const plan = planResume(
      [entry('/a.py', 1, 10), entry('/b.py', 99, 20), entry('/ghost.py', 9, 9), entry('/e.py', 5, 50)],
      ['/a.py', '/b.py', '/c.py', '/d.py', '/new.py'],
      file => stats.get(file) ?? null
    );
    expect([...plan.adopt.keys()]).toEqual(['/a.py']);
    expect(plan.scan).toEqual(['/b.py', '/c.py', '/d.py', '/new.py']);
  });

  it('clearScanProgressDir:meta+分块全清;控制器写失败静默不 crash(settle 落定)', async () => {
    const real = realPy();
    const controller = new ScanProgressController(progressDir, 'v1');
    controller.recordChunk(0, [{ path: real.file, version: 1, parsed: real.parsed }]);
    await controller.settle();
    expect(fs.existsSync(p(progressDir, 'progress.json'))).toBe(true);
    expect(fs.existsSync(p(progressDir, 'chunk-0.json'))).toBe(true);
    clearScanProgressDir(progressDir);
    expect(fs.existsSync(p(progressDir, 'progress.json'))).toBe(false);
    expect(fs.existsSync(p(progressDir, 'chunk-0.json'))).toBe(false);

    const throwingIo: ScanProgressIo = {
      ...defaultScanProgressIo,
      writeTextAtomic: () => { throw new Error('disk full'); }
    };
    const failing = new ScanProgressController(progressDir, 'v1', throwingIo);
    failing.recordChunk(0, [{ path: real.file, version: 1, parsed: real.parsed }]);
    await failing.settle();
    await failing.complete();
    // 静默:无抛出、无残留 meta(写失败=断点不存在,下次照扫)
    expect(fs.existsSync(p(progressDir, 'progress.json'))).toBe(false);
  });
});

describe('SCAN-RESUME-001 索引面七钉子', () => {
  it('钉子①:扫描一半中断(第二块失败)→ 重开第一块 16 文件直取采纳,只扫剩余 4 个', async () => {
    pointWorkspaceAt(fixture.root, fixture.files);
    // 第一轮:块0(16 文件)完成落断点,块1 失败=「扫描一半关闭」
    const interrupted = new ScanProgressController(progressDir, 'v1');
    const first = new PythonClassIndex(new FailNthChunkScheduler(2), interrupted);
    await first.findClassesByName('Mod00').catch(() => undefined);
    await interrupted.settle();
    expect(fs.existsSync(p(progressDir, 'chunk-0.json'))).toBe(true);

    // 重开:新实例+新控制器(同目录)→ 断点采纳 16、实扫 4
    const resumed = new ScanProgressController(progressDir, 'v1');
    const second = new PythonClassIndex(new IndexScheduler(), resumed);
    expect(fileCacheSize(second)).toBe(0);
    expect(second.getScanResumeStatsForTests()).toBeNull();
    await second.findClassesByName('Mod00');
    await waitFor(() => fileCacheSize(second) === PY_FILE_COUNT, 'resumed scan completes');
    expect(second.getScanResumeStatsForTests()).toEqual({ adopted: 16, scanned: 4 });
    // 直取结果与解析同源:抽查一个采纳文件的类/方法
    const parsed = (second as unknown as {
      fileCache: Map<string, { parsed: { classes: Array<{ name: string; methods: Map<string, unknown> }> } }>;
    }).fileCache.get(pyFilePath(fixture.root, 3))!.parsed;
    expect(parsed.classes[0].name).toBe('Mod03');
    expect(parsed.classes[0].methods.has('onTick3')).toBe(true);
    void first;
  }, 20000);

  it('钉子①+跳转日志:断点采纳事实进 jump 日志(开关开才拼串,采纳数如实)', async () => {
    pointWorkspaceAt(fixture.root, fixture.files);
    const interrupted = new ScanProgressController(progressDir, 'v1');
    const first = new PythonClassIndex(new FailNthChunkScheduler(2), interrupted);
    await first.findClassesByName('Mod00').catch(() => undefined);
    await interrupted.settle();

    clearRecentJumpLogs();
    setJumpLogEnabled(true);
    const resumed = new ScanProgressController(progressDir, 'v1');
    const second = new PythonClassIndex(new IndexScheduler(), resumed);
    await second.findClassesByName('Mod00');
    await waitFor(() => fileCacheSize(second) === PY_FILE_COUNT, 'resumed scan completes');
    expect(second.getScanResumeStatsForTests()).toEqual({ adopted: 16, scanned: 4 });
    const resumeLog = getRecentJumpLogs().filter(line => line.includes('py 全扫断点恢复'));
    expect(resumeLog).toHaveLength(1);
    expect(resumeLog[0]).toContain('采纳 16 个文件');
    expect(resumeLog[0]).toContain('不重读不重解析');
    void first;
  }, 20000);

  it('钉子②:断点指纹漂移的文件(内容已变)不采纳,照扫', async () => {
    pointWorkspaceAt(fixture.root, fixture.files);
    const interrupted = new ScanProgressController(progressDir, 'v1');
    const first = new PythonClassIndex(new FailNthChunkScheduler(2), interrupted);
    await first.findClassesByName('Mod00').catch(() => undefined);
    await interrupted.settle();

    // 块0 内第 2 个文件改内容(size/mtime 漂移)——须落在首扫已提交的块内
    // (ENGINE-LIB-SCAN-005 刀4 起 4 文件/块,第 5 文件已入失败块1 无指纹可漂)
    const drifted = pyFilePath(fixture.root, 1);
    fs.writeFileSync(drifted, pyFileContent(1) + '\n\nclass Drifted(object):\n    pass\n', 'utf8');

    const resumed = new ScanProgressController(progressDir, 'v1');
    const second = new PythonClassIndex(new IndexScheduler(), resumed);
    await second.findClassesByName('Mod00');
    await waitFor(() => fileCacheSize(second) === PY_FILE_COUNT, 'drift scan completes');
    expect(second.getScanResumeStatsForTests()).toEqual({ adopted: 15, scanned: 5 });
    // 漂移文件重扫拿到新内容(断点旧内容绝不复用)
    const classes = await second.findClassesByName('Drifted');
    expect(classes.map(cls => cls.name)).toContain('Drifted');
  }, 20000);

  it('钉子③:全量零失败完成 → 断点清场(progress.json/chunk 全删)', async () => {
    pointWorkspaceAt(fixture.root, fixture.files);
    const controller = new ScanProgressController(progressDir, 'v1');
    const index = new PythonClassIndex(new IndexScheduler(), controller);
    await index.findClassesByName('Mod00');
    await waitFor(() => fileCacheSize(index) === PY_FILE_COUNT, 'full scan completes');
    await controller.settle();
    await controller.complete();
    expect(fs.existsSync(p(progressDir, 'progress.json'))).toBe(false);
    expect(fs.existsSync(p(progressDir, 'chunk-0.json'))).toBe(false);
    expect(fs.existsSync(p(progressDir, 'chunk-1.json'))).toBe(false);
    expect(index.getScanResumeStatsForTests()).toEqual({ adopted: 0, scanned: PY_FILE_COUNT });
  }, 20000);

  it('钉子④:版本门只剩 schema 常量——schema 不符断点作废全量照扫;扩展版本号滚动不再作废'
    + '(引擎版本解耦=2fe69ff3 形态旧断点照读,已在 readScanProgress 版本门臂钉)', async () => {
    pointWorkspaceAt(fixture.root, fixture.files);
    const interrupted = new ScanProgressController(progressDir, 'v0.1');
    const first = new PythonClassIndex(new FailNthChunkScheduler(2), interrupted);
    await first.findClassesByName('Mod00').catch(() => undefined);
    await interrupted.settle();
    expect(fs.existsSync(p(progressDir, 'progress.json'))).toBe(true);

    // 扩展版本号滚动(升级重启):断点仍可用,增量续扫——「一直在扫」的病根
    // 就是旧版本键把每次升级都判成断点作废
    const upgraded = new ScanProgressController(progressDir, 'v0.2');
    const second = new PythonClassIndex(new IndexScheduler(), upgraded);
    await second.findClassesByName('Mod00');
    await waitFor(() => fileCacheSize(second) === PY_FILE_COUNT, 'upgraded incremental resume completes');
    // 增量续扫:采纳断点已扫的分块,只扫剩余
    const resumed = second.getScanResumeStatsForTests();
    expect(resumed.adopted).toBeGreaterThan(0);
    expect(resumed.scanned).toBeLessThan(PY_FILE_COUNT);
    expect(resumed.adopted + resumed.scanned).toBe(PY_FILE_COUNT);

    // 清场重来:schema 格式常量不符(唯一淘汰键,等价 kode bump 格式常量后读
    // 旧断点)→ 断点作废全量照扫
    clearScanProgressDir(progressDir);
    const stale = new ScanProgressController(progressDir, 'v0.1');
    const third = new PythonClassIndex(new FailNthChunkScheduler(2), stale);
    await third.findClassesByName('Mod00').catch(() => undefined);
    await stale.settle();
    const staleMeta = JSON.parse(fs.readFileSync(p(progressDir, 'progress.json'), 'utf8'));
    staleMeta.schema = 'scan-progress/9';
    fs.writeFileSync(p(progressDir, 'progress.json'), JSON.stringify(staleMeta), 'utf8');
    const fourth = new PythonClassIndex(new IndexScheduler(), new ScanProgressController(progressDir, 'v0.1'));
    await fourth.findClassesByName('Mod00');
    await waitFor(() => fileCacheSize(fourth) === PY_FILE_COUNT, 'schema-mismatch full scan completes');
    expect(fourth.getScanResumeStatsForTests()).toEqual({ adopted: 0, scanned: PY_FILE_COUNT });
  }, 20000);

  it('钉子⑤:采纳只发生在扫描内部——载入断点不等于提前开放查询(构造/载入零入索引)', async () => {
    pointWorkspaceAt(fixture.root, fixture.files);
    const interrupted = new ScanProgressController(progressDir, 'v1');
    const first = new PythonClassIndex(new FailNthChunkScheduler(2), interrupted);
    await first.findClassesByName('Mod00').catch(() => undefined);
    await interrupted.settle();

    // 「重开」:新实例构造+断点在手,但扫描未跑——索引必须仍为空(查询面
    // 照旧 loading/partial 口径,断点不提前对外服务)
    const resumed = new ScanProgressController(progressDir, 'v1');
    const plan = resumed.loadResumePlan(fixture.files);
    expect(plan?.adopt.size).toBe(16);
    expect(plan?.scan.length).toBe(4);
    // 清场后目录已空(计划驻内存),盘上无断点可复用
    expect(fs.existsSync(p(progressDir, 'progress.json'))).toBe(false);
    const second = new PythonClassIndex(new IndexScheduler(), resumed);
    expect(fileCacheSize(second)).toBe(0);
    expect(second.getScanResumeStatsForTests()).toBeNull();
  }, 20000);

  it('钉子⑥:progress.json 损坏 → 等同无断点全扫,不 crash', async () => {
    pointWorkspaceAt(fixture.root, fixture.files);
    const interrupted = new ScanProgressController(progressDir, 'v1');
    const first = new PythonClassIndex(new FailNthChunkScheduler(2), interrupted);
    await first.findClassesByName('Mod00').catch(() => undefined);
    await interrupted.settle();
    fs.writeFileSync(p(progressDir, 'progress.json'), '<<<corrupted>>>', 'utf8');

    const recovered = new ScanProgressController(progressDir, 'v1');
    const second = new PythonClassIndex(new IndexScheduler(), recovered);
    await second.findClassesByName('Mod00');
    await waitFor(() => fileCacheSize(second) === PY_FILE_COUNT, 'recovery scan completes');
    expect(second.getScanResumeStatsForTests()).toEqual({ adopted: 0, scanned: PY_FILE_COUNT });
  }, 20000);

  it('钉子⑦:无控制器兼容——正常完成路径不受断点逻辑影响(统计面缺席)', async () => {
    pointWorkspaceAt(fixture.root, fixture.files);
    const index = new PythonClassIndex(new IndexScheduler());
    const classes = await index.findClassesByName('Mod07');
    expect(classes.map(cls => cls.name)).toContain('Mod07');
    await waitFor(() => fileCacheSize(index) === PY_FILE_COUNT, 'plain scan completes');
    expect(index.getScanResumeStatsForTests()).toEqual({ adopted: 0, scanned: PY_FILE_COUNT });
    expect(fs.readdirSync(progressDir)).toEqual([]);
    void SCAN_PROGRESS_DIR_NAME;
  }, 20000);

describe('SCAN-RESUME-002 async resume path (cooperative yields)', () => {
  /** Handcraft a checkpoint dir from per-chunk entry batches (meta last = commit point). */
  const writeCheckpoint = (dir: string, entriesByChunk: ScanProgressEntry[][]): void => {
    const { writeTextAtomic } = defaultScanProgressIo;
    entriesByChunk.forEach((entries, index) => {
      writeTextAtomic(p(dir, `chunk-${index}.json`), JSON.stringify(entries));
    });
    const meta: ScanProgressMetaFile = {
      schema: SCAN_PROGRESS_SCHEMA_VERSION,
      kodeVersion: 'test',
      chunks: entriesByChunk.map((_, index) => index),
      chunksDone: entriesByChunk.length
    };
    writeTextAtomic(p(dir, 'progress.json'), JSON.stringify(meta));
  };

  const makeEntries = (fixture: Fixture, from: number, to: number): ScanProgressEntry[] => {
    const out: ScanProgressEntry[] = [];
    for (let n = from; n <= to; n += 1) {
      const file = fixture.files[n - 1];
      const parsed = parsePythonFile(pyFileContent(n), file);
      const stat = defaultScanProgressIo.stat(file)!;
      out.push({ path: file, mtimeMs: stat.mtimeMs, size: stat.size, version: 1, parsed: serializeParsedPythonFile(parsed) });
    }
    return out;
  };

  it('readScanProgressAsync parity with readScanProgress (same gates, same result)', async () => {
    const fixture = makeFixture();
    try {
      const dir = makeProgressDir();
      writeCheckpoint(dir, [makeEntries(fixture, 1, 8), makeEntries(fixture, 9, 20)]);
      const expected = { schemaVersion: SCAN_PROGRESS_SCHEMA_VERSION, kodeVersion: 'test' };
      expect(await readScanProgressAsync(dir, expected)).toEqual(readScanProgress(dir, expected));
    } finally {
      fixture.cleanup();
    }
  });

  // The yield under test is setImmediate (check phase), so the probe has to be
  // scheduled in that same phase. The previous probe was setTimeout(..., 0) (timers
  // phase), which is NOT guaranteed to run: the loop's awaits resolve from the poll
  // phase, and a timers callback registered while the loop is already past its timers
  // turn only fires on the NEXT turn. The assertion therefore depended on whether the
  // 0ms timeout had come due by the time the loop reached its first await -- a coin
  // flip that passed on an idle box (the timeout is long overdue after the setup)
  // and failed on a loaded CI runner. Measured over the real fixture: 229 failures
  // out of 400 runs. Same-phase probe below: 0 out of 400.
  it('readScanProgressAsync yields to the host between chunk reads (event loop stays live)', async () => {
    const fixture = makeFixture();
    try {
      const dir = makeProgressDir();
      writeCheckpoint(dir, [makeEntries(fixture, 1, 8), makeEntries(fixture, 9, 20)]);
      let hostTurned = false;
      const turn = setImmediate(() => { hostTurned = true; });
      // yieldEveryChunks=1: one macrotask turn per chunk read; the checkpoint has
      // 2 chunks, so the scheduled host turn MUST run before the read completes
      await readScanProgressAsync(
        dir,
        { schemaVersion: SCAN_PROGRESS_SCHEMA_VERSION, kodeVersion: 'test' },
        defaultScanProgressIo,
        1
      );
      clearImmediate(turn);
      expect(hostTurned).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  // The cooperative host turn itself (SCAN-RESUME-004). "The event loop stayed live" is
  // not observable from outside the read: the real-async chunk read already yields
  // through the poll phase, so deleting the explicit setImmediate leaves every
  // loop-liveness assertion green (verified by mutation). The turn count is pinned
  // through the host-turn seam instead: yieldEveryChunks=1 over a 2-chunk checkpoint
  // must take exactly 2 host turns, and the default (4) must take none for 2 chunks.
  it('readScanProgressAsync takes one host turn per yieldEveryChunks boundary', async () => {
    const fixture = makeFixture();
    try {
      const dir = makeProgressDir();
      writeCheckpoint(dir, [makeEntries(fixture, 1, 8), makeEntries(fixture, 9, 20)]);
      let turns = 0;
      setScanProgressYieldForTests(async () => { turns += 1; });
      try {
        await readScanProgressAsync(
          dir,
          { schemaVersion: SCAN_PROGRESS_SCHEMA_VERSION, kodeVersion: 'test' },
          defaultScanProgressIo,
          1
        );
        expect(turns).toBe(2);

        turns = 0;
        await readScanProgressAsync(
          dir,
          { schemaVersion: SCAN_PROGRESS_SCHEMA_VERSION, kodeVersion: 'test' },
          defaultScanProgressIo,
          4
        );
        expect(turns).toBe(0);
      } finally {
        setScanProgressYieldForTests(null);
      }
    } finally {
      fixture.cleanup();
    }
  });

  it('planResumeAsync parity with planResume (same adopt/scan classification)', async () => {
    const fixture = makeFixture();
    try {
      const entries = makeEntries(fixture, 1, 12);
      // file 12 drifted on disk after checkpointing -> must fall to scan
      fs.utimesSync(fixture.files[11], new Date(Date.now() + 50_000), new Date(Date.now() + 50_000));
      const files = fixture.files;
      const expected = planResume(entries, files, file => defaultScanProgressIo.stat(file));
      expect(await planResumeAsync(entries, files, file => defaultScanProgressIo.stat(file))).toEqual(expected);
      expect(expected.adopt.size).toBe(11);
      // scan = drifted file 12 + the 8 files the checkpoint never covered (13..20)
      expect(expected.scan).toEqual([
        fixture.files[11],
        ...fixture.files.slice(12)
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it('controller loadResumePlanAsync parity with loadResumePlan', async () => {
    const fixture = makeFixture();
    try {
      const dir = makeProgressDir();
      writeCheckpoint(dir, [makeEntries(fixture, 1, 20)]);
      const controller = new ScanProgressController(dir, 'test');
      // loadResumePlan CONSUMES the checkpoint (clears the dir), so build the
      // expectation from the non-consuming pure faces instead:
      const loaded = readScanProgress(dir, { schemaVersion: SCAN_PROGRESS_SCHEMA_VERSION, kodeVersion: 'test' });
      const expected = planResume(loaded!.entries, fixture.files, file => defaultScanProgressIo.stat(file));
      expect(await controller.loadResumePlanAsync(fixture.files)).toEqual(expected);
    } finally {
      fixture.cleanup();
    }
  });
});
});

describe('SCAN-RESUME-003 real-async persistence (fs.promises faces)', () => {
  /** Local entry builder (independent of the SCAN-RESUME-002 describe scope). */
  const buildEntries = (fixture: Fixture, from: number, to: number): Array<{ commit: { path: string; version: number; parsed: ReturnType<typeof parsePythonFile> } }> => {
    const out: Array<{ commit: { path: string; version: number; parsed: ReturnType<typeof parsePythonFile> } }> = [];
    for (let n = from; n <= to; n += 1) {
      const file = fixture.files[n - 1];
      out.push({ commit: { path: file, version: 1, parsed: parsePythonFile(pyFileContent(n), file) } });
    }
    return out;
  };

  it('recordChunkAsync + completeAsync lifecycle parity: payload identical, cleanup identical', async () => {
    const fixture = makeFixture();
    try {
      const dir = makeProgressDir();
      const controller = new ScanProgressController(dir, 'test');
      const commitsA = buildEntries(fixture, 1, 6).map(x => x.commit);
      const commitsB = buildEntries(fixture, 7, 12).map(x => x.commit);
      controller.recordChunkAsync(0, commitsA);
      controller.recordChunkAsync(1, commitsB);
      await controller.settle();
      const loaded = readScanProgress(dir, { schemaVersion: SCAN_PROGRESS_SCHEMA_VERSION, kodeVersion: 'test' });
      expect(loaded).not.toBeNull();
      expect(loaded!.meta.chunks).toEqual([0, 1]);
      expect(loaded!.entries.map(entry => entry.path)).toEqual(fixture.files.slice(0, 12));
      // payload equality face: the async path serializes the same projection
      const expected = commitsA.map(commit => ({
        path: commit.path,
        mtimeMs: defaultScanProgressIo.stat(commit.path)!.mtimeMs,
        size: defaultScanProgressIo.stat(commit.path)!.size,
        version: commit.version,
        parsed: serializeParsedPythonFile(commit.parsed)
      }));
      expect(JSON.parse(defaultScanProgressIo.readText(p(dir, 'chunk-0.json')))).toEqual(expected);
      // complete = clean field: zero chunks left, the read face returns null
      await controller.completeAsync();
      await controller.settle();
      expect(readScanProgress(dir, { schemaVersion: SCAN_PROGRESS_SCHEMA_VERSION, kodeVersion: 'test' })).toBeNull();
    } finally {
      fixture.cleanup();
    }
  });

  it('planResumeAsync accepts a Promise-returning statOf (real-async probes), same classification', async () => {
    const fixture = makeFixture();
    try {
      const entries: ScanProgressEntry[] = buildEntries(fixture, 1, 12).map(({ commit }) => {
        const stat = defaultScanProgressIo.stat(commit.path)!;
        return { path: commit.path, mtimeMs: stat.mtimeMs, size: stat.size, version: 1, parsed: serializeParsedPythonFile(commit.parsed) };
      });
      // file 12 drifted -> scan; the rest adopt
      fs.utimesSync(fixture.files[11], new Date(Date.now() + 50_000), new Date(Date.now() + 50_000));
      const expected = planResume(entries, fixture.files, file => defaultScanProgressIo.stat(file));
      const actual = await planResumeAsync(entries, fixture.files, async file => defaultScanProgressIo.stat(file));
      expect(actual).toEqual(expected);
      expect(actual.adopt.size).toBe(11);
    } finally {
      fixture.cleanup();
    }
  });
});
