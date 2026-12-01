import { readFileUtf8Recorded } from './fileReadMetrics';

/**
 * Text-fetch strategy of the config data diagnostic full scan (2026-11-24
 * Navigation flooding fix).
 *
 * openTextDocument is forbidden: opening files one by one fires
 * onDidOpenTextDocument, openWatcher queues deferred diagnostics + navigation
 * warm-up for every py file, and the 800ms debounce queues another full scan —
 * the scan feeds itself (a 49-file sample = two full scans, Navigation at 466
 * lines once). Already-open documents read the buffer (what you see is what
 * gets diagnosed, unsaved changes included); files that are not open go
 * through the shared raw-text cache straight to disk; disk reads strip the
 * BOM (document getText has no BOM, so the existing line/column/regex
 * conventions stay identical).
 */
interface ScanUri {
  readonly fsPath: string;
  toString(): string;
}

interface ScanDocument {
  readonly uri: { toString(): string };
  getText(): string;
}

export async function readConfigScanSourceText(
  uri: ScanUri,
  textDocuments: readonly ScanDocument[]
): Promise<string> {
  const uriString = uri.toString();
  const opened = textDocuments.find(document => document.uri.toString() === uriString);
  const text = opened ? opened.getText() : await readFileUtf8Recorded(uri.fsPath);
  return text.replace(/^\uFEFF/, '');
}
