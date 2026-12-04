/**
 * Marks structurally-changing def edits as restart-required (IDE-HOT-005): the structure fingerprint = the serialization face
 * (the Properties section, per property {Type,Flags,Persistent,Utype} + the property-name set) + the RPC face
 * (the three method sections BaseMethods/CellMethods/ClientMethods, per method's Arg type signature
 * + the method-name set) + the loading face (IDE-AUD-014: Parent name/interface set/component slots — inheritance,
 * interface merging, and component loading all change the effective structure, verification = structural). A fingerprint change = structural ->
 * restart required, never auto-sent as an ordinary Python reload; comments/whitespace/reordering/description
 * text/defaults stay out of the fingerprint = non-structural. Unmodeled top sections (e.g. DetailLevels/Volatile,
 * no verified classification) = conservative: if their normalized structure (comments/whitespace stripped, child order
 * sorted) changes, treat as structural; comment/whitespace/reorder-only changes still pass. Unparseable on either side =
 * conservatively structural (if no structural change can be proven, never auto-send). The def auto-apply master switch (book
 * section 19.4) lands separately wired into the hot-reload pipeline; this module only does the structure verdict.
 */

import { createHash } from 'crypto';

import { DEF_METHOD_SECTIONS, tryParseDefDocument, type DefElementNode } from './defParser';

export interface DefChangeVerdict {
  /** true = affects serialization or RPC args, restart required */
  structural: boolean;
  /** Same meaning as restartRequired (for the annotation face) */
  restartRequired: boolean;
  /** The structural reasons, itemized (properties/methods named) */
  reasons: string[];
}

interface DefStructuralFingerprint {
  /** Property name -> `${Type}|${Flags}|${Persistent}|${Utype}` */
  properties: Map<string, string>;
  /** `${section}.${methodName}` -> the Arg type signature (comma-joined, no Arg = an empty string) */
  methods: Map<string, string>;
  /** The loading face (IDE-AUD-014): `parent`/`interface.<name>`/`component.<slot>` -> shape */
  loading: Map<string, string>;
  /** Unmodeled top sections: section name -> normalized structure serialization (any change is conservatively structural) */
  unmodeled: Map<string, string>;
}

const childElements = (element: DefElementNode): DefElementNode[] =>
  element.children.filter((child): child is DefElementNode => child.kind === 'element');

/** The named child element's text (in a def, Type/Flags are child elements, not XML attributes) */
const childElementText = (element: DefElementNode, name: string): string => {
  const child = childElements(element).find(candidate => candidate.name === name);
  return child ? descendantTextTrimmed(child) : '';
};

/** All text inside the element concatenated, whitespace stripped (for extracting Arg's <Type>X</Type>) */
const descendantTextTrimmed = (element: DefElementNode): string => {
  let text = '';
  for (const child of element.children) {
    if (child.kind === 'text') {
      text += child.text.trim();
    } else {
      text += descendantTextTrimmed(child);
    }
  }
  return text;
};

/**
 * The unmodeled top section's normalized structure serialization (IDE-AUD-014's conservative handling of unknown
 * structure): recursive element names + text, comments/whitespace stripped, child order sorted — comment/whitespace/child-section
 * reordering produces no difference (still passes), while a structure or text change does (conservatively structural).
 * The order-independence matches the properties section's criteria (reordering = non-structural).
 */
const structuralNodeFingerprint = (element: DefElementNode): string => {
  const parts: string[] = [];
  for (const child of element.children) {
    if (child.kind === 'text') {
      const text = child.text.trim();
      if (text) {
        parts.push(text);
      }
    } else {
      parts.push(`${child.name}{${structuralNodeFingerprint(child)}}`);
    }
  }
  return parts.sort().join('|');
};

/** The top-section whitelist: modeled (serialization face/RPC face/loading face); everything else = unmodeled, conservative handling */
const MODELED_SECTIONS = new Set([
  'Properties',
  'Parent',
  'Interfaces',
  'Components',
  ...DEF_METHOD_SECTIONS
]);

