import * as vscode from 'vscode';
import type { EntityMappingManager, EntityMethodDefinitionLocation } from './entityMapping';
import { inferMethodSectionFromPythonFile } from './entityMapping';
import { parsePythonFile, pythonCodeLines } from './backend/pythonParser';
import { resolveEntityArgType, resolveEntityAnnotationType, getWorkspaceRootForDocument } from './definitionWorkspace';
import { PYTHON_TYPE_STUB_FALLBACK } from './pythonTypeStubs';

// def function parameter inlays (definition site, user order 2026-10-27 task 2): inside entity script sections
// (ClientMethods/BaseMethods/CellMethods, section judged from the file path, same rule as
// inferMethodSectionFromPythonFile), render `: <Type>` after parameters of `def foo(self, a, b):` that
// lack a handwritten annotation, with the type reverse-looked-up from .def <Arg> declarations by "section + method name"
// (resolveMethodDefinition section gate + resolveEntityAnnotationType, same chain as the call-site
// argument inlay / signature formatter, with the direction reversed to the definition site). Rules: no def-declared
// <Arg> means nothing emitted; already-annotated parameters are not overwritten; ordinary methods outside sections emit nothing (no inference);
// when <ReturnType> exists an `->` hint rides along; multi-line def follows the existing inlay rule
// (nothing emitted when same-line parens do not close). Separate switch kbengine.inlayHints.defParams (default on),
// the provider reads config now and takes effect on the next render.

export interface DefParamSiteParam {
  /** Start of the parameter name token (0-based column, absolute within the line) */
  start: number;
  /** One column past the end of the parameter name token */
  end: number;
  /** Line holding the parameter name (0-based) -- since KODE-SYN-004 signatures span lines, a parameter can sit on a continuation line */
  line: number;
  name: string;
  /** Handwritten annotations (`a: int` / `a: int = 1`) are not overwritten */
  hasAnnotation: boolean;
  /** *args / **kwargs: no matching def <Arg> position, that position emits nothing */
  isStar: boolean;
}

export interface DefParamSite {
  line: number;
  methodName: string;
  section: NonNullable<ReturnType<typeof inferMethodSectionFromPythonFile>>;
  /** Parameter sequence excluding self/cls (positionally aligned with def <Arg>) */
  params: DefParamSiteParam[];
  /** Line of the parameter list closing paren (0-based) -- since KODE-SYN-004 the closing paren can sit on a continuation line */
  closeParenLine: number;
  /** Column of the parameter list closing paren (0-based, within closeParenLine) -- the ReturnType hint anchors right after it */
  closeParenCharacter: number;
}

const IDENTIFIER = /^[A-Za-z_]\w*/;

/**
 * Extract definition sites: defs inside class bodies within section files (signatures may span lines, KODE-SYN-004).
 * Pure function (text + path), tests carry no vscode dependency.
 */
export function findDefParamSites(text: string, filePath: string): DefParamSite[] {
  const section = inferMethodSectionFromPythonFile(filePath);
  // Ordinary methods outside sections emit nothing (no inference)
  if (!section) {
    return [];
  }
  // KODE-SYN-004: single source of truth = the pythonCodeLines masked-line domain (columns never shift, quotes/comments
  // are naturally neutralized) -- multi-line signature parsing and semanticTokens parameter coloring walk the same masked lines,
  // positionally isomorphic to the Rust def_param_hints mirror
  const maskedLines = pythonCodeLines(text);
  const sites: DefParamSite[] = [];
  const parsed = parsePythonFile(text, filePath);
  for (const cls of parsed.classes) {
    for (const [methodName, location] of cls.methods) {
      if (maskedLines[location.line] === undefined) {
        continue;
      }
      const site = parseDefSignature(maskedLines, location.line, methodName, location.character, section);
      if (site) {
        sites.push(site);
      }
    }
  }
  return sites;
}

/**
 * Multi-line def signature parsing (KODE-SYN-004): single source of truth = the pythonCodeLines masked-line domain
 * (columns never shift; quotes/strings/comments are already neutralized, so paren/comma scanning sees zero string interference).
 * Start from the first '(' after the method name token, pair parens across lines down to a depth-0 ')'; unclosed (signature
 * mid-edit / EOF truncation) returns undefined and honestly yields. Parameter positions (name token line/column, UTF-16
 * domain) share the same product with the inlay/semanticTokens consumers; `/` and bare `*` are Python
 * parameter markers only and take no <Arg> slot, dropped from the sequence; `*args`/`**kwargs` keep the isStar slot.
 * Positionally isomorphic to the Rust def_param_hints parse_def_signature.
 */
