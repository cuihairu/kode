import { describe, expect, it } from 'vitest';
import { hasKbEngineProjectEvidence } from '../src/backend/kbEngineProjectEvidence';

describe('KBEngine workspace evidence', () => {
  const layout = {
    entitiesXmlPath: '/ws/scripts/entities.xml',
    entityDefsRoot: '/ws/scripts/entity_defs'
  };

  it('does not treat fallback layout paths as evidence in a plain Python workspace', () => {
    const noFiles = {
      isFile: () => false,
      isDirectory: () => false,
      readDirectory: () => []
    };
    expect(hasKbEngineProjectEvidence(layout, noFiles)).toBe(false);
  });

  it('accepts a real entities.xml or a populated entity definition directory', () => {
    const entitiesXml = {
      isFile: (filePath: string) => filePath === layout.entitiesXmlPath,
      isDirectory: () => false,
      readDirectory: () => []
    };
    expect(hasKbEngineProjectEvidence(layout, entitiesXml)).toBe(true);

    const entityDefs = {
      isFile: () => false,
      isDirectory: (dirPath: string) => dirPath === layout.entityDefsRoot,
      readDirectory: () => ['Avatar.def', 'types.xml']
    };
    expect(hasKbEngineProjectEvidence(layout, entityDefs)).toBe(true);
  });

  it('rejects an empty definitions folder and unreadable folder', () => {
    const empty = {
      isFile: () => false,
      isDirectory: () => true,
      readDirectory: () => ['types.xml', 'alias.xml']
    };
    expect(hasKbEngineProjectEvidence(layout, empty)).toBe(false);

    const unreadable = {
      ...empty,
      readDirectory: () => { throw new Error('permission denied'); }
    };
    expect(hasKbEngineProjectEvidence(layout, unreadable)).toBe(false);
  });
});
