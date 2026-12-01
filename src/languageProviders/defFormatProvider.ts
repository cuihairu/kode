/**
 * .def native formatting provider (KODE-SYN-006): whole document + selection
 * faces; the formatting core lives in Rust (`$/kode/def/format`, core in
 * crates/kode-parser/src/def_format.rs).
 *
 * Thin adapter: the document/range providers share one path — take the
 * document text → convert the selection to a byte range → fetch the line-level
 * edit set over the bridge → convert each edit into a TextEdit.
 *
 * Honest boundaries:
 * - Rust unavailable / malformed reply / failed request → return `undefined`
 *   (no edits); never a partial application, never a throw into the editor;
 * - zero edits (already formatted, or a safe fallback on malformed XML) →
 *   `undefined` as well: malformed documents already show the problem on the
 *   parse diagnostics face, no format guessing here.
 */

import * as vscode from 'vscode';

import {
  defFormatEditsToTextEdits,
  runDefFormat,
  utf16OffsetToByteOffset
} from '../backend/defFormat';

export class KBEngineDefFormatProvider
  implements vscode.DocumentFormattingEditProvider, vscode.DocumentRangeFormattingEditProvider {
  async provideDocumentFormattingEdits(
    document: vscode.TextDocument
  ): Promise<vscode.TextEdit[] | undefined> {
    return this.format(document, null);
  }

  async provideDocumentRangeFormattingEdits(
    document: vscode.TextDocument,
    range: vscode.Range
  ): Promise<vscode.TextEdit[] | undefined> {
    const text = document.getText();
    return this.format(document, {
      start: utf16OffsetToByteOffset(text, document.offsetAt(range.start)),
      end: utf16OffsetToByteOffset(text, document.offsetAt(range.end))
    });
  }

  private async format(
    document: vscode.TextDocument,
    byteRange: { start: number; end: number } | null
  ): Promise<vscode.TextEdit[] | undefined> {
    const text = document.getText();
    const call = await runDefFormat(text, byteRange ? { byteRange } : undefined);
    if (call.status !== 'ok') {
      return undefined;
    }
    if (call.result.edits.length === 0) {
      return undefined;
    }
    const edits = defFormatEditsToTextEdits(
      text,
      call.result.edits,
      (startUtf16, endUtf16) =>
        new vscode.Range(document.positionAt(startUtf16), document.positionAt(endUtf16))
    );
    return edits.map(item => ({ range: item.range as vscode.Range, newText: item.newText }));
  }
}
