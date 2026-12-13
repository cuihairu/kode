/**
 * KBEngine entry script (kbemain) module-level SPI callback data
 *
 * Separate from the entity callbacks in src/hooks.ts (entity methods with self):
 * entry SPIs are called by the engine through getEntryScript(), are module-level functions and carry no self.
 * Data source: docs/knowledge/entry-script-spi-methods.md (macro signatures / formats / file:line).
 * sourceLocation points at the exact line where the engine calls the callback; callbacks that never appear in the source are never included.
 * Current scope: the cellapp space/navigation trio (SP-1); other component SPIs are added on demand later.
 */

export interface KBEngineEntryHook {
  /** Callback name */
  name: string;
  /** Owning entry script component (decides which kbemain.py it appears in) */
  component: 'cellapp';
  /** Short description (Chinese; the zh-cn hover face) */
  description: string;
  /** Short description (English; the en hover face) */
  descriptionEn: string;
  /** Detailed description (Chinese; the zh-cn hover face) */
  documentation: string;
  /** Detailed description (English; the en hover face) */
  documentationEn: string;
  /** Module-level function signature (no self) */
  signature: string;
  /** When it is called (Chinese; the zh-cn hover face) */
  timing: string;
  /** When it is called (English; the en hover face) */
  timingEn: string;
  /** Usage example */
  example?: string;
  /** Engine source call location (file:line, several separated by ;) */
  sourceLocation: string;
}

/**
 * Bilingual copy selection for the entry SPI hover face: zh-cn takes the
 * Chinese field, en the English field (missing side falls back to the other,
 * defensive only — the interface pins both sides required).
 */
export function pickEntryHookCopy(language: string | undefined, hook: KBEngineEntryHook, field: 'description' | 'documentation' | 'timing'): string {
  const zh = field === 'description' ? hook.description : field === 'documentation' ? hook.documentation : hook.timing;
  const en = field === 'description' ? hook.descriptionEn : field === 'documentation' ? hook.documentationEn : hook.timingEn;
  if (language?.startsWith('zh')) {
    return zh || en;
  }
  return en || zh;
}

