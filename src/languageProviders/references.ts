// KODE-ARCH-001 pure-move split from src/languageProviders.ts (zero behavior change).
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { readFileSyncUtf8Recorded } from '../backend/fileReadMetrics';
import { parsePythonFile, isPythonCodePosition } from '../backend/pythonClassIndex';
import { DefElementNode, getLineNumberAt } from '../backend/defParser';
import { EntityMappingManager, EntityMethodSection } from '../entityMapping';
import { provideTypesXmlReferences } from '../typesXmlReferences';
import { provideAliasXmlReferences } from './aliasAssist';
import { provideDefSymbolReferences } from '../defSymbolReferences';
import { looksLikeEntityName } from './navigation';
import { PYTHON_RECEIVER_BY_SECTION, getPythonReceiverCallAtPosition, getPythonSelfAccessAtPosition } from '../backend/pythonLanguageUtils';
import type { PythonReceiverCall } from '../backend/pythonLanguageUtils';
import { GlobalDataDictIndex, isKeyInsideLineComment } from '../globalDataIndex';
import { DEF_SYMBOL_SECTIONS, METHOD_SECTIONS, elementFullRange, elementTagRange, getLanguageFeatureConfig, parseDefAst, toSectionName } from './shared';
import { findDefSymbolInfo, lspFaceToVscodeLocation } from './navigation';
import { resolveDataDictSitesAtPosition, resolveSpaceDataSitesAtPosition } from './pythonDefinition';
import { isSpaceDataIndexEnabled } from '../spaceDataIndex';
import { createSelectionRange } from './callHierarchy';
import { cellScriptRoleAndEntity, collectCellDataDefUniverseWithCategory, fetchCellDataKeys } from '../backend/cellDataCompletion';
import { cellDataKeyAccessAtPosition, isCellDataKeyInsideLineComment, scanCellDataKeyAccesses } from '../backend/cellDataKeyAccess';
import { findEntityScriptFile, findDefinitionFileByCategory } from '../definitionWorkspace';
import { buildDefProcessBreadcrumb } from '../backend/processOwnershipLens';
import { serveDocumentSymbolsFromRust, serveReferencesFromRust, serveWorkspaceSymbolsFromRust } from '../backend/kodeCoreShadowFaces';
import type { LspDocumentSymbolFace, ReferencesServeFace } from '../backend/kodeCoreShadowFaces';

/**
 * Rust 段符号 kind 字符串面 → vscode.SymbolKind(投影细节,协议数值映射)。
 * 惰性函数而非模块级查表:模块作用域不得触碰 vscode API(UMD 运行时
 * require 泄漏,bundle 装载即红)。
 */
function symbolKindByName(kind: LspDocumentSymbolFace['kind']): vscode.SymbolKind {
  switch (kind) {
    case 'Struct':
      return vscode.SymbolKind.Struct;
    case 'Class':
      return vscode.SymbolKind.Class;
    case 'Field':
      return vscode.SymbolKind.Field;
    default:
      return vscode.SymbolKind.Method;
  }
}
/**
 * IDE-NAV-001:def 原生引用查询入口(Shift+F12)。引用结果复用统一符号
 * 身份——与调用层级 prepare 完全同链(findDefSymbolInfo →
 * resolveDefinitionSymbolAtPosition → resolveMethodImplementationByIdentity),
 * 解析到 python 实现后经 getIncomingPythonMethodCalls 出调用点,不另起
 * 名字搜索。本批收方法段;属性 self 访问(NAV-002)与 receiver RPC
 * (NAV-003)在引用收录面上后续批扩展。
 */
/**
 * RUST-138 批 3 接线,批 4 切语义过滤面:语料引用位面 Rust 服务壳(types.xml
 * 面 + def 语料面两处消费)。应答三态,消费点据此分岔:
 * locations(Rust 权威命中)→ vscode.Location 列表(uri 规范路径,零宽站点位);
 * none(Rust 权威 null:符号不可解析/站点全被语义过滤)→ 如实 null,**不回**
 * TS 既有实现——TS 兜底会补回同名语法站点(Shadow/Dangling),正是批 4 拍板
 * 「先切 Rust,测试发现问题」要消灭的噪声(2026-11-21);
 * unavailable(非服务轨道/非语料文档/预算超时/取消/失败/畸形)→ 回 TS 既有实现。
 * 取消探测走 token(预算壳内 50ms 轮询)。
 */
async function rustReferenceLocations(
  document: vscode.TextDocument,
  position: vscode.Position,
  includeDeclaration: boolean,
  token?: vscode.CancellationToken
): Promise<ReferencesServeFace> {
  return serveReferencesFromRust(
    document,
    { line: position.line, character: position.character },
    includeDeclaration,
    () => token?.isCancellationRequested === true
  );
}

