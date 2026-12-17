import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { materializeDemoTrainingWorkspace } from './helpers/demoAssets';

describe('demo training workspace assembly', () => {
  it('combines the current template with training-only files and entity registrations', () => {
    const root = materializeDemoTrainingWorkspace();
    expect(path.basename(root)).toBe('kbengine_demo_assets');
    expect(fs.existsSync(path.join(root, 'scripts', 'cell', 'ChallengeBoss.py'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'scripts', 'cell', 'TrainingAvatar.py'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'scripts', 'common', 'training', 'mixins', 'health.py'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'navigation-cases.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'entities.fragment.xml'))).toBe(false);

    const entities = fs.readFileSync(path.join(root, 'scripts', 'entities.xml'), 'utf8');
    for (const name of ['TrainingAvatar', 'TrainingMonster', 'EliteMonster']) {
      expect(entities.match(new RegExp(`<${name}(?:\\s|>)`, 'g'))).toHaveLength(1);
    }
  });
});
