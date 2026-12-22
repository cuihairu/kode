import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEMO_ASSETS_ROOT } from './helpers/demoAssets';
import { afterEach, expect, it, vi } from 'vitest';
import { KodeCoreGate, type ShadowClientLike } from '../src/backend/kodeCoreGate';
import { setKodeCoreShadowGate } from '../src/backend/kodeCoreShadowFaces';
import { KBEngineDefinitionProvider } from '../src/languageProviders/navigation';
import { Location, Position, Range, Uri, makeTextDocument } from './helpers/vscodeStub';

afterEach(() => setKodeCoreShadowGate(null));

it('uses the warm demo Account method index without waiting on Rust', async () => {
  const request = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, 250)); return null; });
  setup(request);
  const fileName = join(DEMO_ASSETS_ROOT, 'scripts/entity_defs/Account.def');
  const filePath = join(DEMO_ASSETS_ROOT, 'scripts/base/Account.py');
  const text = readFileSync(fileName, 'utf8');
  const line = readFileSync(filePath, 'utf8').split(/\r?\n/).findIndex(s => s.includes('def reqCreateAvatar(')) + 1;
  const doc = makeTextDocument(text, { fileName, languageId: 'kbengine-def' });
  const provider = new KBEngineDefinitionProvider({
    getDefMethodLutHit: () => ({ status: 'hit', target: { filePath, line, character: 5 } })
  } as never);
  const result = await provider.provideDefinition(doc, doc.positionAt(text.indexOf('<reqCreateAvatar>') + 2));
  expect((result as Location).range.start.line).toBe(line - 1);
  expect(request).not.toHaveBeenCalled();
});

function setup(response: () => Promise<unknown>) {
  const client: ShadowClientLike = {
    start: async () => ({}), request: async () => response(), dispose: async () => undefined,
    openDocument: () => undefined, changeDocument: () => undefined, closeDocument: () => undefined,
  };
  const gate = new KodeCoreGate({ clientFactory: () => client });
  gate.setConfig({ backend: 'rust', serverPath: 'stub', shadowTimeoutMs: 500 });
  setKodeCoreShadowGate(gate);
  const provider = new KBEngineDefinitionProvider();
  const fallback = new Location(Uri.file('/workspace/legacy.py'), new Range(1, 0, 1, 2));
  const ts = vi.spyOn(provider as unknown as {
    provideDefinitionImpl: (...args: unknown[]) => unknown;
  }, 'provideDefinitionImpl').mockReturnValue(fallback);
  const document = makeTextDocument('<root/>', {
    fileName: '/workspace/scripts/entity_defs/Avatar.def', languageId: 'kbengine-def', version: 1,
  });
  return { provider, ts, document, fallback };
}

it('Rust success skips the entire TS computation', async () => {
  const { provider, ts, document } = setup(async () => ({
    uri: '/workspace/Avatar.def', range: { start: { line: 2, character: 0 }, end: { line: 2, character: 6 } },
  }));
  const result = await provider.provideDefinition(document, new Position(0, 1));
  expect((result as Location).uri.fsPath).toBe('/workspace/Avatar.def');
  expect(ts).not.toHaveBeenCalled();
});

it.each(['unsupported', 'failure'])('TS is computed once on Rust %s', async kind => {
  const { provider, ts, document, fallback } = setup(async () => {
    if (kind === 'failure') { throw new Error('server failed'); }
    return null;
  });
  expect(await provider.provideDefinition(document, new Position(0, 1))).toBe(fallback);
  expect(ts).toHaveBeenCalledTimes(1);
});

it('editing while Rust is pending discards the old location without computing TS for it', async () => {
  let finish!: (value: unknown) => void;
  const pending = new Promise(resolve => { finish = resolve; });
  const { provider, ts, document } = setup(() => pending);
  const result = provider.provideDefinition(document, new Position(0, 1));
  (document as { version: number }).version = 2;
  finish(null);
  expect(await result).toBeNull();
  expect(ts).not.toHaveBeenCalled();
});

// 2026-12-21 user report "entities.xml entries cannot F12 to their py implementation and
// def definition": on the service track entities.xml entries must resolve in TS first
// (def + py dual landing) — a Rust single-face landing must not short-circuit it. The Rust
// corpus face only knows the .def declaration; the py class is a Python-source fact; in the
// non-conventional layout the Rust face misses the whole chain (the reported broken face).
// Rust only backstops when both TS legs are empty.
const entitiesDocument = () => makeTextDocument('<root>\n  <Hero hasBase="true"/>\n</root>', {
  fileName: '/workspace/scripts/entities.xml', languageId: 'xml', version: 1,
});
const rustDefFace = {
  uri: '/workspace/entity_defs/Hero.def',
  range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
};

it('entities.xml 条目:TS def+py 双落点先于 Rust 命中返回(数组不被压扁)', async () => {
  const { provider, ts } = setup(async () => rustDefFace);
  const def = new Location(Uri.file('/workspace/entity_defs/Hero.def'), new Range(0, 0, 0, 0));
  const py = new Location(Uri.file('/workspace/scripts/base/Hero.py'), new Range(4, 0, 4, 0));
  ts.mockReturnValue([def, py]);

  const result = await provider.provideDefinition(entitiesDocument(), new Position(1, 6));

  expect(Array.isArray(result)).toBe(true);
  const locations = result as Location[];
  expect(locations).toHaveLength(2);
  expect(locations[0].uri.fsPath).toBe('/workspace/entity_defs/Hero.def');
  expect(locations[1].uri.fsPath).toBe('/workspace/scripts/base/Hero.py');
  expect(locations[1].range.start.line).toBe(4);
  // Entity arm returns on first hit: only this one TS call, no Rust, no fallback chain
  expect(ts).toHaveBeenCalledTimes(1);
});

it('entities.xml 条目两腿皆空 → 回落 Rust 单面(不硬造落点)', async () => {
  const { provider, ts } = setup(async () => rustDefFace);
  ts.mockReturnValue(null);

  const result = await provider.provideDefinition(entitiesDocument(), new Position(1, 6));

  expect((result as Location).uri.fsPath).toBe('/workspace/entity_defs/Hero.def');
  // The pre-Rust arm computes TS once (miss); Rust hit returns, the fallback chain does not recompute
  expect(ts).toHaveBeenCalledTimes(1);
});
