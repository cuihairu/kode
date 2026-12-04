/**
 * KBEngine entity dependency analyzer
 * Analyzes inheritance and reference relations between entities and builds a dependency graph
 */

import { findFilesAcrossRoots } from './scanRoots';
import { FIXED_DICT_TYPE_NAME } from './backend/kbengineMetadata';
import * as vscode from 'vscode';
import * as path from 'path';
import {
  findEntityDefinitionFile,
  getRegisteredEntities,
  getWorkspaceRootForDocument
} from './definitionWorkspace';

/**
 * Entity type
 */
export enum EntityType {
  Base = 'Base',
  Cell = 'Cell',
  Client = 'Client'
}

/**
 * Dependency relation type
 */
export enum DependencyType {
  /** Inheritance relation */
  Inheritance = 'inheritance',
  /** ARRAY contains entity */
  Array = 'array',
  /** FIXED_DICT contains entity */
  FixedDict = 'fixed_dict'
}

/**
 * Entity node info
 */
export interface EntityNode {
  /** Entity name */
  name: string;
  /** .def file path */
  defFile: string;
  /** Entity type (Base/Cell/Client) */
  types: EntityType[];
  /** Parent entity */
  parent?: string;
  /** Other referenced entities */
  references: { entityName: string, type: DependencyType, propertyName: string }[];
  /** Reference count */
  referencedBy: number;
  /** Position info (for visual layout) */
  position?: { x: number; y: number };
}

/**
 * Dependency edge info
 */
export interface DependencyEdge {
  /** Source entity */
  from: string;
  /** Target entity */
  to: string;
  /** Relation type */
  type: DependencyType;
  /** Property name */
  label: string;
}

/**
 * Dependency graph data
 */
export interface DependencyGraph {
  /** All nodes */
  nodes: EntityNode[];
  /** All edges */
  edges: DependencyEdge[];
  /** Statistics */
  stats: {
    totalEntities: number;
    baseEntities: number;
    cellEntities: number;
    clientEntities: number;
    maxDepth: number;
    mostReferenced: string;
  };
}

/**
 * Entity dependency analyzer
 */
export class EntityDependencyAnalyzer {
  private entities: Map<string, EntityNode> = new Map();
  private edges: DependencyEdge[] = [];

  constructor(private context: vscode.ExtensionContext) {}

  /**
   * Analyze all entity dependency relations
   */
  async analyze(): Promise<DependencyGraph> {
    this.entities.clear();
    this.edges = [];

    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
      return this.getEmptyGraph();
    }

    await this.loadFromEntitiesXml();

    // Find all .def files
    const defFiles = await findFilesAcrossRoots('**/*.def', null);

    // First pass: read all entity info
    for (const defFile of defFiles) {
      await this.parseEntityFile(defFile.fsPath);
    }

    // Second pass: parse dependency relations
    for (const [, node] of this.entities) {
      await this.parseDependencies(node);
    }

    // Compute statistics
    const stats = this.calculateStats();

