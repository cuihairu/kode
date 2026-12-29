import { existsSync } from 'fs';
import { join } from 'path';
import { Worker } from 'worker_threads';
import { forgetProjection, projectConfig, type ProjectionJob } from './configProjection';
import { measureSync } from './hostResponsiveness';

type Result = Awaited<ReturnType<typeof projectConfig>>;
const entry = join(__dirname, 'pythonParserWorker.js');

export class ProjectionHost {
  private worker?: Worker;
  private tail = Promise.resolve();
  private current?: (reason: Error) => void;
  private generation = 0;
  constructor(private readonly file: string) {}

  forget(root: string) { this.worker?.postMessage({ forget: root }); }

  dispose() {
    this.generation++;
    this.current?.(new Error('config-flow cancelled'));
    const worker = this.worker;
    this.worker = undefined;
    void worker?.terminate();
  }

  run(job: ProjectionJob, cancelled: () => boolean): Promise<Result> {
    // Admit one clone at a time. Skip obsolete saves before copying their source.
    const generation = this.generation;
    const next = this.tail.then(() => {
      if (generation !== this.generation || cancelled()) { throw new Error('config-flow cancelled'); }
      return this.dispatch(job, cancelled);
    });
    this.tail = next.then(() => undefined, () => undefined);
    return next;
  }

  private dispatch(job: ProjectionJob, cancelled: () => boolean) {
    if (!this.worker) {
      const created = new Worker(this.file, { workerData: { role: 'config' } });
      this.worker = created;
      const failed = () => {
        if (this.worker !== created) { return; }
        this.worker = undefined;
        this.current?.(new Error('config-flow worker stopped'));
      };
      created.on('error', failed);
      created.on('exit', failed);
      created.unref();
    }
    const worker = this.worker;
    return new Promise<Result>((resolve, reject) => {
      const stop = new Int32Array(new SharedArrayBuffer(4));
      const cleanup = () => {
        clearInterval(check);
        worker.off('message', receive);
        this.current = undefined;
      };
      const receive = (reply: { result: Result; error?: string }) => {
        cleanup();
        if (cancelled()) { reject(new Error('config-flow cancelled')); }
        else if (reply.error) { reject(new Error(reply.error)); }
        else { resolve(reply.result); }
      };
      this.current = error => { cleanup(); reject(error); };
      const start = performance.now();
      const check = setInterval(() => {
        if (cancelled()) { Atomics.store(stop, 0, 1); }
        if (performance.now() - start > 30000) {
          this.worker = undefined;
          this.current?.(new Error('config-flow worker timeout'));
          void worker.terminate();
        }
      }, 25);
      worker.once('message', receive);
      try {
        // VS Code configuration arrays may be read-only proxies. Structured clone
        // rejects proxies even though the same values pass in a plain test stub.
        const settings = JSON.parse(JSON.stringify(job.settings)) as ProjectionJob['settings'];
        const declarations = job.declarations?.map(d => ({ ...d, keys: d.keys.map(k => ({ ...k })) }));
        const sources = job.sources.map(({ file, text }) => ({ file, text }));
        measureSync('configProjectionHost.postMessage', () => worker.postMessage({
          job: { root: job.root, sources, settings, declarations }, stop
        }));
      } catch (error) { cleanup(); reject(error); }
    });
  }
}
const host = new ProjectionHost(entry);
export function runProjection(job: ProjectionJob, cancelled: () => boolean) {
  // Source-only tests and unbundled development can lack the packaged worker.
  return existsSync(entry) ? host.run(job, cancelled) : projectConfig(job, cancelled);
}
export function clearProjection(root: string) {
  forgetProjection(root);
  host.forget(root);
}
export function stopProjectionWorker() { host.dispose(); }
