// C-22 delivery (1) follow-up: automatic entity_types.pyi regeneration controller for def additions/deletions/edits.
// Previously entity stubs were only regenerated on activation / managed directory events / the two content switch
// toggles, so after a .def edit the stub and source mirror stayed stale until the reload window (the C-22 acceptance
// "def edits update within <= 1 cycle" was not met). This layer only does event filtering and trailing-edge debouncing;
// the regeneration body (exportEntityTypeStubs) already carries the stubExport master gate and content comparison with
// zero writes, so repeated triggers have no side effects. Pure logic layer, no vscode import; the extension wiring
//
// feeds pythonIndexFileEvents file events in. Criteria (honest face): only the `.def` suffix is watched
// (types.xml/entities.xml changes affect annotations and mappings and belong to a later batch, not claimed); consecutive
// events are merged into one trailing-edge regeneration; dispose drops untriggered pending timers, no regeneration.

export interface EntityStubRegenHooks {
  /** Run the regeneration when the debounce expires (stub export + the caller's own plan refresh) */
  regenerate: () => void;
}

const DEFAULT_DEBOUNCE_MS = 400;

export class EntityStubRegenController {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly hooks: EntityStubRegenHooks,
    private readonly debounceMs: number = DEFAULT_DEBOUNCE_MS
  ) {}

  /** File event entry: non-.def is ignored immediately; .def resets the trailing-edge timer (same policy for add/delete/edit) */
  onFileEvent(fsPath: string): void {
    if (!fsPath.toLowerCase().endsWith('.def')) {
      return;
    }
    if (this.timer !== null) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.hooks.regenerate();
    }, this.debounceMs);
  }

  dispose(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
