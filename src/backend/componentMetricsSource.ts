/**
 * Shared component metrics data face (MEMMON-002): one pipeline for every
 * metrics consumer — machine UDP discovery supplies the process vitals the
 * engine already samples (cpu / usedmem / extradata), watcher TCP queries
 * supplement the per-component detail counters. Server Monitoring and the
 * Memory Monitor panel both subscribe here; there is no second sampling
 * path (the old telnet exec sampler was Linux-only and died on Windows).
 *
 * Units (engine ground truth, kbe/src/lib/server/components.cpp:741 and
 * lib/helper/sys_info.cpp getMemUsedByPID):
 * - usedmem  = resident set in BYTES (Linux stat rss * page size, Windows
 *   WorkingSetSize, Apple pti_resident_size);
 * - mem      = usedmem / totalmem * 100 (percent of total system RAM);
 * - extradata  = entity count for cellapp/baseapp;
 * - extradata1 = cells (SpaceMemorys::size()) for cellapp (components.cpp:902),
 *   client connection count for baseapp (:908);
 * - extradata2 = proxices count for baseapp (:909);
 * - extradata3 = telnet port for cellapp/baseapp (:903/:910, 0 = telnet
 *   server off).
 *
 * KB-VIS-002 topology table: the component state byte rides the broadcast
 * as COMPONENT_STATE (kbe/src/lib/common/common.h:54: 0=INIT, 1=RUN,
 * 2/3=shutting down, 4=STOP).
 */

import {
  discoverLocalComponents,
  KBEngineComponentInfo,
  MachineDiscoveryOptions,
  queryWatcherPath,
  queryAppsLoads,
  type AppsLoadRow
} from './kbengineProtocol';

/** Component type codes that carry monitorable vitals (Server Monitoring set). */
export const MONITORABLE_COMPONENT_TYPES = [1, 2, 3, 4, 5, 6, 10, 11, 13];

export type WatcherValueMap = Record<string, string | number | boolean>;

export interface ObjectPoolCounter {
  type: string;
  /** Pooled object count (watcher `size`). */
  size: number;
  /** Pool memory footprint in bytes (watcher `memory`), 0 when absent. */
  memoryBytes: number;
}

/**
 * KB-VIS-009: one objectPools/&lt;Type&gt; subtree. watch_pools.cpp:398-456
 * registers the nine lib pools on EVERY app (Bundle/Address/MemoryStream/
 * TCPPacket/TCPPacketReceiver/UDPPacket/UDPPacketReceiver/EndPoint/Channel);
 * watch_obj_pools.cpp:118-139 adds Witness/EntityRef on cellapp. Measured
 * live 2026-12-06 (demo cluster): cellapp dir frame = 11 pools, dbmgr = 9.
 */
export interface PoolSample {
  type: string;
  /** Pooled object count (watcher `size`). */
  size: number;
  /** Pool capacity (watcher `max`; engine default 16384 = OBJECT_POOL_INIT_MAX_SIZE). */
  max: number | undefined;
  /** Pool torn down (watcher `isDestroyed`). */
  isDestroyed: boolean | undefined;
  /** Pool memory footprint in bytes (watcher `memory`), 0 when absent. */
  memoryBytes: number;
  /** Lifetime allocation count (watcher `totalAllocs`) — the hot-pool face. */
  totalAllocs: number;
  /**
   * OBJECTPOOL_POINT per-allocation-site counters ("fn#line" → count) seen in
   * the same value frame. The engine installs them when a TraceLogs watcher
   * value gets read (watch_pools.cpp:325 watch_tracelogs), so they are
   * opportunistic: absent on fresh processes, present afterwards.
   */
  points: Record<string, number>;
}

/** KB-VIS-005: dbmgr's five WATCH_OBJECT write/query counters (dbmgr.cpp:168-172). */
export interface DbmgrCounters {
  written: number;
  removed: number;
  queried: number;
  rawCommands: number;
  createdAccounts: number;
}

