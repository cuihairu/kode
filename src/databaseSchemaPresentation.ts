/**
 * schema virtual document publishing face (IDE-ARC-004 extraction): kbengine-db-schema virtual document
 * provider and uri assembly. Assembly and display only -- snapshot/rendering/location all delegated to
 * databaseSchema (adapter face); this module contains no table/column derivation.
 */
import * as vscode from 'vscode';
import {
  getDatabaseSchemaSnapshot,
  locateDatabaseSchemaLineInLines,
  renderDatabaseSchema,
  type DatabaseSchemaSnapshot
} from './databaseSchema';

export const KBENGINE_DATABASE_SCHEMA_SCHEME = 'kbengine-db-schema';

export class KBEngineDatabaseSchemaProvider implements vscode.TextDocumentContentProvider {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.onDidChangeEmitter.event;
  // IDE-SCH-010: each uri remembers "the generation on screen" rendering (snapshot + rows); reverse-jump location
  // takes line numbers only from the published generation -- display and jump share the source, no tearing on mid-way def/config changes
  private readonly publishedRenders = new Map<string, { snapshot: DatabaseSchemaSnapshot | null; lines: string[] }>();
  // AUD-056: closing a schema document releases the published generation of that URI (the second-level strong-reference cache
  // no longer holds without bound); still-open documents unaffected, same-generation location kept
  private readonly closeSubscription: { dispose(): void };

  constructor() {
    this.closeSubscription = vscode.workspace.onDidCloseTextDocument(document => {
      if (document.uri.scheme === KBENGINE_DATABASE_SCHEMA_SCHEME) {
        this.closeDocument(document.uri);
      }
    });
  }

  /** AUD-056: closing the document deletes the published rendering of that URI (row array + snapshot) */
  closeDocument(uri: vscode.Uri): void {
    this.publishedRenders.delete(uri.toString());
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const entityName = decodeURIComponent(uri.path.replace(/^\/+/, '').replace(/\.schema$/, ''));
    // AUD-055: root identity taken back from the URI query -- two URIs of the same-named entity A/B each carry their own root;
    // the snapshot must resolve by that root, roots never mixed
    const snapshot = getDatabaseSchemaSnapshot(entityName, parseDatabaseSchemaRoot(uri) ?? undefined);
    const lines = renderDatabaseSchema(snapshot).split('\n');
    this.publishedRenders.set(uri.toString(), { snapshot, lines });
    return lines.join('\n');
  }

  /** IDE-SCH-010: locate a table/field line on the published rendering; never published (not yet shown) returns null,
    the caller falls back to the standalone snapshot criteria (locateDatabaseSchemaLine) */
  locateInPublishedContent(uri: vscode.Uri, tableName: string, fieldName?: string): number | null {
    const published = this.publishedRenders.get(uri.toString());
    if (!published) {
      return null;
    }
    return locateDatabaseSchemaLineInLines(published.lines, tableName, fieldName);
  }

  /** IDE-SCH-010: snapshot of the published generation (for default table-name resolution), same generation as the on-screen text */
  getPublishedSnapshot(uri: vscode.Uri): DatabaseSchemaSnapshot | null | undefined {
    return this.publishedRenders.get(uri.toString())?.snapshot;
  }

  refresh(entityName?: string, workspaceRoot?: string | null): void {
    if (entityName) {
      // AUD-055: root-scoped refresh -- only touches the same-named entity documents under that root, never mis-refreshes another root's kind
      this.onDidChangeEmitter.fire(createDatabaseSchemaUri(entityName, workspaceRoot));
      return;
    }
    // IDE-SCH-005: no argument = re-fetch every open .schema document (table prefix/connection config switch
    // swaps in new table names immediately, no file save awaited; the snapshot face judged stale by the tablePrefix/generation axes)
    for (const document of vscode.workspace.textDocuments) {
      if (document.uri.scheme === KBENGINE_DATABASE_SCHEMA_SCHEME) {
        this.onDidChangeEmitter.fire(document.uri);
      }
    }
  }

  dispose(): void {
    // AUD-057: releasing the schema provider clears the publish records and unsubscribes events; repeated
    // dispose is idempotent (second clear/release calls have no side effects), location before a normal close untouched
    this.closeSubscription.dispose();
    this.publishedRenders.clear();
    this.onDidChangeEmitter.dispose();
  }
}

/** AUD-055: root identity taken back from the schema URI (query root parameter); no root returns null */
export function parseDatabaseSchemaRoot(uri: vscode.Uri): string | null {
  // URLSearchParams.get already decodes percent-encoding once (encodeURIComponent at uri build time),
  // no second decoding so paths containing % are not eaten
  return new URLSearchParams(uri.query).get('root');
}

export function createDatabaseSchemaUri(entityName: string, workspaceRoot?: string | null): vscode.Uri {
  const base = `${KBENGINE_DATABASE_SCHEMA_SCHEME}:/${encodeURIComponent(entityName)}.schema`;
  // AUD-055: root identity encoded into the query -- two different URIs for the same-named entity A/B, document identity distinguished by the full
  // URI (query included); no root (legacy path/tests) keeps the no-query original shape
  return workspaceRoot ? vscode.Uri.parse(`${base}?root=${encodeURIComponent(workspaceRoot)}`) : vscode.Uri.parse(base);
}

export function isDatabaseSchemaDocument(document: Pick<vscode.TextDocument, 'uri'>): boolean {
  return document.uri.scheme === KBENGINE_DATABASE_SCHEMA_SCHEME;
}
