# kode-mcp

MCP server exposing kode's KBEngine `.def` knowledge base to AI agents
(MCP-001). Rust `rmcp` 3.7 + stdio, direct calls into the existing crates —
no Node dependency.

## Tools

| Tool | Input | Source |
|---|---|---|
| `search_entities` | `query` (substring, case-insensitive), optional `limit` | kode-parser parse + tag scan (properties/methods) |
| `get_entity_model` | `entity` | kode-parser `DefFile` full model: properties (type/flags/domains/persistent), methods per section, components, process ownership |
| `get_type_graph` | — | types.xml + alias.xml: alias chains, ARRAY `<of>`, FIXED_DICT fields, `implementedBy`, reference edges |
| `validate_defs` | optional `manifestPath` | parse diagnostics (file+line) across all defs/types.xml; with a process-topology manifest, adds C-17 mismatch findings |
| `get_message_entry` | `entity`, optional `method` filter | kode-server `message_table` (C-15) via `RpcRegistry` — same-source dispatch |
| `encode_decode_sample` | `typeName`, `value` (plain JSON or tagged) | kode-server `wire_codec` (C-15): hex byte sample + roundtrip decode |
| `db_schema_preview` | optional `entity` | kode-server `database_schema` (C-16) via `RpcRegistry` — MySQL DDL preview |
| `explain` | `topic`, optional `domain`, `locale` | kode-server `api_docs_lookup` (C-21) + embedded docs/knowledge mechanism articles (KB-001) |
| `get_final_config` | — | kode-parser `resolve_config` over `{root}/res/server/kbengine.xml` (+ vendored defaults): merged tree with source comments, telnet summary, built-in engine default ports, dbmgr interface (passwords never returned) |
| `get_entry_scripts` | — | per-component entry module (config `entryScriptFile` override or engine default `kbemain`), `scripts/<role>/<module>.py` existence, shared `scripts/kbengine.py` wrapper (CFG-006 same convention) |
| `get_database_schema` | optional `entity` | kode-server `databaseSchema/build` (C-16 same source): tables/columns with type labels + def source refs + table index |
| `query_type` | exact `symbol` (`Entity.property`, `Entity.CellMethods.method`, or `type:Name`) | Read-only `TypeFact` from the loaded DEF/types.xml/alias.xml snapshot; returns the qualified symbol, recursive type, source evidence and content version without scanning Python or the workspace |

Tool-level failures (unknown entity/type) come back as `is_error: true`
results with the reason — never a fake success.

## Usage

```sh
kode-mcp <assets-root>        # e.g. ~/kbengine-demo-assets
```

MCP client config (stdio):

```json
{
  "mcpServers": {
    "kode": {
      "command": "/path/to/kode-mcp",
      "args": ["/path/to/kbengine/assets"]
    }
  }
}
```

### HTTP transport (MCP-HTTP-002)

The same tool face as stdio is also served over Streamable HTTP —
loopback binding plus a mandatory bearer token:

```sh
kode-mcp <assets-root> --http 127.0.0.1:9361 --token <hex-token>
```

- `--http 127.0.0.1:<port>` — serves the MCP endpoint at
  `http://127.0.0.1:<port>/mcp`. Non-loopback bind addresses are refused;
  an occupied port exits non-zero (no silent drift to another port).
- `--token <hex>` — required (the server refuses to start without one);
  send it as `Authorization: Bearer <token>` on every request. Generate one
  with e.g. `openssl rand -hex 32`.
- Readiness: once the listener is up the process prints
  `KODE_MCP_HTTP_READY addr=127.0.0.1:<port>` on stderr — wait for that line
  before connecting. `--probe` and `--http` are mutually exclusive.
- Port semantics: the VS Code extension can use port `0` (random; it reads
  the actual port back from the READY line and registers the endpoint
  itself, `kbengine.mcp.transport: "http"`). External agents (Claude Code,
  generic `.mcp.json`) must pin a fixed port — a random port changes the URL
  on every restart and invalidates their config.

Claude Code:

```sh
claude mcp add --transport http kode-mcp http://127.0.0.1:9361/mcp \
  -H "Authorization: Bearer <token>"
```

