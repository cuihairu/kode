import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// RUFF-FORMAT-UI-001: the existing ruff format command gets a Python-only
// editor context menu entry and a dedicated shortcut that never shadows the
// host's own format bindings (Shift+Alt+F / formatDocument).
interface CommandEntry {
  command: string;
  when?: string;
  group?: string;
}

interface BindingEntry {
  command: string;
  key?: string;
  mac?: string;
  when?: string;
}

interface Pkg {
  contributes: {
    commands: CommandEntry[];
    menus: Record<string, CommandEntry[]>;
    keybindings: BindingEntry[];
  };
}

const COMMAND = 'kbengine.python.ruffFormat';
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as Pkg;

const NORMALIZE = (key: string): string => key.toLowerCase().trim().replace(/\s+/g, '');

describe('RUFF-FORMAT-UI-001 ruff format context menu and shortcut', () => {
  it('command is still contributed exactly once', () => {
    const entries = pkg.contributes.commands.filter(c => c.command === COMMAND);
    expect(entries).toHaveLength(1);
  });

  it('editor/context carries a python-only entry', () => {
    const entries = (pkg.contributes.menus['editor/context'] ?? []).filter(c => c.command === COMMAND);
    expect(entries, 'editor/context 缺 ruffFormat 条目').toHaveLength(1);
    expect(entries[0].when, '右键菜单必须只在 python 编辑器出现').toBe('editorLangId == python');
    expect(entries[0].group).toBe('1_modification@5');
  });

  it('dedicated shortcut is python-editor scoped (ctrl+alt+shift+f / cmd+alt+shift+f)', () => {
    const bindings = pkg.contributes.keybindings.filter(b => b.command === COMMAND);
    expect(bindings, 'keybindings 缺 ruffFormat 默认键位').toHaveLength(1);
    expect(NORMALIZE(bindings[0].key ?? '')).toBe('ctrl+alt+shift+f');
    expect(NORMALIZE(bindings[0].mac ?? '')).toBe('cmd+alt+shift+f');
    expect(bindings[0].when, '快捷键必须只在 python 编辑器生效').toBe('editorLangId == python');
  });

  it('shortcut never shadows the default format bindings', () => {
    const HOST_FORMAT_KEYS = ['shift+alt+f', 'cmd+alt+f', 'ctrl+shift+i', 'cmd+shift+i', 'ctrl+k ctrl+f'];
    for (const binding of pkg.contributes.keybindings) {
      if (binding.command !== COMMAND) continue;
      const keys = [binding.key, binding.mac].filter((k): k is string => Boolean(k)).map(NORMALIZE);
      for (const k of keys) {
        expect(HOST_FORMAT_KEYS, `${binding.command} 键位 ${k} 撞默认格式化键`).not.toContain(k);
      }
    }
  });

  it('no two contributed bindings share the same key on the same platform', () => {
    const seen = new Map<string, string>();
    const clashes: string[] = [];
    for (const binding of pkg.contributes.keybindings) {
      for (const k of [binding.key, binding.mac].filter((v): v is string => Boolean(v)).map(NORMALIZE)) {
        // Same command re-bound across platforms is expected; across commands it is a clash.
        const owner = seen.get(k);
        if (owner !== undefined && owner !== binding.command) clashes.push(`${k}: ${owner} vs ${binding.command}`);
        seen.set(k, binding.command);
      }
    }
    expect(clashes).toEqual([]);
  });
});
