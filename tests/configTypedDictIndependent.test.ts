import { describe, expect, it } from 'vitest';
import { collectConfigTypedDicts } from '../src/backend/configTypedDict';
import { CONFIG_DATA_SETTINGS_DEFAULT, type ConfigSourceInput } from '../src/configDataMutation';

describe('config TypedDict export is independent of config diagnostics', () => {
  it('still collects literal schemas when configData diagnostics are disabled', () => {
    const sources: ConfigSourceInput[] = [{
      file: 'scripts/config/items.py',
      text: "ITEMS = {1: {'itemId': 1, 'name': 'herb'}}\n"
    }];
    const typedDicts = collectConfigTypedDicts(sources, { ...CONFIG_DATA_SETTINGS_DEFAULT, enabled: false });
    expect(typedDicts).toHaveLength(1);
    expect(typedDicts[0].fields.map(field => field.name)).toEqual(['itemId', 'name']);
  });
});
