import type { TypeExpression } from './typeFact';

export interface InferredMemberCandidate {
  name: string;
  kind: 'property' | 'method';
}

export interface InferredMemberContext {
  receiver: string;
  partial: string;
}

/** Recognize a simple local receiver member position. Deliberately excludes chained/dynamic expressions. */
export function inferredMemberContext(linePrefix: string): InferredMemberContext | null {
  const match = /\b([A-Za-z_]\w*)\[\s*\d+\s*\]\.([A-Za-z_]\w*)?$/.exec(linePrefix);
  return match ? { receiver: match[1], partial: match[2] ?? '' } : null;
}

export function inferredMemberProducer(source: string, receiver: string): string | null {
  const assignment = new RegExp(`^\\s*${receiver}\\s*=\\s*([A-Za-z_]\\w*)\\s*\\(`);
  let producer: string | null = null;
  for (const line of source.split(/\r?\n/)) {
    const match = assignment.exec(line);
    if (match) { producer = match[1]!; }
  }
  return producer;
}

function definiteIterableElement(type: TypeExpression): string | null {
  if (type.kind === 'union') {
    const elements = type.options.map(definiteIterableElement);
    return elements.length > 0 && elements.every(item => item !== null && item === elements[0]) ? elements[0] : null;
  }
  if (type.kind !== 'named' || !type.args || type.args.length !== 1) { return null; }
  if (!/^(?:list|List|set|Set|tuple|Tuple|Sequence|Iterable|Iterator|Sequence|collections\.abc\.(?:Iterable|Sequence|Iterator))$/.test(type.name)) {
    return null;
  }
  const element = type.args[0];
  return element?.kind === 'named' && !element.args?.length && /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(element.name)
    ? element.name.split('.').at(-1) ?? null
    : null;
}

/** Return only members declared on the uniquely named element class in this source file. */
export function inferredElementMembers(
  source: string,
  receiver: string,
  fact: TypeExpression
): InferredMemberCandidate[] {
  const elementName = definiteIterableElement(fact);
  if (!elementName) { return []; }
  const lines = source.split(/\r?\n/);
  if (!inferredMemberProducer(source, receiver)) { return []; }
  const classHeader = new RegExp(`^class\\s+${elementName}\\s*(?:\\([^)]*\\))?\\s*:`);
  const classStarts = lines.map((line, index) => classHeader.test(line) ? index : -1).filter(index => index >= 0);
  if (classStarts.length !== 1) { return []; }
  const start = classStarts[0]!;
  const classIndent = /^\s*/.exec(lines[start]!)?.[0].length ?? 0;
  const members = new Map<string, InferredMemberCandidate['kind']>();
  let initIndent: number | null = null;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (!line.trim()) { continue; }
    const indent = /^\s*/.exec(line)?.[0].length ?? 0;
    if (indent <= classIndent) { break; }
    const method = /^\s*def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
    if (method) {
      members.set(method[1]!, 'method');
      initIndent = method[1] === '__init__' ? indent : null;
      continue;
    }
    if (initIndent !== null && indent > initIndent) {
      const attr = /^\s*self\.([A-Za-z_]\w*)\s*(?::|=)/.exec(line);
      if (attr) { members.set(attr[1]!, 'property'); }
      continue;
    }
    initIndent = null;
    const property = /^\s*([A-Za-z_]\w*)\s*:\s*[^=]+(?:=|$)/.exec(line);
    if (property) { members.set(property[1]!, 'property'); }
  }
  return [...members].map(([name, kind]) => ({ name, kind }));
}

