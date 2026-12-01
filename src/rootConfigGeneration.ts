// IDE-SNP-010: root configuration generation. The scanned root set (workspace folders union assetsRoot) and
// the run-domain configuration (database connection / table prefix) are hidden inputs of a derived snapshot: the
// SNP-006 file version manifest only covers the file face; when roots/domain change an old snapshot still reads
// "files unchanged" and is wrongly reused. Here the root configuration gets one global monotonic generation --
// bumped at change points, recorded by the snapshot build, and consumers compare "current vs build" to decide staleness.
let rootConfigGeneration = 0;
let lastBumpReason = '';

export function getRootConfigGeneration(): number {
  return rootConfigGeneration;
}

/** Reason of the most recent bump (observation/diagnostics; empty string = never bumped) */
export function getRootConfigLastBumpReason(): string {
  return lastBumpReason;
}

/** Bump on root configuration change points (assetsRoot switch / workspace root set change / run-domain configuration change); returns the new generation */
export function bumpRootConfigGeneration(reason: string): number {
  rootConfigGeneration += 1;
  lastBumpReason = reason;
  return rootConfigGeneration;
}

/** Test face: reset to baseline (generation and reason) */
export function resetRootConfigGenerationForTests(): void {
  rootConfigGeneration = 0;
  lastBumpReason = '';
}
