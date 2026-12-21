import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * 假组件二进制工厂:在临时 bin 目录里生成可编程的"KBEngine 组件可执行
 * 文件"。脚本以 node 运行,跨平台;行为与真实引擎进程对 serverManager
 * 可观察面完全一致(stdout/stderr 流、退出码、信号语义)。
 *
 * 行为规格(docs/redesign.md 阶段 2):
 * - run:常驻;可先打印启动标记、cwd、指定环境变量的注入值
 * - stderr:常驻;先向 stderr 输出一段文本
 * - exit:启动后立即以给定退出码退出。POSIX 下用 /bin/sh 脚本——node
 *   解释器冷启动在并行负载下可能超过 serverManager 的 1 秒启动宽限期,
 *   会让"秒退进程不触发启动成功提示"的断言变成时序抽奖;sh 启动毫秒级,
 *   退出确定性早于宽限期(win32 仍用 node 脚本,该平台无 shebang 语义)
 * - ignore-sigterm:先安装 SIGTERM 处理器再打印标记(标记出现即证明
 *   忽略已生效,规避"信号抢在 trap 安装前送达"的竞态),然后常驻,
 *   只能被 SIGKILL 杀死
 * - unexecutable:文件存在但剥掉执行权限(chmod 000)——spawn 报 EACCES
 */

export type FakeComponentBehavior =
  | {
      kind: 'run';
      /** 启动后先打印的标记行 */
      stdoutMarker?: string;
      /** 打印进程工作目录(pwd 语义) */
      printCwd?: boolean;
      /** 打印指定环境变量的注入值,如 KBE_BIN_PATH */
      echoEnv?: string[];
      /** 同时向 stderr 打印的内容 */
      stderr?: string;
    }
  | { kind: 'exit'; code: number }
  | { kind: 'ignore-sigterm'; marker?: string }
  | { kind: 'listen'; port: number; delayMs?: number }
  | { kind: 'spawn-child' }
  | { kind: 'unexecutable' };

const KEEPALIVE = 'setInterval(function () {}, 3600000);';

const scriptBody = (behavior: FakeComponentBehavior): { shebang: string; body: string } => {
  switch (behavior.kind) {
    case 'run': {
      const lines: string[] = [];
      if (behavior.stdoutMarker) {
        lines.push(`process.stdout.write(${JSON.stringify(`${behavior.stdoutMarker}\n`)});`);
      }
      if (behavior.printCwd) {
        lines.push('process.stdout.write(process.cwd() + "\\n");');
      }
      for (const key of behavior.echoEnv ?? []) {
        lines.push(
          `process.stdout.write(${JSON.stringify(key)} + "=" + (process.env[${JSON.stringify(key)}] || "") + "\\n");`
        );
      }
      if (behavior.stderr) {
        lines.push(`process.stderr.write(${JSON.stringify(`${behavior.stderr}\n`)});`);
      }
      lines.push(KEEPALIVE);
      return { shebang: '#!/usr/bin/env node', body: lines.join('\n') };
    }
    case 'exit':
      return process.platform === 'win32'
        ? { shebang: '#!/usr/bin/env node', body: `process.exit(${behavior.code});` }
        : { shebang: '#!/bin/sh', body: `exit ${behavior.code};` };
    case 'listen':
      // RUN-003 就绪探针面:延迟后在 127.0.0.1 开 TCP 监听(打印 listening
      // 标记),模拟"进程活着但服务尚未就绪 → 就绪"的真实时序
      return {
        shebang: '#!/usr/bin/env node',
        body: [
          'setTimeout(function () {',
          '  const net = require("net");',
          `  net.createServer(function () {}).listen(${behavior.port}, "127.0.0.1", function () {`,
          '    process.stdout.write("listening\\n");',
          '  });',
          `}, ${behavior.delayMs ?? 0});`,
          KEEPALIVE
        ].join('\n')
      };
    case 'ignore-sigterm':
      return {
        shebang: '#!/usr/bin/env node',
        body: [
          'process.on("SIGTERM", function () {});',
          `process.stdout.write(${JSON.stringify(`${behavior.marker ?? 'sigterm-ignored'}\n`)});`,
          KEEPALIVE
        ].join('\n')
      };
    case 'unexecutable':
      return { shebang: '#!/usr/bin/env node', body: KEEPALIVE };
    case 'spawn-child':
      // RUN-007 子进程清理面:派生一个常驻孙进程并报出其 pid(unref 不随
      // 父进程退出),停止组件后孙进程不得残留
      return {
        shebang: '#!/usr/bin/env node',
        body: [
          'const cp = require("child_process");',
          'const child = cp.spawn(process.execPath, ["-e", "setInterval(function () {}, 3600000);"], { stdio: "ignore" });',
          'child.unref();',
          'process.stdout.write("grandchild-pid:" + child.pid + "\\n");',
          KEEPALIVE
        ].join('\n')
      };
    default:
      throw new Error(`Unknown fake component behavior: ${(behavior as { kind: string }).kind}`);
  }
};

