import * as assert from 'assert';
import * as path from 'path';
import * as vscode from 'vscode';

// Real-machine regression (2026-12-21 user report "entities.xml entries cannot F12 to their
// py implementation and def definition"): pin the F12 dual landing of entities.xml registration
// entries in the real VS Code host. The fixture is the non-conventional layout — entities.xml
// and <Name>.def share the root entity_defs/ (a shape the layout candidate chain cannot resolve
// to a defs root), with the py implementation root base/ as a sibling of entity_defs/.
//
// Two assertion layers:
//  ① direct provider call (bypassing aggregation): pin our arm's order contract
//     [def first line, py class line];
//  ② vscode.executeDefinitionProvider aggregated face: pin the real UX — both the def and the
//     py file must be present in the returned list (aggregation order is decided by host
//     provider priority, so no order assertion here).
// Missing either leg goes red (before the fix aggregation was empty — the reported broken face).

const WS_ROOT = path.resolve(__dirname, '../../../../tests/fixtures/electron-ws');
const ENTITIES_URI = path.join(WS_ROOT, 'entity_defs', 'entities.xml');
const DEF_PATH = path.join(WS_ROOT, 'entity_defs', 'Account.def');
const PY_PATH = path.join(WS_ROOT, 'base', 'Account.py');

async function entryPosition(entity: string): Promise<{
  uri: vscode.Uri;
  position: vscode.Position;
}> {
  const uri = vscode.Uri.file(ENTITIES_URI);
  const document = await vscode.workspace.openTextDocument(uri);
  const lines = document.getText().split(/\r?\n/);
  const line = lines.findIndex(text => text.includes(`<${entity}`));
  assert.ok(line >= 0, `夹具缺失 <${entity}> 注册条目`);
  const character = lines[line].indexOf(entity) + 1;
  return { uri, position: new vscode.Position(line, character) };
}

describe('entities.xml F12 真机双落点(def + py 实现)', () => {
  before(async () => {
    const extension = vscode.extensions.getExtension('cuihairu.kode-kbengine');
    assert.ok(extension, '扩展未安装到测试宿主');
    await extension.activate();
    assert.strictEqual(vscode.workspace.workspaceFolders?.length, 1, '工作区未打开');
  });

  it('<Account> 直调 provider:def 首行 + base/Account.py 类行(顺序契约)', async () => {
    const { document, position } = await (async () => {
      const at = await entryPosition('Account');
      return { document: await vscode.workspace.openTextDocument(at.uri), position: at.position };
    })();
    // Host-internal load of the extension's built provider (same precedent as the scratch
    // diagnostics suite), not through the registered aggregation
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- runtime path is computed from __dirname under out/, static import cannot resolve it
    const nav = require(path.resolve(__dirname, '../../../languageProviders/navigation.js')) as {
      KBEngineDefinitionProvider: new () => {
        provideDefinition(doc: unknown, pos: unknown): unknown;
      };
    };
    const provider = new nav.KBEngineDefinitionProvider();
    // On the service track provideDefinition returns a thenable (async RustFirst branch),
    // so always await
    const result = (await Promise.resolve(provider.provideDefinition(document, position))) as
      | { uri: { fsPath: string }; range: { start: { line: number } } }
      | { uri: { fsPath: string }; range: { start: { line: number } } }[]
      | null;

    assert.ok(Array.isArray(result), `期望 def+py 数组,实得 ${JSON.stringify(result)}`);
    const locations = result as { uri: { fsPath: string }; range: { start: { line: number } } }[];
    assert.strictEqual(locations.length, 2, `期望恰好双落点,实得 ${locations.length}`);

    assert.strictEqual(locations[0].uri.fsPath, DEF_PATH, '第 1 落点应为同目录 Account.def');
    assert.strictEqual(locations[0].range.start.line, 0, 'def 落点应为首行');

    assert.strictEqual(locations[1].uri.fsPath, PY_PATH, '第 2 落点应为 base/Account.py');
    assert.strictEqual(locations[1].range.start.line, 0, 'py 落点应锚 class Account( 行(0-based)');
  });

  it('<Account> 聚合面 executeDefinitionProvider:def 与 py 两文件都在', async () => {
    const { uri, position } = await entryPosition('Account');
    const raw = await vscode.commands.executeCommand(
      'vscode.executeDefinitionProvider',
      uri,
      position
    );
    const locations = Array.isArray(raw) ? (raw as vscode.Location[]) : [];
    const files = new Set(locations.map(location => location.uri.fsPath));

    assert.ok(
      files.has(DEF_PATH),
      `聚合缺 def 落点:${JSON.stringify([...files])}`
    );
    assert.ok(
      files.has(PY_PATH),
      `聚合缺 py 落点:${JSON.stringify([...files])}`
    );
    // Before the fix this was empty (the user's reported broken face): at least one of each leg
    assert.ok(locations.length >= 2, `期望至少双落点,实得 ${locations.length}`);
  });

  it('<Mob> def 缺 py → 仍落同目录 Mob.def(不空跳)', async () => {
    const { uri, position } = await entryPosition('Mob');
    const raw = await vscode.commands.executeCommand(
      'vscode.executeDefinitionProvider',
      uri,
      position
    );
    const locations = Array.isArray(raw) ? (raw as vscode.Location[]) : [];

    assert.ok(locations.length >= 1, 'Mob 至少应落 def(修复前整链为空)');
    assert.ok(
      locations.some(location => location.uri.fsPath === path.join(WS_ROOT, 'entity_defs', 'Mob.def')),
      `Mob 落点应含同目录 Mob.def:${JSON.stringify(locations.map(l => l.uri.fsPath))}`
    );
  });
});
