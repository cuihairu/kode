/**
 * demo game template loading (DEMO-GAME-006): reads the templates/assets
 * directory (the game subset of the fixture tests/fixtures/
 * kbengine-demo-assets, with the Training/Elite navigation test assets cut
 * and entities.xml converged into the game entity registry) into a project
 * creation manifest (projectTemplate.ProjectTemplateEntry).
 *
 * The template lives in the extension install directory (the vsce packaging
 * side; .vscodeignore does not exclude templates/), and the contents of
 * dozens of files are not embedded in code — the single source of truth is
 * the on-disk file. The template must stand on its own: tests/
 * demoGameTemplate.test.ts locks its INTERNAL consistency (the entities.xml
 * registry matches the entity_defs on disk, every registered entity ships a
 * script face, no orphan modules) and keeps the fixture mirror as a superset
 * snapshot — it no longer compares bytes across the two trees, so editing a
 * template file never forces a manual copy into the fixture.
 *
 * The manifest has the same shape as the minimal template: directory entries
 * (parent before child) first, the files under them following; the existing
 * on-disk paths (directory entries mkdir recursive, files written atomically)
 * are reused as is; the conflict pre-check side applies to directories and
 * files alike (an existing scripts/ directory is a conflict, the whole run is
 * refused, no half-set written — same semantics as the minimal project).
 */

import * as fs from 'fs';
import * as path from 'path';
import type { ProjectTemplateEntry } from './backend/projectTemplate';

/** Relative root of the template inside the extension install directory (same path shape in tests and production) */
export const DEMO_GAME_TEMPLATE_RELATIVE_ROOT = 'templates/assets';

/** Loading dependencies (injected for tests; production uses the real fs) */
export interface DemoGameTemplateFs {
  readdirSync(dirPath: string, options: { withFileTypes: true }): readonly fs.Dirent[];
  readFileSync(filePath: string): Buffer;
}

const realFs: DemoGameTemplateFs = {
  readdirSync: (dirPath, options) => fs.readdirSync(dirPath, options),
  readFileSync: filePath => fs.readFileSync(filePath)
};

/**
 * Walk the template directory recursively -> manifest (relative paths in POSIX
 * form; directory entries parent before child, siblings sorted by name so the
 * plan and preview order are deterministic). A missing template root throws
 * honestly — the command side treats it as a creation failure and runs the
 * rollback/error path, never silently writing half a set.
 */
export function loadDemoGameTemplateEntries(
  templateRoot: string,
  deps: DemoGameTemplateFs = realFs
): ProjectTemplateEntry[] {
  const entries: ProjectTemplateEntry[] = [];
  const walk = (dirPath: string, relativeDir: string): void => {
    const dirents = [...deps.readdirSync(dirPath, { withFileTypes: true })]
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const dirent of dirents) {
      // Python bytecode caches are build artifacts (gitignored), never part of
      // the scaffolded project -- skip the whole dir so neither the template
      // parity walk nor project creation can pick up stray .pyc files.
      if (dirent.isDirectory() && dirent.name === '__pycache__') {
        continue;
      }
      const relativePath = relativeDir === '' ? dirent.name : `${relativeDir}/${dirent.name}`;
      if (dirent.isDirectory()) {
        entries.push({ kind: 'directory', relativePath });
        walk(path.join(dirPath, dirent.name), relativePath);
      } else if (dirent.isFile()) {
        entries.push({
          kind: 'file',
          relativePath,
          content: deps.readFileSync(path.join(dirPath, dirent.name)).toString('utf8')
        });
      }
      // Symlinks and other shapes produce nothing: the manifest only recognizes real files/directories, so the template cannot escape through links
    }
  };
  walk(templateRoot, '');
  return entries;
}

/** Template root resolution: extension install directory + relative root (for the extension.ts wiring) */
export function resolveDemoGameTemplateRoot(extensionPath: string): string {
  return path.join(extensionPath, DEMO_GAME_TEMPLATE_RELATIVE_ROOT);
}

/** Manifest type-narrowing helper (the entry union shape accepted by the plan side) */
export type DemoGameTemplateEntries = readonly ProjectTemplateEntry[];