export function parseDefSignature(
  maskedLines: readonly string[],
  startLine: number,
  methodName: string,
  nameCharacter: number,
  section: DefParamSite['section']
): DefParamSite | undefined {
  const firstLine = maskedLines[startLine];
  if (firstLine === undefined) {
    return undefined;
  }
  const openParen = firstLine.indexOf('(', nameCharacter + methodName.length);
  if (openParen < 0) {
    return undefined;
  }
  // Multi-line segmentation: depth-0 commas cut segments, each segment records a (line, col, ch) unit stream; depth starts
  // at 1 = the parameter list open paren is already counted (scan starts at openParen+1, equivalent to the old core's inclusive start)
  interface MaskUnit { line: number; col: number; ch: string; }
  const segments: MaskUnit[][] = [[]];
  let depth = 1;
  let closeParenLine = -1;
  let closeParenCharacter = -1;
  scan: for (let line = startLine; line < maskedLines.length; line += 1) {
    const text = maskedLines[line];
    const from = line === startLine ? openParen + 1 : 0;
    for (let col = from; col < text.length; col += 1) {
      const ch = text[col];
      if (ch === '(' || ch === '[' || ch === '{') {
        depth += 1;
        segments[segments.length - 1].push({ line, col, ch });
      } else if (ch === ')' || ch === ']' || ch === '}') {
        depth -= 1;
        if (depth === 0 && ch === ')') {
          closeParenLine = line;
          closeParenCharacter = col;
          break scan;
        }
        segments[segments.length - 1].push({ line, col, ch });
      } else if (ch === ',' && depth === 1) {
        // depth 1 = top level of the parameter list (open paren already counted into depth); commas inside nested defaults
        // sit at depth >= 2 and do not cut
        segments.push([]);
      } else {
        segments[segments.length - 1].push({ line, col, ch });
      }
    }
  }
  // Mid-edit unclosed signature: parens not yet paired down to a depth-0 ')' emit nothing
  if (closeParenLine < 0) {
    return undefined;
  }
  const params: DefParamSiteParam[] = [];
  for (const segment of segments) {
    const param = flushSegment(segment, maskedLines);
    if (param) {
      params.push(param);
    }
  }
  // First parameter self/cls is excluded (engine entity methods always have self; classmethod cls is likewise not an RPC parameter)
  const meaningful = params.length > 0 && (params[0].name === 'self' || params[0].name === 'cls')
    ? params.slice(1)
    : params;
  return {
    line: startLine,
    methodName,
    section,
    params: meaningful,
    closeParenLine,
    closeParenCharacter
  };
}

/** Single segment shaping: skip whitespace (continuation-line leading indent) -> `*` marker -> name token; the annotated check
 * uses the first depth-0 ':'/'=' inside the segment (separators inside nested defaults do not count). `/` and bare `*`
 * (with no identifier after it) are Python parameter markers and produce no parameter position. */
function flushSegment(
  segment: Array<{ line: number; col: number; ch: string }>,
  maskedLines: readonly string[]
): DefParamSiteParam | undefined {
  let index = 0;
  while (index < segment.length && /\s/.test(segment[index].ch)) {
    index += 1;
  }
  if (index >= segment.length) {
    return undefined; // Empty trailing-comma segments produce no parameter
  }
  let isStar = false;
  while (index < segment.length && segment[index].ch === '*') {
    isStar = true;
    index += 1;
  }
  const nameUnit = segment[index];
  if (!nameUnit) {
    return undefined; // Bare `*` (keyword-only marker): no name token, no parameter position
  }
  const nameLineText = maskedLines[nameUnit.line] ?? '';
  const firstUnit = nameLineText.charCodeAt(nameUnit.col) || 0;
  // The ASCII side uses identifier detection; non-ASCII units (Chinese and other Unicode names, PEP 3131)
  // are kept as name units. `/` and similar markers are ASCII non-identifiers and still produce no parameter position.
  if (!IDENTIFIER.test(nameLineText.slice(nameUnit.col, nameUnit.col + 1)) && firstUnit < 0x80) {
    return undefined; // `/` (positional-only marker) and other ASCII non-identifier segments produce no parameter position
  }
  let nameEnd = nameUnit.col + 1;
  while (nameEnd < nameLineText.length) {
    const unit = nameLineText.charCodeAt(nameEnd);
    if (!(/\w/.test(String.fromCharCode(unit)) || unit >= 0x80)) {
      break;
    }
    nameEnd += 1;
  }
  const name = nameLineText.slice(nameUnit.col, nameEnd);
  // The first depth-0 separator after the name token must be ':' to count as annotated (inside a default-value dict literal
  // the ':' sits at depth >= 1 and does not count)
  let segDepth = 0;
  let hasAnnotation = false;
  let afterName = false;
  for (const unit of segment) {
    if (!afterName) {
      if (unit.line === nameUnit.line && unit.col === nameUnit.col + name.length) {
        afterName = true; // The hit position itself may also be a separator (`a: int`), falling through to the check below
      } else {
        continue;
      }
    }
    if (unit.ch === '(' || unit.ch === '[' || unit.ch === '{') {
      segDepth += 1;
    } else if (unit.ch === ')' || unit.ch === ']' || unit.ch === '}') {
      segDepth -= 1;
    } else if (segDepth === 0 && unit.ch === ':') {
      hasAnnotation = true;
      break;
    } else if (segDepth === 0 && unit.ch === '=') {
      break;
    }
  }
  return {
    start: nameUnit.col,
    end: nameUnit.col + name.length,
    line: nameUnit.line,
    name,
    hasAnnotation,
    isStar
  };
}

