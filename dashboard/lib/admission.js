// Job admission control, as seen from the dashboard.
//
// The mechanism itself lives in ../../hooks/job-started.sh, which is the only
// thing in this fleet that can limit how many jobs RUN at once. lib/capacity.js
// explains why that gap existed: `ceiling` refuses to ADD a runner, and cannot
// stop a burst across runners that already exist — every runner listens
// independently, so if 29 of them are offered work in the same second, 29 jobs
// start, which is how this host recorded a load average of 760.
//
// This file does not make decisions. It reads the ones the hooks already made.
//
// WHY A LOG FILE AND NOT A DIRECT WRITE. The hooks run inside a CI job, as
// shell, on a machine where this process holds the database open in WAL mode. A
// second writer arriving from inside a build is a race that would only ever
// appear under concurrency — which is precisely when this feature is doing its
// job and precisely when nobody wants to debug it. So the hooks append NDJSON
// and this ingests it, which also means a hook can never be blocked by, or fail
// because of, the dashboard's database.
import { existsSync, statSync, openSync, readSync, closeSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Events the hooks emit. Anything else is stored verbatim but not counted, so a
// future hook change cannot break this ingest.
export const ADMISSION_EVENTS = ['admitted', 'held', 'timeout', 'released', 'would-hold', 'observed'];

// A runner whose newest event is one of these is waiting at the hook now.
// `continued-hold` (a strict hold past FLEET_ADMIT_MAX_WAIT_S), `hold-reason`
// (the reason changed, e.g. a priority PR is now ahead) and `promoted` (the
// priority lane's starvation guard) all come after a `held` and before the
// event that ends the wait. `budget-spent` is a job whose timeout budget ran
// out while something the budget never overrides (disk, memory, the Simulator
// limit, enough jobs already over) still held it.
export const WAITING_EVENTS = ['held', 'continued-hold', 'hold-reason', 'promoted', 'budget-spent'];

// A runner whose newest event is one of these is running the job it admitted.
export const RUNNING_EVENTS = ['admitted', 'timeout', 'observed', 'would-hold'];

// A hold whose newest line is older than this is not a wait any more: the job
// behind it is gone and nothing will write its closing line. The hook logs a
// hold once (`held`) and then only on a change, so a live hold can be quiet for
// hours, but not for this long: the hold counts against the job's
// timeout-minutes, and at GitHub's default of 360 the job is cancelled within
// a quarter of this bound (a workflow that sets more than 1440 would outlive
// it, and its hold would only drop out of this summary early). What it catches is a runner whose host went
// away mid-hold: RL6P9G7WYT-channelsmith-3, from a host retired in October,
// read "held 67d" in every summary. An age, not "is the runner still known":
// the summary has no runner list, and a known runner whose hook died mid-hold
// is just as stale. The rows stay in the database.
export const STALE_HOLD_MS = 24 * 3600 * 1000;

// One NDJSON line from hooks/ → the row's values, or null for a line that is
// not an object. Shared by the local file ingest and lines an agent host ships
// in its heartbeat, so both hosts' events are read identically.
function rowFrom(line) {
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return null;
  }
  if (!e || typeof e !== 'object') return null;
  return [
    // The hooks are shell and emit epoch seconds. Everything else in this
    // database is milliseconds.
    Number(e.ts) ? Number(e.ts) * 1000 : Date.now(),
    String(e.event ?? 'unknown'),
    e.mode ?? null, e.runner ?? null, e.repo ?? null,
    e.run != null ? String(e.run) : null,
    e.job ?? null,
    Number.isFinite(Number(e.waited_s)) ? Number(e.waited_s) : null,
    Number.isFinite(Number(e.ran_s)) ? Number(e.ran_s) : null,
    Number.isFinite(Number(e.busy)) ? Number(e.busy) : null,
    Number.isFinite(Number(e.limit)) ? Number(e.limit) : null,
    // `owner` is the old key, which carried the kind. Accepted so a log written
    // before the rename still reads correctly rather than silently reporting no
    // owner at all.
    e.owner_kind || e.owner || null,
    e.owner_pid || null,
    e.reason || null,
    // Lanes, present only on lines from a hook with FLEET_ADMIT_LANES on.
    e.lanes || null,
    e.lane || null,
    e.lane_source || null,
    num(e.heavy_busy), num(e.light_busy),
    num(e.heavy_limit), num(e.light_limit), num(e.total_limit),
    e.lane_would_hold === true ? 1 : e.lane_would_hold === false ? 0 : null,
    num(e.lane_wait_s),
    e.lane_reason || null,
    // Priority lane, present only on lines of a job with priority.
    e.priority || null,
    e.pr != null && e.pr !== '' ? String(e.pr) : null,
    // The workflow's trigger (GITHUB_EVENT_NAME), on lines from hooks that send it.
    e.gh_event || null,
  ];
}

