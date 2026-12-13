// A job's admission lane, from how long it has been running lately.
//
// hooks/job-started.sh puts every job in a lane (FLEET_ADMIT_LANES): `light`
// jobs are short and cheap and get many slots, `heavy` ones (Xcode, Gradle,
// Playwright, pytest + dbt) few. A pattern in fleet.env decides first; for the
// rest the hook asks here, with the repo and GITHUB_JOB, the job's YAML id.
//
// The history that matches that key exactly is the hook's own: every release
// line in the admission log carries the repo, the job id and ran_s, how long
// the job held its slot, which leaves the admission hold out. GitHub's job rows
// carry the display name instead ("ci / test", "Migration filenames"), which
// for a reusable workflow ends in the id and otherwise may share nothing with
// it, and their duration includes the hold. So the admission log is read
// first, and the jobs table only when it has too few releases (a job new to
// the hook, or a display name passed by hand), matched on the whole name or
// its last " / " part.
//
// Too few samples either way is `unknown`, which the hook treats as heavy: a
// heavy job let into the light lane is what overloads the host.

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEFAULTS = { minSamples: 5, maxSamples: 30, windowDays: 14, cacheMs: 60_000, shortJobS: 90 };

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

// The nearest-rank 90th percentile: the run the hook's timeout budget plans
// for (hooks/common.sh admit_budget_init), so one slow run in ten still fits.
function p90(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(0.9 * s.length) - 1)];
}

const likeEscape = (s) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * @param {object} opts
 * @param {import('node:sqlite').DatabaseSync} opts.db
 * @param {() => number} [opts.now]
 * @param {() => number} [opts.shortJobS] - the host's FLEET_ADMIT_SHORT_JOB_S,
 *   used when the hook does not send its own.
 */
export function createJobClass({ db, now = () => Date.now(), shortJobS = () => DEFAULTS.shortJobS, ...opts } = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const stmt = {
    // The unary + keeps the planner on (repo, job, ts) instead of (event, ts),
    // which read every release of the window across all repos: 7.3 ms against
    // 1.5 ms per lookup on forge, and the standby tiers look up every queued job.
    released: db.prepare(`
      SELECT ran_s FROM admission_events_dedup
      WHERE +event = 'released' AND repo = ? AND job = ? AND ts >= ? AND ran_s IS NOT NULL
      ORDER BY ts DESC LIMIT ?`),
    jobs: db.prepare(`
      SELECT duration_ms FROM jobs
      WHERE repo = ? AND (name = ? OR name LIKE ? ESCAPE '\\')
        AND conclusion = 'success' AND duration_ms IS NOT NULL AND started_at >= ?
      ORDER BY started_at DESC LIMIT ?`),
  };
  const cache = new Map();

  return {
    /**
     * @returns {{ repo: string, job: string, class: 'light'|'heavy'|'unknown',
     *             p50Ms: number|null, p90Ms: number|null, n: number, source: string, shortJobS: number }}
     * @throws {Error} with .status 400 for a malformed query
     */
    lookup({ repo, job, shortS } = {}) {
      repo = String(repo ?? '');
      job = String(job ?? '').trim();
      if (!REPO.test(repo) || !job || job.length > 200) {
        throw Object.assign(new Error('repo (owner/name) and job required'), { status: 400 });
      }
      const threshold = /^[0-9]{1,5}$/.test(String(shortS ?? '')) && Number(shortS) > 0
        ? Number(shortS) : shortJobS();
      const key = `${repo}\n${job}\n${threshold}`;
      const at = now();
      const hit = cache.get(key);
      if (hit && at - hit.at < cfg.cacheMs) return hit.value;

      // A display name like "ci / test" ends in the id the hook would send.
      const id = job.includes(' / ') ? job.split(' / ').pop().trim() : job;
      const since = at - cfg.windowDays * 86_400_000;
      let samples = stmt.released.all(repo, id, since, cfg.maxSamples).map((r) => Number(r.ran_s) * 1000);
      let source = 'admission';
      if (samples.length < cfg.minSamples) {
        const fromJobs = stmt.jobs
          .all(repo, job, `% / ${likeEscape(id)}`, new Date(since).toISOString(), cfg.maxSamples)
          .map((r) => Number(r.duration_ms));
        if (fromJobs.length > samples.length) {
          samples = fromJobs;
          source = 'jobs';
        }
      }
      const n = samples.length;
      const p50Ms = median(samples);
      // Too few runs to trust a tail: no p90, and the hook plans without one.
      const p90Ms = n < cfg.minSamples ? null : p90(samples);
      const cls = n < cfg.minSamples ? 'unknown' : p50Ms < threshold * 1000 ? 'light' : 'heavy';
      const value = { repo, job, class: cls, p50Ms, p90Ms, n, source: n ? source : 'none', shortJobS: threshold };
      cache.set(key, { at, value });
      if (cache.size > 2000) cache.clear();
      return value;
    },
  };
}

