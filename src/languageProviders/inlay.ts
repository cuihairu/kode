// KODE-ARCH-001 pure-move split from src/languageProviders.ts (zero behavior change).
import * as vscode from 'vscode';
import { EntityMappingManager, pythonScriptDomain } from '../entityMapping';
import { l10nText } from '../nlsRuntime';
import { getDocumentLines } from '../backend/documentStore';
import { readFileSyncUtf8Recorded } from '../backend/fileReadMetrics';
import { hasKnownEntityBuiltinPropertyType, resolveEntityComponentFaceFromPath, collectEntityBuiltinPropertyInlayTargets, type EntityComponentFace } from '../backend/entityBuiltinProperties';
import { getLanguageFeatureConfig } from './shared';
import { diffGeneratedStubAnnotations } from '../backend/inferredEnrichment';
import { readGeneratedStub, queryStubView } from '../generatedStubLookup';
import { annotationFromTypeExpression } from '../backend/typeExpressionAnnotation';
import { onDidLoadGeneratedStub } from '../inferPipeline';
import {
  PROPERTY_DIRECTION_DIAGNOSTICS_ENABLED_DEFAULT,
  propertyDirectionShadowHintItemsAsync,
  type PropertyDirectionHit
} from '../backend/propertyDirectionDiagnostics';
import { propertyScanForDocument } from '../backend/propertyDirectionRust';
/**
 * Builtin-property inline type hints (the 2026-10-21 user-order form-upgrade
 * sheet item 3): at each single-segment `self.<builtin property>` access in
 * an entity script, a right-aligned `: <type>` hint (kind=Type) renders after
 * its range; the face decision and hit set share hover's base
 * (resolveEntityComponentFaceFromPath / getEntityComponentFacesForPythonFile /
 * resolveEntityBuiltinPropertyHit). The switch kbengine.python.builtinTypeInlayHints
 * (default on) is double-gated with the master kbengine.entity.builtinProperties;
 * false means no hints; the provider reads the config live each time, taking
 * effect on the next render (inlay has no change event to fire).
 */
export class KBEngineBuiltinTypeInlayHintsProvider implements vscode.InlayHintsProvider {
  constructor(private readonly entityMappingManager?: EntityMappingManager) {}

  async provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    token?: vscode.CancellationToken
  ): Promise<vscode.InlayHint[]> {
    // RUST-149 batch 3: the cancel token runs through (def attribution resolution is an await face); cancel/close stops immediately
    const cancelled = () => !!token?.isCancellationRequested || document.isClosed;
    if (cancelled()) {
      return [];
    }
    const featureConfig = getLanguageFeatureConfig();
    if (!featureConfig.entityBuiltinProperties || !featureConfig.entityBuiltinTypeInlayHints) {
      return [];
    }
    const pathFace = resolveEntityComponentFaceFromPath(document.fileName);
    let defFaces: readonly EntityComponentFace[] | null = null;
    if (!pathFace) {
      if (!this.entityMappingManager) {
        return [];
      }
      try {
        defFaces = await this.entityMappingManager.getEntityComponentFacesForPythonFile(
          document.fileName
        );
      } catch {
        defFaces = null;
      }
      if (cancelled()) {
        return [];
      }
    }
    // PR2 snapshot wiring: the line array goes through documentStore (reused per version; no more splitting the full text each time)
    const lines = getDocumentLines(document);
    return collectEntityBuiltinPropertyInlayTargets(lines, pathFace, defFaces)
      // Inlays are requested by the visible region: access lines outside the viewport emit no hint (batch 154's criteria);
      // an Any slot (unknown) emits no hint at all under the "infer before showing" gate (degrades to no hint)
      .filter(target => hasKnownEntityBuiltinPropertyType(target.property))
      .filter(target => target.line >= range.start.line && target.line <= range.end.line)
      .map(
        target =>
          new vscode.InlayHint(
            new vscode.Position(target.line, target.endCharacter),
            `: ${target.property.type}`,
            vscode.InlayHintKind.Type
          )
      );
  }
}

