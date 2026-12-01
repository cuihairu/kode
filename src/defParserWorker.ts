import { parentPort } from 'worker_threads';
import { parseDefDocument, type DefDocument } from './backend/defParser';

// IDE-REV-039: def XML parse worker entry — parse a single large def off the host thread
// (the vendored fast-xml-parser is one opaque block and cannot yield internally; measured 95-185ms at >=12k lines).
// The worker's standalone bundle holds its own parsedDocumentCache instance (module-level,
// defParser.ts:32); the host-side exported cache does not participate; the returned DefDocument is a pure plain-object
// graph (parent/document back-references form cycles; structured clone supports cycles and shared references, internal identity
// (node.document === document) survives the clone).

interface ParseRequest {
  id: number;
  text: string;
}

export interface DefParseReply {
  id: number;
  document?: DefDocument;
  error?: string;
}

parentPort?.on('message', (request: ParseRequest) => {
  try {
    parentPort?.postMessage({ id: request.id, document: parseDefDocument(request.text) });
  } catch (error) {
    parentPort?.postMessage({
      id: request.id,
      error: error instanceof Error ? error.message : String(error)
    });
  }
});
