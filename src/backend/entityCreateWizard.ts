import {
  getDirectChildElements,
  parseDefDocument
} from './defParser';
import type { DefDocument, DefElementNode } from './defParser';
import { parsePythonFile } from './pythonParser';

// RUST-179: creation wizard pure core -- appending RPC methods, component slots and type aliases
// to existing def/types.xml/python. Everything returns an "insertion point + text" shape (zero vscode),
// applied by the command layer through WorkspaceEdit (respects open buffers, Ctrl+Z-able); conflicts are always refused
// without rewriting (same-named method/slot/alias exists, parse failure, no class), never silently faking success.

export type EntityMethodSection = 'BaseMethods' | 'CellMethods' | 'ClientMethods';

export const ENTITY_METHOD_SECTIONS: readonly EntityMethodSection[] = [
  'BaseMethods',
  'CellMethods',
  'ClientMethods'
];

/** Insertion-point shape: replace length (always 0) bytes at offset with text, for WorkspaceEdit */
export interface TextInsertion {
  offset: number;
  length: 0;
  text: string;
}

export type DefInsertionFailure =
  | { reason: 'parse-failed' }
  | { reason: 'no-root' }
  | { reason: 'method-exists'; section: string }
  | { reason: 'slot-exists' }
  | { reason: 'alias-exists' };

export interface DefInsertionSuccess {
  ok: true;
  insertion: TextInsertion;
  /** The target section did not exist before; this insertion creates it */
  createdSection: boolean;
  /** Names appearing in this insertion (method name/slot name/alias), for the preview display */
  name: string;
}

type DefInsertionResult = DefInsertionSuccess | { ok: false; reason: DefInsertionFailure['reason']; section?: string };