    return {
      nodes: Array.from(this.entities.values()),
      edges: this.edges,
      stats
    };
  }

  /**
   * Parse the entity file
   */
  private async parseEntityFile(defPath: string): Promise<void> {
    try {
      const content = await vscode.workspace.fs.readFile(vscode.Uri.file(defPath));
      const text = Buffer.from(content).toString('utf8');
      const entityName = path.basename(defPath, '.def');
      const existingNode = this.entities.get(entityName);
      const node: EntityNode = existingNode || {
        name: entityName,
        defFile: defPath,
        types: [],
        references: [],
        referencedBy: 0
      };
      node.defFile = defPath;
      node.references = [];
      node.types = existingNode ? [...existingNode.types] : [];

      // When entities.xml does not yet provide type markers, supplement the component domain only from explicit method blocks.
      const hasBase = /<BaseMethods>/i.test(text);
      const hasCell = /<CellMethods>/i.test(text);
      const hasClient = /<ClientMethods>/i.test(text);

      if (hasBase && !node.types.includes(EntityType.Base)) node.types.push(EntityType.Base);
      if (hasCell && !node.types.includes(EntityType.Cell)) node.types.push(EntityType.Cell);
      if (hasClient && !node.types.includes(EntityType.Client)) node.types.push(EntityType.Client);

      // Find the parent entity (engine loadParentClass, entitydef.cpp:890: enterNode compares
      // 'Parent' exactly and takes the first non-comment child node; getKey takes the trimmed text or the element
      // tag name -- the text form <Parent>X</Parent> and the element form <Parent><X/></Parent>
      // both load; lowercase <parent> does not load. The old regex accepted only the element form, so plain-text-form def
      // inheritance edges were lost in the dependency graph (batch 8 deviation closed).
      const parentName = resolveParentReferenceName(text);
      if (parentName) {
        node.parent = parentName;
      }

      this.entities.set(entityName, node);
    } catch (error) {
      console.error(`解析实体文件失败: ${defPath}`, error);
    }
  }

  /**
   * Parse the entity's dependency relations
   */
  private async parseDependencies(node: EntityNode): Promise<void> {
    try {
      const content = await vscode.workspace.fs.readFile(vscode.Uri.file(node.defFile));
      const text = Buffer.from(content).toString('utf8');
      const sections = ['Properties'];

      for (const sectionName of sections) {
        const sectionBlocks = extractTagBodies(text, sectionName);
        for (const sectionBody of sectionBlocks) {
          const propertyBlocks = extractNamedChildBlocks(sectionBody);
          for (const property of propertyBlocks) {
            const references = this.extractReferencesFromProperty(property.name, property.body);
            for (const reference of references) {
              node.references.push(reference);
              // Unreachable (classified in batch 66): every entry of references passes isEntityReference
              // (`/^[A-Z]...$/.test(name) && this.entities.has(name)`) synchronous filtering,
              // and analyze() scans in two passes -- the first pass (loadFromEntitiesXml + per-file
              // parseEntityFile) builds the full entity table first; only the second pass parseDependencies takes
              // references, with no deletion path in between => has() is always true; the false arm (skip edge creation) has no triggering
              // path. Branch entries (including the covered true arm) leave the denominator with the range; the true arm's behavior is locked by the existing
              // edge-creation/reference-count cases; the block body stays within the denominator.
              /* istanbul ignore start */
              if (this.entities.has(reference.entityName)) {
              /* istanbul ignore stop */
                this.edges.push({
                  from: node.name,
                  to: reference.entityName,
                  type: reference.type,
                  label: reference.propertyName
                });

                const targetNode = this.entities.get(reference.entityName);
                // Unreachable (classified in batch 66): the preceding has(name) judged true and get(name) follows at once,
                // with no table change in between => targetNode is always non-null; the null-check false arm has no triggering path.
                /* istanbul ignore start */
                if (targetNode) {
                /* istanbul ignore stop */
                  targetNode.referencedBy++;
                }
              }
            }
          }
        }
      }

      // If there is a parent entity, add the inheritance relation
      if (node.parent && this.entities.has(node.parent)) {
        this.edges.push({
          from: node.name,
          to: node.parent,
          type: DependencyType.Inheritance,
          label: '继承'
        });

        // Increment the reference count
        const parentNode = this.entities.get(node.parent);
        // Unreachable (classified in batch 66): the outer guard `node.parent && this.entities.has(node.parent)`
        // judged true and get(node.parent) follows at once, with no table change in between => parentNode is always non-null;
        // the null-check false arm has no triggering path (has->get invariant, ruled the same as the targetNode arm).
        /* istanbul ignore start */
        if (parentNode) {
        /* istanbul ignore stop */
          parentNode.referencedBy++;
        }
      }

    } catch (error) {
      console.error(`解析依赖关系失败: ${node.defFile}`, error);
    }
  }

  /**
   * Read the entity list and types from entities.xml
   */
  async loadFromEntitiesXml(): Promise<void> {
    const workspaceRoot = getWorkspaceRootForDocument();
    if (!workspaceRoot) {
      return;
    }

    for (const entity of getRegisteredEntities(workspaceRoot)) {
      const entityName = entity.name;
      const defPath = this.findEntityDefFile(entityName);
      if (!defPath) {
        continue;
      }

      if (!this.entities.has(entityName)) {
        const node: EntityNode = {
          name: entityName,
          defFile: defPath,
          types: [],
          references: [],
          referencedBy: 0
        };

        if (entity.hasCell) {
          node.types.push(EntityType.Cell);
        }
        if (entity.hasBase) {
          node.types.push(EntityType.Base);
        }
        if (entity.hasClient) {
          node.types.push(EntityType.Client);
        }

        this.entities.set(entityName, node);
      }
    }
  }

  /**
   * Find the entity definition file
   */
  private findEntityDefFile(entityName: string): string | null {
    return findEntityDefinitionFile(entityName);
  }

  /**
   * Compute statistics
   */
  private calculateStats(): DependencyGraph['stats'] {
    const nodes = Array.from(this.entities.values());

    let baseEntities = 0;
    let cellEntities = 0;
    let clientEntities = 0;

    for (const node of nodes) {
      if (node.types.includes(EntityType.Base)) baseEntities++;
      if (node.types.includes(EntityType.Cell)) cellEntities++;
      if (node.types.includes(EntityType.Client)) clientEntities++;
    }

    // Compute the maximum depth
    const maxDepth = this.calculateMaxDepth();

    // Find the most referenced entity
    let mostReferenced = '';
    let maxRefCount = 0;
    for (const [name, node] of this.entities) {
      if (node.referencedBy > maxRefCount) {
        maxRefCount = node.referencedBy;
        mostReferenced = name;
      }
    }

    return {
      totalEntities: nodes.length,
      baseEntities,
      cellEntities,
      clientEntities,
      maxDepth,
      mostReferenced
    };
  }

  /**
   * Compute the maximum depth of the inheritance tree (KR-AUD-63): for each entity count the chain length up the parent chain
   * and take the max; parent cycles are cut with a visited set. The old seed loop only started from entities with `!node.parent`
   * and its recursive arm only looked at parent -- the seed never has a parent, so the recursive arm never entered, and any
   * inheritance chain depth was counted as only 1 (istanbul ignore self-proved unreachable).
   */
  private calculateMaxDepth(): number {
    return calculateInheritanceMaxDepth(this.entities);
  }

  /**
   * Get the empty graph
   */
  private getEmptyGraph(): DependencyGraph {
    return {
      nodes: [],
      edges: [],
      stats: {
        totalEntities: 0,
        baseEntities: 0,
        cellEntities: 0,
        clientEntities: 0,
        maxDepth: 0,
        mostReferenced: ''
      }
    };
  }

  /**
   * Get the node info of a specific entity
   */
  getEntityNode(entityName: string): EntityNode | undefined {
    return this.entities.get(entityName);
  }

  /**
   * Get all subclasses of an entity
   */
  getChildren(entityName: string): EntityNode[] {
    const children: EntityNode[] = [];

    for (const [, node] of this.entities) {
      if (node.parent === entityName) {
        children.push(node);
      }
    }

    return children;
  }

  /**
   * Get all ancestors of an entity
   */
  getAncestors(entityName: string): EntityNode[] {
    const ancestors: EntityNode[] = [];
    let currentName = entityName;

    while (currentName) {
      const node = this.entities.get(currentName);
      if (!node || !node.parent) {
        break;
      }

      const parentNode = this.entities.get(node.parent);
      if (parentNode) {
        ancestors.push(parentNode);
        currentName = node.parent;
      } else {
        break;
      }
    }

    return ancestors;
  }

  private extractReferencesFromProperty(
    propertyName: string,
    propertyBody: string
  ): Array<{ entityName: string; type: DependencyType; propertyName: string }> {
    const references: Array<{ entityName: string; type: DependencyType; propertyName: string }> = [];
    const typeBodies = extractTagBodies(propertyBody, 'Type');

    for (const rawTypeBody of typeBodies) {
      const typeBody = rawTypeBody.trim();
      const containerMatch = typeBody.match(/^([A-Z_]+)\s*<([\s\S]+)>$/);

      if (containerMatch) {
        const containerType = containerMatch[1];
        const innerType = stripXmlTags(containerMatch[2]).trim();
        const dependencyType = this.mapContainerType(containerType);
        if (dependencyType && this.isEntityReference(innerType)) {
          references.push({
            entityName: innerType,
            type: dependencyType,
            propertyName
          });
        }
        continue;
      }

      if (typeBody === FIXED_DICT_TYPE_NAME) {
        const dictReferences = this.extractFixedDictReferences(propertyName, propertyBody);
        references.push(...dictReferences);
        continue;
      }
    }

    return dedupeReferences(references);
  }

  private extractFixedDictReferences(
    propertyName: string,
    propertyBody: string
  ): Array<{ entityName: string; type: DependencyType; propertyName: string }> {
    const references: Array<{ entityName: string; type: DependencyType; propertyName: string }> = [];
    const implementedByBlocks = extractTagBodies(propertyBody, 'implementedBy');

    for (const block of implementedByBlocks) {
      for (const typeBody of extractTagBodies(block, 'Type')) {
        const candidate = stripXmlTags(typeBody).trim();
        if (this.isEntityReference(candidate)) {
          references.push({
            entityName: candidate,
            type: DependencyType.FixedDict,
            propertyName
          });
        }
      }
    }

    const nestedProperties = extractTagBodies(propertyBody, 'Properties');
    for (const nestedPropertySection of nestedProperties) {
      const propertyBlocks = extractNamedChildBlocks(nestedPropertySection);
      for (const nestedProperty of propertyBlocks) {
        const nestedReferences = this.extractReferencesFromProperty(
          `${propertyName}.${nestedProperty.name}`,
          nestedProperty.body
        );
        references.push(...nestedReferences);
      }
    }

    return references;
  }

  private isEntityReference(typeName: string): boolean {
    return /^[A-Z][A-Za-z0-9_]*$/.test(typeName) && this.entities.has(typeName);
  }

  private mapContainerType(typeName: string): DependencyType | null {
    switch (typeName) {
      case 'ARRAY':
        return DependencyType.Array;
      case FIXED_DICT_TYPE_NAME:
        return DependencyType.FixedDict;
      default:
        return null;
    }
  }
}

