import * as parser from '../src/backend/pythonParser';
import { ConfigPublication } from '../src/backend/configSourceSnapshots';
import { declarationVersion } from '../src/backend/typeQueryService';
import { checkpointData, checkpointPath, saveCheckpoint, restoreCheckpoint, buildInferenceSnapshot } from '../src/backend/inferenceSnapshot';
import { expect, it, vi } from 'vitest';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DiagnosticScheduler, getDiagnosticScheduler } from '../src/backend/diagnosticScheduler';
import { BackgroundPool } from '../src/backend/hostResponsiveness';
import { GeneratedStubIndex } from '../src/backend/generatedStubIndex';
import { propertyScanForDocument } from '../src/backend/propertyDirectionRust';
import { invalidatePyreflyTypeQueries, markPyreflyTypeRoleReady, pyreflyTypeQueries, pyreflyTypeQueryVersion } from '../src/backend/pyreflyTypeFacts';
import { projectContext } from '../src/projectContext';
import { enrichConfigShadow, generatedStubSymbol, generatedStubPath, partitionGeneratedStubs } from '../src/backend/inferredEnrichment';
import type { TypeQueryKey } from '../src/backend/typeQueryKey';
import type { TypeFact } from '../src/backend/typeFact';

const key: TypeQueryKey = { workspaceRoot: '/a', assetsRoot: '/assets', process: 'base', moduleName: 'Hero', qualifiedSymbol: 'Hero.get' };
const fact: TypeFact = { type: { kind: 'named', name: 'int' }, evidence: [{ source: 'inference', version: 1 }] };
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
it('shares three slots across 16 independent diagnostic rules and the default rule', async () => {
  let peak = 0, active = 0, published = 0;
  const rules = [getDiagnosticScheduler(), ...Array.from({length:16}, () => new DiagnosticScheduler())];
  const doc = { uri: { toString: () => 'file:///a/base/Hero.py' }, version: 1 };
  for (const rule of rules) {
    rule.requestQueued(doc, { layer:'local', computeAsync:async () => {
      peak=Math.max(peak,++active); await turn(); active--; return [1];
    }, publish:()=>published++ });
    await rule.flushQueued();
  }
  await Promise.all(rules.map(r=>r.pendingComputations()));
  expect([peak,published]).toEqual([3,17]);
});
it('foreground work bypasses queued work and stale reads never publish', async () => {
  const pool=new BackgroundPool(()=>false,1);
  const queue:string[]=[];
  const idle=pool.run(turn);
  const jobs=['old','background','now'].map(name=>{
    const rule=new DiagnosticScheduler({pool});
    const doc={uri:{toString:()=>name},version:1};
    const options={layer:'local' as const, computeAsync:async()=>{queue.push(name);return [1];},publish:()=>queue.push('+'+name)};
    if(name==='now'){rule.request(doc,options);}else{rule.requestQueued(doc,options);void rule.flushQueued();}
    if(name==='old'){doc.version++;}
    return rule.pendingComputations();
  });
  await Promise.all([idle,...jobs]);
  expect(queue.filter(x=>!x.startsWith('+'))).toEqual(['now','background']);
  expect(queue).not.toContain('+old');
});
it('coalesces one lexical scan per live document and version', async () => {
  const doc={version:1,getText:vi.fn(()=> 'self.hp = 3')};
  await Promise.all([propertyScanForDocument(doc),propertyScanForDocument(doc,'inlay')]);
  expect(doc.getText).toHaveBeenCalledTimes(1);
  doc.version++;
  await propertyScanForDocument(doc);
  expect(doc.getText).toHaveBeenCalledTimes(2);
});
it('invalidates in-flight reads and edges in one workspace without clearing a second root',async()=>{
  const b={...key,workspaceRoot:'/b'};
  const dependency={...b,qualifiedSymbol:'Hero.price'};
  pyreflyTypeQueries.recordDependencies(b,[dependency]);
  pyreflyTypeQueries.write(b,1,fact);
  const old=pyreflyTypeQueries.query(key,1,async()=>fact);
  const g=invalidatePyreflyTypeQueries('/a');
  const current=invalidatePyreflyTypeQueries('/a');
  markPyreflyTypeRoleReady('/a','base',g);
  expect(pyreflyTypeQueryVersion('/a','base')).toBeNull();
  markPyreflyTypeRoleReady('/a','base',current);
  expect(pyreflyTypeQueryVersion('/a','base')).toBe(current);
  expect(await old).toBeNull();
  expect(pyreflyTypeQueries.read(b,1)).toEqual(fact);
  expect(pyreflyTypeQueries.dependentsOf(dependency)).toContainEqual(b);
});
it('coalesces 30 hint lookups and rejects deleted, older, renamed and evicted stubs',async()=>{
  const root=await fs.mkdtemp(join(tmpdir(),'kode-index-'));
  const source=join(root,'hero.py'), file=source+'i';
  const idx=new GeneratedStubIndex(1), notify=vi.fn();
  try{
    const text=Array.from({length:30},(_,i)=>'def f'+i+'() -> int: ...').join('\n');
    await fs.writeFile(source,text);await fs.writeFile(file,text);
    const reads = vi.spyOn(fs, 'readFile');
    const stats = vi.spyOn(fs, 'stat');
    const parses = vi.spyOn(parser, 'pythonStatements');
    for(let i=0;i<30;i++){idx.read(source,file,1,notify);}
    await idx.settled();
    for(let i=0;i<30;i++){expect(generatedStubSymbol(text,idx.read(source,file,1,notify)!,'f'+i,i)?.returnType).toBe('int');}
    expect(reads).toHaveBeenCalledTimes(1);
    expect(stats).toHaveBeenCalledTimes(4);
    expect(parses).toHaveBeenCalledTimes(1);
    reads.mockClear();
    stats.mockClear();
    parses.mockClear();
    for (let i = 0; i < 30; i++) {
      expect(generatedStubSymbol(text, idx.read(source, file, 1, notify)!, 'f' + i, i)?.returnType).toBe('int');
    }
    expect(reads).not.toHaveBeenCalled();
    expect(stats).not.toHaveBeenCalled();
    expect(parses).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    await fs.writeFile(file,'def f0() -> str: ...');
    idx.invalidate(file);idx.read(source,file,1,notify);await idx.settled();
    expect(idx.read(source,file,1,notify)).toContain('str');
    await fs.rename(file,file+'.old');idx.invalidate(file);
    expect(idx.read(source,file,1,notify)).toBeNull();
    await idx.settled();
    idx.read(source,file+'.old',2,notify);await idx.settled();
    await fs.utimes(file+'.old',new Date(0),new Date(0));
    idx.read(source,file+'.old',3,notify);await idx.settled();
    expect(notify).toHaveBeenCalledTimes(3);
  }finally{vi.restoreAllMocks();await fs.rm(root,{recursive:true,force:true});}
});
it('distinguishes ordinary, external and failed project probes without relying on folder order',()=>{
  const roots=['/plain','/game'];
  for(const order of [roots,[...roots].reverse()]){
    expect(order.map(root=>projectContext(root,r=>r==='/game',()=>'/external')).filter(c=>c.automatic).map(c=>c.root)).toEqual(['/game']);
  }
  expect(projectContext('/bad',()=>{throw Error();},r=>r)).toMatchObject({kind:'unknown',automatic:false});
});

