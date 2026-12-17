import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { demoAsset, REPO_ROOT } from './helpers/demoAssets';

const read = (...parts: string[]): string => fs.readFileSync(demoAsset(...parts), 'utf8');
const templateRead = (...parts: string[]): string => fs.readFileSync(
  path.join(REPO_ROOT, 'templates', 'assets', ...parts), 'utf8');

describe('DEMO-GAME-062 mercenaries', () => {
  it('uses the generated mercenary catalog and persists roster plus hire recovery state', () => {
    const table = templateRead('scripts', 'data', 'config', 'GameTables.py');
    for (const key of ['swordsman', 'archer', 'guardian']) expect(table).toContain(`'name': '${key}'`);
    expect(table).toContain("'hireCost': 100");
    expect(table).toContain("'realm': 1");
    expect(table).toContain("'realm': 2");
    const def = read('scripts', 'entity_defs', 'interfaces', 'MercCaptain.def');
    expect(def).toMatch(/<mercList>[\s\S]*?<Type> MERCS <\/Type>[\s\S]*?<Persistent> true <\/Persistent>/);
    expect(def).toMatch(/<hiredMercId>[\s\S]*?<Type> UINT16 <\/Type>[\s\S]*?<Persistent> true <\/Persistent>/);
    for (const field of ['pendingMercHireId', 'pendingMercHireToken', 'mercHireSeq']) {
      expect(def).toMatch(new RegExp(`<${field}>[\\s\\S]*?<Persistent> true <\\/Persistent>`));
    }
  });

  it('registers a cell-only mercenary and idempotent hire debit receipt', () => {
    expect(read('scripts', 'entities.xml')).toContain('<Mercenary hasCell="true"></Mercenary>');
    const def = read('scripts', 'entity_defs', 'Mercenary.def');
    for (const field of ['mercId', 'ownerEntityId', 'hp', 'attack']) expect(def).toContain(`<${field}>`);
    expect(read('scripts', 'entity_defs', 'components', 'Inventory.def'))
      .toMatch(/<lastMercHireToken>[\s\S]*?<Type> UINT64 <\/Type>[\s\S]*?<Persistent> true <\/Persistent>/);
    const cell = read('scripts', 'cell', 'Avatar.py');
    expect(cell).toContain('self.bag.lastMercHireToken = token');
    expect(cell).toContain('KBEngine.createEntity("Mercenary", self.spaceID');
  });

  it('supports hire recovery, dismissal, summon restore, and owner-attributed Monster assists', () => {
    const avatar = read('scripts', 'base', 'Avatar.py');
    expect(avatar).toContain('self.cell.mercHireCost(token, int(merc["hireCost"]))');
    expect(avatar).toContain(`"realm": merc["realm"]`);
    expect(avatar).toContain('def _restoreMercenary(self):');
    expect(avatar).toContain('self.cell.summonMerc(merc_id)');
    expect(avatar).toContain('self.cell.dismissMerc(merc_id)');
    const merc = read('scripts', 'cell', 'Mercenary.py');
    expect(merc).toContain('best.receiveDamage(self.attack, self.ownerEntityId)');
    const paths = [
      ['scripts', 'base', 'Avatar.py'], ['scripts', 'cell', 'Avatar.py'],
      ['scripts', 'cell', 'Mercenary.py'],
      ['scripts', 'entity_defs', 'components', 'Inventory.def'],
      ['scripts', 'entity_defs', 'interfaces', 'MercCaptain.def'],
      ['scripts', 'entity_defs', 'Mercenary.def'],
      ['scripts', 'data', 'config', 'GameTables.py'],
    ];
    for (const parts of paths) {
      expect(fs.readFileSync(path.join(REPO_ROOT, 'tests', 'fixtures', 'kbengine-demo-assets', ...parts))
        .equals(fs.readFileSync(demoAsset(...parts))), parts.join('/')).toBe(true);
    }
  });
});
