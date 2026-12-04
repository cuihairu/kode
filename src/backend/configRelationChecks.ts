/**
 * KSEM-CFG-09 config relation constraint checks (a pure core, zero vscode).
 *
 * The acceptance criteria (todo.md SEM-039, the old KSEM-CFG-09): check config relation constraints.
 * Verify one by one the statically checkable relations — path baselines, field combinations, reference targets;
 * port conflicts are judged by bind address/protocol/deployment role, never a naive global dedup.
 *
 * Two entries:
 *  - checkEngineConfigRelations(tree): port/combination/reference-target relations over the engine's final config
 *    tree (serverConfigMerge's parse product);
 *  - checkProjectPathBaseline(structure): path-baseline gaps over the project config registry (CFG-08's product)
 *    (a code-read path with no binding coverage / a declared binding with no code reads).
 *
 * The port-conflict verdict model (the acceptance's same shape, never a naive global dedup):
 *  - each port field is classified: role = local-bind (the engine listens) / outbound-target
 *    (a remote target: bots' login-to-loginapp port segment, dbmgr's database port,
 *    an InterfacesServiceAddr entry's port — remote targets do not join local conflicts; this is
 *    the first cut of "not a naive global dedup");
 *  - local-bind groups by (protocol family tcp/udp, binding face external/telnet/http-cb/
 *    interfaces-listen) and checks interval overlap only within a group (a single port = a closed interval);
 *    different protocols never conflict (tcp/udp each own a space), different binding faces never conflict (external
 *    binds externalInterface/externalAddress, http-cb binds http_cbhost,
 *    telnet/interfaces-listen have their own faces — address equality is not statically decidable, and cross-face
 *    comparison would fabricate positives; this is the second cut); cross-process same-face overlap = machineDependent
 *    (whether it truly conflicts depends on the deployment machine, never ruled; both source paths are given);
 *  - sentinel/default semantics verified segment by segment (loginapp udp -1 = disabled, machine udp
 *    0 = disabled, externalTcp 0 = use default, telnet's per-process engine default ports have catalog docs) —
 *    sentinel-disabled claims do not join overlap; an undocumented default port's
 *    (externalTcp 0) interval is unresolvable and honestly excluded, never counted as overlapping.
 *
 * The per-item verify discipline (every check needs engine/catalog evidence; without evidence, no check):
 *  - evidenced: bots' port_max clamp (a catalog note "below the lower bound, take the lower bound" -> self-heals),
 *    telnet's backward port retry when occupied (a catalog section note -> self-heals), dbmgr's database interfaces
 *    needing at least one default (a catalog note), InterfacesServiceAddr's enable=false meaning no forwarding
 *    (a catalog note), loginapp/machine's udp sentinels (catalog notes);
 *  - unevidenced: an external section's min>max with no clamping doc -> report only the arithmetic fact
 *    (range-empty-candidate, info + a no-verdict statement), never claiming engine behavior;
 *    machine.addresses with no format/relation evidence -> no check implemented (an honest absence).
 */

import type { ConfigXmlNode } from '../serverConfigMerge';
import { normalizeRootNode } from './configFieldIdentity';
import type {
  ConfigStructureSource,
  ProjectConfigStructure
} from './configProjectStructure';

/** The port binding face (protocol family x binding port; overlap counts only within a group). */
export type ConfigPortScope =
  | 'external-tcp'
  | 'external-udp'
  | 'telnet'
  | 'http-cb'
  | 'interfaces-listen';

/** Each process's telnet engine default port (catalog, documented per segment: baseapp 40000/loginapp
 * 31000/cellapp 50000/dbmgr 32000/interfaces 33000/logger 34000/bots
 * 51000; section notes also attest "if the port is taken, try the next one"). */
const TELNET_DEFAULTS: Readonly<Record<string, number>> = {
  baseapp: 40000,
  loginapp: 31000,
  cellapp: 50000,
  dbmgr: 32000,
  interfaces: 33000,
  logger: 34000,
  bots: 51000
};

/** The process section holding the external port segment (the engine default config's three sections; the catalog keys' same criteria). */
const EXTERNAL_RANGE_SECTIONS = ['baseapp', 'loginapp', 'machine'] as const;

