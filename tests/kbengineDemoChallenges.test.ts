import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { demoAsset } from './helpers/demoAssets';

const templateRoot = demoAsset('scripts');

describe('DEMO-GAME-065 challenges and world boss', () => {
  it('pins four increasingly difficult modes, clear grades, and world-boss ranking', () => {
    const result = spawnSync('python3', ['-c', [
      'import challenges',
      'assert [challenges.challenge_mode(i)["spaceKind"] for i in range(1, 5)] == [4, 5, 6, 7]',
      'assert [challenges.challenge_mode(i)["ticket"] for i in range(1, 5)] == [25, 50, 75, 100]',
      'assert challenges.challenge_rank(60) == 1 and challenges.challenge_rank(181) == 3',
      'assert challenges.challenge_reward(1, 30, True) == 460',
      'assert challenges.world_boss_ranking({"9": 10, "2": 10}) == [(2, 10), (9, 10)]',
    ].join('\n')], { cwd: path.join(templateRoot, 'common'), encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  });

  it('registers challenge entry, persistent first clears, and bosses', () => {
    const def = fs.readFileSync(path.join(templateRoot, 'entity_defs', 'interfaces', 'ChallengeGoer.def'), 'utf8');
    expect(def).toContain('<Persistent> true </Persistent>');
    expect(def).toContain('<reqStartChallenge><Exposed> true </Exposed><Arg> UINT8 </Arg></reqStartChallenge>');
    const boss = fs.readFileSync(path.join(templateRoot, 'cell', 'ChallengeBoss.py'), 'utf8');
    expect(boss).toContain('base.onWorldBossDamage');
    expect(boss).toContain('base.onChallengeBossKilled');
  });
});
