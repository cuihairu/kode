export type TypeExpression =
  | { kind: 'named'; name: string; args?: TypeExpression[] }
  | { kind: 'union'; options: TypeExpression[] }
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'any'; explicit: boolean }
  | { kind: 'unknown'; reason: string }
  | { kind: 'conflict'; candidates: TypeExpression[] }
  | { kind: 'none' };

export type TypeEvidenceSource = 'annotation' | 'pyrefly' | 'config' | 'inference' | 'engine';

export interface TypeEvidence {
  source: TypeEvidenceSource;
  uri?: string;
  line?: number;
  column?: number;
  version: number;
  detail?: string;
}

export interface TypeFact {
  type: TypeExpression;
  evidence: TypeEvidence[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTypeExpression(value: unknown): value is TypeExpression {
  if (!isRecord(value) || typeof value.kind !== 'string') { return false; }
  switch (value.kind) {
    case 'named':
      return typeof value.name === 'string' && (value.args === undefined ||
        (Array.isArray(value.args) && value.args.every(isTypeExpression)));
    case 'union':
      return Array.isArray(value.options) && value.options.length > 0 && value.options.every(isTypeExpression);
    case 'literal':
      return value.value === null || ['string', 'number', 'boolean'].includes(typeof value.value);
    case 'any':
      return typeof value.explicit === 'boolean';
    case 'unknown':
      return typeof value.reason === 'string' && value.reason.length > 0;
    case 'conflict':
      return Array.isArray(value.candidates) && value.candidates.length > 1 && value.candidates.every(isTypeExpression);
    case 'none':
      return true;
    default:
      return false;
  }
}

function isTypeEvidence(value: unknown): value is TypeEvidence {
  if (!isRecord(value) || !['annotation', 'pyrefly', 'config', 'inference', 'engine'].includes(String(value.source)) ||
      !Number.isInteger(value.version) || Number(value.version) < 0) { return false; }
  return (value.uri === undefined || typeof value.uri === 'string') &&
    (value.line === undefined || (Number.isInteger(value.line) && Number(value.line) >= 0)) &&
    (value.column === undefined || (Number.isInteger(value.column) && Number(value.column) >= 0)) &&
    (value.detail === undefined || typeof value.detail === 'string');
}

export function isTypeFact(value: unknown): value is TypeFact {
  return isRecord(value) && isTypeExpression(value.type) && Array.isArray(value.evidence) &&
    value.evidence.every(isTypeEvidence);
}

export function serializeTypeFact(fact: TypeFact): string {
  if (!isTypeFact(fact)) { throw new TypeError('Invalid type fact'); }
  return JSON.stringify(fact);
}

export function deserializeTypeFact(serialized: string): TypeFact {
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new TypeError('Serialized type fact is not valid JSON');
  }
  if (!isTypeFact(value)) { throw new TypeError('Serialized type fact has an invalid shape'); }
  return value;
}