/** The externalUdp sentinel-disabled values (different per segment: loginapp -1 = disabled, machine
 * 0 = disabled — evidenced per segment from catalog notes, never one global sentinel). */
const UDP_DISABLED_SENTINEL: Readonly<Record<string, number>> = {
  loginapp: -1,
  machine: 0
};

export interface ConfigPortClaim {
  /** The dotted path (<root> wrapper stripped; duplicate entries get a .item#N serial appended in order) */
  path: string;
  /** The process section name (a top-level section = a process, serverConfigCatalog's grouping axis) */
  section: string;
  scope: ConfigPortScope;
  /** local-bind = the engine's local listen (joins conflicts); outbound-target = a remote target
   * (never joins local conflicts, enters the reference-target face) */
  role: 'local-bind' | 'outbound-target';
  /** The interval endpoint (null = unresolvable/undocumented default — honestly excluded from overlap arithmetic) */
  min: number | null;
  max: number | null;
  /** Sentinel-disabled (loginapp udp -1 / machine udp 0) */
  disabled: boolean;
  /** An undocumented engine default (externalTcp 0 = use default, value unknown) */
  defaulted: boolean;
  /** The engine's self-heal face (telnet's retry on occupation / bots' clamp) */
  selfHeal: boolean;
  /** The evidence anchor (a catalog key / an engine default XML section note) */
  source: string;
}

export interface ConfigRelationFinding {
  kind:
    | 'port-overlap'
    | 'range-clamp'
    | 'range-empty-candidate'
    | 'disabled-sentinel'
    | 'missing-default-dbinterface'
    | 'inert-interfaces-forwarding';
  severity: 'error' | 'warning' | 'info';
  /** The involved config path (dotted, the evidence face) */
  paths: readonly string[];
  /** The verdict basis (zh, numeric facts included) */
  detail: string;
  /** The evidence anchor (a catalog key / a section note) */
  evidence: string;
  /** Cross-process overlap: whether it truly conflicts depends on the deployment machine (never ruled) */
  machineDependent: boolean;
  /** The engine self-heals (telnet retry/bots clamp) -> non-fatal */
  selfHeal: boolean;
}

export interface ConfigRelationReport {
  claims: ConfigPortClaim[];
  findings: ConfigRelationFinding[];
}

function findChild(node: ConfigXmlNode, name: string): ConfigXmlNode | null {
  for (const child of node.children) {
    if (child.name === name) {
      return child;
    }
  }
  return null;
}

function parseIntText(node: ConfigXmlNode | null): number | null {
  if (node === null) {
    return null;
  }
  const t = node.text.trim();
  if (!/^-?\d+$/.test(t)) {
    return null;
  }
  return Number.parseInt(t, 10);
}

/** The external min/max pair: 0 = use the engine default (value undocumented) -> defaulted;
 * other resolvable integers are taken as-is. */
function externalEndpoint(
  section: ConfigXmlNode,
  name: string
): { value: number | null; defaulted: boolean } {
  const v = parseIntText(findChild(section, name));
  if (v === 0) {
    return { value: null, defaulted: true };
  }
  return { value: v, defaulted: false };
}