/** Rust 权威命中面 → vscode.Location[];两权威空态返回 null 表示「无引用位」 */
function authoritativeLocations(face: ReferencesServeFace): vscode.Location[] | null {
  return face.kind === 'locations' ? face.locations.map(lspFaceToVscodeLocation) : null;
}

export class KBEngineReferencesProvider implements vscode.ReferenceProvider {
  constructor(
    private entityMappingManager: EntityMappingManager,
    // GLOBDATA-001:数据字典键索引(单例);python 文档分支查同键族全量写+读点
    private dataDictIndex?: GlobalDataDictIndex
  ) {}

  async provideReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.ReferenceContext,
    token?: vscode.CancellationToken
  ): Promise<vscode.Location[] | null> {
    if (token?.isCancellationRequested) { return null; }
    // GLOBDATA-001:python 文档——落点在数据字典键表达式上时,返回同键族
    // 全部写+读点(含自身);不在键上或索引未装配交回 null(无 .def 面)。
    if (document.languageId === 'python' || document.fileName.toLowerCase().endsWith('.py')) {
      const hit = await resolveDataDictSitesAtPosition(this.dataDictIndex, document, position, token);
      if (hit && !isKeyInsideLineComment(document.lineAt(position.line).text, hit.access.keyStart)) {
        return hit.sites.map(site =>
          new vscode.Location(
            vscode.Uri.file(site.file),
            new vscode.Position(site.line, site.keyStart)
          ));
      }
      // KSEM-DATA-06:spaceData 键 Shift+F12 → 同 (spaceID, key) 族全部站点
      // (set/get/del,含自身)。词法掩码在纯核内已剔注释/字符串伪调用;
      // 动态 spaceID/非字面量键不建族不列(动态空间不合并)。
      if (isSpaceDataIndexEnabled()) {
        const spaceHit = await resolveSpaceDataSitesAtPosition(document, position, token);
        if (spaceHit) {
          return spaceHit.sites.map(site =>
            new vscode.Location(
              vscode.Uri.file(site.file),
              new vscode.Position(site.line, site.keyStart)
            ));
        }
      }
      // KSEM-CELL-05:cellData 字符串键 Shift+F12 → 当前实体脚本(cell/base
      // 面)内同键全部字面量访问点(含自身)。实体身份隔离:仅扫当前实体
      // 自身脚本,不跨实体/不混入无关实体;未知键(键宇宙无此键)→ 交回
      // 下方属性链(如实,不伪造声明);内建键是引擎自塞面,脚本内同键
      // 访问仍可列出(引用面如实)。
      const cellRefLine = document.lineAt(position.line).text;
      const cellRefHit = cellDataKeyAccessAtPosition(cellRefLine, position.character);
      if (cellRefHit && !isCellDataKeyInsideLineComment(cellRefLine, cellRefHit.keyStart)) {
        const cellRole = cellScriptRoleAndEntity(document.fileName);
        if (cellRole) {
          const cellDefs = collectCellDataDefUniverseWithCategory(cellRole.entity, (name, category) => {
            const filePath = findDefinitionFileByCategory(name, category, document);
            if (!filePath) {
              return null;
            }
            try {
              // 走共享原文缓存记账入口(2026-11-24 缓存收口批):cellData def 全集与 types.xml/定义链共享原文
              return readFileSyncUtf8Recorded(filePath);
            } catch {
              return null; // 读失败 = 缺席贡献,不猜
            }
          });
          const cellKeys = await fetchCellDataKeys(cellRole.entity, cellDefs);
          if (token?.isCancellationRequested) {
            return null;
          }
          if (cellKeys && cellKeys.some(entry => entry.key === cellRefHit.key)) {
            const scriptPath = findEntityScriptFile(cellRole.entity, cellRole.role, document);
            if (scriptPath) {
              const sameFile = path.resolve(scriptPath) === path.resolve(document.fileName);
              let scriptText: string | null;
              if (sameFile) {
                scriptText = document.getText();
              } else {
                try {
                  scriptText = readFileSyncUtf8Recorded(scriptPath);
                } catch {
                  scriptText = null;
                }
              }
              if (scriptText !== null) {
                const sites = scanCellDataKeyAccesses(scriptText);
                return sites
                  .filter(site => site.key === cellRefHit.key)
                  .map(site =>
                    new vscode.Location(
                      vscode.Uri.file(scriptPath),
                      new vscode.Position(site.line, site.keyStart)
                    ));
              }
            }
          }
        }
      }
      // IDE-REF-003: references on self.<seg>.<rpc>( call sites (Shift+F12 /
      // Shift+Alt+F12) — same contract as the F12 layer-0 receiver-section gate:
      // resolve the matching section's def declaration plus every provable
      // same-segment call site inside the owner-registered files; section gate
      // off or def unresolved -> fall through to the property chain below.
      if (getLanguageFeatureConfig().entityReceiverSections) {
        const receiverCall = getPythonReceiverCallAtPosition(
          document.lineAt(position.line).text,
          position.character
        );
        if (receiverCall) {
          return this.providePythonReceiverCallReferences(
            document,
            position,
            receiverCall,
            context.includeDeclaration === true,
            token
          );
        }
      }
      // 2026-11-04 用户反馈:py 侧 self.<属性> 的 Shift+F12(含 Shift+Alt+F12,
      // 同一 ReferenceProvider)此前无条件 null——补 def 声明 + py 使用处;
      // 非 self 属性访问/未解析到 def 归属时如实 null(调用方约定)。
      return this.providePythonPropertyReferences(
        document,
        position,
        context.includeDeclaration === true,
        token
      );
    }
    // IDE-NAV-017:types.xml 符号引用查询(Shift+F12)——光标在类型符号上时
    // 返回工作区 .def/<Type>/<Arg>/<of> 值使用处与 types.xml 内引用位;
    // 不在类型符号上/空结果如实 null(调用方约定)。
    if (document.fileName.endsWith('types.xml')) {
      const rustFace = await rustReferenceLocations(
        document,
        position,
        context.includeDeclaration === true,
        token
      );
      const rustLocations = authoritativeLocations(rustFace);
      if (rustLocations !== null) {
        return rustLocations;
      }
      // RUST-138 批 4:Rust 权威 null(符号不可解析/站点全被语义过滤)不回 TS
      // 补回同名语法站点——Shadow/Dangling 不再出列(2026-11-21 用户拍板)。
      if (rustFace.kind === 'none') {
        return null;
      }
      return provideTypesXmlReferences(document, position, token);
    }
    // IDE-REF-005: references on an entities.xml entity registration name —
    // the resolved same-assets-root registration face (def declaration +
    // registered owner scripts); unresolved names return null honestly and a
    // cross-root same-name registration never substitutes.
    if (document.fileName.endsWith('entities.xml')) {
      const range = document.getWordRangeAtPosition(position, /\w+/);
      if (!range) {
        return null;
      }
      return this.provideEntitiesXmlReferences(
        document, position, document.getText(range), context.includeDeclaration === true
      );
    }
    // IDE-REF-006: references on an alias.xml alias declaration name — use
    // sites bound to that declaration (later same-file entry targets + the
    // same-assets-root def <Type>/<Arg>/<of> value sites); cross-root
    // same-name aliases never mix in.
    if (document.fileName.endsWith('alias.xml')) {
      return provideAliasXmlReferences(
        document, position, context.includeDeclaration === true, token
      );
    }
    if (
      document.languageId !== 'kbengine-def' &&
      !document.fileName.toLowerCase().endsWith('.def')
    ) {
      return null;
    }
    const range = document.getWordRangeAtPosition(position, /\w+/);
    if (!range) {
      return null;
    }
    const word = document.getText(range);
    const symbolInfo = findDefSymbolInfo(document, position, word);
    if (!symbolInfo) {
      // IDE-NAV-018:类型名/实体名/接口名不在 Properties/方法段,findDefSymbolInfo
      // 不识别(返回 null)——RUST-138 批 3:先试 Rust 语料引用位面(Type/
      // Parent/Interface 三类目标),批 4 切语义过滤面后三态:权威命中即用、权威
      // null(null 不回 TS——TS 兜底会补回 Shadow/Dangling 同名语法站点,2026-11-21
      // 用户拍板不再补)、不可用回 defSymbolReferences 既有链。
      const rustFace = await rustReferenceLocations(
        document,
        position,
        context.includeDeclaration === true,
        token
      );
      const rustLocations = authoritativeLocations(rustFace);
      if (rustLocations !== null) {
        return rustLocations;
      }
      // RUST-138 批 4 修订(2026-11-27 真机回归:def 语料语义面恒 none 的词被
      // 截胡):Rust 语料面只覆盖 Type/Parent/Interface 三类目标;Components/
      // DetailLevels 等其他段符号 findDefSymbolInfo 不识别 → 落进本分支,而
      // rust 面对它们恒 none——「面外」被误当成「权威无引用」,TS 既有链
      // (defSymbolReferences 对别名/组件等自有覆盖)被整体短路 = def 索引
      // 「坏」的真机观感。修:none 只对三类目标才是权威空;面外词回 TS 链,
      // 由 TS 自行如实判空(2026-11-21 拍板的「不补同名语法站点」仍成立:
      // defSymbolReferences 内部本就不产同名语法站点,Shadow/Dangling 不回流)。
      if (rustFace.kind === 'none' && looksLikeEntityName(word)) {
        return null;
      }
      return provideDefSymbolReferences(
        document,
        position,
        context.includeDeclaration === true,
        token
      );
    }
    // 引用 API 补项:includeDeclaration 支配「是否把精确声明(def 内该符号的
    // 名字范围)计入结果」——true 时前置声明,false 时不含;实现(Python def)
    // 与调用点都不当声明。声明在 def 文档,引用位在 .py,天然不重复。
    const declarationLocation = new vscode.Location(document.uri, range);
    const includeDeclaration = context.includeDeclaration === true;
    // IDE-NAV-002:属性段 self 访问——归属由 owner 注册面决定
    // (getIncomingPythonPropertyAccesses 只扫本 def 的 owner 文件),
    // 无关实体同名属性不进来;方法调用不带括号断言,不混入。
    if (symbolInfo.section === 'Properties') {
      const accesses = await this.entityMappingManager.getIncomingPythonPropertyAccesses(
        document.fileName,
        symbolInfo.symbolNode.name,
        token
      );
      if (token?.isCancellationRequested) {
        return null;
      }
      // IDE-REF-004: foreign resolved-receiver accesses join the result — only
      // annotation-provable receivers (typed param/variable naming this def's
      // entity, same assets root); unknown receivers and unrelated same-name
      // properties never enter the deterministic result.
      const foreign = await this.entityMappingManager.getIncomingPythonResolvedReceiverAccesses(
        document.fileName,
        symbolInfo.symbolNode.name,
        token
      );
      if (token?.isCancellationRequested) {
        return null;
      }
      const seen = new Set<string>();
      const locations: vscode.Location[] = [];
      for (const access of [...accesses, ...foreign]) {
        const key = `${access.filePath}\u0000${access.line}\u0000${access.character}`;
        if (seen.has(key)) { continue; }
        seen.add(key);
        locations.push(new vscode.Location(
          vscode.Uri.file(access.filePath),
          createSelectionRange(access.line, access.character, symbolInfo.symbolNode.name)
        ));
      }
      return includeDeclaration ? [declarationLocation, ...locations] : locations;
    }
    if (!METHOD_SECTIONS.has(symbolInfo.section)) {
      return null;
    }
    const ast = parseDefAst(document);
    if (!ast) {
      return null;
    }
    const identity = await this.entityMappingManager.resolveDefinitionSymbolAtPosition(
      document.fileName,
      getLineNumberAt(ast, symbolInfo.symbolNode.tagStart),
      symbolInfo.symbolNode.name,
      symbolInfo.section as EntityMethodSection
    );
    if (!identity || token?.isCancellationRequested) {
      return null;
    }
    const implementation =
      await this.entityMappingManager.resolveMethodImplementationByIdentity(identity);
    if (token?.isCancellationRequested) {
      return null;
    }
    // IDE-NAV-003:receiver RPC 调用按段收录——CellMethods 配 self.cell.X(、
    // BaseMethods 配 self.base.X(、ClientMethods 配 self.client.X(,同名方法
    // 跨段互不串账;纯声明方法(无 python 实现)也有 receiver 引用面。
    const receiver =
      PYTHON_RECEIVER_BY_SECTION[symbolInfo.section as EntityMethodSection];
    const receiverCalls = receiver
      ? await this.entityMappingManager.getIncomingPythonReceiverCalls(
          document.fileName,
          symbolInfo.symbolNode.name,
          receiver,
          token
        )
      : [];
    if (token?.isCancellationRequested) {
      return null;
    }
    const receiverLocations = receiverCalls.map(call =>
      new vscode.Location(
        vscode.Uri.file(call.filePath),
        createSelectionRange(call.line, call.character, symbolInfo.symbolNode.name)
      ));
    if (!implementation) {
      if (receiverLocations.length > 0) {
        return includeDeclaration ? [declarationLocation, ...receiverLocations] : receiverLocations;
      }
      // 无实现且无调用:includeDeclaration=true 时声明本身仍是合法引用位。
      return includeDeclaration ? [declarationLocation] : null;
    }
    const calls = await this.entityMappingManager.getIncomingPythonMethodCalls(
      implementation.filePath,
      symbolInfo.symbolNode.name,
      token
    );
    if (token?.isCancellationRequested) {
      return null;
    }
    const locations = [
      ...calls.map(call =>
        new vscode.Location(
          vscode.Uri.file(call.caller.filePath),
          createSelectionRange(call.callLine, call.callCharacter, symbolInfo.symbolNode.name)
        )),
      ...receiverLocations
    ];
    return includeDeclaration ? [declarationLocation, ...locations] : locations;
  }

  /**
   * IDE-REF-003: references on a Python receiver RPC call site. With the cursor
   * on the method-name segment of self.cell.X( / self.base.X( / self.client.X(,
   * resolve the matching section's def declaration through the same probe order
   * as the F12 layer-0 gate (class-level probe, then file-level); call sites
   * reuse getIncomingPythonReceiverCalls (owner-registration scope + receiver
   * segment double gate: non-call forms without parens are excluded, same-name
   * calls on other segments or other entities never cross accounts). Def
   * unresolved -> null (caller falls back to the property chain, which returns
   * null for dotted paths all the same).
   */
  private async providePythonReceiverCallReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    receiverCall: PythonReceiverCall,
    includeDeclaration: boolean,
    token?: vscode.CancellationToken
  ): Promise<vscode.Location[] | null> {
    if (token?.isCancellationRequested) { return null; }
    const probes: Array<() => Promise<{ defFile: string; line: number } | null>> = [];
    const enclosing = enclosingPythonClassAt(document, position.line);
    if (enclosing) {
      probes.push(() =>
        this.entityMappingManager.resolveMethodDefinitionForClass(
          enclosing,
          receiverCall.methodName,
          receiverCall.section,
          document.fileName
        ));
    }
    probes.push(() =>
      this.entityMappingManager.resolveMethodDefinition(
        document.fileName,
        receiverCall.methodName,
        receiverCall.section
      ));
    let hit: { defFile: string; line: number } | null = null;
    for (const probe of probes) {
      try {
        hit = await probe();
      } catch {
        hit = null;
      }
      if (hit || token?.isCancellationRequested) { break; }
    }
    if (!hit || token?.isCancellationRequested) { return null; }
    const calls = await this.entityMappingManager.getIncomingPythonReceiverCalls(
      hit.defFile,
      receiverCall.methodName,
      receiverCall.receiver,
      token
    );
    if (token?.isCancellationRequested) { return null; }
    const locations = calls.map(call => new vscode.Location(
      vscode.Uri.file(call.filePath),
      createSelectionRange(call.line, call.character, receiverCall.methodName)
    ));
    if (includeDeclaration) {
      locations.unshift(
        new vscode.Location(vscode.Uri.file(hit.defFile), new vscode.Position(hit.line - 1, 0))
      );
    }
    return locations;
  }

  /**
   * IDE-REF-005: entities.xml entity-name references. The resolved
   * registration (same assets root only) supplies the def declaration and the
   * registered owner script files; includeDeclaration prepends the cursor
   * document's registration-name range. Unresolved name -> honest null.
   */
  private async provideEntitiesXmlReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    entityName: string,
    includeDeclaration: boolean
  ): Promise<vscode.Location[] | null> {
    const registration = await this.entityMappingManager.getResolvedEntityRegistration(
      document.fileName,
      entityName
    );
    if (!registration) { return null; }
    const locations: vscode.Location[] = [];
    if (includeDeclaration) {
      const range = document.getWordRangeAtPosition(position, /\w+/);
      if (range) {
        locations.push(new vscode.Location(document.uri, range));
      }
    }
    locations.push(
      new vscode.Location(
        vscode.Uri.file(registration.defFile),
        new vscode.Position(0, 0)
      )
    );
    for (const pythonFile of registration.pythonFiles) {
      locations.push(
        new vscode.Location(vscode.Uri.file(pythonFile), new vscode.Position(0, 0))
      );
    }
    return locations;
  }

  /**
   * 2026-11-04 用户反馈:py 侧 self.<属性> 的引用收录(Shift+F12 / Shift+Alt+F12,
   * 同一 ReferenceProvider)。光标落在简单 self.<prop>(单段)上时,按 F12 层1
   * 同口径探针解析属性归属(对象级→文件级),命中后返回 def 属性声明行
   * (includeDeclaration)与 owner 文件里全部 self.<prop> 使用处;不在 self 属性
   * 访问上/未解析到归属 → 如实 null(调用方约定)。
   */
  private async providePythonPropertyReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    includeDeclaration: boolean,
    token?: vscode.CancellationToken
  ): Promise<vscode.Location[] | null> {
    if (token?.isCancellationRequested) { return null; }
    // 与 F12 层同口径:注释/字符串里的伪 self 访问不作属性引用(4546 守卫)
    if (!isPythonCodePosition(document.getText(), position.line, position.character)) { return null; }
    const access = getPythonSelfAccessAtPosition(
      document.lineAt(position.line).text,
      position.character
    );
    if (!access) { return null; }
    // 只认简单 self.<prop>(单段);接收者段(self.cell.x 等)交回方法/接收者面
    if (access.fullPath.includes('.')) { return null; }
    // 对象级(类粒度)探针优先,文件级兜底(与 F12 层1 同口径)。
    let hit: { defFile: string; line: number } | null = null;
    const enclosing = enclosingPythonClassAt(document, position.line);
    if (enclosing) {
      try {
        hit = await this.entityMappingManager.resolvePropertyDefinitionForClass(
          enclosing,
          access.fullPath,
          access.rootSymbol,
          document.fileName
        );
      } catch {
        hit = null;
      }
    }
    if (!hit) {
      try {
        hit = await this.entityMappingManager.resolvePropertyDefinition(
          document.fileName,
          access.fullPath,
          access.rootSymbol
        );
      } catch {
        return null;
      }
    }
    if (!hit || token?.isCancellationRequested) { return null; }
    const accesses = await this.entityMappingManager.getIncomingPythonPropertyAccesses(
      hit.defFile,
      access.currentSymbol,
      token
    );
    if (token?.isCancellationRequested) { return null; }
    const locations = accesses.map(accessSite =>
      new vscode.Location(
        vscode.Uri.file(accessSite.filePath),
        createSelectionRange(accessSite.line, accessSite.character, access.currentSymbol)
      ));
    if (includeDeclaration) {
      locations.unshift(
        new vscode.Location(vscode.Uri.file(hit.defFile), new vscode.Position(hit.line - 1, 0))
      );
    }
    return locations.length ? locations : null;
  }
}

