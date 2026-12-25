import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVE_RUN_STATUSES,
  isActiveRunStatus,
  filterActiveRuns,
  mergeRunPages,
  newerRun,
  activeRunQueryPaths,
  rateLimitBackoffUntil,
  budgetCadenceMs,
  endpointClass,
  GitHub,
} from '../lib/github.js';

describe('isActiveRunStatus', () => {
  test('recognises queued and in_progress', () => {
    assert.equal(isActiveRunStatus('queued'), true);
    assert.equal(isActiveRunStatus('in_progress'), true);
    assert.equal(isActiveRunStatus('IN_PROGRESS'), true);
  });

  test('rejects completed work', () => {
    assert.equal(isActiveRunStatus('completed'), false);
    assert.equal(isActiveRunStatus('failure'), false);
  });
});

describe('filterActiveRuns', () => {
  test('keeps only live statuses', () => {
    const runs = [
      { id: 1, status: 'queued' },
      { id: 2, status: 'completed' },
      { id: 3, status: 'in_progress' },
    ];
    const out = filterActiveRuns(runs);
    assert.deepEqual(out.map((r) => r.id), [1, 3]);
  });
});

describe('mergeRunPages', () => {
  test('dedupes by run id across pages', () => {
    const merged = mergeRunPages([
      [{ id: 10, status: 'queued' }, { id: 11, status: 'queued' }],
      [{ id: 11, status: 'queued' }, { id: 12, status: 'in_progress' }],
    ]);
    assert.equal(merged.length, 3);
    assert.deepEqual(merged.map((r) => r.id).sort((a, b) => a - b), [10, 11, 12]);
  });

  // jot-ios PR #181, 2026-10-11: attempt 2 failed, `gh run rerun --failed`
  // started attempt 3 under the same run id. Whichever page arrives first,
  // the merged run is the re-run, not the failure it retries.
  test('keeps the latest attempt of a re-run, in either page order', () => {
    const failed = { id: 38163415231, run_attempt: 2, status: 'completed', conclusion: 'failure', updated_at: '2026-10-11T21:32:14Z' };
    const rerun = { id: 38163415231, run_attempt: 3, status: 'in_progress', conclusion: null, updated_at: '2026-10-11T21:46:33Z' };
    for (const pages of [[[failed], [rerun]], [[rerun], [failed]]]) {
      const [only, ...rest] = mergeRunPages(pages);
      assert.equal(rest.length, 0);
      assert.equal(only.run_attempt, 3);
      assert.equal(only.status, 'in_progress');
    }
  });
});

describe('newerRun', () => {
  test('a higher attempt beats a later updated_at', () => {
    const a = { id: 1, run_attempt: 2, updated_at: '2026-10-11T22:00:00Z' };
    const b = { id: 1, run_attempt: 3, updated_at: '2026-10-11T21:00:00Z' };
    assert.equal(newerRun(a, b), b);
    assert.equal(newerRun(b, a), b);
  });

  test('within one attempt the later update wins, and a tie keeps the held copy', () => {
    const early = { id: 1, run_attempt: 1, status: 'in_progress', updated_at: '2026-10-11T21:00:00Z' };
    const late = { id: 1, run_attempt: 1, status: 'completed', updated_at: '2026-10-11T21:05:00Z' };
    assert.equal(newerRun(early, late), late);
    assert.equal(newerRun(late, early), late);
    const twin = { ...early };
    assert.equal(newerRun(early, twin), early);
    assert.equal(newerRun(undefined, early), early);
  });
});

describe('activeRunQueryPaths', () => {
  test('builds paginated queries for every live workflow status', () => {
    const paths = activeRunQueryPaths('owner/repo', { perPage: 100, maxPages: 2 });
    assert.equal(paths.length, 6);
    assert.ok(paths.some((p) => p.path.includes('status=queued&per_page=100&page=1')));
    assert.ok(paths.some((p) => p.path.includes('status=in_progress&per_page=100&page=2')));
    assert.ok(paths.some((p) => p.path.includes('status=waiting&per_page=100&page=1')));
  });

  test('every built status is an active one', () => {
    for (const { status } of activeRunQueryPaths('owner/repo')) {
      assert.ok(ACTIVE_RUN_STATUSES.has(status));
    }
  });
});

