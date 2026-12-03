import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { EntityMappingManager } from '../../../entityMapping';
import { KBEngineRenameProvider } from '../../../languageProviders/rename';

// IDE-CHANGE-001: the def F2 rename preview driven in the real Extension
// Host. Unit land pins computeDefRenameEdits piecewise with synthetic text;
// here the real production provider runs against real opened TextDocuments
// in a real editor process, so the preview (WorkspaceEdit contents) and the
// cancel face (nothing applied, every file keeps its original bytes) are
// the production faces. The headless host cannot drive the rename input
// box, so the suite invokes prepareRename/provideRenameEdits directly —
// exactly the two provider calls the F2 gesture dispatches to.
//
// Acceptance: renaming the Cell RPC onCast from Hero (which redeclares it,
// Parent=HeroBase) lists the Hero.def declaration edit and the Hero-owned
// python receiver call; the same-name base RPC declared by HeroBase (and
// HeroBase-owned callers) stays out of the edit list; cancelling (never
// applying) leaves every file unchanged.
//
// Structural prove-red: a no-op rename face returns no entries and the
// entry assertions below go red; a name-only renamer would pull the
// HeroBase files into the list and the exclusion assertions go red. The
// second test is the directional control: renaming from the source
// declaration (HeroBase) DOES reach the descendant redeclaration (the
// "redeclaration site never edits its ancestors" rule), so the exclusion in
// the first test is ownership semantics, not an incidental name mismatch.
//
// Note on the python face: the production rename rewrites receiver CALLS
// (self.cell.onCast) — implementation `def onCast` lines in scripts/cell/
// are not renamed by this face; the suite pins that honest boundary.

const waitMs = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

interface EditEntry {
  file: string;
  edits: Array<{ line: number; character: number; text: string }>;
}

function collectEntries(workspaceEdit: vscode.WorkspaceEdit): EditEntry[] {
  const entries: EditEntry[] = [];
  for (const [uri, edits] of workspaceEdit.entries()) {
    entries.push({
      file: uri.fsPath,
      edits: edits.map(edit => ({
        line: edit.range.start.line,
        character: edit.range.start.character,
        text: edit.newText
      }))
    });
  }
  return entries;
}

