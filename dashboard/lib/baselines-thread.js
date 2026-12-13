// The worker thread behind createBaselineCache (lib/long-running.js): builds
// duration baselines on its own read-only connection so the fast loop's event
// loop, and every request waiting on it, never does.
import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { buildDurationBaselines } from './long-running.js';

let db = null;
parentPort.on('message', (opts) => {
  try {
    // Opened on first use, not at load: a missing file is then an answer to
    // one request rather than a thread that died before it could say why.
    db ??= new DatabaseSync(workerData.dbPath, { readOnly: true });
    parentPort.postMessage({ baselines: buildDurationBaselines(db, opts) });
  } catch (err) {
    parentPort.postMessage({ error: err.message });
  }
});
