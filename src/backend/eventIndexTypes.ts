/**
 * Pure data types of the event index (IDE-ARC-002 extraction): this module does not depend on vscode.
 * Event syntax analysis (eventApi) and the index implementation (workspaceIndex) talk to each other
 * through the small EventCallIndex interface -- providers only consume members of this interface
 * and no longer import the whole index implementation.
 *
 * RUST-004-W3: readiness/cancellation semantics run through the interface face -- decorated queries
 * carry the budget race and cancellation (calls already accumulated while not ready still flow as
 * partial-real; ready is only an annotation), and the readiness notification lets consumers refresh
 * automatically once the initial scan completes (one cannot just add an annotation method without
 * changing the callers).
 */
import type { ColdIndexToken } from '../coldIndexReadiness';

/** A single event call (syntax analysis product; the offset lands on the last segment of the event name) */
export type EventCall = { api: 'addEvent' | 'registerEvent' | 'emitEvent' | 'removeEvent' | 'deregisterEvent'; event: string; eventOffset: number; callback?: string; callbackOffset?: number }

/** Event call on the index side: carries the file and its line, consumers no longer read the disk to convert */
export interface IndexedEventCall {
  readonly file: string;
  readonly call: EventCall;
  /** Line of eventOffset (computed at index build time, consumers no longer read the disk to convert) */
  readonly line: number;
}

/** Decorated query result: calls always flow for real (when not ready, calls already accumulated by the event-driven face
 * still flow, partial-real -- forcing an empty family would drop real content); ready is only an annotation (not built != empty result). */
export interface EventCallsMarkedQuery {
  readonly calls: readonly IndexedEventCall[];
  readonly ready: boolean;
}

/** Readiness notification subscription handle (dispose unsubscribes) */
export interface EventIndexReadySubscription {
  dispose(): void;
}

/** Event index consumption face (IDE-EVT-012 shared index): the implementation is provided by the injector, providers do not own an instance */
export interface EventCallIndex {
  /** All event calls (offline programmatic semantics: hard-await the initial scan to complete) */
  allEventCalls(): Promise<readonly IndexedEventCall[]>;
  /**
   * Decorated query (RUST-004-W3): with a token it goes through the cold-index budget race -- cancelled -> null;
   * budget exhausted -> the accumulated partial real calls + ready:false (the initial scan keeps warming up in the background);
   * ready -> the full set + ready:true. Without a token it waits for the full set (offline semantics). An initial scan failure
   * is thrown as is, not swallowed into an empty result.
   */
  allEventCallsMarked(token?: ColdIndexToken, budgetMs?: number): Promise<EventCallsMarkedQuery | null>;
  /** Readiness notification: called back when the initial scan completes (not ready -> ready) or the index is discarded; consumers re-render on it (can refresh once complete). */
  onReady(listener: () => void): EventIndexReadySubscription;
}
