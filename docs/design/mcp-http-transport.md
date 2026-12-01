# kode-mcp HTTP 传输与固定端口

状态：设计定稿（待实现）
日期：2026-12-01

## 背景与目标

kode-mcp 现在只有 stdio（`run_stdio`，rmcp `transport-io`），只能被"能 spawn 子进程"的宿主（VS Code 扩展、Claude Code 的 stdio 配置）使用。目标：

1. 增加 Streamable HTTP 传输（rmcp `transport-streamable-http-server`，已锁 3.11）。
2. **端口固定可配置**——外部 agent（Claude Code 等）的配置里写死 URL，端口漂移就等于配置作废。
3. 传输方式与端口在 kode 设置里配置；statusbar 一键切换。
4. 一键生成/复制外部 agent 的接入配置（Claude Code、通用 JSON）。

## 外部 agent 的配置形态（为什么端口必须固定）

- Claude Code：`claude mcp add --transport http kode-mcp http://127.0.0.1:<port>/mcp` —— 一次性写入 `~/.claude.json`，此后每次会话直接连。
- 通用 JSON（Cline/Cursor/其他）：`.mcp.json` 里 `"url": "http://127.0.0.1:<port>/mcp"`。

外部配置是**静态文本**，宿主每次启动按 URL 重连。所以：端口不稳定 = 外部配置作废；端口固定 = 配置一次长期有效。

## 配置面（kode 设置，scope=window）

| 设置键 | 默认 | 说明 |
|---|---|---|
| `kbengine.mcp.transport` | `stdio` | `stdio` \| `http`。stdio=现状零变化；http=扩展 spawn 常驻子进程并注册 HTTP definition |
| `kbengine.mcp.httpPort` | `9361` | 固定端口（KBE 默认端口段外的易记值）。**`0` = 随机端口**（OS 分配空闲端口）：仅适合纯 VS Code 内用——扩展从子进程 READY 行取实际端口注册 definition，外部无感；给外部 agent（Claude Code 等）用必须填固定端口，否则每次重启 URL 变化、外部配置作废 |
| `kbengine.mcp.httpToken` | `""`（空=自动生成，持久化进 workspace storage） | 请求头 `Authorization: Bearer <token>`；127.0.0.1 绑定 + token 双保险 |

多 workspace 收敛：HTTP 模式**全局一个端点**（ kode-mcp 本就支持多 root 扫描，扩展把所有 workspace 的 assets root 拼进子进程 argv），不再像 stdio 那样每 folder 一个 server。

## 子进程协议（扩展 ↔ kode-mcp）

```
kode-mcp <root1> <root2> ... --http 127.0.0.1:<port> --token <token>
```

- 退出码/就绪信号：子进程在 HTTP listener 就绪后向 stderr 打一行 `KODE_MCP_HTTP_READY addr=127.0.0.1:<实际端口>`，扩展读到即注册 `McpHttpServerDefinition`。两种端口语义：
  - **配置非 0（固定）**：端口被占 → 直接报错退出，**不顺延**（漂移=外部配置作废，宁可失败让人改配置）；
  - **配置 `0`（随机）**：OS 分配空闲端口，扩展从 READY 行取实际端口注册——VS Code 内无感，但每次重启端口变化，外部 agent 配置不适用。
- `--probe` 行为不变（stdio 探活）。
- stdio 模式定义生成逻辑原样保留（`McpStdioServerDefinition` 路径不动，向后兼容）。

## statusbar 交互

现有单键开关升级为 QuickPick：

```
Kode MCP: 运行中 (stdio)  ▾
  ├─ 关闭
  ├─ stdio 模式（VS Code 内置，每 workspace 一个）
  ├─ HTTP 模式 (127.0.0.1:9361)   ← 当前项打勾
  └─ 复制外部 agent 配置…
```

`复制外部 agent 配置` 子菜单：
- Claude Code 命令行：`claude mcp add --transport http kode-mcp http://127.0.0.1:9361/mcp -H "Authorization: Bearer <token>"`
- 通用 JSON 片段（剪貼板）：
  ```json
  { "mcpServers": { "kode-mcp": { "type": "http", "url": "http://127.0.0.1:9361/mcp", "headers": { "Authorization": "Bearer <token>" } } } }
  ```
- VS Code（本机）：无需配置，扩展注册即用。

## 安全面

- 绑定 `127.0.0.1`（写死，不开 0.0.0.0；跨机复用走 fleetd gateway-forward 的将来时，不在这个特性里）。
- Bearer token：`httpToken` 空时自动生成 32 字节 hex 并持久化（否则每次重载 token 变化，外部配置又作废——与固定端口同理，**secret 也要稳定**）。
- token 不进日志；`复制配置` 直接进剪贴板不回显在 UI 面板。

## 实现拆分

### Rust 侧（crates/kode-mcp）
- `Cargo.toml`：`transport-streamable-http-server` feature 加入（rmcp 3.11 已在锁文件）。
- `main.rs`：解析 `--http <addr>`、`--token <hex>`；`--http` 存在 → `run_http(root, extra_paths, addr, token)`。
- `lib.rs`：`run_http` = StreamableHttpService + listener 就绪后 stderr READY 行；工具注册面与 stdio 共用（server.rs 已是纯函数面）。
- 测试：`--probe` 兼容；READY 行断言；token 缺省拒绝启动 HTTP。

### VSIX 侧
- `kodeMcpHost.ts`：feature-detect `McpHttpServerDefinition`（与 stdio 同型，uri+headers）；transport=http 时注册 HTTP definition。
- 新 `mcpHttpProcess.ts`：子进程托管（spawn/READY 等待/窗口关闭 kill/端口占用错误透传）。
- `kodeMcpDefinitions.ts`：spec 增加 transport 维度（纯函数，好测）。
- statusbar QuickPick + `kbengine.mcp.copyAgentConfig` 命令。
- 单测：spec 生成、QuickPick 项、copy 内容模板（token 脱敏口径）。

## 验收

1. `kode-mcp <root> --http 127.0.0.1:9361 --token abc` 后，`curl` MCP initialize 握手成功（Streamable HTTP）。
2. 不带 token → 401/拒绝。
3. 固定端口被占 → 子进程非零退出 + 扩展报错，**不漂移**；`0` → READY 行报实际端口，definition 用之。
4. VS Code 内 Copilot 用 HTTP definition 工具可用（列工具数 ≈ stdio）。
5. `claude mcp add ...` 后 Claude Code 会话内 `search_entities` 等工具可用。
6. stdio 老路径回归不变（现有单测全绿）。

## 明确不做

- 不开 0.0.0.0/局域网暴露。
- 不做端口自动顺延。
- 不做 auth 之外的 TLS（loopback 无意义）。
- 远端席位复用等 fleetd gateway-forward 到位后另立特性。