/** The external interval segment's claim (externalTcp/externalUdp x the three process sections). */
function externalRangeClaims(tree: ConfigXmlNode): ConfigPortClaim[] {
  const claims: ConfigPortClaim[] = [];
  for (const sectionName of EXTERNAL_RANGE_SECTIONS) {
    const section = findChild(tree, sectionName);
    if (section === null) {
      continue;
    }
    const tcpMin = externalEndpoint(section, 'externalTcpPorts_min');
    const tcpMax = externalEndpoint(section, 'externalTcpPorts_max');
    if (tcpMin.value !== null || tcpMax.value !== null || tcpMin.defaulted || tcpMax.defaulted) {
      claims.push({
        path: `${sectionName}.externalTcpPorts_min/max`,
        section: sectionName,
        scope: 'external-tcp',
        role: 'local-bind',
        min: tcpMin.value,
        max: tcpMax.value,
        disabled: false,
        defaulted: tcpMin.defaulted || tcpMax.defaulted,
        selfHeal: false,
        source: `serverConfigCatalog: ${sectionName}.externalTcpPorts_min/max(0 = 使用默认)`
      });
    }
    const udpMin = parseIntText(findChild(section, 'externalUdpPorts_min'));
    const udpMax = parseIntText(findChild(section, 'externalUdpPorts_max'));
    const sentinel = UDP_DISABLED_SENTINEL[sectionName];
    const disabled =
      sentinel !== undefined && (udpMin === sentinel || udpMax === sentinel);
    const hasAny = udpMin !== null || udpMax !== null;
    if (hasAny || disabled) {
      claims.push({
        path: `${sectionName}.externalUdpPorts_min/max`,
        section: sectionName,
        scope: 'external-udp',
        role: 'local-bind',
        min: disabled ? null : udpMin,
        max: disabled ? null : udpMax,
        disabled,
        defaulted: false,
        selfHeal: false,
        source: `serverConfigCatalog: ${sectionName}.externalUdpPorts_min/max`
      });
    }
  }
  return claims;
}

/** The telnet claim: one listen port per process section; self-healing retry when occupied (section notes); a missing
 * element/non-integer -> the catalog-documented engine default port (defaulted). */
function telnetClaims(tree: ConfigXmlNode): ConfigPortClaim[] {
  const claims: ConfigPortClaim[] = [];
  for (const sectionName of Object.keys(TELNET_DEFAULTS)) {
    const section = findChild(tree, sectionName);
    if (section === null) {
      continue;
    }
    const svc = findChild(section, 'telnet_service');
    const raw = svc === null ? null : parseIntText(findChild(svc, 'port'));
    const def = TELNET_DEFAULTS[sectionName];
    const defaulted = raw === null;
    const port = defaulted ? def : raw;
    claims.push({
      path: `${sectionName}.telnet_service.port`,
      section: sectionName,
      scope: 'telnet',
      role: 'local-bind',
      min: port,
      max: port,
      disabled: false,
      defaulted,
      selfHeal: true,
      source: `serverConfigCatalog: ${sectionName}.telnet_service.port(引擎默认 ${def};端口被占用则向后尝试 ${def + 1}..)`
    });
  }
  return claims;
}

/** The http callback port (loginapp; http_cbhost is generally replaced by the engine with the external face). */
function httpCbClaims(tree: ConfigXmlNode): ConfigPortClaim[] {
  const loginapp = findChild(tree, 'loginapp');
  if (loginapp === null) {
    return [];
  }
  const port = parseIntText(findChild(loginapp, 'http_cbport'));
  if (port === null) {
    return [];
  }
  return [
    {
      path: 'loginapp.http_cbport',
      section: 'loginapp',
      scope: 'http-cb',
      role: 'local-bind',
      min: port,
      max: port,
      disabled: false,
      defaulted: false,
      selfHeal: false,
      source: 'serverConfigCatalog: loginapp.http_cbport(仅第一个 loginapp 才会开启这个服务)'
    }
  ];
}

/** The interfaces listen port interval (the interfaces process; no sentinel doc, a missing element claims nothing). */
function interfacesListenClaims(tree: ConfigXmlNode): ConfigPortClaim[] {
  const section = findChild(tree, 'interfaces');
  if (section === null) {
    return [];
  }
  const min = parseIntText(findChild(section, 'port_min'));
  const max = parseIntText(findChild(section, 'port_max'));
  if (min === null && max === null) {
    return [];
  }
  return [
    {
      path: 'interfaces.port_min/max',
      section: 'interfaces',
      scope: 'interfaces-listen',
      role: 'local-bind',
      min,
      max,
      disabled: false,
      defaulted: false,
      selfHeal: false,
      source: 'serverConfigCatalog: interfaces.port_min/max(interfaces 监听端口范围)'
    }
  ];
}

/** The remote-target claims (the reference-target face; bots' port segment for logging into loginapp / dbmgr's
 * database port / an InterfacesServiceAddr entry's port). They never join local conflicts. */