describe('IDE-CHANGE-001:def RPC 原生 F2 预览(扩展宿主回归)', function () {
  this.timeout(120_000);

  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const fixtureFiles = [
    'scripts/entity_defs/Hero.def',
    'scripts/entity_defs/HeroBase.def',
    'scripts/base/Hero.py',
    'scripts/cell/Hero.py',
    'scripts/base/HeroBase.py',
    'scripts/cell/HeroBase.py'
  ];
  const subscriptions: vscode.Disposable[] = [];
  let manager: EntityMappingManager | null = null;

  after(() => {
    for (const disposable of subscriptions.splice(0)) {
      void disposable.dispose();
    }
  });

  function onCastPosition(document: vscode.TextDocument): vscode.Position {
    const offset = document.getText().indexOf('onCast');
    assert.ok(offset >= 0, 'fixture def must declare onCast');
    return document.positionAt(offset);
  }

  /**
   * The entity-mapping scan is asynchronous on first use: retry the pure
   * preview computation until the python receiver-call face converges
   * (cold-start wait, not an assertion weakening — the def-file face is
   * deterministic on the first call either way).
   */
  async function previewEditsWithPythonFace(
    provider: KBEngineRenameProvider,
    document: vscode.TextDocument,
    position: vscode.Position,
    newName: string
  ): Promise<vscode.WorkspaceEdit | null> {
    const deadline = Date.now() + 90_000;
    let last: vscode.WorkspaceEdit | null = null;
    while (Date.now() < deadline) {
      const preview = await provider.provideRenameEdits(document, position, newName, undefined);
      last = preview;
      if (preview && collectEntries(preview).some(entry => entry.file.endsWith('.py'))) {
        return preview;
      }
      await waitMs(500);
    }
    return last;
  }

  it('重命名 Hero 的 Cell RPC:预览列出 DEF 与 Python 编辑,同名 Base RPC 不入清单,取消不改文件', async () => {
    assert.ok(workspaceRoot, 'the host must have a workspace folder open');
    const before = new Map(fixtureFiles.map(rel => [rel, fs.readFileSync(path.join(workspaceRoot, rel))]));

    const defPath = path.join(workspaceRoot, 'scripts/entity_defs/Hero.def');
    const doc = await vscode.workspace.openTextDocument(defPath);
    await vscode.window.showTextDocument(doc);
    const position = onCastPosition(doc);

    manager = new EntityMappingManager({ subscriptions } as never);
    const provider = new KBEngineRenameProvider(manager);

    const prepare = await provider.prepareRename(doc, position);
    assert.ok(prepare, 'prepareRename must accept the Cell RPC declaration');
    assert.strictEqual(prepare.placeholder, 'onCast');
    assert.strictEqual(doc.getText(prepare.range), 'onCast');

    const preview = await previewEditsWithPythonFace(provider, doc, position, 'onBlast');
    assert.ok(preview, 'the rename preview must be produced');
    const byFile = new Map(collectEntries(preview).map(entry => [entry.file, entry]));

    // DEF face: the Hero declaration is renamed in place.
    const defEntry = byFile.get(defPath);
    assert.ok(defEntry, `preview must edit the declaration file ${defPath}`);
    assert.ok(
      defEntry.edits.some(edit => edit.text === 'onBlast' && edit.line === position.line),
      `expected an onBlast edit on line ${position.line}, got ${JSON.stringify(defEntry.edits)}`
    );

    // Python face: the Hero-owned receiver call is rewritten.
    const callerPath = path.join(workspaceRoot, 'scripts/base/Hero.py');
    const callerEntry = byFile.get(callerPath);
    assert.ok(callerEntry, `preview must edit the Hero-owned receiver call ${callerPath}`);
    assert.ok(
      callerEntry.edits.some(edit => edit.text === 'onBlast'),
      `expected an onBlast receiver-call edit, got ${JSON.stringify(callerEntry.edits)}`
    );

    // Same-name base RPC exclusion: no HeroBase file may enter the list.
    const baseDefPath = path.join(workspaceRoot, 'scripts/entity_defs/HeroBase.def');
    const baseCallerPath = path.join(workspaceRoot, 'scripts/base/HeroBase.py');
    assert.strictEqual(byFile.has(baseDefPath), false, 'the same-name base RPC must not be renamed');
    assert.strictEqual(byFile.has(baseCallerPath), false, 'the same-name base caller must not be renamed');
    assert.strictEqual(
      byFile.has(path.join(workspaceRoot, 'scripts/cell/Hero.py')),
      false,
      'implementation def lines are not part of the receiver-call face'
    );
    assert.strictEqual(
      byFile.has(path.join(workspaceRoot, 'scripts/cell/HeroBase.py')),
      false,
      'the base implementation must stay out of the edit list'
    );

    // Cancel face: the preview never writes; every fixture file keeps its bytes.
    for (const rel of fixtureFiles) {
      const now = fs.readFileSync(path.join(workspaceRoot, rel));
      assert.ok(
        (before.get(rel) as Buffer).equals(now),
        `${rel} must keep its original bytes after a cancelled rename`
      );
    }
  });

  it('从源头声明(HeroBase)发起:后代复述进清单(排除面的方向性对照)', async () => {
    assert.ok(workspaceRoot);
    assert.ok(manager, 'the shared manager must be built by the first test');
    const provider = new KBEngineRenameProvider(manager);

    const defPath = path.join(workspaceRoot, 'scripts/entity_defs/HeroBase.def');
    const doc = await vscode.workspace.openTextDocument(defPath);
    await vscode.window.showTextDocument(doc);
    const position = onCastPosition(doc);

    const preview = await previewEditsWithPythonFace(provider, doc, position, 'onBlast');
    assert.ok(preview, 'the rename preview must be produced');
    const files = collectEntries(preview).map(entry => entry.file);

    // Source-declaration rename propagates DOWN to the descendant
    // redeclaration; the exclusion in the first test is directional
    // (redeclaration site never edits its ancestors), not a name mismatch.
    assert.ok(files.includes(defPath), 'the source declaration must be renamed');
    assert.ok(
      files.includes(path.join(workspaceRoot, 'scripts/entity_defs/Hero.def')),
      'the descendant redeclaration must be renamed from the source side'
    );
    assert.ok(
      files.includes(path.join(workspaceRoot, 'scripts/base/HeroBase.py')),
      'the HeroBase-owned receiver call must be rewritten'
    );
  });
});
