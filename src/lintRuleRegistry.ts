// IDE-LINT-011: unified lint rule registration and the capability roster. Every rule registers its
// code/severity/applicable roles/toggle keys/trigger entry/fix support/implementation status/source module — a single
// truth source (the rule table), consumed by the "Kode Lint Rules" report command and the consistency tests.
// The canonical numbers correspond one-to-one with the rule master table in docs/zh/guide/kbengine-lint-rules.md
// (delivered diagnostics unregistered in the table continue the numbering: KBE-PY-011..014 / KBE-DEF-010..013).
//
// A pure logic layer: no vscode import, no config reads — the toggle-enabled state is injected by the caller
// (isToggleEnabled); this module only registers and renders. The three status tiers are kept distinct:
//   - implemented: real diagnostics already published (visible in Problems, carried by the diagnostic set);
//   - hint-only  : hover/inlay/completion metadata only, no diagnostic (the rule coverage table says so);
//   - pending    : not yet implemented (never posing as delivered).
//
// The consistency contract (test-pinned): an implemented rule's code string must appear in a real
// src module (structural diagnostics publish without a code, and the rule table says so); every toggle a rule
// references must exist in package.json contributes.configuration; and every diagnostic-class config key in
// package.json must be referenced by at least one rule (no orphan toggles).

/** The rule implementation status (implemented / hint-only / pending) */
export type LintRuleStatus = 'implemented' | 'hint-only' | 'pending';

/** The trigger entry (real-time diagnostics / on-demand analysis / hint metadata) */
export type LintRuleTrigger = '实时(open/edit)' | '实时结构' | '按需分析' | 'hover/inlay/补全';

/** The registration description of one lint rule */
export interface LintRuleDescriptor {
  /** The canonical number (the rule-master-table doc number, e.g. KBE-PY-001; pending items use todo numbers) */
  id: string;
  /** The diagnostic code (`kbengine.*` or a Rust lint id); hint-only/pending/codeless structural diagnostics are null */
  code: string | null;
  /** The rule title (Chinese) */
  title: string;
  /** The severity (implemented only) */
  severity: 'Error' | 'Warning' | 'Information' | null;
  /** The applicable roles/face (engine components or doc domains) */
  roles: string;
  /** The config toggle key set (empty = no independent toggle/always-on outside the master switch; any one on enables the rule) */
  toggles: readonly string[];
  /** The trigger entry */
  trigger: LintRuleTrigger;
  /** Fix support: false = none; true = yes; a string = the fix name */
  quickFix: boolean | string;
  /** The implementation status */
  status: LintRuleStatus;
  /** The implementing source module (the evidence face; hint-only/pending carry the researched/pending module) */
  source: string;
}

/**
 * The rule table (the single truth source). Ordering: implemented first (grouped by role), then
 * hint-only, then pending. Both code and toggles must match the package.json/src truth (test-locked).
 */