describe('budgetCadenceMs', () => {
  const now = 1_000_000_000_000;
  const at = (remaining, minutesLeft) =>
    budgetCadenceMs({ remaining, limit: 5000, resetAt: now + minutesLeft * 60_000, now });

  test('has no opinion while the allowance keeps pace with the window', () => {
    assert.equal(at(5000, 60), 0);
    assert.equal(at(1610, 30), 0); // 2026-11-02, half an hour in: 64% of the pace
  });

  test('gives way when the allowance falls behind', () => {
    assert.equal(at(1000, 30), 60_000);
    assert.equal(at(284, 19), 120_000); // 2026-11-02, three minutes before it ran out
    assert.equal(at(0, 15), 120_000);
  });

  test('says nothing without a reading, or once the window is over', () => {
    assert.equal(budgetCadenceMs({}), 0);
    assert.equal(budgetCadenceMs(), 0);
    assert.equal(budgetCadenceMs({ remaining: null, limit: null, resetAt: null, now }), 0);
    assert.equal(budgetCadenceMs({ remaining: 0, limit: 5000, resetAt: now - 1, now }), 0);
  });

  test('a clock ahead of the window does not relax it', () => {
    assert.equal(budgetCadenceMs({ remaining: 2000, limit: 5000, resetAt: now + 2 * 3_600_000, now }), 60_000);
  });

  describe('its own share of the allowance', () => {
    const own = (ownSpent, minutesLeft, remaining = 5000 - ownSpent) => budgetCadenceMs({
      remaining, limit: 5000, resetAt: now + minutesLeft * 60_000, now, ownSpent, share: 0.5,
    });

    test('has no opinion while its own spend keeps pace with its share', () => {
      assert.equal(own(0, 60), 0);
      assert.equal(own(1000, 30), 0); // 40% of 2,500 spent, half the window gone
    });

    test('slows before the shared allowance would notice', () => {
      // 2026-11-12: about 95 counted calls a minute with CI busy. Six minutes in,
      // ~570 spent: the login still looks fine (89% left), its own share does not.
      assert.equal(budgetCadenceMs({ remaining: 4430, limit: 5000, resetAt: now + 54 * 60_000, now }), 0);
      assert.equal(own(570, 54), 30_000);
      assert.equal(own(1700, 40), 60_000);
    });

    test('its share spent waits the longest step', () => {
      assert.equal(own(2500, 20), 120_000);
      assert.equal(own(3000, 20), 120_000);
    });

    test('the shared allowance still wins when it is the tighter one', () => {
      assert.equal(own(100, 30, 500), 120_000); // others spent the login down
    });

    test('a share of 0 or 1, or no count, turns it off', () => {
      const base = { remaining: 4430, limit: 5000, resetAt: now + 54 * 60_000, now, ownSpent: 570 };
      assert.equal(budgetCadenceMs({ ...base, share: 0 }), 0);
      assert.equal(budgetCadenceMs({ ...base, share: 1 }), 0);
      assert.equal(budgetCadenceMs({ ...base, ownSpent: undefined, share: 0.5 }), 0);
    });
  });
});