it('restores exact fingerprints, expires corrupt snapshots and propagates configuration changes through cycles only in the importing role', async () => {
  const dir = await fs.mkdtemp(join(tmpdir(), 'r2-graph-'));
  try {
    const root = join(dir, 'scripts');
    const files = ['data/config/__init__.py', 'base/Item.py', 'base/Shop.py', 'cell/Item.py', 'cell/Shop.py'].map(f => join(root, f));
    const sources = [
      'def getItem(): return {"price": 1}',
      'from data.config import getItem\nimport Shop\ndef getPrice(): return getItem()["price"]',
      'from Item import getPrice\ndef buyItem(): return getPrice()',
      'def getPrice(): return 1',
      'import Item'
    ];
    await Promise.all(files.map(async (file, i) => {
      await fs.mkdir(join(file, '..'), { recursive: true });
      await fs.writeFile(file, sources[i]);
    }));
    const cold = await buildInferenceSnapshot(root, files, '3.11', new Map());
    const previous = JSON.parse(JSON.stringify(cold.snapshot));
    const location = checkpointPath(dir, root);
    const payload = checkpointData(cold.snapshot, cold.inputs);
    await saveCheckpoint(location, payload, () => false);
    expect(await restoreCheckpoint(location, root, '3.11')).toBeUndefined();
    await saveCheckpoint(location, payload, () => true);
    expect((await restoreCheckpoint(location, root, '3.11'))?.modules.size).toBe(5);
    expect(await restoreCheckpoint(location, root, '3.12')).toBeUndefined();
    await fs.writeFile(location, '{"data":');
    expect(await restoreCheckpoint(location, root, '3.11')).toBeUndefined();
    const hot = await buildInferenceSnapshot(root, files, '3.11', new Map(), previous);
    expect(hot.parsed).toBe(0);
    expect(hot.inputs).toEqual(cold.inputs);
    expect(hot.edges).toEqual(cold.edges);
    const changed = await buildInferenceSnapshot(root, files, '3.11', new Map([['data.config', 'price: str']]), previous);
    expect(changed.inputs.map((row, i) => row[1] !== cold.inputs[i][1])).toEqual([true, true, true, false, false]);
    for (const bad of [{ ...previous, format: 1 }, { ...previous, digest: '' }, { ...previous, rows: null }]) {
      expect((await buildInferenceSnapshot(root, files, '3.11', new Map(), bad)).parsed).toBe(5);
    }
    expect((await buildInferenceSnapshot(root, files, '3.12', new Map(), previous)).parsed).toBe(5);
    expect((await buildInferenceSnapshot(dir, files, '3.11', new Map(), previous)).parsed).toBe(5);
    await fs.writeFile(files[1], 'def getPrice(): return 2');
    const next = await buildInferenceSnapshot(root, files, '3.11', new Map(), previous);
    expect(next.parsed).toBe(1);
    expect(next.edges.get(files[1])?.size).toBe(0);
    const renamed = join(root, 'base', 'Other.py');
    await fs.rename(files[1], renamed);
    const last = await buildInferenceSnapshot(root, [...files.filter(f => f !== files[1]), renamed], '3.11', new Map(), next.snapshot);
    expect(last.edges.get(files[2])?.size).toBe(0);
    expect(last.edges.has(files[1])).toBe(false);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

it('fills implicit generic list returns without replacing explicit Any or a concrete schema', () => {
  const source = 'def items(x): return [x]\ndef raw(x) -> Any: return [x]\ndef rows(x): return [x]';
  const shadow = 'def items(x: int) -> Any: ...\ndef raw(x) -> Any: ...\ndef rows(x) -> list[Row]: ...';
  const inferred = 'def items(x: int) -> list[int]: ...\ndef raw(x) -> list[int]: ...\ndef rows(x) -> list[int]: ...';
  expect(enrichConfigShadow(shadow, source, inferred)).toBe(shadow.replace('Any', 'list[int]'));
});

it('uses the same exact declaration version as kode-mcp', () => {
  expect(declarationVersion('Avatar.def', 'types', 'alias')).toBe(5410106738316071);
});

it('joins concurrent preparation and diagnostics, retries failed and cancelled projections', async () => {
  const publication = new ConfigPublication();
  const write = vi.fn(async () => undefined);
  const run = () => publication.run('1', () => false, write);
  await Promise.all([run(), run()]);
  await run();
  expect(write).toHaveBeenCalledTimes(1);
  await publication.run('2', () => true, write);
  await expect(publication.run('2', () => false, async () => { throw new Error('worker'); })).rejects.toThrow('worker');
  await publication.run('2', () => false, write);
  expect(write).toHaveBeenCalledTimes(2);
});

it('separates the same module under two asset roots and keeps the single-root layout', () => {
  const root = join(tmpdir(), 'r2-test');
  const scripts = ['one_assets', 'two_assets'].map(name => join(root, name, 'scripts'));
  const paths = () => scripts.map(s => generatedStubPath(root, '.kbengine', join(s, 'base', 'Avatar.py')));
  partitionGeneratedStubs(root, scripts);
  const before = paths();
  expect(new Set(before).size).toBe(2);
  partitionGeneratedStubs(root, [...scripts].reverse());
  expect(paths()).toEqual(before);
  partitionGeneratedStubs(root, scripts.slice(0, 1));
  expect(paths()[0]).toBe(join(root, '.kbengine', 'stubs', 'generated', 'base', 'Avatar.pyi'));
});

it('admits a value-only save only with a proof for both mtimes and the current generation', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'r2-proof-'));
  try {
    const source = join(root, 'items.py');
    const file = source + 'i';
    await fs.writeFile(source, 'name = "changed"');
    await fs.writeFile(file, 'name: str');
    await fs.utimes(file, new Date(0), new Date(0));
    const index = new GeneratedStubIndex();
    const query = (version: number) => index.read(source, file, version, () => undefined);
    index.verifyReuse(file, 2, (await fs.stat(source)).mtimeMs, (await fs.stat(file)).mtimeMs);
    query(2);
    await index.settled();
    expect(query(2)).toBe('name: str');
    query(3);
    await index.settled();
    expect(query(3)).toBeNull();
    await index.settled();
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
