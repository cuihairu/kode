import { performance } from 'perf_hooks';
import { describe, expect, it } from 'vitest';
import { buildPythonConfigValueSnapshot } from '../src/backend/pythonConfigValueIndex';
import { localizedReferenceLookupStats, LocalizedValueReferenceIndex } from '../src/backend/localizedValueReferences';

describe('localized value performance baseline (KVAL-22)', () => {
  it('measures cold snapshot/index build, warm visible lookups, language switch and retained heap', () => {
    const rowCount = 5000;
    const items: string[] = ['ITEMS = {'];
    const locales: string[] = ['LANG = {'];
    for (let id = 1; id <= rowCount; id += 1) {
      items.push(`${id}: {"nameId": ${100000 + id}},`);
      locales.push(`${id}: {"id": ${100000 + id}, "en": "Text ${id}", "zh": "文本 ${id}"},`);
    }
    items.push('}');
    locales.push('}');
    const heapBefore = process.memoryUsage().heapUsed;
    const coldStarted = performance.now();
    const snapshot = buildPythonConfigValueSnapshot('D:/bench', [
      { file: 'items.py', text: items.join('\n') }, { file: 'lang.py', text: locales.join('\n') }
    ]);
    const coldMs = performance.now() - coldStarted;
    const edge = [{ sourceTableName: 'ITEMS', sourceField: 'nameId', targetTableName: 'LANG', targetIdColumn: 'id' }];
    const language = { tableName: 'LANG', idColumn: 'id', languages: [
      { languageId: { kind: 'str' as const, value: 'en' }, column: 'en' },
      { languageId: { kind: 'str' as const, value: 'zh' }, column: 'zh' }
    ] };
    const buildStarted = performance.now();
    const zh = new LocalizedValueReferenceIndex(snapshot, edge, language,
      { kind: 'str', value: 'zh' }, [{ kind: 'str', value: 'en' }]);
    const lookupsBefore = localizedReferenceLookupStats(snapshot).lookupBuilds;
    const visibleStarted = performance.now();
    for (let id = 1; id <= 200; id += 1) {
      expect(zh.resolve('ITEMS', { kind: 'int', value: id }).status).toBe('resolved');
    }
    const visible200Ms = performance.now() - visibleStarted;
    const indexAndVisibleMs = performance.now() - buildStarted;
    for (let id = 1; id <= 200; id += 1) zh.resolve('ITEMS', { kind: 'int', value: id });
    const warm200Started = performance.now();
    for (let id = 1; id <= 200; id += 1) zh.resolve('ITEMS', { kind: 'int', value: id });
    const warm200Ms = performance.now() - warm200Started;
    const enStarted = performance.now();
    const en = new LocalizedValueReferenceIndex(snapshot, edge, language, { kind: 'str', value: 'en' });
    expect(en.resolve('ITEMS', { kind: 'int', value: 1 })).toMatchObject({ status: 'resolved', text: 'Text 1' });
    const languageSwitchMs = performance.now() - enStarted;
    const stats = localizedReferenceLookupStats(snapshot);
    const report = {
      rowsPerTable: rowCount, indexedFacts: stats.factCount,
      coldSnapshotMs: Math.round(coldMs), firstReferenceIndexAnd200VisibleQueriesMs: Math.round(indexAndVisibleMs),
      visible200QueriesMs: Math.round(visible200Ms * 100) / 100,
      warm200CachedQueriesMs: Math.round(warm200Ms * 100) / 100,
      languageSwitchFirstQueryMs: Math.round(languageSwitchMs * 100) / 100,
      incrementalComputations: zh.computations,
      additionalLookupBuildsAfterWarmup: stats.lookupBuilds - lookupsBefore,
      retainedHeapDeltaMb: Math.round((process.memoryUsage().heapUsed - heapBefore) / 1024 / 1024 * 10) / 10
    };
    console.log('[KVAL-22]', JSON.stringify(report));
    expect(zh.computations).toBe(200);
    expect(stats.lookupBuilds - lookupsBefore).toBe(0);
  });
});
