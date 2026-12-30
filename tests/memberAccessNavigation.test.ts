import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Position } from './fake-vscode/core';
import { EntityMappingManager } from '../src/entityMapping';
import {
  PythonDefinitionProvider,
  setPythonMroJumpEnabled
} from '../src/languageProviders';
import { PythonClassIndex } from '../src/backend/pythonClassIndex';
import { patternGlob } from './helpers/findPattern';
import { getPythonMemberAccessAtPosition } from '../src/backend/pythonLanguageUtils';
import { makeTextDocument } from './helpers/vscodeStub';
import { resetScanRootCache } from '../src/scanRoots';
import { workspace as stubWorkspace } from './fake-vscode/workspaceState';
import { Uri } from './helpers/vscodeStub';
import { clearRecentJumpLogs, getRecentJumpLogs, setJumpLogEnabled } from '../src/navigationLog';

// 批158(用户令 2026-10-26):非 self 接收者成员调用 avatar.SendErrorInfo(...)
// 可精确跳转 —— member-access 层;全项目 def walk 改共享倒排索引(一次建,
// 多名共享,不再每方法名全盘重走)。

const p = (root: string, ...segments: string[]) => path.join(root, ...segments);

const write = (root: string, relative: string, content: string): void => {
  const target = p(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
};

const originalFindFiles = stubWorkspace.findFiles;

let root = '';

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-member-access-'));
  resetScanRootCache();
  stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'workspace', index: 0 }];
  stubWorkspace.findFiles = (async (raw?: unknown) => {
    const glob = patternGlob(raw);
    const out: Array<ReturnType<typeof Uri.file>> = [];
    const ext = glob.includes('*.def')
      ? '.def'
      : glob.includes('*.py')
        ? '.py'
        : null;
    if (!ext) {
      return out;
    }
    const walk = (dir: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.name.endsWith(ext)) {
          out.push(Uri.file(full));
        }
      }
    };
    walk(root);
    return out;
  }) as unknown as typeof stubWorkspace.findFiles;

  // 实体 Avatar:def 里声明 SendErrorInfo(BaseMethods)——用户报障的同形最小集
  write(root, 'scripts/entity_defs/Avatar.def', [
    '<root>',
    '  <Properties>',
    '    <equipPlusList>',
    '      <Type> ITEMINFO_LIST </Type>',
    '    </equipPlusList>',
    '  </Properties>',
    '  <BaseMethods>',
    '    <SendErrorInfo>',
    '      <Arg> STRING </Arg>',
    '      <Arg> UINT8 </Arg>',
    '    </SendErrorInfo>',
    '  </BaseMethods>',
    '</root>'
  ].join('\n'));

  write(root, 'scripts/base/Avatar.py', [
    'class Avatar:',
    '    def onClientEnabled(self, entityCall):',
    '        pass',
    '',
    '    def useEquip(self, uuid):',
    '        equipInfo = self.equipPlusList.get(uuid)',
    '        equipInfo.getItemID()'
  ].join('\n'));

  write(root, 'scripts/entity_defs/types.xml', [
    '<root>',
    '  <ITEM_INFO>',
    '    FIXED_DICT',
    '    <Properties>',
    '      <uuid><Type> UINT64 </Type></uuid>',
    '      <itemId><Type> UINT32 </Type></itemId>',
    '    </Properties>',
    '    <implementedBy> ITEM_INFO_IMPL.item_inst </implementedBy>',
    '  </ITEM_INFO>',
    '  <ITEMINFO_LIST>',
    '    FIXED_DICT',
    '    <Properties>',
    '      <values>',
    '        <Type>',
    '          ARRAY <of> ITEM_INFO </of>',
    '        </Type>',
    '      </values>',
    '    </Properties>',
    '    <implementedBy> ITEM_INFO_LIST.item_info_list_inst </implementedBy>',
    '  </ITEMINFO_LIST>',
    '</root>'
  ].join('\n'));

  write(root, 'scripts/common/item_base.py', [
    'class TItemInfoBase:',
    '    def getItemID(self):',
    '        return self["itemId"]'
  ].join('\n'));

  write(root, 'scripts/user_type/ITEM_INFO_IMPL.py', [
    'from common.item_base import TItemInfoBase',
    '',
    '',
    'class ITEM_INFO_PICKLER:',
    '    def createObjFromDict(self, dictData):',
    '        return TItemInfo(dictData)',
    '',
    '    def getDictFromObj(self, obj):',
    '        return obj.asDict()',
    '',
    '    def isSameType(self, obj):',
    '        return isinstance(obj, TItemInfo)',
    '',
    '',
    'class TItemInfo(TItemInfoBase, dict):',
    '    def asDict(self):',
    '        return dict(self)',
    '',
    '',
    'item_inst = ITEM_INFO_PICKLER()'
  ].join('\n'));

  write(root, 'scripts/user_type/ITEM_INFO_LIST.py', [
    'class ITEM_INFO_LIST_PICKLER:',
    '    def createObjFromDict(self, dictData):',
    '        inst = TItemInfoList()',
    '        inst.createFromDict(dictData)',
    '        return inst',
    '',
    '    def getDictFromObj(self, obj):',
    '        return obj.asDict()',
    '',
    '    def isSameType(self, obj):',
    '        return isinstance(obj, TItemInfoList)',
    '',
    '',
    'class TItemInfoList(dict):',
    '    def asDict(self):',
    '        return {"values": list(self.values())}',
    '',
    '    def createFromDict(self, dictData):',
    '        for data in dictData["values"]:',
    '            self[data["uuid"]] = data',
    '        return self',
    '',
    '',
    'item_info_list_inst = ITEM_INFO_LIST_PICKLER()'
  ].join('\n'));

  // 调用点:非 self 接收者(用户报障形态)
  write(root, 'scripts/cell/Monster.py', [
    'class Monster:',
    '    def onEnter(self, avatar):',
    '        avatar.SendErrorInfo("hp low", 1)'
  ].join('\n'));

  // 倒排索引口径:同文件多方法各自入桶(旧实现 break 等价语义)
  write(root, 'scripts/common/multi.py', [
    'class Multi:',
    '    def alpha(self):',
    '        pass',
    '',
    '    def beta(self):',
    '        pass'
  ].join('\n'));
});

