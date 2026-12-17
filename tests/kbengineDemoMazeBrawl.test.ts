import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { demoAsset } from './helpers/demoAssets';

const templateRoot = demoAsset('scripts');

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

  it('registers queue, death settlement, and instance setup', () => {
    const mgr = fs.readFileSync(path.join(templateRoot, 'base', 'MazeMgr.py'), 'utf8');
    expect(mgr).toContain('def onMazeDeath(self, loserId, attackerId):');
    expect(mgr).toContain('avatar.client.onMazeResult(rank, reward)');
    expect(mgr).toContain('entity_id not in match["returned"]');
    const combat = fs.readFileSync(path.join(templateRoot, 'entity_defs', 'interfaces', 'Combat.def'), 'utf8');
    expect(combat).toContain('<reqJoinMazeQueue><Exposed> true </Exposed></reqJoinMazeQueue>');
    const space = fs.readFileSync(path.join(templateRoot, 'base', 'Space.py'), 'utf8');
    expect(space).toContain('self.cell.setupMaze(self.spaceIndex)');
    const entities = fs.readFileSync(path.join(templateRoot, 'entities.xml'), 'utf8');
    expect(entities).toContain('<MazeMgr hasBase="true"></MazeMgr>');
  });
});
