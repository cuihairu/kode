/**
 * IDE-RUST-007: def dependency graph Rust core wiring.
 *
 * Graph topology derivation lives in Rust (`$/kode/dependency/graph`); this module only does input collection
 * (entities.xml/types.xml/all def raw text + paths + classification, python implementation file paths,
 * user_type implementation paths) and result shape validation. When Rust is unavailable (no gate / call
 * failure / shape mismatch) it returns null and the caller falls back to the existing TS EntityDependencyAnalyzer
 * (degraded view).
 *
 * python file path resolution stays in TS (script directory convention + ImplementedBy module resolution, config/
 * file-system aware, same source as entityMapping/definitionWorkspace); graph topology derivation belongs to Rust.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  findEntityDefsDirForDefFile,
  getCustomTypeInfos,
  getDefinitionWorkspaceLayout,
  readWorkspaceTextFile,
  scriptFoldersForRole,
} from '../definitionWorkspace';
import { getKodeCoreShadowGate } from './kodeCoreShadowFaces';
import { findFilesAcrossRoots } from '../scanRoots';

/** Rust dependency graph node (kind has six members; entity carries types, type carries implFile depending on presence). */
export interface DependencyGraphRustNode {
  readonly id: string;
  readonly kind: 'entity' | 'def' | 'interface' | 'component' | 'type' | 'python';
  readonly name: string;
  readonly filePath: string;
  readonly types?: string[];
  readonly implFile?: string;
}

/** Rust dependency graph edge (kind has seven members: registration/inheritance/is-a/has-a/property-type/
 * implements/method-impl; has-a/property-type carry a label). */
export interface DependencyGraphRustEdge {
  readonly from: string;
  readonly to: string;
  readonly kind: string;
  readonly label?: string;
}

export interface DependencyGraphRustStats {
  readonly nodeCount: number;
  readonly edgeCount: number;
  readonly entityCount: number;
  readonly defCount: number;
  readonly interfaceCount: number;
  readonly componentCount: number;
  readonly typeCount: number;
  readonly pythonCount: number;
}

/** Full result of Rust `$/kode/dependency/graph`. */
export interface DependencyGraphRust {
  readonly nodes: DependencyGraphRustNode[];
  readonly edges: DependencyGraphRustEdge[];
  readonly reverseEdges: Record<string, Array<{ from: string; kind: string; label?: string }>>;
  readonly paths: { entitiesXml: string; defsRoot: string; typesXml: string };
  readonly stats: DependencyGraphRustStats;
}

const KIND_SET = new Set(['entity', 'def', 'interface', 'component', 'type', 'python']);

/** Result shape validation: returns false when non-compliant, the caller falls back to the TS fallback. */
function shapeCheckDependencyGraph(value: unknown): value is DependencyGraphRust {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const g = value as Record<string, unknown>;
  if (!Array.isArray(g.nodes) || !Array.isArray(g.edges)) {
    return false;
  }
  if (typeof g.reverseEdges !== 'object' || g.reverseEdges === null) {
    return false;
  }
  const paths = g.paths as Record<string, unknown> | undefined;
  if (!paths || typeof paths.entitiesXml !== 'string' || typeof paths.defsRoot !== 'string' || typeof paths.typesXml !== 'string') {
    return false;
  }
  const stats = g.stats as Record<string, unknown> | undefined;
  if (!stats || typeof stats.nodeCount !== 'number') {
    return false;
  }
  for (const n of g.nodes as unknown[]) {
    const node = n as Record<string, unknown>;
    if (typeof node.id !== 'string' || typeof node.kind !== 'string' || !KIND_SET.has(node.kind)) {
      return false;
    }
  }
  return true;
}

/** def directory classification: by prefix relation to entityDefsRoot/interfacesRoot/componentsRoot. */
function classifyDefPath(layout: ReturnType<typeof getDefinitionWorkspaceLayout>, filePath: string): string {
  const under = (root: string | null): boolean =>
    root !== null && (filePath === root || filePath.startsWith(`${root}${path.sep}`));
  if (under(layout.interfacesRoot)) {
    return 'interface';
  }
  if (under(layout.componentsRoot)) {
    return 'component';
  }
  if (under(layout.entityDefsRoot)) {
    return 'entity';
  }
  return 'def';
}

/** Collect all .def raw text + paths + classification (entity/interface/component/other). */
async function collectDependencyDefs(
  root: string
): Promise<{ defs: Record<string, string>; paths: Record<string, string>; categories: Record<string, string> }> {
  const layout = getDefinitionWorkspaceLayout(root);
  const defs: Record<string, string> = {};
  const paths: Record<string, string> = {};
  const categories: Record<string, string> = {};
  const files = await findFilesAcrossRoots('**/*.def', null);
  for (const file of files) {
    const filePath = file.fsPath;
    const name = path.basename(filePath, '.def');
    if (name === '') {
      continue;
    }
    defs[name] = readWorkspaceTextFile(filePath);
    paths[name] = filePath;
    categories[name] = classifyDefPath(layout, filePath);
  }
  return { defs, paths, categories };
}

