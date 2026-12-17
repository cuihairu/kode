import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from './helpers/demoAssets';

const templateRoot = path.join(REPO_ROOT, 'templates', 'assets', 'scripts');
const fixtureRoot = path.join(REPO_ROOT, 'tests', 'fixtures', 'kbengine-demo-assets', 'scripts');

describe('DEMO-GAME-064 maze brawl', () => {
  it('defines a dedicated space kind and descending placement rewards', () => {
    const result = spawnSync('python3', ['-c', [
      'import maze_brawl',
      'assert maze_brawl.MAZE_SPACE_KIND == 3',
      'assert [maze_brawl.placement_reward(rank) for rank in range(1, 5)] == [500, 300, 180, 100]',
      'assert maze_brawl.elimination_rank(3) == 4',
    ].join('\n')], { cwd: path.join(templateRoot, 'common'), encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  });

  it('registers queue, death settlement, instance setup, and mirrored demo assets', () => {
    const mgr = fs.readFileSync(path.join(templateRoot, 'base', 'MazeMgr.py'), 'utf8');
    expect(mgr).toContain('def onMazeDeath(self, loserId, attackerId):');
    expect(mgr).toContain('avatar.client.onMazeResult(rank, reward)');
    expect(mgr).toContain('entity_id not in match["returned"]');
    const combat = fs.readFileSync(path.join(templateRoot, 'entity_defs', 'interfaces', 'Combat.def'), 'utf8');
    expect(combat).toContain('<reqJoinMazeQueue><Exposed> true </Exposed></reqJoinMazeQueue>');
    const space = fs.readFileSync(path.join(templateRoot, 'base', 'Space.py'), 'utf8');
    expect(space).toContain('self.cell.setupMaze()');
    const entities = fs.readFileSync(path.join(templateRoot, 'entities.xml'), 'utf8');
    expect(entities).toContain('<MazeMgr hasBase="true"></MazeMgr>');
    const fixtureEntities = fs.readFileSync(path.join(fixtureRoot, 'entities.xml'), 'utf8');
    expect(fixtureEntities).toContain('<MazeMgr hasBase="true"></MazeMgr>');
    for (const rel of [
      'base/Avatar.py', 'base/MazeMgr.py', 'base/Space.py', 'base/kbemain.py',
      'bots/Avatar.py', 'cell/Space.py', 'client/Avatar.py', 'common/maze_brawl.py',
      'entity_defs/MazeMgr.def', 'entity_defs/Space.def',
      'entity_defs/interfaces/Combat.def',
    ]) {
      const template = fs.readFileSync(path.join(templateRoot, rel));
      const fixture = fs.readFileSync(path.join(fixtureRoot, rel));
      expect(fixture.equals(template), rel).toBe(true);
    }
  });
});