/** 光标所在最内层 Python 类名(供对象级探针);解析失败 → undefined */
export function enclosingPythonClassAt(document: vscode.TextDocument, line: number): string | undefined {
  try {
    const parsed = parsePythonFile(document.getText(), document.fileName);
    return parsed.classes
      .filter(cls => line >= cls.startLine && line < cls.endLine)
      .sort((left, right) => right.startLine - left.startLine)[0]?.name;
  } catch {
    return undefined;
  }
}

/**
 * IDE-NAV-005:def 文档符号(Outline):Properties/三方法段作容器
 * (Properties=Struct,方法段=Class),段内声明作子符号(属性=Field,方法=
 * Method)。精确范围:range=元素全跨度(开标签到闭标签,selfClosing 到开
 * 标签尾),selectionRange=名字所在开标签跨度(⊆ range);只出在场段,
 * 非符号段(Parent/Interfaces/Components/Volatile)不进 Outline。
 *
 * PROC-BREADCRUMB-001(2026-11-18):方法段在场时头部插合成根节点
 * 「实体名 · 进程段全列」(Namespace,锚定段带▸排首位),原段符号收编为
 * 其 children 之后的子树(Outline/面包屑单源同现);children 前缀=非锚定
 * 进程段(Event),锚点=本文件对应 def 区块(跨文件跳转 DocumentSymbol 无
 * command 面的诚实降级),detail 携对端 py 路径与 openCell/openBase 提示。
 */
