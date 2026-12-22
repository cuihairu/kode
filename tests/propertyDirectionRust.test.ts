/**
 * propertyDirection Rust-first 装配面兜底单测(AUDIT-005 B2 车道批 7,沿
 * attributeNoneRust.test.ts 先例):无门/零线索/ok:false/畸形 → null(调用方回
 * 本地扫描束)或合法空束;门可用 → Rust 扫描束转本地同形(names Set/sites Map/
 * cellDataCopyKeys Map,rootSymbol 由 fullPath 派生)。RPC 契约锁定
 * (method/params 形态,params.text = **原文**——本批三扫描全在原文,无掩码,
 * 与此前批次不同点)。禁止部分采用。
 */
import { describe, expect, it } from 'vitest';
import { setKodeCoreShadowGate } from '../src/backend/kodeCoreShadowFaces';
import type { KodeCoreGate } from '../src/backend/kodeCoreGate';
import {
  buildPropertyDirectionScanBundleWithRust,
  propertyScanForDocument,
  emptyPropertyDirectionScanBundleForTest
} from '../src/backend/propertyDirectionRust';
import { scanBundleOf, type PropertyDirectionScanBundle } from '../src/backend/propertyDirectionDiagnostics';

/** 门替身;runInRust 按给定应答回,记录 method/params */
const withGate = async (
  respond: (method: string, params: unknown) => unknown,
  run: () => Promise<void>
): Promise<Array<{ method: string; params: unknown }>> => {
  const calls: Array<{ method: string; params: unknown }> = [];
  const gate = {
    runInRust: async (method: string, params: unknown) => {
      calls.push({ method, params });
      return respond(method, params);
    }
  } as unknown as KodeCoreGate;
  setKodeCoreShadowGate(gate);
  try {
    await run();
  } finally {
    setKodeCoreShadowGate(null);
  }
  return calls;
};

const okScan = (scan: unknown) => ({ ok: true as const, result: { scan } });

const SAMPLE_SCAN = {
  accesses: [
    { line: 2, character: 13, fullPath: 'hp.max' },
    { line: 3, character: 8, fullPath: 'cellData' }
  ],
  initNames: ['spaceUType'],
  initSites: [{ name: 'spaceUType', line: 2, character: 23 }],
  initCellDataKeys: [{ name: 'spaceUType', key: 'spaceUType' }],
  cellDataAccesses: [{ line: 3, character: 19, length: 10, accessEnd: 31, key: 'spaceUType' }]
};