/**
 * Extract the `<Parent>` reference name from raw def text, aligned with the engine's loadParentClass
 * (entitydef.cpp:890): enterNode compares 'Parent' exactly and takes the first non-comment child node;
 * getKey (xml.cpp:113) takes the trimmed text or the element tag name -- both `<Parent>X</Parent>` and
 * `<Parent><X/></Parent>` yield 'X'; lowercase `<parent>` and pure-whitespace bodies do not load.
 * Same semantics as the other extraction helpers in the module: lenient extraction over raw text, not relying on strict XML parsing
 * (the scan covers def files across the whole workspace, and defParser's strict tokenization would reject engine-allowed
 * `<Type>ARRAY<X></Type>` mixed content, dropping the whole def together with its parent class).
 */
/**
 * Maximum inheritance chain depth (KR-AUD-63): for each entity count the chain length up the parent chain and take the max;
 * cycles are cut with a visited set (a cycle member's chain length counts as 1 at the cycle entry). The statistic now reflects real chain depth
 * (previously the seed and recursion contradicted each other, and any chain was always counted as 1).
 */
export function calculateInheritanceMaxDepth(entities: ReadonlyMap<string, Pick<EntityNode, 'parent'>>): number {
  let maxDepth = 0;
  const depthOf = (entityName: string, visited: Set<string>): number => {
    if (visited.has(entityName)) {
      return 0;
    }
    const node = entities.get(entityName);
    // parent not loaded into the graph (same semantics as edge building: only in-graph entities are counted) -> chain stops here
    if (!node?.parent || !entities.has(node.parent)) {
      return 1;
    }
    visited.add(entityName);
    return 1 + depthOf(node.parent, visited);
  };
  for (const name of entities.keys()) {
    maxDepth = Math.max(maxDepth, depthOf(name, new Set()));
  }
  return maxDepth;
}

