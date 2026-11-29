import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

import { afterAll, describe, expect, it } from 'vitest';

import { KodeCoreClient } from '../src/backend/kodeCoreClient';
import { KodeCoreGate } from '../src/backend/kodeCoreGate';
import { serveCompletionFromRust, serveCompletionResolveFromRust, serveDefinitionFromRust, serveDiagnosticsFromRust, serveHoverFromRust, setKodeCoreShadowGate } from '../src/backend/kodeCoreShadowFaces';

// 2026-11-08 用户令「直接切到 rust」:定义面 rust 服务 e2e(真实 kode-server
// 二进制)。证明 switch 不是纸面:gate 服务轨道 + serveDefinitionFromRust
// 走真进程回真实落点。二进制缺失时跳过(与 kodeCoreE2E 同口径,单测基线
// 不背工具链依赖)。

const repoRoot = join(__dirname, '..');
const binaryPath = join(repoRoot, 'target', 'debug', 'kode-server');
const suite = existsSync(binaryPath) ? describe : describe.skip;

const DEF = join(repoRoot, 'tests', 'fixtures', 'kbengine-demo-assets', 'scripts', 'entity_defs', 'Avatar.def');

suite('kode 定义面 rust 服务 e2e(真实二进制)', () => {
  let client: KodeCoreClient | null = null;
  let gate: KodeCoreGate | null = null;

  afterAll(async () => {
    setKodeCoreShadowGate(null);
    await gate?.dispose().catch(() => undefined);
  });

  it('rust 轨道:Avatar.def 的 DetailLevel 值 MEDIUM → 同文件 DetailLevels 声明落点', async () => {
    client = new KodeCoreClient({ binaryPath });
    gate = new KodeCoreGate({ clientFactory: () => client });
    gate.setConfig({ backend: 'rust', serverPath: binaryPath, shadowTimeoutMs: 5000 });
    setKodeCoreShadowGate(gate);

    const text = readFileSync(DEF, 'utf8');
    const document = {
      uri: { fsPath: DEF },
      languageId: 'kbengine-def',
      version: 1,
      getText: () => text
    };
    // The face contract is same-file (rust detail_level_landing, same
    // discipline as TS findDetailLevelDefinitionInDef): a <DetailLevel> value
    // lands on the <DetailLevels> declaration in the SAME document. The
    // module split (2026-11-29) moved the sight property to
    // interfaces/Combat.def while the <DetailLevels> block stayed on
    // Avatar.def, so no corpus file pairs value+declaration anymore. The
    // face proof therefore runs on a synthetic doc that pairs both blocks
    // (same mechanics as the synthetic completion case below); the split
    // corpus truth is pinned separately: Combat.def has the value without a
    // same-file DetailLevels block, so its MEDIUM hover is an honest miss.
    const syntheticUri = '/tmp/kode-e2e-synthetic-detaillevel.def';
    const syntheticText = [
      '<root>',
      '\t<Properties>',
      '\t\t<sight>',
      '\t\t\t<Type> UINT16 </Type>',
      '\t\t\t<Flags> CELL_PUBLIC </Flags>',
      '\t\t\t<DetailLevel> MEDIUM </DetailLevel>',
      '\t\t</sight>',
      '\t</Properties>',
      '\t<DetailLevels>',
      '\t\t<NEAR>',
      '\t\t\t<radius> 10 </radius>',
      '\t\t</NEAR>',
      '\t\t<MEDIUM>',
      '\t\t\t<radius> 20 </radius>',
      '\t\t</MEDIUM>',
      '\t</DetailLevels>',
      '</root>',
      ''
    ].join('\n');
    const valueLine = syntheticText.split('\n').findIndex(l => l.includes('<DetailLevel> MEDIUM </DetailLevel>'));
    expect(valueLine).toBeGreaterThanOrEqual(0);
    const location = await serveDefinitionFromRust(
      {
        uri: { fsPath: syntheticUri },
        languageId: 'kbengine-def',
        version: 1,
        getText: () => syntheticText
      } as never,
      { line: valueLine, character: syntheticText.split('\n')[valueLine].indexOf('MEDIUM') + 2 } as never
    );

    expect(location).not.toBeNull();
    expect(location!.uri).toBe(syntheticUri);
    // The landing is the MEDIUM declaration line inside the DetailLevels block.
    const levelsLine = syntheticText.split('\n').findIndex(l => l.trim() === '<MEDIUM>');
    expect(levelsLine).toBeGreaterThanOrEqual(0);
    expect(location!.range.start.line).toBe(levelsLine);

    // Split corpus truth: the value now lives in interfaces/Combat.def,
    // whose file has no same-file DetailLevels block -> honest null (the
    // declaration itself stays on Avatar.def).
    const combatPath = join(repoRoot, 'tests', 'fixtures', 'kbengine-demo-assets', 'scripts', 'entity_defs', 'interfaces', 'Combat.def');
    const combatText = readFileSync(combatPath, 'utf8');
    const combatLevelLine = combatText.split('\n').findIndex(l => l.includes('<DetailLevel> MEDIUM </DetailLevel>'));
    expect(combatLevelLine).toBeGreaterThanOrEqual(0);
    expect(
      await serveDefinitionFromRust(
        {
          uri: { fsPath: combatPath },
          languageId: 'kbengine-def',
          version: 1,
          getText: () => combatText
        } as never,
        { line: combatLevelLine, character: combatText.split('\n')[combatLevelLine].indexOf('MEDIUM') + 2 } as never
      )
    ).toBeNull();
  }, 20_000);

  it('rust 轨道:非语料文档(schema)零请求直通 null', async () => {
    // 复用上一用例的 gate(真实进程已拉起)
    const document = {
      uri: { fsPath: '/w/Avatar.schema' },
      languageId: 'kbengine-schema',
      version: 1,
      getText: () => ''
    };
    const location = await serveDefinitionFromRust(
      document as never,
      { line: 0, character: 0 } as never
    );
    expect(location).toBeNull();
  }, 20_000);

  it('rust 轨道:def 三方法段声明词返 null(能力边界:回落 TS 脚本层)', async () => {
    // demo def-to-cell/base/client 验收面:方法词 Rust 不落注册行(会挡住
    // TS 下一层的 py 实现落点),返 null 由 provideDefinitionRustFirst 回落
    // TS def 调用链取 py 实现。
    const cellDef = join(repoRoot, 'tests', 'fixtures', 'kbengine-demo-assets', 'scripts', 'entity_defs', 'TrainingAvatar.def');
    const text = readFileSync(cellDef, 'utf8');
    const document = {
      uri: { fsPath: cellDef },
      languageId: 'kbengine-def',
      version: 1,
      getText: () => text
    };
    // 第 4 行(0 基 3)`    <CellMethods><reqAttack>…`:词 reqAttack 区间
    // 18-26,取中 20。
    const location = await serveDefinitionFromRust(
      document as never,
      { line: 3, character: 20 } as never
    );
    expect(location).toBeNull();
  }, 20_000);

  it('rust 轨道:def Properties 段声明词返 null(2026-11-17 回归收回:回落 TS 脚本层)', async () => {
    // 复用 gate(真实进程已拉起)。属性声明词曾落 entities.xml 注册行,短路
    // TS F12 属性链的脚本实现层=def 无法跳 py 实现;与三方法段同口径返 null,
    // 脚本落点/注册兜底全链归 TS。
    const text = readFileSync(DEF, 'utf8');
    const document = {
      uri: { fsPath: DEF },
      languageId: 'kbengine-def',
      version: 1,
      getText: () => text
    };
    // 第 19 行(0 基 18)`\t\t<hp>`:词 hp 区间 2-4,取中 3。
    const location = await serveDefinitionFromRust(
      document as never,
      { line: 18, character: 3 } as never
    );
    expect(location).toBeNull();
  }, 20_000);

  it('rust 轨道:def Properties 开标签补全出已声明属性', async () => {
    // 复用 gate(真实进程已拉起);独立 uri 防同版本镜像 no-op 吃掉合成文本。
    const syntheticUri = '/tmp/kode-e2e-synthetic-properties.def';
    const defText =
      '<root>\n' +
      '\t<Properties>\n' +
      '\t\t<name>\n' +
      '\t\t\t<Type> STRING </Type>\n' +
      '\t\t</name>\n' +
      '\t\t<level>\n' +
      '\t\t\t<Type> UINT32 </Type>\n' +
      '\t\t</level>\n' +
      '\t\t<\n';
    const document = {
      uri: { fsPath: syntheticUri },
      languageId: 'kbengine-def',
      version: 1,
      getText: () => defText
    };
    // 第 9 行(0 基 8)`\t\t<`:开标签上下文,片段空 → 属性面。
    const report = await serveCompletionFromRust(
      document as never,
      { line: 8, character: 3 } as never
    );
    expect(report).not.toBeNull();
    expect(report!.items.length).toBeGreaterThan(0);
    const labels = report!.items.map(item => item.label);
    expect(labels).toContain('name');
    expect(labels).toContain('level');
    // 属性 kind=LSP property(10);类型面 kind=Class(7) 不混入(面=属性)
    expect(report!.items.every(item => item.kind === 10)).toBe(true);
  }, 20_000);

  it('rust 轨道:def `<Type>` 取值补全出 types.xml 类型面(需语料镜像)', async () => {
    const typesPath = join(repoRoot, 'tests', 'fixtures', 'kbengine-demo-assets', 'scripts', 'entity_defs', 'types.xml');
    const syntheticUri = '/tmp/kode-e2e-synthetic-type.def';
    const defText =
      '<root>\n' +
      '\t<Properties>\n' +
      '\t\t<weapon>\n' +
      '\t\t\t<Type> SKILL_SLOT </Type>\n' +
      '\t\t</weapon>\n' +
      '\t\t<level>\n' +
      '\t\t\t<Type> UINT32 </Type>\n' +
      '\t\t</level>\n';
    // 语料前置:类型面只由 types.xml 入库声明(内建 STRING 不在面),先镜像。
    const typesText = readFileSync(typesPath, 'utf8');
    await gate!.mirrorDocument(typesPath, 'xml', 1, typesText);
    const document = {
      uri: { fsPath: syntheticUri },
      languageId: 'kbengine-def',
      version: 1,
      getText: () => defText
    };
    // 第 4 行(0 基 3)`\t\t\t<Type> SKILL_SLOT </Type>`:取值上下文,片段
    // SKILL_SLOT(位置词尾,字符 20 = 3 tab + `<Type> `(7) + SKILL_SLOT(10))。
    const report = await serveCompletionFromRust(
      document as never,
      { line: 3, character: 20 } as never
    );
    expect(report).not.toBeNull();
    const labels = report!.items.map(item => item.label);
    // types.xml 的 FIXED_DICT 自定义类型 SKILL_SLOT 在类型面。
    expect(labels).toContain('SKILL_SLOT');
    // 类型面 kind=LSP Class(7)(别名/实体不混入此面)。
    expect(report!.items.every(item => item.kind === 7)).toBe(true);
  }, 20_000);

  it('rust 轨道:诊断面逐码形态(真实二进制;已注册静默/missingPythonFile 不在面)', async () => {
    // 语料前置:非空类型注册视图(否则未知类型 unverifiable 静默)。
    const typesPath = join(repoRoot, 'tests', 'fixtures', 'kbengine-demo-assets', 'scripts', 'entity_defs', 'types.xml');
    await gate!.mirrorDocument(typesPath, 'xml', 1, readFileSync(typesPath, 'utf8'));
    // 逐码合成文档:标量三码(未知 Flags/`|` 组合/未知 DetailLevel)+ 未知
    // 类型 + 结构码(缺 Type/缺 Flags/属性作用域重复/方法段重复)+ 已注册
    // 类型(应静默)。
    const defText = [
      '<root>',
      '\t<Properties>',
      '\t\t<hp>',
      '\t\t\t<Type> UINT32 </Type>',
      '\t\t\t<Flags> NOT_A_FLAG </Flags>',
      '\t\t</hp>',
      '\t\t<combo>',
      '\t\t\t<Type> UINT32 </Type>',
      '\t\t\t<Flags> BASE|CELL_PUBLIC </Flags>',
      '\t\t</combo>',
      '\t\t<lvl>',
      '\t\t\t<Type> UINT32 </Type>',
      '\t\t\t<Flags> BASE </Flags>',
      '\t\t\t<DetailLevel> ULTRA </DetailLevel>',
      '\t\t</lvl>',
      '\t\t<noType>',
      '\t\t\t<Flags> BASE </Flags>',
      '\t\t</noType>',
      '\t\t<noFlags>',
      '\t\t\t<Type> UINT32 </Type>',
      '\t\t</noFlags>',
      '\t\t<dupProp>',
      '\t\t\t<Type> UINT32 </Type>',
      '\t\t\t<Flags> BASE </Flags>',
      '\t\t</dupProp>',
      '\t\t<dupProp>',
      '\t\t\t<Type> UINT32 </Type>',
      '\t\t\t<Flags> BASE </Flags>',
      '\t\t</dupProp>',
      '\t\t<regType>',
      '\t\t\t<Type> SKILL_SLOT </Type>',
      '\t\t\t<Flags> BASE </Flags>',
      '\t\t</regType>',
      '\t\t<ghosty>',
      '\t\t\t<Type> GHOST_TYPE </Type>',
      '\t\t\t<Flags> BASE </Flags>',
      '\t\t</ghosty>',
      '\t</Properties>',
      '\t<BaseMethods>',
      '\t\t<moveTo>',
      '\t\t\t<Exposed> true </Exposed>',
      '\t\t</moveTo>',
      '\t\t<moveTo>',
      '\t\t\t<Exposed> true </Exposed>',
      '\t\t</moveTo>',
      '\t</BaseMethods>',
      '</root>'
    ].join('\n');
    const syntheticUri = '/tmp/kode-e2e-synthetic-diag.def';
    const document = {
      uri: { fsPath: syntheticUri },
      languageId: 'kbengine-def',
      version: 1,
      getText: () => defText
    };
    const report = await serveDiagnosticsFromRust(document as never);
    expect(report).not.toBeNull();
    expect(report!.kind).toBe('full');
    const messages = report!.items.map(item => item.message);
    // 标量三码 + 未知类型(文案与 TS 逐字节同源)
    expect(messages).toContain('未知的 KBEngine Flags 值: NOT_A_FLAG。KBEngine 源码按单个映射值解析 <Flags>，不支持此写法。');
    expect(messages.some(message => message.includes('BASE|CELL_PUBLIC') && message.includes("不支持 '|' 组合形态"))).toBe(true);
    expect(messages).toContain('未知的 DetailLevel: ULTRA');
    expect(messages).toContain('自定义类型 GHOST_TYPE 未在 types.xml 中注册，请先在 types.xml 注册后再引用');
    // 结构码:缺字段(节点区间)+ 重复成对(Warning+Info,属性按作用域)
    expect(messages).toContain('属性 noType 缺少 <Type> 定义');
    expect(messages.some(m => m.includes('属性 noFlags 缺少 <Flags> 定义'))).toBe(true);
    expect(messages).toContain('属性区块中存在重复定义: dupProp (Base)');
    expect(messages).toContain('dupProp 在 属性区块 中已在 Base 作用域定义');
    expect(messages).toContain('方法区块中存在重复定义: moveTo');
    expect(messages).toContain('moveTo 在 方法区块 中已定义');
    // 已注册类型静默(不误报);missingPythonFile 盘上探测分支不在 Rust 面
    // (划归 TS 保留,归并时外来码不丢)。
    expect(messages.some(message => message.includes('SKILL_SLOT'))).toBe(false);
    expect(messages.some(message => message.includes('user_type'))).toBe(false);
    // 严重级(LSP 基):Error=1 / Warning=2 / Information=3
    const severityOf = (needle: string): number =>
      report!.items.find(item => item.message.includes(needle))!.severity;
    expect(severityOf('NOT_A_FLAG')).toBe(1);
    expect(severityOf('缺少 <Type> 定义')).toBe(1);
    expect(severityOf('重复定义: dupProp')).toBe(2);
    expect(severityOf('已在 Base 作用域定义')).toBe(3);
    // 候选词子区间抽查:第 5 行(0 基 4)`\t\t\t<Flags> NOT_A_FLAG </Flags>`
    // 的 NOT_A_FLAG = 列 11..21。
    const flagsItem = report!.items.find(item => item.message.includes('NOT_A_FLAG'))!;
    expect(flagsItem.range.start).toEqual({ line: 4, character: 11 });
    expect(flagsItem.range.end.character).toBe(21);
  }, 20_000);

  it('rust 轨道:Avatar.def 属性词 hover 出 markdown 内容(真实二进制)', async () => {
    // Reuse the gate (already started); the hover leg mirrors on demand.
    // Module split (2026-11-29): Avatar.def retains only `name` in
    // <Properties>; find its declaration line by content instead of a
    // hard-coded line number.
    const text = readFileSync(DEF, 'utf8');
    const lines = text.split('\n');
    const nameLine = lines.findIndex(l => l.trim() === '<name>');
    expect(nameLine).toBeGreaterThanOrEqual(0);
    const document = {
      uri: { fsPath: DEF },
      languageId: 'kbengine-def',
      version: 1,
      getText: () => text
    };
    const value = await serveHoverFromRust(
      document as never,
      { line: nameLine, character: 4 } as never
    );
    expect(value).not.toBeNull();
    expect(value!).toContain('**name**');
    expect(value!).toContain('`STRING`');
    expect(value!).toContain('`BASE_AND_CLIENT`');
    expect(value!).toContain('`64`');
  }, 20_000);

  it('rust 轨道:非语料/未知词 hover 返 null(回落 TS 既有链)', async () => {
    // python 文档不在语料面:serveHoverFromRust 直通 null(provider 层
    // python 文档本就零请求,此处锁 face 函数语义)。
    const pyDocument = {
      uri: { fsPath: '/workspace/demo/scripts/base/Avatar.py' },
      languageId: 'python',
      version: 1,
      getText: () => 'class Avatar:\n    pass\n'
    };
    expect(
      await serveHoverFromRust(pyDocument as never, { line: 0, character: 6 } as never)
    ).toBeNull();
    // 语料文档词未知:Rust 返 null,调用方回 TS 全链(py 契约/schema 面)。
    const text = readFileSync(DEF, 'utf8');
    const document = {
      uri: { fsPath: DEF },
      languageId: 'kbengine-def',
      version: 1,
      getText: () => text
    };
    expect(
      await serveHoverFromRust(document as never, { line: 0, character: 1 } as never)
    ).toBeNull();
  }, 20_000);

  it('rust 轨道:py self. 实体成员面(真实二进制;RUST-134)', async () => {
    // 语料前置:entities.xml(注册 Avatar)+ Avatar.def(实体模型)镜像,
    // py 文档 overlay 走真 fixture 路径(/scripts/ 面 + stem 归属)。
    const scripts = join(repoRoot, 'tests', 'fixtures', 'kbengine-demo-assets', 'scripts');
    const entitiesPath = join(scripts, 'entities.xml');
    const avatarDefPath = join(scripts, 'entity_defs', 'Avatar.def');
    const avatarPyPath = join(scripts, 'base', 'Avatar.py');
    await gate!.mirrorDocument(entitiesPath, 'xml', 1, readFileSync(entitiesPath, 'utf8'));
    await gate!.mirrorDocument(avatarDefPath, 'kbengine-def', 1, readFileSync(avatarDefPath, 'utf8'));
    // Module split (2026-11-29): the entity's combat properties now live in
    // interfaces/Combat.def and merge back through <Interfaces>; mirror it
    // so the Rust self-member chain can see them (engine loadInterfaces).
    const interfacesDir = join(scripts, 'entity_defs', 'interfaces');
    for (const face of ['Combat', 'Cultivation', 'Equip', 'Social']) {
      const ifacePath = join(interfacesDir, `${face}.def`);
      await gate!.mirrorDocument(ifacePath, 'kbengine-def', 1, readFileSync(ifacePath, 'utf8'));
    }
    const pyText = 'import KBEngine\n\n\nclass Avatar:\n\tdef onTick(self):\n\t\tself.\n';
    const pyDocument = {
      uri: { fsPath: avatarPyPath },
      languageId: 'python',
      version: 1,
      getText: () => pyText
    };
    // 行 6(1 基)= `\t\tself.`,character 7 = 行尾全量点。
    const report = await serveCompletionFromRust(pyDocument as never, {
      line: 5,
      character: 7
    } as never);
    expect(report).not.toBeNull();
    const labels = report!.items.map(item => item.label);
    // def 声明属性(name/level/hp/experience)+ 方法分面(onAvatarDead 等
    // base 面)全量出项;detail=类型(def <Type> 首文本)。
    expect(labels).toEqual(expect.arrayContaining(['name', 'level', 'hp', 'experience']));
    expect(labels).toContain('onAvatarDead');
    const nameItem = report!.items.find(item => item.label === 'name');
    expect(nameItem!.detail).toBe('STRING');
    expect(nameItem!.kind).toBe(10);
    // 方法条目 kind=2(method)。
    const methodItem = report!.items.find(item => item.label === 'onAvatarDead');
    expect(methodItem!.kind).toBe(2);

    // RUST-135:resolve 延迟补详情——hp 条目经 serve 面(与 provider 同口)
    // 回传 completionItem/resolve,文档面(类型 + 来源 def 路径)由语料复算;
    // data 往返载荷原样保留。
    const hp = report!.items.find(item => item.label === 'hp');
    expect(hp!.data).toBeTruthy();
    expect(hp!.sortText).toBe(String(report!.items.indexOf(hp!)).padStart(4, '0'));
    expect(hp!.filterText).toBe('hp');
    const resolved = await serveCompletionResolveFromRust({
      label: hp!.label,
      detail: hp!.detail,
      data: hp!.data
    });
    expect(resolved).not.toBeNull();
    const doc = resolved!.documentation?.value ?? '';
    expect(doc).toContain('**hp**');
    expect(doc).toContain('`UINT32`');
    // hp moved to interfaces/Combat.def in the module split: the resolve
    // doc must cite the new source file.
    expect(doc).toContain('entity_defs/interfaces/Combat.def');
  }, 20_000);
});
