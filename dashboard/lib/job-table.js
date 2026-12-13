// Every job's admission answer in one file, for hooks/job-started.sh to read
// without asking fleetd.
//
// The hook needs a job's class (light, heavy or unknown), its median and p90
// run and its timeout-minutes before the job may start: the lane it waits in
// and how long it may be held (THE TIMEOUT BUDGET in hooks/common.sh). It used
// to get them only from /api/job-class with a 3 s limit, and fleetd's event
// loop stalled longer than that: on forge over 2026-12-05..12, 316 of 2,147
// holds got no answer and went in the heavy lane with no budget. Writing the
// answers to a file the hook reads takes fleetd's event loop off the path that
// starts a job. The route stays for a job the table does not hold yet.
//
// One file, rewritten whole, rather than a file per job: the host's file
// watcher (fseventsd) grows with file churn, and on forge it held 92 GB.
//
// Format, tab-separated, one row per hook cache key:
//   # ts=<epoch seconds> rows=<n> short=<FLEET_ADMIT_SHORT_JOB_S>
//   <key>\t<class>\t<p50 s>\t<p90 s>\t<timeout s>
// An empty field is unknown. The key is the hook's own (admit_daemon_class),
// lowercased: `<repo>__<job>__<workflow file>`, every character outside
// [A-Za-z0-9._-] made `_`. The row with an empty workflow file is the answer
// without one, which the hook takes when its workflow's row is missing: the
// route answers the same way (lib/job-timeout.js lookup). `short` is the
// light/heavy line the classes were drawn at; a hook that draws it elsewhere
// asks the route instead.

import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { createJobClass } from './job-class.js';
import { jobTimeouts } from './job-timeout.js';

/** The hook's cache key: `printf '%s__%s__%s' repo job wf | tr -c 'A-Za-z0-9._-' '_'`. */
export function hookKey(repo, job, workflowFile = '') {
  return `${repo}__${job}__${workflowFile}`.replace(/[^A-Za-z0-9._-]/g, '_').toLowerCase();
}

// Whole seconds, rounded up as the hook rounds p50Ms and p90Ms; '' for none.
const secs = (ms) => (Number.isFinite(ms) && ms >= 0 ? String(Math.ceil(ms / 1000)) : '');
const field = (s) => (Number.isFinite(s) && s >= 0 ? String(Math.round(s)) : '');

/**
 * The table's rows, [key, class, p50, p90, timeout] as strings, sorted by key.
 *
 * Every job id in every default-branch workflow the daemon caches, keyed both
 * by the top-level workflow file it runs under (GITHUB_WORKFLOW_REF, which for
 * a reusable workflow's jobs is the caller's) and without one, plus every job
 * id the admission log has released in `windowDays` that no cached workflow
 * names (its timeout unknown).
 *
 * @param {object} opts
 * @param {import('node:sqlite').DatabaseSync} opts.db
 * @param {{repo: string, path: string, content: string, is_default?: number}[]} opts.files - workflow_files rows
 * @param {(text: string) => {doc: any}} opts.parseYaml
 * @param {number} opts.shortJobS - the host's FLEET_ADMIT_SHORT_JOB_S
 * @param {number} [opts.now]
 * @param {number} [opts.windowDays]
 */
export function buildJobTable({ db, files, parseYaml, shortJobS, now = Date.now(), windowDays = 30 }) {
  const classes = createJobClass({ db, now: () => now, shortJobS: () => shortJobS });
  const classOf = new Map();
  const answer = (repo, job) => {
    const k = `${repo}\n${job}`;
    if (!classOf.has(k)) {
      let v = null;
      try { v = classes.lookup({ repo, job, shortS: shortJobS }); } catch { v = null; }
      classOf.set(k, v);
    }
    return classOf.get(k);
  };
  const rows = new Map();
  const put = (repo, job, wfFile, timeoutS) => {
    const v = answer(repo, job);
    if (!v) return;
    rows.set(hookKey(repo, job, wfFile), [v.class, secs(v.p50Ms), secs(v.p90Ms), field(timeoutS)]);
  };

  const index = jobTimeouts(files, parseYaml);
  // By the workflow the job runs under: that workflow's own timeout.
  for (const [top, byJob] of index.byWorkflow ?? []) {
    const [repo, path] = top.split('\n');
    const wfFile = path.split('/').pop();
    for (const [job, s] of byJob) put(repo, job, wfFile, s);
  }
  // Without a workflow: the shortest of the repo's jobs of that id, as the
  // route answers. A job whose timeout no workflow gives has none here either.
  const named = new Set();
  for (const [repo, byJob] of index) {
    for (const [job, s] of byJob) {
      named.add(`${repo}\n${job}`);
      put(repo, job, '', s);
    }
  }
  // Jobs the hook has run whose workflow is not cached: class only.
  const since = now - windowDays * 86_400_000;
  const seen = db.prepare(`
    SELECT DISTINCT repo, job FROM admission_events
    WHERE event = 'released' AND ts >= ? AND repo IS NOT NULL AND job IS NOT NULL AND job != ''`).all(since);
  for (const { repo, job } of seen) {
    if (named.has(`${repo}\n${job}`)) continue;
    put(repo, job, '', null);
  }
  return [...rows].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => [k, ...v]);
}

/** The file's text for `rows` at `now` (ms), drawn at `shortJobS`. */
export function formatJobTable(rows, now = Date.now(), shortJobS = '') {
  const lines = [`# ts=${Math.floor(now / 1000)} rows=${rows.length} short=${shortJobS}`];
  // A tab or newline in a field would shift every column after it: the key
  // has none by construction, the rest are a class word and digits.
  for (const r of rows) lines.push(r.join('\t'));
  return `${lines.join('\n')}\n`;
}

/** Writes the table aside and renames it, so a hook never reads half a file. */
export function writeJobTable(path, rows, now = Date.now(), shortJobS = '') {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, formatJobTable(rows, now, shortJobS));
  renameSync(tmp, path);
  return rows.length;
}