describe('endpointClass', () => {
  const cases = [
    ['repos/o/r/actions/runners?per_page=100', 'runners'],
    ['repos/o/r/actions/runs?per_page=12', 'runs'],
    ['repos/o/r/actions/runs?per_page=100&page=1&status=queued', 'runs-active'],
    ['repos/o/r/actions/runs?head_sha=abc&per_page=100', 'runs'],
    ['repos/o/r/actions/runs/123/jobs', 'run-jobs'],
    ['repos/o/r/actions/runs/123/jobs?filter=latest&per_page=100&page=1', 'run-jobs'],
    ['repos/o/r/actions/runs/123', 'run'],
    ['repos/o/r/actions/jobs/9', 'job'],
    ['repos/o/r/check-runs/9/annotations', 'annotations'],
    ['repos/o/r/commits/abc/check-runs?per_page=100', 'checks'],
    ['repos/o/r/pulls/5', 'checks'],
    ['repos/o/r/actions/workflows?per_page=100', 'workflows'],
    ['repos/o/r/contents/.github/workflows/ci.yml?ref=main', 'workflows'],
    ['user/repos?affiliation=owner&sort=pushed&per_page=100&page=1', 'roster'],
    ['https://api.github.com/repos/o/r/actions/runners', 'runners'],
    ['users/o/settings/billing/actions', 'billing'],
    ['repos/o/r/issues/1', 'other'],
  ];
  for (const [path, cls] of cases) {
    test(`${path} is ${cls}`, () => assert.equal(endpointClass(path), cls));
  }
});

describe('GitHub usage counts', () => {
  test('a 304 is counted apart from what the allowance paid for', () => {
    const gh = new GitHub({});
    gh.count('repos/o/r/actions/runners', 200);
    gh.count('repos/o/r/actions/runners', 304);
    gh.count('repos/o/r/actions/runners', 304);
    gh.count('repos/o/r/actions/runs/1', 200);
    assert.equal(gh.usage.hour.spent, 2);
    assert.equal(gh.usage.hour.free, 2);
    assert.deepEqual(gh.usage.hour.byClass.runners, { spent: 1, free: 2 });
    assert.deepEqual(gh.usage.hour.byClass.run, { spent: 1, free: 0 });
  });

  test('a new hour starts a new count and keeps the last one', () => {
    const gh = new GitHub({});
    gh.count('repos/o/r/actions/runners', 200);
    gh.usage.hour.at = '2000-01-01T00';
    gh.count('repos/o/r/actions/runners', 200);
    assert.equal(gh.usage.previous.at, '2000-01-01T00');
    assert.equal(gh.usage.previous.spent, 1);
    assert.equal(gh.usage.hour.spent, 1);
  });
});

