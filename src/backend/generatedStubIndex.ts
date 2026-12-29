import { promises as fs } from 'fs';
import { normalizeRootPath } from './rootPathNormalize';

type Entry = { source: string; version: number; text?: string; pending?: Promise<void> };
export class GeneratedStubIndex {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  private readonly verified = new Map<string, { version: number; sourceTime: number; stubTime: number }>();

  // A value-only edit advances the source mtime without changing its type.
  // Reuse is valid only for this exact pair of files and inference generation.
  verifyReuse(file: string, version: number, sourceTime: number, stubTime: number) {
    const key = normalizeRootPath(file);
    this.verified.set(key, { version, sourceTime, stubTime });
    if (this.verified.size > 4096) { this.verified.delete(this.verified.keys().next().value!); }
  }
  constructor(private readonly limit = 128) {}
  invalidate(file: string) {
    const key = normalizeRootPath(file);
    this.verified.delete(key);
    this.drop(key);
  }
  private drop(key: string) {
    this.bytes -= this.entries.get(key)?.text?.length ?? 0;
    this.entries.delete(key);
  }
  clear() { this.verified.clear(); this.entries.clear(); this.bytes = 0; }
  read(source: string, file: string, version: number, ready: () => void): string | null {
    const key = normalizeRootPath(file);
    const current = this.entries.get(key);
    if (current?.source === source && current.version === version) { return current.text ?? null; }
    this.drop(key);
    const entry: Entry = { source, version };
    this.entries.set(key, entry);
    while (this.entries.size > this.limit) { this.drop(this.entries.keys().next().value!); }
    entry.pending = this.load(source, file, version).then(text => {
      if (this.entries.get(key) !== entry) { return; }
      if (text === undefined) { this.invalidate(key); return; }
      entry.text = text;
      this.bytes += text.length;
      while (this.bytes > 8 * 1024 * 1024 && this.entries.size > 1) {
        this.drop(this.entries.keys().next().value!);
      }
      ready();
    }).catch(() => { if (this.entries.get(key) === entry) { this.invalidate(key); } });
    return null;
  }
  async settled() { await Promise.all([...this.entries.values()].map(e => e.pending)); }
  private async load(source: string, file: string, version: number) {
    const [before, input] = await Promise.all([fs.stat(file), fs.stat(source)]);
    const proof = this.verified.get(normalizeRootPath(file));
    if (before.mtimeMs < input.mtimeMs && !(proof?.version === version &&
        proof.sourceTime === input.mtimeMs && proof.stubTime === before.mtimeMs)) { return; }
    const text = await fs.readFile(file, 'utf8');
    const [after, current] = await Promise.all([fs.stat(file), fs.stat(source)]);
    if (before.mtimeMs !== after.mtimeMs || before.size !== after.size ||
        input.mtimeMs !== current.mtimeMs || input.size !== current.size) { return; }
    return text;
  }
}
export const generatedIndex = new GeneratedStubIndex();
