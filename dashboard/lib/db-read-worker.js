// Heavy read-only queries on a worker thread (lib/db-read-thread.js).
//
// fleetd is one thread, and node:sqlite is synchronous: while a query runs, no
// request is answered. On forge in December 2026 the fast and slow loops' big
// reads (45-day duration baselines three times over, 60 days of concurrency
// history) held the event loop for seconds at a time, and under the build
// box's daytime load and swap for 20-40 s, so /api/health and the hooks'
// /api/job-class timed out. Reads that only aggregate history go here instead;
// the main thread keeps the writes and the small indexed lookups.
import { Worker } from 'node:worker_threads';

const spawnThread = (dbPath) =>
  new Worker(new URL('./db-read-thread.js', import.meta.url), { workerData: { dbPath } });

/**
 * @param {object} opts
 * @param {string} opts.dbPath - the database file, opened read-only in the worker
 * @param {(msg: string) => void} [opts.warn]
 * @param {(dbPath: string) => import('node:worker_threads').Worker} [opts.spawn] - tests
 * @returns {{ run: (task: string, args?: object) => Promise<any>, close: () => Promise<void>, posted: number }}
 */
export function createDbReadWorker({ dbPath, warn = () => {}, spawn = spawnThread } = {}) {
  let worker = null;
  let nextId = 1;
  const pending = new Map(); // id -> { resolve, reject }

  const failAll = (err) => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };

  const ensure = () => {
    if (worker) return worker;
    const w = spawn(dbPath);
    // Never what keeps the daemon alive: the HTTP server does that.
    w.unref?.();
    w.on('message', ({ id, result, error }) => {
      const p = pending.get(id);
      if (!p) return;
      pending.delete(id);
      if (error) p.reject(new Error(error));
      else p.resolve(result);
    });
    w.on('error', (err) => {
      warn(`db read worker: ${err.message}`);
      if (worker === w) worker = null;
      failAll(err);
    });
    w.on('exit', (code) => {
      if (worker === w) worker = null;
      failAll(new Error(`db read worker exited (${code})`));
    });
    worker = w;
    return w;
  };

  const api = {
    posted: 0,
    run(task, args = {}) {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        try {
          ensure().postMessage({ id, task, args });
          api.posted += 1;
        } catch (err) {
          pending.delete(id);
          reject(err);
        }
      });
    },
    close() {
      const w = worker;
      worker = null;
      return w ? w.terminate().then(() => {}) : Promise.resolve();
    },
  };
  return api;
}
