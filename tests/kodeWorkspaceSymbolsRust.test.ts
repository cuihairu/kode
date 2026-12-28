// RUST-139 批 4 接线(kode-server workspace/symbol def 符号前缀检索面)
// TS 侧钉子:①桥契约——serveWorkspaceSymbolsFromRust 的载荷 {query}、
// 回包 {symbols:[命中面]} 逐键校验(symbolName/kind 二值/section 可空/
// rootName/rootDefFile/defFile/line 正整数),任一畸形 → null 不部分采用;
// 检索面无文档上下文 → 零 mirrorDocument;空集 {symbols:[]} 是合法应答照返
// ([]≠失败回退)。②provider 切流——KBEngineWorkspaceSymbolProvider 消费
// 命中面直构 vscode.SymbolInformation(containerName=`root · 段`),Rust 面
// 不可用时回 TS searchDefSymbolsByPrefix 既有链(无门/serve 抛错皆回退)。
// 决策核真值由 crates/kode-server/tests/workspace_symbol_dispatch.rs
// LSP 级门禁钉 + workspace-symbols golden 双侧对拍(批 2 在案)。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KBEngineWorkspaceSymbolProvider } from '../src/languageProviders';
import { EntityMappingManager } from '../src/entityMapping';
import {
  interactiveCircuitState,
  serveWorkspaceSymbolsFromRust,
  setKodeCoreShadowGate,
  type WorkspaceSymbolHitFace
} from '../src/backend/kodeCoreShadowFaces';
import type { KodeCoreGate } from '../src/backend/kodeCoreGate';
import { SymbolKind } from './helpers/vscodeStub';

/** 桩 gate:serveInRust 按 scripted 回包;记录调用面供载荷断言。 */
const makeServingGate = (
  scripted: unknown,
  options?: { serving?: boolean; serveError?: boolean }
): {
  gate: KodeCoreGate;
  served: Array<{ method: string; params: Record<string, unknown> }>;
  mirrored: number;
} => {
  const served: Array<{ method: string; params: Record<string, unknown> }> = [];
  let mirrored = 0;
  const gate = {
    serveFromRust: () => options?.serving ?? true,
    mirrorDocument: async () => {
      mirrored += 1;
    },
    serveInRust: async (method: string, params: unknown) => {
      served.push({ method, params: params as Record<string, unknown> });
      if (options?.serveError) {
        throw new Error('rust serve failed');
      }
      return scripted;
    }
  } as unknown as KodeCoreGate;
  return { gate, served, mirrored };
};

const HIT: WorkspaceSymbolHitFace = {
  symbolName: 'onTalk',
  kind: 'method',
  section: 'CellMethods',
  rootName: 'Avatar',
  rootDefFile: '/tmp/ws/scripts/entity_defs/Avatar.def',
  defFile: '/tmp/ws/scripts/entity_defs/Avatar.def',
  line: 8
};

const PROPERTY_HIT: WorkspaceSymbolHitFace = {
  symbolName: 'hp',
  kind: 'property',
  section: null,
  rootName: 'Avatar',
  rootDefFile: '/tmp/ws/scripts/entity_defs/Avatar.def',
  defFile: '/tmp/ws/scripts/entity_defs/Avatar.def',
  line: 3
};

