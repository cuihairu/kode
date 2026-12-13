import { describe, it, expect } from 'vitest';
import { KBENGINE_HOOKS } from '../src/hooks';
import { KBENGINE_ENTRY_HOOKS } from '../src/backend/entryHooks';
import { createHookHover, createEntryHookHover } from '../src/languageProviders/hoverBuilders';
import { KBEngineCompletionProvider } from '../src/languageProviders';
import { configurationOverrides, envState, makeTextDocument, Position } from './helpers/vscodeStub';
import { setL10nBundle } from './fake-vscode/l10n';
import zhCnBundle from '../l10n/bundle.l10n.zh-cn.json';

/** hover.contents 取纯文本(vscodeStub Hover 的 MarkdownString.value)。 */
function hoverText(hover: { contents: unknown }): string {
  const c = hover.contents as { value?: string } | string;
  return typeof c === 'string' ? c : String(c?.value ?? '');
}

// HOOK-TIMING-001 hover 接线面:36 条钩子与 3 条入口 SPI 的 hover 都带
// 时序段(阶段/箭头链)。数据核契约见 hookSequencing.test.ts。
describe('hookSequencing hover 接线(HOOK-TIMING-001)', () => {
  it('createHookHover 接线:全部 36 条钩子 hover 都带时序段', () => {
    for (const hook of KBENGINE_HOOKS) {
      const text = hoverText(createHookHover(hook));
      expect(text, `${hook.name} hover 须含时序段`).toContain('**时序**');
      expect(text, `${hook.name} hover 须含阶段`).toContain('阶段:');
    }
  });

  it('createEntryHookHover 接线:3 条入口 SPI hover 都带时序段', () => {
    for (const hook of KBENGINE_ENTRY_HOOKS) {
      const text = hoverText(createEntryHookHover(hook));
      expect(text, `${hook.name} 入口 SPI hover 须含时序段`).toContain('**时序**');
    }
  });
});

// Bilingual hover wiring: the hook hover and the entry SPI hover follow the
// resolved hover language (kbengine.hover.language > environment detection).
// en: English copy fields + English section labels + English sequencing;
// zh-cn: the Chinese face unchanged. The test pins the resolved-language
// path (language → hover text) with an explicit configuration override.
describe('hook hover 双语接线(IDE-I18N-002 同规)', () => {
  const withLanguage = <T>(language: 'en' | 'zh-cn', run: () => T): T => {
    const priorSetting = configurationOverrides.get('kbengine');
    const priorLanguage = envState.language;
    configurationOverrides.set('kbengine', { 'hover.language': language });
    try {
      return run();
    } finally {
      if (priorSetting === undefined) {
        configurationOverrides.delete('kbengine');
      } else {
        configurationOverrides.set('kbengine', priorSetting);
      }
      envState.language = priorLanguage;
    }
  };

  it('en hover:英文 copy + 英文段名 + 英文时序段,不残留中文面标签', () => {
    withLanguage('en', () => {
      const hook = KBENGINE_HOOKS.find(h => h.name === 'onDestroy')!;
      const text = hoverText(createHookHover(hook));
      expect(text).toContain('**When invoked**: Before entity destruction');
      expect(text).toContain('**Details**:\nInvoked by the engine before the entity is destroyed');
      expect(text).toContain('**Signature**:');
      expect(text).toContain('**Example**:');
      expect(text).toContain('**Source**: `');
      expect(text).toContain('**Sequencing** (phase: destruction, both baseapp and cellapp)');
      expect(text).toContain('Trigger: before entity teardown');
      expect(text).toContain('Entity Lifecycle'); // en category: source string, no bundle lookup
      expect(text).not.toContain('**调用时机**');
      expect(text).not.toContain('**详细说明**');
      expect(text).not.toContain('**时序**');
    });
  });

  it('zh-cn hover:中文 copy 与中文段名保持原样(用户既有钉)', () => {
    // Category labels run through the l10n bundle face; inject the zh-cn bundle
    // (same mechanism as categoryI18n.test) so the full Chinese face is pinned.
    setL10nBundle(zhCnBundle);
    try {
      withLanguage('zh-cn', () => {
        const hook = KBENGINE_HOOKS.find(h => h.name === 'onDestroy')!;
        const text = hoverText(createHookHover(hook));
        expect(text).toContain('**调用时机**: 实体销毁前');
        expect(text).toContain('**详细说明**');
        expect(text).toContain('**函数签名**');
        expect(text).toContain('**源码位置**: `');
        expect(text).toContain('**时序**');
        expect(text).toContain('触发: 实体销毁前');
        // category goes through the l10n bundle face (same as before this batch).
        expect(text).toContain('实体生命周期');
      });
    } finally {
      setL10nBundle(null);
    }
  });

  it('en 入口 SPI hover:英文 copy + 英文时序段头', () => {
    withLanguage('en', () => {
      const hook = KBENGINE_ENTRY_HOOKS.find(h => h.name === 'onSpaceData')!;
      const text = hoverText(createEntryHookHover(hook));
      expect(text).toContain('**When invoked**: After spaceData is set/deleted');
      expect(text).toContain('**Details**:\nAfter KBEngine.setSpaceData / delSpaceData changes a value');
      expect(text).toContain('**Signature**:');
      expect(text).toContain('**Sequencing** (entry script cellapp space/navigation chain):');
      expect(text).not.toContain('**时序**');
      expect(text).not.toContain('调用时机');
    });
  });

  it('zh-cn 入口 SPI hover:中文 copy 保持原样', () => {
    withLanguage('zh-cn', () => {
      const hook = KBENGINE_ENTRY_HOOKS.find(h => h.name === 'onSpaceData')!;
      const text = hoverText(createEntryHookHover(hook));
      expect(text).toContain('**调用时机**: spaceData 被 set/del 后');
      expect(text).toContain('**详细说明**');
      expect(text).toContain('**时序**');
      expect(text).not.toContain('**When invoked**');
    });
  });
});

