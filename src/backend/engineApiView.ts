import * as crypto from 'crypto';
import * as path from 'path';
import { processApiSymbols, type PythonProcess, type ProcessApiSymbol } from './pythonProcess';

export interface EngineApiViewIdentity {
  /** Resolved engine root; two SDK checkouts always receive separate views. */
  engineRoot: string;
  /** Detected or configured engine version, kept verbatim for invalidation. */
  engineVersion: string;
  process: PythonProcess;
  /** Digest of only the selected process's public API manifest. */
  manifestFingerprint: string;
}

function canonicalEngineRoot(root: string): string {
  const resolved = path.resolve(root).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function processApiManifestFingerprint(symbols: readonly ProcessApiSymbol[]): string {
  const normalized = [...symbols]
    .map(({ name, kind, signature }) => [name, kind, signature] as const)
    .sort(([left], [right]) => left.localeCompare(right));
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

/**
 * Stable cache identity for a single engine process API view. UI language and
 * translated documentation are intentionally excluded: they affect rendering,
 * not the engine API index.
 */
export function buildEngineApiViewIdentity(
  engineRoot: string,
  engineVersion: string,
  role: PythonProcess,
  symbols: readonly ProcessApiSymbol[] = processApiSymbols(role)
): EngineApiViewIdentity {
  return {
    engineRoot: canonicalEngineRoot(engineRoot),
    engineVersion,
    process: role,
    manifestFingerprint: processApiManifestFingerprint(symbols)
  };
}

export function engineApiViewKey(identity: EngineApiViewIdentity): string {
  return JSON.stringify([
    identity.engineRoot,
    identity.engineVersion,
    identity.process,
    identity.manifestFingerprint
  ]);
}
