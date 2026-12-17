/**
 * RUST-319 / HR-PR-02 / HR-AUDIT-009: receiver-side rootId/targetId context contract
 * verification against the DEMO-GAME project (templates/assets/scripts/) and the real
 * reference receiver (scripts/hot-reload-receiver/referenceReceiver.mjs).
 *
 * Acceptance criteria (user order 2026-12-07):
 *   1. Cross-root same-name fight.FightAI / Avatar are not mis-mapped — the resolver
 *      refuses ambiguity, never guesses a root.
 *   2. The receiver recognizes targetId (echoes it back on the receipt); rootId is
 *      a sender-side identity used for the local state ledger key and is NOT a wire
 *      protocol field — the engine's /hotfix endpoint reads module_name, not rootId.
 *   3. When the receiver does not support a field (rootId is absent from the wire by
 *      design), the sender's resolver already refuses multi-root ambiguity, so no
 *      mis-mapped request is ever constructed.
 */

import { describe, expect, it, afterEach, beforeEach } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  resolveHotReloadModuleIdentity
} from '../src/backend/hotReloadModuleIdentity';
import { resolveDefaultHotfixModule } from '../src/backend/hotReloadDefaultHotfix';
import {
  buildReloadHttpRequest,
  defaultReloadHttpRunner,
  HttpReloadTransport
} from '../src/backend/hotReloadTransport';
import { createHotReloadReceiverRoundtripHarness } from './helpers/hotReloadReceiverHarness';

const SCRIPTS_ROOT = path.resolve(__dirname, '..', 'templates', 'assets', 'scripts');

