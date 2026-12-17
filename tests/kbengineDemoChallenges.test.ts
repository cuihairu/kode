import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from './helpers/demoAssets';

const templateRoot = path.join(REPO_ROOT, 'templates', 'assets', 'scripts');
const fixtureRoot = path.join(REPO_ROOT, 'tests', 'fixtures', 'kbengine-demo-assets', 'scripts');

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

  it('registers challenge entry, persistent first clears, bosses, and mirrored assets', () => {
    const def = fs.readFileSync(path.join(templateRoot, 'entity_defs', 'interfaces', 'ChallengeGoer.def'), 'utf8');
    expect(def).toContain('<Persistent> true </Persistent>');
    expect(def).toContain('<reqStartChallenge><Exposed> true </Exposed><Arg> UINT8 </Arg></reqStartChallenge>');
    const boss = fs.readFileSync(path.join(templateRoot, 'cell', 'ChallengeBoss.py'), 'utf8');
    expect(boss).toContain('base.onWorldBossDamage');
    expect(boss).toContain('base.onChallengeBossKilled');
    for (const rel of [
      'base/Avatar.py', 'base/ChallengeMgr.py', 'base/Space.py', 'base/Spaces.py', 'base/kbemain.py',
      'bots/Avatar.py', 'bots/ChallengeBoss.py', 'cell/ChallengeBoss.py', 'cell/Space.py',
      'client/Avatar.py', 'client/ChallengeBoss.py', 'common/challenges.py', 'entity_defs/Avatar.def',
      'entity_defs/ChallengeBoss.def', 'entity_defs/ChallengeMgr.def', 'entity_defs/Space.def',
      'entity_defs/interfaces/ChallengeGoer.def',
    ]) {
      expect(fs.readFileSync(path.join(fixtureRoot, rel)).equals(fs.readFileSync(path.join(templateRoot, rel))), rel).toBe(true);
    }
    expect(fs.readFileSync(path.join(fixtureRoot, 'entities.xml'), 'utf8')).toContain('<ChallengeBoss hasCell="true" hasClient="true"></ChallengeBoss>');
    expect(fs.readFileSync(path.join(fixtureRoot, 'entities.xml'), 'utf8')).toContain('<ChallengeMgr hasBase="true"></ChallengeMgr>');
  });
});
