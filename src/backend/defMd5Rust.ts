// C-18: the wiring face for the engine's authoritative Rust def-MD5 implementation — `$/kode/def/md5`.
//
// Boundary (mirrors IDE-RUST-008 "input collection stays in TS, derivation belongs to Rust"): def traversal and the composite MD5
// belong to Rust (the engine's EntityDef::md5() is the only implementation); TS only collects the inputs (types.xml /
// entities.xml / raw def text / alias.xml / component-script presence) and wraps the RPC. When Rust
// is unavailable (no gate / serverPath unset / call failed / shape invalid) it returns null and the caller
// falls back to "do not negotiate the engine digest" (unknown stays unknown, never guessed; see hotReloadDefHash).
//
// Boundary against the IDE's internal hash systems: hashDefContent (sha256 raw-text fingerprint) and
// structuralFingerprintHash (semanticHash) are IDE-local reconciliation; the engine composite MD5 in this module
// uses **different inputs and a different algorithm** — never compare across the two families.

import { getKodeCoreShadowGate } from './kodeCoreShadowFaces';

/** Input payload of Rust `$/kode/def/md5` (mirrors the md5_handler JSON shape) */
export interface DefMd5RustParams {
  /** Raw entity_defs/types.xml text */
  typesXml: string;
  /** Raw scripts/entities.xml text */
  entitiesXml: string;
  /** Entity/interface/component name -> raw def text (no directory prefix) */
  defs: Record<string, string>;
  /** Raw entity_defs/alias.xml text (optional; empty string = absent) */
  aliasXml: string;
  /** Component-script presence, in the "base:Inventory" / "cell:Inventory" form */
  componentScripts: string[];
}

/** Provenance trace segments: field name + kbengine source file:line + hex for each byte segment */
export interface DefMd5TraceEntry {
  field: string;
  source: string;
  bytes: string;
}

/** Rust engine composite-MD5 output (algorithm is always 'md5', from the engine's EntityDef::md5) */
export interface DefMd5RustResult {
  /** Uppercase 32-hex in the engine getDigestStr() format */
  md5: string;
  algorithm: 'md5';
  /** Hex of the full byte stream (for auditing / debugging) */
  streamHex: string;
  trace: DefMd5TraceEntry[];
}

/**
 * Engine composite MD5 via Rust: call once collection is complete; returns a result byte-for-byte
 * identical to the engine's EntityDef::md5(); returns null when Rust is unavailable / failed /
 * shape-invalid. This is the only client-side entry for computing the engine-format MD5 (the
 * engine algorithm has a single implementation, Rust is authoritative, no TS mirror exists).
 */
export async function computeDefMd5InRust(
  params: DefMd5RustParams
): Promise<DefMd5RustResult | null> {
  const gate = getKodeCoreShadowGate();
  if (!gate) {
    return null;
  }
  const response = await gate.runInRust<DefMd5RustResult>('$/kode/def/md5', {
    typesXml: params.typesXml,
    entitiesXml: params.entitiesXml,
    defs: params.defs,
    aliasXml: params.aliasXml,
    componentScripts: params.componentScripts
  });
  if (!response.ok) {
    return null;
  }
  if (!shapeCheckDefMd5Result(response.result)) {
    return null;
  }
  return response.result;
}

function shapeCheckDefMd5Result(value: unknown): value is DefMd5RustResult {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const result = value as Record<string, unknown>;
  if (typeof result.md5 !== 'string' || result.algorithm !== 'md5') {
    return false;
  }
  // Engine getDigestStr() format: exactly 32 hex characters.
  if (!/^[0-9a-fA-F]{32}$/.test(result.md5)) {
    return false;
  }
  if (typeof result.streamHex !== 'string' || result.streamHex.length % 2 !== 0) {
    return false;
  }
  if (!Array.isArray(result.trace)) {
    return false;
  }
  return true;
}