/**
 * KB-VIS-005: one DBThreadPool/&lt;interface&gt; subtree (dbmgr.cpp:176-185
 * registers the per-interface task queues; ThreadPool::initializeWatcher
 * threadpool.cpp:115-125 registers the thread-health counters under the same
 * subtree — DBThreadPool::name() is "DBThreadPool/<dbinterface>", the
 * interface NAME, not a numeric dbid — measured live 2026-12-05: the
 * directory frame lists ['default']).
 */
export interface DbPoolInterfaceSample {
  name: string;
  /** Buffered write tasks per dbid / entityid queue (the backlog face). */
  dbidTasksSize: number;
  entityidTasksSize: number;
  /** ThreadPool buffer + finished-task sizes. */
  bufferedTaskSize: number;
  finiTaskSize: number;
  /** Thread pool shape (engine default: 5 normal + 5 extra headroom). */
  maxThreadCount: number;
  extraNewAddThreadCount: number;
  currentFreeThreadCount: number;
  normalThreadCount: number;
  /** STRING watcher: busy threads as "0x..:(state), .." ("" = all idle). */
  busyThreadStates: string;
  printBufferedDbid: string;
  printBufferedEntityId: string;
}

export interface ComponentSample {
  /** Discovery fullName (cellapp/baseapp append groupOrder to dedup instances). */
  component: string;
  /** Raw component type code (5=cellapp, 6=baseapp, ...). */
  componentType: number;
  /** Component type name ("cellapp"); button labels number same-named #2/#3. */
  componentTypeName: string;
  componentID: number;
  pid: number;
  internalAddress: string;
  cpu: number;
  /** Resident memory in KB (from the machine usedmem bytes field). */
  rssKb: number;
  /** Percent of total system RAM (machine mem field, engine-computed). */
  memPercent: number;
  load: number;
  entityCount: number;
  connections: number;
  /** KB-VIS-002: cellapp cells count (broadcast extradata1, components.cpp:902). */
  cellCount: number;
  /** KB-VIS-002: baseapp proxices count (broadcast extradata2, components.cpp:909). */
  proxices: number;
  /** KB-VIS-002: telnet port (broadcast extradata3, components.cpp:903/:910; 0 = off). */
  telnetPort: number;
  /** KB-VIS-002: engine COMPONENT_STATE byte (common.h:54, 1 = RUN). */
  state: number;
  uptime: number;
  messagesPerSecond: number;
  /** Witness + EntityRef pool counters; only cellapp exposes them. */
  objectPools: ObjectPoolCounter[];
  /** False when the watcher never answered: pools must not be invented. */
  poolsAvailable: boolean;
  /**
   * KB-VIS-009: the full dir-enumerated objectPools face (never guessed).
   * Empty when the directory query never answered; poolsFaceAvailable
   * distinguishes "no pools" from "face silent".
   */
  allPools: PoolSample[];
  /** True when the objectPools directory frame answered. */
  poolsFaceAvailable: boolean;
  /** True when root/stats watcher queries returned anything. */
  watcherResponded: boolean;
  /** Raw watcher maps (presentation layers build their own detail rows). */
  rootValues: WatcherValueMap;
  statsValues: WatcherValueMap;
  witnessPoolValues: WatcherValueMap;
  entityRefPoolValues: WatcherValueMap;
  /**
   * Per-app load rows from the manager's queryAppsLoads (KB-VIS-003); only
   * baseappmgr/cellappmgr answer this query, null elsewhere or when the
   * manager does not respond (never invented).
   */
  appsLoads: AppsLoadRow[] | null;
  /** KB-VIS-005: dbmgr write counters; null when not dbmgr or watcher silent. */
  dbmgrCounters: DbmgrCounters | null;
  /** KB-VIS-005: per-db-interface queue + threadpool face (dbmgr only). */
  dbPoolInterfaces: DbPoolInterfaceSample[];
  /** False when the DBThreadPool directory query never answered. */
  dbPoolsAvailable: boolean;
  /** The discovery record (uid / globalOrder / groupOrder for detail rows). */
  info: KBEngineComponentInfo;
}

