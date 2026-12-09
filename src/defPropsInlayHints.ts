import * as vscode from 'vscode';
import type { EntityMappingManager, PropertyDefinitionInfo } from './entityMapping';
import { resolveEntityAnnotationType, getWorkspaceRootForDocument } from './definitionWorkspace';
import { PYTHON_TYPE_STUB_FALLBACK } from './pythonTypeStubs';
import { l10nText } from './nlsRuntime';

// C-22 delivery 3 (def property visualization, the redo): the def-property read-only view inlay (an
// anchor form). Def properties the engine injects before __init__ are invisible in Python source; at the end of the
// user-placed whole-line comment anchor `# kode:props-from-def`, one inlay renders that
// file's owning entity's def root-level property list (name: annotation; segment hover gives the def declaration origin). A pure
// rendering layer: it writes no code and builds no second source of truth — the property's only source of truth is the .def (C-22's principle);
// jumps use the existing property F12's same index, and self.<prop> hover uses the existing
// resolveSelfPropertyAnnotationHover face (hover presentation already exists in this repo; never rebuilt).
//
// The criteria (the honest face):
// - anchor = a whole-line comment (starts with # after trim) containing the exact token `kode:props-from-def`;
//   the same word in an end-of-line comment on a code line/inside strings never triggers;
// - the property face = the owning entity's .def root-level declarations (FIXED_DICT sub-keys (dotted paths) and
//   component-slot members stay out of the overview; each has its own existing inlay/F12 face at access points);
// - no owning entity / no root-level properties / the switch off -> zero inlays, no derivation, no guessing;
// - the annotation chain shares its source with hover/stub (resolveEntityAnnotationType); properties resolving to
//   Any show the name only, without a type — never fabricated.
// The independent switch kbengine.inlayHints.defProps (default on); the provider reads the config live,
// effective on the next render, the same pattern as defParams.

/** The exact marker token inside the anchor comment */
export const DEF_PROPS_ANCHOR_TOKEN = 'kode:props-from-def';

export interface DefPropsAnchorSite {
  /** The anchor comment line (0-based) */
  line: number;
  /** The line text's length (the hint anchors at line end) */
  character: number;
}

/** One inlay segment (a label part): text + hover origin */
export interface DefPropsHintPart {
  text: string;
  tooltip?: string;
}

/** One anchor inlay's pure-data form (the provider layer converts to vscode.InlayHint; tests need no vscode) */
export interface DefPropsHintItem {
  position: { line: number; character: number };
  parts: DefPropsHintPart[];
  kind: 'Type';
}

/**
 * Extracts the comment anchor: only the whole-line comment form (starts with
 * # after trim). A pure function (text in), so tests need no vscode; the
 * same word in an end-of-line comment on a code line/inside string literals
 * never triggers.
 */
export function findDefPropsAnchorSites(text: string): DefPropsAnchorSite[] {
  const lines = text.split(/\r?\n/);
  const sites: DefPropsAnchorSite[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const lineText = lines[index];
    if (!lineText.trim().startsWith('#')) {
      continue;
    }
    if (!lineText.includes(DEF_PROPS_ANCHOR_TOKEN)) {
      continue;
    }
    sites.push({ line: index, character: lineText.length });
  }
  return sites;
}

/** The root-level declaration filter: FIXED_DICT sub-keys (dotted paths) and component-slot members stay out of the overview */
const isRootLevelProperty = (property: PropertyDefinitionInfo): boolean => {
  if (property.identity.componentSlotName) {
    return false;
  }
  const propertyPath = property.identity.propertyPath ?? property.identity.symbolName;
  return !propertyPath.includes('.');
};

/** Segment hover: the declaration origin (file:line) + domain + persistence; without domain/persistence only the origin remains */
const partTooltipOf = (property: PropertyDefinitionInfo): string => {
  const fileName = property.defFile.split(/[\\/]/).pop() ?? property.defFile;
  const details = [`${fileName}:${property.line}`];
  if (property.domains.length > 0) {
    details.push(property.domains.join('/'));
  }
  if (property.persistent) {
    details.push(l10nText('持久化'));
  }
  return details.join(' · ');
};

