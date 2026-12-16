import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const root = path.resolve(__dirname, '..');
const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8')) as T;

describe('localized settings documentation contract', () => {
  it('keeps the English and Chinese examples aligned with contributed settings and defaults', () => {
    const manifest = readJson<{ contributes: { configuration: Array<{ properties: Record<string, { default?: unknown }> }> } }>('package.json');
    const settings = Object.assign({}, ...manifest.contributes.configuration.map(section => section.properties));
    const localizationSettings = Object.fromEntries(Object.entries(settings).filter(([key]) => key.startsWith('kbengine.localization.')));
    const descriptions = readJson<Record<string, string>>('package.nls.json');
    const chineseDescriptions = readJson<Record<string, string>>('package.nls.zh-cn.json');
    const examples = ['docs/guide/localized-text.md', 'docs/zh/guide/localized-text.md'].map(file => {
      const content = fs.readFileSync(path.join(root, file), 'utf8');
      const json = content.match(/```json\s*([\s\S]*?)\s*```/);
      expect(json, `${file} should contain a JSON settings example`).toBeTruthy();
      return JSON.parse(json![1]) as Record<string, unknown>;
    });
    const expectedKeys = Object.keys(localizationSettings).sort();
    for (const example of examples) expect(Object.keys(example).sort()).toEqual(expectedKeys);
    expect(localizationSettings['kbengine.localization.enabled'].default).toBe(false);
    expect(localizationSettings['kbengine.localization.tableName'].default).toBe('');
    expect(localizationSettings['kbengine.localization.selectedLanguageId'].default).toBe('');
    for (const key of expectedKeys) {
      const descriptionKey = `kbengine.config.localization.${key.slice('kbengine.localization.'.length)}.description`;
      expect(descriptions[descriptionKey]).toBeTruthy();
      expect(chineseDescriptions[descriptionKey]).toBeTruthy();
    }
  });
});
