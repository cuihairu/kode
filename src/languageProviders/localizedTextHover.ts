import * as vscode from 'vscode';

export interface LocalizedHoverTranslation {
  languageId: string;
  text: string;
}

export interface LocalizedHoverDetails {
  id: string;
  originalText: string;
  selectedLanguageId: string;
  usedFallback: boolean;
  translations: readonly LocalizedHoverTranslation[];
}

export type LocalizedTextHoverResolver = (
  document: vscode.TextDocument,
  symbol: string,
  token: vscode.CancellationToken
) => Promise<LocalizedHoverDetails | null>;

/** Game text documentation hover. All user/config text is appended as escaped plain text. */
export class LocalizedTextHoverProvider implements vscode.HoverProvider {
  constructor(private readonly resolve: LocalizedTextHoverResolver = async () => null) {}

  async provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ): Promise<vscode.Hover | null> {
    if (token.isCancellationRequested || document.isClosed || document.languageId !== 'python') return null;
    const wordRange = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
    if (!wordRange) return null;
    const symbol = document.getText(wordRange);
    let details: LocalizedHoverDetails | null;
    try {
      details = await this.resolve(document, symbol, token);
    } catch {
      return null;
    }
    if (!details || token.isCancellationRequested || document.isClosed) return null;
    const markdown = new vscode.MarkdownString();
    markdown.appendText(`游戏文本 ID: ${details.id}\n\n原文（${details.selectedLanguageId}${details.usedFallback ? '，回退' : ''}）: ${details.originalText}`);
    for (const translation of details.translations) {
      markdown.appendText(`\n\n${translation.languageId}: ${translation.text}`);
    }
    return new vscode.Hover(markdown, wordRange);
  }
}
