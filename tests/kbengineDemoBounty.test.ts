import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { demoAsset, REPO_ROOT } from './helpers/demoAssets';

const read = (...parts: string[]): string => fs.readFileSync(demoAsset(...parts), 'utf8');

describe('DEMO-GAME-061 gold-escrowed bounties', () => {
  it('validates bounded descriptions/rewards and enforces open, non-self acceptance', () => {
    const commonRoot = demoAsset('scripts', 'common');
    const probe = [
      'import bounties',
      'assert bounties.validate_post("  kill one monster  ", 25) == (True, "kill one monster")',
      'assert bounties.validate_post("", 25)[0] is False',
      'assert bounties.validate_post("x" * 121, 25)[0] is False',
      'assert bounties.validate_post("悬赏" * 21, 25)[0] is False',
      'assert bounties.validate_post("ok", 0)[0] is False',
      'assert bounties.validate_post("ok", True)[0] is False',
      'assert bounties.can_accept(0, 1, 2, 0) == (True, "")',
      'assert bounties.can_accept(0, 1, 1, 0) == (False, "self-accept")',
      'assert bounties.can_accept(1, 1, 2, 0) == (False, "not-open")',
      'assert bounties.can_accept(0, 1, 2, 99) == (False, "already-accepted")',
      'assert bounties.TARGET_KILLS == 1',
    ].join('\n');
    const result = spawnSync('python3', ['-c', probe], { cwd: commonRoot, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  });

  it('registers a persistent base-only Bounty entity and stable UINT64 identity', () => {
    const entities = read('scripts', 'entities.xml');
    expect(entities).toMatch(/<Bounty hasBase="true"><\/Bounty>/);
    const def = read('scripts', 'entity_defs', 'Bounty.def');
    for (const field of ['posterDbid', 'posterName', 'description', 'rewardGold', 'status', 'acceptorDbid', 'acceptorName', 'killProgress']) {
      const start = def.indexOf(`<${field}>`);
      const next = def.indexOf(`</${field}>`, start);
      expect(start, field).toBeGreaterThanOrEqual(0);
      expect(def.slice(start, next)).toContain('<Persistent> true </Persistent>');
    }
    const avatarDef = read('scripts', 'entity_defs', 'interfaces', 'BountyHunter.def');
    expect(avatarDef).toMatch(/<acceptedBountyId>[\s\S]*?<Type> UINT64 <\/Type>[\s\S]*?<Persistent> true <\/Persistent>/);
    expect(avatarDef).toMatch(/<reqAcceptBounty>[\s\S]*?<Arg> UINT64 <\/Arg>/);
    expect(avatarDef).toMatch(/<reqTurnInBounty>[\s\S]*?<Arg> UINT64 <\/Arg>/);
  });

  it('escrows the post, accepts once, counts Monster kills and pays only after readiness', () => {
    const avatar = read('scripts', 'base', 'Avatar.py');
    expect(avatar).toContain('"description": normalized, "rewardGold": a2, "status": 5');
    expect(avatar).toContain('self.cell.bountyEscrow(saved.databaseID, saved.rewardGold)');
    expect(avatar).toContain('bounty.status = 0');
    expect(avatar).toContain('self._bountyEscrowWritePending');
    expect(avatar).toContain('saved.broadcastBoard()');
    expect(avatar).toContain('bounty.status = 3  # durable claim reservation');
    expect(avatar).toContain('self.cell.bountyPay(saved.databaseID, saved.rewardGold)');
    expect(avatar).toContain('bounty.onBountyKill(self.databaseID)');
    const monster = read('scripts', 'cell', 'Monster.py');
    expect(monster).toContain('killer.base.onBountyKill()');
    const bounty = read('scripts', 'base', 'Bounty.py');
    expect(bounty).toContain('self.destroy(True)');
    expect(bounty).toContain('BOUNTY_RESULT_READY');
    const cell = read('scripts', 'cell', 'Avatar.py');
    expect(cell).toContain('self.bag.gold -= reward');
    expect(cell).toContain('self.bag.lastBountyEscrowId = bountyDbid');
    expect(cell).toContain('self.bag.gold += reward');
    expect(cell).toContain('if getattr(self.bag, "lastBountyCreditId", 0) == bountyDbid:');
    expect(read('scripts', 'entity_defs', 'components', 'Inventory.def')).toMatch(/<lastBountyCreditId>[\s\S]*?<Type> UINT64 <\/Type>[\s\S]*?<Persistent> true <\/Persistent>/);
  });

  it('sends board snapshots and results with matching client/bots signatures', () => {
    const def = read('scripts', 'entity_defs', 'interfaces', 'BountyHunter.def');
    expect(def).toMatch(/<onBountyPosted>[\s\S]*?<Arg> UINT64 <\/Arg>[\s\S]*?<Arg> UINT8 <\/Arg>[\s\S]*?<Arg> UINT8 <\/Arg>/);
    const client = read('scripts', 'client', 'Avatar.py');
    const bots = read('scripts', 'bots', 'Avatar.py');
    expect(client).toMatch(/def onBountyPosted\(self, bountyDbid, posterName, description,[\s\S]*?rewardGold, status, killProgress\):/);
    expect(bots).toMatch(/def onBountyPosted\(self, bountyDbid, posterName, description,[\s\S]*?rewardGold, status, killProgress\):/);
    expect(client).toContain('def onBountyResult(self, result, bountyDbid):');
    expect(bots).toContain('def onBountyResult(self, result, bountyDbid):');
    const assets = [
      ['scripts', 'base', 'Avatar.py'], ['scripts', 'base', 'Bounty.py'],
      ['scripts', 'cell', 'Avatar.py'], ['scripts', 'cell', 'Monster.py'],
      ['scripts', 'client', 'Avatar.py'], ['scripts', 'bots', 'Avatar.py'],
      ['scripts', 'common', 'bounties.py'], ['scripts', 'entity_defs', 'Bounty.def'],
      ['scripts', 'entity_defs', 'components', 'Inventory.def'],
      ['scripts', 'entity_defs', 'interfaces', 'BountyHunter.def'],
    ];
    for (const parts of assets) {
      const fixture = fs.readFileSync(path.join(REPO_ROOT, 'tests', 'fixtures', 'kbengine-demo-assets', ...parts));
      expect(fixture.equals(fs.readFileSync(demoAsset(...parts))), parts.join('/')).toBe(true);
    }
    const fixtureEntities = fs.readFileSync(path.join(REPO_ROOT, 'tests', 'fixtures', 'kbengine-demo-assets', 'scripts', 'entities.xml'), 'utf8');
    expect(fixtureEntities).toContain('<Bounty hasBase="true"></Bounty>');
  });
});