export class KBEngineDocumentSymbolProvider implements vscode.DocumentSymbolProvider {
  async provideDocumentSymbols(
    document: vscode.TextDocument,
    token?: vscode.CancellationToken
  ): Promise<vscode.DocumentSymbol[] | null> {
    const ast = parseDefAst(document);
    if (!ast || !ast.root) {
      return null;
    }
    // RUST-139 批 3 接线:段符号面先走 Rust(kode-server
    // textDocument/documentSymbol);命中即用,未命中(null=非服务轨道/文档
    // 未入库/解析无根/任何失败)回 TS 既有逐点实现(同构口径)。面包屑合成根
    // 仍是 TS 投影层职责(Rust 面恒不含合成根)。
    const rustSections = await serveDocumentSymbolsFromRust(
      document,
      () => token?.isCancellationRequested === true
    );
    const { symbols, methodSections } =
      rustSections !== null
        ? rustSectionSymbols(document, rustSections)
        : tsSectionSymbols(document, ast.root);
    const breadcrumb = buildDefProcessBreadcrumb(
      document.fileName,
      methodSections,
      candidate => fs.existsSync(candidate)
    );
    if (!breadcrumb) {
      return symbols;
    }
    const fileHead = new vscode.Range(new vscode.Position(0, 0), new vscode.Position(0, 0));
    // 全文档 range 经 positionAt 换算(真 API 与测试替身同面;lineCount 替身缺)
    const fullDocument = new vscode.Range(
      new vscode.Position(0, 0),
      document.positionAt(document.getText().length)
    );
    const root = new vscode.DocumentSymbol(
      breadcrumb.name,
      `进程段全列:${breadcrumb.processes.join(' · ')}(▸=锚定段=文档序首段)。
子节点=非锚定进程段:点击跳本文件对应区块;对端实现文件与 base↔cell 快捷
键切换(ctrl+alt+shift+b/c=kbengine.processOwnership.openCell/openBase)见各子节点 detail。`,
      vscode.SymbolKind.Namespace,
      fullDocument,
      fileHead
    );
    root.children = [
      ...breadcrumb.children.map(child => {
        const anchorRange = child.anchor
          ? new vscode.Range(
              new vscode.Position(child.anchor.startLine, 0),
              new vscode.Position(child.anchor.endLine, 0)
            )
          : fullDocument;
        return new vscode.DocumentSymbol(
          child.process,
          child.section
            ? `${child.process} 段区块在本文件(${child.section});对端实现:${
                child.siblingPath ?? '未找到同名 py 文件'
              };base↔cell 可用快捷键 ctrl+alt+shift+b/c 切换`
            : child.siblingPath ?? '',
          vscode.SymbolKind.Event,
          anchorRange,
          anchorRange
        );
      }),
      ...symbols
    ];
    return [root];
  }
}

