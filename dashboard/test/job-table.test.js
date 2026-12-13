import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../lib/db.js';
import { buildJobTable, formatJobTable, hookKey, writeJobTable } from '../lib/job-table.js';
import { createJobClass } from '../lib/job-class.js';
import { createJobTimeouts } from '../lib/job-timeout.js';
import { parseYaml } from '../lib/yaml.js';

// The job hooks read this table instead of asking /api/job-class (forge
// 2026-12-12: fleetd's stalls left 316 of 2,147 holds with no answer). Every
// row must say what the route says for the same question.
const NOW = Date.parse('2026-12-13T15:00:00Z');
const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'job-table-'));
  dirs.push(dir);
  return { dir, db: openDb(join(dir, 'fleet.db')) };
}
function releases(db, repo, job, secs) {
  const ins = db.prepare(`INSERT INTO admission_events (ts, event, repo, job, ran_s, host_id)
                          VALUES (?, 'released', ?, ?, ?, 'forge')`);
  secs.forEach((s, i) => ins.run(NOW - 3600_000 - i * 60_000, repo, job, s));
}

const FILES = [
  { repo: 'acme/app', path: '.github/workflows/ios.yml', is_default: 1, content: `
on: push
jobs:
  agent-shots:
    timeout-minutes: 60
    runs-on: self-hosted
  lint:
    timeout-minutes: 5
    runs-on: self-hosted
` },
  { repo: 'acme/app', path: '.github/workflows/android.yml', is_default: 1, content: `
on: push
jobs:
  agent-shots:
    timeout-minutes: 30
    runs-on: self-hosted
  ci:
    uses: ./.github/workflows/reusable.yml
    with:
      minutes: 12
` },
  { repo: 'acme/app', path: '.github/workflows/reusable.yml', is_default: 1, content: `
on:
  workflow_call:
    inputs:
      minutes:
        default: 20
jobs:
  test:
    timeout-minutes: \${{ inputs.minutes }}
    runs-on: self-hosted
` },
];

describe('buildJobTable', () => {
  const { db } = fresh();
  releases(db, 'acme/app', 'lint', [20, 22, 25, 30, 21, 24]);
  releases(db, 'acme/app', 'agent-shots', [900, 1000, 1100, 950, 1200]);
  releases(db, 'acme/app', 'gone', [40, 41, 42, 43, 44]); // in no cached workflow
  const rows = buildJobTable({ db, files: FILES, parseYaml, shortJobS: 90, now: NOW });
  const byKey = new Map(rows.map(([k, ...v]) => [k, v]));

  test('the hook\'s own key, lowercased', () => {
    assert.equal(hookKey('Acme/App', 'build (ios, 18)', 'CI.yml'), 'acme_app__build__ios__18___ci.yml');
    // The hook's: printf '%s__%s__%s' | tr -c 'A-Za-z0-9._-' '_', then tr A-Z a-z.
    const sh = execFileSync('bash', ['-c',
      "printf '%s__%s__%s' 'Acme/App' 'build (ios, 18)' 'CI.yml' | tr -c 'A-Za-z0-9._-' '_' | tr 'A-Z' 'a-z'"]).toString();
    assert.equal(hookKey('Acme/App', 'build (ios, 18)', 'CI.yml'), sh);
  });

  test('each workflow\'s own timeout, and the shortest without one', () => {
    assert.deepEqual(byKey.get('acme_app__agent-shots__ios.yml'), ['heavy', '1000', '1200', '3600']);
    assert.deepEqual(byKey.get('acme_app__agent-shots__android.yml'), ['heavy', '1000', '1200', '1800']);
    assert.deepEqual(byKey.get('acme_app__agent-shots__'), ['heavy', '1000', '1200', '1800']);
  });

  test('a reusable workflow\'s job under its caller, with the caller\'s input', () => {
    assert.deepEqual(byKey.get('acme_app__test__android.yml'), ['unknown', '', '', '720']);
  });

  test('a job the hook ran that no cached workflow names: class only', () => {
    assert.deepEqual(byKey.get('acme_app__gone__'), ['light', '42', '44', '']);
  });

  test('every row agrees with /api/job-class', () => {
    const classes = createJobClass({ db, now: () => NOW, shortJobS: () => 90 });
    const timeouts = createJobTimeouts({ files: () => FILES, parseYaml, now: () => NOW });
    const secs = (ms) => (ms == null ? '' : String(Math.ceil(ms / 1000)));
    for (const [repo, job, wf] of [
      ['acme/app', 'lint', 'ios.yml'], ['acme/app', 'lint', ''],
      ['acme/app', 'agent-shots', 'ios.yml'], ['acme/app', 'agent-shots', 'android.yml'],
      ['acme/app', 'test', 'android.yml'], ['acme/app', 'gone', ''],
    ]) {
      const c = classes.lookup({ repo, job, shortS: 90 });
      const t = timeouts.lookup(repo, job, wf ? `${repo}/.github/workflows/${wf}@refs/heads/main` : null);
      assert.deepEqual(byKey.get(hookKey(repo, job, wf)),
        [c.class, secs(c.p50Ms), secs(c.p90Ms), t == null ? '' : String(t)], `${repo} ${job} ${wf}`);
    }
  });

  test('sorted, and no tab or newline inside a field', () => {
    const keys = rows.map((r) => r[0]);
    assert.deepEqual(keys, [...keys].sort());
    for (const r of rows) for (const f of r) assert.doesNotMatch(f, /[\t\n]/);
  });
});

describe('writeJobTable', () => {
  test('a header the hook reads, then the rows; no file left aside', () => {
    const { dir } = fresh();
    const path = join(dir, '.admission', 'job-class.tsv');
    const n = writeJobTable(path, [['acme_app__lint__', 'light', '22', '30', '300']], NOW, 90);
    assert.equal(n, 1);
    assert.equal(readFileSync(path, 'utf8'),
      `# ts=${NOW / 1000} rows=1 short=90\nacme_app__lint__\tlight\t22\t30\t300\n`);
    assert.deepEqual(readdirSync(join(dir, '.admission')), ['job-class.tsv']);
  });

  test('an empty table is still a table', () => {
    assert.equal(formatJobTable([], NOW, 90), `# ts=${NOW / 1000} rows=0 short=90\n`);
  });
});