/** inlay item (pure data; the extension side converts to vscode.InlayHint, tests carry no vscode dependency) */
export interface DefParamInlayItem {
  position: { line: number; character: number };
  text: string;
  kind: 'Parameter' | 'Type';
}

/**
 * inlay items for one definition site: unannotated parameters pair positionally with def <Arg>
 * (min(declaration count, parameter count), same rule as the call-site argument inlay), and when <ReturnType>
 * exists and resolves, `-> <Type>` goes after the closing paren. Pure function.
 */
export function buildDefParamInlayItems(
  site: DefParamSite,
  declaration: Pick<EntityMethodDefinitionLocation, 'declaredArgs' | 'declaredReturnType'>,
  workspaceRoot: string
): DefParamInlayItem[] {
  const items: DefParamInlayItem[] = [];
  const declaredArgs = declaration.declaredArgs ?? [];
  // Only emit what the def declares: no fabricated hints for undeclared def <Arg>
  const paired = Math.min(declaredArgs.length, site.params.length);
  for (let index = 0; index < paired; index += 1) {
    const declared = declaredArgs[index].trim();
    const param = site.params[index];
    // def has <Arg> with no <Type> direct text / parameter already handwritten / *args slot -> that position emits nothing
    if (!declared || param.hasAnnotation || param.isStar) {
      continue;
    }
    // Types share the signature formatter's resolution chain; chain broken/unknown (falls to Any) -> that position emits nothing.
    // ARRAY-ARG-INLAY: raw <Arg> text goes through the arg-sequence face (ARRAY <of> chain -> FixedArray[T])
    const annotation = resolveEntityArgType(workspaceRoot, declared);
    if (annotation === PYTHON_TYPE_STUB_FALLBACK) {
      continue;
    }
    items.push({
      position: { line: param.line, character: param.end },
      text: `: ${annotation}`,
      kind: 'Parameter'
    });
  }
  const declaredReturn = declaration.declaredReturnType?.trim();
  if (declaredReturn) {
    const returnAnnotation = resolveEntityAnnotationType(workspaceRoot, declaredReturn);
    if (returnAnnotation !== PYTHON_TYPE_STUB_FALLBACK) {
      items.push({
        position: { line: site.closeParenLine, character: site.closeParenCharacter + 1 },
        text: ` -> ${returnAnnotation}`,
        kind: 'Type'
      });
    }
  }
  return items;
}

export class DefParamInlayHintsProvider implements vscode.InlayHintsProvider {
  constructor(private entityMappingManager: EntityMappingManager) {}

  // Cache syntax only. DEF lookups must observe changes even if Python did not change.
  private readonly signatureSites = new WeakMap<vscode.TextDocument, {
    text: string; path: string; sites: DefParamSite[];
  }>();

  async provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    token?: vscode.CancellationToken
  ): Promise<vscode.InlayHint[]> {
    // RUST-149 batch 3: cancellation token runs through -- the per-position def reverse lookup is an await face, and after cancellation no
    // further methods are parsed (same rule as the rpc CodeLens: gate at loop top + return empty)
    const cancelled = () => !!token?.isCancellationRequested || document.isClosed;
    if (cancelled() || !vscode.workspace.getConfiguration('kbengine').get<boolean>('inlayHints.defParams', true)) {
      return [];
    }
    const text = document.getText();
    const workspaceRoot = getWorkspaceRootForDocument(document) ?? '';
    const hints: vscode.InlayHint[] = [];
    const resolved = new Map<
      string,
      Awaited<ReturnType<EntityMappingManager['resolveMethodDefinition']>>
    >();
    const prior = this.signatureSites.get(document);
    const sites = prior && prior.text === text && prior.path === document.fileName
      ? prior.sites : findDefParamSites(text, document.fileName);
    this.signatureSites.set(document, { text, path: document.fileName, sites });
    for (const site of sites) {
      // inlay is requested by visible range: with multi-line signatures take the intersection lines of definition-line..closing-paren-line and the viewport
      // (KODE-SYN-004: parameters on continuation lines should also hint while in the viewport; the definition line leaving the viewport is not disqualifying)
      if (site.closeParenLine < range.start.line || site.line > range.end.line) {
        continue;
      }
      if (cancelled()) {
        return [];
      }
      const key = `${site.section}.${site.methodName}`;
      if (!resolved.has(key)) {
        let location: EntityMethodDefinitionLocation | null;
        try {
          location = await this.entityMappingManager.resolveMethodDefinition(
            document.fileName,
            site.methodName,
            site.section
          );
        } catch {
          location = null;
        }
        resolved.set(key, location);
      }
      const declaration = resolved.get(key) ?? null;
      // def has no such method declaration (not registered in .def) -> nothing emitted, no inference
      if (!declaration) {
        continue;
      }
      for (const item of buildDefParamInlayItems(site, declaration, workspaceRoot)) {
        hints.push(
          new vscode.InlayHint(
            new vscode.Position(item.position.line, item.position.character),
            item.text,
            item.kind === 'Parameter'
              ? vscode.InlayHintKind.Parameter
              : vscode.InlayHintKind.Type
          )
        );
      }
    }
    return hints;
  }
}