function outboundTargetClaims(tree: ConfigXmlNode): ConfigPortClaim[] {
  const claims: ConfigPortClaim[] = [];
  const bots = findChild(tree, 'bots');
  if (bots !== null) {
    const min = parseIntText(findChild(bots, 'port_min'));
    const max = parseIntText(findChild(bots, 'port_max'));
    if (min !== null || max !== null) {
      claims.push({
        path: 'bots.port_min/max',
        section: 'bots',
        scope: 'external-tcp',
        role: 'outbound-target',
        min: min === 0 ? null : min,
        max: max === 0 ? null : max,
        disabled: false,
        defaulted: min === 0 || max === 0,
        selfHeal: true,
        source: 'serverConfigCatalog: bots.port_min/max(登录 loginapp 的端口范围;max 小于下限时取下限)'
      });
    }
  }
  const dbmgr = findChild(tree, 'dbmgr');
  if (dbmgr !== null) {
    const dbi = findChild(dbmgr, 'databaseInterfaces');
    const def = dbi === null ? null : findChild(dbi, 'default');
    if (def !== null) {
      const port = parseIntText(findChild(def, 'port'));
      if (port !== null) {
        claims.push({
          path: 'dbmgr.databaseInterfaces.default.port',
          section: 'dbmgr',
          scope: 'external-tcp',
          role: 'outbound-target',
          min: port === 0 ? null : port,
          max: port === 0 ? null : port,
          disabled: false,
          defaulted: port === 0,
          selfHeal: false,
          source: 'serverConfigCatalog: dbmgr.databaseInterfaces.default.port(0 = MySQL 默认 3306)'
        });
      }
    }
    const isa = findChild(dbmgr, 'InterfacesServiceAddr');
    if (isa !== null) {
      let idx = 0;
      for (const item of isa.children) {
        if (item.name !== 'item') {
          continue;
        }
        idx += 1;
        const port = parseIntText(findChild(item, 'port'));
        if (port === null) {
          continue;
        }
        claims.push({
          path: idx === 1
            ? 'dbmgr.InterfacesServiceAddr.item.port'
            : `dbmgr.InterfacesServiceAddr.item#${idx}.port`,
          section: 'dbmgr',
          scope: 'external-tcp',
          role: 'outbound-target',
          min: port === 0 ? null : port,
          max: port === 0 ? null : port,
          disabled: false,
          defaulted: port === 0,
          selfHeal: false,
          source: 'serverConfigCatalog: dbmgr.InterfacesServiceAddr.item.port(0 = 引擎默认 KBE_INTERFACES_TCP_PORT)'
        });
      }
    }
  }
  return claims;
}

function rangesOverlap(
  a: ConfigPortClaim,
  b: ConfigPortClaim
): boolean {
  if (a.min === null || a.max === null || b.min === null || b.max === null) {
    return false; // an unresolvable interval (sentinel/undocumented default/non-integer) -> honestly not counted as overlapping
  }
  return a.max >= b.min && b.max >= a.min;
}

/** The port-conflict face: only local-bind, interval overlap within the same (protocol family, binding face);
 * cross-process = machineDependent (the deployment machine unknown, never ruled); either side being telnet =
 * the self-heal note. */
function portOverlapFindings(claims: ConfigPortClaim[]): ConfigRelationFinding[] {
  const findings: ConfigRelationFinding[] = [];
  const binds = claims.filter((c) => c.role === 'local-bind');
  for (let i = 0; i < binds.length; i += 1) {
    for (let j = i + 1; j < binds.length; j += 1) {
      const a = binds[i];
      const b = binds[j];
      if (a.scope !== b.scope || a.section === b.section) {
        continue;
      }
      if (!rangesOverlap(a, b)) {
        continue;
      }
      const selfHeal = a.selfHeal || b.selfHeal;
      findings.push({
        kind: 'port-overlap',
        severity: 'info',
        paths: [a.path, b.path],
        detail: selfHeal
          ? `${a.section} 与 ${b.section} 的 ${a.scope} 端口区间重叠 [${a.min}..${a.max}] vs [${b.min}..${b.max}];涉及 telnet 服务时引擎占用向后重试,自愈非致命`
          : `${a.section} 与 ${b.section} 的 ${a.scope} 端口区间重叠 [${a.min}..${a.max}] vs [${b.min}..${b.max}];是否真冲突取决于两进程是否部署在同一物理机(静态不可知,不裁定)`,
        evidence: `serverConfigCatalog: ${a.section}/${b.section} 端口键;协议/绑定面分组判定`,
        machineDependent: true,
        selfHeal
      });
    }
  }
  return findings;
}