afterAll(() => {
  stubWorkspace.findFiles = originalFindFiles;
  fs.rmSync(root, { recursive: true, force: true });
});

const charOf = (lineText: string, needle: string): number =>
  lineText.indexOf(needle) + needle.length;

describe('批158 member-access 层', () => {
  it('avatar.SendErrorInfo 精确跳到 Avatar.def 的声明行(小驼峰→帕斯卡变体)', async () => {
    const manager = new EntityMappingManager({ subscriptions: [] } as never);
    const provider = new PythonDefinitionProvider(manager);
    const file = p(root, 'scripts/cell/Monster.py');
    const text = fs.readFileSync(file, 'utf8');
    const document = makeTextDocument(text, { fileName: file, languageId: 'python' });
    const line = text.split('\n').findIndex(l => l.includes('avatar.SendErrorInfo'));
    const character = charOf(text.split('\n')[line], 'SendErrorInfo');

    const traced = await provider.provideDefinitionTraced(document, new Position(line, character));
    expect(traced.location).not.toBeNull();
    const location = Array.isArray(traced.location) ? traced.location[0]! : traced.location;
    expect(location.uri.fsPath.replace(/\\/g, '/')).toContain('Avatar.def');
    expect(traced.layers[0]).toMatchObject({ layer: 'member-access', status: 'hit' });
  });

  it('equipInfo.getItemID() 沿继承链跳到 runtime dict 元素类父类的方法', async () => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'workspace', index: 0 }];
    resetScanRootCache();
    const manager = new EntityMappingManager({ subscriptions: [] } as never);
    const provider = new PythonDefinitionProvider(manager, new PythonClassIndex());
    const file = p(root, 'scripts/base/Avatar.py');
    const text = fs.readFileSync(file, 'utf8');
    const document = makeTextDocument(text, { fileName: file, languageId: 'python' });
    const line = text.split('\n').findIndex(l => l.includes('equipInfo.getItemID()'));
    const character = charOf(text.split('\n')[line], 'getItemID');

    const traced = await provider.provideDefinitionTraced(document, new Position(line, character));
    expect(traced.location, JSON.stringify(traced.layers)).not.toBeNull();
    const location = Array.isArray(traced.location) ? traced.location[0]! : traced.location;
    expect(location.uri.fsPath.replace(/\\/g, '/')).toContain('item_base.py');
    expect(traced.layers.find(layer => layer.layer === 'local-runtime-dict-value'))
      .toMatchObject({ status: 'hit' });
  });

  it.each([false, true])('Alt+← 返回后再次点击 equipInfo.getItemID() 仍可跳转 (dirty=%s)', async (dirty) => {
    stubWorkspace.workspaceFolders = [{ uri: Uri.file(root), name: 'workspace', index: 0 }];
    resetScanRootCache();
    const manager = new EntityMappingManager({ subscriptions: [] } as never);
    const index = new PythonClassIndex();
    const provider = new PythonDefinitionProvider(manager, index);
    const file = p(root, 'scripts/base/Avatar.py');
    const text = fs.readFileSync(file, 'utf8');
    const line = text.split('\n').findIndex(l => l.includes('equipInfo.getItemID()'));
    const character = charOf(text.split('\n')[line], 'getItemID');
    const position = new Position(line, character);

    const firstDoc = makeTextDocument(text, { fileName: file, languageId: 'python', version: 1 });
    const first = await provider.provideDefinitionTraced(firstDoc, position);
    expect(first.location, JSON.stringify(first.layers)).not.toBeNull();
    const firstLocation = Array.isArray(first.location) ? first.location[0]! : first.location;

    // Alt+← from the Python definition preview: the target preview document closes,
    // then the source document is reopened with the same path/version.
    const targetPath = firstLocation.uri.fsPath;
    const targetDoc = makeTextDocument(fs.readFileSync(targetPath, 'utf8'), {
      fileName: targetPath, languageId: 'python', version: 1
    });
    (targetDoc as unknown as { isDirty: boolean }).isDirty = dirty;
    index.onDocumentClosed(targetDoc);
    (firstDoc as unknown as { isDirty: boolean }).isDirty = dirty;
    index.onDocumentClosed(firstDoc);
    const reopenedDoc = makeTextDocument(text, { fileName: file, languageId: 'python', version: 1 });

    const second = await provider.provideDefinitionTraced(reopenedDoc, position);
    expect(second.location, JSON.stringify(second.layers)).not.toBeNull();
    expect(second.layers.find(layer => layer.layer === 'local-runtime-dict-value'))
      .toMatchObject({ status: 'hit' });
  });

  it('无同名实体/类时不误跳(member-access miss,location null)', async () => {
    const manager = new EntityMappingManager({ subscriptions: [] } as never);
    const provider = new PythonDefinitionProvider(manager);
    const file = p(root, 'scripts/cell/Monster.py');
    const text = [
      'class Monster:',
      '    def onTick(self, stranger):',
      '        stranger.NotAnythingHere(1)'
    ].join('\n');
    const document = makeTextDocument(text, { fileName: file, languageId: 'python' });
    const line = text.split('\n').findIndex(l => l.includes('stranger.NotAnythingHere'));
    const character = charOf(text.split('\n')[line], 'NotAnythingHere');

    const traced = await provider.provideDefinitionTraced(document, new Position(line, character));
    expect(traced.location).toBeNull();
    expect(traced.layers[0]).toMatchObject({ layer: 'member-access', status: 'miss' });
  });

  it('self. 访问不走 member-access 层(self 管线优先,层序不变)', async () => {
    const manager = new EntityMappingManager({ subscriptions: [] } as never);
    const provider = new PythonDefinitionProvider(manager);
    const file = p(root, 'scripts/base/Avatar.py');
    const text = fs.readFileSync(file, 'utf8');
    const text2 = text + '\n    def probe(self):\n        self.onClientEnabled(None)\n';
    const document2 = makeTextDocument(text2, { fileName: file, languageId: 'python' });
    const line2 = text2.split('\n').findIndex(l => l.includes('self.onClientEnabled'));
    const character = charOf(text2.split('\n')[line2], 'onClientEnabled');

    const traced = await provider.provideDefinitionTraced(document2, new Position(line2, character));
    const memberLayer = traced.layers.find(l => l.layer === 'member-access');
    expect(memberLayer).toBeUndefined();
  });
});

