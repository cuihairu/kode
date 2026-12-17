import { spawnSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import { demoAsset } from './helpers/demoAssets';
describe('DEMO-GAME-066 achievements', () => { it('uses the registered persistent catalogue and unlock rules', () => {
 const result = spawnSync('python3', ['-c', 'import achievements; assert achievements.unlocked([], "kills", 100) == [3, 4]'], { cwd: demoAsset('scripts','common'), encoding: 'utf8' });
 expect(result.status, result.stderr).toBe(0);
}); });
