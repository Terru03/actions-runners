// The CI speed plan's measures (CI-SPEED-PLAN-2026-12 section 0), in one
// answer, so the owner can re-measure with `cockpit speed` instead of a
// notebook of SQL.
//
// Definitions, kept the same as the 2026-12-01 baseline so the numbers compare:
//   - Lane figures come from the slot log, deduplicated (admission_events_dedup):
//     slot-hours are released ran_s, hours waited and the wait p90 are admitted
//     waited_s, zero waits included.
//   - A job-hour is a job's GitHub duration, which includes any admission wait
//     inside "Set up runner". Only jobs a runner took; skipped jobs never ran.
//   - Scheduled job-hours "in the day" are jobs of `schedule` runs that started
//     08:00-20:00 US Eastern.
//   - Push job-hours count pushes to the repo's default branch (main, develop
//     or master when the repo row has none).
//   - Release runs from a tag push: push runs of a workflow file named
//     *release* whose ref is a version tag (ios/v1.2.3, android/v0.5.15, v1.2.5).
//   - The runner queue (added 2026-12-07, audit A2): a job's queued_ms, the time
//     from GitHub creating it to a runner taking it, on self-hosted runners only.
//     The lane figures start after a runner took the job, so a label too few
//     runners carry (Northwind's `northwind`, 12-02..06: 291 h queued for 70 h
//     run) never shows there. A job behind `needs:` is created when its needs
//     finish, so that wait is not in it.

export const TARGETS = {
  // per 14 days unless said otherwise
  heavySlotHours: 700,
  heavyWaitHours: 300,
  heavyWaitP90Min: 8,
  scheduledDayJobHours: 15,
  pushDefaultJobHours: 250,
  // per 30 days
  releaseTagRuns: 15,
};

const TAG_RE = /(^|\/)v?\d+\.\d+(\.\d+)?([-+.][\w.-]*)?$/;
const DEFAULT_BRANCHES = ['main', 'develop', 'master'];

const hours = (s) => Math.round((Number(s) || 0) / 360) / 10;
const round1 = (n) => Math.round(n * 10) / 10;

function pct(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

const easternHour = (() => {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' });
  return (iso) => {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return null;
    return Number(fmt.format(new Date(t)));
  };
})();

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ days?: number, until?: number }} [opts]
 */