describe('批158 解析器形态(getPythonMemberAccessAtPosition)', () => {
  it('只认调用形:方法名后必须紧跟 (', () => {
    expect(getPythonMemberAccessAtPosition('avatar.SendErrorInfo("x", 1)', 10)).toMatchObject({
      receiverName: 'avatar',
      memberName: 'SendErrorInfo'
    });
    expect(getPythonMemberAccessAtPosition('callback = avatar.onSpawned', 20)).toBeNull();
    expect(getPythonMemberAccessAtPosition('self.SendErrorInfo("x")', 10)).toBeNull();
  });
});

describe('批158 共享倒排索引(每方法名首声明口径)', () => {
  it('同文件多方法各自入桶,第二方法名查询不再全盘重走', async () => {
    const manager = new EntityMappingManager({ subscriptions: [] } as never);
    manager.ensureStartup();
    const first = await manager.resolveMethodImplementationGlobally('alpha');
    const second = await manager.resolveMethodImplementationGlobally('beta');
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first!.filePath.replace(/\\/g, '/')).toContain('multi.py');
    expect(second!.filePath.replace(/\\/g, '/')).toContain('multi.py');
    expect(second!.line).toBeGreaterThan(first!.line);
  });

  setPythonMroJumpEnabled(true);
  it('倒排索引与形参闸门兼容(declaredArgTypes 过滤仍生效)', async () => {
    const manager = new EntityMappingManager({ subscriptions: [] } as never);
    manager.ensureStartup();
    const hit = await manager.resolveMethodImplementationGlobally('onClientEnabled', 'base');
    expect(hit).not.toBeNull();
    expect(hit!.filePath.replace(/\\/g, '/')).toContain('Avatar.py');
  });
});