describe('rateLimitBackoffUntil', () => {
  const now = 1_000_000;
  test('honours Retry-After', () => {
    assert.equal(rateLimitBackoffUntil({ now, retryAfterS: 30, remaining: 4995, resetAt: now + 3_600_000 }), now + 30_000);
  });
  test('waits for the reset only when the primary allowance is spent', () => {
    assert.equal(rateLimitBackoffUntil({ now, remaining: 0, resetAt: now + 900_000 }), now + 900_000);
  });
  test('a secondary limit waits a minute, doubling per strike up to 15 minutes', () => {
    const at = (strikes) => rateLimitBackoffUntil({ now, remaining: 4995, resetAt: now + 3_600_000, strikes }) - now;
    assert.deepEqual([0, 1, 2, 3, 4, 9].map(at), [60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
  });
});

describe('GitHub.get rate limiting', () => {
  function respond(status, headers = {}, body = '{}') {
    return new Response(body, { status, headers: { 'x-ratelimit-limit': '5000', ...headers } });
  }
  async function withFetch(responses, fn) {
    const real = globalThis.fetch;
    const queue = [...responses];
    globalThis.fetch = async () => queue.shift();
    try { return await fn(); } finally { globalThis.fetch = real; }
  }
  const reset = String(Math.floor(Date.now() / 1000) + 3000);

  test('a 429 with calls left backs off a minute, not until the hourly reset', async () => {
    const logs = [];
    const gh = new GitHub({ log: (m) => logs.push(m) });
    gh.token = 't';
    await withFetch([respond(429, { 'x-ratelimit-remaining': '4995', 'x-ratelimit-reset': reset })], async () => {
      await assert.rejects(gh.get('repos/a/b/actions/runs', { attempts: 1 }), (err) => err.rateLimited === true);
    });
    const wait = gh.backoffUntil - Date.now();
    assert.ok(wait > 50_000 && wait <= 60_000, `waited ${wait} ms`);
    assert.match(logs.join('\n'), /429 rate limited \(4995 of 5000 left\)/);
  });

  test('a 403 that is not rate limiting is an ordinary error and sets no backoff', async () => {
    const gh = new GitHub({ log: () => {} });
    gh.token = 't';
    await withFetch([respond(403, { 'x-ratelimit-remaining': '4990', 'x-ratelimit-reset': reset }, '{"message":"Resource not accessible by integration"}')], async () => {
      await assert.rejects(gh.get('repos/a/b/actions/runners', { attempts: 1 }), (err) => err.status === 403 && !err.rateLimited);
    });
    assert.equal(gh.backoffUntil, 0);
  });

  test('counts its spend in GitHub\'s window: a 304 is free, an expired window is dropped', async () => {
    const gh = new GitHub({ log: () => {} });
    gh.token = 't';
    await withFetch([
      respond(200, { 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': reset, etag: '"a"' }, '{"n":1}'),
      new Response(null, { status: 304, headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': reset } }),
      respond(200, { 'x-ratelimit-remaining': '4998', 'x-ratelimit-reset': reset }, '{"n":2}'),
    ], async () => {
      await gh.get('repos/a/b/actions/runs?status=queued', { attempts: 1 });
      await gh.get('repos/a/b/actions/runs?status=queued', { attempts: 1 });
      await gh.get('repos/a/b/actions/runners', { attempts: 1 });
    });
    assert.deepEqual(gh.window, { resetAt: Number(reset) * 1000, spent: 2 });
    assert.deepEqual(gh.windows.live(Number(reset) * 1000), []);
  });

  // Forge, 2026-12-25: Actions calls answered with one reset, pulls and labels
  // with another, in turn. The count read 1 with 220 calls spent.
  test('answers from two allowances in turn erase neither count, and the tighter one leads', async () => {
    const gh = new GitHub({ log: () => {} });
    gh.token = 't';
    const other = String(Number(reset) - 600);
    const jitter = String(Number(other) + 1);
    const answers = [];
    for (let i = 0; i < 4; i++) {
      answers.push(respond(200, { 'x-ratelimit-remaining': String(900 - i), 'x-ratelimit-reset': reset }, '{}'));
      answers.push(respond(200, { 'x-ratelimit-remaining': String(3500 - i), 'x-ratelimit-reset': i % 2 ? jitter : other }, '{}'));
    }
    await withFetch(answers, async () => {
      for (let i = 0; i < 4; i++) {
        await gh.get('repos/a/b/actions/runners', { attempts: 1, etag: false });
        await gh.get('repos/a/b/pulls/1', { attempts: 1, etag: false });
      }
    });
    assert.deepEqual(gh.windows.live().map((w) => [w.resetAt, w.remaining, w.spent]), [
      [Number(reset) * 1000, 897, 4],
      [Number(other) * 1000, 3497, 4],
    ]);
    assert.equal(gh.usage.hour.spent, 8);
    // The last answer said 3,497 left; an Actions call has 897.
    assert.equal(gh.rate.remaining, 897);
    assert.deepEqual(gh.window, { resetAt: Number(reset) * 1000, spent: 4 });
  });

  test('its own share slows the loop although another allowance answered last', () => {
    const gh = new GitHub({ log: () => {} });
    const now = Date.now();
    const head = (remaining, resetInMin) => new Headers({ 'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset': String(Math.round(now / 1000) + resetInMin * 60) });
    for (let i = 0; i < 2500; i++) gh.windows.seen(head(4900 - i, 30), { now });
    gh.windows.seen(head(4999, 50), { now });
    assert.equal(gh.cadenceMs({ share: 0.5, now }), 120_000);
    assert.equal(gh.cadenceMs({ share: 0.5, now: now + 31 * 60_000 }), 0);
  });

  test('a window that ends is logged once, split between this daemon and the rest of the login', () => {
    const logs = [];
    const gh = new GitHub({ log: (m) => logs.push(m) });
    const now = Number(reset) * 1000 - 60_000;
    const head = (remaining, at) => new Headers({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset': String(at) });
    gh.windows.seen(head(4000, Number(reset)), { now });
    gh.windows.seen(head(3990, Number(reset)), { now });
    assert.deepEqual(gh.windows.report(now).map((w) => [w.spent, w.others]), [[2, 1008]]);
    for (const at of [80_000, 81_000]) gh.windows.seen(head(4999, Number(reset) + 3600), { now: now + at });
    assert.equal(logs.length, 1);
    assert.match(logs[0], /1010 of 5000 used: 2 by this daemon, 1008 by the rest of the login/);
  });

  test('answers still carrying a window that just reset count in it, and it closes once', () => {
    const logs = [];
    const gh = new GitHub({ log: (m) => logs.push(m) });
    const at = Number(reset) * 1000;
    const head = (remaining, r) => new Headers({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset': String(r) });
    const [old, next] = [Number(reset), Number(reset) + 3600];
    gh.windows.seen(head(2000, old), { now: at - 1000 });
    // The first second after a reset: both windows answer in turn.
    for (let i = 1; i <= 40; i++) {
      gh.windows.seen(head(2000 - i, old), { now: at + i * 20 });
      gh.windows.seen(head(5000 - i, next), { now: at + i * 20 });
    }
    assert.deepEqual(logs, [], 'not closed while late answers still arrive');
    assert.deepEqual(gh.windows.report(at + 900).map((w) => [w.resetAt, w.spent]), [[next * 1000, 40]], 'the old one no longer paces anything');
    // One very late answer after it closed does not open it again.
    gh.windows.seen(head(4900, next), { now: at + 20_000 });
    assert.equal(gh.windows.seen(head(1960, old), { now: at + 21_000 }).remaining, 1960);
    gh.windows.seen(head(4899, next), { now: at + 22_000 });
    assert.equal(logs.length, 1);
    assert.match(logs[0], /3040 of 5000 used: 41 by this daemon, 2999 by the rest of the login/);
  });

  test('answers out of order never give back what was spent', () => {
    const gh = new GitHub({ log: () => {} });
    const head = (remaining) => new Headers({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': String(remaining), 'x-ratelimit-reset': reset });
    gh.windows.seen(head(0));
    gh.windows.seen(head(3));
    assert.equal(gh.rate.remaining, 0);
  });

  test('a secondary-limit 403 backs off; a later success resets the strikes', async () => {
    const gh = new GitHub({ log: () => {} });
    gh.token = 't';
    await withFetch([
      respond(403, { 'x-ratelimit-remaining': '4000', 'x-ratelimit-reset': reset }, '{"message":"You have exceeded a secondary rate limit"}'),
    ], async () => {
      await assert.rejects(gh.get('x', { attempts: 1 }), (err) => err.rateLimited === true);
    });
    assert.equal(gh.rateStrikes, 1);
    gh.backoffUntil = 0;
    await withFetch([respond(200, { 'x-ratelimit-remaining': '3999', 'x-ratelimit-reset': reset }, '{"ok":true}')], async () => {
      assert.deepEqual((await gh.get('x', { attempts: 1, etag: false })).data, { ok: true });
    });
    assert.equal(gh.rateStrikes, 0);
  });
});

describe('GitHub ETag cache across a restart', () => {
  test('an exported cache lets a new process send If-None-Match and serve the kept body on a 304', async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 3000);
    const real = globalThis.fetch;
    const seen = [];
    const queue = [
      new Response('{"workflows":[1]}', { status: 200, headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': reset, etag: '"w1"' } }),
      new Response(null, { status: 304, headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': reset } }),
    ];
    globalThis.fetch = async (url, init) => { seen.push(init.headers['If-None-Match'] ?? null); return queue.shift(); };
    try {
      const before = new GitHub({ log: () => {} });
      before.token = 't';
      await before.get('repos/a/b/actions/workflows?per_page=100', { attempts: 1 });
      // What fleetd writes to state/github-etags.json and reads back after a restart.
      const saved = JSON.parse(JSON.stringify(before.exportCache()));

      const after = new GitHub({ log: () => {} });
      after.token = 't';
      assert.equal(after.importCache(saved), 1);
      const res = await after.get('repos/a/b/actions/workflows?per_page=100', { attempts: 1 });
      assert.equal(res.notModified, true);
      assert.deepEqual(res.data, { workflows: [1] });
      assert.deepEqual(seen, [null, '"w1"']);
      // The spend outlives the restart as well; the 304 added nothing to it.
      assert.equal(after.window.spent, 1);
    } finally {
      globalThis.fetch = real;
    }
  });

  test('a broken or foreign file imports nothing, and what the process fetched itself wins', () => {
    const gh = new GitHub({ log: () => {} });
    assert.equal(gh.importCache(null), 0);
    assert.equal(gh.importCache({ version: 2, entries: [] }), 0);
    assert.equal(gh.importCache({ version: 1, entries: [], windows: [null, {}, { resetAt: 1, limit: 5000, remaining: 1, spent: 9 }] }), 0);
    assert.deepEqual(gh.rate, { remaining: null, limit: null, resetAt: null });
    assert.equal(gh.importCache({ version: 1, entries: [['u', 5, {}], 'x'] }), 0);
    gh.etags.set('https://api.github.com/x', '"new"');
    gh.cache.set('https://api.github.com/x', { fresh: true });
    assert.equal(gh.importCache({ version: 1, entries: [['https://api.github.com/x', '"old"', { fresh: false }]] }), 0);
    assert.equal(gh.etags.get('https://api.github.com/x'), '"new"');
  });

  // Unbounded, forge's cache reached 32,363 responses and 537 MB: 26 s to read
  // at start, too big to write, and a 2.8 GB daemon under memory pressure.
  test('keeps at most cacheMax responses, evicting the least recently used', async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 3000);
    const h = (etag) => ({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': reset, ...(etag ? { etag } : {}) });
    const real = globalThis.fetch;
    const queue = [];
    globalThis.fetch = async () => queue.shift();
    try {
      const gh = new GitHub({ log: () => {}, cacheMax: 3 });
      gh.token = 't';
      for (const n of [1, 2, 3]) {
        queue.push(new Response(`{"n":${n}}`, { status: 200, headers: h(`"e${n}"`) }));
        await gh.get(`r/${n}`, { attempts: 1 });
      }
      // A 304 on r/1 is a use: r/2 is now the oldest.
      queue.push(new Response(null, { status: 304, headers: h() }));
      assert.deepEqual((await gh.get('r/1', { attempts: 1 })).data, { n: 1 });
      queue.push(new Response('{"n":4}', { status: 200, headers: h('"e4"') }));
      await gh.get('r/4', { attempts: 1 });
      const urls = [...gh.etags.keys()].map((u) => u.split('/').pop());
      assert.deepEqual(urls, ['3', '1', '4']);
      assert.equal(gh.cache.size, 3);
      assert.equal(gh.cache.has('https://api.github.com/r/2'), false);
    } finally {
      globalThis.fetch = real;
    }
  });

  test('an oversized file from before the bound imports only its newest cacheMax', () => {
    const gh = new GitHub({ log: () => {}, cacheMax: 2 });
    const entries = [1, 2, 3, 4].map((n) => [`https://api.github.com/r/${n}`, `"e${n}"`, { n }]);
    assert.equal(gh.importCache({ version: 1, entries }), 2);
    assert.deepEqual([...gh.etags.keys()].map((u) => u.split('/').pop()), ['3', '4']);
    assert.deepEqual(gh.exportCache().entries.map((e) => e[2].n), [3, 4], 'and saves in use order, oldest first');
  });
});

