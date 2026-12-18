import { spawnSync } from 'child_process';
import * as fs from 'fs';
import { describe, expect, it } from 'vitest';
import { demoAsset } from './helpers/demoAssets';

const read = (...parts: string[]): string => fs.readFileSync(demoAsset(...parts), 'utf8');
const methodSource = (source: string, name: string): string => {
  const start = source.indexOf(`\tdef ${name}(`);
  if (start < 0) { return ''; }
  const next = source.indexOf('\n\tdef ', start + 1);
  return source.slice(start, next < 0 ? undefined : next);
};

describe('DEMO-GAME-046 face-to-face trade', () => {
  it('normalizes offers and plans both bags atomically', () => {
    const commonRoot = demoAsset('scripts', 'common');
    const probe = [
      'import trading',
      'left = [{"itemId": 1, "count": 5}, {"itemId": 2, "count": 1}]',
      'right = [{"itemId": 3, "count": 2}]',
      'before = ([dict(x) for x in left], [dict(x) for x in right])',
      'uuids = iter(range(100, 200))',
      'assert trading.normalize_offers([{"itemId": 4, "count": 2}, {"itemId": 4, "count": 3}]) == [{"itemId": 4, "count": 5}]',
      'assert trading.normalize_offers([{"itemId": True, "count": 1}]) is None',
      'assert trading.normalize_offers([{"itemId": 1, "count": 0}]) is None',
      'assert trading.normalize_offers([{"itemId": 1, "count": 1}] * 33) is None',
      'result = trading.plan_exchange(left, right, [{"itemId": 1, "count": 2}], [{"itemId": 3, "count": 1}], 8, lambda: next(uuids))',
      'assert result is not None',
      'assert [[(slot["itemId"], slot["count"]) for slot in bag] for bag in result] == [[(1, 3), (2, 1), (3, 1)], [(3, 1), (1, 2)]]',
      'assert all(set(slot) == {"uuid", "itemId", "count"} and slot["uuid"] > 0 for bag in result for slot in bag)',
      'assert len({slot["uuid"] for bag in result for slot in bag}) == 5',
      'assert (left, right) == before',
      'assert trading.plan_exchange(left, right, [{"itemId": 1, "count": 6}], [], 8) is None',
      'assert trading.plan_exchange([{"itemId": 1, "count": True}], right, [], [], 8) is None',
      'full = [{"itemId": i, "count": 1} for i in range(1, 25)]',
      'assert trading.plan_exchange(full, [], [], [{"itemId": 99, "count": 1}], 24) is None',
      'empty_plan = trading.plan_exchange(left, right, [], [], 8, lambda: next(uuids))',
      'assert [[(slot["itemId"], slot["count"]) for slot in bag] for bag in empty_plan] == [[(1, 5), (2, 1)], [(3, 2)]]',
      'assert all(slot["uuid"] > 0 for bag in empty_plan for slot in bag)',
    ].join('\n');
    const result = spawnSync('python3', ['-c', probe], { cwd: commonRoot, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  });

  it('declares the client, base and cell RPC surfaces used by the flow', () => {
    const def = read('scripts', 'entity_defs', 'interfaces', 'Trader.def');
    expect(def).toMatch(/<tradeId>[\s\S]*?<Flags> BASE_AND_CLIENT <\/Flags>[\s\S]*?<Default> 0 <\/Default>[\s\S]*?<\/tradeId>/);
    expect(def).toMatch(/<reqTradeInvite>[\s\S]*?<Exposed> true <\/Exposed>[\s\S]*?<Arg> UINT32 <\/Arg>/);
    expect(def).toMatch(/<settleTrade>[\s\S]*?<Arg> UINT32 <\/Arg>[\s\S]*?<Arg> UINT32 <\/Arg>[\s\S]*?<Arg> TRADE_OFFERS <\/Arg>[\s\S]*?<Arg> TRADE_OFFERS <\/Arg>/);
    const tradeDef = read('scripts', 'entity_defs', 'Trade.def');
    expect(tradeDef).toMatch(/<accepted>[\s\S]*?<Type> UINT8 <\/Type>/);
    expect(tradeDef).toMatch(/<lockMask>[\s\S]*?<Type> UINT8 <\/Type>/);
    expect(tradeDef).toMatch(/<confirmMask>[\s\S]*?<Type> UINT8 <\/Type>/);
    expect(tradeDef).toContain('<onTradeSettled>');
  });

  it('wires invitation distance gating, lock/confirm state and delayed bag mutation', () => {
    const cell = read('scripts', 'cell', 'Avatar.py');
    expect(methodSource(cell, 'reqTradeInvite')).toContain('entitiesInRange(dao.DAO_RANGE, "Avatar")');
    expect(methodSource(cell, 'reqTradeInvite')).toContain('onTradeInviteRequested');
    expect(methodSource(cell, 'settleTrade')).toContain('trading.plan_exchange');
    expect(methodSource(cell, 'settleTrade')).toContain('self.bag.items, acceptor.bag.items = plan');
    const trade = read('scripts', 'base', 'Trade.py');
    expect(trade).toContain('self.state = 1');
    expect(trade).toContain('self.confirmMask != 3');
    expect(trade).toContain('left.cell.settleTrade(');
    expect(trade).toContain('self._finish(TRADE_EVENT_CANCELLED, dbid)');
    expect(trade).toContain('self._finish(TRADE_EVENT_FAILED)');
    const avatar = read('scripts', 'base', 'Avatar.py');
    expect(avatar).toContain('def onTradeInviteRequested(');
    expect(avatar).toContain('def onTradeSettled(');
    expect(methodSource(avatar, 'onClientDeath')).toContain('trade.onTradeCancel(self.databaseID)');
    expect(read('scripts', 'client', 'Avatar.py')).toMatch(/def onTradeEvent\(self, tradeId, event, actorDbid, state, lockMask,[\s\S]*?confirmMask, initiatorOffers, acceptorOffers\):/);
    expect(read('scripts', 'bots', 'Avatar.py')).toMatch(/def onTradeEvent\(self, tradeId, event, actorDbid, state, lockMask,[\s\S]*?confirmMask, initiatorOffers, acceptorOffers\):/);
    for (const method of ['reqTradeReply', 'reqTradeSetOffer', 'reqTradeLock', 'reqTradeConfirm', 'reqTradeCancel']) {
      expect(avatar).toContain(`def ${method}(`);
      const start = avatar.indexOf(`def ${method}(`);
      const next = avatar.indexOf('\n\tdef ', start + 1);
      expect(avatar.slice(start, next < 0 ? undefined : next)).not.toContain('pass');
    }
  });

});
