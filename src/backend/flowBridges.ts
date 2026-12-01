/**
 * KFLOW other-process bridge contracts (FLOW-009, the engine <-> script bridge registration core of G2 for loginapp/dbmgr/interfaces/logger).
 *
 * Acceptance: register the API request/callback bridges of loginapp/dbmgr/interfaces etc. item by item; machine/logger
 * etc. appear only when there are real business edges; a fully connected topology is forbidden.
 *
 * Criteria:
 *   - contract source = the repository knowledge base (docs/knowledge/api-loginapp-dbmgr-logger.md,
 *     api-interfaces.md; fork source anchors are in the trigger text), registered item by item, never from memory;
 *   - engine callback dispatch is on top-level functions of the process's **entry module** (the module kbengine_defaults.xml entryScriptFile
 *     points to) -- class methods / undefined do not satisfy the contract; entry module not provided
 *     -> that process has no edges at all (silent processes listed honestly, zero fabricated topology);
 *   - machine is not in this registry: it is not a PythonApp, has no script face, no registrable bridge exists --
 *     the graph never invents edges for machine (the fully-connected topology ban holds by construction);
 *   - duplicate same-named defs: Python name binding takes the last def (the latter overrides the former);
 *   - request <-> continuation contracts (pairsWith/db return trip/scriptResponse) register metadata only; the connection between request
 *     and callback belongs to FLOW-010 (protocol: async-callback/engine-callback listed separately).
 */

import {
  flowGraphEdge,
  flowGraphNode,
  type FlowGraphEdge,
  type FlowGraphNode,
  type FlowProcessRole
} from './flowGraphModel';

export type FlowBridgeProcess = 'loginapp' | 'dbmgr' | 'interfaces' | 'logger';

/** Contract shape of request -> continuation (db return-trip callback / script-side *Response API) */
export interface FlowBridgeContinuation {
  kind: 'db-roundtrip' | 'script-response';
  /** Continuation name: entry-module callback name (KBEngine module API name for interfaces) */
  continuation: string;
}

export interface FlowBridgeCallbackContract {
  process: FlowBridgeProcess;
  callbackName: string;
  params: string[];
  /** Verified trigger points (knowledge base anchors; cited honestly, never from memory) */
  trigger: string;
  /** The engine calls it only when the entry script defines the callback (e.g. the onReadyForShutDown polling gate,
   *  the silent skip of onInterfaceAppShutDown's HasAttrString) */
  definedGated?: boolean;
  /** request <-> continuation contract (metadata only; the connection belongs to FLOW-010) */
  pairsWith?: FlowBridgeContinuation;
}

/** script -> engine API bridge (cross-process request face; callbacks are mostly anonymous functions, wired on the host side) */
export interface FlowBridgeApiContract {
  process: FlowBridgeProcess;
  apiName: string;
  params: string[];
  /** Callback parameter shape (empty = no callback) */
  callbackParams: string[];
  trigger: string;
}

const LOGINAPP_CALLBACKS: FlowBridgeCallbackContract[] = [
  { process: 'loginapp', callbackName: 'onLoginAppReady', params: [], trigger: 'loginapp.cpp:170-180(Loginapp::initializeEnd 末尾,格式 "")' },
  { process: 'loginapp', callbackName: 'onLoginAppShutDown', params: [], trigger: 'loginapp.cpp:59-62(Loginapp::onShutdownBegin)' },
  {
    process: 'loginapp',
    callbackName: 'onRequestLogin',
    params: ['loginName', 'password', 'clientType', 'datas'],
    trigger: 'loginapp.cpp:1012-1018(Loginapp::login,格式 "ssby#";返回裸错误码或 5 元组)',
    pairsWith: { kind: 'db-roundtrip', continuation: 'onLoginCallbackFromDB' }
  },
  { process: 'loginapp', callbackName: 'onLoginCallbackFromDB', params: ['loginName', 'accountName', 'errorno', 'datas'], trigger: 'loginapp.cpp:1229-1235(pendingLoginMgr_ 记录回收)' },
  {
    process: 'loginapp',
    callbackName: 'onRequestCreateAccount',
    params: ['accountName', 'password', 'datas'],
    trigger: 'loginapp.cpp:367-373(格式 "ssy#";返回裸错误码或 (errorno, accountName, password, datas))',
    pairsWith: { kind: 'db-roundtrip', continuation: 'onCreateAccountCallbackFromDB' }
  },
  { process: 'loginapp', callbackName: 'onCreateAccountCallbackFromDB', params: ['accountName', 'errorno', 'datas'], trigger: 'loginapp.cpp:588-594(pendingCreateMgr_ 记录移除 :609)' }
];