/** The field-combination face: the min>max arithmetic relation. The bots section has engine clamp documentation
 * (self-heals); the external section has no doc -> report only the arithmetic fact, never ruling engine behavior
 * (the per-item verify discipline). */
function rangeOrderFindings(claims: ConfigPortClaim[]): ConfigRelationFinding[] {
  const findings: ConfigRelationFinding[] = [];
  for (const claim of claims) {
    if (claim.min === null || claim.max === null || claim.min <= claim.max) {
      continue;
    }
    if (claim.role === 'outbound-target' && claim.section === 'bots') {
      findings.push({
        kind: 'range-clamp',
        severity: 'info',
        paths: [claim.path],
        detail: `bots 端口区间 ${claim.path} min(${claim.min}) > max(${claim.max}):引擎夹断取下限(目录注释「小于下限时取下限」),自愈非致命`,
        evidence: 'serverConfigCatalog: bots.port_max(小于下限时取下限)',
        machineDependent: false,
        selfHeal: true
      });
    } else if (claim.role === 'local-bind') {
      findings.push({
        kind: 'range-empty-candidate',
        severity: 'info',
        paths: [claim.path],
        detail: `${claim.path} min(${claim.min}) > max(${claim.max}):区间为空;引擎对该段无夹断文档(逐条核实:bots 段有夹断注释,此处无)——算术事实候选,不裁定引擎行为`,
        evidence: `${claim.source};external 段无引擎夹断证据(诚实候选,不声称)`,
        machineDependent: false,
        selfHeal: false
      });
    }
  }
  return findings;
}

/** The sentinel combination face: a sentinel disabling (udp off) while the peer is given an explicit positive value ->
 * the explicit value has no effect (the catalog's sentinel doc). */
function disabledSentinelFindings(tree: ConfigXmlNode): ConfigRelationFinding[] {
  const findings: ConfigRelationFinding[] = [];
  for (const sectionName of Object.keys(UDP_DISABLED_SENTINEL)) {
    const section = findChild(tree, sectionName);
    if (section === null) {
      continue;
    }
    const sentinel = UDP_DISABLED_SENTINEL[sectionName];
    const min = parseIntText(findChild(section, 'externalUdpPorts_min'));
    const max = parseIntText(findChild(section, 'externalUdpPorts_max'));
    const disabled = min === sentinel || max === sentinel;
    if (!disabled) {
      continue;
    }
    const liveValues: number[] = [];
    if (min !== null && min !== sentinel) {
      liveValues.push(min);
    }
    if (max !== null && max !== sentinel) {
      liveValues.push(max);
    }
    if (liveValues.length > 0) {
      findings.push({
        kind: 'disabled-sentinel',
        severity: 'info',
        paths: [`${sectionName}.externalUdpPorts_min/max`],
        detail: `${sectionName}.externalUdpPorts 哨兵值 ${sentinel} = 不启用,另一端显式值 ${liveValues.join('/')} 不生效(目录哨兵语义逐段不同:loginapp -1 / machine 0)`,
        evidence: `serverConfigCatalog: ${sectionName}.externalUdpPorts_min/max(哨兵 ${sentinel} = 不启用)`,
        machineDependent: false,
        selfHeal: false
      });
    }
  }
  return findings;
}

/** The reference-target face: dbmgr's database interfaces need at least one default (a catalog note); when not
 * forwarding, the InterfacesServiceAddr entry goes dead (a catalog note). */
