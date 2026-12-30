import { projectConfig, forgetProjection, type ProjectionJob } from './backend/configProjection';
import { parentPort, workerData } from 'worker_threads';
import { parsePythonFile, parsePythonImports } from './backend/pythonParser';

interface ParseRequest {
  id: number;
  filePath: string;
  content: string;
  revision: number;
}

// A separate worker instance shares the packaged entry, never the parser queue.
if (workerData?.role === 'imports') {
  parentPort?.on('message', (sources: string[]) => {
    parentPort?.postMessage(sources.map(source => parsePythonImports(source)));
  });
} else if (workerData?.role === 'config') {
  let queue = Promise.resolve();
  parentPort?.on('message', (request: { job: ProjectionJob; stop: Int32Array } | { forget: string }) => {
    queue = queue.then(async () => {
      if ('forget' in request) { forgetProjection(request.forget); return; }
      const { job, stop } = request;
      try {
        const result = await projectConfig(job, () => Atomics.load(stop, 0) !== 0);
        parentPort?.postMessage({ result });
      } catch (err) {
        const error = err instanceof Error && err.message.startsWith('config-flow ') ? err.message : 'config-flow failed';
        parentPort?.postMessage({ error });
      }
    });
  });
} else {
  parentPort?.on('message', (request: ParseRequest) => {
    try {
      parentPort?.postMessage({
        id: request.id,
        revision: request.revision,
        parsed: parsePythonFile(request.content, request.filePath)
      });
    } catch (error) {
      parentPort?.postMessage({
        id: request.id,
        revision: request.revision,
        error: error instanceof Error ? error.message : String(error)
      });
    }
  });
}
