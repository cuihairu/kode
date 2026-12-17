import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

const WORKSPACE = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
assert.ok(WORKSPACE, '--pylance-config must open the generated workspace');

async function hoverAt(text: string, needle: string): Promise<string> {
  const at = text.indexOf(needle);
  assert.ok(at >= 0, `probe source missing ${needle}`);
  const prefix = text.slice(0, at);
  const line = prefix.split(/\r?\n/).length - 1;
  const lineStart = prefix.lastIndexOf('\n') + 1;
  const character = at - lineStart + Math.floor(needle.length / 2);
  const uri = vscode.Uri.file(path.join(WORKSPACE!, 'scripts', 'config_probe.py'));
  const document = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(document);
  const deadline = Date.now() + 90_000;
  let last = '';
  while (Date.now() < deadline) {
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
      'vscode.executeHoverProvider', uri, new vscode.Position(line, character)
    );
    last = (hovers ?? []).flatMap(hover => hover.contents).map(content =>
      typeof content === 'string' ? content : (content as vscode.MarkdownString).value
    ).join('\n');
    if (last.trim()) { return last; }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  return last;
}

describe('CFG-GETCHAIN-003 generated config manager types in real Pylance', function () {
  this.timeout(180_000);

  before(async () => {
    const pylance = vscode.extensions.getExtension('ms-python.vscode-pylance');
    assert.ok(pylance, 'Pylance extension did not load; run with --pylance-config and the installed extensions directory');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(WORKSPACE!, 'scripts', 'config_probe.py')));
    await vscode.window.showTextDocument(document);
    const deadline = Date.now() + 30_000;
    while (!pylance.isActive && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(pylance.isActive, 'Pylance did not activate for the Python probe document');
  });

  it('resolves get() and [] result types from the generated declaration stub', async () => {
    const stubPath = path.join(WORKSPACE!, '.kbengine', 'stubs', 'config_gen.pyi');
    const deadline = Date.now() + 30_000;
    while (!fs.existsSync(stubPath) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(fs.existsSync(stubPath), 'extension did not materialize config_gen.pyi');
    const stub = fs.readFileSync(stubPath, 'utf8');
    assert.ok(stub.includes('Literal["hp"]') && stub.includes('-> int'), 'generated stub is missing hp: int');
    assert.ok(stub.includes('Literal["name"]') && stub.includes('-> str'), 'generated stub is missing name: str');

    const source = fs.readFileSync(path.join(WORKSPACE!, 'scripts', 'config_probe.py'), 'utf8');
    const hpHover = await hoverAt(source, 'hp_value');
    const nameHover = await hoverAt(source, 'name_value');
    assert.match(hpHover, /\bint\b/, `Pylance did not infer hp as int: ${hpHover}`);
    assert.match(nameHover, /\bstr\b/, `Pylance did not infer name as str: ${nameHover}`);
  });
});
