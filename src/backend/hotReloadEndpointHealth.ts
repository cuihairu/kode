/**
 * RUST-357 (HR-HTTP-015) endpoint health ledger (pure functions, zero vscode, zero IO):
 * - disconnect/reconnect updates endpoint health: the reachability fact of every transport-layer
 *   send is turned into a health observation record -- a send that throws (no response) =
 *   disconnected/unreachable; HTTP 2xx = reachable/reconnected; non-2xx = endpoint reachable but
 *   channel unhealthy (same ok criteria as probe: only 2xx counts as healthy);
 * - health success != any module was updated successfully: this ledger only carries transport-layer
 *   reachability facts and structurally has no module delivery field at all (accepted/applied/failed
 *   receipts, ledger outcome and digest fingerprint live on another axis, carried by
 *   hotReloadChannelSend/AppliedCheck) -- ok:true only says the endpoint is reachable and has zero
 *   causal link with "whether the module of that send really applied"; there is no field face that
 *   could be mixed up.
 *
 * Observation sources: 'probe' (connectivity test, manual face) / 'send' (actual send, automatic face).
 * Send-side facts are reported by the transport (HotReloadTransport.send three branches: throws /
 * non-2xx / 2xx); the display face is the note of the channel status-bar light (red on disconnect /
 * green on reconnect).
 */

import { formatReloadTransportThrownError } from './hotReloadTransportErrors';

/** One endpoint health observation: transport-layer reachability fact, no module delivery field at all */
export interface EndpointHealthRecord {
  /** Transport-layer health (2xx = ok; non-2xx / transport failure = not ok) */
  readonly ok: boolean;
  /** Fact description (classified usable error / HTTP status) */
  readonly detail: string;
  /** Observation time (ms) */
  readonly at: number;
  /** Observation source: 'probe' = connectivity test; 'send' = actual send (automatic observation on disconnect/reconnect) */
  readonly source: 'probe' | 'send';
}

/** Send threw (no response) -> health record: disconnected, unreachable, usable error = five-class qualification */
export function sendErrorToEndpointHealth(
  error: unknown,
  now: number = Date.now()
): EndpointHealthRecord {
  return {
    ok: false,
    detail: formatReloadTransportThrownError(error),
    at: now,
    source: 'send'
  };
}

/** Send received an HTTP status -> health record: 2xx = reachable/reconnected; non-2xx = reachable but unhealthy */
export function sendStatusToEndpointHealth(
  status: number,
  now: number = Date.now()
): EndpointHealthRecord {
  const ok = status >= 200 && status <= 299;
  return {
    ok,
    detail: ok
      ? `端点可达(HTTP ${status})`
      : `端点可达但非 2xx(HTTP ${status})`,
    at: now,
    source: 'send'
  };
}

/** probe result -> health record (ok/detail as is, source = probe) */
export function probeToEndpointHealth(
  ok: boolean,
  detail: string,
  now: number = Date.now()
): EndpointHealthRecord {
  return { ok, detail, at: now, source: 'probe' };
}