/** 段符号装配产物:Outline 段符号 + 方法段跨度账(面包屑用) */
interface DefSectionSymbols {
  symbols: vscode.DocumentSymbol[];
  methodSections: Array<{ section: string; startLine: number; endLine: number }>;
}

/** TS 逐点实现:ast 段容器 + 段内直接成员(IDE-NAV-005 原口径) */
function tsSectionSymbols(document: vscode.TextDocument, root: DefElementNode): DefSectionSymbols {
  const symbols: vscode.DocumentSymbol[] = [];
  const methodSections: DefSectionSymbols['methodSections'] = [];
  for (const child of root.children) {
    if (child.kind !== 'element') {
      continue;
    }
    const sectionName = toSectionName(child.name);
    if (!sectionName || !DEF_SYMBOL_SECTIONS.has(sectionName)) {
      continue;
    }
    const isProperties = sectionName === 'Properties';
    const fullRange = elementFullRange(document, child);
    if (!isProperties) {
      methodSections.push({
        section: sectionName,
        startLine: fullRange.start.line,
        endLine: fullRange.end.line
      });
    }
    const sectionSymbol = new vscode.DocumentSymbol(
      sectionName,
      '',
      isProperties ? vscode.SymbolKind.Struct : vscode.SymbolKind.Class,
      fullRange,
      elementTagRange(document, child)
    );
    sectionSymbol.children = child.children
      .filter((member): member is DefElementNode => member.kind === 'element')
      .map(member => new vscode.DocumentSymbol(
        member.name,
        '',
        isProperties ? vscode.SymbolKind.Field : vscode.SymbolKind.Method,
        elementFullRange(document, member),
        elementTagRange(document, member)
      ));
    symbols.push(sectionSymbol);
  }
  return { symbols, methodSections };
}

