import * as vscode from 'vscode';

export interface LocalizedTextDefinitionTarget {
  uri: string;
  line: number;
  character: number;
}

export interface LocalizedTextDefinitionTargets {
  constant: LocalizedTextDefinitionTarget;
  record: LocalizedTextDefinitionTarget;
}

export type LocalizedTextDefinitionResolver = (
  document: vscode.TextDocument,
  symbol: string,
  token: vscode.CancellationToken
) => Promise<LocalizedTextDefinitionTargets | null>;

function targetUri(value: string): vscode.Uri {
  return value.startsWith('file://') ? vscode.Uri.parse(value) : vscode.Uri.file(value);
}

/** Stateless definition navigation to both the language constant and its config record. */
export class LocalizedTextDefinitionProvider implements vscode.DefinitionProvider {
  constructor(private readonly resolve: LocalizedTextDefinitionResolver = async () => null) {}

  async provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ): Promise<vscode.Location[] | null> {
    if (token.isCancellationRequested || document.isClosed || document.languageId !== 'python') return null;
    const wordRange = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
    if (!wordRange) return null;
    let targets: LocalizedTextDefinitionTargets | null;
    try {
      targets = await this.resolve(document, document.getText(wordRange), token);
    } catch {
      return null;
    }
    if (!targets || token.isCancellationRequested || document.isClosed) return null;
    const seen = new Set<string>();
    const locations: vscode.Location[] = [];
    for (const target of [targets.constant, targets.record]) {
      const key = `${target.uri}:${target.line}:${target.character}`;
      if (seen.has(key)) continue;
      seen.add(key);
      locations.push(new vscode.Location(targetUri(target.uri),
        new vscode.Position(target.line, target.character)));
    }
    return locations;
  }
}
