/**
 * Background warmup controller (the BG-WARM batch).
 *
 * Pain point: kode's index-dependent panels (dependency graph/flow graph/call chain etc.) only scan and analyze
 * when first opened, so opening waits a long time. The change: after activate (once the workspace gate admits),
 * the full index/instance-analysis pipeline starts in the background; panels open read-only from the cache —
 * during warmup they show progress + partial results, reusing the running task instead of restarting.
 *
 * Design criteria:
 * - Stages run sequentially, yielding the main thread between stages (setImmediate macrotask boundaries, same
 *   source as EVT-012's yielding cadence); stages with per-item workloads use mapWithConcurrency
 *   bounded concurrency (KR-AUD-35 criteria: a cap constant, unbounded parallelism forbidden).
 * - Artifact face: stages declare the artifact keys they will publish via expectedArtifacts and register
 *   running at stage start — what panels get through artifact() is the same running Promise (reuse, no
 *   recompute); after completion peekArtifact() reads the cache only.
 * - Failure stops fast (later stages do not run, the whole thing failed); cancellation likewise (the whole
 *   thing cancelled). Neither writes the completion marker, so the next session reruns as usual.
 * - Completion (all stages done) writes the workspaceState marker: {generation, completedAt,
 *   durationMs, stages} — first run/upgrade rebuilds are recorded honestly via firstRun/upgraded,
 *   changing nothing about the existing KR-AUD-34 (discovery-chain session cache)/KR-AUD-36 (layout
 *   cache criteria) semantics, only moving the timing.
 * - This module has zero vscode imports (outside type comments); assembly happens in extension.ts, and the
 *   status bar progress (a withProgress Window slot, cancellable) is wired by the assembly layer.
 */

/** Warmup sweep bounded concurrency cap (KR-AUD-35: rebuild's unbounded concurrency is a known audit item; the pipeline side caps via a constant) */
export const WARMUP_SCAN_CONCURRENCY = 4;

/** The workspaceState completion marker key */
export const warmupMarkerKey = 'kbengine.backgroundWarmup.completed';

export interface WarmupStageContext {
  /** The cancellation flag (after the controller cancels, later stages never start; long stages can check inside) */
  readonly token: { readonly isCancellationRequested: boolean };
  /** The per-stage bounded concurrency cap (KR-AUD-35 criteria: cap constants delivered through controller configuration) */
  readonly concurrency: number;
  /** Per-stage progress detail (passed through by the assembly layer to the status bar message) */
  report(detail: string): void;
  /**
   * Registers artifacts as running at stage start (the dynamic inventory face: inventories only known at runtime,
   * like entity keys, register before per-item computation — a panel opened mid-way reads running (a progress
   * page + reuse of the running task), not missing (which would start a fresh computation). Keys already in a
   * terminal state are never rewritten.
   */
  declare(key: string): void;
  /** Publishes artifacts (panels read the cache only) */
  publish<T>(key: string, value: T): void;
}

export interface WarmupStageDef {
  readonly key: string;
  readonly label: string;
  run(ctx: WarmupStageContext): Promise<void>;
  /** Artifact keys registered running at stage start (panels can reuse running tasks during warmup) */
  readonly expectedArtifacts?: readonly string[];
  /**
   * BG-WARM index disk cache (2026-11-18): this stage is taken over by a disk cache hit (skipping the
   * resweep). The assembly layer sets it before start() per the recovery result; snapshot projects per stage, and
   * the status bar progress/completion summary shows "cached" accordingly.
   */
  cached?: boolean;
}

export type WarmupStageState = 'pending' | 'running' | 'done' | 'cancelled' | 'failed';

export interface WarmupStageSnapshot {
  readonly key: string;
  readonly label: string;
  readonly state: WarmupStageState;
  readonly error?: string;
  /** This stage is taken over by a disk cache hit (BG-WARM index disk cache) */
  readonly cached?: boolean;
}

export type WarmupState = 'idle' | 'running' | 'completed' | 'cancelled' | 'failed';

