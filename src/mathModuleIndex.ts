import {
  KBE_SCHEME,
  getKbeSymbol,
  type KbeStubDocument,
  type KbeSymbolEntry
} from './kbeModuleIndex';
import { maskPythonNonCode } from './backend/pythonLexicalMask';

export const MATH_STUB_PATH = '/Math.pyi';
export const MATH_VECTOR_NAMES = ['Vector2', 'Vector3', 'Vector4'] as const;
export type MathVectorName = typeof MATH_VECTOR_NAMES[number];

export interface MathAccess {
  alias: string;
  symbol: MathVectorName;
  symbolStart: number;
  symbolEnd: number;
}

export interface MathImportedAccess {
  symbol: MathVectorName;
  localName: string;
  symbolStart: number;
  symbolEnd: number;
}

export function isMathVectorName(name: string): name is MathVectorName {
  return MATH_VECTOR_NAMES.some(candidate => candidate === name);
}

export function getMathSymbol(name: string): KbeSymbolEntry | null {
  if (!isMathVectorName(name)) {
    return null;
  }
  const entry = getKbeSymbol(name);
  if (!entry || entry.kind !== 'class') {
    return null;
  }
  return {
    ...entry,
    summary: `引擎内置 Math 模块：${entry.summary}`,
    summaryEn: `Built-in Math module export: ${entry.summaryEn}`
  };
}

export function filterMathSymbols(partialSymbol: string): KbeSymbolEntry[] {
  const prefix = partialSymbol.toLowerCase();
  return MATH_VECTOR_NAMES
    .map(name => getMathSymbol(name))
    .filter((entry): entry is KbeSymbolEntry =>
      entry !== null && entry.name.toLowerCase().startsWith(prefix));
}