export const LINT_RULES: readonly LintRuleDescriptor[] = [
  // -- Python script real-time diagnostics (implemented) --------------------------------------------
  {
    id: 'KBE-PY-001', code: 'kbengine.receiverNone',
    title: '直接引用可能为 None 的 self.cell/base/client 成员',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.receiverNoneDiagnostics'], trigger: '实时(open/edit)',
    quickFix: '包裹守卫/提前返回', status: 'implemented',
    source: 'src/backend/receiverNoneDiagnostics.ts'
  },
  {
    id: 'KBE-PY-003', code: 'kbengine.sectionMismatch',
    title: 'receiver 与 .def 方法声明段不匹配',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.receiverNoneDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/receiverNoneDiagnostics.ts'
  },
  {
    id: 'KBE-PY-011', code: 'kbengine.attributeNone',
    title: '用户自管 self.<attr> 含 None 且未窄化的成员访问',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.attributeNoneDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/selfAttributeNoneDiagnostics.ts'
  },
  {
    id: 'KBE-PY-012', code: 'kbengine.propertyDirectionViolation',
    title: 'def 属性访问方向违规(位置不在 Flags 域位内)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.propertyDirectionDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/propertyDirectionDiagnostics.ts'
  },
  {
    id: 'KBE-PY-012b', code: 'kbengine.propertyDirectionScopeUnknown',
    title: '属性方向判定文件作用域不足(降级参考信息)',
    severity: 'Information', roles: 'base/cell/client',
    toggles: ['kbengine.propertyDirectionDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/propertyDirectionDiagnostics.ts'
  },
  {
    id: 'KBE-PY-013', code: 'kbengine.spaceNav',
    title: '空间/导航语义(保留键 _mapping/无 canNavigate 的 navigate/键类型)',
    severity: 'Warning', roles: 'base/cell',
    toggles: ['kbengine.spaceNavDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/spaceNavDiagnostics.ts'
  },
  {
    id: 'KBE-PY-014', code: 'kbengine.startupScript',
    title: '启动脚本启动行未知 --参数/非数字 --cid/--gus/未赋值引用',
    severity: 'Warning', roles: '启动脚本',
    toggles: ['kbengine.startupScriptDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/kbengineStartupScript.ts'
  },
  {
    id: 'KBE-PY-007', code: 'kbengine.readOnlyWrite',
    title: '写入引擎内建只读属性(普通/增强/注解赋值与 del)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.readOnlyWriteDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/readOnlyWriteDiagnostics.ts'
  },
  // -- def/structure real-time diagnostics (implemented) --------------------------------------------
  {
    id: 'KBE-DEF-001', code: 'kbengine.unknownType',
    title: '未知 Type/Flags/DetailLevel',
    severity: 'Warning', roles: 'def',
    toggles: [
      'kbengine.diagnostics.checkUnknownTypes',
      'kbengine.diagnostics.checkUnknownFlags',
      'kbengine.diagnostics.checkUnknownDetailLevels'
    ],
    trigger: '实时结构', quickFix: '替换为已注册类型',
    status: 'implemented', source: 'src/defAnalyzer.ts(languageProviders 发布)'
  },
  {
    id: 'KBE-DEF-003', code: null,
    title: '同域重复定义、缺失/重复必需字段(结构诊断发布时不带 code)',
    severity: 'Warning', roles: 'def',
    toggles: [
      'kbengine.enableStructureDiagnostics',
      'kbengine.diagnostics.checkDuplicateDefinitions',
      'kbengine.diagnostics.checkMissingPropertyFields'
    ],
    trigger: '实时结构', quickFix: false,
    status: 'implemented', source: 'src/backend/defAnalyzer.ts'
  },
  {
    id: 'KBE-DEF-009', code: 'duplicate-entity-name',
    title: 'entities.xml 重复实体注册',
    severity: 'Warning', roles: 'def',
    toggles: [], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/entitiesXmlAnalysis.ts'
  },
  {
    id: 'KBE-DEF-010', code: 'kbengine.userTypeContractMethodMissing',
    title: 'user_type 三契约方法缺失(createObjFromDict/getDictFromObj/isSameType)',
    severity: 'Error', roles: 'def',
    toggles: ['kbengine.enableDiagnostics'], trigger: '实时(open/edit)',
    quickFix: '生成空实现', status: 'implemented',
    source: 'src/backend/userTypeContract.ts'
  },
  {
    id: 'KBE-DEF-011', code: 'def-method-missing-in-python',
    title: 'def 声明方法在 Python 缺实现',
    severity: 'Warning', roles: 'def',
    toggles: ['kbengine.diagnostics.checkDefMethodMissingInPython'],
    trigger: '实时(open/edit)', quickFix: '生成方法骨架',
    status: 'implemented', source: 'src/backend/defMethodConsistency.ts'
  },
  {
    id: 'KBE-DEF-012', code: 'kbengine.pythonMethodNotInDef',
    title: 'Python 方法在 def 无声明',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.diagnostics.checkPythonMethodNotInDef'],
    trigger: '实时(open/edit)', quickFix: false,
    status: 'implemented', source: 'src/backend/defMethodConsistency.ts'
  },
  {
    id: 'KBE-DEF-013', code: 'kbengine.processTopology',
    title: '进程拓扑定义与定义期错配预警',
    severity: 'Warning', roles: 'def/清单',
    toggles: ['kbengine.diagnostics.checkProcessTopology'],
    trigger: '实时(open/edit)', quickFix: false,
    status: 'implemented', source: 'src/backend/processTopologyDiagnostics.ts'
  },
  {
    id: 'KBE-DEF-014', code: 'kbengine.types.forwardRef',
    title: 'types.xml 结构完整性(前向引用/循环·_保留前缀·重定义·ARRAY of 缺失或未知·FIXED_DICT 缺 Properties/字段缺 Type/字段类型未知·FD 字段 ENTITYCALL 静默降持久化,共 8 码;按引擎单遍序敏装载真源逐条取证)',
    severity: 'Error', roles: 'types.xml',
    toggles: [],
    trigger: '实时(open/edit)', quickFix: false,
    status: 'implemented', source: 'src/backend/typesXmlStructureCheck.ts(发布 src/languageProviders/validation.ts,RUST-177/KBE-007)'
  },
  {
    id: 'KBE-DEF-015', code: 'kbengine.persistentEntityCall',
    title: 'def 属性 Persistent=true × 类型解析到 ENTITYCALL(引擎构造 PropertyDescription 无日志静默 isPersistent=false——以为在持久化其实不会持久化;别名链末端 ENTITYCALL 同判,内联 ARRAY 属性不触发引擎判定不报)',
    severity: 'Warning', roles: 'def',
    toggles: [],
    trigger: '实时(open/edit)', quickFix: false,
    status: 'implemented', source: 'src/backend/persistentEntityCallCheck.ts(发布 src/languageProviders/validation.ts,RUST-177/KBE-007)'
  },
  // -- Workspace config-layer real-time diagnostics (implemented, intranet dev-machine environment adaptation review)
  // docs/analysis/intranet-env-audit.md §4/§5)────────────────────
  {
    id: 'KBE-CFG-001', code: 'kbengine.configContract.debugComponentsEmpty',
    title: 'debug.json components 空/缺(unparsable/telnet 段整段被注释同族)',
    severity: 'Warning', roles: '工作区配置(.kbengine/debug.json)',
    toggles: ['kbengine.configContractDiagnostics'],
    trigger: '实时(open/edit)', quickFix: false,
    status: 'implemented', source: 'src/backend/configContractDiagnostics.ts'
  },
  {
    id: 'KBE-CFG-002', code: 'kbengine.configContract.debugTelnetPortMismatch',
    title: '已知组件 telnet 端口缺失或偏离引擎默认(31000/32000/40000/50000 等)',
    severity: 'Warning', roles: '工作区配置(.kbengine/debug.json)',
    toggles: ['kbengine.configContractDiagnostics'],
    trigger: '实时(open/edit)', quickFix: false,
    status: 'implemented', source: 'src/backend/configContractDiagnostics.ts'
  },
  {
    id: 'KBE-CFG-003', code: 'kbengine.configContract.extraPathsDoubleUp',
    title: 'extraPaths 双层上跳(../..)或指向不存在目录',
    severity: 'Warning', roles: '工作区配置(.vscode/settings.json)',
    toggles: ['kbengine.configContractDiagnostics'],
    trigger: '实时(open/edit)', quickFix: false,
    status: 'implemented', source: 'src/backend/configContractDiagnostics.ts'
  },
  {
    id: 'KBE-CFG-004', code: 'kbengine.configContract.gitignoreMissingKbengine',
    title: '.gitignore 缺 .kbengine/ 托管目录条目(误提交含密码 debug.json 风险)',
    severity: 'Warning', roles: '工作区配置(.gitignore)',
    toggles: ['kbengine.configContractDiagnostics'],
    trigger: '实时(open/edit)', quickFix: false,
    status: 'implemented', source: 'src/backend/configContractDiagnostics.ts'
  },
  {
    id: 'KBE-CFG-005', code: 'kbengine.configContract.telnetPasswordDocConflict',
    title: 'CLAUDE.md/README 声明的 telnet 密码/端口与 debug.json 实值冲突',
    severity: 'Warning', roles: '工作区配置(文档↔debug.json 对账)',
    toggles: ['kbengine.configContractDiagnostics'],
    trigger: '实时(open/edit)', quickFix: false,
    status: 'implemented', source: 'src/backend/configContractDiagnostics.ts'
  },
  {
    id: 'KBE-CFG-006', code: 'kbengine.configContract.extraPathsAbsolute',
    title: 'extraPaths 绝对路径条目(应为 ${workspaceFolder}/... 变量形态,CFG-02)',
    severity: 'Warning', roles: '工作区配置(.vscode/settings.json)',
    toggles: ['kbengine.configContractDiagnostics'],
    trigger: '实时(open/edit)', quickFix: false,
    status: 'implemented', source: 'src/backend/configContractDiagnostics.ts'
  },
  // -- Config value validation (implemented, KSEM-CFG-05: graded evidence — the type face is Error (engine
  // read-point/type-declaration evidence, startup-parse-failure grade)/the enum face is Warning (comment enum
  // blocks, engine mask/ignore)/unknown keys are Information (custom-only keys are tolerated); range/required
  // with no evidence source produce nothing) -----------------------------------------------------
  {
    id: 'KBE-CFG-007', code: 'kbengine.configValue.typeMismatch',
    title: '配置值类型不符(引擎读取点/注释类型声明证据,坏值启动解析失败级)',
    severity: 'Error', roles: 'kbengine.xml',
    toggles: ['kbengine.configValueDiagnostics'],
    trigger: '实时(open/edit)', quickFix: false,
    status: 'implemented', source: 'src/backend/configValueValidation.ts'
  },
  {
    id: 'KBE-CFG-008', code: 'kbengine.configValue.enumMismatch',
    title: '配置值不在注释枚举块(引擎对未登记值按掩码/忽略处理)',
    severity: 'Warning', roles: 'kbengine.xml',
    toggles: ['kbengine.configValueDiagnostics'],
    trigger: '实时(open/edit)', quickFix: false,
    status: 'implemented', source: 'src/backend/configValueValidation.ts'
  },
  {
    id: 'KBE-CFG-009', code: 'kbengine.configValue.unknownKey',
    title: 'kbengine.xml 独有键(引擎配置层只读已知键,custom 独有键被容忍忽略)',
    severity: 'Information', roles: 'kbengine.xml',
    toggles: ['kbengine.configValueDiagnostics'],
    trigger: '实时(open/edit)', quickFix: false,
    status: 'implemented', source: 'src/backend/configValueValidation.ts'
  },
  // -- def on-demand analysis (implemented, not real-time) ------------------------------------------
  {
    id: 'KBE-DEF-004', code: 'phantom-type',
    title: '未注册类型(BOOL/BOOLEAN/TUPLE/MAP)或 ARRAY 错误拼写(FIXED_ARRAY)',
    severity: 'Warning', roles: 'def',
    toggles: [], trigger: '按需分析', quickFix: false,
    status: 'implemented', source: 'src/backend/defAnalyzer.ts'
  },
  {
    id: 'KBE-DEF-005', code: 'invalid-identifier',
    title: '方法/属性/继承声明非法名称',
    severity: 'Error', roles: 'def',
    toggles: [], trigger: '按需分析', quickFix: false,
    status: 'implemented', source: 'src/backend/defAnalyzer.ts'
  },
  {
    id: 'KBE-DEF-005b', code: 'engine-limited-name',
    title: '引擎限定名',
    severity: 'Error', roles: 'def',
    toggles: [], trigger: '按需分析', quickFix: false,
    status: 'implemented', source: 'src/backend/defAnalyzer.ts'
  },
  {
    id: 'KBE-DEF-005c', code: 'method-property-collision',
    title: '方法/属性声明名称冲突',
    severity: 'Error', roles: 'def',
    toggles: [], trigger: '按需分析', quickFix: false,
    status: 'implemented', source: 'src/backend/defAnalyzer.ts'
  },
  {
    id: 'KBE-DEF-005d', code: 'inherited-name-collision',
    title: '继承名冲突',
    severity: 'Error', roles: 'def',
    toggles: [], trigger: '按需分析', quickFix: false,
    status: 'implemented', source: 'src/backend/defAnalyzer.ts'
  },
  {
    id: 'KBE-DEF-006', code: 'heavy-sync-broadcast',
    title: '重负载属性广播',
    severity: 'Warning', roles: 'def',
    toggles: [], trigger: '按需分析', quickFix: false,
    status: 'implemented', source: 'src/backend/defAnalyzer.ts'
  },
  {
    id: 'KBE-DEF-006b', code: 'redundant-detail-level',
    title: '无效 DetailLevel 配置',
    severity: 'Warning', roles: 'def',
    toggles: [], trigger: '按需分析', quickFix: false,
    status: 'implemented', source: 'src/backend/defAnalyzer.ts'
  },
  // -- Hint-only (hint-only, no diagnostics) --------------------------------------------------------
  // The engine entity API (methods, e.g. teleport/addTimer) role-face table is not yet built -> stays hint-only;
  // property role misuse is implemented (see KBE-PY-008b).
  {
    id: 'KBE-PY-008', code: null,
    title: '在错误角色访问引擎 API(仅 hover/补全元数据;属性面已实现 KBE-PY-008b)',
    severity: null, roles: 'base/cell/client',
    toggles: ['kbengine.entity.builtinProperties'], trigger: 'hover/inlay/补全',
    quickFix: false, status: 'hint-only',
    source: 'src/backend/entityBuiltinProperties.ts'
  },
  {
    id: 'KBE-PY-008b', code: 'kbengine.roleMisuse',
    title: '在错误角色访问引擎属性(属性角色错用实时 Warning)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.roleMisuseDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/roleMisuseDiagnostics.ts(属性面表取 entityBuiltinProperties.ts)'
  },
  {
    id: 'KBE-PY-009', code: 'kbengine.rpcArgCount',
    title: 'RPC 参数数量与 .def 不一致(调用点实参数对账)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.rpcArgCountDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/rpcArgCountDiagnostics.ts'
  },
  {
    id: 'KBE-PY-010', code: 'kbengine.postDestroy',
    title: 'Entity 销毁后访问 lint(同函数同块可确定范围)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.postDestroyDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/postDestroyDiagnostics.ts'
  },
  {
    id: 'KBE-PY-018', code: 'kbengine.cellDataWriteType',
    title: 'cellData 已知字段写入类型校验(结构与引擎标量范围)',
    severity: 'Warning', roles: 'cell',
    toggles: ['kbengine.cellDataWriteDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/cellDataWriteCheck.ts'
  },
  {
    id: 'KBE-PY-019', code: 'kbengine.cellDataWrongKey',
    title: 'cellData 错键提示(未知键缺失/拼写候选,按世界开放度分级)',
    severity: 'Warning', roles: 'cell',
    toggles: ['kbengine.cellDataWrongKeyDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/cellDataWrongKey.ts'
  },
  {
    id: 'KBE-PY-020', code: 'kbengine.cellDataLifecycle',
    title: 'cellData 回调入口访问(onGetCell 内读已删属性必抛,base 侧)',
    severity: 'Warning', roles: 'base',
    toggles: ['kbengine.cellDataCallbackDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/cellDataCallbackCheck.ts'
  },
  {
    id: 'KBE-PY-021', code: 'kbengine.fixedDictConstruct',
    title: 'FIXED_DICT 构造点校验(缺声明字段/未知键/字段值结构错配)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.fixedDictConstructDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/fixedDictConstructCheck.ts(发布 src/activate/diagnostics.ts)'
  },
  {
    id: 'KBE-PY-022', code: 'kbengine.scalarAssign',
    title: 'def 属性标量赋值校验(结构错配/整数值越引擎标量范围)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.scalarAssignDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/scalarAssignCheck.ts(发布 src/activate/diagnostics.ts)'
  },
  {
    id: 'KBE-PY-023', code: 'kbengine.fixedDictReturnSchema',
    title: 'getDictFromObj 输出对 FIXED_DICT schema 校验(缺键/多键/字段值结构;引擎对缺键错型静默写默认值)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.fixedDictConstructDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/getDictFromObjReturnCheck.ts(发布 src/activate/diagnostics.ts,KSEM-SER-03)'
  },
  {
    id: 'KBE-PY-024', code: 'kbengine.fixedDictInputKeySchema',
    title: 'createObjFromDict 入参字典键读取对 FIXED_DICT schema 校验(未声明键运行时 KeyError/.get 静默返默认)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.fixedDictConstructDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/createObjFromDictInput.ts(发布 src/activate/diagnostics.ts,KSEM-SER-04)'
  },
  {
    id: 'KBE-PY-025', code: 'kbengine.fixedDictOutputMemberSchema',
    title: 'getDictFromObj obj 入参成员读取对 createObjFromDict 推导结构校验(缺成员序列化时引擎记脚本错误并整体按默认值序列化;自定义转换不凭函数名推定)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.fixedDictConstructDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/convertedObjMembers.ts(发布 src/activate/diagnostics.ts,KSEM-SER-05)'
  },
  {
    id: 'KBE-PY-026', code: 'kbengine.fixedDictRoundTripSchema',
    title: '转换往返字段对应对拍:getDictFromObj 产出键集与 createObjFromDict 读取键集差集(单向缺失=往返丢字段/恒默认值;值往返与语义等价不静态断言,归运行时样本)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.fixedDictConstructDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/roundTripFields.ts(发布 src/activate/diagnostics.ts,KSEM-SER-06)'
  },
  {
    id: 'KBE-PY-027', code: 'kbengine.isSameTypeBinding',
    title: 'isSameType 契约边界:签名对引擎单位置实参绑定静态裁定(不符恒 TypeError)+ 返回值兼容性证明状态(恒 True 免检/非 True 常量恒被无视/动态返回=待运行验证)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.fixedDictConstructDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/isSameTypeContract.ts(发布 src/activate/diagnostics.ts,KSEM-SER-07)'
  },
  {
    id: 'KBE-PY-028', code: 'kbengine.spaceDataProtectedKey',
    title: 'spaceData 保护键写入诊断(_mapping 写/删必抛 AssertionError,get 豁免)',
    severity: 'Error', roles: 'cell',
    toggles: ['kbengine.spaceDataProtectedKeyDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/spaceDataProtectedKeyCheck.ts'
  },
  {
    id: 'KBE-PY-029', code: 'kbengine.entityScriptBaseClass',
    title: '实体脚本基类面(类名一致性 + 基类合法性,引擎双硬闸;只报可证形态)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.entityScriptBaseClassDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/entityScriptBaseClassDiagnostics.ts'
  },
  {
    id: 'KBE-PY-030', code: 'kbengine.proxySessionSemantics',
    title: 'Proxy 会话语义两分歧臂(onLogOnAttempt 返回 WAIT_FOR_DESTROY 同拒绝;giveClientTo(self) 前置必败;只报可证形态)',
    severity: 'Warning', roles: 'base',
    toggles: ['kbengine.proxySessionSemanticsDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/proxySessionSemanticsDiagnostics.ts'
  },
  {
    id: 'KBE-PY-031', code: 'kbengine.entityReferenceCache',
    title: '缓存实体引用（实体销毁后引用滞留，C++ 内存不释放；存 entity.id 用时查）',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.entityReferenceCacheDiagnostics'], trigger: '实时(open/edit)',
    quickFix: '改存 entity.id', status: 'implemented',
    source: 'src/backend/entityReferenceTracking.ts（发布 src/entityReferenceWiring.ts 独立集合）'
  },
  // -- The KB-001 behavior-knowledge pipeline (C-23, data source = src/knowledge/trapsKnowledge.ts)
  {
    id: 'KBE-PY-015', code: 'kbengine.fixedDictNestedMutation',
    title: 'FIXED_DICT 属性子键赋值不触发属性同步事件',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.fixedDictMutationDiagnostics'], trigger: '实时(open/edit)',
    quickFix: '整体重赋习语', status: 'implemented',
    source: 'src/backend/fixedDictMutationDiagnostics.ts(发布 src/trapDiagnosticsWiring.ts)'
  },
  {
    id: 'KBE-PY-016', code: 'kbengine.destroyedEntityReference',
    title: 'self 存入模块级容器(销毁后引用滞留/garbages 泄漏)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.destroyedEntityReferenceDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/destroyedEntityCaptureDiagnostics.ts(发布 src/trapDiagnosticsWiring.ts)'
  },
  {
    id: 'KBE-PY-017', code: 'kbengine.timerCleanupOnDestroy',
    title: 'onDestroy 内 delTimer 冗余(destroy 已 cancelAll)',
    severity: 'Information', roles: 'base/cell/client',
    toggles: ['kbengine.timerCleanupDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/timerCleanupDiagnostics.ts(发布 src/trapDiagnosticsWiring.ts)'
  },
  // -- Pending (pending) ----------------------------------------------------------------------------
  {
    id: 'KBE-PY-009b', code: 'kbengine.rpcArgType',
    title: 'RPC 参数序列化类型与 .def 不一致(字面量实参对账,client/base/cell 分面)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.rpcArgTypeDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/rpcArgTypeCompat.ts(类型族锚=datatype addToStream:整数族静默打 0 datatype.h:875-898,FLOAT/STRING 族 return 不写流 datatype.cpp:540-549/1050-1062)'
  },
  {
    id: 'KBE-PY-032', code: 'kbengine.rpcReturnValue',
    title: 'RPC 方法带返回值(引擎单向丢弃)——返回实体更严重(内存泄漏)',
    severity: 'Warning', roles: 'base/cell/client',
    toggles: ['kbengine.rpcReturnValueDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/rpcReturnValueDiagnostics.ts(引擎锚=onRemoteMethodCall 丢弃调用结果:baseapp/entity.cpp:990/997、cellapp/entity.cpp:1034/1041、client_lib/entity.cpp:233/240;实体返回臂 Error)'
  },
  {
    id: 'KBE-PY-032b', code: 'kbengine.rpcReturnValue',
    title: 'RPC 方法返回实体(返回值被丢弃=实体永不销毁,C++ 内存泄漏)',
    severity: 'Error', roles: 'base/cell/client',
    toggles: ['kbengine.rpcReturnValueDiagnostics'], trigger: '实时(open/edit)',
    quickFix: false, status: 'implemented',
    source: 'src/backend/rpcReturnValueDiagnostics.ts(可证实体面:createEntity*/entities 查询/实体链;存 entity.id 用 KBEngine.entities.get(id) 查询)'
  }
];

/**
 * The enabled rules: implemented AND (no independent toggle or any toggle on). The toggle state is
 * injected by the caller (reading vscode config or a test double); implemented rules without toggles
 * are always enabled (def on-demand analysis is command-triggered and does not follow toggles).
 */
export function getEnabledLintRules(
  isToggleEnabled: (toggle: string) => boolean
): readonly LintRuleDescriptor[] {
  return LINT_RULES.filter(
    rule =>
      rule.status === 'implemented'
      && (rule.toggles.length === 0 || rule.toggles.some(isToggleEnabled))
  );
}

/**
 * The rule report text (shared by the output channel/tests): lists every rule grouped by status with
 * code/severity/roles/toggles/triggers/fixes/source, marking the enabled state. The enabled set matches
 * Problems (the consistency tests verify every code is in a real src module and every toggle in package.json).
 */
export function renderLintRulesReport(
  isToggleEnabled: (toggle: string) => boolean
): string {
  const lines: string[] = ['Kode 诊断规则能力清单(IDE-LINT-011)', '='.repeat(48), ''];
  const statusLabel: Record<LintRuleStatus, string> = {
    implemented: '已实现',
    'hint-only': '仅提示',
    pending: '待实现'
  };
  for (const status of ['implemented', 'hint-only', 'pending'] as const) {
    const group = LINT_RULES.filter(rule => rule.status === status);
    lines.push(`■ ${statusLabel[status]}(${group.length})`);
    for (const rule of group) {
      const enabled =
        rule.status === 'implemented'
        && (rule.toggles.length === 0 || rule.toggles.some(isToggleEnabled));
      const code = rule.code ?? '(—)';
      const sev = rule.severity ?? '—';
      const qf = rule.quickFix === false ? '无' : typeof rule.quickFix === 'string' ? rule.quickFix : '有';
      const mark = rule.status === 'implemented' ? (enabled ? '●启用' : '○停用') : '';
      lines.push(
        `  ${mark} ${rule.id.padEnd(14)} ${code.padEnd(30)} ${sev.padEnd(11)} ${rule.roles.padEnd(16)} `
        + `开关:${rule.toggles.length === 0 ? '无' : rule.toggles.join('/')} | 触发:${rule.trigger} | 修复:${qf} | ${rule.source}`
      );
    }
    lines.push('');
  }
  lines.push('已实现:真实诊断(Problems 可见) | 仅提示:hover/inlay/补全元数据 | 待实现:未交付');
  return lines.join('\n');
}