export interface WarmupSnapshot {
  readonly state: WarmupState;
  /** No completion marker from the last session = first run (rebuild fully backgrounded) */
  readonly firstRun: boolean;
  /** Marker exists but generation differs = upgrade rebuild (fully backgrounded) */
  readonly upgraded: boolean;
  readonly completedStages: number;
  readonly totalStages: number;
  readonly stages: readonly WarmupStageSnapshot[];
  /** Display name of the current running stage (for status bar progress) */
  readonly currentLabel: string | null;
}

export interface WarmupArtifactPeek<T> {
  readonly state: 'missing' | 'running' | 'done' | 'failed' | 'cancelled';
  readonly value?: T;
}

export interface WarmupWorkspaceStateLike {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): Thenable<void> | void;
}

/** Read-only cache view for panels (injected at panel construction; the controller is this shape) */
export interface PanelWarmupSource {
  peekArtifact<T>(key: string): WarmupArtifactPeek<T>;
  artifact<T>(key: string): Promise<T | undefined>;
  snapshot(): WarmupSnapshot;
}

export interface BackgroundWarmupMarker {
  readonly generation: string;
  readonly completedAt: string;
  readonly durationMs: number;
  readonly stages: readonly string[];
}

export interface BackgroundWarmupOptions {
  readonly stages: readonly WarmupStageDef[];
  readonly workspaceState: WarmupWorkspaceStateLike;
  /** Generation (extension version + workspace root fingerprint): an upgrade/root change counts as a new rebuild round */
  readonly generation: string;
  readonly markerKey?: string;
  /** Push on each state settlement (assembly layer wires it to status bar progress) */
  readonly onDidChange?: (snapshot: WarmupSnapshot) => void;
  /** Yield boundary between stages (test injection; production uses the setImmediate macrotask) */
  readonly yieldBetweenStages?: () => Promise<void>;
  /** Default mapWithConcurrency cap inside stages */
  readonly concurrency?: number;
}

export type WarmupFinalState = 'completed' | 'cancelled' | 'failed';

interface ArtifactEntry {
  state: 'running' | 'done' | 'failed' | 'cancelled';
  promise?: Promise<unknown>;
  value?: unknown;
}

export interface MapWithConcurrencyOptions {
  /**
   * Stop predicate checked before taking the next item (cancellation face): true means no new items
   * are taken, in-flight items settle as usual. Untaken result slots stay undefined (callers read
   * them as "unprocessed").
   */
  readonly stop?: () => boolean;
}