export const KBENGINE_ENTRY_HOOKS: KBEngineEntryHook[] = [
  {
    name: 'onSpaceData',
    component: 'cellapp',
    description: 'spaceData 键值变化时调用',
    descriptionEn: 'Called when a spaceData key changes',
    documentation:
      'KBEngine.setSpaceData / delSpaceData 变更后由 SpaceMemory::onSpaceDataChanged 通知入口脚本。' +
      'set 路径格式串 Iss（spaceID, key, value），del 路径格式串 IsO（value 为 None）。' +
      '同一变更随后还会广播给空间内有 Witness 的实体（客户端 onSpaceData）。',
    documentationEn:
      'After KBEngine.setSpaceData / delSpaceData changes a value, SpaceMemory::onSpaceDataChanged notifies the entry script. ' +
      'The set path uses the format string Iss (spaceID, key, value); the del path uses IsO (value is None). ' +
      'The same change is then also broadcast to witnessed entities in the space (client-side onSpaceData).',
    signature: 'def onSpaceData(spaceID, key, value):',
    timing: 'spaceData 被 set/del 后',
    timingEn: 'After spaceData is set/deleted',
    example: `def onSpaceData(spaceID, key, value):
    if value is None:
        DEBUG_MSG(f"space {spaceID} data {key} deleted")
    else:
        DEBUG_MSG(f"space {spaceID} data {key}={value}")`,
    sourceLocation:
      'kbe/src/server/cellapp/spacememory.cpp:613; kbe/src/server/cellapp/spacememory.cpp:619'
  },
  {
    name: 'onSpaceGeometryLoaded',
    component: 'cellapp',
    description: '单个 space 的几何/导航数据加载完成时调用',
    descriptionEn: 'Called when one space finishes loading its geometry/navmesh data',
    documentation:
      'addSpaceGeometryMapping(shouldLoadOnServer=True) 的异步 LoadNavmeshTask 完成后，' +
      'SpaceMemory::onLoadedSpaceGeometryMapping 回调本方法（格式串 Is：spaceID, mapping 路径），' +
      '随后同一函数内会继续触发 onAllSpaceGeometryLoaded。官方模板未实现本回调，按需在 cell/kbemain.py 补充。',
    documentationEn:
      'After the async LoadNavmeshTask of addSpaceGeometryMapping(shouldLoadOnServer=True) finishes, ' +
      'SpaceMemory::onLoadedSpaceGeometryMapping calls back into this method (format string Is: spaceID, mapping path), ' +
      'then continues on to onAllSpaceGeometryLoaded within the same function. The official template does not implement this callback; add it in cell/kbemain.py as needed.',
    signature: 'def onSpaceGeometryLoaded(spaceID, mapping):',
    timing: '该 space 导航/几何加载完成后',
    timingEn: 'After that space finishes loading its navmesh/geometry',
    example: `def onSpaceGeometryLoaded(spaceID, mapping):
    INFO_MSG(f"space {spaceID} geometry ready: {mapping}")`,
    sourceLocation: 'kbe/src/server/cellapp/spacememory.cpp:308'
  },
  {
    name: 'onAllSpaceGeometryLoaded',
    component: 'cellapp',
    description: 'space 全部几何/导航数据就绪时调用',
    descriptionEn: 'Called when all of a space’s geometry/navmesh data is ready',
    documentation:
      '在 onSpaceGeometryLoaded 之后由 SpaceMemory::onAllSpaceGeometryLoaded 触发' +
      '（格式串 Iis：spaceID, isBootstrap, mapping）。当前源码 isBootstrap 恒为 true，' +
      '表示本地空间几何加载完成；模板 kbemain.py 已实现空壳。',
    documentationEn:
      'Triggered after onSpaceGeometryLoaded by SpaceMemory::onAllSpaceGeometryLoaded ' +
      '(format string Iis: spaceID, isBootstrap, mapping). In the current source isBootstrap is always true, ' +
      'meaning local space geometry finished loading; the template kbemain.py ships an empty stub.',
    signature: 'def onAllSpaceGeometryLoaded(spaceID, isBootstrap, mapping):',
    timing: '该 space 几何加载链收尾时',
    timingEn: 'When that space’s geometry load chain wraps up',
    example: `def onAllSpaceGeometryLoaded(spaceID, isBootstrap, mapping):
    INFO_MSG(f"space {spaceID} all geometry loaded (bootstrap={isBootstrap})")`,
    sourceLocation: 'kbe/src/server/cellapp/spacememory.cpp:336'
  }
];

/** Entry script component -> path segment (scripts/<seg>/kbemain.py) */
const COMPONENT_PATH_SEGMENT: Record<KBEngineEntryHook['component'], string> = {
  cellapp: 'cell'
};

/** Whether the file is the entry script kbemain.py (the default entryScriptFile name; custom configuration names are not resolved) */
export function isEntryScriptFile(fileName: string): boolean {
  const normalized = fileName.replace(/\\/g, '/');
  return normalized.endsWith('/kbemain.py') || normalized === 'kbemain.py';
}

/** Whether the file is the entry script of the given component (path contains /cell/kbemain.py etc.) */
export function isComponentEntryScriptFile(fileName: string, component: KBEngineEntryHook['component']): boolean {
  const normalized = fileName.replace(/\\/g, '/');
  const segment = COMPONENT_PATH_SEGMENT[component];
  return isEntryScriptFile(normalized) && normalized.includes(`/${segment}/kbemain.py`);
}

/** Look up an entry SPI callback by name; undefined when not included */
export function getEntryHookByName(name: string): KBEngineEntryHook | undefined {
  return KBENGINE_ENTRY_HOOKS.find(hook => hook.name === name);
}
