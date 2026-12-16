import type { TypeExpression } from './typeFact';

function splitTopLevel(text: string, separator: string): string[] {
  const result: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '[' || char === '(') { depth += 1; }
    else if (char === ']' || char === ')') { depth -= 1; }
    else if (char === separator && depth === 0) {
      result.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  result.push(text.slice(start).trim());
  return result.filter(Boolean);
}

/** Convert Python annotation text to the shared recursive type model. */
export function typeExpressionFromAnnotation(annotation: string): TypeExpression {
  const text = annotation.trim();
  const union = splitTopLevel(text, '|');
  if (union.length > 1) {
    const options = union.map(typeExpressionFromAnnotation);
    const unique = new Map(options.map(option => [JSON.stringify(option), option]));
    const members = [...unique.values()];
    return members.length === 1 ? members[0] : { kind: 'union', options: members };
  }
  const open = text.indexOf('[');
  if (open > 0 && text.endsWith(']')) {
    const name = text.slice(0, open).trim();
    const args = splitTopLevel(text.slice(open + 1, -1), ',').map(typeExpressionFromAnnotation);
    return { kind: 'named', name, args };
  }
  if (text === 'None') { return { kind: 'none' }; }
  if (text === 'Any') { return { kind: 'any', explicit: false }; }
  if (!text || text === 'Unknown') { return { kind: 'unknown', reason: 'type was not resolved' }; }
  return { kind: 'named', name: text };
}

export function annotationFromTypeExpression(type: TypeExpression): string | null {
  switch (type.kind) {
    case 'named':
      return type.args?.length
        ? `${type.name}[${type.args.map(annotationFromTypeExpression).join(', ')}]`
        : type.name;
    case 'union': {
      const options = type.options.map(annotationFromTypeExpression);
      return options.some(option => option === null) ? null : options.join(' | ');
    }
    case 'none': return 'None';
    case 'any': return 'Any';
    case 'literal': return String(type.value);
    case 'unknown':
    case 'conflict': return null;
  }
}
