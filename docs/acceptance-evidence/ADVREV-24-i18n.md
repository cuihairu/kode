# ADVREV-24 存量中文注释清零验收证据(I18N-DRAIN 批机制)

- 日期:2026-12-05(Windows 本机,worktree 于 origin/main 52446f7d 上施工,零冲突)
- 范围:ADVREV-24 行登记的三个文件全量中文注释清零
  - `src/languageProviders/navigation.ts`(gate 计数 157 行)
  - `crates/kode-mcp/src/protocol_frame.rs`(51 行)
  - `src/activate/diagnostics.ts`(256 行)
  - 合计 468 span(逐行 `i18n_batch.py plan` 口径,行内 `//` 与块注释 `/** */` `/* */` `///` `//!` 逐 span 转写)
- 载体:`git diff` 逐文件 1:1(navigation 157/157、diagnostics 267/267、protocol_frame 58/58)——零行位移;prune-baseline 删三条目 3 行
- 工具:`scripts/ci/i18n_batch.py`(plan → 逐 span 英文转写 translations.txt → apply 逐 span 回写,同形注释约束)

## 门与验证(全部实跑)

| 验证 | 命令 | 结果 |
| --- | --- | --- |
| CJK 清零 | `i18n_batch.py status` | `0 CJK comment occurrence(s) left in 3 batch file(s)` |
| comment-only 证明 | `verify_comment_only.py` | `verify: OK — 3 changed source file(s), code+strings identical`(代码+字符串逐字节未动) |
| 计数门 ratchet | `check_no_cjk_comments.py --ratchet scripts/ci/cjk_comment_baseline.txt` | `i18n gate: OK (count-level ratchet, 1343 file(s) tracked)`(基线 1346→1343,prune-baseline 删三清零条目) |
| 类型 | `pnpm exec tsc --noEmit -p .` | exit 0 |
| Lint | `pnpm exec eslint src/languageProviders/navigation.ts src/activate/diagnostics.ts` | exit 0 |
| Rust | `cargo check` -p kode-mcp(protocol_frame.rs) | exit 0 |
| 定向测试 | vitest 七套件:perfCallChainDoc(4/4)+ configDataScanSource/defMethodLut/hotReloadProviderSchedulingIsolation/kodeDefinitionServing/kodeDiagnosticLayeringParity/providerServingE2E/userTypeContractRustParity | 1 红=hotReloadProviderSchedulingIsolation(预存 win32 面,见下);余全绿/skip |
| perf 锚 | `git diff --numstat` 1:1 + tests/perfCallChainDoc.test.ts ANCHORS 全绿 | 锚点行内容零位移(docs/perf/2026-baseline.md 出处面不受影响) |

## 如实注记(非本批引入)

- `tests/hotReloadProviderSchedulingIsolation.test.ts`(HR-EXT-008 调度隔离)在本机 Windows 腿 **stash 对照复现**:origin/main 干净树同样红(收到 `backend\hotReloadPluginApi.ts` 等反斜杠路径形态,win32 路径分隔与断言期望的面差)——与批 3 记录的 kodeDefRenameParity 同类「已知非归责 win32 腿」;CI(ubuntu)不受影响。
- 全量 vitest 未在本会话整轮跑(批口径允许以定向面 + 类型/lint 门替代时按需);`kodeDefRenameParity` 仍为已知非归责卡死(I18N-DRAIN-002 批 4 行注记)。

## 收尾

- ADVREV-24 行勾除(hash + 本证据);I18N-DRAIN-002 批 4 行附注「三文件已随 ADVREV-24 先行清空,本条余下按原口径另起批」。
