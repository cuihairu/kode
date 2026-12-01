/**
 * KODE-RESP-009: drain-aware frame writer (pure core of the LSP stdio write backpressure).
 *
 * The old sendRaw ignored the false return of stdin.write -- when the server consumes slowly (corpus mirror flood against
 * synchronous ingest), frames pile up without bound in Node's internal stream buffer: unbounded memory, interactive
 * requests/cancellations queue behind the backlog and burn the timeout budget. Two rules in this writer:
 * 1. frame writes serialised (single chain FIFO, frame order = enqueue order, the relative order of requests/notifications is preserved);
 * 2. after a write returns false (pipe full), the next frame waits for drain -- the criterion trusts only the stream's authoritative
 *    writableNeedDrain state, no private waiting flag (the drain event may be consumed in a window with no listener, a private
 *    flag would park forever on an already-spent event) -- backpressure propagates reactively to the
 *    producer: callers of await drained()/notifyDrained (the corpus mirror waits per frame for the write to finish)
 *    are naturally rate-limited by the pipe, client buffer = OS pipe capacity + at most one frame (hard upper bound).
 * Any of drain/close/error releases (close/error is the fallback when the process dies, the chain never
 * hangs); write-face exceptions (EPIPE window of the exit race) are swallowed, failure semantics are rejected uniformly by the client's exit
 * path. Pure core, zero vscode; write face and event face injected.
 */

/** Write face and event face (inject the real child.stdin or a test stand-in; fetched at each frame write) */
export interface FrameWriterHooks {
  /** Write one frame; return value semantics same as stream.Writable.write (false = internal buffer over the limit) */
  write(frame: Buffer): boolean;
  /** The stream's authoritative drain state (writableNeedDrain for a real stdin): true = a drain event is pending */
  needDrain(): boolean;
  once(event: 'drain' | 'close' | 'error', listener: () => void): void;
  off(event: 'drain' | 'close' | 'error', listener: () => void): void;
}

export class FrameWriter {
  private chain: Promise<void> = Promise.resolve();
  private queuedFrames = 0;

  constructor(private readonly hooks: FrameWriterHooks) {}

  /** Enqueue one frame (FIFO; does not block the caller) */
  send(frame: Buffer): void {
    this.queuedFrames += 1;
    this.chain = this.chain
      .then(() => this.writeFrame(frame))
      .finally(() => {
        this.queuedFrames -= 1;
      });
  }

  /** Resolves once this frame (including all frames before it) has really been written (waited for drain when necessary) */
  drained(): Promise<void> {
    return this.chain;
  }

  /** Frames enqueued but not yet written (RESP-009 buffer upper-bound observation port; tests/observability) */
  get pendingFrames(): number {
    return this.queuedFrames;
  }

  private async writeFrame(frame: Buffer): Promise<void> {
    // the wait criterion trusts only the stream's authoritative state, no private waiting flag: after write=false, the 'drain'
    // event may fire in a window with no listener (the library semaphore separates two adjacent writes with setImmediate,
    // the event loop poll phase slips in; under full load the server drains the pipe exactly within that window) --
    // with a private flag still set while the event has already been consumed, waiting for 'drain' again hangs forever (the root cause
    // of the KODE-RESP-009 CI wedge). needDrain=false means the pipe is already empty, continue writing directly and self-heal.
    if (this.hooks.needDrain()) {
      await this.waitForDrain();
    }
    try {
      this.hooks.write(frame);
    } catch {
      // synchronous write failure in the exit race window: swallowed -- a response is already impossible, the client's exit path
      // rejects all in-flight requests uniformly (same as the old sendRaw catch criteria)
    }
  }

  private async waitForDrain(): Promise<void> {
    await new Promise<void>(resolve => {
      const done = (): void => {
        this.hooks.off('drain', done);
        this.hooks.off('close', done);
        this.hooks.off('error', done);
        resolve();
      };
      // subscribe first (no in-flight event lost), re-check after subscribing (against parking on an already-spent event):
      // needDrain already flipped to false means drain fired before subscribing, release directly
      this.hooks.once('drain', done);
      this.hooks.once('close', done);
      this.hooks.once('error', done);
      if (!this.hooks.needDrain()) {
        done();
      }
    });
  }
}