// ---- the hook's lane order, for jobs the hook has not seen yet ---------------
//
// hooks/common.sh admit_classify_lane puts a job in a lane in this order: a
// Simulator runner's job is `simulator`; then an exact FLEET_ADMIT_HEAVY_PATTERNS
// entry, an exact FLEET_ADMIT_LIGHT_PATTERNS entry, a heavy wildcard, a light
// wildcard; then the history above (lookup), where `unknown` and no answer are
// both heavy. The standby-tiers controller (lib/tiers.js) has to know a QUEUED
// job's lane before any hook runs, to release a parked runner only into a lane
// with room, so the same order is kept here. The Simulator rule is the
// controller's own: it depends on the runner, which GitHub has not picked yet.
//
// The hook matches `owner/repo:GITHUB_JOB` and `repo:GITHUB_JOB`, where
// GITHUB_JOB is the job's YAML id. GitHub's job list carries the display name
// instead, so admitJobId() reads the id out of it the way it is usually built:
// the last " / " part of a reusable workflow's name, without a matrix's
// " (a, b)". A job with its own `name:` keeps that name, matches no pattern,
// and falls to its history, which lookup() matches on the display name too.

/** FLEET_ADMIT_HEAVY_PATTERNS and FLEET_ADMIT_LIGHT_PATTERNS, split as the hook splits them. */
export function admitLaneSettings(env = {}) {
  const list = (v) => String(v ?? '').split(/[,\s]+/).filter(Boolean);
  return {
    heavyPatterns: list(env.FLEET_ADMIT_HEAVY_PATTERNS),
    lightPatterns: list(env.FLEET_ADMIT_LIGHT_PATTERNS),
  };
}

// A shell `case` pattern: `*`, `?` and bracket expressions, the rest literal.
function shellGlob(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i];
    if (c === '*') re += '.*';
    else if (c === '?') re += '.';
    else if (c === '[') {
      const end = pattern.indexOf(']', i + 2);
      if (end < 0) {
        re += '\\[';
        continue;
      }
      let body = pattern.slice(i + 1, end);
      if (body.startsWith('!')) body = `^${body.slice(1)}`;
      re += `[${body.replace(/\\/g, '\\\\')}]`;
      i = end;
    } else re += c.replace(/[.+^${}()|\\/]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const WILD = /[*?[]/;

/** hooks/common.sh admit_job_matches: `which` is 'exact' or 'wild'. */
export function admitJobMatches(patterns, which, repo, job) {
  const full = `${repo}:${job}`;
  const short = `${String(repo).split('/').pop()}:${job}`;
  return (patterns ?? []).some((p) => {
    if ((which === 'exact') === WILD.test(p)) return false;
    let re;
    try {
      re = shellGlob(p);
    } catch {
      return false;
    }
    return re.test(full) || re.test(short);
  });
}

/** The YAML job id a display name most likely carries. */
export function admitJobId(name) {
  const last = String(name ?? '').split(' / ').pop().trim();
  return last.replace(/\s+\([^()]*\)$/, '').trim();
}

/**
 * The lane the hook would give this job, short of the Simulator rule.
 * @param {object} o
 * @param {string} o.repo   - owner/name
 * @param {string} o.job    - GitHub's job name (display name)
 * @param {string[]} o.heavyPatterns
 * @param {string[]} o.lightPatterns
 * @param {(repo: string, job: string) => (string|null)} [o.history] - the class
 *   lookup() gives ('light', 'heavy', 'unknown'), or null for no answer
 * @returns {{ lane: 'heavy'|'light', source: string }}
 */
export function admitLaneOf({ repo, job, heavyPatterns = [], lightPatterns = [], history = null }) {
  const id = admitJobId(job);
  if (admitJobMatches(heavyPatterns, 'exact', repo, id)) return { lane: 'heavy', source: 'pattern' };
  if (admitJobMatches(lightPatterns, 'exact', repo, id)) return { lane: 'light', source: 'pattern' };
  if (admitJobMatches(heavyPatterns, 'wild', repo, id)) return { lane: 'heavy', source: 'pattern' };
  if (admitJobMatches(lightPatterns, 'wild', repo, id)) return { lane: 'light', source: 'pattern' };
  let cls = null;
  try {
    // Without the matrix suffix: lookup() takes the id from the last " / "
    // part itself and also matches the display name in the jobs table.
    cls = history ? history(repo, String(job ?? '').replace(/\s+\([^()]*\)$/, '').trim()) : null;
  } catch {
    cls = null;
  }
  if (cls === 'light') return { lane: 'light', source: 'history' };
  if (cls === 'heavy') return { lane: 'heavy', source: 'history' };
  return { lane: 'heavy', source: cls === 'unknown' ? 'unknown' : 'fallback' };
}
