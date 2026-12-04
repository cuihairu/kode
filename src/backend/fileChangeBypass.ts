import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { normalizeFileIdentity } from './pathIdentity';
import { fileVersionTokenFromStats } from './sharedFileEvents';

// The bypass channel for non-py file changes (design doc §11.2/§11.3).
//
// The event source is unique (vscode watcher + sharedFileEvents' 30ms coalescing/version token);
// this module does three things only: enrich raw events into **pure data** metadata, route by the consumer registry,
// and assemble the `$/kode/fileChanged` notification frame body for the rust consumer.
//
// Red lines:
// - The event structure does not bind vscode (zero `vscode` references): when watching sinks into rust later, TS is only
//   a consumer and the protocol stays byte-identical;
// - No consumers by default = record only, no processing: no delivery, no frames, no hot-reload status bar changes;
// - rust unavailable/not started -> silent degradation, never blocking hot reload (delivery exceptions are contained inside routing).

/** File event kinds (same names and meanings as sharedFileEvents) */
export type FileChangeKind = 'create' | 'change' | 'delete';

/**
 * Handling attribution: who finally handles this change — `python` = matched a python consumer; `rust` = matched a
 * rust consumer (a notification frame is sent); `unrouted` = no consumer matched (recorded only). As consumers are
 * delivered to one by one, each stamps by **its own** kind, and subscribers see the first match (no match = unrouted).
 *
 * Deliberately named differently from `processKind` in `src/fileChangeMeta.ts`: that field answers
 * "which KBEngine process owns this script" (baseapp/cellapp/.../ambiguous), this field answers
 * "who handles this change"; sharing a name would quietly steer the consumer side's matching onto the wrong value domain.
 */
export type FileChangeHandledBy = 'python' | 'rust' | 'unrouted';

/** Bypass event (pure data payload; JSON-serializable straight into an LSP notification frame) */
export interface NonPythonChangeEvent {
  /** Verbatim path (consumers use it by their own key rules) */
  readonly fsPath: string;
  /** Normalized identity key (normalizeFileIdentity, same source as sharedFileEvents' merge criteria) */
  readonly identity: string;
  readonly kind: FileChangeKind;
  /** On-disk version token `${mtimeMs}:${size}` (KR-AUD-30 criteria); undefined when stat is unavailable */
  readonly version: string | undefined;
  readonly fileName: string;
  /** Lowercase dotted extension (`.def`); empty string when there is no extension */
  readonly ext: string;
  /** Content sha256 hex (the send/parse reconciliation basis); undefined on delete or unreadable, never fabricated */
  readonly sha256: string | undefined;
  readonly handledBy: FileChangeHandledBy;
}

/** Bypass event subscriber (public extension port: observers are read-only and take no part in delivery decisions) */
export type NonPythonChangeSubscriber = (event: NonPythonChangeEvent) => void;

/**
 * The LSP method name for notifying rust (a notification frame on the existing stdio channel, **request/response
 * semantics unchanged**; the server silently drops unknown notifications per the LSP spec, so an unimplemented
 * rust side has zero side effects).
 * Byte-level cross-check with `FILE_CHANGED_NOTIFICATION` in `crates/kode-protocol` (cross-language reconciliation lock).
 */
export const KODE_FILE_CHANGED_METHOD = '$/kode/fileChanged';

/** Consumer: matches by extension/path prefix; both absent = takes no part in routing (mis-broadcasting everything is forbidden) */
export interface FileChangeConsumer {
  readonly id: string;
  readonly kind: Exclude<FileChangeHandledBy, 'unrouted'>;
  /** Extension selector (lowercase dotted, e.g. `.def`); case-insensitive */
  readonly extensions?: readonly string[];
  /** Path prefix selector (absolute path prefix, e.g. `<assetsRoot>/entity_defs`) */
  readonly pathPrefixes?: readonly string[];
  /** Deliver on match (exceptions are contained by routing, never thrown out to block hot reload) */
  deliver(event: NonPythonChangeEvent): void;
}

export interface FileChangeRouter {
  /** Register a consumer, returns the unsubscribe port */
  register(consumer: FileChangeConsumer): { dispose(): void };
  /** Subscribe to bypass events (public interface), returns the unsubscribe port */
  subscribe(handler: NonPythonChangeSubscriber): { dispose(): void };
  /**
   * Route + broadcast: deliver to each consumer stamped by its matched kind, then broadcast to subscribers
   * (subscribers see `unrouted` when no consumer matched); returns the matched consumers (empty array = no
   * consumers; the caller logs it honestly, no delivery, no frames).
   */
  publish(event: NonPythonChangeEvent): FileChangeConsumer[];
  /** Currently registered consumers (a read port for tests/diagnostics) */
  consumers(): readonly FileChangeConsumer[];
}

const matches = (event: NonPythonChangeEvent, consumer: FileChangeConsumer): boolean => {
  const extensions = consumer.extensions ?? [];
  const prefixes = consumer.pathPrefixes ?? [];
  if (extensions.length === 0 && prefixes.length === 0) {
    return false; // No selectors at all: take no part in routing, avoiding "registration = broadcast everything"
  }
  const ext = event.ext.toLowerCase();
  return extensions.some(candidate => candidate.toLowerCase() === ext) ||
    prefixes.some(prefix => event.fsPath.startsWith(prefix));
};

