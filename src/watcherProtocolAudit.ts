/**
 * Verify the watcher protocol numbers of a target version (IDE-LIV-002): record verified item by item, pinning the
 * production mapping (src/kbengineProtocol.ts WATCHER_QUERY_MSG_IDS and the reply constants) to the source of a
 * concrete engine version -- target version kbengine@f85ad81 (verified in the local repo); the request numbers
 * come from the <component::queryWatcher> sections of kbe/res/server/messages_fixed_defaults.xml, the reply
 * number 65502 comes from CONSOLE_WATCHERCB_MSGID in kbe/src/lib/helper/console_helper.h. The verify function
 * meshes the audit table with the production mapping item by item: any drift on either side turns the test red;
 * unverified constants are not carried over.
 */

import {
  CELLAPPMGR_SPACE_VIEWER_MSG_ID,
  CELLAPP_SPACE_VIEWER_MSG_ID,
  COMPONENT_NAMES,
  CONSOLE_LOG_MSG_ID,
  CONSOLE_PROFILE_CB_MSG_ID,
  LOGGER_APP_ACTIVE_TICK_MSG_ID,
  LOGGER_DEREGISTER_LOG_WATCHER_MSG_ID,
  LOGGER_REGISTER_LOG_WATCHER_MSG_ID
} from './backend/kbengineProtocol';

/** Target version used for verification (engine repo and file; aligned with engineVersion on the LIV-001 registry face) */
export const WATCHER_PROTOCOL_AUDIT_VERSION = {
  repoUrl: 'https://github.com/kbengine/kbengine',
  commit: 'f85ad81',
  xmlSource: 'kbe/res/server/messages_fixed_defaults.xml'
};

export interface WatcherMessageProtocolAuditEntry {
  /** COMPONENT_TYPE enum values (common.h) */
  componentType: number;
  componentName: string;
  requestMsgId: number;
  /** Engine source basis: file + xml section name (section name carries the number, each item pointable) */
  requestSource: string;
}

/** Request number citations item by item (obtained from verifying f85ad81) */
export const WATCHER_MESSAGE_PROTOCOL_AUDIT: WatcherMessageProtocolAuditEntry[] = [
  { componentType: 1, componentName: 'dbmgr', requestMsgId: 41006, requestSource: 'kbe/res/server/messages_fixed_defaults.xml <Dbmgr::queryWatcher><id>41006' },
  { componentType: 2, componentName: 'loginapp', requestMsgId: 41003, requestSource: 'kbe/res/server/messages_fixed_defaults.xml <Loginapp::queryWatcher><id>41003' },
  { componentType: 3, componentName: 'baseappmgr', requestMsgId: 41004, requestSource: 'kbe/res/server/messages_fixed_defaults.xml <Baseappmgr::queryWatcher><id>41004' },
  { componentType: 4, componentName: 'cellappmgr', requestMsgId: 41005, requestSource: 'kbe/res/server/messages_fixed_defaults.xml <Cellappmgr::queryWatcher><id>41005' },
  { componentType: 5, componentName: 'cellapp', requestMsgId: 41002, requestSource: 'kbe/res/server/messages_fixed_defaults.xml <Cellapp::queryWatcher><id>41002' },
  { componentType: 6, componentName: 'baseapp', requestMsgId: 41001, requestSource: 'kbe/res/server/messages_fixed_defaults.xml <Baseapp::queryWatcher><id>41001' },
  { componentType: 10, componentName: 'logger', requestMsgId: 41008, requestSource: 'kbe/res/server/messages_fixed_defaults.xml <Logger::queryWatcher><id>41008' },
  { componentType: 13, componentName: 'interfaces', requestMsgId: 41007, requestSource: 'kbe/res/server/messages_fixed_defaults.xml <Interfaces::queryWatcher><id>41007' }
];

/** Reply number citation: watcher data replies go through the console channel */
export const WATCHER_CB_PROTOCOL_AUDIT = {
  msgId: 65502,
  source: 'kbe/src/lib/helper/console_helper.h:11 CONSOLE_WATCHERCB_MSGID = 65502'
};

export interface WatcherProtocolVerifyVerdict {
  ok: boolean;
  mismatches: string[];
}