/**
 * python implementation file candidates (only existing files returned): same source as entityMapping's script
 * directory convention (four script root shapes + role directory + interface singular/plural + Interface_ variants +
 * components/ nesting), unioned across base/cell/client per def classification.
 */
function collectPythonFilesForDefs(
  root: string,
  entries: Array<{ name: string; category: string; filePath: string }>
): Record<string, string[]> {
  const layout = getDefinitionWorkspaceLayout(root);
  const baseRoots: string[] = [
    layout.entityScriptsRoot ?? '',
    path.join(root, 'scripts'),
    path.join(root, 'assets', 'scripts'),
    path.join(root, 'server_assets', 'scripts'),
  ].filter((r) => r.length > 0);
  const roles: Array<'base' | 'cell' | 'client'> = ['base', 'cell', 'client'];
  const result: Record<string, string[]> = {};

  for (const entry of entries) {
    const roots = [...baseRoots];
    // when the asset root is not the workspace root itself (the <repo>/<xxx>_assets layout), derive the scripts root from the
    // entity_defs parent directory where the def lives (same as entityMapping getPythonScriptRoots).
    const defsDir = findEntityDefsDirForDefFile(entry.filePath);
    if (defsDir) {
      const parent = path.dirname(defsDir);
      if (!roots.includes(parent)) {
        roots.push(parent);
      }
    }

    const files = new Set<string>();
    const addIfExists = (p: string): void => {
      if (p.length > 0 && fs.existsSync(p)) {
        files.add(p);
      }
    };
    for (const scriptRoot of roots) {
      if (entry.category === 'entity') {
        for (const role of roles) {
          for (const folder of scriptFoldersForRole(role)) {
            addIfExists(path.join(scriptRoot, folder, `${entry.name}.py`));
          }
        }
        addIfExists(path.join(scriptRoot, `${entry.name}.py`));
      } else if (entry.category === 'component') {
        for (const role of roles) {
          for (const folder of scriptFoldersForRole(role)) {
            addIfExists(path.join(scriptRoot, folder, 'components', `${entry.name}.py`));
          }
        }
      } else if (entry.category === 'interface') {
        for (const role of roles) {
          for (const folder of ['interfaces', `${role}/interfaces`, 'interface', `${role}/interface`]) {
            addIfExists(path.join(scriptRoot, folder, `${entry.name}.py`));
            addIfExists(path.join(scriptRoot, folder, `Interface_${entry.name}.py`));
          }
        }
      }
    }
    if (files.size > 0) {
      result[entry.name] = [...files];
    }
  }
  return result;
}

/** user_type implementation path: getCustomTypeInfos-resolved implementedBy -> pythonFilePath. */
function collectTypeImpls(root: string): Record<string, string> {
  const impls: Record<string, string> = {};
  for (const info of getCustomTypeInfos(root)) {
    if (info.pythonFilePath) {
      impls[info.name] = info.pythonFilePath;
    }
  }
  return impls;
}

/**
 * Main path: the Rust core derives the dependency graph. When Rust is unavailable or the result is non-compliant it returns null,
 * and the caller falls back to the TS EntityDependencyAnalyzer (degraded entity->entity graph).
 */
export async function buildDependencyGraphInRust(root: string): Promise<DependencyGraphRust | null> {
  const gate = getKodeCoreShadowGate();
  if (!gate) {
    return null;
  }
  const layout = getDefinitionWorkspaceLayout(root);
  const { defs, paths, categories } = await collectDependencyDefs(root);
  const defEntries = Object.keys(defs).map((name) => ({ name, category: categories[name] ?? 'def', filePath: paths[name] }));
  const pythonFiles = collectPythonFilesForDefs(root, defEntries);
  const typeImpls = collectTypeImpls(root);

  const response = await gate.runInRust<DependencyGraphRust>('$/kode/dependency/graph', {
    entitiesXml: layout.entitiesXmlPath ? readWorkspaceTextFile(layout.entitiesXmlPath) : '',
    typesXml: layout.typesXmlPath ? readWorkspaceTextFile(layout.typesXmlPath) : '',
    defsRoot: layout.entityDefsRoot ?? '',
    entitiesXmlPath: layout.entitiesXmlPath ?? '',
    typesXmlPath: layout.typesXmlPath ?? '',
    defs,
    paths,
    categories,
    pythonFiles,
    typeImpls,
  });
  if (!response.ok) {
    return null;
  }
  if (!shapeCheckDependencyGraph(response.result)) {
    return null;
  }
  return response.result;
}