/** Math is distinct from the lowercase Python standard-library module. */
export function getMathAliases(documentText: string): Set<string> {
  const aliases = new Set<string>();
  if (!documentText.includes('Math')) {
    return aliases;
  }
  const masked = maskPythonNonCode(documentText);
  const importPattern = /^\s*import\s+([^\n#]+)/gm;
  let match: RegExpExecArray | null;
  while ((match = importPattern.exec(masked)) !== null) {
    for (const part of match[1].split(',')) {
      const name = /^\s*Math(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(part);
      if (name) {
        aliases.add(name[1] ?? 'Math');
      }
    }
  }
  return aliases;
}

function collectMathImportBindings(documentText: string): Map<string, MathVectorName> {
  const bindings = new Map<string, MathVectorName>();
  if (!documentText.includes('Math')) {
    return bindings;
  }
  const masked = maskPythonNonCode(documentText);
  const collect = (raw: string): void => {
    for (const rawPart of raw.replace(/[()\\]/g, '').split(',')) {
      const part = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(rawPart);
      if (!part || !isMathVectorName(part[1])) {
        continue;
      }
      bindings.set(part[2] ?? part[1], part[1]);
    }
  };

  const parenthesized = /^\s*from\s+Math\s+import\s*\(([^)]*)\)/gm;
  let match: RegExpExecArray | null;
  while ((match = parenthesized.exec(masked)) !== null) {
    collect(match[1]);
  }
  const singleLine = /^\s*from\s+Math\s+import\s+([^\n]+)/gm;
  while ((match = singleLine.exec(masked)) !== null) {
    collect(match[1]);
  }
  return bindings;
}

/** Local binding name -> canonical engine export, including `as` aliases. */
export function getMathImportedBindings(documentText: string): Map<string, MathVectorName> {
  return collectMathImportBindings(documentText);
}

/** Resolve only the first member of an explicitly imported Math module. */
export function resolveMathAccessAtPosition(
  lineText: string,
  character: number,
  aliases: Set<string>
): MathAccess | null {
  if (aliases.size === 0) {
    return null;
  }
  const masked = maskPythonNonCode(lineText);
  const accessPattern = /\b([A-Za-z_]\w*)\.([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/g;
  let match: RegExpExecArray | null;
  while ((match = accessPattern.exec(masked)) !== null) {
    const alias = match[1];
    if (!aliases.has(alias) || (match.index > 0 && masked[match.index - 1] === '.')) {
      continue;
    }
    const symbol = match[2].split('.')[0];
    if (!isMathVectorName(symbol)) {
      continue;
    }
    const symbolStart = match.index + alias.length + 1;
    const symbolEnd = symbolStart + symbol.length;
    if (character >= symbolStart && character <= symbolEnd) {
      return { alias, symbol, symbolStart, symbolEnd };
    }
  }
  return null;
}

interface IdentifierAtPosition {
  text: string;
  start: number;
  end: number;
}

function identifierAtPosition(lineText: string, character: number): IdentifierAtPosition | null {
  const pattern = /[A-Za-z_]\w*/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(lineText)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    if (character >= start && character <= end) {
      return { text: match[0], start, end };
    }
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function blankMathImport(match: string): string {
  return match.replace(/[^\r\n]/g, ' ');
}

/**
 * Decline bare imported-name navigation if any possible shadow exists in the file.
 * This is intentionally conservative: Pylance can still resolve the exact scope.
 */
function hasPotentialLocalBindingConflict(documentText: string, localName: string): boolean {
  let source = maskPythonNonCode(documentText);
  source = source.replace(/^\s*from\s+Math\s+import\s*\([^)]*\)/gm, blankMathImport);
  source = source.replace(/^\s*from\s+Math\s+import\s+[^\n]*/gm, blankMathImport);
  const name = escapeRegExp(localName);
  const patterns = [
    new RegExp(`\\b(?:class|def)\\s+${name}\\b`),
    new RegExp(`(?:^|[^A-Za-z0-9_.])${name}\\s*(?::[^=\\n]+)?=(?!=)`, 'm'),
    new RegExp(`\\bfor\\s+${name}\\b`),
    new RegExp(`\\bas\\s+${name}\\b`),
    new RegExp(`^\\s*import\\s+${name}(?:\\s|,|$)`, 'm'),
    new RegExp(`^\\s*from\\s+\\S+\\s+import\\s+(?:[^\\n]*,\\s*)?${name}\\b`, 'm')
  ];
  if (patterns.some(pattern => pattern.test(source))) {
    return true;
  }
  const defPattern = /\bdef\s+[A-Za-z_]\w*\s*\(([^)]*)\)/g;
  let defMatch: RegExpExecArray | null;
  while ((defMatch = defPattern.exec(source)) !== null) {
    if (new RegExp(`(?:^|,)\\s*\\*{0,2}${name}\\b`).test(defMatch[1])) {
      return true;
    }
  }
  const lambdaPattern = /\blambda\s+([^:]*):/g;
  let lambdaMatch: RegExpExecArray | null;
  while ((lambdaMatch = lambdaPattern.exec(source)) !== null) {
    if (new RegExp(`(?:^|,)\\s*\\*{0,2}${name}\\b`).test(lambdaMatch[1])) {
      return true;
    }
  }
  return false;
}

/** Resolve an imported class base or usage when no local shadow is possible. */
export function resolveMathImportedSymbolName(
  documentText: string,
  localName: string
): MathVectorName | null {
  const symbol = collectMathImportBindings(documentText).get(localName);
  if (!symbol || hasPotentialLocalBindingConflict(documentText, localName)) {
    return null;
  }
  return symbol;
}

function importStatementToken(
  lineText: string,
  identifier: IdentifierAtPosition
): { symbol: MathVectorName; localName: string } | null {
  const statement = /^\s*from\s+Math\s+import\s+([^\n]+)$/.exec(lineText);
  if (!statement) {
    return null;
  }
  for (const rawPart of statement[1].replace(/[()\\]/g, '').split(',')) {
    const part = /^\s*([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/.exec(rawPart);
    if (!part || !isMathVectorName(part[1])) {
      continue;
    }
    const localName = part[2] ?? part[1];
    if (identifier.text === part[1] || identifier.text === localName) {
      return { symbol: part[1], localName };
    }
  }
  return null;
}

/** Resolve from-import tokens and unambiguous imported usages, never shadowed names. */
export function resolveMathImportedSymbolAtPosition(
  documentText: string,
  lineText: string,
  character: number
): MathImportedAccess | null {
  const bindings = collectMathImportBindings(documentText);
  if (bindings.size === 0) {
    return null;
  }
  const maskedLine = maskPythonNonCode(lineText);
  const identifier = identifierAtPosition(maskedLine, character);
  if (!identifier) {
    return null;
  }
  const importedToken = importStatementToken(maskedLine, identifier);
  if (importedToken) {
    return { ...importedToken, symbolStart: identifier.start, symbolEnd: identifier.end };
  }
  const symbol = bindings.get(identifier.text);
  if (!symbol || hasPotentialLocalBindingConflict(documentText, identifier.text)) {
    return null;
  }
  return {
    symbol,
    localName: identifier.text,
    symbolStart: identifier.start,
    symbolEnd: identifier.end
  };
}

/** Partial class name after `from Math import` for member completion. */
export function getMathFromImportCompletionPrefix(linePrefix: string): string | null {
  if (!linePrefix.includes('Math')) {
    return null;
  }
  const masked = maskPythonNonCode(linePrefix);
  const statement = /^\s*from\s+Math\s+import\s+([^\n]*)$/.exec(masked);
  if (!statement || statement[1].includes('(')) {
    return null;
  }
  const parts = statement[1].split(',');
  const partial = parts[parts.length - 1].trim();
  if (/\bas\b/.test(partial) || (partial !== '' && !/^[A-Za-z_]\w*$/.test(partial))) {
    return null;
  }
  return partial;
}

/** The virtual module re-exports the same shared declarations as the emitted stub. */
export function buildMathStubDocument(): KbeStubDocument {
  const lines = [
    '"""This module is created by KBEngine!"""',
    '# Registered by Script::install via PyImport_AddModule.',
    'from _kbengine_shared._vectors import ('
  ];
  const symbolLines: Record<string, number> = {};
  for (const name of MATH_VECTOR_NAMES) {
    symbolLines[name] = lines.length;
    lines.push(`    ${name} as ${name},`);
  }
  lines.push(')', "__all__ = ['Vector2', 'Vector3', 'Vector4']");
  return { content: lines.join('\n'), symbolLines };
}

export function buildMathStubUriString(): string {
  return `${KBE_SCHEME}:${MATH_STUB_PATH}`;
}

export function isMathStubPath(path: string): boolean {
  return path.replace(/^\/+/, '').toLowerCase() === MATH_STUB_PATH.replace(/^\/+/, '').toLowerCase();
}