describe('IDE-IDX-017 同文件成员跳转只查当前文件快照', () => {
  it('全仓扫描挂起时 SameFile.helper 仍能跳转且不触发 ensureScanned', async () => {
    const manager = new EntityMappingManager({ subscriptions: [] } as never);
    const index = new PythonClassIndex();
    // 全仓扫描挂起模型:ensureScanned 永远失败并记账(证明同文件路径不再依赖它)
    let ensureScannedCalls = 0;
    (index as unknown as { ensureScanned: () => Promise<void> }).ensureScanned = () => {
      ensureScannedCalls += 1;
      return Promise.reject(new Error('workspace scan held'));
    };
    const provider = new PythonDefinitionProvider(manager, index);
    const file = p(root, 'scripts/cell/SameFile.py');
    const text = [
      'class SameFile:',
      '    def helper(self):',
      '        pass',
      '',
      '    def caller(self):',
      '        SameFile.helper()'
    ].join('\n');
    const document = makeTextDocument(text, { fileName: file, languageId: 'python' });
    const line = text.split('\n').findIndex(l => l.includes('SameFile.helper()'));
    const character = charOf(text.split('\n')[line], 'helper');

    const traced = await provider.provideDefinitionTraced(document, new Position(line, character));
    expect(traced.location).not.toBeNull();
    const location = Array.isArray(traced.location) ? traced.location[0]! : traced.location;
    expect(location.uri.fsPath.replace(/\\/g, '/')).toContain('SameFile.py');
    expect(location.range.start.line).toBe(1);
    expect(ensureScannedCalls).toBe(0);
  }, 10000);
});

describe('Alt+<- 关闭重载不得堵住交互查询', () => {
  it('关闭重载挂起时,后续查询仍有上限等待并可返回', async () => {
    const index = new PythonClassIndex();
    const relative = 'scripts/cell/StalledClose.py';
    const file = p(root, relative);
    write(root, relative, 'class StalledClose:\n\tpass\n');
    await index.findClassesByName('StalledClose'); // 首扫先收敛,排除全扫干扰
    const anyIndex = index as unknown as {
      loadFile: (filePath: string, version: number) => Promise<boolean>;
    };
    anyIndex.loadFile = () => new Promise<boolean>(() => undefined); // 关闭重载永不结束
    const document = makeTextDocument('class StalledClose:\n\tpass\n', {
      fileName: file, languageId: 'python'
    });
    (document as unknown as { isDirty: boolean }).isDirty = true;
    index.onDocumentClosed(document);
    const started = Date.now();
    await index.findClassesByName('StalledClose');
    expect(Date.now() - started, '查询不得无限等待关闭重载').toBeLessThan(1500);
  });

  it('同一文件反复关闭只登记一次磁盘重载', async () => {
    const index = new PythonClassIndex();
    const relative = 'scripts/cell/RepeatedClose.py';
    const file = p(root, relative);
    write(root, relative, 'class RepeatedClose:\n\tpass\n');
    // 先让文件真正入索引:未入索引的文档关闭时按新语义跳过重载
    await index.findClassesByName('RepeatedClose');
    const anyIndex = index as unknown as {
      loadFile: (filePath: string, version: number) => Promise<boolean>;
      scheduler: { getStatus(): { keyedTasks: Record<string, string> } };
    };
    let loads = 0;
    let release = (): void => undefined;
    anyIndex.loadFile = () => {
      loads += 1;
      return new Promise<boolean>(resolve => { release = () => resolve(true); });
    };
    const document = makeTextDocument('class RepeatedClose:\n\tpass\n', {
      fileName: file, languageId: 'python'
    });
    (document as unknown as { isDirty: boolean }).isDirty = true;
    index.onDocumentClosed(document);
    index.onDocumentClosed(document);
    // IDXRECON-13: the reload is a scheduler keyed singleton now -- its body
    // starts on the pump (microtask), so let one task tick pass before counting
    // loadFile invocations.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(loads, '重复 Alt+<- 不得再链一个 loadFile').toBe(1);
    // IDXRECON-13: one in-flight reload per file = the scheduler's keyed
    // reload:<file> singleton (was closeReloads.size = 1; transient record
    // drops on settle, so read it while the reload is still pending)
    const reloadKeys = Object.keys(anyIndex.scheduler.getStatus().keyedTasks)
      .filter(key => key.startsWith('reload:'));
    expect(reloadKeys).toEqual([`reload:${file}`]);
    release();
  });
});