describe('serveWorkspaceSymbolsFromRust 桥契约', () => {
  afterEach(() => {
    setKodeCoreShadowGate(null);
  });

  it('ok:载荷 {query},回包命中面逐键校验,零镜像(检索无文档上下文)', async () => {
    const { gate, served, mirrored } = makeServingGate({ symbols: [PROPERTY_HIT, HIT] });
    setKodeCoreShadowGate(gate);
    const result = await serveWorkspaceSymbolsFromRust('on');
    expect(result).toEqual({ symbols: [PROPERTY_HIT, HIT], partial: false, readiness: null });
    expect(served).toHaveLength(1);
    expect(served[0].method).toBe('workspace/symbol');
    expect(served[0].params).toEqual({ query: 'on' });
    expect(mirrored).toBe(0);
  });

  it('空集 {symbols:[]} 是合法应答照返([]≠失败回退)', async () => {
    setKodeCoreShadowGate(makeServingGate({ symbols: [] }).gate);
    expect(await serveWorkspaceSymbolsFromRust('zzz')).toEqual({
      symbols: [],
      partial: false,
      readiness: null
    });
  });

  it('无门/门关 → null 且零请求', async () => {
    setKodeCoreShadowGate(null);
    expect(await serveWorkspaceSymbolsFromRust('on')).toBeNull();
    const off = makeServingGate({ symbols: [HIT] }, { serving: false });
    setKodeCoreShadowGate(off.gate);
    expect(await serveWorkspaceSymbolsFromRust('on')).toBeNull();
    expect(off.served).toEqual([]);
  });

  it('取消位先判 → null 且零请求', async () => {
    setKodeCoreShadowGate(makeServingGate({ symbols: [HIT] }).gate);
    expect(await serveWorkspaceSymbolsFromRust('on', () => true)).toBeNull();
  });

  it('serve 抛错 → null(调用方回 TS 既有实现)', async () => {
    setKodeCoreShadowGate(makeServingGate({ symbols: [HIT] }, { serveError: true }).gate);
    expect(await serveWorkspaceSymbolsFromRust('on')).toBeNull();
  });

  it('应答畸形(symbols 缺键/非数组/命中面任一键坏)→ 整面作废', async () => {
    const badCases: unknown[] = [
      {},
      { symbols: 'nope' },
      { symbols: null },
      { symbols: ['face'] },
      { symbols: [{ ...HIT, symbolName: 42 }] },
      { symbols: [{ ...HIT, kind: 'both' }] },
      { symbols: [{ ...HIT, section: 7 }] },
      { symbols: [{ ...HIT, rootName: undefined }] },
      { symbols: [{ ...HIT, defFile: null }] },
      { symbols: [{ ...HIT, line: 0 }] },
      { symbols: [{ ...HIT, line: 8.5 }] },
      { symbols: [{ ...HIT, rootDefFile: 3 }] },
      { symbols: [{ ...PROPERTY_HIT, kind: 'method', section: undefined }] }
    ];
    for (const bad of badCases) {
      setKodeCoreShadowGate(makeServingGate(bad).gate);
      expect(await serveWorkspaceSymbolsFromRust('on')).toBeNull();
      setKodeCoreShadowGate(null);
    }
  });

  it('应答 null → null 透传(调用方回 TS 链同判)', async () => {
    setKodeCoreShadowGate(makeServingGate(null).gate);
    expect(await serveWorkspaceSymbolsFromRust('on')).toBeNull();
  });

  // IDXRECON-17 (P1): the readiness face of an answer. partial means "not found yet",
  // never "not in the project", so it must reach the caller verbatim rather than be
  describe('readiness face (IDXRECON-17)', () => {
    const READY = {
      state: 'ready',
      missing: [],
      reason: null,
      authoritative: true,
      budget: { maxRequests: 16, budgetMs: 30000 }
    };
    const PARTIAL = {
      state: 'partial',
      missing: ['python-index'],
      reason: null,
      authoritative: false,
      budget: { maxRequests: 16, budgetMs: 30000 }
    };

    it('authoritative answer -> partial:false, readiness carried through verbatim', async () => {
      setKodeCoreShadowGate(makeServingGate({ symbols: [HIT], readiness: READY }).gate);
      expect(await serveWorkspaceSymbolsFromRust('on')).toEqual({
        symbols: [HIT],
        partial: false,
        readiness: READY
      });
    });

    it('catching-up answer -> partial:true, symbols still carried (partial is not empty)', async () => {
      setKodeCoreShadowGate(
        makeServingGate({ symbols: [], readiness: PARTIAL }).gate
      );
      expect(await serveWorkspaceSymbolsFromRust('zz')).toEqual({
        symbols: [],
        partial: true,
        readiness: PARTIAL
      });
      setKodeCoreShadowGate(
        makeServingGate({ symbols: [HIT], readiness: PARTIAL }).gate
      );
      expect(await serveWorkspaceSymbolsFromRust('on')).toEqual({
        symbols: [HIT],
        partial: true,
        readiness: PARTIAL
      });
    });

    it('no readiness (older build) -> partial:false, the pre-P1 contract', async () => {
      setKodeCoreShadowGate(makeServingGate({ symbols: [HIT] }).gate);
      expect(await serveWorkspaceSymbolsFromRust('on')).toEqual({
        symbols: [HIT],
        partial: false,
        readiness: null
      });
    });

    it('malformed readiness -> the whole answer is discarded (the honesty signal cannot be guessed)', async () => {
      const badReadiness: unknown[] = [
        'partial',
        42,
        {},
        { ...PARTIAL, state: 7 },
        { ...PARTIAL, missing: 'python-index' },
        { ...PARTIAL, missing: [7] },
        { ...PARTIAL, reason: 42 },
        { ...PARTIAL, authoritative: 'no' },
        { ...PARTIAL, budget: 7 },
        { ...PARTIAL, budget: { maxRequests: 'x', budgetMs: 1 } },
        { ...PARTIAL, budget: { maxRequests: 16 } }
      ];
      for (const bad of badReadiness) {
        setKodeCoreShadowGate(
          makeServingGate({ symbols: [HIT], readiness: bad }).gate
        );
        expect(await serveWorkspaceSymbolsFromRust('on')).toBeNull();
        setKodeCoreShadowGate(null);
      }
    });
  });
});