export function createFileChangeRouter(): FileChangeRouter {
  const consumers = new Set<FileChangeConsumer>();
  const subscribers = new Set<NonPythonChangeSubscriber>();
  return {
    register(consumer: FileChangeConsumer): { dispose(): void } {
      consumers.add(consumer);
      return { dispose: (): void => void consumers.delete(consumer) };
    },
    subscribe(handler: NonPythonChangeSubscriber): { dispose(): void } {
      subscribers.add(handler);
      return { dispose: (): void => void subscribers.delete(handler) };
    },
    publish(event: NonPythonChangeEvent): FileChangeConsumer[] {
      const hits = [...consumers].filter(consumer => matches(event, consumer));
      for (const consumer of hits) {
        try {
          consumer.deliver({ ...event, handledBy: consumer.kind });
        } catch {
          // rust unavailable/delivery-port exception: silent degradation, no error, no blocking of hot reload or later subscribers
        }
      }
      const observed: NonPythonChangeEvent = {
        ...event,
        handledBy: hits[0]?.kind ?? 'unrouted'
      };
      for (const handler of [...subscribers]) {
        try {
          handler(observed);
        } catch {
          // Subscriber exceptions are contained the same way: the observation face must not create unhandled exceptions
        }
      }
      return hits;
    },
    consumers(): readonly FileChangeConsumer[] {
      return [...consumers];
    }
  };
}

/**
 * Raw event -> pure data metadata. `.py` always returns null (hot reload's own business, never enters the bypass);
 * directories/non-regular files, and fields whose stat/read failed land as undefined honestly, never fabricated.
 */
export async function buildNonPythonChangeEvent(input: {
  readonly fsPath: string;
  readonly kind: FileChangeKind;
}): Promise<NonPythonChangeEvent | null> {
  const ext = path.extname(input.fsPath).toLowerCase();
  if (ext === '.py') {
    return null;
  }
  let stats: fs.Stats | undefined;
  try {
    stats = await fs.promises.stat(input.fsPath);
  } catch {
    stats = undefined; // Deleted / never written to disk: version and content honestly absent
  }
  if (stats !== undefined && !stats.isFile()) {
    return null; // Directories and other non-regular files are not content events
  }
  let sha256: string | undefined;
  if (input.kind !== 'delete') {
    try {
      sha256 = createHash('sha256').update(await fs.promises.readFile(input.fsPath)).digest('hex');
    } catch {
      sha256 = undefined;
    }
  }
  return {
    fsPath: input.fsPath,
    identity: normalizeFileIdentity(input.fsPath),
    kind: input.kind,
    version: stats === undefined ? undefined : fileVersionTokenFromStats(stats),
    fileName: path.basename(input.fsPath),
    ext,
    sha256,
    handledBy: 'unrouted'
  };
}

/** The `$/kode/fileChanged` frame body: a pure-data copy isomorphic to the event (the frame body contract lives only here) */
export function fileChangedNotificationParams(event: NonPythonChangeEvent): NonPythonChangeEvent {
  return { ...event };
}

/**
 * rust consumer factory: on match, hands the frame body to the injected delivery port (the existing LSP stdio's notify).
 * No delivery port injected = rust not wired -> silently degrades to record-only.
 */
export function rustFileChangeConsumer(options: {
  readonly id: string;
  readonly extensions?: readonly string[];
  readonly pathPrefixes?: readonly string[];
  readonly notify?: (event: NonPythonChangeEvent) => void;
}): FileChangeConsumer {
  return {
    id: options.id,
    kind: 'rust',
    extensions: options.extensions,
    pathPrefixes: options.pathPrefixes,
    deliver(event: NonPythonChangeEvent): void {
      options.notify?.(fileChangedNotificationParams(event));
    }
  };
}

/**
 * Delivery port (the production implementation = `KodeCoreGate.notifyFileChanged`): writes the frame body onto the
 * existing LSP stdio. Returning false = not delivered (rust process not up / write failed), **the caller silently
 * degrades** — no error, no blocking of hot reload or the remaining subscribers.
 */
export interface FileChangedNotificationSink {
  notifyFileChanged(params: unknown): boolean;
}

/**
 * Registers the rust consumer and wires it to the delivery port (the production wiring of §11.3, called by the
 * assembly root/extension API): changes matching by extension/path prefix -> `$/kode/fileChanged` frames ->
 * the existing LSP stdio.
 * **No consumer is registered by default** (design §11.2: no consumers = record only, no delivery); registration
 * connects it; returns the unsubscribe port.
 */
export function registerRustFileChangeConsumer(
  router: FileChangeRouter,
  sink: FileChangedNotificationSink,
  selectors: {
    readonly id?: string;
    readonly extensions?: readonly string[];
    readonly pathPrefixes?: readonly string[];
  }
): { dispose(): void } {
  return router.register(
    rustFileChangeConsumer({
      id: selectors.id ?? 'rust',
      extensions: selectors.extensions,
      pathPrefixes: selectors.pathPrefixes,
      notify: event => void sink.notifyFileChanged(fileChangedNotificationParams(event))
    })
  );
}
