export type ConfigSchemaSourceKind = 'literal' | 'declaration';

export interface ConfigSchemaOrigin {
  kind: ConfigSchemaSourceKind;
  file?: string;
  line?: number;
}

export interface ConfigSchemaField {
  name: string;
  typeText: string;
  optional: boolean;
  origins: ConfigSchemaOrigin[];
}

export interface ConfigSchemaContribution {
  /** Stable binding identity; declarations and literal discovery join only on exact identity. */
  target: string;
  fields: ConfigSchemaField[];
}

export interface MergedConfigSchema {
  target: string;
  fields: ConfigSchemaField[];
}

export interface ConfigGetChainDeclarationLike {
  manager: string;
  keys: readonly { key: string; type: string }[];
  source?: string;
}

export interface ConfigTypedDictLike {
  name: string;
  sourceVar: string;
  file: string;
  line: number;
  fields: readonly { name: string; type: string }[];
  nested?: readonly ConfigTypedDictLike[];
}

function unpackOptional(typeText: string): { typeText: string; optional: boolean } {
  const match = /^NotRequired\[(.*)\]$/.exec(typeText);
  return match ? { typeText: match[1], optional: true } : { typeText, optional: false };
}

export function configTypedDictSchema(typedDicts: readonly ConfigTypedDictLike[]): ConfigSchemaContribution[] {
  const out: ConfigSchemaContribution[] = [];
  const visit = (record: ConfigTypedDictLike, target: string): void => {
    out.push({
      target,
      fields: record.fields.map(field => ({
        name: field.name,
        ...unpackOptional(field.type),
        origins: [{ kind: 'literal', file: record.file, line: record.line }]
      }))
    });
    for (const child of record.nested ?? []) { visit(child, `${target}.${child.name}`); }
  };
  for (const record of typedDicts) { visit(record, record.sourceVar); }
  return out;
}

export function declaredConfigSchema(declarations: readonly ConfigGetChainDeclarationLike[]): ConfigSchemaContribution[] {
  return declarations.map(declaration => ({
    target: declaration.manager,
    fields: declaration.keys.map(({ key, type }) => ({
      name: key,
      ...unpackOptional(type),
      origins: [{ kind: 'declaration' as const, ...(declaration.source ? { file: declaration.source } : {}) }]
    }))
  }));
}

export function applyMergedConfigSchemas<T extends ConfigTypedDictLike>(
  typedDicts: readonly T[],
  schemas: readonly MergedConfigSchema[]
): T[] {
  const byTarget = new Map(schemas.map(schema => [schema.target, schema]));
  const apply = (record: T, target: string): T => {
    const schema = byTarget.get(target);
    const typeByField = new Map((schema?.fields ?? []).map(field => [field.name, field]));
    const fields = record.fields.map(field => {
      const merged = typeByField.get(field.name);
      if (!merged) { return { ...field }; }
      const baseType = field.type.replace(/^NotRequired\[(.*)\]$/, '$1');
      const typeText = merged.optional ? `NotRequired[${merged.typeText}]` : merged.typeText;
      return { ...field, type: typeText || baseType };
    });
    const nested = record.nested?.map(child => apply(child as T, `${target}.${child.name}`));
    return { ...record, fields, ...(nested ? { nested } : {}) };
  };
  return typedDicts.map(record => apply(record, record.sourceVar));
}

/**
 * Merge source-derived and declared fields. A declaration is authoritative only
 * for fields that match a literal schema on the same binding; otherwise its
 * fields form the schema for a declaration-only manager. Literal optionality
 * and source location survive an explicit type override.
 */
export function mergeConfigSchemas(
  literals: readonly ConfigSchemaContribution[],
  declarations: readonly ConfigSchemaContribution[]
): MergedConfigSchema[] {
  const literalByTarget = new Map(literals.map(schema => [schema.target, schema]));
  const declarationsByTarget = new Map(declarations.map(schema => [schema.target, schema]));
  const targets = [...new Set([...literalByTarget.keys(), ...declarationsByTarget.keys()])].sort();
  return targets.map(target => {
    const literal = literalByTarget.get(target);
    const declaration = declarationsByTarget.get(target);
    if (!literal) {
      return { target, fields: declaration?.fields.map(field => ({ ...field })) ?? [] };
    }
    const declaredFields = new Map((declaration?.fields ?? []).map(field => [field.name, field]));
    const fields = literal.fields.map(field => {
      const override = declaredFields.get(field.name);
      if (!override) { return { ...field }; }
      declaredFields.delete(field.name);
      return {
        ...field,
        typeText: override.typeText,
        origins: [...field.origins, ...override.origins]
      };
    });
    // A declaration cannot silently widen a literal binding with unrelated keys.
    return { target, fields };
  });
}
