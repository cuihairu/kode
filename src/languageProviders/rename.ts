// KODE-ARCH-001 pure-move split from src/languageProviders.ts (zero behavior change).
import * as path from 'path';
import * as vscode from 'vscode';
import { EntityMappingManager } from '../entityMapping';
import { computeDefRenameEdits, findDefRenameConflict, findDefRenameConflictInClosure, getLineCharacterAtOffset, renameInputsDrifted, resolveRenameSymbolAtOffset, DefRenameSymbol, RenameInputVersionRef } from '../backend/defRenamer';
import { servePrepareRenameFromRust, serveRenameFromRust } from '../backend/kodeCoreShadowFaces';
import { readSharedFileSnapshot } from '../sharedFileSnapshot';
import { PYTHON_RECEIVER_BY_SECTION } from '../backend/pythonLanguageUtils';
export class KBEngineRenameProvider implements vscode.RenameProvider {
  /**
   * .def property/method rename (refactoring support): symbol resolution and reference-edit
   * computation live in the defRenamer pure module; this is only the vscode value-type
   * assembly. Scope and boundaries: see the defRenamer header. IDE-NAV-010: within one
   * rename gesture (from opening the input box to confirming) record the set of input
   * versions consumed per computation; a target document version drift -> reject;
   * prepareRename is the gesture's starting point, reset the record here.
   */
  private lastRenameGestureKey: string | null = null;
  private lastRenameInputs: RenameInputVersionRef[] = [];
  private lastTargetVersion: number | undefined;

  /**
   * IDE-NAV-011: renaming a property must rewrite resolved python self accesses, which needs an
   * injected EntityMappingManager (owner-registration-face ownership); when null, only def
   * edits are produced.
   */
  constructor(private entityMappingManager: EntityMappingManager | null = null) {}

  async prepareRename(
    document: vscode.TextDocument,
    position: vscode.Position
  ): Promise<{ range: vscode.Range; placeholder: string } | null> {
    // New gesture starting point: clear the previous gesture's input version record (synchronous, before any await)
    this.lastRenameGestureKey = null;
    this.lastRenameInputs = [];
    this.lastTargetVersion = undefined;
    // RUST-141 batch 2: the def symbol candidate face goes to the rust service first (same shape as core def_rename);
    // non-.def/not open/non-service-track/malformed -> null and back to the TS implementation (no partial adoption).
    const rustFace = await servePrepareRenameFromRust(document, position);
    if (rustFace) {
      return {
        range: new vscode.Range(
          new vscode.Position(rustFace.range.start.line, rustFace.range.start.character),
          new vscode.Position(rustFace.range.end.line, rustFace.range.end.character)
        ),
        placeholder: rustFace.placeholder
      };
    }
    const symbol = resolveRenameSymbolAtOffset(document.getText(), document.offsetAt(position));
    if (!symbol) {
      return null;
    }
    return {
      range: new vscode.Range(
        document.positionAt(symbol.wordStart),
        document.positionAt(symbol.wordEnd)
      ),
      placeholder: symbol.name
    };
  }

