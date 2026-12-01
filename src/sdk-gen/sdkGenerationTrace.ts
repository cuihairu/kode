/**
 * SDK artifact engine provenance (IDE-SDK-004): the generated file header
 * records the version and git commit of the input engine, so the artifact
 * traces back to the input version; when probing fails the unknown literal is
 * written — no guessing, no blanks. The probe side reuses
 * engineApiMetadata.readEngineApiMetadata (version macros + git rev-parse,
 * already with an unknown fallback); this module only normalizes the trace
 * and formats the header lines; wiring lives in extension.ts (which has the
 * profile side; the engine root comes from the profile record).
 */

export const SDK_ENGINE_TRACE_UNKNOWN = 'unknown';

/** Engine provenance of the SDK artifact: version and commit; unprobed = unknown literal */
export interface SdkEngineTrace {
  engineVersion: string;
  engineCommit: string;
}

/** Normalize engine metadata (returned by the probe side) into a trace: empty/missing fields become unknown field by field */
export function makeSdkEngineTrace(
  metadata: { version: string; commit: string } | null | undefined
): SdkEngineTrace {
  const value = (field: string | undefined): string =>
    field && field.length > 0 ? field : SDK_ENGINE_TRACE_UNKNOWN;
  return {
    engineVersion: value(metadata?.version),
    engineCommit: value(metadata?.commit)
  };
}

/** The two engine-provenance header lines of the artifact (version/commit, one line each, with the comment prefix) */
export function formatSdkEngineTraceLines(trace: SdkEngineTrace): string[] {
  return [`// 引擎版本: ${trace.engineVersion}`, `// 引擎提交: ${trace.engineCommit}`];
}
