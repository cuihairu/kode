/**
 * Reproduces the F12 -> Alt+<- (close) -> F12 stall for equipInfo.getItemID() on a large project.
 * Run with: KODE_REPRO=1 node node_modules/vitest/vitest.mjs run tests/perf/navRoundTrip.repro.test.ts
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import { Position, Uri, makeTextDocument } from '../fake-vscode/core';
import { workspace as stubWorkspace } from '../fake-vscode/workspaceState';
import { PythonDefinitionProvider } from '../../src/languageProviders';
import { EntityMappingManager } from '../../src/entityMapping';
import { PythonClassIndex } from '../../src/backend/pythonClassIndex';
import { resetScanRootCache } from '../../src/scanRoots';
import { patternGlob } from '../helpers/findPattern';
import { clearRecentJumpLogs, getRecentJumpLogs, setJumpLogEnabled } from '../../src/navigationLog';
import { createLinkedCancellationToken, HOVER_ASYNC_BUDGET_MS_DEFAULT, raceWithBudget } from '../../src/hoverBudget';
import { CancellationTokenSource } from '../fake-vscode/core';

const OUT = path.join(os.tmpdir(), 'kode-nav-repro');
const FILES = Number(process.env.KODE_REPRO_FILES ?? '2000');
const ASSIGN_FILES = Number(process.env.KODE_REPRO_ASSIGN ?? '300');
const ROUNDS = 6;
const SLOW_MS = 1000;

const write = (root: string, rel: string, content: string): void => {
  const t = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(t), { recursive: true });
  fs.writeFileSync(t, content, 'utf8');
};

const walk = (dir: string, match: (n: string) => boolean, out: string[] = []): string[] => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { walk(full, match, out); }
    else if (match(e.name)) { out.push(full); }
  }
  return out;
};

const TRACED = ['loadFile', 'resetRoots', 'ensureScanned', 'ensureCompositionRoots',
  'stageRequestFiles', 'commitParsedFile', 'scheduleBackgroundScan', 'resolveMroMethodChains',
  'findEnclosingClass', 'ensureBufferFresh'];

type Stat = { calls: number; ms: number };

function buildFixture(root: string): void {
  write(root, 'scripts/entity_defs/Avatar.def', [
    '<root>', '  <Properties>', '    <equipPlusList>', '      <Type> ITEMINFO_LIST </Type>',
    '    </equipPlusList>', '  </Properties>', '</root>'].join('\n'));
  write(root, 'scripts/base/Avatar.py', [
    'class Avatar:', '    def onClientEnabled(self, entityCall):', '        pass', '',
    '    def useEquip(self, uuid):', '        equipInfo = self.equipPlusList.get(uuid)',
    '        equipInfo.getItemID()'].join('\n'));
  const itemTypes = [
    '  <ITEM_INFO>', '    FIXED_DICT', '    <Properties>',
    '      <uuid><Type> UINT64 </Type></uuid>', '      <itemId><Type> UINT32 </Type></itemId>',
    '    </Properties>', '    <implementedBy> ITEM_INFO_IMPL.item_inst </implementedBy>', '  </ITEM_INFO>',
    '  <ITEMINFO_LIST>', '    FIXED_DICT', '    <Properties>', '      <values>',
    '        <Type>', '          ARRAY <of> ITEM_INFO </of>', '        </Type>', '      </values>',
    '    </Properties>', '    <implementedBy> ITEM_INFO_LIST.item_info_list_inst </implementedBy>',
    '  </ITEMINFO_LIST>'].join('\n');
  const typesPath = path.join(root, 'scripts', 'entity_defs', 'types.xml');
  const existing = fs.existsSync(typesPath) ? fs.readFileSync(typesPath, 'utf8') : '<root>\n</root>';
  fs.writeFileSync(typesPath, existing.replace(/<\/root>\s*$/, `${itemTypes}\n</root>\n`), 'utf8');
  write(root, 'scripts/common/item_base.py', [
    'class TItemInfoBase:', '    def getItemID(self):', '        return self["itemId"]'].join('\n'));
  write(root, 'scripts/user_type/ITEM_INFO_IMPL.py', [
    'from common.item_base import TItemInfoBase', '', '',
    'class ITEM_INFO_PICKLER:', '    def createObjFromDict(self, dictData):', '        return TItemInfo(dictData)', '',
    '    def getDictFromObj(self, obj):', '        return obj.asDict()', '',
    '    def isSameType(self, obj):', '        return isinstance(obj, TItemInfo)', '', '',
    'class TItemInfo(TItemInfoBase, dict):', '    def asDict(self):', '        return dict(self)', '', '',
    'item_inst = ITEM_INFO_PICKLER()'].join('\n'));
  write(root, 'scripts/user_type/ITEM_INFO_LIST.py', [
    'class ITEM_INFO_LIST_PICKLER:', '    def createObjFromDict(self, dictData):',
    '        inst = TItemInfoList()', '        inst.createFromDict(dictData)', '        return inst', '',
    '    def getDictFromObj(self, obj):', '        return obj.asDict()', '',
    '    def isSameType(self, obj):', '        return isinstance(obj, TItemInfoList)', '', '',
    'class TItemInfoList(dict):', '    def asDict(self):', '        return {"values": list(self.values())}', '',
    '    def createFromDict(self, dictData):', '        for data in dictData["values"]:',
    '            self[data["uuid"]] = data', '        return self', '', '',
    'item_info_list_inst = ITEM_INFO_LIST_PICKLER()'].join('\n'));
  for (let i = 0; i < ASSIGN_FILES; i++) {
    write(root, `scripts/common/inst/Inst${i}.py`,
      `from user_type.ITEM_INFO_IMPL import ITEM_INFO_PICKLER\ng_inst${i} = ITEM_INFO_PICKLER()\n`);
  }
}

describe.skipIf(!process.env.KODE_REPRO)('nav round-trip repro', () => {
  it('equipInfo.getItemID(): F12 -> close -> F12 stays fast', async () => {
    execFileSync('node', [path.resolve(__dirname, '../../scripts/generate-perf-assets.mjs'),
      '--out', OUT, '--large-files', String(FILES), '--keep'], { stdio: 'inherit' });
    const root = path.join(OUT, 'large');
    buildFixture(root);

    resetScanRootCache();
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'ws0', index: 0 }];
    stubWorkspace.findFiles = (async (pattern: unknown) => {
      const glob = patternGlob(pattern);
      const named = /([A-Za-z_]+\.xml)$/.exec(glob);
      const ext = /\*\.(\w+)$/.exec(glob);
      const match = named ? (n: string) => n === named[1]
        : ext ? (n: string) => n.endsWith(`.${ext[1]}`) : null;
      return match ? walk(root, match).map(f => Uri.file(f)) : [];
    }) as never;

    setJumpLogEnabled(true);
    const manager = new EntityMappingManager({ subscriptions: [] } as never);
    const index = new PythonClassIndex();
    const provider = new PythonDefinitionProvider(manager, index);
    const t0 = performance.now();
    await manager.waitForInitialScan();
    await index.waitForInitialScan();
    console.log(`REPRO initialScan ${Math.round(performance.now() - t0)}ms files=${FILES}+${ASSIGN_FILES}`);

    const stats = new Map<string, Stat>();
    const slow: Array<{ name: string; ms: number }> = [];
    const anyIndex = index as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const name of TRACED) {
      const orig = anyIndex[name];
      if (typeof orig !== 'function') { console.log(`REPRO missing method ${name}`); continue; }
      anyIndex[name] = function (this: unknown, ...args: unknown[]) {
        const st = stats.get(name) ?? { calls: 0, ms: 0 };
        stats.set(name, st);
        st.calls++;
        const s = performance.now();
        const done = () => { const d = performance.now() - s; st.ms += d; slow.push({ name, ms: d }); };
        const r = orig.apply(this, args);
        if (r && typeof (r as Promise<unknown>).then === 'function') { return (r as Promise<unknown>).finally(done); }
        done();
        return r;
      };
    }

    const callerPath = path.join(root, 'scripts', 'base', 'Avatar.py');
    const callerText = fs.readFileSync(callerPath, 'utf8');
    const rows = callerText.split('\n');
    const line = rows.findIndex(l => l.includes('equipInfo.getItemID()'));
    const col = rows[line].indexOf('getItemID') + 'getItemID'.length;
    const health = () => (index as unknown as { getHealthSnapshot?: () => string }).getHealthSnapshot?.() ?? '';

    const durations: number[] = [];
    for (let round = 1; round <= ROUNDS; round++) {
      stats.clear(); slow.length = 0; clearRecentJumpLogs();
      const callerDoc = makeTextDocument(callerText, { fileName: callerPath, languageId: 'python', uri: Uri.file(callerPath), version: round } as never);
      const s = performance.now();
      const traced = await provider.provideDefinitionTraced(callerDoc, new Position(line, col));
      const f12 = performance.now() - s;
      const locs = Array.isArray(traced.location) ? traced.location : traced.location ? [traced.location] : [];
      const targets = locs.map(l => (l as { uri: { fsPath: string } }).uri.fsPath);
      for (const t of targets) {
        const doc = makeTextDocument(fs.readFileSync(t, 'utf8'), { fileName: t, languageId: 'python', uri: Uri.file(t) });
        index.onDocumentClosed(doc as never);
      }
      durations.push(f12);
      console.log(`REPRO round=${round} f12=${Math.round(f12)}ms targets=${targets.map(t => path.basename(t)).join(',') || 'NONE'}`);
      console.log(`  health ${health()}`);
      for (const [name, st] of [...stats].sort((a, b) => b[1].ms - a[1].ms)) {
        console.log(`  ${name} calls=${st.calls} total=${Math.round(st.ms)}ms`);
      }
      if (f12 > SLOW_MS || targets.length === 0) {
        console.log('  SLOWEST:', slow.sort((a, b) => b.ms - a.ms).slice(0, 5).map(x => `${x.name}=${Math.round(x.ms)}ms`).join(' '));
        console.log('  LAYERS:', JSON.stringify(traced.layers));
        for (const l of getRecentJumpLogs().slice(-40)) { console.log(`  LOG ${typeof l === 'string' ? l : JSON.stringify(l)}`); }
      }
      expect(targets.some(t => t.endsWith('item_base.py')), `round ${round} target`).toBe(true);
    }
    // BURST: user presses F12 repeatedly without waiting ("连续按多次就会卡").
    const BURST = Number(process.env.KODE_REPRO_BURST ?? '10');
    const burstWorst: number[] = [];
    const { MroChainCodeLensProvider } = await import('../../src/languageProviders/codeLens');
    const mroLens = new MroChainCodeLensProvider(index);
    const implPath = path.join(root, 'scripts', 'user_type', 'ITEM_INFO_IMPL.py');
    const lensDocs = [callerPath, implPath, path.join(root, 'scripts', 'common', 'item_base.py')];
    const lensPending: Array<Promise<unknown>> = [];
    for (const variant of ['sameVersion', 'closeInterleaved', 'bumpVersion', 'codeLensStorm'] as const) {
      stats.clear(); slow.length = 0; clearRecentJumpLogs();
      const sb = performance.now();
      const each: Array<Promise<number>> = [];
      for (let k = 0; k < BURST; k++) {
        const ver = variant === 'bumpVersion' ? 1000 + k : 999;
        const doc = makeTextDocument(callerText, { fileName: callerPath, languageId: 'python', uri: Uri.file(callerPath), version: ver } as never);
        if (variant === 'codeLensStorm') {
          for (const p of lensDocs) {
            const ld = makeTextDocument(fs.readFileSync(p, 'utf8'), { fileName: p, languageId: 'python', uri: Uri.file(p), version: 2000 + k } as never);
            const ls = performance.now();
            lensPending.push(Promise.resolve(mroLens.provideCodeLenses(ld as never)).then(() => {
              console.log(`  LENS ${path.basename(p)} #${k} ${Math.round(performance.now() - ls)}ms`);
            }));
          }
        }
        const st = performance.now();
        each.push(provider.provideDefinitionTraced(doc, new Position(line, col)).then(tr => {
          const locs = Array.isArray(tr.location) ? tr.location : tr.location ? [tr.location] : [];
          if (variant === 'closeInterleaved') {
            for (const l of locs) {
              const t = (l as { uri: { fsPath: string } }).uri.fsPath;
              index.onDocumentClosed(makeTextDocument(fs.readFileSync(t, 'utf8'), { fileName: t, languageId: 'python', uri: Uri.file(t) }) as never);
            }
          }
          return performance.now() - st;
        }));
        console.log(`  BURST ${variant} #${k} dispatched health ${health()}`);
        await new Promise(r => setTimeout(r, 15));
      }
      const ds = await Promise.all(each);
      const worst = Math.max(...ds);
      burstWorst.push(worst);
      console.log(`REPRO burst=${variant} n=${BURST} total=${Math.round(performance.now() - sb)}ms worst=${Math.round(worst)}ms each=${ds.map(Math.round).join(',')}`);
      console.log(`  health ${health()}`);
      for (const [name, st] of [...stats].sort((a, b) => b[1].ms - a[1].ms)) {
        console.log(`  ${name} calls=${st.calls} total=${Math.round(st.ms)}ms`);
      }
      if (worst > SLOW_MS) {
        console.log('  SLOWEST:', slow.sort((a, b) => b.ms - a.ms).slice(0, 8).map(x => `${x.name}=${Math.round(x.ms)}ms`).join(' '));
        for (const l of getRecentJumpLogs().slice(-60)) { console.log(`  LOG ${typeof l === 'string' ? l : JSON.stringify(l)}`); }
      }
    }
    // REAL-ENTRY: the actual F12 registration (languageServices.ts:409) wraps
    // provideDefinition in a 2500ms budget race and passes a linked token.
    // On a rapid F12 burst VS Code CANCELS the previous request. raceWithBudget
    // resolves null on cancel but never stops the underlying definition chain,
    // so each press leaves another chain running and enqueueing index work into
    // the single-concurrency scheduler. The old repro called the internal
    // provideDefinitionTraced with no token and never cancelled anything, which
    // is exactly why the burst always measured 6-9ms and never reproduced.
    const realEntry = async (doc: unknown, cts: CancellationTokenSource): Promise<{
      ms: number; locs: string[];
    }> => {
      const linked = createLinkedCancellationToken(cts.token as never);
      const st = performance.now();
      const work = provider.provideDefinition(doc as never, new Position(line, col) as never, linked.token as never);
      const result = await raceWithBudget('definition:request', work,
        HOVER_ASYNC_BUDGET_MS_DEFAULT, cts.token as never, linked.cancel);
      const arr = Array.isArray(result) ? result : result ? [result] : [];
      return {
        ms: performance.now() - st,
        locs: arr.map(l => (l as { uri: { fsPath: string } }).uri.fsPath)
      };
    };

    // cancelBurst: fire BURST F12s without waiting, cancelling the previous
    // token each time (VS Code behaviour), then one uncancelled probe F12 --
    // that probe is the "再次 F12 卡很久" the user reports.
    {
      stats.clear(); slow.length = 0; clearRecentJumpLogs();
      const sources: CancellationTokenSource[] = [];
      const dispatched: Array<Promise<{ ms: number; locs: string[] }>> = [];
      const sb = performance.now();
      for (let k = 0; k < BURST; k++) {
        if (k > 0) { sources[k - 1].cancel(); }
        const cts = new CancellationTokenSource();
        sources.push(cts);
        const doc = makeTextDocument(callerText, { fileName: callerPath, languageId: 'python', uri: Uri.file(callerPath), version: 3000 + k } as never);
        dispatched.push(realEntry(doc, cts));
        console.log(`  CANCEL #${k} dispatched health ${health()}`);
        await new Promise(r => setTimeout(r, 15));
      }
      const settled = await Promise.all(dispatched);
      const probeCts = new CancellationTokenSource();
      const probeDoc = makeTextDocument(callerText, { fileName: callerPath, languageId: 'python', uri: Uri.file(callerPath), version: 3999 } as never);
      const probe = await realEntry(probeDoc, probeCts);
      const total = Math.round(performance.now() - sb);
      console.log(`REPRO cancelBurst n=${BURST} total=${total}ms cancelled=${settled.map(s => Math.round(s.ms)).join(',')} PROBE=${Math.round(probe.ms)}ms`);
      console.log(`  health ${health()}`);
      for (const [name, st] of [...stats].sort((a, b) => b[1].ms - a[1].ms)) {
        console.log(`  ${name} calls=${st.calls} total=${Math.round(st.ms)}ms`);
      }
      if (probe.ms > SLOW_MS) {
        console.log('  SLOWEST:', slow.sort((a, b) => b.ms - a.ms).slice(0, 10).map(x => `${x.name}=${Math.round(x.ms)}ms`).join(' '));
        for (const l of getRecentJumpLogs().slice(-60)) { console.log(`  LOG ${typeof l === 'string' ? l : JSON.stringify(l)}`); }
      }
      burstWorst.push(probe.ms);
    }

    // dirtyClose serial round trips: F12 -> open target -> Alt+<- closes a
    // DIRTY target document. isDirty=true is the path that unindexes the file,
    // invalidates MRO, resets composition roots and books a close reload. The
    // old repro used isDirty=undefined, which hit the "clean close, keep index"
    // fast path and did nothing at all.
    {
      const dirtyDurations: number[] = [];
      const targetPath = path.join(root, 'scripts', 'common', 'item_base.py');
      for (let k = 0; k < BURST; k++) {
        const cts = new CancellationTokenSource();
        const doc = makeTextDocument(callerText, { fileName: callerPath, languageId: 'python', uri: Uri.file(callerPath), version: 4000 + k } as never);
        const r = await realEntry(doc, cts);
        const dirty = Object.assign(
          makeTextDocument(fs.readFileSync(targetPath, 'utf8'), { fileName: targetPath, languageId: 'python', uri: Uri.file(targetPath) } as never),
          { isDirty: true });
        index.onDocumentClosed(dirty as never);
        dirtyDurations.push(r.ms);
        console.log(`  DIRTY #${k} f12=${Math.round(r.ms)}ms health ${health()}`);
      }
      const worst = Math.max(...dirtyDurations);
      console.log(`REPRO dirtyClose n=${BURST} worst=${Math.round(worst)}ms each=${dirtyDurations.map(Math.round).join(',')}`);
      console.log(`  health ${health()}`);
      burstWorst.push(worst);
    }

    await Promise.all(lensPending);
    manager.dispose();
    fs.rmSync(OUT, { recursive: true, force: true });
    expect(Math.max(...durations.slice(1))).toBeLessThan(SLOW_MS);
    expect(Math.max(...burstWorst), 'burst worst').toBeLessThan(SLOW_MS);
  }, 900000);
});