function buildStructuralFingerprint(text: string): DefStructuralFingerprint | null {
  const document = tryParseDefDocument(text);
  const root = document?.root ?? null;
  if (!root) {
    return null;
  }
  const fingerprint: DefStructuralFingerprint = {
    properties: new Map(),
    methods: new Map(),
    loading: new Map(),
    unmodeled: new Map()
  };
  for (const section of childElements(root)) {
    // An unmodeled top section (outside the whitelist): no verified classification; any change is conservatively structural (IDE-AUD-014).
    if (!MODELED_SECTIONS.has(section.name)) {
      fingerprint.unmodeled.set(section.name, structuralNodeFingerprint(section));
      continue;
    }
    if (section.name === 'Properties') {
      for (const property of childElements(section)) {
        fingerprint.properties.set(
          property.name,
          // IDE-AUD-014: Persistent (DB persistence) and Utype (the wire type id) are both verified
          // structural — they go into the serialization face's shape; any change is structural.
          `${childElementText(property, 'Type')}|${childElementText(property, 'Flags')}|${childElementText(property, 'Persistent')}|${childElementText(property, 'Utype')}`
        );
      }
      continue;
    }
    if ((DEF_METHOD_SECTIONS as readonly string[]).includes(section.name)) {
      for (const method of childElements(section)) {
        const argSignature = childElements(method)
          .filter(arg => arg.name === 'Arg')
          .map(descendantTextTrimmed)
          .join(',');
        fingerprint.methods.set(`${section.name}.${method.name}`, argSignature);
      }
      continue;
    }
    if (section.name === 'Parent') {
      // The inheritance root: changing the parent class = the effective property/method set changes, structural (IDE-AUD-014).
      fingerprint.loading.set('parent', descendantTextTrimmed(section));
      continue;
    }
    if (section.name === 'Interfaces') {
      // The interface set: one entry per interface name (set semantics, order-independent).
      for (const iface of childElements(section)) {
        const name = descendantTextTrimmed(iface);
        fingerprint.loading.set(`interface.${name}`, name);
      }
      continue;
    }
    if (section.name === 'Components') {
      // Component slots: one entry per slot (<slotName><Type>…</Type><Persistent>…</Persistent></slotName>),
      // slot name + component type + persistence, order-independent.
      for (const slot of childElements(section)) {
        fingerprint.loading.set(
          `component.${slot.name}`,
          `${childElementText(slot, 'Type')}|${childElementText(slot, 'Persistent')}`
        );
      }
      continue;
    }
  }
  return fingerprint;
}

/**
 * The structural fingerprint's canonical version (HR-HASH-003): incremented whenever the fingerprint line serialization
 * rules (sorting/shape string format/included faces) change; the fingerprint value follows the version — fingerprints of
 * different versions are not comparable.
 */
export const DEF_FINGERPRINT_SPEC_VERSION = 'def-structural-fp/1';

/** The structural fingerprint report (HR-HASH-003/004): the value face honestly labeled with version + scope */
export interface SemanticFingerprintReport {
  /** The canonical version: fingerprints are comparable within one version, not across versions */
  readonly specVersion: typeof DEF_FINGERPRINT_SPEC_VERSION;
  /**
   * HR-HASH-004's honest labeling: this fingerprint reads only a **single** def document; the
   * interface/component files Parent points at and the versions of referenced types are **not inside the
   * fingerprint** — guarding against "a dependency changed but this file's fingerprint didn't" being misread
   * as full agreement.
   */
  readonly scope: 'file-only-semantic';
  /** Unparseable = null (honest; one is never invented) */
  readonly hash: string | null;
  /** The scope and dependency-verification duty's explanation (shown on the details face) */
  readonly note: string;
}

/** The structural fingerprint report (structuralFingerprintHash's versioned wrapper; the verdict face unchanged) */
export function semanticFingerprintReport(text: string): SemanticFingerprintReport {
  const hash = structuralFingerprintHash(text);
  return {
    specVersion: DEF_FINGERPRINT_SPEC_VERSION,
    scope: 'file-only-semantic',
    hash,
    note:
      hash === null
        ? 'def 解析失败,无语义指纹(如实,不造)'
        : '仅本文件语义:Parent/接口/组件等被依赖文件的版本不在指纹内,依赖变更需另行核验'
  };
}

/**
 * The structural semantic fingerprint's stable hash (IDE-REV-027's semanticHash evidence): sha256 over the fingerprint lines of the serialization
 * face (properties {Type,Flags,Persistent,Utype}) + the RPC face (method Arg signatures) + the loading face
 * (Parent/interfaces/components) + unmodeled top sections (conservative) — comments/whitespace/
 * order/description text stay out of the fingerprint and the value never moves with them; unparseable = null (honestly no
 * semantic fingerprint, none invented). The ready-made primitive is node:crypto; no homemade hashing.
 */