function parseDefOrUndefined(text: string): DefDocument | undefined {
  try {
    const document = parseDefDocument(text);
    return document.root ? document : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Line-start offset of the closing tag: the insertion point must land at a line start -- closeTagStart points at the `<` of `</section>`;
 * inserting directly would make the new line swallow the closing tag's own indentation prefix (whole-document indentation drift);
 * no closing tag (truncated / self-closing remnant) returns null, the computation is refused, never forced.
 */
function closeInsertionOffset(sourceText: string, closeTagStart: number): number | null {
  if (closeTagStart < 0) {
    return null;
  }
  return sourceText.lastIndexOf('\n', closeTagStart) + 1;
}

/** Line-start indentation of the element's first child (falls back to fallback when there are no children) */
function firstChildIndent(element: DefElementNode, sourceText: string, fallback: string): string {
  for (const child of getDirectChildElements(element)) {
    const lineStart = sourceText.lastIndexOf('\n', child.tagStart) + 1;
    const raw = sourceText.slice(lineStart, child.tagStart);
    if (/^[\t ]*$/.test(raw) && raw.length > 0) {
      return raw;
    }
    return fallback;
  }
  return fallback;
}

function sourceLineIndent(sourceText: string, offset: number, fallback: string): string {
  const lineStart = sourceText.lastIndexOf('\n', offset) + 1;
  const raw = sourceText.slice(lineStart, offset);
  return /^[\t ]+$/.test(raw) ? raw : fallback;
}

function methodDefBlock(indent: string, methodName: string, args: readonly string[], exposed: boolean): string {
  const lines: string[] = [];
  lines.push(`${indent}<${methodName}>`);
  if (exposed) {
    lines.push(`${indent}\t<Exposed> true </Exposed>`);
  }
  for (const arg of args) {
    lines.push(`${indent}\t<Arg> ${arg} </Arg>`);
  }
  lines.push(`${indent}</${methodName}>`);
  return `${lines.join('\n')}\n`;
}

function findSection(root: DefElementNode, section: EntityMethodSection | 'Components'): DefElementNode | undefined {
  return getDirectChildElements(root).find(child => child.name === section);
}

function sectionMemberNames(root: DefElementNode, sections: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const child of getDirectChildElements(root)) {
    if (!sections.includes(child.name)) {
      continue;
    }
    for (const member of getDirectChildElements(child)) {
      names.add(member.name);
    }
  }
  return names;
}

/**
 * RPC method def insertion: append the method declaration before the closing tag of the given section (section created when missing);
 * refused when any of the three method sections already has a same-named method (engine method names are unique per entity globally).
 */
export function buildRpcMethodDefInsertion(
  defText: string,
  section: EntityMethodSection,
  methodName: string,
  args: readonly string[],
  exposed: boolean
): DefInsertionResult {
  const document = parseDefOrUndefined(defText);
  if (!document || !document.root) {
    return { ok: false, reason: 'parse-failed' };
  }
  const root = document.root;
  const existing = sectionMemberNames(root, ENTITY_METHOD_SECTIONS);
  if (existing.has(methodName)) {
    const owner = ENTITY_METHOD_SECTIONS.find(candidate => {
      const holder = findSection(root, candidate);
      return Boolean(holder && getDirectChildElements(holder).some(member => member.name === methodName));
    });
    return { ok: false, reason: 'method-exists', section: owner ?? section };
  }

  const target = findSection(root, section);
  if (target) {
    const offset = closeInsertionOffset(defText, target.closeTagStart);
    if (offset === null) {
      return { ok: false, reason: 'parse-failed' };
    }
    const indent = firstChildIndent(target, defText, '\t\t');
    return {
      ok: true,
      insertion: {
        offset,
        length: 0,
        text: methodDefBlock(indent, methodName, args, exposed)
      },
      createdSection: false,
      name: methodName
    };
  }

  // missing section: the whole section block inserted at the line start of root's closing tag (member indentation one level deeper than the section)
  const offset = closeInsertionOffset(defText, root.closeTagStart);
  if (offset === null) {
    return { ok: false, reason: 'parse-failed' };
  }
  const sectionIndent = '\t';
  const block =
    `${sectionIndent}<${section}>\n` +
    methodDefBlock(`${sectionIndent}\t`, methodName, args, exposed) +
    `${sectionIndent}</${section}>\n`;
  return {
    ok: true,
    insertion: {
      offset,
      length: 0,
      text: block
    },
    createdSection: true,
    name: methodName
  };
}

/** Component def skeleton (entity_defs/components/<Name>.def, shape aligned with the demo Inventory.def) */
export function buildComponentDefContent(componentName: string): string {
  return [
    '<root>',
    `\t<!-- ${componentName}:组件 def(KBEngine 组件与实体 def 同构装载,槽宿主经 <Components> 引用) -->`,
    '\t<Properties>',
    '\t</Properties>',
    '',
    '</root>',
    ''
  ].join('\n');
}

/**
 * Component slot insertion: append a slot to the <Components> section of the host entity def (section created when missing),
 * shape aligned with the real asset `<bag><Type> Inventory </Type><Persistent> true </Persistent></bag>`;
 * refused when a same-named slot exists (same-named element inside the section).
 */
export function buildComponentSlotInsertion(
  defText: string,
  slotName: string,
  componentType: string,
  persistent: boolean
): DefInsertionResult {
  const document = parseDefOrUndefined(defText);
  if (!document || !document.root) {
    return { ok: false, reason: 'parse-failed' };
  }
  const root = document.root;
  const target = findSection(root, 'Components');
  if (target) {
    if (getDirectChildElements(target).some(member => member.name === slotName)) {
      return { ok: false, reason: 'slot-exists' };
    }
    const offset = closeInsertionOffset(defText, target.closeTagStart);
    if (offset === null) {
      return { ok: false, reason: 'parse-failed' };
    }
    const indent = firstChildIndent(target, defText, '\t\t');
    const lines = [`${indent}<${slotName}>`, `${indent}\t<Type> ${componentType} </Type>`];
    if (persistent) {
      lines.push(`${indent}\t<Persistent> true </Persistent>`);
    }
    lines.push(`${indent}</${slotName}>`);
    return {
      ok: true,
      insertion: { offset, length: 0, text: `${lines.join('\n')}\n` },
      createdSection: false,
      name: slotName
    };
  }

  const rootOffset = closeInsertionOffset(defText, root.closeTagStart);
  if (rootOffset === null) {
    return { ok: false, reason: 'parse-failed' };
  }
  const indent = '\t\t';
  const lines = [
    '\t<Components>',
    `${indent}<${slotName}>`,
    `${indent}\t<Type> ${componentType} </Type>`
  ];
  if (persistent) {
    lines.push(`${indent}\t<Persistent> true </Persistent>`);
  }
  lines.push(`${indent}</${slotName}>`, '\t</Components>');
  return {
    ok: true,
    insertion: { offset: rootOffset, length: 0, text: `${lines.join('\n')}\n` },
    createdSection: true,
    name: slotName
  };
}

/**
 * types.xml type alias insertion: `<NAME> TYPE </NAME>` single-line shape (real asset ITEM_ID criteria),
 * inserted before root's closing tag; refused when a same-named entry exists.
 */
export function buildTypeAliasInsertion(
  typesXmlText: string,
  aliasName: string,
  targetType: string
): DefInsertionResult {
  const document = parseDefOrUndefined(typesXmlText);
  if (!document || !document.root) {
    return { ok: false, reason: 'parse-failed' };
  }
  const root = document.root;
  if (getDirectChildElements(root).some(child => child.name === aliasName)) {
    return { ok: false, reason: 'alias-exists' };
  }
  const offset = closeInsertionOffset(typesXmlText, root.closeTagStart);
  if (offset === null) {
    return { ok: false, reason: 'parse-failed' };
  }
  // indentation taken from an existing entry's line start (empty table falls back to a single tab)
  const indent = '\t';
  for (const child of getDirectChildElements(root)) {
    const candidate = sourceLineIndent(typesXmlText, child.tagStart, indent);
    if (/^[\t ]+$/.test(candidate)) {
      return {
        ok: true,
        insertion: {
          offset,
          length: 0,
          text: `${candidate}<${aliasName}> ${targetType} </${aliasName}>\n`
        },
        createdSection: false,
        name: aliasName
      };
    }
  }
  return {
    ok: true,
    insertion: {
      offset,
      length: 0,
      text: `${indent}<${aliasName}> ${targetType} </${aliasName}>\n`
    },
    createdSection: false,
    name: aliasName
  };
}

export type PythonInsertionFailure =
  | { reason: 'parse-failed' }
  | { reason: 'no-class' }
  | { reason: 'method-exists' };

export interface PythonInsertionSuccess {
  ok: true;
  insertion: TextInsertion;
  className: string;
}

/**
 * RPC method Python implementation insertion: append a method skeleton at the end of the entity script's first class body
 * (KBEngine methods bind through the def declaration; the py side only needs a same-named member to exist);
 * refused when a same-named method exists, refused when the file has no class (an entity script must have the entity class; missing = not an injectable target).
 */
export function buildRpcMethodPythonInsertion(
  pyText: string,
  filePath: string,
  methodName: string,
  args: readonly string[]
): PythonInsertionSuccess | { ok: false; reason: PythonInsertionFailure['reason'] } {
  let parsed;
  try {
    parsed = parsePythonFile(pyText, filePath);
  } catch {
    return { ok: false, reason: 'parse-failed' };
  }
  const target = parsed.classes[0];
  if (!target) {
    return { ok: false, reason: 'no-class' };
  }
  if (target.methods.has(methodName)) {
    return { ok: false, reason: 'method-exists' };
  }

  const lines = pyText.split(/\r?\n/);
  // last line of the class body (0-based): endLine exclusive, so the last line = endLine - 1
  let bodyLastLine = Math.min(target.endLine - 1, lines.length - 1);
  // skip blank lines / pure-comment indented lines at the class tail, stick to the last substantive line
  while (bodyLastLine > target.startLine && lines[bodyLastLine]?.trim() === '') {
    bodyLastLine -= 1;
  }
  // insertion point = end of the bodyLastLine line (newline included); advancing line by line at the raw \n positions is
  // exact for both \n and \r\n line endings
  let insertionOffset = 0;
  for (let line = 0; line <= bodyLastLine; line += 1) {
    const newline = pyText.indexOf('\n', insertionOffset);
    insertionOffset = newline === -1 ? pyText.length : newline + 1;
  }

  const signature = ['self', ...args.map((arg, index) => `arg${index + 1}`)].join(', ');
  const body =
    `\n\tdef ${methodName}(${signature}):\n` +
    `\t\t"KBEngine method."\n` +
    `\t\tpass\n`;
  return {
    ok: true,
    insertion: { offset: insertionOffset, length: 0, text: body },
    className: target.name
  };
}
