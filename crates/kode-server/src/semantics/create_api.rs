//! Create API contract table (KSEM-CREATE-01).
//!
//! The KBEngine entity creation API family is implemented one by one in the engine source; signatures/return values/failure surfaces/
//! callback shapes **differ per API** -- this module registers verified contracts into a lookup table so consumers
//! (completion/jump/inference/validation) fetch contracts by API name instead of guessing commonality from one family's experience:
//!
//! - **The synchronous surface** has only two: KBEngine (baseapp module) `createEntity` and
//!   KBEngine (cellapp module) `createEntity` -- directly returns a local entity object;
//!   all the rest return None asynchronously, results via callback;
//! - **Callback shapes split in three**: anywhere/remotely family single arg (local app = entity object, cross-
//!   app = BASE EntityCall handle); FromDBID family three args (entity ref|None, dbid,
//!   wasActive) ("OKi"); createCellEntity family has no callback arg, success surfaces via **onGetCell**
//!   no-arg script callback;
//! - **callable gate splits in two**: for non-DBID family anywhere/remotely, a non-callable
//!   callback is **silently ignored and set to NULL**; the FromDBID family instead raises **AssertionError** --
//!   the two paths differ; do not apply the shared intuition of "wrong callback always errors" or "always silent";
//! - **Direct-connection gate**: the EntityCall arg of remotely/remotelyFromDBID must be
//!   ENTITYCALL_TYPE_BASE direct; the arg of createCellEntity must be
//!   ENTITYCALL_TYPE_CELL direct, wrong type raises TypeError;
//! - **FromDBID failure notification is not closed**: regular failure callback gets None; the anywhere path
//!   id allocation failure callback gets False (single bool arg); the instantiation failure path **does not notify the script**.
//!
//! Each contract carries its engine source (file:line); all verified line by line against ../kbengine.

use std::collections::HashMap;

/// API mount surface.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ApiSide {
    /// `KBEngine` module, baseapp process.
    KBEngineBaseapp,
    /// `Base` entity method, baseapp process.
    Base,
    /// `KBEngine` module, cellapp process.
    KBEngineCellapp,
}

/// Creation family kind (aligned with todo acceptance "local/remote/Anywhere/FromDBID").
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CreateKind {
    /// Local synchronous creation.
    Local,
    /// Remote creation (specified target baseapp).
    Remote,
    /// Create on any baseapp (load-balanced via baseappmgr).
    Anywhere,
    /// Create restored from DBID.
    FromDbid,
    /// Create on any baseapp restored from DBID.
    AnywhereFromDbid,
    /// Remote creation restored from DBID.
    RemotelyFromDbid,
    /// Create a cell entity for this Base in an existing space.
    CellEntity,
    /// Create a cell entity for this Base in a new space.
    CellEntityInNewSpace,
}

/// Synchronous return value shape.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SyncReturn {
    /// Directly returns a local entity object (only the two synchronous APIs).
    EntityDirect,
    /// Asynchronous, returns None, result via callback/onGetCell.
    NoneAsync,
}

/// Callback shape.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallbackShape {
    /// No callback arg (result does not surface via callback).
    None,
    /// Single arg: local app creation = entity object; cross app = BASE EntityCall handle
    /// (baseapp.cpp:2798-2859, two branches).
    OneArgEntityOrMailbox,
    /// Three args (entity ref|None, dbid, wasActive:int) -- "OKi"
    /// (baseapp.cpp:1375-1379/:1787-1793)。
    ThreeArgRefDbidWasActive,
    /// No callback arg; success surfaces from Base's `onGetCell()` no-arg callback
    /// (baseapp/entity.cpp:1032)。
    OnGetCellNoArgs,
}

/// Handling when the callback arg is not callable.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallableGate {
    /// Silently ignored and set to NULL (baseapp.cpp:1020-1022/:1061-1063).
    SilentIgnore,
    /// Rejected with AssertionError (baseapp.cpp:1197-1204 etc., DBID family).
    AssertionError,
}