/**
 * Assembles one anchor's inlay: the header segment `def props (N)` (hover =
 * the read-only view's explanation) + per-property segments `name: annotation`
 * (Any lands on a bare name), segments joined by ` · `. The annotation chain
 * shares its source with hover/stub. Zero root-level properties -> null (no
 * inlay on the anchor line).
 */
export function buildDefPropsInlayItems(
  site: DefPropsAnchorSite,
  properties: readonly PropertyDefinitionInfo[],
  workspaceRoot: string
): DefPropsHintItem | null {
  const rootProperties = properties.filter(isRootLevelProperty);
  if (rootProperties.length === 0) {
    return null;
  }
  const parts: DefPropsHintPart[] = [
    {
      text: l10nText('def 属性({count}) ', { count: rootProperties.length }),
      tooltip: l10nText(
        'def 声明属性只读视图(纯渲染,非代码)。事实源: .def;跳转: 属性上 F12 直达声明行'
      )
    }
  ];
  for (const property of rootProperties) {
    if (parts.length > 1) {
      parts.push({ text: ' · ' });
    }
    const name = property.identity.propertyPath || property.identity.symbolName;
    const annotation = property.runtimeTypeName ?? (property.typeName
      ? resolveEntityAnnotationType(workspaceRoot, property.typeName)
      : PYTHON_TYPE_STUB_FALLBACK);
    parts.push({
      text: annotation === PYTHON_TYPE_STUB_FALLBACK ? name : `${name}: ${annotation}`,
      tooltip: partTooltipOf(property)
    });
  }
  return { position: { line: site.line, character: site.character }, parts, kind: 'Type' };
}

export class DefPropsInlayHintsProvider implements vscode.InlayHintsProvider {
  constructor(private entityMappingManager: EntityMappingManager) {}

  async provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    token?: vscode.CancellationToken
  ): Promise<vscode.InlayHint[]> {
    // RUST-149 batch 3: the cancel token runs through — the def-property-face resolution is the only await; re-check before letting it through
    const cancelled = () => !!token?.isCancellationRequested || document.isClosed;
    if (cancelled() || !vscode.workspace.getConfiguration('kbengine').get<boolean>('inlayHints.defProps', true)) {
      return [];
    }
    let properties: PropertyDefinitionInfo[] | null = null;
    try {
      properties = await this.entityMappingManager.listPropertyDefinitionsForFile(document.fileName);
    } catch {
      properties = null;
    }
    if (cancelled()) {
      return [];
    }
    if (!properties || properties.length === 0) {
      return [];
    }
    const workspaceRoot = getWorkspaceRootForDocument(document) ?? '';
    const text = document.getText();
    const hints: vscode.InlayHint[] = [];
    for (const site of findDefPropsAnchorSites(text)) {
      // Inlays are requested by the visible region: anchor lines outside the viewport emit no hint (batch 154's criteria)
      if (site.line < range.start.line || site.line > range.end.line) {
        continue;
      }
      const item = buildDefPropsInlayItems(site, properties, workspaceRoot);
      if (!item) {
        continue;
      }
      // The label part uses a real vscode.InlayHintLabelPart (segment hover gives the def declaration origin)
      const hint = new vscode.InlayHint(
        new vscode.Position(item.position.line, item.position.character),
        item.parts.map(part => {
          const labelPart = new vscode.InlayHintLabelPart(part.text);
          if (part.tooltip) {
            labelPart.tooltip = new vscode.MarkdownString(part.tooltip);
          }
          return labelPart;
        }),
        vscode.InlayHintKind.Type
      );
      hint.paddingLeft = true;
      hints.push(hint);
    }
    return hints;
  }
}