/** LSP 位置面 → vscode.Position(Rust 列域 = UTF-16 code unit,与 positionAt 同语义) */
function toPosition(position: { line: number; character: number }): vscode.Position {
  return new vscode.Position(position.line, position.character);
}

/** Rust 段符号面投影:kind 字符串 → vscode.SymbolKind,区间逐面透传 */
function rustSectionSymbols(
  document: vscode.TextDocument,
  faces: LspDocumentSymbolFace[]
): DefSectionSymbols {
  const toSymbol = (face: LspDocumentSymbolFace): vscode.DocumentSymbol =>
    new vscode.DocumentSymbol(
      face.name,
      face.detail,
      symbolKindByName(face.kind),
      new vscode.Range(toPosition(face.range.start), toPosition(face.range.end)),
      new vscode.Range(toPosition(face.selectionRange.start), toPosition(face.selectionRange.end))
    );
  const symbols = faces.map(face => {
    const symbol = toSymbol(face);
    symbol.children = face.children.map(toSymbol);
    return symbol;
  });
  // 方法段 = Class 容器(Properties 恒 Struct,四段面里二者互斥)。
  const methodSections = symbols
    .filter(symbol => symbol.kind === vscode.SymbolKind.Class)
    .map(symbol => ({
      section: symbol.name,
      startLine: symbol.range.start.line,
      endLine: symbol.range.end.line
    }));
  return { symbols, methodSections };
}