Generic `.mcp.json`:

```json
{
  "mcpServers": {
    "kode": {
      "type": "http",
      "url": "http://127.0.0.1:9361/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

## Tests

- `tests/units.rs` — same-source logic tests against the
  `tests/fixtures/kbengine-demo-assets` fixture.
- `tests/e2e.rs` — real `rmcp` client over stdio spawning the binary:
  `list_tools` (all 11) → `call_tool` each tool with real data (3 cases).
- `tests/http_mode.rs` — HTTP transport over a real listener: bearer
  handshake 200, missing/wrong token 401, no-token startup refused,
  fixed-port conflict exits non-zero, non-loopback bind refused.
  Gate: `cargo test -p kode-mcp`.

# kode-mcp（中文）

把 kode 的 KBEngine `.def` 知识库暴露给 AI agent 的 MCP server(MCP-001)。
Rust `rmcp` 3.7 + stdio,直调既有 crate,零 Node 依赖。

- 十一个工具:`search_entities`(按名/标签查实体)/`get_entity_model`(实体全
  模型:属性/方法/Flags 三域/进程归属)/`get_type_graph`(别名/数组/
  FIXED_DICT 类型图+引用边)/`validate_defs`(解析诊断,可选进程拓扑错配
  预警 = C-17)/`get_message_entry`(消息号+布局 = C-15 同源)/
  `encode_decode_sample`(线格式字节样本+回解码)/`db_schema_preview`
  (def→DDL 预览 = C-16 同源)/`explain`(API 用法+机制文答 = C-21/KB-001)/
  `get_final_config`(元件配置解析:合成树+源注释、telnet 速览、引擎写死
  端口表、dbmgr 连接要素;密码不回传)/`get_entry_scripts`(各组件入口脚本
  module/path/exists + 共享 kbengine.py 包装)/`get_database_schema`
  (C-16 同源 schema 问答:表/列/类型标签/def 出处/表名索引)。
- 工具级失败(未知实体/类型)以 `is_error: true` 结果如实返回,不假成功。
- 运行:`kode-mcp <assets-root>`(资产根参数);MCP 客户端 stdio 接入见上。

### HTTP 传输(MCP-HTTP-002)

与 stdio 相同的工具面也可经 Streamable HTTP 访问——仅回环绑定 + 强制
bearer token:

```sh
kode-mcp <assets-root> --http 127.0.0.1:9361 --token <hex-token>
```

- `--http 127.0.0.1:<port>`:MCP 端点挂在 `http://127.0.0.1:<port>/mcp`;
  非回环地址拒绑,端口被占则非零退出(不会悄悄换端口)。
- `--token <hex>`:必填(无 token 拒绝启动);每个请求以
  `Authorization: Bearer <token>` 携带,可用 `openssl rand -hex 32` 生成。
- 就绪信号:listener 就绪后进程向 stderr 打一行
  `KODE_MCP_HTTP_READY addr=127.0.0.1:<port>`,连上前先等这行;
  `--probe` 与 `--http` 互斥。
- 端口语义:VS Code 扩展可用端口 `0`(随机;扩展从 READY 行读回实际
  端口自行注册,`kbengine.mcp.transport: "http"`)。外部 agent
  (Claude Code、通用 `.mcp.json`)必须写死固定端口——随机端口每次
  重启 URL 都变,外部配置作废。

Claude Code 接入:

```sh
claude mcp add --transport http kode-mcp http://127.0.0.1:9361/mcp \
  -H "Authorization: Bearer <token>"
```

通用 `.mcp.json`:

```json
{
  "mcpServers": {
    "kode": {
      "type": "http",
      "url": "http://127.0.0.1:9361/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

- 测试:同源单测(demo-assets 夹具)+ rmcp 客户端 stdio 端到端
  (list_tools→call_tool 全工具真数据)+ HTTP 传输真监听六面
  (token 握手 200/缺错 token 401/无 token 拒启/端口占用非零退出/
  非回环拒绑,tests/http_mode.rs)。门:`cargo test -p kode-mcp`。