/** Supply missing annotations from the generated stub at the original source positions. */
export class GeneratedStubTypeInlayHintsProvider implements vscode.InlayHintsProvider {
  readonly onDidChangeInlayHints = onDidLoadGeneratedStub;

  provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    token?: vscode.CancellationToken
  ): vscode.InlayHint[] {
    if (token?.isCancellationRequested || document.isClosed || document.languageId !== 'python') {
      return [];
    }
    const stub = readGeneratedStub(document);
    if (!stub) {
      return [];
    }
    const source = document.getText();
    const sourceLines = source.split(/\r?\n/);
    const query = queryStubView(document, source, stub);
    return diffGeneratedStubAnnotations(source, stub)
      .filter(hint => hint.line >= range.start.line && hint.line <= range.end.line)
      .flatMap(hint => {
        let label = hint.label;
        if (label.startsWith('->')) {
          let symbol: string | undefined;
          for (let line = hint.line; line >= 0 && line >= hint.line - 20; line -= 1) {
            symbol = /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/.exec(sourceLines[line] ?? '')?.[1];
            if (symbol) { break; }
          }
          if (!symbol) { return []; }
          const fact = query(symbol, hint.line);
          const annotation = fact ? annotationFromTypeExpression(fact.type) : null;
          if (!annotation || annotation === 'Any' || annotation === 'Unknown') { return []; }
          label = `-> ${annotation}`;
        }
        return [new vscode.InlayHint(
          new vscode.Position(hint.line, hint.character),
          label,
          vscode.InlayHintKind.Type
        )];
      });
  }
}

/**
 * The cellData copy-property hint (absorbed from the 2026-11-10 user bug
 * report): a base-side self.y = self.cellData["x"] (a value taken in
 * __init__) declares y as a copy of the cell-side def field x — the
 * assignment line and the bare access render faint small text "copy property
 * x: <type> · cell"; at self.cellData["key"], the key's def face renders
 * (key: <type> · cell; when the domain position lacks cell, "not in
 * cellData" is appended). The label shows only the cell face (2026-11-11
 * user order: what the base side reads is the cell-side copy; a raw union is
 * noise); the full domain-position union stays in the hover text.
 * The analysis core shares its source with the direction-violation
 * diagnostics (propertyDirectionDiagnostics; the same pre-parse dedup
 * criteria); the hint flow never underlines (user order "no underline — it
 * easily reads as an error"); color = the theme's inlay color (faint); hints
 * carrying a def location navigate via InlayHintLabelPart.location
 * (Ctrl+click straight to the def declaration line, matching the non-copy
 * hints, per the user order "the copy-property hint is navigation too, kept
 * consistent with non-copy"). The switch kbengine.inlayHints.propertyShadow
 * (default on) is double-gated with the master
 * kbengine.propertyDirectionDiagnostics (analysis off = no hints); the
 * provider reads the config live, effective on the next render.
 */
export class KBEnginePropertyShadowInlayHintsProvider implements vscode.InlayHintsProvider {
  constructor(private readonly entityMappingManager?: EntityMappingManager) {}