// Bilingual completion wiring: the hook / entry-SPI completion documentation and
// detail follow the same resolved hover language as the hover face (zh-cn keeps
// keeps the Chinese labels, en switches to When invoked/Signature and the English copy).
describe('hook 补全双语接线(IDE-I18N-002 同规)', () => {
  const provider = new KBEngineCompletionProvider();

  const defHookItem = async (language: 'en' | 'zh-cn'): Promise<{ detail: string; doc: string }> => {
    const priorSetting = configurationOverrides.get('kbengine');
    const priorLanguage = envState.language;
    configurationOverrides.set('kbengine', { 'hover.language': language });
    // zh-cn detail runs the category through vscode.l10n; inject the bundle (categoryI18n mechanism)
    if (language === 'zh-cn') {
      setL10nBundle(zhCnBundle);
    }
    try {
      const document = makeTextDocument('<root>\n  <BaseMethods>\n    <onDestroy', {
        fileName: 'Sample.def',
        languageId: 'xml'
      });
      const position = new Position(2, 14);
      const items = (await provider.provideCompletionItems(document, position)) as Array<{
        label: string;
        detail?: string;
        documentation?: { value?: string };
      }>;
      const item = (items ?? []).find(candidate => candidate.label === 'onDestroy');
      if (!item) {
        throw new Error('onDestroy completion item missing');
      }
      return { detail: String(item.detail ?? ''), doc: String(item.documentation?.value ?? '') };
    } finally {
      if (priorSetting === undefined) {
        configurationOverrides.delete('kbengine');
      } else {
        configurationOverrides.set('kbengine', priorSetting);
      }
      envState.language = priorLanguage;
      setL10nBundle(null);
    }
  };

  it('def 方法段补全:zh-cn 中文面 / en 英文面', async () => {
    const zh = await defHookItem('zh-cn');
    expect(zh.detail).toContain('实体销毁时调用');
    expect(zh.detail).toContain('实体生命周期');
    expect(zh.doc).toContain('调用时机: 实体销毁前');
    expect(zh.doc).toContain('签名:');
    expect(zh.doc).toContain('def onDestroy(self):');

    const en = await defHookItem('en');
    expect(en.detail).toContain('Called when the entity is destroyed');
    expect(en.detail).toContain('Entity Lifecycle');
    expect(en.doc).toContain('When invoked: Before entity destruction');
    expect(en.doc).toContain('Signature:');
    expect(en.doc).not.toContain('调用时机');
  });

  it('kbemain 入口 SPI 补全:zh-cn 中文面 / en 英文面', async () => {
    const run = async (language: 'en' | 'zh-cn') => {
      const priorSetting = configurationOverrides.get('kbengine');
      const priorLanguage = envState.language;
      configurationOverrides.set('kbengine', { 'hover.language': language });
      try {
        const document = makeTextDocument('def onSpaceData\n', {
          fileName: '/ws/scripts/cell/kbemain.py',
          languageId: 'python'
        });
        const position = new Position(0, 16);
        const items = (await provider.provideCompletionItems(document, position)) as Array<{
          label: string;
          detail?: string;
          documentation?: { value?: string };
        }>;
        const item = (items ?? []).find(candidate => candidate.label === 'onSpaceData');
        if (!item) {
          throw new Error('onSpaceData completion item missing');
        }
        return { detail: String(item.detail ?? ''), doc: String(item.documentation?.value ?? '') };
      } finally {
        if (priorSetting === undefined) {
          configurationOverrides.delete('kbengine');
        } else {
          configurationOverrides.set('kbengine', priorSetting);
        }
        envState.language = priorLanguage;
      }
    };

    const zh = await run('zh-cn');
    expect(zh.detail).toContain('Entry Script (cellapp) - spaceData 键值变化时调用');
    expect(zh.doc).toContain('调用时机: spaceData 被 set/del 后');
    expect(zh.doc).toContain('签名:');

    const en = await run('en');
    expect(en.detail).toContain('Entry Script (cellapp) - Called when a spaceData key changes');
    expect(en.doc).toContain('When invoked: After spaceData is set/deleted');
    expect(en.doc).toContain('Signature:');
    expect(en.doc).not.toContain('调用时机');
  });
});
