import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { demoAsset, REPO_ROOT } from './helpers/demoAssets';

const read = (...parts: string[]): string => fs.readFileSync(demoAsset(...parts), 'utf8');

describe('DEMO-GAME-059 ranked 1v1', () => {
  it('settles bounded ratings and maps tiers', () => {
    const probe = [
      'import ranked',
      'assert ranked.settle(0, False) == 0',
      'assert ranked.settle(0, True) == 25',
      'assert ranked.settle(100, False) == 85',
      'assert ranked.settle(0xFFFFFFFF, True) == 0xFFFFFFFF',
      'assert ranked.tier(0) == "bronze"',
      'assert ranked.tier(500) == "silver"',
      'assert ranked.tier(1000) == "gold"',
      'assert ranked.tier(2000) == "diamond"',
    ].join('\n');
    const result = spawnSync('python3', ['-c', probe], { cwd: demoAsset('scripts', 'common'), encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  });

  it('registers the independent manager, queue faces, and arena result client face', () => {
    expect(read('scripts', 'entities.xml')).toContain('<RankedMgr hasBase="true"></RankedMgr>');
    const def = read('scripts', 'entity_defs', 'RankedMgr.def');
    expect(def).toContain('<joinQueue><Arg> UINT32 </Arg></joinQueue>');
    expect(def).toContain('<onRankedDeath><Arg> UINT32 </Arg><Arg> UINT32 </Arg></onRankedDeath>');
    const combat = read('scripts', 'entity_defs', 'interfaces', 'Combat.def');
    expect(combat).toMatch(/<rankPoints>[\s\S]*?<Type> UINT32 <\/Type>[\s\S]*?<Persistent> true <\/Persistent>/);
    expect(combat).toMatch(/<onRankedResult>[\s\S]*?<Arg> UINT8 <\/Arg>[\s\S]*?<Arg> UINT32 <\/Arg>/);
  });

  it('pairs two live avatars into a kind-2 space and settles on PvP death', () => {
    const manager = read('scripts', 'base', 'RankedMgr.py');
    expect(manager).toContain('spaces.createSpace(space_index, ranked.RANKED_SPACE_KIND)');
    expect(manager).toContain('avatar.client.onRankedMatchFound(space_index)');
    expect(manager).toContain('avatar.rankPoints = ranked.settle(old, won)');
    expect(manager).toContain('avatar.writeToDB()');
    const avatar = read('scripts', 'base', 'Avatar.py');
    expect(avatar).toContain('mgr.onRankedDeath(self.id, attackerId)');
    expect(avatar).toContain('mgr.joinQueue(self.id)');
    expect(read('scripts', 'cell', 'Avatar.py')).toContain('base.onAvatarDead(attackerId)');
    const assets = [
      ['scripts', 'base', 'Avatar.py'], ['scripts', 'base', 'RankedMgr.py'],
      ['scripts', 'base', 'kbemain.py'], ['scripts', 'cell', 'Avatar.py'],
      ['scripts', 'client', 'Avatar.py'], ['scripts', 'bots', 'Avatar.py'],
      ['scripts', 'common', 'ranked.py'],
      ['scripts', 'entity_defs', 'RankedMgr.def'],
      ['scripts', 'entity_defs', 'interfaces', 'Combat.def'],
    ];
    for (const parts of assets) {
      expect(fs.readFileSync(path.join(REPO_ROOT, 'tests', 'fixtures', 'kbengine-demo-assets', ...parts))
        .equals(fs.readFileSync(demoAsset(...parts))), parts.join('/')).toBe(true);
    }
    expect(fs.readFileSync(path.join(REPO_ROOT, 'tests', 'fixtures', 'kbengine-demo-assets', 'scripts', 'entities.xml'), 'utf8'))
      .toContain('<RankedMgr hasBase="true"></RankedMgr>');
  });
});
