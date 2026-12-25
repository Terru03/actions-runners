// A job's own timeout-minutes, read from the workflow files fleetd caches.
//
// hooks/job-started.sh holds a job at "Set up runner" while its lane is full.
// GitHub counts that hold against the job's timeout-minutes, and leaves the
// timeout out of the job message the runner gets, so the hook cannot see it.
// On 2026-12-07 forge held agents' kit-library 25.5 min for a heavy slot; its
// steps then passed in 4 min and GitHub cancelled it at 30 (run 47752325867).
// The hook asks /api/job-class for the job's budget, and this is where the
// timeout half of that answer comes from.
//
// The hook knows the job by GITHUB_JOB, its YAML id. In a reusable workflow
// that is the called file's own key, while GITHUB_REPOSITORY stays the
// caller's, so a called file's jobs are filed under every repo that calls it.
// When one id has several timeouts (two workflows with a `test` job), the
// shortest wins: a hold cut short costs a little load, a hold too long costs
// the build.

const MAX_MINUTES = 7 * 24 * 60;

const CALL = /^(?:\.\/(\.github\/workflows\/[^@\s]+)|([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(\.github\/workflows\/[^@\s]+)@\S+)$/;

// `${{ inputs.name }}`, alone in the value.
const INPUT = /^\$\{\{\s*inputs\.([A-Za-z0-9_-]+)\s*\}\}$/;

function minutes(value) {
  const n = typeof value === 'number' ? value : (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : NaN);
  return Number.isFinite(n) && n > 0 && n <= MAX_MINUTES ? n : null;
}

/**
 * Every job's timeout in seconds, by repo and job id.
 *
 * @param {{repo: string, path: string, content: string, is_default?: number|boolean}[]} files
 *   workflow_files rows; only the default branch's copies are read.
 * @param {(text: string) => {doc: any}} parseYaml - lib/yaml.js parseYaml
 * @returns {Map<string, Map<string, number>>} repo → job id → seconds
 */
export function jobTimeouts(files, parseYaml) {
  const docs = new Map(); // `${repo}\n${path}` → parsed doc
  for (const f of files ?? []) {
    if (f.is_default === 0 || f.is_default === false) continue;
    if (!f?.repo || !f?.path || typeof f.content !== 'string') continue;
    let doc = null;
    try { doc = parseYaml(f.content)?.doc ?? null; } catch { doc = null; }
    if (doc && typeof doc === 'object' && doc.jobs && typeof doc.jobs === 'object') docs.set(`${f.repo}\n${f.path}`, doc);
  }

  const out = new Map();
  // Also by the top-level workflow the job ran under: `repo\npath` → id → s.
  const byWorkflow = new Map();
  const keep = (map, key, id, s) => {
    const byJob = map.get(key) ?? new Map();
    const had = byJob.get(id);
    byJob.set(id, had == null ? s : Math.min(had, s));
    map.set(key, byJob);
  };
  let top = null;
  const put = (repo, id, s) => {
    if (s == null) return;
    keep(out, repo, id, s);
    if (top) keep(byWorkflow, top, id, s);
  };
  // A called file's input default, for `timeout-minutes: ${{ inputs.x }}`.
  const inputDefault = (doc, name) => {
    const on = doc.on ?? doc.true; // `on:` can parse as boolean true
    return on && typeof on === 'object' ? on.workflow_call?.inputs?.[name]?.default : undefined;
  };
  // Files one caller (repo) pulls in, with the `with:` it passes; depth-capped.
  const visit = (repo, doc, withArgs, depth) => {
    for (const [id, job] of Object.entries(doc.jobs)) {
      if (!job || typeof job !== 'object') continue;
      if (typeof job.uses === 'string') {
        if (depth >= 3) continue;
        const m = CALL.exec(job.uses.trim());
        if (!m) continue;
        const target = m[1] ? `${repo}\n${m[1]}` : `${m[2]}\n${m[3]}`;
        const called = docs.get(target) ?? docs.get(target.replace(/^[^\n]+/, (r) => r.toLowerCase()));
        if (called) visit(repo, called, job.with && typeof job.with === 'object' ? job.with : {}, depth + 1);
        continue;
      }
      let t = job['timeout-minutes'];
      if (typeof t === 'string') {
        const m = INPUT.exec(t.trim());
        if (m) t = withArgs?.[m[1]] ?? inputDefault(doc, m[1]);
      }
      const min = minutes(t);
      put(repo, id, min == null ? null : Math.round(min * 60));
    }
  };
  for (const [key, doc] of docs) {
    const repo = key.split('\n')[0];
    top = key;
    visit(repo, doc, null, 0);
  }
  out.byWorkflow = byWorkflow;
  return out;
}

// GITHUB_WORKFLOW_REF, `owner/repo/.github/workflows/ci.yml@refs/heads/x`,
// → `.github/workflows/ci.yml`; null for anything else.
export function workflowPathOf(ref) {
  const m = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/(\.github\/workflows\/[^@\s]+)(?:@.*)?$/.exec(String(ref ?? '').trim());
  return m ? m[1] : null;
}

/**
 * A cached index over the workflow cache, rebuilt at most every `ttlMs`.
 *
 * @param {object} opts
 * @param {() => object[]} opts.files - reads workflow_files rows
 * @param {(text: string) => {doc: any}} opts.parseYaml
 * @param {() => number} [opts.now]
 * @param {number} [opts.ttlMs]
 */
export function createJobTimeouts({ files, parseYaml, now = () => Date.now(), ttlMs = 300_000 }) {
  let index = null;
  let builtAt = -Infinity;
  const lower = (s) => String(s ?? '').toLowerCase();
  return {
    /**
     * Seconds, or null when no default-branch workflow gives this job a
     * timeout. With the workflow the job ran under (GITHUB_WORKFLOW_REF), that
     * workflow's own answer, so two workflows' jobs of one id (northwind's iOS
     * and Android `agent-shots`, 60 and 30 min) are told apart; without it, or
     * when that file has no such job, the shortest of the repo's.
     */
    lookup(repo, job, workflowRef = null) {
      const at = now();
      if (!index || at - builtAt >= ttlMs) {
        try {
          const built = jobTimeouts(files(), parseYaml);
          index = new Map([...built].map(([r, m]) => [lower(r), m]));
          index.byWorkflow = new Map([...built.byWorkflow].map(([k, m]) => [lower(k), m]));
        } catch {
          index = index ?? new Map();
        }
        builtAt = at;
      }
      const id = String(job ?? '').trim();
      const path = workflowPathOf(workflowRef);
      const exact = path ? index.byWorkflow?.get(lower(`${repo}\n${path}`))?.get(id) : null;
      return exact ?? index.get(lower(repo))?.get(id) ?? null;
    },
  };
}
