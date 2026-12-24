import { describe, expect, it } from 'vitest';
import type { KodeCoreGate } from '../src/backend/kodeCoreGate';
import { setKodeCoreShadowGate } from '../src/backend/kodeCoreShadowFaces';
import { inferSelfAttributeFlowFromRustBatch } from '../src/backend/selfAttributeFlowRust';

// selfAttributeFlowBatch (2026-12-24 perf report): the inlay path used to
// issue one full-document RPC per self.<attr> property; now one batched RPC
// per document. Contract = per-item single-face semantics (flow:null kept per
// item) + whole-face discard discipline (no gate / failure / length mismatch /
// any malformed item -> null back to the per-item face; partial adoption is
// forbidden).

const LINES = ['class A:', '    def m(self):', '        self.x = 1', '        y = self.x'];

const flowOf = (annotation: string | null) => ({
  types: annotation ? [annotation] : [],
  annotation,
  hasNone: false,
  narrowed: false
});

function gateReturning(result: unknown, ok = true): KodeCoreGate {
  return {
    runInRust: async () => ({ ok, result })
  } as unknown as KodeCoreGate;
}

describe('inferSelfAttributeFlowFromRustBatch(批量流类型契约)', () => {
  it('精确方法名 + params 闭包,flows 逐项直传(含 flow:null)', async () => {
    let calledMethod = '';
    let calledParams: unknown = null;
    const fakeGate = {
      runInRust: async (method: string, params: unknown) => {
        calledMethod = method;
        calledParams = params;
        return { ok: true, result: { flows: [flowOf('int'), null, flowOf('str')] } };
      }
    } as unknown as KodeCoreGate;
    setKodeCoreShadowGate(fakeGate);
    try {
      const items = [
        { queryLine: 3, attr: 'x' },
        { queryLine: 99, attr: 'x' },
        { queryLine: 2, attr: 'x' }
      ];
      const faces = await inferSelfAttributeFlowFromRustBatch(LINES, items, 'file:///a.py|9');
      expect(calledMethod).toBe('$/kode/python/selfAttributeFlowBatch');
      const params = calledParams as { lines: string[]; items: unknown[]; versionKey?: string };
      expect(params.lines).toEqual(LINES);
      expect(params.items).toEqual(items);
      expect(params.versionKey).toBe('file:///a.py|9');
      expect(faces).toEqual([flowOf('int'), null, flowOf('str')]);
    } finally {
      setKodeCoreShadowGate(null);
    }
  });

  it('versionKey 缺省不入 params;items 为空不发 RPC', async () => {
    let calledParams: unknown = null;
    let calls = 0;
    const fakeGate = {
      runInRust: async (_method: string, params: unknown) => {
        calls += 1;
        calledParams = params;
        return { ok: true, result: { flows: [flowOf('int')] } };
      }
    } as unknown as KodeCoreGate;
    setKodeCoreShadowGate(fakeGate);
    try {
      await inferSelfAttributeFlowFromRustBatch(LINES, [{ queryLine: 3, attr: 'x' }]);
      expect((calledParams as Record<string, unknown>).versionKey).toBeUndefined();
      const empty = await inferSelfAttributeFlowFromRustBatch(LINES, []);
      expect(empty).toBeNull();
      expect(calls).toBe(1);
    } finally {
      setKodeCoreShadowGate(null);
    }
  });

  it('无门 / RPC 失败 / flows 长度不符 → null 回逐项面', async () => {
    expect(await inferSelfAttributeFlowFromRustBatch(LINES, [{ queryLine: 3, attr: 'x' }])).toBeNull();
    setKodeCoreShadowGate(gateReturning({}, false));
    expect(await inferSelfAttributeFlowFromRustBatch(LINES, [{ queryLine: 3, attr: 'x' }])).toBeNull();
    setKodeCoreShadowGate(gateReturning({ flows: [] }));
    expect(await inferSelfAttributeFlowFromRustBatch(LINES, [{ queryLine: 3, attr: 'x' }])).toBeNull();
    setKodeCoreShadowGate(null);
  });

  it('任一 item 形状畸形 → 整面弃用(禁止部分采用)', async () => {
    setKodeCoreShadowGate(
      gateReturning({ flows: [flowOf('int'), { types: [1], annotation: 'int', hasNone: false, narrowed: false }] })
    );
    try {
      const faces = await inferSelfAttributeFlowFromRustBatch(LINES, [
        { queryLine: 3, attr: 'x' },
        { queryLine: 2, attr: 'x' }
      ]);
      expect(faces).toBeNull();
    } finally {
      setKodeCoreShadowGate(null);
    }
  });
});