const DBMGR_CALLBACKS: FlowBridgeCallbackContract[] = [
  { process: 'dbmgr', callbackName: 'onDBMgrReady', params: [], trigger: 'dbmgr.cpp:306-313(Dbmgr::initializeEnd)' },
  { process: 'dbmgr', callbackName: 'onDBMgrShutDown', params: [], trigger: 'dbmgr.cpp:153-156(Dbmgr::onShutdownBegin)' },
  { process: 'dbmgr', callbackName: 'onReadyForShutDown', params: [], trigger: 'dbmgr.cpp:77-95(canShutdown 轮询;仅入口脚本定义才调用,须返回 True 才放行退出)', definedGated: true },
  { process: 'dbmgr', callbackName: 'onSelectAccountDBInterface', params: ['accountName'], trigger: 'dbmgr.cpp:1240-1267(返回选择 databaseInterfaces 项;无效回落 "default")' }
];

const DBMGR_APIS: FlowBridgeApiContract[] = [
  {
    process: 'dbmgr',
    apiName: 'executeRawDatabaseCommand',
    params: ['command', 'callback', 'threadID', 'dbInterfaceName'],
    callbackParams: ['result', 'rows', 'insertid', 'error'],
    trigger: 'dbmgr.cpp:355(dbmgr 唯一 app 专有方法;回调经 callback manager 入线程池,:905-908)'
  }
];

const LOGGER_CALLBACKS: FlowBridgeCallbackContract[] = [
  { process: 'logger', callbackName: 'onLoggerAppReady', params: [], trigger: 'logger.cpp:126-135(Logger::initializeEnd)' },
  { process: 'logger', callbackName: 'onLoggerAppShutDown', params: [], trigger: 'logger.cpp:215-218(Logger::onShutdownBegin)' },
  { process: 'logger', callbackName: 'onReadyForShutDown', params: [], trigger: 'logger.cpp:175-192(canShutdown 轮询;仅入口脚本定义才调用,Py_True 门)', definedGated: true },
  { process: 'logger', callbackName: 'onLogWrote', params: ['datas'], trigger: 'logger.cpp:286-316(仅入口脚本定义才调用;返回 False 撤持久化、str 改写持久行)', definedGated: true }
];

const INTERFACES_CALLBACKS: FlowBridgeCallbackContract[] = [
  { process: 'interfaces', callbackName: 'onInterfaceAppReady', params: [], trigger: 'interfaces.cpp:151-158(Interfaces::initializeEnd)' },
  { process: 'interfaces', callbackName: 'onInterfaceAppShutDown', params: [], trigger: 'interfaces.cpp:73-80(HasAttrString 守卫:入口脚本未定义则静默跳过)', definedGated: true },
  {
    process: 'interfaces',
    callbackName: 'onRequestCreateAccount',
    params: ['registerName', 'password', 'datas'],
    trigger: 'interfaces.cpp:488-533(dbmgr 转发注册请求,格式 "ssy#";同名在途静默忽略)',
    pairsWith: { kind: 'script-response', continuation: 'createAccountResponse' }
  },
  {
    process: 'interfaces',
    callbackName: 'onRequestAccountLogin',
    params: ['loginName', 'password', 'datas'],
    trigger: 'interfaces.cpp:605-650(dbmgr→interfaces 登录校验,格式 "ssy#";同名在途静默忽略)',
    pairsWith: { kind: 'script-response', continuation: 'accountLoginResponse' }
  },
  {
    process: 'interfaces',
    callbackName: 'onRequestCharge',
    params: ['ordersID', 'entityDBID', 'datas'],
    trigger: 'interfaces.cpp:717-763(baseapp KBEngine.charge 经 dbmgr 转发,格式 "sKy#";重复订单 ERROR_MSG)',
    pairsWith: { kind: 'script-response', continuation: 'chargeResponse' }
  }
];

const INTERFACES_APIS: FlowBridgeApiContract[] = [
  { process: 'interfaces', apiName: 'accountLoginResponse', params: ['commitName', 'realAccountName', 'extraDatas', 'errorCode'], callbackParams: [], trigger: 'api-interfaces.md §2(realAccountName 别名映射;errorCode=SERVER_SUCCESS 放行)' },
  { process: 'interfaces', apiName: 'createAccountResponse', params: ['commitName', 'realAccountName', 'extraDatas', 'errorCode'], callbackParams: [], trigger: 'api-interfaces.md §2(完成注册 pending 记录)' },
  { process: 'interfaces', apiName: 'chargeResponse', params: ['orderID', 'extraDatas', 'errorCode'], callbackParams: [], trigger: 'api-interfaces.md §2(完成订单 pending 记录)' }
];

/** Full bridge contract register (loginapp 6/dbmgr 4/logger 4/interfaces 5; machine has no contracts) */
export const BRIDGE_CALLBACK_CONTRACTS: readonly FlowBridgeCallbackContract[] = [
  ...LOGINAPP_CALLBACKS,
  ...DBMGR_CALLBACKS,
  ...LOGGER_CALLBACKS,
  ...INTERFACES_CALLBACKS
];

/** script -> engine API bridges (dbmgr 1/interfaces 3) */
export const BRIDGE_API_CONTRACTS: readonly FlowBridgeApiContract[] = [
  ...DBMGR_APIS,
  ...INTERFACES_APIS
];

