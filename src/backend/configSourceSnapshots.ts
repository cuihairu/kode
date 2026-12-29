import { normalizeRootPath } from './rootPathNormalize';
import type { ConfigSourceSnapshot } from './configSourceDiscovery';

const current = new Map<string, ConfigSourceSnapshot>();
const listeners = new Set<(root: string) => void>();
export function configSources(root: string) { return current.get(normalizeRootPath(root)); }
export function publishConfigSources(root: string, snapshot?: ConfigSourceSnapshot) {
  const key = normalizeRootPath(root);
  if (snapshot) { current.set(key, snapshot); } else if (!current.delete(key)) { return; }
  for (const listener of listeners) { listener(root); }
}
export function onConfigSourcesChanged(listener: (root: string) => void) {
  listeners.add(listener);
  return { dispose() { listeners.delete(listener); } };
}

/** One export per prepared input. A failed or abandoned version can be retried. */
export class ConfigPublication {
  private active?: { key: string; work: Promise<void> };
  clear() { this.active = undefined; }
  run(key: string, cancelled: () => boolean, publish: () => Promise<void>): Promise<void> {
    if (this.active?.key === key) { return this.active.work; }
    const work = Promise.resolve().then(async () => {
      if (!cancelled()) { await publish(); }
      if (cancelled() && this.active?.work === work) { this.clear(); }
    }).catch(error => {
      if (this.active?.work === work) { this.clear(); }
      throw error;
    });
    this.active = { key, work };
    return work;
  }
}
