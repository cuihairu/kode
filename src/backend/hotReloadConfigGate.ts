/**
 * Hot-reload config file gate (RUST-336 / the config-check half of the old
 * HR-WATCH-012): KBEngine config files in a batch get a content check before
 * sending — types.xml value domain/consistency reuses the RUST-177 engine
 * true-source structure check (computeTypesXmlStructureFindings); the other
 * config XML (entity_defs entity definitions / kbengine.xml) at least gets a
 * well-formedness check. A fatal finding stops the whole batch; half-finished
 * config is never sent by default (same semantics as the syntax gate's
 * "blocked when there are errors"; the gate sits on the live-fire path,
 * next to the def structure gate IDE-REV-024); zero findings pass through the
 * normal channel (same philosophy as non-structure def batches: risks that
 * cannot be proven are stopped, risks that can be proven pass).
 *
 * Conservative boundary, same rule as the def gate: content unreadable / no
 * read channel = risk cannot be proven absent, so it is honestly stopped with
 * the reason named, no guessing; engine non-fatal levels (alias redefinition
 * and other Warnings) are not stopped, matching the engine's "log but keep
 * loading" behaviour. Pure core, zero vscode; the read channel is injected by
 * the wiring.
 */

import { parseDefDocument } from './defParser';
import { computeTypesXmlStructureFindings } from './typesXmlStructureCheck';

/** Read port for the content of the files being sent (same shape as HotReloadTargetStateWiring.readFileContent) */
export type ConfigContentReader = (file: string) => Promise<string | null> | string | null;

export interface ConfigGateVerdict {
  /** List of stop reasons (empty array = pass) */
  readonly reasons: readonly string[];
}

const basename = (file: string): string => {
  const norm = file.replace(/\\/g, '/');
  return norm.slice(norm.lastIndexOf('/') + 1).toLowerCase();
};

/**
 * Hot-reload config file classification: types.xml (the KBEngine type table),
 * entities.xml (the entity registry, RUST-399), kbengine.xml /
 * kbengine_defaults.xml (engine global config) in any directory, plus the
 * entity definition XML under entity_defs/. The classification only looks at
 * the path shape and never guesses files beyond the project layout.
 */
export function isHotReloadConfigFile(file: string): boolean {
  const norm = file.replace(/\\/g, '/').toLowerCase();
  const base = basename(file);
  if (
    base === 'types.xml' ||
    base === 'entities.xml' ||
    base === 'kbengine.xml' ||
    base === 'kbengine_defaults.xml'
  ) {
    return true;
  }
  return norm.endsWith('.xml') && norm.includes('/entity_defs/');
}

/**
 * Check the config files in a batch of files about to be sent; returns the
 * stop reasons (empty = pass). Non-config files are neither read nor judged
 * (zero extra IO for pure Python batches); config files one by one:
 * unreadable = conservatively stopped; malformed XML = stopped by
 * well-formedness; types.xml additionally runs the engine true-source
 * structure check, stopping only at error level (Warning behaves like the
 * engine's "log but continue" and is not stopped).
 */
export async function checkHotReloadConfigFiles(
  files: readonly string[],
  readFile: ConfigContentReader
): Promise<ConfigGateVerdict> {
  const configFiles = files.filter(isHotReloadConfigFile);
  if (configFiles.length === 0) {
    return { reasons: [] };
  }
  const reasons: string[] = [];
  for (const file of configFiles) {
    let content: string | null | undefined;
    try {
      content = await readFile(file);
    } catch (error) {
      reasons.push(`${file}: 内容读取异常(${(error as Error).message}),证明不了无风险(保守拦)`);
      continue;
    }
    if (content === null || content === undefined) {
      reasons.push(`${file}: 内容不可读,证明不了无风险(保守拦)`);
      continue;
    }
    // Well-formedness: a malformed XML makes the parser throw (defParser location fails); an empty document (no root element)
    // passes honestly and is left to the zero-finding rule of the types.xml side
    try {
      parseDefDocument(content);
    } catch (error) {
      reasons.push(`${file}: XML 良构失败(${(error as Error).message})`);
      continue;
    }
    if (basename(file) === 'types.xml') {
      const fatal = computeTypesXmlStructureFindings(content).filter(
        finding => finding.severity === 'error'
      );
      for (const finding of fatal) {
        reasons.push(`${file}: ${finding.message}`);
      }
    }
  }
  return { reasons };
}