/// A single creation API contract.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CreateApiContract {
    /// Script-visible API name.
    pub name: &'static str,
    pub side: ApiSide,
    pub kind: CreateKind,
    /// Synchronous return shape.
    pub sync_return: SyncReturn,
    pub callback: CallbackShape,
    pub callable_gate: CallableGate,
    /// Structural preconditions and failure surface (direct-connection gate/existence/idempotency guard/special failure notification shape),
    /// each with engine line numbers; consumers own their wording.
    pub guards: &'static [&'static str],
    /// Engine source (file:line range).
    pub source: &'static str,
}

/// Contract table (registration order; verified line by line against ../kbengine 2026-11-13).
pub fn contracts() -> &'static [CreateApiContract] {
    &[
        // ---- KBEngine module - baseapp process ----
        CreateApiContract {
            name: "createEntity",
            side: ApiSide::KBEngineBaseapp,
            kind: CreateKind::Local,
            sync_return: SyncReturn::EntityDirect,
            callback: CallbackShape::None,
            callable_gate: CallableGate::SilentIgnore, // no callback arg, gate is meaningless, unified placeholder
            guards: &[
                "(entityType, params=None) 两参形态;params 可为 None",
                "实参解析失败 → AssertionError「args error」(baseapp.cpp:971-977)",
                "entityType 未校验注册(与本族其它 API 不同,本 app 本地建,查不到走建失败路径)",
            ],
            source: "baseapp.cpp:959-984",
        },
        CreateApiContract {
            name: "createEntityAnywhere",
            side: ApiSide::KBEngineBaseapp,
            kind: CreateKind::Anywhere,
            sync_return: SyncReturn::NoneAsync,
            callback: CallbackShape::OneArgEntityOrMailbox,
            callable_gate: CallableGate::SilentIgnore,
            guards: &[
                "(entityType, params=None, callback=None) 三参形态",
                "entityType 必须已注册 script module → AssertionError「entityType error」(baseapp.cpp:1009-1017)",
                "回调单参:建在本 app=实体对象;建在别的 baseapp=BASE EntityCall 句柄(baseapp.cpp:2830-2859)",
            ],
            source: "baseapp.cpp:986-1026, 2704-2882",
        },
        CreateApiContract {
            name: "createEntityRemotely",
            side: ApiSide::KBEngineBaseapp,
            kind: CreateKind::Remote,
            sync_return: SyncReturn::NoneAsync,
            callback: CallbackShape::OneArgEntityOrMailbox,
            callable_gate: CallableGate::SilentIgnore,
            guards: &[
                "(entityType, baseEntityCall, params=None, callback=None) 四参形态",
                "arg2 必须 EntityCall 类型 → TypeError「arg2 is not baseEntityCall」(baseapp.cpp:1066-1072)",
                "arg2 必须 ENTITYCALL_TYPE_BASE 直连 → TypeError「not is a direct baseEntityCall」(baseapp.cpp:1073-1080)",
                "entityType 必须已注册 → AssertionError(baseapp.cpp:1051-1057)",
            ],
            source: "baseapp.cpp:1028-1086, 2885-3007",
        },
        CreateApiContract {
            name: "createEntityFromDBID",
            side: ApiSide::KBEngineBaseapp,
            kind: CreateKind::FromDbid,
            sync_return: SyncReturn::NoneAsync,
            callback: CallbackShape::ThreeArgRefDbidWasActive,
            callable_gate: CallableGate::AssertionError,
            guards: &[
                "(entityType, dbid, callback=None, dbInterfaceName=\"default\") 2~4 参,其它位数 AssertionError「args require 2 or 3 args」(baseapp.cpp:1117-1122)",
                "dbid <= 0 → AssertionError「dbid error」(baseapp.cpp:1192-1198)",
                "callback 不可调用 → AssertionError「callback error」(**非静默**,baseapp.cpp:1199-1206)",
                "dbInterface 必须存在且非 pure → TypeError/ERROR(baseapp.cpp:1133-1160)",
                "dbmgr 不可达 → AssertionError「not found dbmgr」(baseapp.cpp:1214-1219)",
                "回调三参(实体|None, dbid, wasActive):查库失败 baseEntityRef=None(baseapp.cpp:1366-1371);实体化失败 e==NULL **不通知脚本**(baseapp.cpp:1428-1436);wasActive=已活跃实体直接回引用",
            ],
            source: "baseapp.cpp:1088-1450",
        },
        CreateApiContract {
            name: "createEntityAnywhereFromDBID",
            side: ApiSide::KBEngineBaseapp,
            kind: CreateKind::AnywhereFromDbid,
            sync_return: SyncReturn::NoneAsync,
            callback: CallbackShape::ThreeArgRefDbidWasActive,
            callable_gate: CallableGate::AssertionError,
            guards: &[
                "(entityType, dbid, callback=None, dbInterfaceName=\"default\") 2~4 参",
                "dbid <= 0 → AssertionError;callback 不可调用 → AssertionError(baseapp.cpp:1560-1570)",
                "**id 分配失败路径回调单参 False**(Py_False,非 None/非三参,baseapp.cpp:1678-1690)——失败通知形态不闭合",
                "dbmgr 不可达路径回调**静默丢弃**(take 后空分支,baseapp.cpp:1660-1666)",
                "常规结果三参 \"OKi\":实体|None, dbid, wasActive(baseapp.cpp:1783-1793)",
            ],
            source: "baseapp.cpp:1460-1800",
        },
        CreateApiContract {
            name: "createEntityRemotelyFromDBID",
            side: ApiSide::KBEngineBaseapp,
            kind: CreateKind::RemotelyFromDbid,
            sync_return: SyncReturn::NoneAsync,
            callback: CallbackShape::ThreeArgRefDbidWasActive,
            callable_gate: CallableGate::AssertionError,
            guards: &[
                "(entityType, dbid, baseEntityCall, callback=None, dbInterfaceName=\"default\") 3~5 参,其它位数 AssertionError「args require 3 ~ 5 args」(baseapp.cpp:2035-2040)",
                "arg3 必须 EntityCall 且 ENTITYCALL_TYPE_BASE 直连 → TypeError(baseapp.cpp:2121-2138)",
                "dbid <= 0 → AssertionError;callback 不可调用 → AssertionError(baseapp.cpp:2123-2141)",
                "常规结果三参 \"OKi\":实体|None, dbid, wasActive(失败 baseEntityRef=Py_None,baseapp.cpp:2290-2330)",
                "部分失败路径回调静默丢弃(take 后空分支,baseapp.cpp:2330-2336)",
            ],
            source: "baseapp.cpp:2006-2456",
        },
        // ---- Base entity - baseapp process ----
        CreateApiContract {
            name: "createCellEntity",
            side: ApiSide::Base,
            kind: CreateKind::CellEntity,
            sync_return: SyncReturn::NoneAsync,
            callback: CallbackShape::OnGetCellNoArgs,
            callable_gate: CallableGate::SilentIgnore, // no callback arg, placeholder
            guards: &[
                "(cellEntityCall) 单参:目标 cellapp 上已有 Base 实体的 CELL EntityCall",
                "本实体已销毁/未找到/已有 cell(creatingCell_ || cellEntityCall())→ AssertionError「has a cell」(baseapp/entity.cpp:1420-1443)",
                "arg1 必须 EntityCall 类型 → TypeError「arg1 is not cellEntityCall」(baseapp/entity.cpp:1444-1451)",
                "arg1 必须 ENTITYCALL_TYPE_CELL 直连 → TypeError「not is a direct cellEntityCall」(baseapp/entity.cpp:1452-1461)",
                "无回调参;成功经 onGetCell() 无参回调浮出(baseapp/entity.cpp:1032);cell 建立异常引擎自动 destroy(WARNING,baseapp/entity.cpp:1037)",
            ],
            source: "baseapp/entity.cpp:1416-1473, baseapp.cpp:3119-3228",
        },
        CreateApiContract {
            name: "createCellEntityInNewSpace",
            side: ApiSide::Base,
            kind: CreateKind::CellEntityInNewSpace,
            sync_return: SyncReturn::NoneAsync,
            callback: CallbackShape::OnGetCellNoArgs,
            callable_gate: CallableGate::SilentIgnore, // no callback arg, placeholder
            guards: &[
                "(cellappIndex=0):0=不强制指定 cellapp;1..N=选第 N 个 cellapp,不够 N 则取模回绕(baseapp.cpp:2531-2538 注释)",
                "本实体已销毁 → AssertionError;createdSpace_ 或已有 cell → AssertionError「in space」(幂等,baseapp/entity.cpp:1490-1506)",
                "**def 必须 hasCell**:无 cell 段 → ERROR 日志 + 静默返回 None(baseapp.cpp:2523-2529)",
                "成功经 onGetCell() 无参回调浮出",
            ],
            source: "baseapp/entity.cpp:1487-1508, baseapp.cpp:2522-2600",
        },
        // ---- KBEngine module - cellapp process ----
        CreateApiContract {
            name: "createEntity",
            side: ApiSide::KBEngineCellapp,
            kind: CreateKind::Local,
            sync_return: SyncReturn::EntityDirect,
            callback: CallbackShape::None,
            callable_gate: CallableGate::SilentIgnore, // no callback arg, placeholder
            guards: &[
                "(entityType, spaceID, position, direction, params=None) 五参形态",
                "spaceID 不存在/不健康 → TypeError「spaceID %ld not found」(cellapp.cpp:488-493)",
                "关机中 → TypeError(cellapp.cpp:494-499)",
                "entityType 空串 → TypeError(cellapp.cpp:480-485)",
                "同步返回本地 Cell 实体;可能返回 isDestroyed=true 状态实体(进世界时被销毁,cellapp.cpp:521-529 注释)",
            ],
            source: "cellapp.cpp:174, 472-530",
        },
    ]
}

