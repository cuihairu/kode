import type * as vscode from 'vscode';

/**
 * KODE-PERF-001 flow-sensitive parse cache key: keyed by "document instance
 * identity + version".
 *
 * Why not uri|version: after vscode closes and reopens a document with the
 * same name, version resets to 1 (the content may differ), so uri|version
 * collides across instances and would hit the old document's parse result →
 * wrong resolution. The test double's same-name documents (same fileName)
 * default to version undefined and collide the same way. A WeakMap gives every
 * TextDocument instance a monotonically increasing id that never collides
 * across instances; editing the same instance increments version → the key
 * changes with the content → the cache invalidates correctly.
 */
const documentInstanceIds = new WeakMap<object, number>();
let nextDocumentInstanceId = 1;

export function flowVersionKeyForDocument(document: vscode.TextDocument): string {
  let id = documentInstanceIds.get(document);
  if (id === undefined) {
    id = nextDocumentInstanceId;
    nextDocumentInstanceId += 1;
    documentInstanceIds.set(document, id);
  }
  return `${id}|${document.version}`;
}
