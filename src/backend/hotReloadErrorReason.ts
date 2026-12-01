/**
 * HR-STATE-010 error reason, seven actionable classes (pure core, zero vscode, zero IO):
 * - input = the free text landing in ledger record.detail / FAILED reason (produced by the existing
 *   faces: send failure, syntax gate rejection, module identity diagnostics, receipt verification,
 *   def structure change, etc.); output = seven-class reason qualification + Chinese label + action
 *   suggestion;
 * - classification only qualifies and never swallows the original text -- format face =
 *   `[label] original (suggestion: ...)`; an unknown classification is passed through as is (no
 *   guessing the class, no label invented out of thin air);
 * - division of labour with hotReloadTransportErrors (RUST-419): the transport side already emits
 *   "qualification + action suggestion" messages; this layers the "seven-class label" on top and adds
 *   action suggestions for the remaining faces -- messages of the transport class already carry the
 *   action, so no suggestion is layered on;
 * - the match order is semantic: module conflict / restart required / untrusted receipt come before
 *   configuration (specific before generic); HTTP status (server refused) comes before transport
 *   (request never arrived).
 */

/** Seven actionable reasons + unknown (honest, no guessing) */
export type HotReloadErrorReason =
  | 'config-error'
  | 'module-conflict'
  | 'syntax-error'
  | 'target-unreachable'
  | 'apply-failed'
  | 'receipt-untrusted'
  | 'restart-required'
  | 'unknown';

/** Classification result: qualification + Chinese label + action suggestion (a message with an embedded suggestion returns an empty string) */
export interface HotReloadErrorReasonInfo {
  readonly category: HotReloadErrorReason;
  readonly label: string;
  readonly hint: string;
}

/** Chinese labels for the seven classes (only verified facts; unknown = other, no name invented) */
export const HOT_RELOAD_ERROR_REASON_LABELS: Record<HotReloadErrorReason, string> = {
  'config-error': '配置错误',
  'module-conflict': '模块冲突',
  'syntax-error': '语法错误',
  'target-unreachable': '目标不可达',
  'apply-failed': '应用失败',
  'receipt-untrusted': '回执不可信',
  'restart-required': '需重启',
  unknown: '其他'
};

/** Real output signals of each face (source strings, kept verbatim-recognisable as the face semantics evolve; changing a face requires syncing the test corpus) */
const MODULE_CONFLICT_ERROR = /多个脚本资源根|命中多个脚本|歧义|ambiguous/i;
const RESTART_REQUIRED_ERROR = /需重启|结构性 def 变更|保守按结构性处理/i;
const RECEIPT_UNTRUSTED_ERROR = /回执不可信|不升格|无可信|可疑回执|基准缺失|digest.*不符|digest 缺失/i;
const SYNTAX_ERROR = /语法检查未通过|良构失败|语法错误/i;
const CONFIG_ERROR =
  /未配置|不在任何脚本资源根内|fileUri 为空|user override 非法|invalid-stem|无效/i;
const TARGET_UNREACHABLE_ERROR =
  /端点不可达|证书校验失败|代理错误|目标连接中断|传输失败|HTTP 发送失败|请求超时|拒绝连接/i;
const APPLY_FAILED_ERROR = /HTTP 状态 \d+:非 2xx|应用失败|拒绝应用|服务器.*(拒绝|失败)|apply.*失败/i;

/**
 * Free text -> seven-class qualification (unknown is honestly unknown, no guessing). Only matches the
 * verbatim signals each face really produces; specific matches come before generic ones; the
 * qualification never swallows the original text (the caller keeps it).
 */
export function classifyHotReloadErrorReason(raw: string): HotReloadErrorReasonInfo {
  const text = raw ?? '';
  if (MODULE_CONFLICT_ERROR.test(text)) {
    return {
      category: 'module-conflict',
      label: HOT_RELOAD_ERROR_REASON_LABELS['module-conflict'],
      hint: '确保文件唯一命中一个脚本资源根'
    };
  }
  if (RESTART_REQUIRED_ERROR.test(text)) {
    return {
      category: 'restart-required',
      label: HOT_RELOAD_ERROR_REASON_LABELS['restart-required'],
      hint: '' // the message already contains "restart the process before applying"; no suggestion layered on
    };
  }
  if (RECEIPT_UNTRUSTED_ERROR.test(text)) {
    return {
      category: 'receipt-untrusted',
      label: HOT_RELOAD_ERROR_REASON_LABELS['receipt-untrusted'],
      hint: '确认目标端热更协议支持回执核验并重试'
    };
  }
  if (SYNTAX_ERROR.test(text)) {
    return {
      category: 'syntax-error',
      label: HOT_RELOAD_ERROR_REASON_LABELS['syntax-error'],
      hint: '修正脚本语法错误后重新保存'
    };
  }
  if (CONFIG_ERROR.test(text)) {
    return {
      category: 'config-error',
      label: HOT_RELOAD_ERROR_REASON_LABELS['config-error'],
      hint: '配置脚本资源根(kbengine.hotReload.tempEdit.scriptRoot)后重试'
    };
  }
  if (TARGET_UNREACHABLE_ERROR.test(text)) {
    return {
      category: 'target-unreachable',
      label: HOT_RELOAD_ERROR_REASON_LABELS['target-unreachable'],
      hint: '' // the message already contains actions such as "check address/port/retry"; no suggestion layered on
    };
  }
  if (APPLY_FAILED_ERROR.test(text)) {
    return {
      category: 'apply-failed',
      label: HOT_RELOAD_ERROR_REASON_LABELS['apply-failed'],
      hint: '查看目标服务日志确认应用失败原因'
    };
  }
  return {
    category: 'unknown',
    label: HOT_RELOAD_ERROR_REASON_LABELS.unknown,
    hint: ''
  };
}

/**
 * Actionable format face: known class -> `[label] original (suggestion: ...)`; unknown -> original as is
 * (no class guessed, no change to user-visible text). The suggestion is layered on only when that
 * face's message has no embedded action.
 */
export function formatHotReloadErrorReason(raw: string): string {
  const info = classifyHotReloadErrorReason(raw);
  if (info.category === 'unknown') {
    return raw;
  }
  const hintSuffix = info.hint.length > 0 ? `(建议:${info.hint})` : '';
  return `[${info.label}] ${raw}${hintSuffix}`;
}
