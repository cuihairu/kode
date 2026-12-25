import { describe, expect, it, beforeEach } from 'vitest';
import { KBEngineHoverProvider } from '../src/languageProviders/hover';
import { makeTextDocument, Position } from './helpers/vscodeStub';
import type * as vscode from 'vscode';

// MODULE-DICT-TYPEDDICT-001 (user requirement, repeated 2026-12-25): hovering
// a module-level dict binding (any reference) or a subscript string key shows
// the TypedDict derived from the literal + write sites — for ANY python
// module, before the async faces, sync and per-version cached.

const pyDoc = (text: string, fileName = '/tmp/ws/scripts/base/Avatar.py') =>
  makeTextDocument(text, { fileName, languageId: 'python' }) as unknown as vscode.TextDocument;

const SOURCE = [
  'GAME_GLOBAL = {}',
  '',
  'def init():',
  "    GAME_GLOBAL['attackCooldown'] = 1.5",
  "    GAME_GLOBAL['name'] = 'hero'"
].join('\n');

describe('module-level dict TypedDict hover face', () => {
  beforeEach(() => {
    // records cache is keyed by fileName+version — distinct docs per test keep it honest
  });

  it('绑定名 hover → 写入点推导的 TypedDict 字段表', async () => {
    const provider = new KBEngineHoverProvider(undefined as never);
    const doc = pyDoc(SOURCE);
    // reference line (not the declaration): the binding face fires on any reference
    const doc2 = pyDoc(SOURCE + "\n\ndef use():\n    return GAME_GLOBAL['attackCooldown']\n");
    const hover = await provider.provideHoverTimed(doc, new Position(3, 6));
    expect(hover).not.toBeNull();
    const markdown = (hover!.contents as { value: string }).value;
    expect(markdown).toContain('GAME_GLOBAL');
    expect(markdown).toContain('attackCooldown');

    // reference line: 0 decl, 1 blank, 2 def init, 3-4 writes, 5 blank, 6 def use, 7 return
    const referenceHover = await provider.provideHoverTimed(doc2, new Position(7, 12));
    expect(referenceHover).not.toBeNull();
    const referenceMarkdown = (referenceHover!.contents as { value: string }).value;
    expect(referenceMarkdown).toContain('GAME_GLOBAL');
  });

  it('下标键 hover → 字段类型', async () => {
    const provider = new KBEngineHoverProvider(undefined as never);
    const doc = pyDoc(SOURCE + "\n\ndef use():\n    return GAME_GLOBAL['attackCooldown']\n");
    // cursor on the string key 'attackCooldown' (inside quotes, line 7)
    const line = doc.lineAt(7).text;
    const at = line.indexOf('attackCooldown');
    const hover = await provider.provideHoverTimed(doc, new Position(7, at + 2));
    expect(hover).not.toBeNull();
    const markdown = (hover!.contents as { value: string }).value;
    expect(markdown).toContain('attackCooldown');
    expect(markdown).toContain('float');
  });

  it('非 dict 绑定名 → null,原链不受扰', async () => {
    const provider = new KBEngineHoverProvider(undefined as never);
    const doc = pyDoc(SOURCE + '\n\ndef use():\n    plain_value = 1\n');
    const hover = await provider.provideHoverTimed(doc, new Position(8, 5));
    // plain_value has no module dict record — the face must decline
    const markdown = hover ? (hover.contents as { value: string }).value : '';
    expect(markdown.includes('plain_value:')).toBe(false);
  });
});