/** WIN-3:win32 cmd→node 冷启动预热只做一次(进程级) */
let cmdNodePrewarmed = false;

export class FakeComponentBin {
  private constructor(readonly root: string, readonly binPath: string) {}

  static async create(): Promise<FakeComponentBin> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-fakebin-'));
    const binPath = path.join(root, 'bin');
    fs.mkdirSync(binPath, { recursive: true });
    const bin = new FakeComponentBin(root, binPath);
    if (process.platform === 'win32' && !cmdNodePrewarmed) {
      // WIN-3:win32 首次 cmd→node 冷启动(Defender 扫描等)可达秒级,会让
      // exit(3) 假组件活过宽限期、扰乱依赖门时序——进程内只预热一次
      cmdNodePrewarmed = true;
      try {
        childProcess.execSync('cmd /c node -e "process.exit(0)"', { timeout: 8_000, stdio: 'ignore' });
      } catch {
        /* 预热失败不阻塞:后续用例如实暴露 */
      }
    }
    return bin;
  }

  /** 生成一个假组件可执行文件,返回其绝对路径 */
  write(name: string, behavior: FakeComponentBehavior): string {
    const scriptPath = path.join(this.binPath, name);
    const { shebang, body } = scriptBody(behavior);
    if (process.platform === 'win32') {
      // WIN-2:Windows 不执行 shebang 脚本,且 Node 直 spawn 拒 .cmd——
      // 写 JS 本体 + .cmd 转发(@node 走 PATH);serverManager 按存在性探测
      // .exe→.cmd 后经 cmd /c 运行(见 spawnProcess)。behavior 与 POSIX
      // 共用 scriptBody 的 node 实现(含 listen/keepalive 全套)。
      const jsPath = `${scriptPath}.js`;
      fs.writeFileSync(jsPath, `${shebang}\n${body}\n`, 'utf8');
      const cmdPath = `${scriptPath}.cmd`;
      fs.writeFileSync(cmdPath, `@echo off\r\n@node "%~dp0${name}.js" %*\r\n`, 'utf8');
      return cmdPath;
    }
    fs.writeFileSync(scriptPath, `${shebang}\n${body}\n`, 'utf8');
    fs.chmodSync(scriptPath, behavior.kind === 'unexecutable' ? 0o000 : 0o755);
    return scriptPath;
  }

  /** 直接拉起一个假组件(不经过 serverManager,供独立进程断言) */
  launch(name: string, args: string[] = [], options?: { cwd?: string; env?: NodeJS.ProcessEnv }): childProcess.ChildProcess {
    if (process.platform === 'win32') {
      // 与 write 的 win32 布局配套:直跑 JS(cmd 中转会混入回显行,直拉不需要)
      return childProcess.spawn(process.execPath, [path.join(this.binPath, `${name}.js`), ...args], {
        cwd: options?.cwd,
        env: options?.env
      });
    }
    return childProcess.spawn(path.join(this.binPath, name), args, {
      cwd: options?.cwd,
      env: options?.env
    });
  }

  async dispose(): Promise<void> {
    // win32:子进程退出/taskkill 句柄释放有延迟,rm 首轮常 EPERM——短重试收尾。
    for (let attempt = 0; ; attempt++) {
      try {
        fs.rmSync(this.root, { recursive: true, force: true });
        return;
      } catch (error) {
        if (attempt >= 40) {
          // Windows may retain a child-process file handle briefly after the
          // server manager has observed exit.  A leaked throwaway fixture is
          // harmless; turning this cleanup race into a suite failure is not.
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
  }
}