/**
 * IDE-NAV-006:根范围工作区符号查询(Ctrl+T)——已索引 def 符号按名称前缀
 * 查询,manager.searchDefSymbolsByPrefix 只读内存索引,查询面不触发全仓
 * 扫描;containerName 带 root/段信息(方法=`root · 段`,属性=root),
 * location 指向 def 声明行。
 */
export class KBEngineWorkspaceSymbolProvider implements vscode.WorkspaceSymbolProvider {
  constructor(private entityMappingManager: EntityMappingManager) {}

  async provideWorkspaceSymbols(
    query: string,
    token?: vscode.CancellationToken
  ): Promise<vscode.SymbolInformation[] | null> {
    if (token?.isCancellationRequested) {
      return null;
    }
    // RUST-139 批 4:检索决策面 rust 服务优先(语料 entity 类 def root 集 +
    // effective 折叠闭包 + 组件槽独立面,rootName→symbolName→line 三键排序);
    // 无门/门关/取消/应答畸形/serve 抛错 → null 回 TS searchDefSymbolsByPrefix
    // 既有链(不部分采用),空集 {symbols:[]} 是合法应答照用。
    // vscode.SymbolInformation/Location/Position 构造留本侧薄壳。
    const rustHits = await serveWorkspaceSymbolsFromRust(
      query,
      () => token?.isCancellationRequested === true
    );
    if (rustHits) {
      if (token?.isCancellationRequested) {
        return null;
      }
      return rustHits.map(hit => new vscode.SymbolInformation(
        hit.symbolName,
        hit.kind === 'property' ? vscode.SymbolKind.Field : vscode.SymbolKind.Method,
        hit.section ? `${hit.rootName} · ${hit.section}` : hit.rootName,
        new vscode.Location(
          vscode.Uri.file(hit.defFile),
          new vscode.Position(Math.max(0, hit.line - 1), 0)
        )
      ));
    }
    const hits = this.entityMappingManager.searchDefSymbolsByPrefix(query, token);
    if (token?.isCancellationRequested) {
      return null;
    }
    return hits.map(hit => new vscode.SymbolInformation(
      hit.symbolName,
      hit.kind === 'property' ? vscode.SymbolKind.Field : vscode.SymbolKind.Method,
      hit.section ? `${hit.rootName} · ${hit.section}` : hit.rootName,
      new vscode.Location(
        vscode.Uri.file(hit.defFile),
        new vscode.Position(Math.max(0, hit.line - 1), 0)
      )
    ));
  }
}

