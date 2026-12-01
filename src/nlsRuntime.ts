// KODE-I18N-002 runtime copy internationalisation: shared common implementation nlsRuntime.
//
// The runtime copy of the six presentation faces (Provider/Diagnostics/QuickPick/Notification/Output/Webview)
// all goes through l10nText() for words (wrapping vscode.l10n.t, same mechanism as the existing
// quick fix category label batch): key = English source string, zh-cn is provided by
// l10n/bundle.l10n.zh-cn.json; on a real VS Code English locale with no matching bundle
// t() returns the English source string as is. Missing-key fallback behaviour = fall back to the English source string, never an empty string or a bare key
// (asserted by tests/nlsRuntime.test.ts). The per-face wiring batches follow the existing contract
// (tests/categoryI18n.test.ts): en/zh key sets fully equal, source strings fully covered, no dead keys.
import * as vscode from 'vscode';

/** Word lookup arguments: actual values for {name} placeholders (real vscode.l10n translation replacement semantics) */
export type NlsArgs = Record<string, string | number | boolean>;

/**
 * Runtime copy lookup: the single entry point for user-visible strings on all presentation faces.
 * An English system returns the English source string, a Chinese system returns the zh-cn bundle translation, a missing key
 * falls back to the English source string.
 */
export function l10nText(message: string, args?: NlsArgs): string {
  return args === undefined ? vscode.l10n.t(message) : vscode.l10n.t(message, args);
}
