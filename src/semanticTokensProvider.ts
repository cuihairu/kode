// SemanticTokens provider wiring face (RUST-144 batch 4): python file structure symbols
// (class/function/method/parameter/macro) handed to VSCode semantic highlighting. The decision core
// is in src/backend/semanticTokens.ts (same source as the Rust semantic_tokens.rs golden comparison);
// this face only does the configuration gate + caching by "document instance + version" (RUST-144 batch 3 cost evaluation
// conclusion: the bulk of incremental cost is span extraction, not encoding; a typical entity file 1.9ms, a pathological
// large file in the hundreds of ms, so recomputation should only happen on version changes) + encoding/boxing. Token types/modifiers
// all use VSCode standard builtin names (class/function/method/parameter/macro and
// declaration/async), themes provide the colours, no contributes.semanticTokenTypes
// declaration face. Off by default: python semantic tokens are usually provided by Pylance; on by default it would
// compete with it; the conflict matrix ruling is RUST-148, opt-in until then.
import * as vscode from 'vscode';
import { flowVersionKeyForDocument } from './flowVersionKey';
import {
  buildSemanticTokenSpans,
  encodeSemanticTokens,
  SEMANTIC_TOKEN_MODIFIERS,
  SEMANTIC_TOKEN_TYPES
} from './backend/semanticTokens';

/**
 * legend: the type/modifier order is the encoding index, same source as the decision core constants; do not maintain separately.
 * Built at registration time rather than at module top level -- the vscode stand-in of the bundle-loading smoke test provides
 * classes only on demand, and a top-level `new` would blow up at import (nightly 2026-11-12 regression gate criteria).
 */
export function buildSemanticTokensLegend(): vscode.SemanticTokensLegend {
  return new vscode.SemanticTokensLegend(
    [...SEMANTIC_TOKEN_TYPES],
    [...SEMANTIC_TOKEN_MODIFIERS]
  );
}

/** Version cache cap: same criteria as the KODE-PERF-001 LRU (8 slots), guarding against accumulation across documents and versions */
const VERSION_CACHE_LIMIT = 8;

export class SemanticTokensProvider implements vscode.DocumentSemanticTokensProvider {
  private readonly cache = new Map<string, Uint32Array>();

  provideDocumentSemanticTokens(
    document: vscode.TextDocument
  ): vscode.ProviderResult<vscode.SemanticTokens> {
    if (!vscode.workspace.getConfiguration('kbengine').get<boolean>('semanticTokens.enabled', false)) {
      return new vscode.SemanticTokens(new Uint32Array(0));
    }
    const key = flowVersionKeyForDocument(document);
    const cached = this.cache.get(key);
    if (cached) {
      return new vscode.SemanticTokens(cached);
    }
    const spans = buildSemanticTokenSpans(document.getText());
    const encoded = new Uint32Array(encodeSemanticTokens(spans));
    this.cache.set(key, encoded);
    if (this.cache.size > VERSION_CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) {
        this.cache.delete(oldest);
      }
    }
    return new vscode.SemanticTokens(encoded);
  }
}
