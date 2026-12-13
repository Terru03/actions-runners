// The worker thread behind createDbReadWorker (lib/db-read-worker.js): runs
// the fleet's heavy read-only aggregates on its own read-only connection, so
// the daemon's event loop, and every request waiting on it, never does. WAL
// lets this connection read while the main thread writes.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { buildDurationBaselines } from './long-running.js';
import { concurrencyByRepo, queueEffect } from './sizing.js';
import { buildJobTable, writeJobTable } from './job-table.js';
import { parseYaml } from './yaml.js';
import { scoreWindow } from './forecast-score.js';

// Each task takes the connection and plain, cloneable arguments, and returns a
// cloneable answer (Maps are fine: postMessage copies them).
const TASKS = {
  // Several sets of duration baselines from one pass: [[key, opts], ...].
  baselines: (db, { now, sets }) =>
    sets.map(([key, opts]) => [key, buildDurationBaselines(db, { ...opts, now })]),
  // The slow loop's sizing history (fleetd refreshConcurrency).
  sizing: (db, { days, splits }) => ({
    concurrency: concurrencyByRepo(db, { days }),
    effect: queueEffect(db, splits),
  }),
  // The shadow forecast's score for one hour (fleetd scoreForecasts).
  forecastScore: (db, window) => scoreWindow(db, window),
  // Every job's admission answer, written for the job hooks to read
  // (lib/job-table.js). Writes here too, so the rows never cross threads.
  jobTable: (db, { path, shortJobS, now }) => {
    const files = db.prepare('SELECT repo, path, ref, name, content, is_default FROM workflow_files').all();
    const rows = buildJobTable({ db, files, parseYaml, shortJobS, now });
    return { rows: writeJobTable(path, rows, now, shortJobS) };
  },
};

let db = null;
parentPort.on('message', ({ id, task, args }) => {
  try {
    if (!TASKS[task]) throw new Error(`unknown task ${task}`);
    // Opened on first use, not at load: a missing file is then an answer to
    // one request rather than a thread that died before it could say why.
    db ??= new DatabaseSync(workerData.dbPath, { readOnly: true });
    parentPort.postMessage({ id, result: TASKS[task](db, args ?? {}) });
  } catch (err) {
    parentPort.postMessage({ id, error: err.message });
  }
});
