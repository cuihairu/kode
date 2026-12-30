import * as vscode from 'vscode';

// openTextDocument also loads background models for navigation. Keep indexing
// those documents, but defer editor diagnostics until the first visible editor.
const displayed = new WeakSet<vscode.TextDocument>();

export function diagnosticDocument(doc: vscode.TextDocument): boolean {
  return displayed.has(doc) || doc.isDirty || !vscode.window.onDidChangeVisibleTextEditors;
}

export function onFirstDisplay(run: (doc: vscode.TextDocument) => void): vscode.Disposable {
  const seen = new WeakSet<vscode.TextDocument>();
  const visit = (doc: vscode.TextDocument) => {
    if (seen.has(doc)) return;
    seen.add(doc);
    displayed.add(doc);
    run(doc);
  };
  const show = (editors: readonly vscode.TextEditor[]) => {
    for (const editor of editors) visit(editor.document);
  };
  // Lightweight hosts without editor visibility events expose only document opens.
  if (!vscode.window.onDidChangeVisibleTextEditors) {
    vscode.workspace.textDocuments.forEach(visit);
    return vscode.workspace.onDidOpenTextDocument(visit);
  }
  const watcher = vscode.window.onDidChangeVisibleTextEditors(show);
  show(vscode.window.visibleTextEditors);
  return watcher;
}