export function speedMeasures(db, { days = 14, until = Date.now() } = {}) {
  const d = Math.min(Math.max(Number(days) || 14, 1), 90);
  const end = Number(until) || Date.now();
  const since = end - d * 86_400_000;
  const sinceIso = new Date(since).toISOString();
  const endIso = new Date(end).toISOString();

  // ---- lanes, from the deduplicated slot log
  const lanes = {};
  const laneRow = (lane) => (lanes[lane] ??= {
    admits: 0, slotHours: 0, waitHours: 0, waitP50Min: null, waitP90Min: null, heldOverMinute: 0,
    byHost: {}, byTrigger: {},
  });
  const waits = new Map();
  const events = db.prepare(`
    SELECT event, lane, host_id, gh_event, waited_s, ran_s FROM admission_events_dedup
    WHERE ts >= ? AND ts < ? AND event IN ('admitted', 'released') AND lane IS NOT NULL`).all(since, end);
  for (const e of events) {
    const r = laneRow(e.lane);
    const host = (r.byHost[e.host_id ?? 'unknown'] ??= { admits: 0, slotS: 0, waitS: 0 });
    const trig = (r.byTrigger[e.gh_event ?? 'not recorded'] ??= { admits: 0, slotS: 0, waitS: 0 });
    if (e.event === 'admitted') {
      const w = Math.max(0, Number(e.waited_s) || 0);
      r.admits++; host.admits++; trig.admits++;
      r.waitHours += w; host.waitS += w; trig.waitS += w;
      if (w > 60) r.heldOverMinute++;
      if (!waits.has(e.lane)) waits.set(e.lane, []);
      waits.get(e.lane).push(w);
    } else {
      const s = Math.max(0, Number(e.ran_s) || 0);
      r.slotHours += s; host.slotS += s; trig.slotS += s;
    }
  }
  for (const [lane, r] of Object.entries(lanes)) {
    const w = (waits.get(lane) ?? []).sort((a, b) => a - b);
    r.waitP50Min = w.length ? round1(pct(w, 50) / 60) : null;
    r.waitP90Min = w.length ? round1(pct(w, 90) / 60) : null;
    r.slotHours = hours(r.slotHours);
    r.waitHours = hours(r.waitHours);
    for (const group of [r.byHost, r.byTrigger]) {
      for (const [k, v] of Object.entries(group)) {
        group[k] = { admits: v.admits, slotHours: hours(v.slotS), waitHours: hours(v.waitS) };
      }
    }
  }

  // ---- job-hours by trigger, from jobs joined to their runs
  const jobs = db.prepare(`
    SELECT r.event AS event, r.head_branch AS branch, rp.default_branch AS def,
           j.started_at AS started, j.duration_ms AS ms
    FROM jobs j JOIN runs r ON r.id = j.run_id
    LEFT JOIN repos rp ON rp.full_name = j.repo
    WHERE j.started_at >= ? AND j.started_at < ? AND j.runner_name IS NOT NULL
      AND j.conclusion IS NOT NULL AND j.conclusion != 'skipped' AND j.id > 0`).all(sinceIso, endIso);
  const byTrigger = {};
  let schedDayMs = 0;
  let schedMs = 0;
  let pushDefaultMs = 0;
  const schedHours = {};
  for (const j of jobs) {
    const ms = Math.max(0, Number(j.ms) || 0);
    const ev = j.event ?? 'unknown';
    byTrigger[ev] = (byTrigger[ev] ?? 0) + ms;
    if (ev === 'schedule') {
      schedMs += ms;
      const h = easternHour(j.started);
      if (h != null) {
        schedHours[h] = (schedHours[h] ?? 0) + ms;
        if (h >= 8 && h < 20) schedDayMs += ms;
      }
    } else if (ev === 'push') {
      const isDefault = j.def ? j.branch === j.def : DEFAULT_BRANCHES.includes(j.branch);
      if (isDefault) pushDefaultMs += ms;
    }
  }
  const msH = (ms) => Math.round(ms / 360_000) / 10;

  // ---- the wait before a runner takes the job, by the labels it asked for
  const queued = db.prepare(`
    SELECT j.labels AS labels, j.queued_ms AS q, j.duration_ms AS ms FROM jobs j
    WHERE j.started_at >= ? AND j.started_at < ? AND j.runner_name IS NOT NULL
      AND j.runner_name NOT LIKE 'GitHub Actions%' AND j.queued_ms IS NOT NULL
      AND j.conclusion IS NOT NULL AND j.conclusion != 'skipped' AND j.id > 0`).all(sinceIso, endIso);
  const byLabels = new Map();
  const qAll = [];
  let qMs = 0;
  let runMs = 0;
  for (const j of queued) {
    const q = Math.max(0, Number(j.q) || 0);
    const ms = Math.max(0, Number(j.ms) || 0);
    qAll.push(q); qMs += q; runMs += ms;
    let key = '(none)';
    try { const l = JSON.parse(j.labels ?? '[]'); if (Array.isArray(l) && l.length) key = l.join(','); } catch { /* keep (none) */ }
    const row = byLabels.get(key) ?? { labels: key, jobs: 0, queueMs: 0, runMs: 0 };
    row.jobs++; row.queueMs += q; row.runMs += ms;
    byLabels.set(key, row);
  }
  qAll.sort((a, b) => a - b);
  const runnerQueue = {
    jobs: queued.length,
    queueHours: Math.round(qMs / 360_000) / 10,
    runHours: Math.round(runMs / 360_000) / 10,
    p90Min: qAll.length ? round1(pct(qAll, 90) / 60_000) : null,
    byLabels: [...byLabels.values()]
      .sort((a, b) => b.queueMs - a.queueMs)
      .slice(0, 6)
      .map((r) => ({
        labels: r.labels, jobs: r.jobs,
        queueHours: Math.round(r.queueMs / 360_000) / 10,
        runHours: Math.round(r.runMs / 360_000) / 10,
        avgMin: round1(r.queueMs / r.jobs / 60_000),
      })),
  };

  // ---- release runs started by a tag push
  const releaseRows = db.prepare(`
    SELECT repo, head_branch AS ref FROM runs
    WHERE event = 'push' AND created_at >= ? AND created_at < ?
      AND (workflow_path LIKE '%release%' OR (workflow_path IS NULL AND LOWER(workflow_name) LIKE '%release%'))`)
    .all(sinceIso, endIso)
    .filter((r) => TAG_RE.test(String(r.ref ?? '')));
  const tags = new Set(releaseRows.map((r) => `${r.repo}@${r.ref}`));

  const heavy = lanes.heavy ?? null;
  const scale = d / 14;
  const measures = [
    { id: 'heavySlotHours', label: 'Heavy lane slot-hours', value: heavy?.slotHours ?? null, unit: 'h', target: round1(TARGETS.heavySlotHours * scale) },
    { id: 'heavyWaitHours', label: 'Hours waited for a heavy slot', value: heavy?.waitHours ?? null, unit: 'h', target: round1(TARGETS.heavyWaitHours * scale) },
    { id: 'heavyWaitP90Min', label: 'Heavy wait, 90th percentile', value: heavy?.waitP90Min ?? null, unit: 'min', target: TARGETS.heavyWaitP90Min },
    { id: 'scheduledDayJobHours', label: 'Scheduled job-hours starting 08:00-20:00 Eastern', value: msH(schedDayMs), unit: 'h', target: round1(TARGETS.scheduledDayJobHours * scale) },
    // The 2026-12-01 baseline (421 h) counted every push, tags included; the
    // detail keeps that figure beside the default-branch one.
    { id: 'pushDefaultJobHours', label: 'Job-hours on push to a default branch', value: msH(pushDefaultMs), unit: 'h', target: round1(TARGETS.pushDefaultJobHours * scale), detail: `all pushes ${msH(byTrigger.push ?? 0)} h` },
    // No target yet: the plan set none for it (audit A2, 12-07).
    { id: 'runnerQueueHours', label: 'Hours queued before a runner took the job', value: runnerQueue.queueHours, unit: 'h', target: null, detail: `${runnerQueue.runHours} h run, p90 ${runnerQueue.p90Min ?? '–'} min` },
    { id: 'releaseTagRuns', label: 'Release runs from a tag push', value: releaseRows.length, unit: 'runs', target: round1(TARGETS.releaseTagRuns * d / 30), detail: `${tags.size} tags` },
  ];
  for (const m of measures) m.met = m.value == null || m.target == null ? null : m.value <= m.target;

  return {
    days: d,
    since,
    until: end,
    measures,
    lanes,
    jobHoursByTrigger: Object.fromEntries(Object.entries(byTrigger)
      .sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, msH(v)])),
    scheduled: {
      jobHours: msH(schedMs),
      dayJobHours: msH(schedDayMs),
      byEasternHour: Object.fromEntries(Object.entries(schedHours)
        .sort((a, b) => Number(a[0]) - Number(b[0])).map(([k, v]) => [k, msH(v)])),
    },
    releaseTagRuns: { runs: releaseRows.length, tags: tags.size },
    runnerQueue,
    notes: [
      'Lane figures: slot log deduplicated (admission_events_dedup); waits include zero waits.',
      'Job-hours: GitHub job duration, admission wait inside "Set up runner" included.',
      'Runner queue: created to taken by a self-hosted runner (jobs.queued_ms), before any lane wait.',
      `Targets are the plan's, scaled to ${d} day(s) (release runs per 30 days).`,
    ],
  };
}