export function resolveParentReferenceName(text: string): string | undefined {
  const wrapper = /<Parent>([\s\S]*?)<\/Parent>/.exec(text);
  if (!wrapper) {
    return undefined;
  }

  // first non-whitespace, non-comment child node: text takes trim, element takes the tag name
  const body = wrapper[1];
  let index = 0;
  while (index < body.length) {
    if (/\s/.test(body[index])) {
      index += 1;
      continue;
    }
    if (body.startsWith('<!--', index)) {
      const end = body.indexOf('-->', index + 4);
      index = end === -1 ? body.length : end + 3;
      continue;
    }
    if (body[index] === '<') {
      const tag = /^<\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(body.slice(index));
      return tag ? tag[1] : undefined;
    }
    return body.slice(index).split('<')[0].trim();
  }
  return undefined;
}

export function extractTagBodies(text: string, tagName: string): string[] {
  const regex = new RegExp(`<${tagName}>\\s*([\\s\\S]*?)\\s*<\\/${tagName}>`, 'gi');
  const bodies: string[] = [];
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    bodies.push(match[1]);
  }

  return bodies;
}

export function extractNamedChildBlocks(text: string): Array<{ name: string; body: string }> {
  const regex = /<([A-Za-z_][A-Za-z0-9_]*)>\s*([\s\S]*?)\s*<\/\1>/g;
  const reserved = new Set([
    'Type',
    'Flags',
    'Default',
    'Database',
    'Identifier',
    'DetailLevel',
    'Arg',
    'implementedBy',
    'Properties',
    'BaseMethods',
    'CellMethods',
    'ClientMethods'
  ]);
  const blocks: Array<{ name: string; body: string }> = [];
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    const name = match[1];
    if (reserved.has(name)) {
      continue;
    }

    blocks.push({
      name,
      body: match[2]
    });
  }

  return blocks;
}

export function stripXmlTags(text: string): string {
  return text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

export function dedupeReferences(
  references: Array<{ entityName: string; type: DependencyType; propertyName: string }>
): Array<{ entityName: string; type: DependencyType; propertyName: string }> {
  const seen = new Set<string>();
  return references.filter(reference => {
    const key = `${reference.entityName}:${reference.type}:${reference.propertyName}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}
