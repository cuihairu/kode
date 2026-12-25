# 红线（不可逾越的设计约束）

本页收录 kode 的**红线级**设计约束：违反即回滚，无论收益多大。任何新落盘设计、新依赖、新写盘面，评审时先过本页。

---

## 红线 1：绝不复制用户代码（2026-12-02 裁定，2026-12-25 重申并升级为常设红线）

**用户 Python 源码（以及用户项目内的任何用户 authored 文件）永远不允许被复制、镜像、搬运到任何 kode 托管目录（`.kbengine/` 及其全部子目录）或任何 kode 写入的位置。**

理由：托管目录里的用户代码副本，用户无法区分它与真实上传/外发行为的差别——"是不是在偷偷上传我的代码"。信任一旦损失不可逆。

裁定历史：

- 2026-12-02：`.kbengine/inferred/` 镜像通道（复制用户代码再注解副本）被裁定违规，整链删除，commit `17570cb54`（见 features.md `kbengine.infer.enabled` 条目）。
- 2026-12-25：用户重申"这是一条红线，不许复制用户的代码，不然用户以为在偷偷上传代码"；补齐残余清理（死映射函数、旧注释、残留镜像树的激活期清扫）并将本页设为常设约束。

### 允许落盘的内容（托管目录白名单）

托管目录只允许**工具派生物**：

- 类型签名 stub：pyrefly `stubgen --output-dir` 产物（`.kbengine/stubs/generated/`，只有签名，无函数体）、KBEngine.pyi / kbe_types.pyi / entity_types.pyi 等生成桩；
- 配置 TypedDict 影子桩：**同目录** `<name>.pyi`（与源码同目录的接口替身，不在托管目录）——内容为源码接口变换，落盘位置必须与源码同目录，绝不进托管目录；
- 哈希 / 清单 / 索引 / manifest（构建指纹、版本账、二进制 sha256 等）；
- debug.json 等托管配置。

### 残余防御面

- 激活期清扫：`legacyInferredMirrorPaths`（src/backend/managedDir.ts）+ 激活链清扫（src/activate/generators.ts）——旧版本构建遗留的 `inferred/` 镜像树在激活时删除并记录到 debug.json 输出通道。
- 扫描剥离：`filterManagedDirCopies`（src/backend/pythonScanRules.ts）——托管目录下的任何副本不进扫描结果（防双计 + 防残余复活）。

### 评审检查清单（任何新写盘面）

1. 写入的内容是否包含用户源码原文（哪怕带变换）？→ 检查落点：同目录影子桩允许；托管目录一律拒绝。
2. 写入的内容是否只是派生物（签名、类型、哈希、清单）？→ 允许，但须在文档中注明派生来源。
3. 是否有删除用户文件的面？→ 只允许删 kode 自己签名/生成的产物（如 `retireSignedSibling` 只删带 `kode-config-sha256` 签名的影子桩）。

## 红线 2：Rust 侧不新增依赖 crate

Rust 核心需要的能力优先手写实现（见 def-md5 条目：手写 RFC 1321 MD5 而非引入 md5 crate）。新增依赖必须单独裁定。

## 红线 3：生成桩不进导入解析（T-04 no shadowing）

派生 stub 只供 provider 读面（hover / inlay），永远不进 `python.analysis.extraPaths` 或任何 import 解析路径——防止派生类型遮蔽用户真实接口（plan + static-audit 测试钉住）。