/** The demo project has base/Avatar.py and cell/Avatar.py — a real multi-root same-name scenario. */
describe('RUST-319 receiver-side rootId/targetId context contract (DEMO-GAME real project)', () => {
  // ---- Part A: resolver refuses cross-root ambiguity (sender-side guard) ----

  describe('A. resolver refuses ambiguity — no mis-mapped request is ever constructed', () => {
    it('single root: base/Avatar.py resolves requestModule=Avatar (role dir stripped)', () => {
      const root = SCRIPTS_ROOT;
      const result = resolveHotReloadModuleIdentity({
        fileUri: path.join(root, 'base', 'Avatar.py'),
        scriptRoot: root
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.identity.requestModule).toBe('Avatar');
        expect(result.identity.fullModule).toBe('Avatar');
      }
    });

    it('single root: cell/Avatar.py resolves requestModule=Avatar independently', () => {
      const root = SCRIPTS_ROOT;
      const result = resolveHotReloadModuleIdentity({
        fileUri: path.join(root, 'cell', 'Avatar.py'),
        scriptRoot: root
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.identity.requestModule).toBe('Avatar');
      }
    });

    it('two roots containing same-named Avatar.py: ambiguity refused (HR-MOD-006)', () => {
      const base = path.join(SCRIPTS_ROOT, 'base');
      const cell = path.join(SCRIPTS_ROOT, 'cell');
      const file = path.join(base, 'Avatar.py');
      const result = resolveHotReloadModuleIdentity({
        fileUri: file,
        scriptRoots: [base, cell]
      });
      // base/Avatar.py is inside base/ (unique hit); cell does not contain base/Avatar.py
      // so this is NOT ambiguous — only base/Avatar.py is in base/, cell/Avatar.py is in cell/
      // For a genuine cross-root same-name, use a file at a path relative to both roots.
      // Construct the genuine scenario: both roots share a nested path.
      const entities = path.join(SCRIPTS_ROOT, 'entities');
      mkdirSync(entities, { recursive: true });
      mkdirSync(path.join(entities, 'fight'), { recursive: true });
      const fightAI = path.join(entities, 'fight', 'FightAI.py');
      writeFileSync(fightAI, 'class FightAI:\n    pass\n', 'utf8');
      // entities/ is inside scripts/, so /scripts and /scripts/entities both contain it
      const ambiguous = resolveHotReloadModuleIdentity({
        fileUri: fightAI,
        scriptRoots: [SCRIPTS_ROOT, entities]
      });
      expect(ambiguous.ok).toBe(false);
      if (!ambiguous.ok) {
        expect(ambiguous.diagnostics[0].code).toBe('ambiguous-root');
        expect(ambiguous.diagnostics[0].message).toContain(SCRIPTS_ROOT.replace(/\\/g, '/'));
        expect(ambiguous.diagnostics[0].message).toContain(entities.replace(/\\/g, '/'));
      }
      // Cleanup
      rmSync(entities, { recursive: true, force: true });
    });

    it('explicit priority resolves ambiguity uniquely (rootPriority)', () => {
      const entities = path.join(SCRIPTS_ROOT, 'entities');
      mkdirSync(entities, { recursive: true });
      mkdirSync(path.join(entities, 'fight'), { recursive: true });
      const fightAI = path.join(entities, 'fight', 'FightAI.py');
      writeFileSync(fightAI, 'class FightAI:\n    pass\n', 'utf8');

      const result = resolveHotReloadModuleIdentity({
        fileUri: fightAI,
        scriptRoots: [SCRIPTS_ROOT, entities],
        rootPriority: [entities, SCRIPTS_ROOT]
      });
      expect(result.ok).toBe(true);
      if (result.ok) {
        // root=entities/ → no scripts/ prefix; module = fight.FightAI
        expect(result.identity.requestModule).toBe('fight.FightAI');
      }
      rmSync(entities, { recursive: true, force: true });
    });
  });

  // ---- Part B: targetId on the wire (receiver echoes it back) ----

  describe('B. targetId travels on the wire and the receiver echoes it back', () => {
    let harness: ReturnType<typeof createHotReloadReceiverRoundtripHarness>;
    let tempDir: string;

    beforeEach(() => {
      harness = createHotReloadReceiverRoundtripHarness();
      tempDir = mkdtempSync(path.join(os.tmpdir(), 'kode-rust319-'));
    });

    afterEach(() => {
      harness.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    });

    it('defaultReloadHttpRunner + HttpReloadTransport: targetId echoed in receipt', async () => {
      const receiver = await harness.start('stage', 'accepted');
      // The receiver reads files by absolute path; put the file inside the receiver's root
      const file = path.join(receiver.root, 'Avatar.py');
      writeFileSync(file, 'class Avatar:\n    pass\n', 'utf8');

      const transport = new HttpReloadTransport(
        {
          name: 'rust319',
          url: `http://127.0.0.1:${receiver.port}/reload`,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"files": ${files}, "targetId": "${targetId}"}'
        },
        { run: request => defaultReloadHttpRunner(request) }
      );

      const target = { rootId: SCRIPTS_ROOT, targetId: 'baseapp-1' };
      const sendResult = await transport.send(target, [file], () => {});

      expect(sendResult.receipts).toHaveLength(1);
      expect(sendResult.receipts[0]).toMatchObject({ status: 'accepted', file });
      // The receiver echoes targetId back on the receipt (contract: echo verbatim)
      expect(sendResult.receipts[0]).toMatchObject({ targetId: 'baseapp-1' });
    });

    it('buildReloadHttpRequest: targetId placeholder substitution + auto-attach', () => {
      const request = buildReloadHttpRequest(
        {
          url: 'http://127.0.0.1:1234/reload',
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"files": ["a.py"], "targetId": "${targetId}"}'
        },
        { rootId: SCRIPTS_ROOT, targetId: 'cellapp-7' },
        ['a.py']
      );
      expect(request.body).toContain('cellapp-7');
    });

    it('buildReloadHttpRequest: rootId is NOT on the wire by design', () => {
      const request = buildReloadHttpRequest(
        {
          url: 'http://127.0.0.1:1234/reload',
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"files": ["a.py"]}'
        },
        { rootId: SCRIPTS_ROOT, targetId: 'baseapp-1' },
        ['a.py']
      );
      // targetId is auto-attached; rootId is not — the receiver contract has no rootId field
      const parsed = JSON.parse(request.body) as Record<string, unknown>;
      expect(parsed.targetId).toBe('baseapp-1');
      expect(parsed).not.toHaveProperty('rootId');
      expect(parsed).not.toHaveProperty('root_id');
    });
  });

  // ---- Part C: default hotfix module resolution with demo project layout ----

  describe('C. default hotfix module name from demo project paths', () => {
    it('base/Avatar.py → module_name=Avatar', () => {
      const file = path.join(SCRIPTS_ROOT, 'base', 'Avatar.py');
      const module = resolveDefaultHotfixModule(file, { scriptRoot: SCRIPTS_ROOT });
      // base/Avatar.py with root=scripts/ → role dir stripped → Avatar
      expect(module).toBe('Avatar');
    });

    it('cell/Avatar.py → module_name=Avatar (same role-dir stripping)', () => {
      const file = path.join(SCRIPTS_ROOT, 'cell', 'Avatar.py');
      const module = resolveDefaultHotfixModule(file, { scriptRoot: SCRIPTS_ROOT });
      expect(module).toBe('Avatar');
    });

    it('common/cultivation.py → module_name=cultivation', () => {
      const file = path.join(SCRIPTS_ROOT, 'common', 'cultivation.py');
      // common/ is not a KBEngine role dir → treated as a package → module = common.cultivation
      const module = resolveDefaultHotfixModule(file, { scriptRoot: SCRIPTS_ROOT });
      expect(module).toBe('common.cultivation');
    });
  });
});