/**
 * Bounded-concurrency map (KR-AUD-35): a cap constant throttles, the next item is taken as slots
 * free up. A worker throw rejects the whole batch (callers handle it), concurrency slots release
 * correctly; once stop is true no new items are taken.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  options: MapWithConcurrencyOptions = {}
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const lanes = Math.max(1, Math.min(limit, items.length));
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      if (options.stop?.()) {
        return;
      }
      const index = next;
      next += 1;
      results[index] = await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: lanes }, lane));
  return results;
}

const defaultYield = (): Promise<void> => new Promise(resolve => { setImmediate(resolve); });

export class BackgroundWarmupController implements PanelWarmupSource {
  private readonly stageStates: Array<{ key: string; label: string; state: WarmupStageState; error?: string }> = [];
  private readonly artifacts = new Map<string, ArtifactEntry>();
  private readonly expectedKeys = new Map<string, readonly string[]>();
  // Artifact keys registered dynamically per stage (declare face): merged with expectedKeys at stage settlement —
  // stage failure/cancellation settles these keys too, so panels never keep dangling keys stuck on running.
  private readonly declaredKeysByStage = new Map<string, Set<string>>();
  private runPromise?: Promise<WarmupFinalState>;
  private state: WarmupState = 'idle';
  private cancellationRequested = false;
  private startedAt = 0;
  private readonly firstRun: boolean;
  private readonly upgraded: boolean;

  constructor(private readonly options: BackgroundWarmupOptions) {
    for (const stage of options.stages) {
      this.stageStates.push({ key: stage.key, label: stage.label, state: 'pending' });
      if (stage.expectedArtifacts) {
        this.expectedKeys.set(stage.key, stage.expectedArtifacts);
      }
    }
    const previous = options.workspaceState.get<BackgroundWarmupMarker>(options.markerKey ?? warmupMarkerKey);
    this.firstRun = !previous;
    this.upgraded = previous !== undefined && previous.generation !== options.generation;
  }

  /** Starts the warmup (idempotent): a running/finished round reuses the same Promise, never resweeps. */
  start(): Promise<WarmupFinalState> {
    if (this.runPromise) {
      return this.runPromise;
    }
    const run = this.runStages();
    this.runPromise = run;
    return run;
  }

  private async runStages(): Promise<WarmupFinalState> {
    this.state = 'running';
    this.startedAt = Date.now();
    this.emit();
    const yieldBoundary = this.options.yieldBetweenStages ?? defaultYield;
    // Cancellation flag getter face: the arrow captures the controller instance (inside a getter body this would rebind to the token)
    const isCancelled = (): boolean => this.isCancelled();
    for (let index = 0; index < this.options.stages.length; index += 1) {
      const stage = this.options.stages[index];
      if (this.cancellationRequested) {
        this.stageStates[index].state = 'cancelled';
        continue;
      }
      if (index > 0) {
        // Yield the main thread between stages: macrotask boundary, a long pipeline never blocks interaction
        await yieldBoundary();
        if (this.cancellationRequested) {
          this.stageStates[index].state = 'cancelled';
          continue;
        }
      }
      const record = this.stageStates[index];
      record.state = 'running';
      for (const key of this.expectedKeys.get(stage.key) ?? []) {
        this.registerRunning(key);
      }
      this.emit();
      try {
        await stage.run({
          token: { get isCancellationRequested(): boolean { return isCancelled(); } },
          concurrency: this.options.concurrency ?? WARMUP_SCAN_CONCURRENCY,
          report: () => undefined,
          declare: key => this.declareArtifact(stage.key, key),
          publish: (key, value) => this.publish(key, value)
        });
        record.state = 'done';
        this.resolveRunning(stage.key, 'done');
      } catch (error) {
        record.state = 'failed';
        record.error = error instanceof Error ? error.message : String(error);
        this.resolveRunning(stage.key, 'failed');
        this.state = 'failed';
        this.emit();
        return 'failed';
      }
      this.emit();
    }
    if (this.cancellationRequested) {
      this.state = 'cancelled';
      this.emit();
      return 'cancelled';
    }
    this.state = 'completed';
    const marker: BackgroundWarmupMarker = {
      generation: this.options.generation,
      completedAt: new Date().toISOString(),
      durationMs: Date.now() - this.startedAt,
      stages: this.options.stages.map(stage => stage.key)
    };
    await this.options.workspaceState.update(this.options.markerKey ?? warmupMarkerKey, marker);
    this.emit();
    return 'completed';
  }

  /** Token cancellation flag: the controller settles at stage boundaries; ctx.token always reflects the real flag. */
  private isCancelled(): boolean {
    return this.cancellationRequested;
  }

  cancel(reason = 'warmup-cancelled'): void {
    if (this.cancellationRequested) {
      return;
    }
    this.cancellationRequested = true;
    void reason;
    // Running artifact registrations each settle to cancelled via settleEntry: waiters (panels already open calling artifact())
    // resolve to undefined immediately and fall back to on-demand computation, instead of holding the original Promise until the stage finishes on its own.
    for (const [key, entry] of [...this.artifacts.entries()]) {
      if (entry.state === 'running') {
        this.settleEntry(key, 'cancelled');
      }
    }
    this.emit();
  }

  snapshot(): WarmupSnapshot {
    const completedStages = this.stageStates.filter(stage => stage.state === 'done').length;
    const running = this.stageStates.find(stage => stage.state === 'running');
    return {
      state: this.state,
      firstRun: this.firstRun,
      upgraded: this.upgraded,
      completedStages,
      totalStages: this.stageStates.length,
      stages: this.stageStates.map((stage, index) => ({
        key: stage.key,
        label: stage.label,
        state: stage.state,
        ...(stage.error !== undefined ? { error: stage.error } : {}),
        // cached is read on the fly (the assembly layer sets it before start() based on the disk cache recovery result,
        // which is later than controller construction) — the stageStates construction-time snapshot does not include this face
        ...(this.options.stages[index]?.cached ? { cached: true } : {})
      })),
      currentLabel: running ? running.label : null
    };
  }

  peekArtifact<T>(key: string): WarmupArtifactPeek<T> {
    const entry = this.artifacts.get(key);
    if (!entry) {
      return { state: 'missing' };
    }
    if (entry.state === 'running') {
      return { state: 'running' };
    }
    if (entry.state === 'done') {
      return { state: 'done', value: entry.value as T };
    }
    return { state: entry.state };
  }

  /** Panel artifact fetch: running reuses the same Promise (no recompute), done reads directly, missing/failed/cancelled -> undefined. */
  async artifact<T>(key: string): Promise<T | undefined> {
    const entry = this.artifacts.get(key);
    if (!entry) {
      return undefined;
    }
    if (entry.state === 'done') {
      return entry.value as T;
    }
    if (entry.state === 'running' && entry.promise) {
      const value = await entry.promise;
      return value as T | undefined;
    }
    return undefined;
  }

  /**
   * Stage declaration face: unregistered keys register as running; already-terminal/running keys are
   * kept as-is (never reopened). Declarations are also recorded into the owning stage's key set —
   * the stage teardown (including failure/cancellation) settles them together.
   */
  private declareArtifact(stageKey: string, key: string): void {
    const declared = this.declaredKeysByStage.get(stageKey) ?? new Set<string>();
    declared.add(key);
    this.declaredKeysByStage.set(stageKey, declared);
    if (!this.artifacts.has(key)) {
      this.registerRunning(key);
    }
  }

  private registerRunning(key: string): void {
    const existing = this.artifacts.get(key);
    if (existing && existing.state !== 'running') {
      return;
    }
    let resolve!: (value: unknown) => void;
    const promise = new Promise<unknown>(resolver => { resolve = resolver; });
    this.artifacts.set(key, { state: 'running', promise });
    void (promise as Promise<unknown>);
    // The resolve handle rides on the entry: fulfilled at publish/terminal settlement
    (this.artifacts.get(key) as ArtifactEntry & { __resolve?: (value: unknown) => void }).__resolve = resolve;
  }

  private settleEntry(key: string, state: 'done' | 'failed' | 'cancelled', value?: unknown): void {
    const entry = this.artifacts.get(key);
    // Terminal states only once: only running entries can settle — a late publish after cancellation/failure never flips the entry back
    // to done (cancelled does not revive), and done entries are never rewritten by stage teardown.
    if (!entry || entry.state !== 'running') {
      return;
    }
    const resolve = (entry as ArtifactEntry & { __resolve?: (value: unknown) => void }).__resolve;
    entry.state = state;
    if (state === 'done') {
      entry.value = value;
    }
    entry.promise = undefined;
    if (resolve) {
      resolve(state === 'done' ? value : undefined);
    }
  }

  /**
   * Stage teardown: both key batches — expectedArtifacts (static declarations) and declare (runtime
   * dynamic registrations) — settle together. When a stage throws, dynamic keys land failed too, panel
   * waiters immediately get empty values and fall back to on-demand computation, and no keys stay
   * dangling on running forever; already-terminal keys are blocked by settleEntry's running gate.
   */
  private resolveRunning(stageKey: string, outcome: 'done' | 'failed' | 'cancelled'): void {
    const keys = new Set<string>([
      ...(this.expectedKeys.get(stageKey) ?? []),
      ...(this.declaredKeysByStage.get(stageKey) ?? [])
    ]);
    for (const key of keys) {
      this.settleEntry(key, outcome);
    }
    this.declaredKeysByStage.delete(stageKey);
  }

  private publish<T>(key: string, value: T): void {
    // Dynamic artifacts without declared expectedArtifacts (flowGraph:<entity> keys only known at runtime)
    // register on first publish; later peek/artifact reads stay cache-only too.
    if (!this.artifacts.has(key)) {
      this.registerRunning(key);
    }
    this.settleEntry(key, 'done', value);
    this.emit();
  }

  private emit(): void {
    this.options.onDidChange?.(this.snapshot());
  }
}
