import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, UPSERT_REPO } from '../lib/db.js';
import { reposToPrune, repoIsGone, workflowFilesFor } from '../lib/workflow-cache.js';

describe('reposToPrune', () => {
  test('drops cached repos missing from the live roster', () => {
    const cachedRepos = ['o/app', 'o/fleet-collector', 'o/data-platform-reference', 'o/app'];
    const liveRepos = new Set(['o/app', 'o/other']);
    assert.deepEqual(reposToPrune({ cachedRepos, liveRepos }),
      ['o/data-platform-reference', 'o/fleet-collector']);
  });

  test('prunes nothing when the roster refresh failed or came back empty', () => {
    const cachedRepos = ['o/app', 'o/gone'];
    assert.deepEqual(reposToPrune({ cachedRepos, liveRepos: null }), []);
    assert.deepEqual(reposToPrune({ cachedRepos, liveRepos: new Set() }), []);
  });
});

describe('repoIsGone', () => {
  test('404 and 410 mean gone; rate limits and server errors do not', () => {
    assert.equal(repoIsGone({ status: 404 }), true);
    assert.equal(repoIsGone({ status: 410 }), true);
    for (const status of [403, 429, 500, 502, undefined]) {
      assert.equal(repoIsGone({ status }), false, String(status));
    }
    assert.equal(repoIsGone(null), false);
  });
});

describe('workflowFilesFor', () => {
  const CI = '.github/workflows/ci.yml';
  const REL = '.github/workflows/release.yml';
  const list = [{ path: CI, name: 'CI' }, { path: REL, name: 'Release' }, { path: 'dynamic/pages', name: 'Pages' }];
  const fail = (status) => Object.assign(new Error(String(status)), { status });
  // Counts what is asked, so a test can say what a pass costs.
  const github = (dirs, contents = {}) => {
    const asked = [];
    return {
      asked,
      listDir: async (ref) => {
        asked.push(`dir ${ref}`);
        if (dirs[ref] instanceof Error) throw dirs[ref];
        return dirs[ref];
      },
      fetchFile: async (path, ref) => {
        asked.push(`file ${path} ${ref}`);
        const c = contents[path];
        if (c instanceof Error) throw c;
        return c ?? null;
      },
    };
  };

  test('asks for no file a branch does not have, and downloads only what changed', async () => {
    const gh = github({
      main: [{ path: CI, sha: 'c2' }],
      develop: [{ path: CI, sha: 'c1' }, { path: REL, sha: 'r1' }],
    }, { [CI]: { sha: 'c2', content: 'new' } });
    const held = [
      { path: CI, ref: 'main', sha: 'c1', content: 'old' },
      { path: CI, ref: 'develop', sha: 'c1', content: 'old' },
      { path: REL, ref: 'develop', sha: 'r1', content: 'rel' },
    ];
    const out = await workflowFilesFor({ list, refs: ['main', 'develop'], held, ...gh });
    assert.deepEqual(gh.asked, ['dir main', `file ${CI} main`, 'dir develop']);
    assert.equal(out.downloaded, 1);
    assert.deepEqual(out.files.map((f) => [f.path, f.ref, f.name, f.sha, f.content]), [
      [CI, 'main', 'CI', 'c2', 'new'],
      [CI, 'develop', 'CI', 'c1', 'old'],
      [REL, 'develop', 'Release', 'r1', 'rel'],
    ]);
    assert.deepEqual(out.keep, []);
  });

  test('a ref GitHub could not answer for keeps its rows; a 404 lets them go', async () => {
    const held = [
      { path: CI, ref: 'main', sha: 'c1', content: 'x' },
      { path: CI, ref: 'gone', sha: 'c1', content: 'x' },
    ];
    const gh = github({ main: fail(429), gone: fail(404) });
    const out = await workflowFilesFor({ list, refs: ['main', 'gone'], held, ...gh });
    assert.deepEqual(out.files, []);
    assert.deepEqual(out.keep, [held[0]]);
  });

  test('a changed file whose download fails keeps the copy already held', async () => {
    const held = [{ path: CI, ref: 'main', sha: 'c1', content: 'x' }];
    const gh = github({ main: [{ path: CI, sha: 'c2' }, { path: REL, sha: 'r1' }] },
      { [CI]: fail(503), [REL]: fail(503) });
    const out = await workflowFilesFor({ list, refs: ['main'], held, ...gh });
    assert.deepEqual(out.files, []);
    assert.deepEqual(out.keep, held);
  });
});

describe('repo upsert SQL', () => {
  let dir;
  let db;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'wf-cache-'));
    db = openDb(join(dir, 'test.db'));
  });
  after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test('the repo upsert refreshes visibility and name', () => {
    const upsert = db.prepare(UPSERT_REPO);
    upsert.run('o/tool-repo', 'tool-repo', 0, 1, '2026-09-01', 2, 1, 1);
    upsert.run('o/tool-repo', 'tool-repo2', 0, 0, '2026-10-01', 2, 1, 2);
    const row = db.prepare('SELECT name, private, pushed_at FROM repos WHERE full_name = ?').get('o/tool-repo');
    assert.equal(row.private, 0);
    assert.equal(row.name, 'tool-repo2');
    assert.equal(row.pushed_at, '2026-10-01');
  });
});
