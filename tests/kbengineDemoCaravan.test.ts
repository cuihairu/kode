import { spawnSync } from 'child_process';
import * as fs from 'fs';
import { describe, expect, it } from 'vitest';
import { demoAsset } from './helpers/demoAssets';

const read = (...parts: string[]): string => fs.readFileSync(demoAsset(...parts), 'utf8');

describe('DEMO-GAME-063 caravan escort and raiding', () => {
  it('has a bounded route checkpoint rule and a configured escort quest/NPC offer', () => {
    const probe = [
      'import caravans, quests, npcs',
      'assert len(caravans.CARAVAN_ROUTE) == 3',
      'assert caravans.progress_after_checkpoint(0, 3) == 1',
      'assert caravans.progress_after_checkpoint(3, 3) == 3',
      'assert quests.quest_def("q-caravan-escort")["goalType"] == quests.GOAL_ESCORT',
      'assert quests.quest_ready(quests.GOAL_ESCORT, 3, 3)',
      'assert npcs.offer_check("n-caravan-dispatch", "q-caravan-escort") == (True, "")',
    ].join('\n');
    const result = spawnSync('python3', ['-c', probe], { cwd: demoAsset('scripts', 'common'), encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  });

  it('persists Task checkpoints, spawns a visible route target, and drops cargo on raids', () => {
    const task = read('scripts', 'base', 'Task.py');
    expect(task).toContain('def setCaravanProgress(self, progress):');
    expect(task).toContain('owner.onCaravanReady(self.databaseID)');
    const carrier = read('scripts', 'cell', 'Caravan.py');
    expect(carrier).toContain('attacker.base.onCaravanRaided');
    expect(carrier).toContain('CaravanWreck');
    expect(carrier).toContain('CARAVAN_ESCORT_RADIUS');
    const iface = read('scripts', 'entity_defs', 'interfaces', 'QuestTaker.def');
    expect(iface).toContain('<startCaravan><Arg> UINT64 </Arg><Arg> UINT32 </Arg></startCaravan>');
    const entities = read('scripts', 'entities.xml');
    expect(entities).toContain('<Caravan hasCell="true" hasClient="true"></Caravan>');
    expect(entities).toContain('<CaravanWreck hasCell="true" hasClient="true"></CaravanWreck>');
  });
});
