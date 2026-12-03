import * as assert from 'assert';
import { createRequire } from 'module';
import type * as vscode from 'vscode';
import {
  loadCompiledVscodeStub,
  loadModuleWithMocks,
  resetCompiledVscodeStub,
  type CompiledVscodeStub
} from './testUtils';

// 编译产物装配烟测(docs/redesign.md 阶段 4):加载 tsc 产物 out/extension.js,
// 注入 fake-vscode 编译副本后整体激活。vitest 层的 extension.test.ts 已在源码
// 级全面覆盖装配;本层的独立价值是验证打包形态(main: ./out/extension.js)
// 的模块图完整、tsc 产物可激活、命令真分发、dispose 链可用。保持最小断言。

type ExtensionModule = typeof import('../../extension');
const manifest = createRequire(__filename)('../../../package.json');

describe('compiled extension activation smoke', () => {
  const stub: CompiledVscodeStub = loadCompiledVscodeStub();
  let extension: ExtensionModule;
  let context: {
    subscriptions: Array<{ dispose(): void }>;
    extensionUri: unknown;
  };

  before(async () => {
    resetCompiledVscodeStub(stub);
    // 无工作区分支:不触发初始 def 扫描,烟测不依赖文件树
    stub.workspace.workspaceFolders = undefined;
    context = { subscriptions: [], extensionUri: stub.Uri.file(__dirname) };

    const { loadedModule } = loadModuleWithMocks<ExtensionModule>(__filename, '../../extension', {
      vscode: stub
    });
    extension = loadedModule;
    await extension.activate(context as unknown as vscode.ExtensionContext);
  });

  it('registers exactly the commands contributed by the manifest', () => {
    const declared = manifest.contributes.commands.map((item: { command: string }) => item.command);

    // 显式豁免一例:真机 NLS 探针 kbengine.l10nProbe(UX-REVIEW-010f)有意
    // 不进 contributes=不出命令面板,专供真机层 suite 经 executeCommand 取词;
    // 豁免项仍须真实注册,清单外注册面与声明面严格互等(与
    // tests/extension.test.ts 同一条款,本文件此前漏配该豁免致 mocha 门红)。
    // kbengine.start.fixRunPath gets the same exemption (DEV-START-001): a
    // tree-view "Select directory…" entry invoked with an argument, kept out
    // of contributes (a bare palette invocation passes no argument and
    // early-returns); mirrors the exemption list in tests/extension.test.ts.
    const intentionalUndeclared = ['kbengine.l10nProbe', 'kbengine.start.fixRunPath'];
    const registered = [...stub.commandRegistry.registeredCommandIds()];
    for (const id of intentionalUndeclared) {
      assert.ok(registered.includes(id), `${id} should be registered (exempt but real)`);
    }
    assert.deepStrictEqual(
      registered.filter(id => !intentionalUndeclared.includes(id)).sort(),
      [...declared].sort()
    );
  });

  it('registers the tree views declared by the manifest', () => {
    // Only tree-typed views belong on this face: webview views
    // (kbengine.memoryMonitorView / kbengine.callChainView, 181e64700) are
    // registered through registerWebviewViewProvider, a different API the
    // tree-registration stub does not track.
    const declaredViews = (Object.values(manifest.contributes.views) as Array<Array<{ id: string; type?: string }>>)
      .flat()
      .filter(item => item.type !== 'webview')
      .map(item => item.id);

    // 视图先行占位(startupViewPlaceholders,75f766b1):activate 最前为全部侧栏
    // 视图注册空占位 provider,真 provider 在装配尾段后到接管(宿主同 id 注册
    // 是覆写语义)。故逐 id 出现 1 次(仅占位,无真 provider 的视图)或 2 次
    // (占位+真);注册面不得出现未声明 id,声明面不得缺注册。
    const registered = stub.treeRegistrations.map(item => item.viewId);
    assert.deepStrictEqual([...new Set(registered)].sort(), [...declaredViews].sort());
    for (const viewId of new Set(registered)) {
      const count = registered.filter(id => id === viewId).length;
      assert.ok(count >= 1 && count <= 2, `${viewId} 注册 ${count} 次,越界(1..2)`);
    }
  });

  it('creates the status bar items with the configured alignment', () => {
    // 十盏灯各归其位(2026-11-06 盘点五盏 + KB-GC-001 console 日志 tail 灯,
    // 2026-11-10 LSP/MCP 服务状态灯,2026-11-17 语言服务灯 RUST-219,
    // 2026-11-24 Core 健康灯=91,探活 kode-server):
    // 100=服务器运行计数,90=telnet 探测(TELNET-BAR-001:右列 100..91 占满,
    // 设计稿 94 不可用落 90),98=热更发送态,97=Python 解释器
    // (PY-ENV),96=热更通道快捷切换,95=console 日志 tail(console.ts,文本随
    // machined 发现状态变化,可视性时序相关故不断言),94=Kode 核心(LSP 服务
    // 轨道),93=Kode MCP 二进制在位,92=语言服务状态(点击开 Project Doctor),
    // 91=Core 健康灯(探活 kode-server,点击开诊断详情面板)。
    // 每盏只建一次(装配期构造,刷新只改文本/显隐),故总数必须恒为 10——
    // 多建=装配抖动,少建=某条装配路被砍,两种都算回归。
    assert.strictEqual(stub.windowState.statusBars.length, 10);
    const priorities = stub.windowState.statusBars.map(bar => bar.priority).sort((a, b) => b - a);
    assert.deepStrictEqual(priorities, [100, 98, 97, 96, 95, 94, 93, 92, 91, 90]);
    // 全部右对齐,不与 VS Code 内建左槽抢位
    for (const bar of stub.windowState.statusBars) {
      assert.strictEqual(bar.alignment, stub.StatusBarAlignment.Right, `priority ${bar.priority} 应右对齐`);
    }

    const server = stub.windowState.statusBars.find(bar => bar.priority === 100);
    assert.ok(server);
    assert.strictEqual(server.visible, false);
    // telnet 探测状态灯(批111 用户令):配置未开启 telnet 时整族入口隐藏,
    // 状态灯不出现,setContext 落 false(命令面板入口经 when 子句同门控)。
    // TELNET-BAR-001/002:priority 90(右列 100..91 占满),点击 = 依赖功能
    // QuickPick(kbengine.telnet.quickPick)
    const telnet = stub.windowState.statusBars.find(bar => bar.priority === 90);
    assert.ok(telnet);
    assert.strictEqual(telnet.visible, false);
    assert.strictEqual(
      stub.commandRegistry.contexts.get('kbengine.telnetConfigured'),
      false
    );
    // 热更新状态灯:常亮灯(watch-off 也显示),点击开「KBEngine 热更」日志通道
    const hotReload = stub.windowState.statusBars.find(bar => bar.priority === 98);
    assert.ok(hotReload);
    assert.strictEqual(hotReload.visible, true);
    // 解释器状态灯(PY-ENV 二期):激活期即解析并 show(),点击进解释器 QuickPick
    const interpreter = stub.windowState.statusBars.find(bar => bar.priority === 97);
    assert.ok(interpreter);
    assert.strictEqual(interpreter.visible, true);
    assert.strictEqual(interpreter.command, 'kbengine.python.selectInterpreter');
    // 热更通道快捷切换灯:常亮,点击三选切换通道(探活后落 profile)
    const channelSwitch = stub.windowState.statusBars.find(bar => bar.priority === 96);
    assert.ok(channelSwitch);
    assert.strictEqual(channelSwitch.visible, true);
    assert.strictEqual(channelSwitch.command, 'kbengine.hotReload.switchChannel');
    // Kode 核心灯(2026-11-10 用户令):常亮;STATUS-STANDALONE-001 起点击开
    // 聚合 QuickPick(模式日志/复制启动命令/独立终端运行 kode-server)
    const core = stub.windowState.statusBars.find(bar => bar.priority === 94);
    assert.ok(core);
    assert.strictEqual(core.visible, true);
    assert.strictEqual(core.command, 'kbengine.core.statusQuickPick');
    // Kode MCP 灯:常亮;STATUS-STANDALONE-001 起点击开聚合 QuickPick(启停/
    // 复制外部接入配置/独立终端运行 kode-mcp;翻转仍走 kbengine.mcp.toggle,
    // 原生 MCP 服务器列表经 kodeMcpHost 的 onDidChange 同步刷新)
    const mcp = stub.windowState.statusBars.find(bar => bar.priority === 93);
    assert.ok(mcp);
    assert.strictEqual(mcp.visible, true);
    assert.strictEqual(mcp.command, 'kbengine.mcp.statusQuickPick');
    // 语言服务状态灯(RUST-219):激活瞬间的索引队列状态不作竞速断言,
    // 只钉形状(右对齐已在上方循环断言)与点击入口(开 Project Doctor 健康汇总)
    const languageService = stub.windowState.statusBars.find(bar => bar.priority === 92);
    assert.ok(languageService);
    assert.strictEqual(languageService.command, 'kbengine.profile.health');
    // Core 健康灯(2026-11-24):探活 kode-server,点击开诊断详情面板;
    // 激活瞬间的探针结果不作竞速断言,只钉形状与入口
    const coreHealth = stub.windowState.statusBars.find(bar => bar.priority === 91);
    assert.ok(coreHealth);
    assert.strictEqual(coreHealth.command, 'kbengine.core.healthPanel');
    assert.strictEqual(coreHealth.visible, true);
  });

  it('dispatches a compiled command end to end', async () => {
    const executeCommand = stub.commands.executeCommand as (
      command: string,
      ...args: unknown[]
    ) => Promise<unknown>;

    await executeCommand('kbengine.logs.showViewer');

    // 默认 finalConfigView=gui(2026-11-12 用户令):激活尾焰可能已按默认开出一枚
    // 配置可视化面板,故按 viewType 判,不断言 panels[0] 的位置序。
    const viewer = stub.panelRegistry.panels.find(
      panel => panel.viewType === 'kbengine.logViewer'
    );
    assert.ok(viewer);
    assert.strictEqual(viewer.viewType, 'kbengine.logViewer');
  });

  it('deactivates cleanly and the dispose chain tears registrations down', () => {
    assert.strictEqual(extension.deactivate(), undefined);

    for (const disposable of context.subscriptions) {
      disposable.dispose();
    }

    assert.deepStrictEqual(stub.commandRegistry.registeredCommandIds(), []);
    assert.ok(stub.windowState.statusBars.every(bar => bar.disposed));
  });
});