describe('workspaceSymbol provider 切流', () => {
  afterEach(() => {
    vi.useRealTimers();
    setKodeCoreShadowGate(null);
  });

  const managerOf = (hits: unknown[]): EntityMappingManager =>
    ({
      searchDefSymbolsByPrefix: (prefix: string) => {
        void prefix;
        return hits;
      }
    }) as unknown as EntityMappingManager;

  it('Rust 命中 → SymbolInformation 直构(containerName root · 段),零 manager 请求', async () => {
    const provider = new KBEngineWorkspaceSymbolProvider(managerOf([]));
    setKodeCoreShadowGate(makeServingGate({ symbols: [PROPERTY_HIT, HIT] }).gate);
    const symbols = await provider.provideWorkspaceSymbols('on');
    expect(symbols).not.toBeNull();
    expect(symbols).toHaveLength(2);
    const [property, method] = symbols!;
    expect(property.name).toBe('hp');
    expect(property.kind).toBe(SymbolKind.Field);
    expect(property.containerName).toBe('Avatar');
    expect(method.name).toBe('onTalk');
    expect(method.kind).toBe(SymbolKind.Method);
    expect(method.containerName).toBe('Avatar · CellMethods');
    expect(property.location).toBeDefined();
    expect(method.location).toBeDefined();
  });

  it('Rust 空集 → 空数组(不是回退:manager 零请求)', async () => {
    const provider = new KBEngineWorkspaceSymbolProvider(managerOf([
      { symbolName: 'hp', kind: 'property', rootName: 'Avatar', defFile: '/a.def', line: 3 }
    ]));
    setKodeCoreShadowGate(makeServingGate({ symbols: [] }).gate);
    expect(await provider.provideWorkspaceSymbols('zzz')).toEqual([]);
  });

  // IDXRECON-17 (P1): a partial empty set is "not found yet", not "not in the project".
  // vscode's WorkspaceSymbolProvider has no partial channel, and an empty quick-pick entry
  // list is indistinguishable from a real miss, so such an answer falls back to the resident
  // TS index chain, which is independent of the rust ingest queue and can answer the same
  const PARTIAL_READINESS = {
    state: 'partial',
    missing: ['python-index'],
    reason: null,
    authoritative: false,
    budget: { maxRequests: 16, budgetMs: 30000 }
  };
  const READY_READINESS = { ...PARTIAL_READINESS, state: 'ready', missing: [], authoritative: true };

  const TS_HP = {
    symbolName: 'hp',
    kind: 'property',
    rootName: 'Avatar',
    rootDefFile: '/a.def',
    defFile: '/a.def',
    line: 3
  };

  it('rust partial empty set -> fall back to the TS index ("not found yet" is not "absent")', async () => {
    let managerCalls = 0;
    const provider = new KBEngineWorkspaceSymbolProvider({
      searchDefSymbolsByPrefix: (prefix: string) => {
        managerCalls += 1;
        return prefix === 'hp' ? [TS_HP] : [];
      }
    } as unknown as EntityMappingManager);
    setKodeCoreShadowGate(
      makeServingGate({ symbols: [], readiness: PARTIAL_READINESS }).gate
    );
    const symbols = await provider.provideWorkspaceSymbols('hp');
    expect(managerCalls).toBe(1);
    expect(symbols).not.toBeNull();
    expect(symbols!).toHaveLength(1);
    expect(symbols![0].name).toBe('hp');
  });

  it('rust authoritative empty set -> no fallback (a ready empty set really means absent)', async () => {
    let managerCalls = 0;
    const provider = new KBEngineWorkspaceSymbolProvider({
      searchDefSymbolsByPrefix: () => {
        managerCalls += 1;
        return [TS_HP];
      }
    } as unknown as EntityMappingManager);
    setKodeCoreShadowGate(
      makeServingGate({ symbols: [], readiness: READY_READINESS }).gate
    );
    expect(await provider.provideWorkspaceSymbols('zzz')).toEqual([]);
    expect(managerCalls).toBe(0);
  });

  it('rust partial but non-empty -> the rust hits are used (real hits are not thrown away)', async () => {
    let managerCalls = 0;
    const provider = new KBEngineWorkspaceSymbolProvider({
      searchDefSymbolsByPrefix: () => {
        managerCalls += 1;
        return [];
      }
    } as unknown as EntityMappingManager);
    setKodeCoreShadowGate(
      makeServingGate({ symbols: [HIT], readiness: PARTIAL_READINESS }).gate
    );
    const symbols = await provider.provideWorkspaceSymbols('on');
    expect(managerCalls).toBe(0);
    expect(symbols!).toHaveLength(1);
    expect(symbols![0].name).toBe('onTalk');
  });

  it('serve 抛错 → 回 TS searchDefSymbolsByPrefix 既有链(同构直构)', async () => {
    const provider = new KBEngineWorkspaceSymbolProvider(managerOf([
      {
        symbolName: 'onTalk',
        kind: 'method',
        section: 'CellMethods',
        rootName: 'Avatar',
        rootDefFile: '/tmp/ws/scripts/entity_defs/Avatar.def',
        defFile: '/tmp/ws/scripts/entity_defs/Avatar.def',
        line: 8
      }
    ]));
    setKodeCoreShadowGate(makeServingGate({ symbols: [HIT] }, { serveError: true }).gate);
    const symbols = await provider.provideWorkspaceSymbols('on');
    expect(symbols).not.toBeNull();
    expect(symbols).toHaveLength(1);
    expect(symbols![0].name).toBe('onTalk');
    expect(symbols![0].containerName).toBe('Avatar · CellMethods');
  });

  it('无门 → 回 TS 既有链(行为与既有用例同链)', async () => {
    const provider = new KBEngineWorkspaceSymbolProvider(managerOf([
      {
        symbolName: 'hp',
        kind: 'property',
        rootName: 'Avatar',
        rootDefFile: '/tmp/ws/scripts/entity_defs/Avatar.def',
        defFile: '/tmp/ws/scripts/entity_defs/Avatar.def',
        line: 3
      }
    ]));
    setKodeCoreShadowGate(null);
    const symbols = await provider.provideWorkspaceSymbols('hp');
    expect(symbols).not.toBeNull();
    expect(symbols![0].containerName).toBe('Avatar');
    expect(symbols![0].kind).toBe(SymbolKind.Field);
  });

  it('取消位 → null 且零请求(入口闸,原有门)', async () => {
    const { gate, served } = makeServingGate({ symbols: [HIT] });
    setKodeCoreShadowGate(gate);
    const provider = new KBEngineWorkspaceSymbolProvider(managerOf([]));
    expect(
      await provider.provideWorkspaceSymbols('on', { isCancellationRequested: true })
    ).toBeNull();
    expect(served).toEqual([]);
  });

  // Nightly run 47265503893 red at the provider face: the circuit tripped by an
  // earlier serveError stub stayed open after a fresh gate swap, because
  // setKodeCoreShadowGate keyed the circuit reset on Date.now() — every swap
  // landing inside one wall-clock millisecond shared a generation and the reset
  // was suppressed, so the provider fell back to an empty TS manager. Freeze
  // the clock to make the same-ms swaps deterministic; every swap must reset.
  it('同毫秒连续换门 → 熔断器必随新门复位(夜航 47265503893 判例)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1700000000000);
    setKodeCoreShadowGate(makeServingGate({ symbols: [HIT] }).gate);
    expect(await serveWorkspaceSymbolsFromRust('on')).toEqual({
      symbols: [HIT],
      partial: false,
      readiness: null
    });
    // serveError stub: its rejection handler runs before the race settles, so
    // the hard trip lands while settled is still false.
    setKodeCoreShadowGate(makeServingGate({ symbols: [HIT] }, { serveError: true }).gate);
    expect(await serveWorkspaceSymbolsFromRust('on')).toBeNull();
    expect(interactiveCircuitState().open).toBe(true);
    // Malformed answer, still inside the same frozen millisecond.
    setKodeCoreShadowGate(makeServingGate({ symbols: 'nope' }).gate);
    expect(await serveWorkspaceSymbolsFromRust('on')).toBeNull();
    // Teardown + fresh serving gate, all inside the same frozen millisecond:
    // every swap must reset the circuit so the new gate gets a clean window.
    setKodeCoreShadowGate(null);
    const provider = new KBEngineWorkspaceSymbolProvider(managerOf([]));
    setKodeCoreShadowGate(makeServingGate({ symbols: [PROPERTY_HIT, HIT] }).gate);
    expect(interactiveCircuitState().open).toBe(false);
    const symbols = await provider.provideWorkspaceSymbols('on');
    expect(symbols).toHaveLength(2);
    expect(symbols![0].name).toBe('hp');
    expect(symbols![1].name).toBe('onTalk');
  });
});