describe('F12 on-demand staging must not wedge (Alt+<- second jump)', () => {
  it('target/import/sibling loads all pending: class-hierarchy query still returns within the slice budget with continuous logs', async () => {
    const index = new PythonClassIndex();
    const relative = 'scripts/cell/Staged.py';
    const file = p(root, relative);
    write(root, relative, [
      'class Staged:',
      '    def helper(self):',
      '        pass'
    ].join('\n'));
    await index.findClassesByName('Staged'); // 首扫收敛,文件已在缓存
    // Every stage pending: target not in cache -> on-demand never ends; import/sibling hang likewise
    const anyIndex = index as unknown as {
      loadFileOnDemand: (filePath: string) => Promise<void>;
    };
    anyIndex.loadFileOnDemand = () => new Promise<void>(() => undefined);
    // Drop the cache to force the on-demand stage
    (index as unknown as { fileCache: Map<string, unknown> }).fileCache.delete(file);

    setJumpLogEnabled(true);
    clearRecentJumpLogs();
    const started = Date.now();
    const result = await index.resolveMethodOnClassHierarchy('Staged', 'helper', file);
    const elapsed = Date.now() - started;
    setJumpLogEnabled(false);

    // Cache dropped + loads pending: either byName fallback hits or we degrade to miss in time; never wedge on the silent queue
    expect(result === null || result?.className === 'Staged').toBe(true);
    expect(elapsed, '三段预算合计 < 1.5s,不得无限等待静默队列').toBeLessThan(1500);
    const logs = getRecentJumpLogs().join('\n');
    expect(logs).toContain('按需解析进入');
    expect(logs).toContain('按类层级查询进入');
    expect(logs).toContain('按需解析目标文件');
  }, 10000);

  it('索引已收敛且目标已缓存:二次 F12 不再重复 staging(不刷屏、不排队)', async () => {
    const index = new PythonClassIndex();
    const relative = 'scripts/cell/Ready.py';
    const file = p(root, relative);
    write(root, relative, [
      'from unavailable import one, two',
      'import sys',
      'class Ready:',
      '    def helper(self):',
      '        pass'
    ].join('\n'));
    await index.findClassesByName('Ready'); // 首扫收敛,fileCache 已就绪

    const anyIndex = index as unknown as {
      loadFileOnDemand: (filePath: string) => Promise<void>;
      scheduler: { getStatus(): { queued: number } };
    };
    let loads = 0;
    anyIndex.loadFileOnDemand = () => { loads += 1; return Promise.resolve(); };

    setJumpLogEnabled(true);
    clearRecentJumpLogs();
    const result = await index.resolveMethodOnClassHierarchy('Ready', 'helper', file);
    setJumpLogEnabled(false);

    expect(result?.className).toBe('Ready');
    expect(loads, '索引已就绪不得再触发任何按需加载').toBe(0);
    const logs = getRecentJumpLogs().join('\n');
    expect(logs).toContain('按需解析跳过(索引已收敛且目标已缓存)');
    expect(logs).not.toContain('按需解析进入');
  }, 10000);
});
