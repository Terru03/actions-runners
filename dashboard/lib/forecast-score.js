// The shadow forecast's hourly score, read and computed off the event loop.
//
// fleetd's slow loop scores the hour just gone (scoreForecasts): it reads 60
// days of jobs, builds the weekday-hour baseline and compares the forecast
// with what ran. On forge that was 350-630 ms of synchronous work at load
// 25-40 (2026-12-13 profile), answering no request meanwhile. This is the
// read and the arithmetic, for the read worker (lib/db-read-thread.js); the
// daemon only inserts the rows it returns.

import { buildBaseline, forecastDemand, extractSchedules, evaluatePrediction } from './forecast.js';

const HOUR = 3600_000;

/**
 * The rows to record for the window [windowStart, windowEnd): one per repo the
 * forecast named, [repo, predictedPeak, actualPeak, falsePositive]. Empty when
 * there is no history or no prediction.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ windowStart: number, windowEnd: number }} window
 */
export function scoreWindow(db, { windowStart, windowEnd }) {
  // History that ENDS before the window being scored: including the window
  // would let the prediction see the answer.
  const since = new Date(windowStart - 60 * 86400000).toISOString();
  const history = db.prepare(`
    SELECT id, repo, started_at, queued_ms, duration_ms FROM jobs
    WHERE started_at >= ? AND started_at < ? AND duration_ms IS NOT NULL`)
    .all(since, new Date(windowStart).toISOString());
  if (!history.length) return [];

  const baseline = buildBaseline(history, { now: windowStart });
  const files = db.prepare('SELECT repo, path, ref, name, content, is_default FROM workflow_files').all();
  const predictions = forecastDemand({ baseline, schedules: extractSchedules(files), hoursAhead: 1, now: windowStart });
  if (!predictions.length) return [];

  const actual = db.prepare(`
    SELECT id, repo, started_at, queued_ms, duration_ms FROM jobs
    WHERE started_at >= ? AND started_at < ?`)
    .all(new Date(windowStart - HOUR).toISOString(), new Date(windowEnd + HOUR).toISOString());

  const rows = [];
  for (const prediction of predictions) {
    for (const repoPred of prediction.repos) {
      const ev = evaluatePrediction({ prediction, actualJobs: actual, repo: repoPred.repo });
      rows.push([repoPred.repo, ev.predictedPeak, ev.actualPeak, ev.falsePositive]);
    }
  }
  return rows;
}