export interface ComponentScan {
  samples: ComponentSample[];
  /** Monitorable component count before any consumer-side filtering. */
  discoveredCount: number;
}

export function toSafeNumber(value: bigint): number {
  return value > BigInt(Number.MAX_SAFE_INTEGER)
    ? Number.MAX_SAFE_INTEGER
    : Number(value);
}

export function resolveWatcherNumber(value: string | number | boolean | undefined): number | undefined {
  if (typeof value === 'number') {
    return value;
  }
  if (typeof value === 'boolean') {
    return value ? 1 : 0;
  }
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/** The five WATCH_OBJECT leaves every pool registers (watch_pools.cpp:398+). */
const POOL_LEAF_NAMES = new Set(['size', 'max', 'isDestroyed', 'memory', 'totalAllocs']);
/**
 * Trigger leaves ride the parent dir query's value frame as STRING watchers;
 * reading them makes the engine install OBJECTPOOL_POINT watchers. They are
 * not pools and must not show up as bars.
 */
const POOL_TRIGGER_LEAVES = new Set(['TraceLogs', 'CellTraceLogs']);
/** Components whose OBJECTPOOL_POINT install has already been kicked once. */
const traceLogKickedComponents = new Set<string>();

/**
 * KB-VIS-009: one pool value frame → PoolSample. The five registered leaves
 * are named; every other numeric entry is an OBJECTPOOL_POINT counter.
 */
export function toPoolSample(type: string, values: WatcherValueMap): PoolSample {
  const points: Record<string, number> = {};
  for (const [key, value] of Object.entries(values)) {
    if (POOL_LEAF_NAMES.has(key)) {
      continue;
    }
    const count = resolveWatcherNumber(value);
    if (count !== undefined) {
      points[key] = count;
    }
  }
  const isDestroyed = values.isDestroyed;
  return {
    type,
    size: resolveWatcherNumber(values.size) ?? 0,
    max: resolveWatcherNumber(values.max),
    isDestroyed: typeof isDestroyed === 'boolean' ? isDestroyed : undefined,
    memoryBytes: resolveWatcherNumber(values.memory) ?? 0,
    totalAllocs: resolveWatcherNumber(values.totalAllocs) ?? 0,
    points
  };
}

/**
 * KB-VIS-009 pool face: enumerate the objectPools directory, then read every
 * pool in parallel. Parallel matters — the engine answers watcher queries on
 * a fixed ~400ms cadence (measured live 2026-12-06, constant across apps), so
 * eleven sequential reads would cost ~4.4s and blow the 2-5s beat; parallel
 * reads land inside one or two cadence windows (~0.4-0.8s). Gated on the root
 * answer so a dead watcher costs no extra connects.
 */
async function collectPoolFace(
  component: KBEngineComponentInfo
): Promise<{ allPools: PoolSample[]; poolsFaceAvailable: boolean }> {
  const poolDir = await queryWatcherDirKeys(component, 'objectPools');
  if (!poolDir.responded) {
    return { allPools: [], poolsFaceAvailable: false };
  }
  const poolNames = poolDir.keys.filter(
    key => key.length > 0 && !POOL_TRIGGER_LEAVES.has(key)
  );
  const allPools = await Promise.all(
    poolNames.map(async name =>
      toPoolSample(name, (await queryWatcherValues(component, `objectPools/${name}`)).values)
    )
  );
  // One-shot OBJECTPOOL_POINT install kick (watch_pools.cpp:325): reading the
  // parent's value frame evaluates the TraceLogs STRING watcher, whose engine
  // side effect is installing the per-allocation-point watchers. Fire and
  // forget — the current beat's pool frames may miss them, the next beat's
  // carry them; a silent face here is fine (points stay opportunistic).
  if (poolNames.length > 0 && !traceLogKickedComponents.has(component.fullName)) {
    traceLogKickedComponents.add(component.fullName);
    void queryWatcherValues(component, 'objectPools').catch(() => undefined);
  }
  return { allPools, poolsFaceAvailable: true };
}

/**
 * One watcher value read. Engine trees mount every value under `root`
 * (measured live 2026-12-05: path '' answers with an EMPTY value frame plus a
 * directory whose only key is 'root'; the value tuples — load, entitiesSize,
 * stats counters, objectPools — ride the 'root'-prefixed paths), so the
 * canonical prefixed path is tried first and the bare path kept as a
 * fallback for trees that mount at the top level. The fallback fires only
 * when the watcher answered but carried no values (path-shape divergence):
 * an unanswered primary (dead port / timeout) would fail the fallback the
 * same way, so the chain stops there — dead watchers cost one attempt.
 */
async function queryWatcherValues(
  component: KBEngineComponentInfo,
  path: string
): Promise<{ values: WatcherValueMap; responded: boolean }> {
  const read = async (candidate: string): Promise<{ values: WatcherValueMap; responded: boolean }> => {
    try {
      const responses = await queryWatcherPath(component, candidate);
      const valuesMessage = responses.find(response => response.type === 0);
      return {
        values: valuesMessage?.values || {},
        responded: responses.length > 0
      };
    } catch {
      return {
        values: {},
        responded: false
      };
    }
  };
  const prefixed = path.length > 0 ? `root/${path}` : 'root';
  const primary = await read(prefixed);
  if (Object.keys(primary.values).length > 0 || !primary.responded) {
    return primary;
  }
  const fallback = await read(path);
  return Object.keys(fallback.values).length > 0 ? fallback : primary;
}

/**
 * One watcher directory read (the type 1 frame's child keys). Single shot on
 * the root-prefixed path: a directory query carries no values, so the
 * answered-but-empty fallback in queryWatcherValues would double-connect on
 * every beat for a pure enumeration read.
 */
async function queryWatcherDirKeys(
  component: KBEngineComponentInfo,
  path: string
): Promise<{ keys: string[]; responded: boolean }> {
  const prefixed = path.length > 0 ? `root/${path}` : 'root';
  try {
    const responses = await queryWatcherPath(component, prefixed);
    const dirMessage = responses.find(response => response.type === 1);
    return { keys: dirMessage?.keys ?? [], responded: responses.length > 0 };
  } catch {
    return { keys: [], responded: false };
  }
}

/** Map one DBThreadPool/<iface> value set onto the panel-facing sample. */
function toDbPoolInterfaceSample(
  name: string,
  values: WatcherValueMap
): DbPoolInterfaceSample {
  return {
    name,
    dbidTasksSize: resolveWatcherNumber(values.dbid_tasksSize) ?? 0,
    entityidTasksSize: resolveWatcherNumber(values.entityid_tasksSize) ?? 0,
    bufferedTaskSize: resolveWatcherNumber(values.bufferedTaskSize) ?? 0,
    finiTaskSize: resolveWatcherNumber(values.finiTaskSize) ?? 0,
    maxThreadCount: resolveWatcherNumber(values.maxThreadCount) ?? 0,
    extraNewAddThreadCount: resolveWatcherNumber(values.extraNewAddThreadCount) ?? 0,
    currentFreeThreadCount: resolveWatcherNumber(values.currentFreeThreadCount) ?? 0,
    normalThreadCount: resolveWatcherNumber(values.normalThreadCount) ?? 0,
    busyThreadStates: typeof values.busyThreadStates === 'string' ? values.busyThreadStates : '',
    printBufferedDbid: typeof values.printBuffered_dbid === 'string' ? values.printBuffered_dbid : '',
    printBufferedEntityId: typeof values.printBuffered_entityID === 'string' ? values.printBuffered_entityID : ''
  };
}

/** One machine discovery + watcher pass; throws when discovery itself fails. */
export async function collectComponentScan(
  options: MachineDiscoveryOptions = {}
): Promise<ComponentScan> {
  const components = await discoverLocalComponents(options);
  const monitorable = components.filter(component =>
    MONITORABLE_COMPONENT_TYPES.includes(component.componentType)
  );
  const samples = await Promise.all(monitorable.map(component => collectComponentSample(component)));
  samples.sort((left, right) => left.component.localeCompare(right.component));
  return { samples, discoveredCount: monitorable.length };
}

export async function collectComponentSample(
  component: KBEngineComponentInfo
): Promise<ComponentSample> {
  const [rootResult, statsResult, witnessPoolResult, entityRefPoolResult, appsLoads] =
    await Promise.all([
      queryWatcherValues(component, ''),
      queryWatcherValues(component, 'stats'),
      component.componentType === 5
        ? queryWatcherValues(component, 'objectPools/Witness')
        : Promise.resolve({ values: {}, responded: false }),
      component.componentType === 5
        ? queryWatcherValues(component, 'objectPools/EntityRef')
        : Promise.resolve({ values: {}, responded: false }),
      component.componentType === 3 || component.componentType === 4
        ? queryAppsLoads(component).catch(() => null)
        : Promise.resolve(null)
    ]);
  const rootValues = rootResult.values;
  const statsValues = statsResult.values;
  const witnessPoolValues = witnessPoolResult.values;
  const entityRefPoolValues = entityRefPoolResult.values;

  const stampsPerSecond = resolveWatcherNumber(statsValues.stampsPerSecond);
  const rawRunningTime = resolveWatcherNumber(statsValues.runningTime);
  // profile.cpp:46 runningTime() is a TimeStamp delta in engine stamps, not
  // seconds — seconds need the tick rate from stats/stampsPerSecond (measured
  // live 2026-12-05: raw value ~1.2e12 stamps). Trees without stampsPerSecond
  // are presumed to report seconds directly (simulator routes do).
  const uptime = stampsPerSecond && stampsPerSecond > 0 && rawRunningTime !== undefined
    ? rawRunningTime / stampsPerSecond
    : rawRunningTime ?? 0;
  const messagesPerSecond = component.componentType === 10
    ? resolveWatcherNumber(statsValues.secsNumlogs) ?? 0
    : resolveWatcherNumber(statsValues.messagesPerSecond) ?? 0;
  const witnessSize = resolveWatcherNumber(witnessPoolValues.size) ?? 0;
  const entityRefSize = resolveWatcherNumber(entityRefPoolValues.size) ?? 0;
  const poolsAvailable = witnessPoolResult.responded || entityRefPoolResult.responded;

  // KB-VIS-005: the dbmgr face. Counters ride the root query (dbmgr.cpp:168-172
  // registers them at the tree root); the per-interface queue/threadpool
  // subtrees are enumerated from the DBThreadPool directory frame. Gated on
  // the root answer so a dead dbmgr watcher costs no extra connects.
  let dbmgrCounters: DbmgrCounters | null = null;
  let dbPoolInterfaces: DbPoolInterfaceSample[] = [];
  let dbPoolsAvailable = false;
  if (component.componentType === 1 && rootResult.responded) {
    dbmgrCounters = {
      written: resolveWatcherNumber(rootValues.numWrittenEntity) ?? 0,
      removed: resolveWatcherNumber(rootValues.numRemovedEntity) ?? 0,
      queried: resolveWatcherNumber(rootValues.numQueryEntity) ?? 0,
      rawCommands: resolveWatcherNumber(rootValues.numExecuteRawDatabaseCommand) ?? 0,
      createdAccounts: resolveWatcherNumber(rootValues.numCreatedAccount) ?? 0
    };
    const poolDir = await queryWatcherDirKeys(component, 'DBThreadPool');
    dbPoolsAvailable = poolDir.responded;
    const interfaces = poolDir.keys.filter(key => key.length > 0);
    dbPoolInterfaces = await Promise.all(
      interfaces.map(async iface => {
        const values = (await queryWatcherValues(component, `DBThreadPool/${iface}`)).values;
        return toDbPoolInterfaceSample(iface, values);
      })
    );
  }

  // KB-VIS-009: full pool face on every component (lib pools are lib-level);
  // runs after the dbmgr block so a dead root watcher costs nothing extra.
  const { allPools, poolsFaceAvailable } = rootResult.responded
    ? await collectPoolFace(component)
    : { allPools: [], poolsFaceAvailable: false };

  return {
    component: component.fullName,
    componentType: component.componentType,
    componentTypeName: component.componentName,
    componentID: toSafeNumber(component.componentID),
    pid: component.pid,
    internalAddress: `${component.intaddr}:${component.intport}`,
    cpu: component.cpu,
    rssKb: Math.round(component.usedmem / 1024),
    memPercent: component.mem,
    load: resolveWatcherNumber(rootValues.load) ?? 0,
    entityCount: component.componentType === 5 || component.componentType === 6
      ? toSafeNumber(component.extradata)
      : 0,
    connections: component.componentType === 6
      ? toSafeNumber(component.extradata1)
      : 0,
    // KB-VIS-002: the broadcast already carries the topology fields — cells
    // on cellapp, proxices + telnet port on the app faces (components.cpp:901-910).
    cellCount: component.componentType === 5
      ? toSafeNumber(component.extradata1)
      : 0,
    proxices: component.componentType === 6
      ? toSafeNumber(component.extradata2)
      : 0,
    telnetPort: component.componentType === 5 || component.componentType === 6
      ? toSafeNumber(component.extradata3)
      : 0,
    state: component.state,
    uptime,
    messagesPerSecond,
    objectPools: [
      { type: 'Witness', size: witnessSize, memoryBytes: resolveWatcherNumber(witnessPoolValues.memory) ?? 0 },
      { type: 'EntityRef', size: entityRefSize, memoryBytes: resolveWatcherNumber(entityRefPoolValues.memory) ?? 0 }
    ],
    poolsAvailable,
    allPools,
    poolsFaceAvailable,
    watcherResponded: rootResult.responded || statsResult.responded,
    rootValues,
    statsValues,
    witnessPoolValues,
    entityRefPoolValues,
    appsLoads,
    dbmgrCounters,
    dbPoolInterfaces,
    dbPoolsAvailable,
    info: component
  };
}

export type SampleListener = (scan: ComponentScan) => void;
export type ScanErrorListener = (error: Error) => void;

/**
 * Periodic scan pump over the shared face. `subscribe` polls collectComponentScan
 * on a fixed period and fans the scan out to every listener; discovery errors
 * go to the optional error listener (an empty scan is data, not an error).
 */
export class ComponentMetricsSource {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private readonly listeners = new Set<SampleListener>();
  private readonly errorListeners = new Set<ScanErrorListener>();

  constructor(private readonly options: MachineDiscoveryOptions = {}) {}

  subscribe(periodMs: number, onSamples: SampleListener, onError?: ScanErrorListener): () => void {
    const offScan = this.addScanListener(onSamples);
    const offError = onError ? this.addErrorListener(onError) : null;
    if (this.timer === null) {
      this.timer = setInterval(() => {
        void this.refreshOnce();
      }, periodMs);
      void this.refreshOnce();
    }
    return () => {
      offScan();
      offError?.();
      if (this.listeners.size === 0 && this.timer !== null) {
        clearInterval(this.timer);
        this.timer = null;
      }
    };
  }

  /** Register a scan listener without starting the polling timer (beat-driven consumers). */
  addScanListener(listener: SampleListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Register a discovery-error listener without starting the polling timer. */
  addErrorListener(listener: ScanErrorListener): () => void {
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  /** One scan on demand; returns null while a scan is already in flight. */
  async refreshOnce(): Promise<ComponentScan | null> {
    if (this.inFlight) {
      return null;
    }
    this.inFlight = true;
    try {
      const scan = await collectComponentScan(this.options);
      for (const listener of [...this.listeners]) {
        listener(scan);
      }
      return scan;
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      for (const listener of [...this.errorListeners]) {
        listener(normalized);
      }
      return null;
    } finally {
      this.inFlight = false;
    }
  }

  isPolling(): boolean {
    return this.timer !== null;
  }

  dispose(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.listeners.clear();
    this.errorListeners.clear();
  }
}