function referenceTargetFindings(tree: ConfigXmlNode): ConfigRelationFinding[] {
  const findings: ConfigRelationFinding[] = [];
  const dbmgr = findChild(tree, 'dbmgr');
  if (dbmgr !== null) {
    const dbi = findChild(dbmgr, 'databaseInterfaces');
    if (dbi !== null && findChild(dbi, 'default') === null) {
      findings.push({
        kind: 'missing-default-dbinterface',
        severity: 'error',
        paths: ['dbmgr.databaseInterfaces'],
        detail: 'dbmgr.databaseInterfaces 未定义 default 接口;引擎要求至少存在一个 default(目录注释)',
        evidence: 'serverConfigCatalog: dbmgr.databaseInterfaces.default(可以定义多个不同的接口,但至少存在一个 default)',
        machineDependent: false,
        selfHeal: false
      });
    }
    const isa = findChild(dbmgr, 'InterfacesServiceAddr');
    if (isa !== null) {
      const enable = findChild(isa, 'enable');
      const hasItems = isa.children.some((c) => c.name === 'item');
      if (enable !== null && enable.text.trim() === 'false' && hasItems) {
        findings.push({
          kind: 'inert-interfaces-forwarding',
          severity: 'info',
          paths: ['dbmgr.InterfacesServiceAddr'],
          detail: 'dbmgr.InterfacesServiceAddr.enable=false 时相关数据不转发到 Interfaces 进程,已配置的 item 条目不生效(目录注释)',
          evidence: 'serverConfigCatalog: dbmgr.InterfacesServiceAddr.enable(如果 enable 为 false 则相关数据不转发到 Interfaces 进程)',
          machineDependent: false,
          selfHeal: false
        });
      }
    }
  }
  return findings;
}

/**
 * The engine config relation constraint check entry (a pure function; tree = serverConfigMerge's parse product,
 * either the final effective tree or the defaults snapshot; <root> wrapper normalization at the entry, the same
 * criteria as configContract — a parseConfigXml empty-name document's wrapper must be normalized, the CFG-04 pit).
 */
export function checkEngineConfigRelations(tree: ConfigXmlNode): ConfigRelationReport {
  const root = normalizeRootNode(tree);
  const claims = [
    ...externalRangeClaims(root),
    ...telnetClaims(root),
    ...httpCbClaims(root),
    ...interfacesListenClaims(root),
    ...outboundTargetClaims(root)
  ];
  const findings = [
    ...portOverlapFindings(claims),
    ...rangeOrderFindings(claims),
    ...disabledSentinelFindings(root),
    ...referenceTargetFindings(root)
  ];
  const rank = (f: ConfigRelationFinding): number =>
    f.severity === 'error' ? 0 : f.severity === 'warning' ? 1 : 2;
  findings.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.paths[0].localeCompare(b.paths[0]) ||
      a.kind.localeCompare(b.kind)
  );
  return { claims, findings };
}

// -- the path-baseline face (consuming the project config registry, CFG-08's product) ------------------------

export interface ConfigPathBaselineFinding {
  kind: 'uncovered-read' | 'unused-binding';
  /** The concrete read path (uncovered-read) / the binding glob (unused-binding) */
  path: string;
  loader: 'json.loads' | 'json.load' | null;
  sources: readonly ConfigStructureSource[];
}

/**
 * The path baseline check: whether a code-read path falls inside the declared baseline (binding globs), and whether a
 * declared baseline has code-read evidence. Both directions report facts and sources only, never a ruling
 * (uncovered = zero constraint; unused = possibly read by external tools).
 */
export function checkProjectPathBaseline(
  structure: ProjectConfigStructure
): ConfigPathBaselineFinding[] {
  const findings: ConfigPathBaselineFinding[] = [];
  for (const r of structure.uncoveredReads) {
    findings.push({
      kind: 'uncovered-read',
      path: r.path,
      loader: r.loader,
      sources: r.sources
    });
  }
  for (const entry of structure.entries) {
    if (entry.tier === 'explicit-schema' && entry.face === 'path-binding' && entry.readers.length === 0) {
      findings.push({
        kind: 'unused-binding',
        path: entry.key,
        loader: null,
        sources: entry.sources
      });
    }
  }
  return findings.sort(
    (a, b) => a.kind.localeCompare(b.kind) || a.path.localeCompare(b.path)
  );
}