/**
 * IDE-NAV-007:def 方法到 Python 的实现查询(Go to Implementations)——
 * 统一符号身份链(与引用/调用层级同源:findDefSymbolInfo →
 * resolveDefinitionSymbolAtPosition)后经 listMethodImplementationsByIdentity
 * 出实现列表;属性段与非 def 文档不接管,取消位 null。
 */
export class KBEngineImplementationProvider implements vscode.ImplementationProvider {
  constructor(private entityMappingManager: EntityMappingManager) {}

  async provideImplementation(
    document: vscode.TextDocument,
    position: vscode.Position,
    token?: vscode.CancellationToken
  ): Promise<vscode.Location[] | null> {
    if (token?.isCancellationRequested) { return null; }
    if (
      document.languageId !== 'kbengine-def' &&
      !document.fileName.toLowerCase().endsWith('.def')
    ) {
      return null;
    }
    const range = document.getWordRangeAtPosition(position, /\w+/);
    if (!range) {
      return null;
    }
    const symbolInfo = findDefSymbolInfo(document, position, document.getText(range));
    if (!symbolInfo || !METHOD_SECTIONS.has(symbolInfo.section)) {
      return null;
    }
    const ast = parseDefAst(document);
    if (!ast) {
      return null;
    }
    const identity = await this.entityMappingManager.resolveDefinitionSymbolAtPosition(
      document.fileName,
      getLineNumberAt(ast, symbolInfo.symbolNode.tagStart),
      symbolInfo.symbolNode.name,
      symbolInfo.section as EntityMethodSection
    );
    if (!identity || token?.isCancellationRequested) {
      return null;
    }
    const implementations =
      await this.entityMappingManager.listMethodImplementationsByIdentity(identity, token);
    if (token?.isCancellationRequested) {
      return null;
    }
    return implementations.map(implementation => new vscode.Location(
      vscode.Uri.file(implementation.filePath),
      new vscode.Position(Math.max(0, implementation.line - 1), implementation.character)
    ));
  }
}
