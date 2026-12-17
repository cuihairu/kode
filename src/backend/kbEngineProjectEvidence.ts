import * as fs from 'fs';
import * as path from 'path';

export interface WorkspaceLayoutEvidence {
  entitiesXmlPath: string | null;
  entityDefsRoot: string | null;
}

export interface WorkspaceEvidenceFs {
  isFile: (filePath: string) => boolean;
  isDirectory: (dirPath: string) => boolean;
  readDirectory: (dirPath: string) => string[];
}

const workspaceEvidenceFs: WorkspaceEvidenceFs = {
  isFile: filePath => {
    try { return fs.statSync(filePath).isFile(); } catch { return false; }
  },
  isDirectory: dirPath => {
    try { return fs.statSync(dirPath).isDirectory(); } catch { return false; }
  },
  readDirectory: dirPath => fs.readdirSync(dirPath)
};

/**
 * Layout resolution returns conventional fallback paths even when no project
 * files exist. Require actual entity metadata before treating a workspace as
 * KBEngine and allowing features to create managed `.kbengine` artifacts.
 */
export function hasKbEngineProjectEvidence(
  layout: WorkspaceLayoutEvidence,
  fileSystem: WorkspaceEvidenceFs = workspaceEvidenceFs
): boolean {
  if (layout.entitiesXmlPath && fileSystem.isFile(layout.entitiesXmlPath)) {
    return true;
  }
  const defsRoot = layout.entityDefsRoot;
  if (!defsRoot || !fileSystem.isDirectory(defsRoot)) {
    return false;
  }
  try {
    return fileSystem.readDirectory(defsRoot).some(name => path.extname(name).toLowerCase() === '.def');
  } catch {
    return false;
  }
}
