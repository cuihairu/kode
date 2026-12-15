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