/** Production mapping <-> audit table meshed item by item: missing keys / extra keys / wrong numbers all named */
export function verifyWatcherProtocolAgainstAudit(
  actual: Record<number, number>
): WatcherProtocolVerifyVerdict {
  const mismatches: string[] = [];
  for (const entry of WATCHER_MESSAGE_PROTOCOL_AUDIT) {
    const actualId = actual[entry.componentType];
    if (actualId === undefined) {
      mismatches.push(`缺 ${entry.componentName}(${entry.componentType}) 的请求号(审计:${entry.requestMsgId})`);
    } else if (actualId !== entry.requestMsgId) {
      mismatches.push(
        `${entry.componentName}(${entry.componentType}) 请求号不符:生产 ${actualId} vs 审计 ${entry.requestMsgId}(${entry.requestSource})`
      );
    }
  }
  for (const componentType of Object.keys(actual).map(Number)) {
    if (!WATCHER_MESSAGE_PROTOCOL_AUDIT.some(entry => entry.componentType === componentType)) {
      mismatches.push(`多出未审计的组件类型 ${componentType}(${COMPONENT_NAMES[componentType] ?? '?'}) 请求号 ${actual[componentType]}`);
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

// ---------------------------------------------------------------------------
// guiconsole console chain (KB-GC-001) audit lock: request/receipt numbers of the log tail face cited item by
// item; the production constants (src/kbengineProtocol.ts LOGGER_* / CONSOLE_LOG_MSG_ID) and this table are
// meshed item by item, drift turns red (same mechanism as IDE-LIV-002).
export const CONSOLE_PROTOCOL_AUDIT_VERSION = {
  repoUrl: 'https://github.com/kbengine/kbengine',
  commit: '3082ab5',
  xmlSource: 'kbe/res/server/messages_fixed_defaults.xml'
};

export interface ConsoleRequestAuditEntry {
  name: string;
  requestMsgId: number;
  requestSource: string;
}

export const CONSOLE_PROTOCOL_AUDIT: {
  appActiveTick: ConsoleRequestAuditEntry;
  registerLogWatcher: ConsoleRequestAuditEntry;
  deregisterLogWatcher: ConsoleRequestAuditEntry;
  consoleLog: { msgId: number; source: string };
} = {
  appActiveTick: {
    name: 'onAppActiveTick',
    requestMsgId: 701,
    requestSource: 'kbe/res/server/messages_fixed_defaults.xml <Logger::onAppActiveTick><id>701'
  },
  registerLogWatcher: {
    name: 'registerLogWatcher',
    requestMsgId: 702,
    requestSource: 'kbe/res/server/messages_fixed_defaults.xml <Logger::registerLogWatcher><id>702'
  },
  deregisterLogWatcher: {
    name: 'deregisterLogWatcher',
    requestMsgId: 703,
    requestSource: 'kbe/res/server/messages_fixed_defaults.xml <Logger::deregisterLogWatcher><id>703'
  },
  consoleLog: {
    msgId: 65501,
    source: 'kbe/src/lib/helper/console_helper.h:10 CONSOLE_LOG_MSGID = 65501'
  }
};

// ---------------------------------------------------------------------------
// KB-VIS-007 SpaceViewer channel audit lock: setSpaceViewer is a real engine
// write/subscription channel, so unlike the watcher face it is pinned to the
// engine source item by item and meshed with the production constants (same
// mechanism as the console chain above). Engine workspace verified against
// /home/cui/workspaces/kbengine (fork), 2026-12-08, real-machine acceptance.
export const SPACE_VIEWER_PROTOCOL_AUDIT_VERSION = {
  repoUrl: 'local engine workspace',
  commit: 'fork (2026-12-08)',
  sources: [
    'kbe/src/server/cellappmgr/cellappmgr.cpp:631-643',
    'kbe/src/server/cellapp/cellapp.cpp:2335-2348',
    'kbe/src/lib/helper/console_helper.h:12 CONSOLE_PROFILECB_MSGID'
  ]
};

export interface SpaceViewerAuditEntry {
  name: string;
  msgId: number;
  source: string;
}

export const SPACE_VIEWER_PROTOCOL_AUDIT: {
  manager: SpaceViewerAuditEntry;
  cellapp: SpaceViewerAuditEntry;
  push: { msgId: number; source: string };
} = {
  manager: {
    name: 'Cellappmgr::setSpaceViewer',
    msgId: 50004,
    source: 'kbe/src/server/cellappmgr/cellappmgr.cpp:631-643 (int8 del + uint32 spaceID)'
  },
  cellapp: {
    name: 'Cellapp::setSpaceViewer',
    msgId: 50005,
    source: 'kbe/src/server/cellapp/cellapp.cpp:2335-2348 (int8 del + uint32 spaceID + uint32 cellID, cellID=0 views all cells)'
  },
  push: {
    msgId: 65503,
    source: 'kbe/src/lib/helper/console_helper.h:12 CONSOLE_PROFILECB_MSGID = 65503 (forced in both sendStream variants)'
  }
};

/** SpaceViewer production constants <-> audit table meshing (drift on either side turns red) */
export function verifySpaceViewerProtocolAgainstAudit(
  actual: {
    manager: number;
    cellapp: number;
    push: number;
  } = {
    manager: CELLAPPMGR_SPACE_VIEWER_MSG_ID,
    cellapp: CELLAPP_SPACE_VIEWER_MSG_ID,
    push: CONSOLE_PROFILE_CB_MSG_ID
  }
): WatcherProtocolVerifyVerdict {
  const mismatches: string[] = [];
  const requestPairs: Array<[SpaceViewerAuditEntry, number]> = [
    [SPACE_VIEWER_PROTOCOL_AUDIT.manager, actual.manager],
    [SPACE_VIEWER_PROTOCOL_AUDIT.cellapp, actual.cellapp]
  ];
  for (const [entry, actualId] of requestPairs) {
    if (actualId !== entry.msgId) {
      mismatches.push(
        `${entry.name} 请求号不符:生产 ${actualId} vs 审计 ${entry.msgId}(${entry.source})`
      );
    }
  }
  if (actual.push !== SPACE_VIEWER_PROTOCOL_AUDIT.push.msgId) {
    mismatches.push(
      `SpaceViewer push 回执号不符:生产 ${actual.push} vs 审计 ${SPACE_VIEWER_PROTOCOL_AUDIT.push.msgId}(${SPACE_VIEWER_PROTOCOL_AUDIT.push.source})`
    );
  }
  return { ok: mismatches.length === 0, mismatches };
}

/** console chain production constants <-> audit table meshing; actual defaults to the current production constants (tests pass a forged table to test drift detection) */
export function verifyConsoleProtocolAgainstAudit(
  actual: {
    appActiveTick: number;
    registerLogWatcher: number;
    deregisterLogWatcher: number;
    consoleLog: number;
  } = {
    appActiveTick: LOGGER_APP_ACTIVE_TICK_MSG_ID,
    registerLogWatcher: LOGGER_REGISTER_LOG_WATCHER_MSG_ID,
    deregisterLogWatcher: LOGGER_DEREGISTER_LOG_WATCHER_MSG_ID,
    consoleLog: CONSOLE_LOG_MSG_ID
  }
): WatcherProtocolVerifyVerdict {
  const mismatches: string[] = [];
  const requestPairs: Array<[ConsoleRequestAuditEntry, number]> = [
    [CONSOLE_PROTOCOL_AUDIT.appActiveTick, actual.appActiveTick],
    [CONSOLE_PROTOCOL_AUDIT.registerLogWatcher, actual.registerLogWatcher],
    [CONSOLE_PROTOCOL_AUDIT.deregisterLogWatcher, actual.deregisterLogWatcher]
  ];
  for (const [entry, actualId] of requestPairs) {
    if (actualId !== entry.requestMsgId) {
      mismatches.push(
        `${entry.name} 请求号不符:生产 ${actualId} vs 审计 ${entry.requestMsgId}(${entry.requestSource})`
      );
    }
  }
  if (actual.consoleLog !== CONSOLE_PROTOCOL_AUDIT.consoleLog.msgId) {
    mismatches.push(
      `consoleLog 回执号不符:生产 ${actual.consoleLog} vs 审计 ${CONSOLE_PROTOCOL_AUDIT.consoleLog.msgId}(${CONSOLE_PROTOCOL_AUDIT.consoleLog.source})`
    );
  }
  return { ok: mismatches.length === 0, mismatches };
}
