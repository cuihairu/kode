import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

import { resolveRwReferences, type RwVscodeApi } from '../../../rwReferencesCommand';

// IDE-REF-018: real TypeScript read/write classification in the Extension
// Host regression layer. The unit faces classify python text lexically and
// reuse language-service highlights; a .ts document has no lexical leg, so
// its WRITE/READ grouping comes ONLY from the real
// vscode.executeDocumentHighlights kinds. Structural prove-red: if the
// highlight API were an unregistered command (or returned nothing), every
// TypeScript site falls back to the OTHER group and the assertions below
// (assignment in WRITE, usage in READ) go red.
//
// Acceptance: with the normal API the command face returns an assignment
// group and a read group for one TS symbol. Fixture uses a module-level
// variable: the TypeScript service distinguishes write/read highlight kinds
// for variables (writtenReference/reference spans), while class property
// accesses degrade to Text spans.

const TOTAL_TS = [
  'let total = 0;',
  '',
  'function add(amount: number): void {',
  '  total += amount;',
  '}',
  '',
  'function current(): number {',
  '  return total;',
  '}',
  '',
  'add(1);',
  'const snapshot = current();',
  ''
].join('\n');

const WRITE_LINE = TOTAL_TS.split('\n').indexOf('  total += amount;');
const READ_LINE = TOTAL_TS.split('\n').indexOf('  return total;');
// `total` at the start of the assignment statement body.
const WRITE_CHARACTER = 2;

const waitMs = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

interface HighlightLike {
  range: { start: { line: number; character: number } };
  kind: number;
}

/** Poll until the TypeScript service answers document highlights (cold start). */
async function waitForTypeScriptHighlights(
  uri: vscode.Uri,
  position: vscode.Position
): Promise<HighlightLike[]> {
  const deadline = Date.now() + 90_000;
  let lastError = '';
  while (Date.now() < deadline) {
    try {
      const highlights = await vscode.commands.executeCommand<HighlightLike[]>(
        'vscode.executeDocumentHighlights',
        uri,
        position
      );
      if (Array.isArray(highlights) && highlights.some(item => item.kind !== 0)) {
        return highlights;
      }
    } catch (error) {
      lastError = String(error);
    }
    await waitMs(500);
  }
  throw new Error(`typescript document highlights never became available: ${lastError}`);
}

describe('IDE-REF-018:真实 TypeScript 读写分类(扩展宿主回归)', function () {
  // TypeScript service cold start can take tens of seconds.
  this.timeout(180_000);

  const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  let probeDir = '';

  afterEach(() => {
    if (probeDir !== '') {
      fs.rmSync(probeDir, { recursive: true, force: true });
      probeDir = '';
    }
  });

  it('赋值与读取分别落入写组与读组(高亮 API 是唯一分类来源)', async () => {
    assert.ok(workspaceRoot, 'the host must have a workspace folder open');
    probeDir = path.join(workspaceRoot, 'rw-ts-probe');
    const filePath = path.join(probeDir, 'total.ts');
    fs.mkdirSync(probeDir, { recursive: true });
    fs.writeFileSync(filePath, TOTAL_TS);
    // Without a project file the TS service answers from an inferred project
    // and every span degrades to Text kind — a jsconfig.json is what makes
    // writtenReference/reference (Write/Read) kinds actually come back.
    fs.writeFileSync(path.join(probeDir, 'jsconfig.json'), '{ "compilerOptions": { "target": "es2020", "module": "commonjs" } }');

    const doc = await vscode.workspace.openTextDocument(filePath);
    const editor = await vscode.window.showTextDocument(doc);
    const writePosition = new vscode.Position(WRITE_LINE, WRITE_CHARACTER);
    editor.selection = new vscode.Selection(writePosition, writePosition);

    // Warm the TypeScript service first: the classification below is exactly
    // the pair (executeReferenceProvider, executeDocumentHighlights), so the
    // probe failing here means the real API faces are unusable, not the
    // command face.
    const highlights = await waitForTypeScriptHighlights(doc.uri, writePosition);
    assert.ok(
      highlights.some(item => item.kind === 2),
      `expected a Write-kind highlight from the TypeScript service, got ${JSON.stringify(highlights.map(item => ({ line: item.range.start.line, kind: item.kind })))}`
    );

    const result = await resolveRwReferences({
      vscode: vscode as unknown as RwVscodeApi
    });
    assert.strictEqual(result.noFace, false, `unexpected no-face result: ${result.heading}`);
    assert.strictEqual(result.symbol, 'total');

    // Acceptance: the assignment and the usage land in two distinct groups.
    assert.ok(
      result.groups.write.some(site => site.file === filePath && site.line === WRITE_LINE),
      `write group must contain the assignment line ${WRITE_LINE}`
    );
    assert.ok(
      result.groups.read.some(site => site.file === filePath && site.line === READ_LINE),
      `read group must contain the usage line ${READ_LINE}`
    );
  });
});
