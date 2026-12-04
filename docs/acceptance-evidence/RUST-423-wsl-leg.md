# RUST-423 WSL 真机腿验收证据:路径矩阵与 localhost 指向在真 WSL2 Ubuntu 复验

- 日期:2026-12-04
- 目标:todo.md RUST-423(旧 HR-QA-11)残差「macOS/WSL/DevContainer 各形实机确认」中,WSL 一腿在本机可闭环的部分——把 2026-11-28 Windows 真机腿同款定向两文件测试放进真 WSL2 Ubuntu 用户空间复跑,验证纯核路径矩阵与 localhost 指向钉在 Linux 语义下同绿
- 结论:62/62 全绿,WSL 腿确认;行保持未勾(残=macOS 实机 + DevContainer/远端扩展宿主真实 remote 会话)

## 1. 环境清单

| 组件 | 值 | 来源 |
| --- | --- | --- |
| 宿主 | Windows 11 Pro 10.0.26300 | 本机 |
| WSL 发行版 | Ubuntu 24.04.4 LTS(WSL2) | `wsl --status` + `/etc/os-release` |
| 内核 | 6.6.87.2-microsoft-standard-WSL2 x86_64(20 CPU) | `uname -mr`/`nproc` |
| Node | v26.14.0,`process.platform=linux`/`process.arch=x64`/homedir `/home/cui` | nodejs.org 官方 linux-x64 tarball,解包至 scratch(`~/kode-rust423-wsl/node/`) |
| pnpm | 12.10.1 | `npm install -g pnpm@12.10.1`,prefix=`~/kode-rust423-wsl/tools/`(scratch) |
| 仓库 | `kode@c3091e8d`(取件时 origin/main tip),WSL 原生 ext4 `~/kode-rust423-wsl/repo`(非 /mnt/c,排除 Windows 盘 interop 文件系统干扰) | 自本机检出浅 fetch |
| vitest | 5.1.0 | pnpm-lock 固定 |

- 工具链全部装 scratch 前缀,零全局污染(PATH 仅在跑测命令内注入);WSL 内 PATH 里 Windows scoop 的 node/pnpm interop 项被 scratch 前缀覆盖,实测进程为 linux x64。
- 安装:`pnpm install --frozen-lockfile`(无依赖生命周期脚本被拦,esbuild 0.25.0 就位)。

## 2. 跑测记录(2026-12-04,完整原始输出摘录)

```
$ pnpm vitest run tests/hotReloadModuleIdentity.test.ts tests/httpRequestService.test.ts

 RUN  v5.1.0 /home/cui/kode-rust423-wsl/repo

 ✓ tests/hotReloadModuleIdentity.test.ts (17 tests) 13ms
 ✓ tests/httpRequestService.test.ts (45 tests) 292ms

 Test Files  2 passed (2)
      Tests  62 passed (62)
   Start at  23:36:30
   Duration  550ms (tests 56%, transform 32%, import 11%, worker 2%)
```

- 与 2026-11-28 Windows 真机腿同文件同规模(imac win32 记录 17+45=62/62 1.19s;本机 WSL 62/62 550ms)。
- 跑测环境:`~/kode-rust423-wsl/repo`(WSL 原生 ext4),node v26.14.0 + pnpm 12.10.1。

## 3. 判读(与行内验收口径对齐)

- 路径矩阵:SSH fsPath(`/home/u/proj/scripts/...`)与 DevContainer fsPath(`/workspaces/proj/...`)在真 Linux 用户空间(ext4 真实路径 + `path.posix` 语义)下唯一解析同绿;Windows 反斜杠形态与 WSL UNC(`//wsl$`)形态由纯核矩阵钉住(其解析与平台无关,Windows→WSL 访问形态属 win32 侧语义,已在 2026-11-28 Windows 腿复验)。
- localhost 指向:`tests/httpRequestService.test.ts` 的 RUST-423 节以进程内真实 loopback HTTP 服务断言 `localhost`≡`127.0.0.1` 到达宿主进程自身回环、不经代理/隧道——在 WSL2 独立网络命名空间下照绿。
- 诚实边界:本证据是纯核单测车道(与 Windows 腿同证据级别),未在 WSL remote 的 VS Code 扩展宿主真会话内跑;`vscode-remote://` 永不到达解析器的装配面决定性核查已由行内 376ec986 注记钉死,非本腿新增前提。
- 残:macOS 实机;DevContainer/远端扩展宿主真实 remote 会话(需用户环境)。

## 4. 复验路径

WSL scratch 保留:`~/kode-rust423-wsl/repo`(浅克隆 c3091e8d)。复验:

```bash
wsl -e bash -lc "cd ~/kode-rust423-wsl/repo && \
  export PATH=$HOME/kode-rust423-wsl/node/bin:$HOME/kode-rust423-wsl/tools/bin:$PATH && \
  pnpm vitest run tests/hotReloadModuleIdentity.test.ts tests/httpRequestService.test.ts"
```