  async provideRenameEdits(
    document: vscode.TextDocument,
    position: vscode.Position,
    newName: string,
    token?: vscode.CancellationToken
  ): Promise<vscode.WorkspaceEdit | null> {
    // IDE-AUD-027: capture the starting version — if the input changes again while an async python lookup is in flight,
    // re-verify before publishing and reject, never return a stale range (NAV-010 only compares against the last gesture; it cannot block drift within a single gesture)
    const startVersion = document.version;
    const symbol = resolveRenameSymbolAtOffset(document.getText(), document.offsetAt(position));
    if (!symbol) {
      return null;
    }
    // RUST-141 batch 2: the def face (same-file conflict precheck + closure name-squatting precheck + target/descendant edits) goes to the rust
    // service first. Conflict slots do not block the answer; the throw message is assembled here (message strings stay at the TS boundary);
    // non-.def/not open/non-service-track/malformed answer -> null and back to the TS implementation (no partial adoption).
    const rustFace = await serveRenameFromRust(
      document,
      position,
      newName,
      () => token?.isCancellationRequested === true
    );
    if (rustFace) {
      // IDE-NAV-008: same-file name-squatting conflicts are rejected first (the message is the same string as the TS fallback arm)
      if (rustFace.conflict) {
        throw new Error(
          `cannot rename to "${newName}": already declared in ${rustFace.conflict.surface} `
          + `at line ${rustFace.conflict.line} of ${path.basename(document.fileName)}`
        );
      }
      // IDE-AUD-061: ancestor/descendant closure name-squatting conflicts are rejected first (conflict slots carry the file)
      if (rustFace.closureConflict) {
        throw new Error(
          `cannot rename to "${newName}": already declared in ${rustFace.closureConflict.surface} `
          + `at line ${rustFace.closureConflict.line} of ${path.basename(rustFace.closureConflict.filePath ?? document.fileName)}`
        );
      }
      if (rustFace.fileEdits.length === 0) {
        return null;
      }
      const workspaceEdit = new vscode.WorkspaceEdit();
      for (const fileEdit of rustFace.fileEdits) {
        const uri = path.resolve(fileEdit.filePath) === path.resolve(document.fileName)
          ? document.uri
          : vscode.Uri.file(fileEdit.filePath);
        // The rust answer slots are already (line,character); no re-conversion via the text line table is needed
        workspaceEdit.set(uri, fileEdit.edits.map(edit => new vscode.TextEdit(
          new vscode.Range(
            new vscode.Position(edit.start.line, edit.start.character),
            new vscode.Position(edit.end.line, edit.end.character)
          ),
          newName
        )));
      }
      return this.applyPythonRewrite(document, symbol, newName, rustFace.fileEdits, startVersion, token, workspaceEdit);
    }
    // IDE-NAV-008: target-name conflicts are rejected first — when a same-section method/property or component squats the name, throw explaining the conflict face
    // and the line number (shown directly in the rename input box); never proceed into edit computation
    const conflict = findDefRenameConflict(document.getText(), symbol, newName);
    if (conflict) {
      throw new Error(
        `cannot rename to "${newName}": already declared in ${conflict.surface} `
        + `at line ${conflict.line} of ${path.basename(document.fileName)}`
      );
    }
    // IDE-AUD-061 (R3-F05): beyond the declaration file, same-name squatting on the declaration face by ancestor/descendant
    // closures is also rejected — checking only the declaration file would let "renaming Hero.hp->vigor colliding with inheritor
    // Monster.vigor" passes silently, and the analyzer count goes from 0 to 1 after the rename. Conflict slots carry the file; the rejection message points at the real position.
    const closureConflict = await findDefRenameConflictInClosure({
      targetFilePath: document.fileName,
      targetText: document.getText(),
      symbol,
      newName,
      readCrossFileContent: filePath => readSharedFileSnapshot(filePath)?.content ?? null
    });
    if (closureConflict) {
      throw new Error(
        `cannot rename to "${newName}": already declared in ${closureConflict.surface} `
        + `at line ${closureConflict.line} of ${path.basename(closureConflict.filePath ?? document.fileName)}`
      );
    }
    const fileEdits = await computeDefRenameEdits({
      targetFilePath: document.fileName,
      targetText: document.getText(),
      symbol,
      newName,
      // IDE-NAV-009: cross-file edits are converted against each file's current text (open document buffers first)
      readCrossFileContent: filePath => readSharedFileSnapshot(filePath)?.content ?? null
    });
    if (fileEdits.length === 0) {
      return null;
    }
    const workspaceEdit = new vscode.WorkspaceEdit();
    for (const fileEdit of fileEdits) {
      const uri = path.resolve(fileEdit.filePath) === path.resolve(document.fileName)
        ? document.uri
        : vscode.Uri.file(fileEdit.filePath);
      // offset ranges are relative to fileEdit.text (each file's own line table); never borrow the target document's conversion
      workspaceEdit.set(uri, fileEdit.edits.map(edit => {
        const start = getLineCharacterAtOffset(fileEdit.text, edit.start);
        const end = getLineCharacterAtOffset(fileEdit.text, edit.end);
        return new vscode.TextEdit(
          new vscode.Range(
            new vscode.Position(start.line, start.character),
            new vscode.Position(end.line, end.character)
          ),
          newName
        );
      }));
    }
    return this.applyPythonRewrite(document, symbol, newName, fileEdits, startVersion, token, workspaceEdit);
  }

