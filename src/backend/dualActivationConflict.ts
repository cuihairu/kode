/**
 * Two Kode IDs co-activation detection (IDE-REL-001): only "actually
 * co-activated" (both Kode-family extension IDs isActive in the current
 * extension host window) counts as a conflict; installed but not activated
 * (enabled without a lazy activation trigger, or disabled — disabled
 * extensions never enter extensions.all, so the collection side naturally
 * cannot see them) is not a conflict and is honestly listed separately under
 * inactiveInstalledIds, never falsely reported. Collection
 * (vscode.extensions.all filtered to the Kode family) is wired in
 * extension.ts; this module only decides and renders the notice, tests need
 * zero stubs.
 */

/** Activation fact of a single Kode-family extension (collected from vscode.extensions.all) */
export interface ExtensionActivationFact {
  id: string;
  /** Whether it is active in the current extension host window */
  isActive: boolean;
}

export interface DualActivationVerdict {
  /** True only for actual co-activation (>= 2 isActive) */
  conflict: boolean;
  /** Actually active IDs (lexicographic; only these are conflict evidence) */
  activeIds: string[];
  /** Installed (in extensions.all) but inactive IDs (listed honestly, not a conflict) */
  inactiveInstalledIds: string[];
}

export function detectDualActivation(
  facts: ReadonlyArray<ExtensionActivationFact>
): DualActivationVerdict {
  const activeIds = facts.filter(fact => fact.isActive).map(fact => fact.id).sort();
  const inactiveInstalledIds = facts.filter(fact => !fact.isActive).map(fact => fact.id).sort();
  return {
    conflict: activeIds.length >= 2,
    activeIds,
    inactiveInstalledIds
  };
}

/** Conflict notice copy: names the actually co-activated IDs; null when there is no conflict (zero disturbance) */
export function formatDualActivationWarning(verdict: DualActivationVerdict): string | null {
  if (!verdict.conflict) {
    return null;
  }
  return `检测到两个 Kode 扩展同时激活:${verdict.activeIds.join('、')}——请禁用其一,避免重复索引与命令冲突`;
}
