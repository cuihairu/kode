// 扩展宿主内 mocha 运行器(真机层):收集同目录 *.test.js 并执行,
// 失败即非零退出,由 runTest.ts 的 runTests 回传。
import * as path from 'path';
import * as glob from 'glob';
import Mocha from 'mocha';

export function run(): Promise<void> {
  const mocha = new Mocha({ ui: 'bdd', color: true, timeout: 30000 });
  const testsRoot = __dirname;

  const suite = process.env.KODE_ELECTRON_SUITE;
  const files = glob.sync('**/*.test.js', { cwd: testsRoot })
    .filter(file => suite === 'demo'
      ? file === 'demoNavigation.test.js'
      : suite === 'field'
        ? file === 'fieldBaseline.test.js' || file === 'plainVariableHover.test.js'
          || file === 'eventCodeLensCold.test.js' || file === 'hoverCancelConverge.test.js'
        : suite === 'final'
          ? file === 'finalMarks.test.js'
          : suite === 'attribution'
          ? file === 'serviceAttribution.test.js'
          : suite === 'longsession'
            ? file === 'longSessionResources.test.js'
            : suite === 'longnatural'
              ? file === 'longSessionNatural.test.js'
              : suite === 'delfile'
              ? file === 'deletedFileNavigation.test.js'
              : suite === 'rename'
                ? file === 'renamedFileMigration.test.js'
                : suite === 'defrename'
                  ? file === 'defRenamePreview.test.js'
                  : suite === 'dirty'
                  ? file === 'dirtyBufferNavigation.test.js'
                  : suite === 'celldata'
                    ? file === 'cellDataFullChain.test.js'
                    : suite === 'multiroot'
          ? file === 'multiRootNavigation.test.js'
          : suite === 'freshfile'
            ? file === 'freshFileNavigation.test.js'
            : suite === 'storm'
              ? file === 'stormRecovery.test.js'
          : suite === 'pubbench'
            ? file === 'publishBench.test.js'
          : suite === 'vsix'
            ? file === 'vsixSmoke.test.js'
            : suite === 'history'
              ? file === 'gitHistoryHostImpact.test.js'
              : suite === 'longtrend'
                ? file === 'longSessionTrend.test.js'
                : suite === 'lintfix'
          ? file === 'lintQuickFixBoundaries.test.js'
          : suite === 'panelopen'
            ? file === 'panelOpenSmoke.test.js'
            : suite === 'rwts'
              ? file === 'rwTsClassification.test.js'
            : suite === 'manifestnls'
              ? file === 'manifestResolved.test.js'
              : suite === 'live'
                ? file === 'liveObservation.test.js' || file === 'consoleLive.test.js'
                : suite === 'dbglive'
                  ? file === 'debugpyInjectLive.test.js'
                  : suite === 'exec008'
                    ? file === 'exec008Live.test.js'
                  : suite === 'pylance'
                    ? file === 'pylanceStubPriority.test.js'
                      : suite === 'pylanceconfig'
                        ? file === 'configGetChainPylance.test.js'
                  : suite === 'pylancewire'
                    ? file === 'pylanceWire.test.js'
                    : suite === 'hrrender'
                      ? file === 'historyRenderProbe.test.js'
                      : suite === 'hrburst'
                        ? file === 'hotReloadBurstUi.test.js'
                      : suite === 'uxwalk'
                        ? file === 'uxWalkthrough.test.js'
                      : suite === 'walk026'
                        ? file === 'demoWalkMatrix026.test.js'
                      : suite === 'entitiesf12'
                        ? file === 'entitiesXmlF12.test.js'
                  : file !== 'demoNavigation.test.js' && file !== 'vsixSmoke.test.js');
  for (const file of files) {
    mocha.addFile(path.resolve(testsRoot, file));
  }

  return new Promise<void>((resolve, reject) => {
    mocha.run((failures: number) => {
      if (failures > 0) {
        reject(new Error(`${failures} 个真机用例失败`));
        return;
      }

      resolve();
    });
  });
}
