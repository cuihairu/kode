import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { demoAsset, REPO_ROOT } from './helpers/demoAssets';

const read = (...parts: string[]): string => fs.readFileSync(demoAsset(...parts), 'utf8');
const methodSource = (source: string, name: string): string => {
  const start = source.indexOf(`\tdef ${name}(`);
  if (start < 0) { return ''; }
  const next = source.indexOf('\n\tdef ', start + 1);
  return source.slice(start, next < 0 ? undefined : next);
};

describe('DEMO-GAME-050 flying mounts', () => {
  it('Ride.def declares persistent roster, client mount state, cell speed and server methods', () => {
    const def = read('scripts', 'entity_defs', 'interfaces', 'Ride.def');
    expect(def).toMatch(/<rides>[\s\S]*?<Type>\s*RIDES\s*<\/Type>[\s\S]*?<Flags>\s*BASE\s*<\/Flags>[\s\S]*?<Persistent>\s*true\s*<\/Persistent>/);
    expect(def).toMatch(/<ridingId>[\s\S]*?<Flags>\s*BASE_AND_CLIENT\s*<\/Flags>/);
    expect(def).toMatch(/<flySpeed>[\s\S]*?<Flags>\s*CELL_PUBLIC\s*<\/Flags>/);
    expect(def).toMatch(/<reqRideOn>[\s\S]*?<Exposed>\s*true\s*<\/Exposed>[\s\S]*?<Arg>\s*UINT16\s*<\/Arg>/);
    expect(def).toMatch(/<reqRideOff>[\s\S]*?<Exposed>\s*true\s*<\/Exposed>/);
    expect(def).toMatch(/<setFlySpeed>[\s\S]*?<Exposed>\s*true\s*<\/Exposed>[\s\S]*?<Arg>\s*UINT16\s*<\/Arg>/);
  });

  it('starter roster has sword and craft samples; mount lookup rejects invalid or unowned IDs', () => {
    const commonRoot = demoAsset('scripts', 'common');
    const probe = [
      'import json, rides',
      'rows = rides.starter_rides()',
      'rows[0]["name"] = "mutated"',
      'fresh = rides.starter_rides()',
      'assert fresh[0] == {"rideId": 1, "name": "青云剑", "kind": 0, "speed": 8}',
      'assert fresh[1] == {"rideId": 2, "name": "机关飞舟", "kind": 1, "speed": 6}',
      'assert rides.mount_state(fresh, 1) == (1, 8)',
      'assert rides.mount_state(fresh, 2) == (2, 6)',
      'assert rides.mount_state(fresh, 99) is None',
      'assert rides.mount_state(fresh, True) is None',
      'assert rides.mount_state([{"rideId": 3, "name": "bad", "kind": 9, "speed": 8}], 3) is None',
      'print(json.dumps({"rides": fresh}, ensure_ascii=False))'
    ].join('\n');
    const result = spawnSync('python3', ['-c', probe], { cwd: commonRoot, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).rides).toHaveLength(2);
  });

  it('base persists mount/unmount, seeds only an empty roster, and restores speed on cell creation', () => {
    const base = read('scripts', 'base', 'Avatar.py');
    expect(methodSource(base, 'onClientEnabled')).toMatch(/if not getattr\(self, "rides", None\):[\s\S]{0,180}self\.rides = ride_rules\.starter_rides\(\)[\s\S]{0,80}self\.writeToDB\(\)/);
    expect(methodSource(base, 'reqRideOn')).toMatch(/ride_rules\.mount_state[\s\S]{0,300}self\.ridingId = ride_id[\s\S]{0,150}self\.writeToDB\(\)/);
    expect(methodSource(base, 'reqRideOff')).toMatch(/self\.ridingId = 0[\s\S]{0,120}self\.writeToDB\(\)/);
    expect(methodSource(base, 'onGetCell')).toContain('self._syncRideCellSpeed()');
  });

  it('cell owns the public speed and applies it to authoritative movement', () => {
    const cell = read('scripts', 'cell', 'Avatar.py');
    expect(cell).toMatch(/def setFlySpeed\(self, speed\):[\s\S]{0,250}self\.flySpeed = speed/);
    expect(cell).toMatch(/def _movementVelocity\(self, walkingSpeed\):[\s\S]{0,220}return max\(walkingSpeed, rideSpeed\)/);
    expect(cell).toMatch(/self\.moveToPoint\([\s\S]{0,140}self\._movementVelocity\(NPC_WALK_SPEED\)/);
    expect(cell).toMatch(/self\.moveToPoint\([\s\S]{0,140}self\._movementVelocity\(DEMO_BOTS_MOVE_VELOCITY\)/);
  });

  it('template and demo fixture remain byte-identical for the runnable ride assets', () => {
    const assets = [
      ['scripts', 'base', 'Avatar.py'],
      ['scripts', 'cell', 'Avatar.py'],
      ['scripts', 'common', 'rides.py'],
      ['scripts', 'entity_defs', 'interfaces', 'Ride.def']
    ];
    for (const parts of assets) {
      const template = fs.readFileSync(demoAsset(...parts));
      const fixture = fs.readFileSync(path.join(REPO_ROOT, 'tests', 'fixtures', 'kbengine-demo-assets', ...parts));
      expect(fixture.equals(template), parts.join('/')).toBe(true);
    }
  });
});