const num = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * @param {object} opts
 * @param {string} [opts.hostId] - this host's id; stamped on locally ingested rows.
 *   Each host runs its own admission hook with its own limit, so a row without
 *   its host cannot be read correctly once there are two.
 */
export function createAdmission({ db, logPath, warn = () => {}, hostId = null }) {
  const insert = db.prepare(`
    INSERT INTO admission_events (ts, event, mode, runner, repo, run_id, job,
                                  waited_s, ran_s, busy, limit_n, owner_kind,
                                  owner_pid, reason,
                                  lanes, lane, lane_source, heavy_busy, light_busy,
                                  heavy_limit, light_limit, total_limit,
                                  lane_would_hold, lane_wait_s, lane_reason,
                                  priority, pr, gh_event, host_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  // Rows from before host_id existed were all written by this host's hooks.
  if (hostId) {
    try {
      db.prepare('UPDATE admission_events SET host_id = ? WHERE host_id IS NULL').run(hostId);
    } catch (err) {
      warn('admission host stamp:', err.message);
    }
  }
  // NULL and this host both mean "local" in the queries below.
  const LOCAL = '(host_id IS NULL OR host_id = @local)';
  const local = { local: hostId ?? '' };

  const stmt = {
    repoLanesSince: db.prepare(`
      SELECT repo, lane, host_id, COUNT(*) AS n FROM admission_events_dedup
      WHERE event = 'admitted' AND ts >= ? AND lane IS NOT NULL
      GROUP BY repo, lane, host_id`),
    countsSince: db.prepare(`
      SELECT event, COUNT(*) AS n, SUM(COALESCE(waited_s, 0)) AS waited
      FROM admission_events_dedup WHERE ts >= ? GROUP BY event`),
    recent: db.prepare(`
      SELECT ts, event, mode, runner, repo, job, waited_s, ran_s, busy, limit_n,
             owner_kind, owner_pid, reason, host_id,
             lanes, lane, lane_source, heavy_busy, light_busy, heavy_limit, light_limit,
             total_limit, lane_would_hold, lane_wait_s, lane_reason, priority, pr
      FROM admission_events ORDER BY ts DESC LIMIT ?`),
    // The newest line from a hook with lanes on: their mode and limits.
    lastLanes: db.prepare(`
      SELECT ts, lanes, heavy_limit, light_limit, total_limit FROM admission_events
      WHERE lanes IS NOT NULL AND ${LOCAL} ORDER BY id DESC LIMIT 1`),
    // What the lanes did, or in observe would have done, over a window.
    laneCountsSince: db.prepare(`
      SELECT event, lane, lane_would_hold AS would, COUNT(*) AS n,
             SUM(COALESCE(waited_s, 0)) AS waited, SUM(COALESCE(lane_wait_s, 0)) AS lane_waited,
             SUM(CASE WHEN lane_wait_s IS NOT NULL THEN 1 ELSE 0 END) AS lane_wait_n
      FROM admission_events_dedup WHERE ts >= @since AND lanes IS NOT NULL AND ${LOCAL}
      GROUP BY event, lane, lane_would_hold`),
    // Restricted to rows that actually carry a mode. Reporting the newest row
    // unconditionally would let one event written without one — an older hook,
    // a hand-appended line — read as "installed but switched off" while the
    // fleet is in fact enforcing.
    //
    // This host's only: each host enforces its own limit, and the headline
    // mode and limit describe the hook running here. Other hosts are in byHost.
    last: db.prepare(`
      SELECT ts, mode, limit_n FROM admission_events
      WHERE mode IS NOT NULL AND mode != '' AND ${LOCAL} ORDER BY id DESC LIMIT 1`),
    // Separate query because only the hook that CLAIMS a slot resolves an owner;
    // job-completed.sh does not, so the newest row is usually a release with no
    // owner and reading the two from one row would always report none.
    lastOwner: db.prepare(`
      SELECT owner_kind FROM admission_events
      WHERE owner_kind IS NOT NULL AND owner_kind != '' AND ${LOCAL} ORDER BY id DESC LIMIT 1`),
    offset: db.prepare("SELECT value FROM meta WHERE key = 'admission_log_offset'"),
    setOffset: db.prepare(`
      INSERT INTO meta(key, value) VALUES('admission_log_offset', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
  };

  // The newest event per runner, and the newest line that carries a mode per
  // host. If a runner's newest event is a hold, the runner is waiting right
  // now — the one thing about this mechanism an operator needs live rather than
  // after the fact, because an unexplained pause before a job's first step is
  // otherwise invisible.
  //
  // Kept in memory and topped up with only the rows added since the last read
  // (id > tail.lastId), not asked of the whole table each time. Both used to be
  // a GROUP BY over every row: by 2026-12-12 forge held 519,000, which cost
  // about 400 ms for the runners and 200 ms for the modes, three times per
  // fast tick (this summary, the tiers' currentLanes, /api/admission), all on
  // the event loop. Under the build box's daytime load and swap those scans
  // stretched to the 20-40 s in which fleetd answered nothing, /api/health and
  // the hooks' /api/job-class included. The table is append-only (no row is
  // deleted; the one UPDATE above stamps host_id before this is first read),
  // so a key's newest row can only be replaced by one with a higher id.
  // GROUP BY puts NULL host_ids in one group, and so does the key here.
  const LATEST_COLS = `id, runner, repo, run_id, event, ts, reason, busy, limit_n, host_id, lane, lanes,
             lane_would_hold, lane_reason, waited_s, priority, pr, mode`;
  const TAIL_BATCH = 5000;
  const tailStmt = {
    maxId: db.prepare('SELECT MAX(id) AS id FROM admission_events'),
    seedRunners: db.prepare(`
      SELECT ${LATEST_COLS} FROM admission_events
      WHERE id IN (
        SELECT MAX(id) FROM admission_events WHERE runner IS NOT NULL AND id <= ? GROUP BY host_id, runner
      )`),
    seedModes: db.prepare(`
      SELECT ${LATEST_COLS} FROM admission_events
      WHERE id IN (
        SELECT MAX(id) FROM admission_events
        WHERE mode IS NOT NULL AND mode != '' AND host_id IS NOT NULL AND id <= ? GROUP BY host_id
      )`),
    since: db.prepare(`SELECT ${LATEST_COLS} FROM admission_events WHERE id > ? ORDER BY id LIMIT ${TAIL_BATCH}`),
  };
  const tail = { lastId: null, perRunner: new Map(), modeByHost: new Map() };
  const runnerKey = (r) => `${r.host_id ?? '\u0001'}\u0000${r.runner}`;
  const hasMode = (r) => r.mode != null && r.mode !== '' && r.host_id != null;

  function refreshTail() {
    if (tail.lastId == null) {
      // Once per process: the one full pass, bounded by the id read first so a
      // row inserted between the two reads is picked up by the top-up below.
      const max = tailStmt.maxId.get()?.id ?? 0;
      for (const r of tailStmt.seedRunners.all(max)) tail.perRunner.set(runnerKey(r), r);
      for (const r of tailStmt.seedModes.all(max)) tail.modeByHost.set(r.host_id, r);
      tail.lastId = max;
    }
    for (;;) {
      const rows = tailStmt.since.all(tail.lastId);
      for (const r of rows) {
        if (r.runner != null) tail.perRunner.set(runnerKey(r), r);
        if (hasMode(r)) tail.modeByHost.set(r.host_id, r);
        tail.lastId = r.id;
      }
      if (rows.length < TAIL_BATCH) break;
    }
  }

  // Oldest first, as the GROUP BY returned them.
  function latestPerRunner() {
    refreshTail();
    return [...tail.perRunner.values()].sort((a, b) => a.id - b.id);
  }

  function lastByHost() {
    refreshTail();
    return [...tail.modeByHost.values()].sort((a, b) => a.id - b.id);
  }

  // Without this the dashboard cannot tell "installed but switched off" from
  // "never installed". Both look like an empty event log and they need
  // completely different responses, so the distinction is worth 29 file reads
  // on the slow loop.
  let installed = { installed: 0, total: 0, checkedAt: null };

  // Lanes on this host: their mode and limits from the newest line that has
  // them, jobs running and waiting per lane from each runner's newest event
  // (a runner whose newest line admitted a job is running it), and, over 24 h,
  // what the lanes did or would have done. null while no hook has lanes on.
  function lanesSummary(latest, since) {
    const last = stmt.lastLanes.get(local);
    if (!last) return null;
    const isLocal = (r) => r.host_id == null || r.host_id === hostId;
    const running = { heavy: 0, light: 0, simulator: 0 };
    const waiting = { heavy: 0, light: 0, simulator: 0 };
    for (const r of latest) {
      if (!isLocal(r) || !r.lane || !(r.lane in running)) continue;
      if (RUNNING_EVENTS.includes(r.event)) running[r.lane] += 1;
      else if (WAITING_EVENTS.includes(r.event)) waiting[r.lane] += 1;
    }
    const day = {
      // observe: held by the single lane, where the lanes would have admitted
      // at once (lane_wait_s 0) or sooner; and admitted by it where the lanes
      // would have held.
      heldLanesWouldAdmit: 0, admittedLanesWouldHold: 0,
      // observe: summed waits of jobs that finished waiting, under each policy.
      waitedS: 0, laneWaitS: 0, finishedWaits: 0,
      byLane: {},
    };
    for (const row of stmt.laneCountsSince.all({ since, local: local.local })) {
      const lane = row.lane ?? 'unknown';
      day.byLane[lane] ??= {};
      day.byLane[lane][row.event] = (day.byLane[lane][row.event] ?? 0) + row.n;
      if (row.event === 'held' && row.would === 0) day.heldLanesWouldAdmit += row.n;
      if ((row.event === 'admitted' || row.event === 'observed') && row.would === 1) day.admittedLanesWouldHold += row.n;
      if ((row.event === 'admitted' || row.event === 'timeout') && row.lane_wait_n > 0) {
        day.waitedS += row.waited ?? 0;
        day.laneWaitS += row.lane_waited ?? 0;
        day.finishedWaits += row.lane_wait_n;
      }
    }
    return {
      mode: last.lanes,
      limits: { heavy: last.heavy_limit, light: last.light_limit, total: last.total_limit },
      running,
      waiting,
      last24h: day,
      lastDecisionAt: last.ts,
    };
  }

  return {
    /**
     * Reads only the bytes appended since the last pass, so this stays cheap on
     * the fast loop however large the file grows.
     * @returns {number} rows inserted
     */
    ingest() {
      if (!existsSync(logPath)) return 0;
      const size = statSync(logPath).size;
      let offset = Number(stmt.offset.get()?.value ?? 0) || 0;
      // Smaller than the cursor means the file was rotated or truncated.
      // Reading from the old offset would land mid-line and stay wrong forever.
      if (size < offset) offset = 0;
      if (size <= offset) return 0;

      const fd = openSync(logPath, 'r');
      let text = '';
      try {
        const buf = Buffer.allocUnsafe(size - offset);
        const read = readSync(fd, buf, 0, buf.length, offset);
        text = buf.subarray(0, read).toString('utf8');
      } finally {
        closeSync(fd);
      }

      // Consume only up to the last newline. A hook may be mid-append, and half
      // an object would otherwise be parsed, dropped, and never seen again
      // because the cursor had already moved past it.
      const lastNl = text.lastIndexOf('\n');
      if (lastNl < 0) return 0;
      const consumed = text.slice(0, lastNl + 1);

      const n = this.ingestLines(consumed.split('\n'), hostId);
      stmt.setOffset.run(String(offset + Buffer.byteLength(consumed, 'utf8')));
      return n;
    },

    /**
     * Insert hook lines. Used for this host's own log (above) and for the lines
     * an agent host ships with its heartbeat, tagged with that host's id.
     * @returns {number} rows inserted
     */
    ingestLines(lines, fromHost = hostId) {
      let n = 0;
      for (const line of lines) {
        if (typeof line !== 'string' || !line.trim()) continue;
        const row = rowFrom(line);
        if (!row) continue;
        try {
          insert.run(...row, fromHost ?? null);
          n += 1;
        } catch (err) {
          // One malformed row must not stop the rest, or the same bad line is
          // retried on every tick for the life of the process.
          warn('admission row:', err.message);
        }
      }
      return n;
    },

    countInstalled(dirs) {
      let count = 0;
      for (const d of dirs) {
        try {
          const env = readFileSync(join(d.dir, '.env'), 'utf8');
          if (env.includes('ACTIONS_RUNNER_HOOK_JOB_STARTED=')) count += 1;
        } catch {
          // No .env, or unreadable. Counts as not installed, which is true.
        }
      }
      installed = { installed: count, total: dirs.length, checkedAt: Date.now() };
      return installed;
    },

    summary({ now = Date.now() } = {}) {
      const since = now - 24 * 3600 * 1000;
      const counts = {};
      let heldSeconds = 0;
      for (const row of stmt.countsSince.all(since)) {
        counts[row.event] = row.n;
        // Only a wait that ended in the job starting is time the mechanism
        // actually cost. A `held` row is the announcement of a wait, not the
        // wait itself — its waited_s is 0 by construction.
        if (row.event === 'admitted' || row.event === 'timeout') heldSeconds += row.waited ?? 0;
      }
      const last = stmt.last.get(local);
      // A stale hold (STALE_HOLD_MS) is left out of every count here.
      const latest = latestPerRunner()
        .filter((r) => !(WAITING_EVENTS.includes(r.event) && now - r.ts > STALE_HOLD_MS));
      const waiting = latest
        .filter((r) => WAITING_EVENTS.includes(r.event))
        .map((r) => ({
          runner: r.runner,
          repo: r.repo,
          // When the wait began: a later line (continued-hold, hold-reason,
          // promoted) carries the seconds waited so far.
          since: r.event !== 'held' && Number(r.waited_s) > 0 ? r.ts - Number(r.waited_s) * 1000 : r.ts,
          reason: r.reason,
          busy: r.busy,
          limit: r.limit_n,
          host: r.host_id ?? hostId,
          lane: r.lane ?? null,
          laneWouldHold: r.lane_would_hold == null ? null : r.lane_would_hold === 1,
          laneReason: r.lane_reason ?? null,
          // label: its PR carries the priority label; starved: promoted by
          // the starvation guard; null: no priority.
          priority: r.priority ?? null,
          pr: r.pr != null ? Number(r.pr) || null : null,
          // Waiting because a priority PR is ahead of it.
          yieldingToPriority: typeof r.reason === 'string' && r.reason.startsWith('a priority PR is next'),
        }));
      // Mode and limit per host, newest decision each. A fleet where one host
      // enforces 2 and another 6 is not described by a single number.
      const byHost = {};
      for (const row of lastByHost()) {
        byHost[row.host_id] = { mode: row.mode, limit: row.limit_n, lastDecisionAt: row.ts, waiting: 0 };
      }
      for (const w of waiting) {
        if (w.host && byHost[w.host]) byHost[w.host].waiting += 1;
      }
      return {
        lanes: lanesSummary(latest, since),
        // Reported from the events rather than from configuration. fleet.env is
        // read by the hooks inside a job, not by this process, so the events are
        // the only honest source for what mode is actually in force.
        mode: last?.mode ?? null,
        limit: last?.limit_n ?? null,
        lastDecisionAt: last?.ts ?? null,
        // 'fallback' means a hook could not find a Runner.Worker ancestor to
        // own its slot. Admission still functions, but it is the one condition
        // that can silently under-count concurrency, so it is surfaced here
        // rather than left to be inferred from an absence of holds.
        ownerKind: stmt.lastOwner.get(local)?.owner_kind ?? null,
        hooks: installed,
        last24h: counts,
        heldSeconds,
        waiting,
        byHost,
      };
    },

    /**
     * The lane the hook put each runner's current job in, for the standby
     * tiers (lib/tiers.js): runner name → { lane, run }, from the runner's
     * newest line while that line says its job is running or waiting.
     * @param {string|null} [host] - the host's id; this host's own rows by default
     */
    currentLanes(host = hostId) {
      const out = new Map();
      for (const r of latestPerRunner()) {
        if ((r.host_id ?? hostId) !== host || !r.lane) continue;
        if (!RUNNING_EVENTS.includes(r.event) && !WAITING_EVENTS.includes(r.event)) continue;
        out.set(r.runner, { lane: r.lane, run: r.run_id ?? null, waiting: WAITING_EVENTS.includes(r.event) });
      }
      return out;
    },

    /**
     * Jobs the hook admitted per repo and lane since `since` (ms), on one
     * host: { [repo]: { light, heavy, simulator } }. The standby tiers read it
     * to tell a repo whose jobs are nearly all light (lib/tiers.js lightRepoShare).
     * @param {string|null} [host] - the host's id; this host's own rows by default
     * @param {number} since
     */
    repoLanes(host = hostId, since = 0) {
      const out = {};
      for (const r of stmt.repoLanesSince.all(since)) {
        if ((r.host_id ?? hostId) !== host || !r.repo || !r.lane) continue;
        out[r.repo] ??= { light: 0, heavy: 0, simulator: 0 };
        out[r.repo][r.lane] = (out[r.repo][r.lane] ?? 0) + r.n;
      }
      return out;
    },

    recent(limit = 60) {
      return stmt.recent.all(Math.min(Number(limit) || 60, 500));
    },
  };
}