/// Look up a contract by mount surface + API name.
pub fn lookup(side: ApiSide, name: &str) -> Option<&'static CreateApiContract> {
    contracts()
        .iter()
        .find(|c| c.side == side && c.name == name)
}

/// List contracts by mount surface (registration order).
pub fn apis_for(side: ApiSide) -> Vec<&'static CreateApiContract> {
    contracts().iter().filter(|c| c.side == side).collect()
}

/// Full-table index (side+name -> contract).
pub fn index() -> HashMap<(ApiSide, &'static str), &'static CreateApiContract> {
    contracts().iter().map(|c| ((c.side, c.name), c)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_covers_all_three_sides_and_names_unique() {
        let all = contracts();
        assert!(all.len() >= 9);
        for side in [
            ApiSide::KBEngineBaseapp,
            ApiSide::Base,
            ApiSide::KBEngineCellapp,
        ] {
            assert!(!apis_for(side).is_empty(), "{side:?} 无登记");
        }
        let mut names: Vec<_> = all.iter().map(|c| (c.side, c.name)).collect();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), all.len(), "side+name 有重复");
    }

    #[test]
    fn local_creations_are_synchronous_entity_returns() {
        // The two "local" APIs are the only synchronous-returns-entity shape in the whole table.
        let base_local = lookup(ApiSide::KBEngineBaseapp, "createEntity").unwrap();
        let cell_local = lookup(ApiSide::KBEngineCellapp, "createEntity").unwrap();
        assert_eq!(base_local.sync_return, SyncReturn::EntityDirect);
        assert_eq!(cell_local.sync_return, SyncReturn::EntityDirect);
        assert_eq!(base_local.callback, CallbackShape::None);
        for c in contracts() {
            if c.sync_return == SyncReturn::EntityDirect {
                let name = c.name;
                assert_eq!(c.kind, CreateKind::Local, "{name} 同步返实体但非本地创建");
            }
        }
    }

    #[test]
    fn anywhere_and_remotely_are_single_arg_async() {
        for name in ["createEntityAnywhere", "createEntityRemotely"] {
            let c = lookup(ApiSide::KBEngineBaseapp, name).unwrap();
            assert_eq!(c.sync_return, SyncReturn::NoneAsync, "{name}");
            assert_eq!(c.callback, CallbackShape::OneArgEntityOrMailbox, "{name}");
            assert_eq!(c.callable_gate, CallableGate::SilentIgnore, "{name}");
        }
    }

    #[test]
    fn from_dbid_family_is_three_arg_with_strict_callable_gate() {
        // DBID family: three args "OKi"; a wrong callback **always errors** -- split from the non-DBID family's silent ignore.
        for name in [
            "createEntityFromDBID",
            "createEntityAnywhereFromDBID",
            "createEntityRemotelyFromDBID",
        ] {
            let c = lookup(ApiSide::KBEngineBaseapp, name).unwrap();
            assert_eq!(
                c.callback,
                CallbackShape::ThreeArgRefDbidWasActive,
                "{name}"
            );
            assert_eq!(c.callable_gate, CallableGate::AssertionError, "{name}");
            assert!(c.kind != CreateKind::Local);
        }
    }

    #[test]
    fn anywhere_from_dbid_records_false_failure_shape() {
        // failure notification not closed: id allocation failure callback gets single-arg False, must be registered explicitly.
        let c = lookup(ApiSide::KBEngineBaseapp, "createEntityAnywhereFromDBID").unwrap();
        let joined = c.guards.join(";");
        assert!(joined.contains("False"), "缺 id 分配失败 False 形态");
        assert!(joined.contains("静默丢弃"), "缺 dbmgr 不可达静默丢弃形态");
    }

    #[test]
    fn remote_gates_require_direct_entity_call_type() {
        // the remote family's direct-connection gate is recorded item by item, noting TypeError.
        let remotely = lookup(ApiSide::KBEngineBaseapp, "createEntityRemotely").unwrap();
        let joined = remotely.guards.join(";");
        assert!(joined.contains("ENTITYCALL_TYPE_BASE") && joined.contains("TypeError"));

        let cell = lookup(ApiSide::Base, "createCellEntity").unwrap();
        let joined = cell.guards.join(";");
        assert!(joined.contains("ENTITYCALL_TYPE_CELL") && joined.contains("TypeError"));
    }

    #[test]
    fn cell_entity_apis_surface_via_on_get_cell() {
        // the createCellEntity family has no callback arg; success surfaces via onGetCell.
        for name in ["createCellEntity", "createCellEntityInNewSpace"] {
            let c = lookup(ApiSide::Base, name).unwrap();
            assert_eq!(c.side, ApiSide::Base);
            assert_eq!(c.callback, CallbackShape::OnGetCellNoArgs, "{name}");
            assert_eq!(c.sync_return, SyncReturn::NoneAsync, "{name}");
        }
        let new_space = lookup(ApiSide::Base, "createCellEntityInNewSpace").unwrap();
        let joined = new_space.guards.join(";");
        assert!(joined.contains("hasCell"), "缺 hasCell 前置");
        assert!(joined.contains("取模回绕"), "缺 cellappIndex 回绕语义");
    }

    #[test]
    fn cellapp_local_records_space_guard_and_destroyed_note() {
        let c = lookup(ApiSide::KBEngineCellapp, "createEntity").unwrap();
        let joined = c.guards.join(";");
        assert!(joined.contains("spaceID"), "缺空间存在性前置");
        assert!(joined.contains("isDestroyed"), "缺返回销毁态实体注记");
    }

    #[test]
    fn every_contract_records_engine_source_with_lines() {
        // acceptance "record engine source": the source must include file name and line number.
        for c in contracts() {
            assert!(
                c.source.contains(".cpp:"),
                "{} 出处缺行号: {}",
                c.name,
                c.source
            );
            assert!(!c.guards.is_empty(), "{} 缺失败/前置面", c.name);
            let joined = c.guards.join(";");
            assert!(
                joined.contains("AssertionError")
                    || joined.contains("TypeError")
                    || joined.contains("ERROR"),
                "{} 缺失败面登记",
                c.name
            );
        }
    }

    #[test]
    fn lookup_unknown_name_is_none() {
        assert!(lookup(ApiSide::KBEngineBaseapp, "createEntityMagically").is_none());
        assert!(lookup(ApiSide::Base, "createEntity").is_none()); // no such name on the Base side
        assert!(lookup(ApiSide::KBEngineCellapp, "createEntityAnywhere").is_none());
    }

    #[test]
    fn index_roundtrip() {
        let idx = index();
        assert_eq!(idx.len(), contracts().len());
        let c = idx
            .get(&(ApiSide::KBEngineBaseapp, "createEntityFromDBID"))
            .unwrap();
        assert_eq!(c.kind, CreateKind::FromDbid);
    }
}
