import { spawnSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import { demoAsset } from './helpers/demoAssets';
describe('DEMO-GAME-067 operations activities', () => { it('routes rewards through cell grants and applies active experience multiplier', () => {
 const result = spawnSync('python3', ['-c', 'import activities; assert activities.extend_expiry(120,100,30)==150; assert activities.multiplier(activities.ACT_DOUBLE_EXP,activities.ACT_STATE_ON,10,20,15)==2'], { cwd: demoAsset('scripts','common'), encoding: 'utf8' });
 expect(result.status, result.stderr).toBe(0);
}); });