export function structuralFingerprintHash(text: string): string | null {
  let fingerprint: DefStructuralFingerprint | null;
  try {
    fingerprint = buildStructuralFingerprint(text);
  } catch {
    // A parse throw and an unparseable share one criteria: the structure face cannot be proven, so honestly no semantic fingerprint
    return null;
  }
  if (!fingerprint) {
    return null;
  }
  const lines = [
    ...[...fingerprint.properties].sort().map(([name, shape]) => `P ${name}=${shape}`),
    ...[...fingerprint.methods].sort().map(([name, signature]) => `M ${name}(${signature})`),
    ...[...fingerprint.loading].sort().map(([name, shape]) => `L ${name}=${shape}`),
    ...[...fingerprint.unmodeled].sort().map(([name, shape]) => `U ${name}=${shape}`)
  ];
  return createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');
}

/** The structure fingerprint diff: serialization face + RPC face + loading face + unmodeled sections, each change named */
export function classifyDefChange(beforeText: string, afterText: string): DefChangeVerdict {
  const before = buildStructuralFingerprint(beforeText);
  const after = buildStructuralFingerprint(afterText);
  if (!before || !after) {
    return {
      structural: true,
      restartRequired: true,
      reasons: ['def 解析失败(保守按结构性处理:证明不了无结构变化就不自动发)']
    };
  }
  const reasons: string[] = [];
  for (const [name, shape] of before.properties) {
    const afterShape = after.properties.get(name);
    if (afterShape === undefined) {
      reasons.push(`属性删除: ${name}(序列化面)`);
    } else if (afterShape !== shape) {
      reasons.push(`属性结构变化: ${name}(${shape} → ${afterShape},序列化面)`);
    }
  }
  for (const name of after.properties.keys()) {
    if (!before.properties.has(name)) {
      reasons.push(`属性新增: ${name}(序列化面)`);
    }
  }
  for (const [name, signature] of before.methods) {
    const afterSignature = after.methods.get(name);
    if (afterSignature === undefined) {
      reasons.push(`方法删除: ${name}(RPC 面)`);
    } else if (afterSignature !== signature) {
      reasons.push(`方法签名变化: ${name}(${signature || '无参数'} → ${afterSignature || '无参数'},RPC 面)`);
    }
  }
  for (const name of after.methods.keys()) {
    if (!before.methods.has(name)) {
      reasons.push(`方法新增: ${name}(RPC 面)`);
    }
  }
  for (const [name, shape] of before.loading) {
    const afterShape = after.loading.get(name);
    if (afterShape === undefined) {
      reasons.push(`装载面移除: ${name}(Parent/接口/组件)`);
    } else if (afterShape !== shape) {
      reasons.push(`装载面变化: ${name}(${shape} → ${afterShape},Parent/接口/组件)`);
    }
  }
  for (const name of after.loading.keys()) {
    if (!before.loading.has(name)) {
      reasons.push(`装载面新增: ${name}(Parent/接口/组件)`);
    }
  }
  for (const [section, shape] of before.unmodeled) {
    const afterShape = after.unmodeled.get(section);
    if (afterShape === undefined) {
      reasons.push(`未建模段移除: ${section}(保守按结构性:分类器无核验结论)`);
    } else if (afterShape !== shape) {
      reasons.push(`未建模段变化: ${section}(保守按结构性:分类器无核验结论)`);
    }
  }
  for (const section of after.unmodeled.keys()) {
    if (!before.unmodeled.has(section)) {
      reasons.push(`未建模段新增: ${section}(保守按结构性:分类器无核验结论)`);
    }
  }
  return { structural: reasons.length > 0, restartRequired: reasons.length > 0, reasons };
}

/** The annotation copy: structural = restart required + reasons; non-structural = may take the ordinary reload path */
export function defChangeVerdictDetail(verdict: DefChangeVerdict): string {
  if (verdict.structural) {
    return `需重启:${verdict.reasons.join(';')}(不作为普通 Python reload 自动发送)`;
  }
  return '非结构性 def 变更(序列化面/RPC 参数/装载面无变化,未建模段也无变化),可走普通 reload 路径';
}