  async provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    token?: vscode.CancellationToken
  ): Promise<vscode.InlayHint[]> {
    // RUST-149 batch 3: the cancel token runs through three awaits (the Rust scan bundle / direction scan bundle / per-candidate
    // def lookups); after cancel, no further def-location resolution is issued.
    const cancelled = () => !!token?.isCancellationRequested || document.isClosed;
    if (cancelled()) {
      return [];
    }
    if (document.languageId !== 'python') {
      return [];
    }
    const config = vscode.workspace.getConfiguration('kbengine');
    if (!config.get<boolean>('propertyDirectionDiagnostics', PROPERTY_DIRECTION_DIAGNOSTICS_ENABLED_DEFAULT)) {
      return [];
    }
    if (!config.get<boolean>('inlayHints.propertyShadow', true)) {
      return [];
    }
    const resolve = async (
      propertyPath: string,
      rootSymbol: string
    ): Promise<PropertyDirectionHit | null | undefined> => {
      if (cancelled()) {
        return null;
      }
      if (!this.entityMappingManager) {
        return null;
      }
      try {
        const info = await this.entityMappingManager.resolvePropertyDefinitionInfo(
          document.uri.fsPath,
          propertyPath,
          rootSymbol
        );
        if (cancelled()) {
          return null;
        }
        if (!info) {
          return null;
        }
        return {
          propertyName: info.identity.symbolName,
          domains: info.domains,
          defFile: info.defFile,
          defLine: info.line,
          typeName: info.typeName
        };
      } catch {
        return null;
      }
    };
    const version = document.version;
    const bundle = await propertyScanForDocument(document, 'inlay');
    if (cancelled() || document.version !== version) { return []; }
    const items = await propertyDirectionShadowHintItemsAsync(
      document.getText(),
      document.uri.fsPath,
      resolve,
      true,
      // AUDIT-005 B2 batch 7: the Rust-first three scan bundles (the same verdict core as the diagnostics flow); when bundles are unavailable, fall back to the local scan
      bundle
    );
    if (cancelled()) {
      return [];
    }
    return items
      // Inlays are requested by the visible region: lines outside the viewport emit no hint (batch 154's criteria)
      .filter(item => item.position.line >= range.start.line && item.position.line <= range.end.line)
      .map(item => {
        const hint = new vscode.InlayHint(
          new vscode.Position(item.position.line, item.position.character),
          item.label,
          vscode.InlayHintKind.Type
        );
        hint.tooltip = new vscode.MarkdownString(item.tooltip);
        hint.paddingLeft = true;
        // The navigation face matches the non-copy hints (user order "the copy-property hint is navigation too, kept consistent
        // with non-copy"): the vscode.InlayHint class has no location field; the extension API's navigation idiom
        // is the label part — part.location makes Ctrl+click go straight to the def declaration line.
        if (item.location) {
          const part = new vscode.InlayHintLabelPart(item.label);
          part.location = new vscode.Location(
            vscode.Uri.file(item.location.uri),
            new vscode.Position(item.location.line, 0)
          );
          hint.label = [part];
        }
        return hint;
      });
  }
}

/**
 * Proxy internal-attribute hints (batch item 3, user order 2026-11-11:
 * "proxy's __ACCOUNT_NAME__ __ACCOUNT_PASSWORD__ are not hinted as internal
 * attributes... they should be hinted as internal attributes and jump to the
 * matching pyi"): at each `self.__ACCOUNT_NAME__`/`self.__ACCOUNT_PASSWORD__`
 * access in an entity script, faint small text "internal attribute · Proxy"
 * renders after it; when the project stub pack's KBEngine/Proxy.pyi is on
 * disk, navigation goes out via InlayHintLabelPart.location (Ctrl+click
 * straight to the attribute declaration line, the same idiom as the
 * copy-property hints). The internal attributes are already declared in the
 * template Proxy.pyi (the name table entitydef/common.h:142-143, the
 * injection point server/baseapp/baseapp.cpp:4241-4246); Pylance completion
 * is the stub face's job; this provider adds the on-site "this is an
 * internal attribute" identification and the jump. Line numbers are scanned
 * live from the project copy — the copy is user-modifiable, so pinned line
 * numbers would always drift. Switch kbengine.python.proxyInternalAttrHints
 * (default on); the provider reads the config live, effective on the next
 * render.
 */
export const PROXY_INTERNAL_ATTR_HINTS_SETTING = 'python.proxyInternalAttrHints';
const PROXY_INTERNAL_ATTR_NAMES = ['__ACCOUNT_NAME__', '__ACCOUNT_PASSWORD__'] as const;
export const PROXY_INTERNAL_PYE_FILE_NAME = 'Proxy.pyi';

