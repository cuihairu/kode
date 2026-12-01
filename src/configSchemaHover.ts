/**
 * KODE-CFG-016 (2) config schema hover (thin provider layer): hovering a
 * config class / binding name shows the directly-read type text (the literal
 * schema from collectConfigSchema, key->value type already determined, not
 * inferred). The schema cache is refreshed synchronously by the wiring layer
 * during the accidental-write scan (KODE-CFG-016 (1), the same scan pipeline);
 * the provider has zero IO/watchers of its own (ARC-005 side-effect whitelist
 * item 4: no emitter of its own; config changes update naturally through the
 * wiring layer's rescan).
 *
 * CFG-HOVER-FIX-002 (1) widened hit surface: besides exact-word matching, a
 * member-chain direct read was added — hovering hp in `Config.MOBILES[0].hp`
 * or the key name in `TABLE['k'].hp` resolves the member type along
 * configSchemaChain; a module-level alias (`TBL = MOBILES`) is normalized in
 * one hop. (2) Empty-schema guidance: when the switch is on but the schema is
 * empty and the hovered word looks like a config class, one notice appears
 * (the current dirGlobs/classPatterns are shown, guiding configuration);
 * every other word stays silent.
 */
import * as vscode from 'vscode';
import { type ConfigSchemaEntry, type ConfigDataSettings, CONFIG_DATA_SETTINGS_DEFAULT, nameMatchesPattern } from './configDataMutation';
import { extractMemberChainQuery, resolveConfigMemberChain } from './configSchemaChain';

export class ConfigSchemaHoverProvider implements vscode.HoverProvider {
  constructor(
    private readonly getSchema: () => readonly ConfigSchemaEntry[],
    private readonly getSettings: () => ConfigDataSettings = () => CONFIG_DATA_SETTINGS_DEFAULT
  ) {}

  provideHover(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.Hover | undefined {
    const wordRange = document.getWordRangeAtPosition(position);
    if (!wordRange) {
      return undefined;
    }
    const word = document.getText(wordRange);
    const schema = this.getSchema();
    const entry = schema.find(e => e.name === word);
    if (entry) {
      const md = new vscode.MarkdownString();
      const kindText = entry.kind === 'class' ? 'config class' : 'config binding';
      md.appendMarkdown(`**配置数据 · ${entry.name}**(${kindText}): \`${entry.typeText}\``);
      md.appendMarkdown(`\n\n${entry.file}:${entry.line + 1}`);
      return new vscode.Hover(md, wordRange);
    }
    // Member-chain direct read: the hovered word sits after a `root.steps.` / `root.steps['` prefix
    const line = document.lineAt(position.line).text;
    const query = extractMemberChainQuery(line, wordRange.start.character, word);
    if (query) {
      const root = this.resolveAlias(document.getText(), query.root) ?? query.root;
      const hit = resolveConfigMemberChain({ ...query, root }, schema);
      if (hit) {
        const md = new vscode.MarkdownString();
        md.appendMarkdown(`**配置数据 · ${query.root}**链成员 \`${word}\`: \`${hit.typeText}\``);
        md.appendMarkdown(`\n\n源 ${hit.rootFile}:${hit.rootLine + 1}(${hit.rootName})`);
        return new vscode.Hover(md, wordRange);
      }
    }
    return this.emptySchemaNotice(word, schema);
  }

  /** Module-level alias, one hop (`TBL = MOBILES`); no alias / alias pointing at itself returns null */
  private resolveAlias(text: string, name: string): string | null {
    const m = new RegExp(`^${name}\\s*=\\s*([A-Za-z_]\\w*)\\s*$`, 'm').exec(text);
    if (!m || m[1] === name) {
      return null;
    }
    return m[1];
  }

  /** Empty-schema guidance: only when the switch is on + zero entries + the word looks like a config class (every other word stays silent) */
  private emptySchemaNotice(word: string, schema: readonly ConfigSchemaEntry[]): vscode.Hover | undefined {
    const settings = this.getSettings();
    if (!settings.enabled || schema.length > 0) {
      return undefined;
    }
    if (!nameMatchesPattern(word, settings.configClassPatterns)) {
      return undefined;
    }
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**配置数据 · ${word}**:配置 schema 为空——未在配置目录扫到任何配置类/绑定。`);
    md.appendMarkdown(`\n\n检查 \`kbengine.configData.dirGlobs\`(当前 \`${settings.configDirGlobs.join('`, `')}\`)`
      + ` 与 \`kbengine.configData.classPatterns\`(当前 \`${settings.configClassPatterns.join('`, `')}\`)。`);
    return new vscode.Hover(md);
  }

  dispose(): void {
    // Thin provider: no resources of its own, dispose is an empty implementation (registration side goes into subscriptions uniformly)
  }
}