describe('buildPropertyDirectionScanBundleWithRust(Rust-first,本地扫描兜底)', () => {
  it('shares a stalled scan across consumers and serves new edits locally', async () => {
    let finish!: (result: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    const doc = { version: 1, getText: () => 'self.hp' };
    const calls = await withGate(() => pending, async () => {
      const first = propertyScanForDocument(doc);
      expect(propertyScanForDocument(doc)).toBe(first);
      doc.version++;
      doc.getText = () => 'self.mp';
      expect(await propertyScanForDocument(doc)).toEqual(scanBundleOf('self.mp'));
      expect(await first).toEqual(scanBundleOf('self.hp'));
      finish(okScan(SAMPLE_SCAN));
    });
    expect(calls).toHaveLength(1);
  });
  it('无门:返回 null,调用方回本地扫描束', async () => {
    expect(await buildPropertyDirectionScanBundleWithRust('self.hp\n')).toBeNull();
  });

  it('零线索(原文无 self.):合法空束(不发 RPC,与 scanBundleOf("") 同输出)', async () => {
    const calls = await withGate(() => okScan({}), async () => {
      const bundle = await buildPropertyDirectionScanBundleWithRust('print(1)\nx = obj.attr\n');
      expect(bundle).not.toBeNull();
      expect(bundle).toEqual(emptyPropertyDirectionScanBundleForTest());
      expect(bundle).toEqual(scanBundleOf(''));
    });
    expect(calls).toHaveLength(0);
  });

  it('门可用:扫描束转本地同形(Set/Map,rootSymbol 派生)', async () => {
    await withGate(() => okScan(SAMPLE_SCAN), async () => {
      const bundle = await buildPropertyDirectionScanBundleWithRust('self.hp.max\n');
      expect(bundle).not.toBeNull();
      expect(bundle!.accesses).toEqual([
        { line: 2, character: 13, rootSymbol: 'hp', fullPath: 'hp.max' },
        { line: 3, character: 8, rootSymbol: 'cellData', fullPath: 'cellData' }
      ]);
      expect([...bundle!.initAssigned.names]).toEqual(['spaceUType']);
      expect(bundle!.initAssigned.sites.get('spaceUType')).toEqual({ line: 2, character: 23 });
      expect(bundle!.initAssigned.cellDataCopyKeys.get('spaceUType')).toBe('spaceUType');
      expect(bundle!.cellDataAccesses).toEqual([
        { line: 3, character: 19, length: 10, accessEnd: 31, key: 'spaceUType' }
      ]);
    });
  });

  it('RPC 契约:method=analyzePropertyDirection,params.text=原文(无掩码,本批口径)', async () => {
    const raw = 's = "self.a.b"\nself.hp.max\n';
    const calls = await withGate(() => okScan(SAMPLE_SCAN), async () => {
      await buildPropertyDirectionScanBundleWithRust(raw);
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('$/kode/lint/analyzePropertyDirection');
    // 与此前批次不同:三扫描全在原文(无掩码),字符串面提及照扫(TS 同口径)
    expect(calls[0].params).toEqual({ text: raw });
  });

  it('门调用失败(ok:false):返回 null(回本地扫描束)', async () => {
    await withGate(
      () => ({ ok: false as const, reason: 'no serverPath' }),
      async () => {
        expect(await buildPropertyDirectionScanBundleWithRust('self.hp\n')).toBeNull();
      }
    );
  });

  it('畸形扫描束(坏路径/坏名/空键/负值/缺面):整面作废,不部分采用', async () => {
    const malformed: unknown[] = [
      // 非 scan 对象 / 缺 scan
      null,
      {},
      // 缺 fullPath(fullPath 形=\w 段路径,'self.hp' 亦属合法产物——文本
      // self.self.hp 时 TS 同产,不列畸形)
      { ...SAMPLE_SCAN, accesses: [{ line: 0, character: 5 }] },
      // 坏 init 名(空)/缺 name
      { ...SAMPLE_SCAN, initNames: [''] },
      { ...SAMPLE_SCAN, initSites: [{ line: 0, character: 5 }] },
      // 空 cellData 键 / 键含引号
      { ...SAMPLE_SCAN, initCellDataKeys: [{ name: 'x', key: '' }] },
      { ...SAMPLE_SCAN, initCellDataKeys: [{ name: 'x', key: 'a"b' }] },
      // 负值
      { ...SAMPLE_SCAN, accesses: [{ line: -1, character: 0, fullPath: 'hp' }] },
      { ...SAMPLE_SCAN, cellDataAccesses: [{ line: 0, character: 0, length: 1, accessEnd: -1, key: 'k' }] },
      // 面缺损(非数组)
      { ...SAMPLE_SCAN, accesses: 'nope' },
      { ...SAMPLE_SCAN, initSites: 'nope' },
      { ...SAMPLE_SCAN, initNames: 'nope' },
      { ...SAMPLE_SCAN, initCellDataKeys: 'nope' },
      { ...SAMPLE_SCAN, cellDataAccesses: 'nope' }
    ];
    for (const scan of malformed) {
      await withGate(
        () => okScan(scan),
        async () => {
          expect(
            await buildPropertyDirectionScanBundleWithRust('self.hp\n'),
            JSON.stringify(scan)
          ).toBeNull();
        }
      );
    }
  });

  it('门可用空束(全空数组):合法空束(信任 Rust,不属畸形)', async () => {
    await withGate(
      () =>
        okScan({
          accesses: [],
          initNames: [],
          initSites: [],
          initCellDataKeys: [],
          cellDataAccesses: []
        }),
      async () => {
        const bundle = await buildPropertyDirectionScanBundleWithRust('self.hp\n');
        expect(bundle).toEqual(emptyPropertyDirectionScanBundleForTest());
      }
    );
  });

  it('本地扫描束直查:同一文本本地/Rust 驱动判定核同形(对拍共用)', async () => {
    const text = 'class A:\n    def __init__(self):\n        self.k = self.cellData["hp"]\n';
    const local: PropertyDirectionScanBundle = scanBundleOf(text);
    expect(local.accesses.length).toBeGreaterThan(0);
    expect(local.initAssigned.names.has('k')).toBe(true);
    expect(local.initAssigned.cellDataCopyKeys.get('k')).toBe('hp');
    expect(local.cellDataAccesses).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// 批 33:convertScanBundle 逐臂形状闸——Rust 扫描束任一面畸形整面作废 null,
// 不部分采用。逐字段变异一份合法束,每臂只破一处。
// ---------------------------------------------------------------------------
describe('批 33:扫描束形状闸逐臂', () => {
  const base = (): Record<string, unknown> => ({
    accesses: [{ line: 2, character: 5, fullPath: 'hp.max' }],
    initNames: ['ut'],
    initSites: [{ name: 'ut', line: 1, character: 4 }],
    initCellDataKeys: [{ name: 'ut', key: 'spaceUType' }],
    cellDataAccesses: [{ line: 3, character: 7, length: 10, accessEnd: 17, key: 'spaceUType' }]
  });

  const cases: Array<[string, Record<string, unknown>]> = [
    ['accesses 非数组', { ...base(), accesses: 'nope' }],
    ['accesses 条目为原始串', { ...base(), accesses: ['str'] }],
    ['accesses 条目坐标非整数', { ...base(), accesses: [{ line: 1.5, character: 0, fullPath: 'a.b' }] }],
    ['accesses 条目 fullPath 非法字符', { ...base(), accesses: [{ line: 0, character: 0, fullPath: 'bad path' }] }],
    ['initNames 非数组', { ...base(), initNames: 'nope' }],
    ['initNames 成员带非法字符', { ...base(), initNames: ['bad!'] }],
    ['initSites 条目非对象', { ...base(), initSites: ['str'] }],
    ['initSites 条目坐标为负', { ...base(), initSites: [{ name: 'ut', line: -1, character: 0 }] }],
    ['initCellDataKeys 条目键为空', { ...base(), initCellDataKeys: [{ name: 'ut', key: '' }] }],
    ['initCellDataKeys 条目名带引号', { ...base(), initCellDataKeys: [{ name: 'bad!', key: 'k' }] }],
    ['cellDataAccesses 条目键带闭括号', { ...base(), cellDataAccesses: [{ line: 0, character: 0, length: 1, accessEnd: 2, key: 'k"' }] }],
    ['cellDataAccesses 条目坐标缺 length 整数性', { ...base(), cellDataAccesses: [{ line: 0, character: 0, length: 1.5, accessEnd: 2, key: 'k' }] }]
  ];

  for (const [label, scan] of cases) {
    it(`${label} → 整面作废 null`, async () => {
      await withGate(() => okScan(scan), async () => {
        expect(await buildPropertyDirectionScanBundleWithRust('self.hp\n')).toBeNull();
      });
    });
  }

  it('应答缺 scan 键 → null', async () => {
    await withGate(() => ({ ok: true as const, result: {} }), async () => {
      expect(await buildPropertyDirectionScanBundleWithRust('self.hp\n')).toBeNull();
    });
  });
});

describe('批 33 续:非对象条目两臂', () => {
  const base = (): Record<string, unknown> => ({
    accesses: [{ line: 2, character: 5, fullPath: 'hp.max' }],
    initNames: ['ut'],
    initSites: [{ name: 'ut', line: 1, character: 4 }],
    initCellDataKeys: [{ name: 'ut', key: 'spaceUType' }],
    cellDataAccesses: [{ line: 3, character: 7, length: 10, accessEnd: 17, key: 'spaceUType' }]
  });

  it('initCellDataKeys 条目为原始串 → null', async () => {
    await withGate(() => okScan({ ...base(), initCellDataKeys: ['str'] }), async () => {
      expect(await buildPropertyDirectionScanBundleWithRust('self.hp\n')).toBeNull();
    });
  });

  it('cellDataAccesses 条目为 null → null', async () => {
    await withGate(() => okScan({ ...base(), cellDataAccesses: [null] }), async () => {
      expect(await buildPropertyDirectionScanBundleWithRust('self.hp\n')).toBeNull();
    });
  });
});


// 逐臂收口补批(空账防线):上方畸形束覆盖「坏路径/坏名/空键/负值/缺面」,
// 但「条目本身非对象」「name 合法而坐标越型」「键校验先于坐标校验」这几个
// 臂各有独立 return null,束里没有对准面(样例扫束其余字段全合法,单点破坏
// 一个字段,保证落点就是目标臂,不靠早退臂顶替)。束校验顺序固定:accesses
// → initNames → initSites → initCellDataKeys → cellDataAccesses。
describe('buildPropertyDirectionScanBundleWithRust 畸形束逐臂(条目形态/坐标越型)', () => {
  const okScanArm = (scan: unknown) => ({ ok: true as const, result: { scan } });

  const expectNullOn = async (scan: unknown): Promise<void> => {
    await withGate(() => okScanArm(scan), async () => {
      expect(await buildPropertyDirectionScanBundleWithRust('self.hp\n'), JSON.stringify(scan))
        .toBeNull();
    });
  };

  it('accesses 条目非对象:整面作废', async () => {
    await expectNullOn({ ...SAMPLE_SCAN, accesses: [null] });
    await expectNullOn({ ...SAMPLE_SCAN, accesses: ['stray'] });
  });

  it('initSites 条目非对象:整面作废', async () => {
    await expectNullOn({ ...SAMPLE_SCAN, initSites: [null] });
    await expectNullOn({ ...SAMPLE_SCAN, initSites: ['stray'] });
  });

  it('initSites 条目 name 合法但坐标缺/负:整面作废(不落 name 臂顶替)', async () => {
    await expectNullOn({ ...SAMPLE_SCAN, initSites: [{ name: 'spaceUType', character: 3 }] });
    await expectNullOn({ ...SAMPLE_SCAN, initSites: [{ name: 'spaceUType', line: -2, character: 3 }] });
    await expectNullOn({ ...SAMPLE_SCAN, initSites: [{ name: 'spaceUType', line: 1.5, character: 3 }] });
  });

  it('initCellDataKeys 条目非对象:整面作废', async () => {
    await expectNullOn({ ...SAMPLE_SCAN, initCellDataKeys: [null] });
    await expectNullOn({ ...SAMPLE_SCAN, initCellDataKeys: ['stray'] });
  });

  it('initCellDataKeys 条目缺 name/name 越型:整面作废(不落键臂顶替)', async () => {
    await expectNullOn({ ...SAMPLE_SCAN, initCellDataKeys: [{ key: 'hp' }] });
    await expectNullOn({ ...SAMPLE_SCAN, initCellDataKeys: [{ name: 'a b', key: 'hp' }] });
  });

  it('cellDataAccesses 条目非对象:整面作废', async () => {
    await expectNullOn({ ...SAMPLE_SCAN, cellDataAccesses: [null] });
    await expectNullOn({ ...SAMPLE_SCAN, cellDataAccesses: ['stray'] });
  });

  it('cellDataAccesses 条目键空/键越型:整面作废(键校验先于坐标校验)', async () => {
    await expectNullOn({
      ...SAMPLE_SCAN,
      cellDataAccesses: [{ line: 0, character: 0, length: 1, accessEnd: 2, key: '' }]
    });
    await expectNullOn({
      ...SAMPLE_SCAN,
      cellDataAccesses: [{ line: 0, character: 0, length: 1, accessEnd: 2, key: 'a"b' }]
    });
  });

  it('ok 应答但 result 无 scan 键:null(畸形,回本地扫描束)', async () => {
    await withGate(() => ({ ok: true as const, result: {} }), async () => {
      expect(await buildPropertyDirectionScanBundleWithRust('self.hp\n')).toBeNull();
    });
  });
});