export interface ProxyInternalAttrHintDeps {
  /** The absolute path of the in-project stub pack's Proxy.pyi; null = the stub was not copied (label only, no navigation) */
  resolveProxyPyiPath: (document: vscode.TextDocument) => string | null;
  /** Reads the project copy (test injection; defaults to the real fs) */
  readFile?: (path: string) => string;
}

export class KBEngineProxyInternalAttrHintsProvider implements vscode.InlayHintsProvider {
  constructor(private readonly deps?: ProxyInternalAttrHintDeps) {}

  async provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    token?: vscode.CancellationToken
  ): Promise<vscode.InlayHint[]> {
    // RUST-149 batch 3: the cancel token's entry gate (this provider has no await face: reading the project copy uses sync
    // fs, so there is no midway interruptible point and no midway check is installed)
    if (!!token?.isCancellationRequested || document.isClosed) {
      return [];
    }
    if (document.languageId !== 'python') {
      return [];
    }
    if (!vscode.workspace.getConfiguration('kbengine').get<boolean>(PROXY_INTERNAL_ATTR_HINTS_SETTING, true)) {
      return [];
    }
    // Hints only inside the demo asset script domains (scripts/base|cell|client|bots); directories are judged by the asset
    // layer; engine process names are not directory names (2026-11-11 user order: the two name layers must never be conflated)
    if (pythonScriptDomain(document.uri.fsPath) === null) {
      return [];
    }
    // Navigation only when the project copy is on disk; the copy is a user-modifiable face, so the declaration line is scanned live — pinning it would drift
    const pyiPath = this.deps?.resolveProxyPyiPath(document) ?? null;
    const declarationLines: Partial<Record<typeof PROXY_INTERNAL_ATTR_NAMES[number], number>> = {};
    if (pyiPath) {
      try {
        // The default seam goes through the shared raw-text cache accounting entry (the 2026-11-24 cache closure batch); injected test seams are unaffected
        // (the cache only shares "what is stored"; it never absorbs "how to read")
        const content = (this.deps?.readFile ?? readFileSyncUtf8Recorded)(pyiPath);
        const lines = content.split('\n');
        for (const attr of PROXY_INTERNAL_ATTR_NAMES) {
          const index = lines.findIndex(line => line.trim() === `${attr}: str`);
          if (index >= 0) {
            declarationLines[attr] = index;
          }
        }
      } catch {
        // Copy unreadable (permissions etc.): the navigation face is absent, the label still renders
      }
    }
    const regex = /\bself\.(__ACCOUNT_NAME__|__ACCOUNT_PASSWORD__)\b/g;
    const text = document.getText();
    const hints: vscode.InlayHint[] = [];
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const attr = match[1] as typeof PROXY_INTERNAL_ATTR_NAMES[number];
      const position = document.positionAt(match.index + match[0].length);
      // Inlays are requested by the visible region: lines outside the viewport emit no hint (the same criteria as the property-shadow hints)
      if (position.line < range.start.line || position.line > range.end.line) {
        continue;
      }
      const part = new vscode.InlayHintLabelPart(`${l10nText('internal attribute')} · Proxy`);
      const declarationLine = declarationLines[attr];
      if (pyiPath && declarationLine !== undefined) {
        part.location = new vscode.Location(
          vscode.Uri.file(pyiPath),
          new vscode.Position(declarationLine, 0)
        );
      }
      part.tooltip = new vscode.MarkdownString(
        '由 baseapp 在登录成功后注入的内部属性,脚本只读,勿赋值。\n' +
        'Internal attribute injected by baseapp on successful login; read-only from scripts.'
      );
      const hint = new vscode.InlayHint(position, [part]);
      hints.push(hint);
    }
    return hints;
  }
}