  /**
   * RUST-141 batch 2: the publish tail (shared by the rust arm and the TS fallback arm) — NAV-010 gesture input
   * accounting + python self-access/receiver-call rewriting (NAV-011/012) + AUD-027's four
   * re-verification guards. The def edits were already loaded into the workspaceEdit by the calling
   * arm; this method only appends the python edits; the drift-guard semantics are line-for-line
   * identical to before the split.
   */
  private async applyPythonRewrite(
    document: vscode.TextDocument,
    symbol: DefRenameSymbol,
    newName: string,
    fileEdits: ReadonlyArray<{ filePath: string }>,
    startVersion: number,
    token: vscode.CancellationToken | undefined,
    workspaceEdit: vscode.WorkspaceEdit
  ): Promise<vscode.WorkspaceEdit | null> {
    // IDE-NAV-010: input drift within the same gesture — the target document version changed -> reject (the symbol may no longer be
    // in place; applying the old range would mis-edit); cross-file buffer drift -> already recomputed against current text, returned as usual
    const gestureKey = `${document.fileName}:${symbol.name}:${symbol.wordStart}`;
    const inputs = this.collectRenameInputs(document, fileEdits);
    if (this.lastRenameGestureKey === gestureKey && renameInputsDrifted(this.lastRenameInputs, inputs)) {
      const targetDrifted = this.lastRenameInputs.length > 0
        && inputs[0].version !== this.lastRenameInputs[0].version;
      if (targetDrifted) {
        throw new Error(
          'cannot apply rename: target document was modified; rename again to recompute'
        );
      }
      // Cross-file drift: recomputation is done, update the input record
    }
    this.lastRenameGestureKey = gestureKey;
    this.lastRenameInputs = inputs;
    this.lastTargetVersion = document.version;
    // IDE-NAV-011/012: the rename rewrites resolved python references — ownership is decided by the owner
    // registration face; same-named entities with ambiguity are not in the result, never guessed; rows/columns are computed
    // against the snapshot's current text (open document buffers first), re-queried per call, never reusing old ranges.
    // The property face = NAV-002 self accesses; the method face = NAV-003 receiver calls — a caller's receiver section
    // must match the declaration section to be collected (PYTHON_RECEIVER_BY_SECTION); same-named cross-section calls are never cross-edited.
    if (this.entityMappingManager) {
      const accesses = symbol.kind === 'property'
        ? await this.entityMappingManager.getIncomingPythonPropertyAccesses(
          document.fileName,
          symbol.name
        )
        : symbol.section && PYTHON_RECEIVER_BY_SECTION[symbol.section]
          ? await this.entityMappingManager.getIncomingPythonReceiverCalls(
            document.fileName,
            symbol.name,
            PYTHON_RECEIVER_BY_SECTION[symbol.section]
          )
          : [];
      // IDE-AUD-027 re-verification (after the async lookup ends, not just against the last gesture):
      // (1) gesture cancelled -> do not publish the late edits (the editor already abandoned this rename)
      if (token?.isCancellationRequested) {
        return null;
      }
      // (2) the target document was edited during the async lookup -> reject (the old range was computed on old text;
      //    applying it to the new version would mis-edit; NAV-010's version check runs before the await and cannot block this face)
      if (document.version !== startVersion) {
        throw new Error(
          'cannot apply rename: target document was modified; rename again to recompute'
        );
      }
      // (3) a dependent def (cross-file edit) changed during the async window -> reject (never apply stale lines)
      const postInputs = this.collectRenameInputs(document, fileEdits);
      if (renameInputsDrifted(inputs.slice(1), postInputs.slice(1))) {
        throw new Error(
          'cannot apply rename: referenced files changed; rename again to recompute'
        );
      }
      // (4) a python source file changed during the async window -> access positions are stale, reject (never publish old ranges)
      if (this.pythonAccessesDrifted(accesses, symbol.name)) {
        throw new Error(
          'cannot apply rename: python files changed; rename again to recompute'
        );
      }
      const pythonEditsByFile = new Map<string, vscode.TextEdit[]>();
      for (const access of accesses) {
        const list = pythonEditsByFile.get(access.filePath) ?? [];
        list.push(new vscode.TextEdit(
          new vscode.Range(
            new vscode.Position(access.line - 1, access.character),
            new vscode.Position(access.line - 1, access.character + symbol.name.length)
          ),
          newName
        ));
        pythonEditsByFile.set(access.filePath, list);
      }
      for (const [filePath, edits] of pythonEditsByFile) {
        workspaceEdit.set(vscode.Uri.file(filePath), edits);
      }
    }
    return workspaceEdit;
  }

  /**
 * IDE-AUD-027: python access-position re-verification — after the async lookup the shared snapshot is re-read; when an
 * access position no longer points at self.<name> (line drift or content change) the input changed in flight — reject,
 * never publish the old range; when the content is unchanged (unrelated edit) positions remain valid, return as usual.
 */
  private pythonAccessesDrifted(
    accesses: ReadonlyArray<{ filePath: string; line: number; character: number }>,
    name: string
  ): boolean {
    for (const access of accesses) {
      const snapshot = readSharedFileSnapshot(access.filePath);
      // The file disappeared: the input face changed, no safe rewrite
      if (!snapshot) {
        return true;
      }
      const line = snapshot.content.split('\n')[access.line - 1];
      // Line drift (insertion/deletion) or content change: the position no longer holds self.<name>
      if (!line || line.slice(access.character, access.character + name.length) !== name) {
        return true;
      }
    }
    return false;
  }

  /**
   * IDE-NAV-010: references to the input versions consumed by this computation — the target document
   * (first entry) as a document version, and each cross-file edit's file as a snapshot {source,version}
   * (document = edit sequence number, disk = mtimeMs).
   */
  private collectRenameInputs(
    document: vscode.TextDocument,
    fileEdits: ReadonlyArray<{ filePath: string }>
  ): RenameInputVersionRef[] {
    const refs: RenameInputVersionRef[] = [
      {
        filePath: path.resolve(document.fileName),
        source: 'document',
        version: typeof document.version === 'number' ? document.version : undefined
      }
    ];
    for (const fileEdit of fileEdits) {
      if (path.resolve(fileEdit.filePath) === path.resolve(document.fileName)) {
        continue;
      }
      const snapshot = readSharedFileSnapshot(fileEdit.filePath);
      refs.push({
        filePath: path.resolve(fileEdit.filePath),
        source: snapshot?.source ?? 'disk',
        version: snapshot?.version
      });
    }
    return refs;
  }
}