const PROCESS_ROLE: Record<FlowBridgeProcess, FlowProcessRole> = {
  loginapp: 'bridge:loginapp',
  dbmgr: 'bridge:dbmgr',
  interfaces: 'bridge:interfaces',
  logger: 'bridge:other'
};

const roleFor = (process: FlowBridgeProcess): FlowProcessRole => PROCESS_ROLE[process];

export interface FlowBridgeEntryModule {
  filePath: string;
  text: string;
}

export interface FlowBridgeScanInput {
  rootKey: string;
  /** Entry modules provided by the deployment side (the fork repository carries no login/db/logger entry scripts -- missing =
   *  that process has no edges at all, no fabricated topology) */
  entryModules?: Partial<Record<FlowBridgeProcess, FlowBridgeEntryModule>>;
}

/** Entry-module binding of defined callbacks (engine -> script, two segments: external-entry -> script callback frame) */
export interface FlowBridgeBinding {
  process: FlowBridgeProcess;
  callbackName: string;
  contract: FlowBridgeCallbackContract;
  /** external-entry node (no fn -- the engine side is not a Python function) */
  entryNode: FlowGraphNode;
  /** Script callback frame (entry-module top-level def, fn real) */
  handlerNode: FlowGraphNode;
  /** engine -> script edge (messageKind engine-callback; async pairs = async-callback) */
  entryEdge: FlowGraphEdge;
}

export interface FlowBridgeScanResult {
  bindings: FlowBridgeBinding[];
  /** Contract exists but the entry module does not define it (listed honestly, zero edges) */
  undefinedCallbacks: Array<{
    process: FlowBridgeProcess;
    callbackName: string;
    reason: string;
  }>;
  /** Processes whose entry module is provided (only these processes can appear) */
  activeProcesses: FlowBridgeProcess[];
  /** Processes with contracts but no entry module provided (zero edges, listed honestly) */
  silentProcesses: FlowBridgeProcess[];
}

/** Entry-module top-level def line (1-based); duplicate names take the last def (Python name binding) */
const moduleLevelDefLines = (text: string, name: string): number[] => {
  const lines = text.split('\n');
  const found: number[] = [];
  const pattern = new RegExp(`^def\\s+${name}\\s*\\(`);
  lines.forEach((line, index) => {
    if (pattern.test(line)) {
      found.push(index + 1);
    }
  });
  return found;
};

export function scanBridgeContracts(input: FlowBridgeScanInput): FlowBridgeScanResult {
  const bindings: FlowBridgeBinding[] = [];
  const undefinedCallbacks: FlowBridgeScanResult['undefinedCallbacks'] = [];
  const activeProcesses: FlowBridgeProcess[] = [];
  const silentProcesses: FlowBridgeProcess[] = [];
  const processes: FlowBridgeProcess[] = ['loginapp', 'dbmgr', 'interfaces', 'logger'];

  for (const process of processes) {
    const module = input.entryModules?.[process];
    const contracts = BRIDGE_CALLBACK_CONTRACTS.filter(contract => contract.process === process);
    if (!module) {
      silentProcesses.push(process);
      continue;
    }
    activeProcesses.push(process);
    for (const contract of contracts) {
      const defLines = moduleLevelDefLines(module.text, contract.callbackName);
      if (defLines.length === 0) {
        undefinedCallbacks.push({
          process,
          callbackName: contract.callbackName,
          reason: contract.definedGated
            ? `入口模块未定义(引擎门控:仅定义才调用——${contract.trigger})`
            : `入口模块未定义(引擎调用将 traceback 后继续——${contract.trigger})`
        });
        continue;
      }
      const defLine = defLines[defLines.length - 1]; // Python name binding: the latter overrides
      const defText = module.text.split('\n')[defLine - 1].trim();
      const entryNode = flowGraphNode({
        rootKey: input.rootKey,
        role: roleFor(process),
        kind: 'external-entry',
        label: `外部入口:引擎回调 ${contract.callbackName}(${process};${contract.trigger})`
      });
      const handlerNode = flowGraphNode({
        rootKey: input.rootKey,
        role: roleFor(process),
        kind: 'function',
        fn: { name: contract.callbackName, filePath: module.filePath, signature: defText },
        declaration: { file: module.filePath, line: defLine, character: 0 },
        label: `桥接回调帧 ${contract.callbackName}(${process} 入口模块)`
      });
      const entryEdge = flowGraphEdge({
        fromNodeId: entryNode.id,
        toNodeId: handlerNode.id,
        callSite: null,
        direction: {
          fromRole: roleFor(process),
          toRole: roleFor(process),
          kind: 'downstream-call'
        },
        syncAsync: contract.pairsWith ? 'async-callback' : 'sync',
        messageKind: 'engine-callback',
        evidence: {
          type: 'declaration-contract',
          detail: `引擎契约 ${contract.trigger};入口模块 ${module.filePath}:${defLine} def 已定义`
        }
      });
      bindings.push({ process, callbackName: contract.callbackName, contract, entryNode, handlerNode, entryEdge });
    }
  }
  return { bindings, undefinedCallbacks, activeProcesses, silentProcesses };
}
