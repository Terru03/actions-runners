// Lightweight route-level smoke tests.
//
// These spin up a real fleetd.js instance against an in-memory database and
// verify that the right status codes come back for the endpoints we care about.
// They exercise the HTTP layer, not the business logic — the business logic has
// its own unit tests. Each test makes one or two real HTTP requests.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHostToken } from '../lib/host-auth.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const FLEETD = join(HERE, '..', 'fleetd.js');

// Spin up a fleetd instance and return { port, token, kill }
async function startDaemon(extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fleetd-test-'));
  const port = 17878 + Math.floor(Math.random() * 1000);
  const tokenFile = join(dir, '.fleet-token');
  const token = 'a'.repeat(64);
  writeFileSync(tokenFile, token + '\n', { mode: 0o600 });
  // A `gh` with no login, first on PATH. The daemon collects as soon as it
  // starts, and with the developer's login a run of this file read the whole
  // account from an empty cache: about 700 counted calls in two minutes
  // (2026-12-25), out of the 5,000 an hour everything on that login shares.
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'gh'), '#!/bin/sh\necho "no GitHub login in tests" >&2\nexit 1\n', { mode: 0o755 });

  const proc = fork(FLEETD, [], {
    env: {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      GH_TOKEN: '',
      GITHUB_TOKEN: '',
      FLEET_PORT: String(port),
      FLEET_HOST: '127.0.0.1',
      FLEET_ROOT: dir,
      FLEET_DB: join(dir, 'fleet.db'),
      FLEET_TOKEN_FILE: tokenFile,
      // Stated rather than left to the fallback. Agent auth reuses the control
      // token only when no agent token is configured, and it looks for one at
      // dashboard/.fleet-agent-token — a path outside the temp FLEET_ROOT, and
      // so outside this test's control. The federation tests authenticate with
      // the control token, so they passed for as long as that file happened not
      // to exist and returned 403 the moment `fleetctl.sh install` created it,
      // naming nothing that would lead anyone to the cause.
      //
      // Setting the file path instead of the value would not fix it: that path
      // is created on demand, so the daemon would mint a random token there and
      // reject the control token just the same.
      FLEET_AGENT_TOKEN: token,
      FLEET_AGENT_TOKENS_FILE: join(dir, 'host-tokens.json'),
      // The default lives in the dashboard directory, where test pairings
      // would land in the operator's real paired-device list.
      FLEET_DEVICE_TOKENS_FILE: join(dir, 'device-tokens.json'),
      FLEET_OAUTH_CLIENTS_FILE: join(dir, 'oauth-clients.json'),
      // Never shell out to the developer's real tailscale from a test daemon.
      FLEET_TAILSCALE: 'off',
      FLEET_ALERTS: '0',
      FLEET_BACKFILL_MS: '999999999',
      FLEET_FAST_MS: '999999999',
      FLEET_SLOW_MS: '999999999',
      // Never the developer's real ~/ci-artifacts.
      FLEET_CI_ARTIFACTS: join(dir, 'ci-artifacts'),
      ...extraEnv,
    },
    stdio: 'ignore',
  });

  // Wait for the daemon to be ready
  await new Promise((resolve, reject) => {
    const start = Date.now();
    const poll = async () => {
      // A minute, not ten seconds: on a Mac at load 900 no daemon made that. One
      // that is given up is stopped, or it keeps the test process alive for good.
      if (Date.now() - start > 60000) {
        proc.kill();
        return reject(new Error('daemon did not start'));
      }
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/state`);
        if (r.ok) return resolve();
      } catch { /* not ready yet */ }
      setTimeout(poll, 100);
    };
    poll();
  });

  return {
    port,
    token,
    dir,
    kill: () => {
      proc.kill();
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    },
  };
}

// startDaemon returns as soon as the server is listening, which is before the
// first collection tick has finished. Anything asserting on collector freshness
// has to wait for a tick to actually land, or it is reading the empty snapshot
// the daemon starts with.
async function waitForFirstTick(port, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    try {
      const body = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
      if (body.ts > 0) return body;
    } catch { /* not ready yet */ }
    if (Date.now() - start > timeoutMs) throw new Error('no tick completed in time');
    await new Promise((r) => setTimeout(r, 100));
  }
}

let daemon;
test.before(async () => { daemon = await startDaemon(); });
after(() => daemon?.kill());

function url(path) { return `http://127.0.0.1:${daemon.port}${path}`; }

// ---------------------------------------------------------------------------
// Read routes — unauthenticated on loopback
// ---------------------------------------------------------------------------
test('GET /api/state returns 200 without auth', async () => {
  const r = await fetch(url('/api/state'));
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.ok(Array.isArray(body.runners));
});

test('GET /api/glance returns the compact contract without auth', async () => {
  await waitForFirstTick(daemon.port);
  const r = await fetch(url('/api/glance'));
  assert.equal(r.status, 200);
  const g = await r.json();
  assert.equal(g.schema, 1);
  assert.ok(g.verdict?.id, 'carries a verdict');
  assert.ok(Array.isArray(g.runners) && Array.isArray(g.hosts) && Array.isArray(g.queue));
  assert.ok(Array.isArray(g.incidents));
});

test('GET /api/stream?view=glance streams the glance, not the full state', async () => {
  const ctrl = new AbortController();
  const r = await fetch(url('/api/stream?view=glance'), { signal: ctrl.signal });
  assert.equal(r.headers.get('content-type'), 'text/event-stream');
  const reader = r.body.getReader();
  let text = '';
  while (!text.includes('\n\n')) text += new TextDecoder().decode((await reader.read()).value);
  ctrl.abort();
  const first = JSON.parse(text.slice(text.indexOf('data: ') + 6, text.indexOf('\n\n')));
  assert.equal(first.schema, 1);
  assert.equal(first.fleetRunners, undefined, 'no full-state fields');
});

test('GET /api/state carries the verdict once a tick has landed', async () => {
  await waitForFirstTick(daemon.port);
  const body = await (await fetch(url('/api/state'))).json();
  assert.ok(body.verdict?.id);
});

test('GET /api/actions returns 200 without auth', async () => {
  const r = await fetch(url('/api/actions'));
  assert.equal(r.status, 200);
});

describe('/api/v1', () => {
  test('GET /api/v1/status returns the verdict and the version header', async () => {
    await waitForFirstTick(daemon.port);
    const r = await fetch(url('/api/v1/status'));
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('fleet-api-version'), '1');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    const body = await r.json();
    assert.ok(body.verdict?.id);
    assert.equal(typeof body.freshness.stale, 'boolean');
  });

  test('lists are wrapped in items', async () => {
    for (const path of ['/api/v1/runners', '/api/v1/hosts', '/api/v1/queue', '/api/v1/orphans', '/api/v1/actions']) {
      const body = await (await fetch(url(path))).json();
      assert.ok(Array.isArray(body.items), `${path} has items`);
    }
  });

  test('an unknown route is a 404 in the error shape', async () => {
    const r = await fetch(url('/api/v1/nope'));
    assert.equal(r.status, 404);
    assert.equal(r.headers.get('fleet-api-version'), '1');
    const body = await r.json();
    assert.equal(body.error.code, 'not_found');
    assert.match(body.error.hint, /openapi\.json/);
  });

  test('checks for a repository the fleet does not serve are refused before GitHub is asked', async () => {
    const r = await fetch(url('/api/v1/repos/someone/unrelated/checks?pr=1&wait=5'));
    assert.equal(r.status, 404);
    assert.equal((await r.json()).error.code, 'unknown_repo');
  });

  test('a scoped token, end to end: minted by the master token, it previews act actions and is refused the rest', async () => {
    const master = { authorization: `Bearer ${'a'.repeat(64)}`, 'content-type': 'application/json' };
    const minted = await fetch(url('/api/v1/tokens'), {
      method: 'POST', headers: master, body: JSON.stringify({ name: 'routes test agent', scopes: 'read,act' }),
    });
    assert.equal(minted.status, 200);
    const { token, key } = await minted.json();
    const agent = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

    const me = await (await fetch(url('/api/v1/me'), { headers: agent })).json();
    assert.deepEqual([me.caller, me.scopes], ['routes test agent', ['read', 'act']]);

    const preview = await fetch(url('/api/v1/actions/fleet.status'), { method: 'POST', headers: agent, body: '{}' });
    const p = await preview.json();
    assert.equal(p.status, 'confirm_required');
    assert.equal(p.command, './status.sh');
    assert.ok(p.confirm);

    const danger = await fetch(url('/api/v1/actions/fleet.cleanupApply'), { method: 'POST', headers: agent, body: '{}' });
    assert.equal(danger.status, 403);
    assert.equal((await danger.json()).error.code, 'insufficient_scope');

    const wider = await fetch(url('/api/v1/tokens'), {
      method: 'POST', headers: agent, body: JSON.stringify({ name: 'escalate', scopes: 'act:danger' }),
    });
    assert.equal(wider.status, 403);

    const devices = await (await fetch(url('/api/devices'), { headers: master })).json();
    assert.ok(devices.devices.some((d) => d.key === key && d.kind === 'token'));

    // The UI's unscoped write routes do not take it at all.
    const legacy = await fetch(url('/api/action'), {
      method: 'POST', headers: agent, body: JSON.stringify({ action: 'fleet.cleanupApply', args: {} }),
    });
    assert.equal(legacy.status, 403);
    const pairing = await fetch(url('/api/pair/start'), { method: 'POST', headers: agent, body: '{}' });
    assert.equal(pairing.status, 403);
  });

  test('/mcp answers initialize, lists the tools and calls one through the v1 route', async () => {
    await waitForFirstTick(daemon.port);
    const rpc = async (msg, headers = {}) => fetch(url('/mcp'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', ...msg }),
    });
    const init = await (await rpc({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.match(init.result.instructions, /fleet_status/);

    const note = await rpc({ method: 'notifications/initialized' }, { 'mcp-protocol-version': '2025-06-18' });
    assert.equal(note.status, 202);

    const list = await (await rpc({ id: 2, method: 'tools/list' })).json();
    assert.ok(list.result.tools.some((t) => t.name === 'wait_for_checks'));

    const call = await (await rpc({ id: 3, method: 'tools/call', params: { name: 'fleet_status', arguments: {} } })).json();
    assert.equal(call.result.isError, false);
    assert.ok(call.result.structuredContent.verdict.id);

    const act = await (await rpc({ id: 4, method: 'tools/call', params: { name: 'run_action', arguments: { id: 'fleet.status' } } })).json();
    assert.equal(act.result.isError, true);
    assert.equal(act.result.structuredContent.error.code, 'missing_token');

    assert.equal((await fetch(url('/mcp'))).status, 405);
  });

  test('bin/fleet.mjs builds its commands from the daemon and runs one over HTTP', async () => {
    const { execFile } = await import('node:child_process');
    const fleet = (args, env = {}) => new Promise((resolve) => {
      execFile(process.execPath, [join(HERE, '../bin/fleet.mjs'), ...args],
        { env: { ...process.env, FLEET_URL: url(''), FLEET_TOKEN: '', ...env } },
        (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr }));
    });
    const status = await fleet(['status', '--compact']);
    assert.equal(status.code, 0, status.stderr);
    assert.ok(JSON.parse(status.stdout).verdict.id);
    const preview = await fleet(['run', 'fleet.status', '--dry-run'], { FLEET_TOKEN: 'a'.repeat(64) });
    assert.equal(preview.code, 0, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).status, 'preview');
  });

  test('a token that is not ours is refused even on a read', async () => {
    const r = await fetch(url('/api/v1/status'), { headers: { authorization: `Bearer ${'b'.repeat(64)}` } });
    assert.equal(r.status, 403);
    assert.equal((await r.json()).error.code, 'bad_token');
  });

  test('an action without a token is a 401 in the v1 shape', async () => {
    const r = await fetch(url('/api/v1/actions/fleet.status'), { method: 'POST', body: '{}' });
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error.code, 'missing_token');
  });

  test('a wrong method is a 405 with Allow', async () => {
    const r = await fetch(url('/api/v1/status'), { method: 'DELETE' });
    assert.equal(r.status, 405);
    assert.equal(r.headers.get('allow'), 'GET');
  });

  test('GET /api/v1/openapi.json describes every route', async () => {
    const doc = await (await fetch(url('/api/v1/openapi.json'))).json();
    assert.equal(doc.openapi, '3.1.0');
    assert.ok(doc.paths['/api/v1/repos/{owner}/{repo}/diagnosis'].get);
  });
});

test('POST /api/settings applies a valid setting', async () => {
  const r = await fetch(url('/api/settings'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${daemon.token}`,
    },
    body: JSON.stringify({ key: 'groupMin', value: 3 }),
  });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, key: 'groupMin', value: 3 });
});

test('GET /api/analytics includes playwright section', async () => {
  const r = await fetch(url('/api/analytics?days=30'));
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.ok(body.playwright, 'missing playwright key');
  assert.ok(body.playwright.browserInstall);
  assert.equal(typeof body.playwright.browserInstall.count, 'number');
  assert.ok(body.playwright.e2eJobs);
  assert.equal(typeof body.playwright.e2eJobs.count, 'number');
});

test('GET /api/health reports ok while the collector is ticking', async () => {
  const body = await waitForFirstTick(daemon.port);
  assert.equal(body.ok, true);
  assert.equal(body.stale, false);
  assert.equal(typeof body.ageMs, 'number');
  assert.equal(typeof body.collectorStaleMs, 'number');
});

test('GET /metrics exposes queue and collector gauges', async () => {
  const r = await fetch(url('/metrics'));
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') ?? '', /text\/plain/);
  const body = await r.text();
  assert.match(body, /fleet_collector_age_seconds/);
  assert.match(body, /fleet_queue_runs\{cause="/);
  assert.match(body, /fleet_autoscale_deficit/);
});

test('GET /api/job-class answers without auth, unknown for a job never seen', async () => {
  const bad = await fetch(url('/api/job-class?repo=nope&job=x'));
  assert.equal(bad.status, 400);
  const r = await fetch(url('/api/job-class?repo=acme%2Fsite&job=words&short_s=90'));
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.deepEqual([body.class, body.n, body.shortJobS], ['unknown', 0, 90]);
});

test('GET /api/job-priority answers without auth, refuses bad queries and unserved repos', async () => {
  const bad = await fetch(url('/api/job-priority?repo=nope&run=1'));
  assert.equal(bad.status, 400);
  const other = await fetch(url('/api/job-priority?repo=someone%2Felse&run=1'));
  assert.equal(other.status, 404);
});

test('GET /api/load-by-busy returns rows, the window and the core count', async () => {
  const r = await fetch(url('/api/load-by-busy?days=3'));
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.days, 3);
  assert.ok(Array.isArray(body.rows));
  assert.ok(body.cores > 0);
});

test('GET /api/speed returns the plan measures for the window', async () => {
  const r = await fetch(url('/api/speed?days=7'));
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.days, 7);
  assert.deepEqual(body.measures.map((m) => m.id), ['heavySlotHours', 'heavyWaitHours', 'heavyWaitP90Min',
    'scheduledDayJobHours', 'pushDefaultJobHours', 'runnerQueueHours', 'releaseTagRuns']);
});

test('GET /api/queue-history validates run ids and returns bounded rows', async () => {
  const bad = await fetch(url('/api/queue-history?runId=not-a-number'));
  assert.equal(bad.status, 400);

  const good = await fetch(url('/api/queue-history?hours=24'));
  assert.equal(good.status, 200);
  const body = await good.json();
  assert.ok(Array.isArray(body.rows));
  assert.equal(body.hours, 24);
});

// The outage this signal exists for: the fast loop stopped re-arming itself
// while the HTTP server kept serving the frozen snapshot, and `ok` was derived
// from `starting` alone, so it stayed true for 65 minutes. watch/fleet-watch.mjs
// raises collector-not-ok off exactly this field, and reported nothing.
test('GET /api/health reports not-ok once the snapshot goes stale', async () => {
  // Its own daemon: FLEET_FAST_MS is effectively infinite in this harness, so
  // the tick taken at startup is the only one, and a 1ms staleness budget makes
  // it overdue immediately.
  const stalled = await startDaemon({ FLEET_COLLECTOR_STALE_MS: '1' });
  try {
    const body = await waitForFirstTick(stalled.port);
    assert.equal(body.ok, false, 'a frozen collector must not report ok');
    assert.equal(body.stale, true);
    assert.match(body.lastError ?? '', /collector stalled/);
  } finally {
    stalled.kill();
  }
});

test('GET / returns 200 (static index.html)', async () => {
  const r = await fetch(url('/'));
  assert.equal(r.status, 200);
  const text = await r.text();
  assert.match(text, /<html/i);
});

test('GET /artifacts/ serves ~/ci-artifacts read-only, behind the Host check', async () => {
  const run = join(daemon.dir, 'ci-artifacts', 'northwind', '123-1');
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, 'shot.png'), 'png');
  const index = await fetch(url('/artifacts/'));
  assert.equal(index.status, 200);
  assert.match(await index.text(), /href="northwind\/"/);
  const runPage = await (await fetch(url('/artifacts/northwind/123-1/'))).text();
  assert.match(runPage, /<img loading="lazy" src="shot\.png"/);
  const file = await fetch(url('/artifacts/northwind/123-1/shot.png'));
  assert.equal(file.headers.get('content-type'), 'image/png');
  assert.match(file.headers.get('content-security-policy'), /^sandbox/);
  assert.equal((await fetch(url('/artifacts/northwind/123-1/shot.png'), { method: 'DELETE' })).status, 405);
  assert.equal((await fetch(url('/artifacts/%2e%2e/fleet.db'))).status, 404);
  // A rebinding page arrives with its own name in Host.
  const rebound = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: daemon.port, path: '/artifacts/', headers: { host: 'evil.example' } },
      (res) => { res.resume(); resolve(res.statusCode); });
  });
  assert.equal(rebound, 421);
});

test('GET /nonexistent returns 404', async () => {
  const r = await fetch(url('/api/nonexistent-endpoint'));
  assert.equal(r.status, 404);
});

test('responses include security headers', async () => {
  const r = await fetch(url('/api/state'));
  assert.ok(r.headers.get('x-content-type-options'), 'missing x-content-type-options');
  assert.ok(r.headers.get('x-frame-options'), 'missing x-frame-options');
  assert.ok(r.headers.get('referrer-policy'), 'missing referrer-policy');
});

// ---------------------------------------------------------------------------
// Write routes — require bearer token
// ---------------------------------------------------------------------------
test('POST /api/action without auth returns 401', async () => {
  const r = await fetch(url('/api/action'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'health.check' }),
  });
  assert.equal(r.status, 401);
});

test('POST /api/action with wrong token returns 403', async () => {
  const r = await fetch(url('/api/action'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + 'b'.repeat(64),
    },
    body: JSON.stringify({ id: 'health.check' }),
  });
  assert.equal(r.status, 403);
});

test('GET /api/runner/bundle without auth returns 401', async () => {
  const r = await fetch(url('/api/runner/bundle?name=test'));
  assert.equal(r.status, 401);
});

test('GET /api/runner/bundle with wrong token returns 403', async () => {
  const r = await fetch(url('/api/runner/bundle?name=test'), {
    headers: { authorization: 'Bearer ' + 'b'.repeat(64) },
  });
  assert.equal(r.status, 403);
});

test('GET /api/leader reports single-node leadership without PostgreSQL', async () => {
  const r = await fetch(url('/api/leader'));
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.enabled, false);
  assert.equal(body.role, 'leader');
  assert.ok(body.replicaId);
  assert.equal(body.leaderId, body.replicaId);
});

// ---------------------------------------------------------------------------
// Agent routes — require agent token (falls back to control token when no
// separate agent token is configured)
// ---------------------------------------------------------------------------
test('POST /api/host/heartbeat without auth returns 401', async () => {
  const r = await fetch(url('/api/host/heartbeat'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(r.status, 401);
});

test('POST /api/host/heartbeat with valid token returns 200 or 400', async () => {
  // A malformed body returns 400; a valid token with any body returns not-401/403.
  const r = await fetch(url('/api/host/heartbeat'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${daemon.token}`,
    },
    body: JSON.stringify({ name: 'test-host', version: 1, reportedAt: Date.now(), runners: [] }),
  });
  assert.ok(r.status < 404, `expected 200..403, got ${r.status}`);
  assert.notEqual(r.status, 401);
  assert.notEqual(r.status, 403);
});

// ---------------------------------------------------------------------------
// Malformed body handling
// ---------------------------------------------------------------------------
test('POST /api/action with malformed JSON returns 4xx', async () => {
  const r = await fetch(url('/api/action'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${daemon.token}`,
    },
    body: 'not json {{{',
  });
  assert.ok(r.status >= 400 && r.status < 500, `expected 4xx, got ${r.status}`);
});

// ---------------------------------------------------------------------------
// Dismissing — a write, so token-gated like any other. The daemon above runs
// with FLEET_ALERTS=0, so these need one with the engine actually loaded.
// ---------------------------------------------------------------------------
describe('dismiss routes', () => {
  let d;
  const at = (path) => `http://127.0.0.1:${d.port}${path}`;
  const post = (path, body, token = d.token) => fetch(at(path), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });

  before(async () => { d = await startDaemon({ FLEET_ALERTS: '1' }); });
  after(() => d?.kill());

  // The point of the control: from this machine it is one click, not a click
  // plus a shell command plus a paste. A 401 here would be the prompt coming
  // back. 404 is the right refusal — the key names no open alert.
  test('dismissing from the local machine needs no token', async () => {
    const r = await post('/api/alerts/dismiss', { key: 'drift:offline:a' }, null);
    assert.notEqual(r.status, 401);
    assert.notEqual(r.status, 403);
    assert.equal(r.status, 404);
  });

  // Without a token the Origin check is the only thing between this route and a
  // page in another tab, and a `text/plain` form post gets no CORS preflight.
  test('a cross-origin dismiss is refused even from loopback', async () => {
    const r = await fetch(at('/api/alerts/dismiss'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
      body: JSON.stringify({ key: 'drift:offline:a' }),
    });
    assert.equal(r.status, 403);
    assert.match((await r.json()).error, /cross-origin/);
  });

  test('a request without a key is refused', async () => {
    const r = await post('/api/alerts/dismiss', {});
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /key is required/);
  });

  // Dismissing is defined against something currently open, so a key that is not
  // open is a 404 rather than a dismissal nobody can see or undo.
  test('dismissing something that is not open returns 404', async () => {
    assert.equal((await post('/api/alerts/dismiss', { key: 'drift:offline:nobody' })).status, 404);
    assert.equal((await post('/api/alerts/restore', { key: 'drift:offline:nobody' })).status, 404);
  });

  test('GET /api/alerts needs no token and reports the counts', async () => {
    const r = await fetch(at('/api/alerts'));
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(Array.isArray(body.open));
    assert.equal(typeof body.counts.open, 'number');
    assert.equal(typeof body.counts.dismissed, 'number');
  });
});

// ---------------------------------------------------------------------------
// Federation: heartbeat → host registration → /api/hosts response
// ---------------------------------------------------------------------------
describe('federation: heartbeat and host registration', () => {
  let d;
  const at = (path) => `http://127.0.0.1:${d.port}${path}`;

  const beat = (body, token = d.token) => fetch(at('/api/host/heartbeat'), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });

  before(async () => { d = await startDaemon(); });
  after(() => d?.kill());

  test('a valid heartbeat returns 200 and an empty commands list', async () => {
    const r = await beat({
      name: 'mac-studio',
      id: 'test-host-id',
      version: 1,
      reportedAt: Date.now(),
      runners: [],
      repos: [],
      host: { cores: 12, load1: 0.5, memFreePct: 80, diskFreeGb: 200, diskTotalGb: 500, memTotalMb: 32768, memUsedMb: 8192 },
      capacity: { ok: true, reasons: [], busy: 0, ceiling: 3, maxTotalRunners: 8 },
      labels: ['xcode-16', 'macos-15'],
    });
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(Array.isArray(body.commands));
  });

  test("a heartbeat carries the host's Playwright outcomes, acknowledged by count", async () => {
    const rec = (title) => JSON.stringify({
      ts: Date.now(), repo: 'acme/web', run_id: '1', job_id: 'e2e', file: 'a.spec.ts', title, attempts: 1, status: 'passed',
    });
    const base = { name: 'mac-studio', id: 'test-host-id', version: 1, reportedAt: Date.now(), runners: [] };
    const r = await beat({ ...base, testOutcomeLines: [rec('one'), rec('two'), 'half a line'] });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).testOutcomesAccepted, 3);
    const quiet = await (await beat(base)).json();
    assert.equal(quiet.testOutcomesAccepted, undefined, 'no lines, no count');
    const db = new DatabaseSync(join(d.dir, 'fleet.db'), { readOnly: true });
    try {
      const rows = db.prepare("SELECT title FROM test_outcomes WHERE repo = 'acme/web' ORDER BY title").all();
      assert.deepEqual(rows.map((x) => x.title), ['one', 'two']);
    } finally {
      db.close();
    }
  });

  test('a heartbeat from a host with 80 runners is accepted; over 256 is refused', async () => {
    // ultra reported 80 when it became forge's standby (2026-11-24); the old cap was 64.
    const body = (n) => ({
      name: 'big-host', id: 'big-host-id', version: 1, reportedAt: Date.now(),
      runners: Array.from({ length: n }, (_, i) => ({ name: `big-host-r${i}`, repo: 'o/r', status: 'running' })),
      repos: [], host: {}, capacity: { ok: true, reasons: [], busy: 0, ceiling: 3, maxTotalRunners: 300 }, labels: [],
    });
    assert.equal((await beat(body(80))).status, 200);
    const over = await beat(body(257));
    assert.equal(over.status, 400);
    assert.match((await over.json()).error, /at most 256/);
  });

  test('/api/hosts shows the registered agent after a heartbeat', async () => {
    // Send a heartbeat to register the agent
    await beat({
      name: 'visible-host',
      id: 'visible-host-id',
      version: 1,
      reportedAt: Date.now(),
      runners: [],
      repos: [],
      host: {},
      capacity: { ok: true, reasons: [], busy: 0, ceiling: 3, maxTotalRunners: 8 },
      labels: ['xcode-15'],
    });

    const r = await fetch(at('/api/hosts'));
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(body.federated, 'federated should be true after an agent heartbeat');
    // mergeHostSnapshots returns { hosts: [...] } — all hosts including coordinator
    assert.ok(Array.isArray(body.hosts), '/api/hosts should return a hosts array');
    assert.ok(
      body.hosts.some((h) => h.name === 'visible-host' || h.id === 'visible-host-id'),
      'the heartbeating host should appear in /api/hosts'
    );
  });

  test('a host that reports off shows as off, and host.off is queued for its agent', async () => {
    const host = 'off-host';
    await beat({
      name: host,
      id: host,
      version: 1,
      reportedAt: Date.now(),
      runners: [{ name: 'off-host-web', repo: 'o/web', dirName: 'web', drainState: 'draining', drainBy: 'host' }],
      repos: ['o/web'],
      host: {},
      capacity: { ok: true, reasons: [], busy: 0, ceiling: 3, maxTotalRunners: 8 },
      labels: [],
      drained: true,
      off: true,
    });
    const hosts = await (await fetch(at('/api/hosts'))).json();
    const reported = hosts.hosts.find((h) => h.id === host);
    assert.equal(reported.off, true);
    assert.equal(reported.drained, true);
    assert.equal(reported.drainingCount, 1);
    assert.ok('impact' in reported);

    const res = await fetch(at('/api/action'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${d.token}` },
      body: JSON.stringify({ action: 'host.on', args: { hostId: host } }),
    });
    const queued = await res.json();
    assert.equal(res.status, 200);
    assert.equal(queued.queued, true);
    assert.equal(queued.command, 'host.on');
  });

  test('/api/hosts includes recentPlacements and pendingCommands arrays', async () => {
    const r = await fetch(at('/api/hosts'));
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(Array.isArray(body.recentPlacements), 'recentPlacements should be an array');
    assert.ok(Array.isArray(body.pendingCommands), 'pendingCommands should be an array');
  });

  test('/api/runner returns read-only detail for a remote runner', async () => {
    await beat({
      name: 'studio-display-name',
      id: 'studio-stable-id',
      version: 1,
      reportedAt: Date.now(),
      runners: [{
        name: 'studio-example-runner',
        repo: 'testowner/example',
        launchdLabel: 'actions.runner.testowner-example.studio-example-runner',
        launchdState: 'running',
        registered: true,
      }],
      repos: ['testowner/example'],
      host: {},
      capacity: { ok: true, reasons: [], busy: 0, ceiling: 3, maxTotalRunners: 8 },
      labels: [],
    });
    const r = await fetch(at('/api/runner?name=studio-example-runner'));
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.remote, true);
    assert.equal(body.runner.hostId, 'studio-stable-id');
    assert.equal(body.runner.hostName, 'studio-display-name');
    assert.equal(body.diag, null);
  });

  test('heartbeat with wrong token returns 401 or 403', async () => {
    // A short token that does not match returns 401 (no auth) or 403 (wrong auth).
    // The exact code depends on whether the server recognizes it as a token at all.
    const r = await beat({ name: 'x', id: 'x', version: 1, reportedAt: Date.now() }, 'bad-token');
    assert.ok(r.status === 401 || r.status === 403, `expected 401 or 403, got ${r.status}`);
  });

  test('posting results without auth returns 401', async () => {
    const r = await fetch(at('/api/host/results'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ host: 'x', results: [] }),
    });
    assert.equal(r.status, 401);
  });

  test('posting results with a valid token returns 200', async () => {
    const r = await fetch(at('/api/host/results'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${d.token}`,
      },
      body: JSON.stringify({ host: 'x', results: [] }),
    });
    assert.equal(r.status, 200);
  });

  test('pending commands cannot be acknowledged before delivery', async () => {
    const host = 'pending-result-host';
    await beat({
      name: host,
      id: host,
      version: 1,
      reportedAt: Date.now(),
      runners: [],
      repos: [],
      host: {},
      capacity: { ok: true, reasons: [], busy: 0, ceiling: 3, maxTotalRunners: 8 },
      labels: [],
    });

    const queuedResponse = await fetch(at('/api/action'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${d.token}`,
      },
      body: JSON.stringify({ action: 'host.drain', args: { hostId: host } }),
    });
    const queued = await queuedResponse.json();
    assert.equal(queuedResponse.status, 200);
    assert.equal(queued.queued, true);

    const postResult = () => fetch(at('/api/host/results'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${d.token}`,
      },
      body: JSON.stringify({
        host,
        // PostgreSQL BIGSERIAL values arrive through node-postgres as strings.
        results: [{ id: String(queued.commandId), ok: true, output: 'done' }],
      }),
    });
    assert.equal((await (await postResult()).json()).recorded, 0);

    const delivery = await (await beat({
      name: host,
      id: host,
      version: 1,
      reportedAt: Date.now(),
      runners: [],
      repos: [],
      host: {},
      capacity: { ok: true, reasons: [], busy: 0, ceiling: 3, maxTotalRunners: 8 },
      labels: [],
    })).json();
    assert.ok(delivery.commands.some((command) => command.id === queued.commandId));
    assert.equal((await (await postResult()).json()).recorded, 1);
  });
});

describe('federation: staged host-token rollout', () => {
  let d;
  let tokenDir;
  let scopedToken;

  before(async () => {
    tokenDir = mkdtempSync(join(tmpdir(), 'fleet-host-routes-'));
    const tokenFile = join(tokenDir, 'tokens.json');
    scopedToken = createHostToken(tokenFile, 'mac-a');
    d = await startDaemon({ FLEET_AGENT_TOKENS_FILE: tokenFile });
  });
  after(() => {
    d?.kill();
    try { rmSync(tokenDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const beat = (host, token, id = host) => fetch(`http://127.0.0.1:${d.port}/api/host/heartbeat`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      name: host,
      id,
      version: 1,
      reportedAt: Date.now(),
      runners: [],
      repos: [],
      host: {},
      capacity: { ok: true, reasons: [], busy: 0, ceiling: 3, maxTotalRunners: 8 },
      labels: [],
    }),
  });

  test('scoped hosts require their own token while unscoped hosts retain the shared token', async () => {
    assert.equal((await beat('mac-a', scopedToken)).status, 200);
    assert.equal((await beat('renamed-mac-a', scopedToken, 'mac-a')).status, 200);
    assert.equal((await beat('mac-a', d.token)).status, 403);
    assert.equal((await beat('mac-b', d.token)).status, 200);
    assert.equal((await beat('mac-b', scopedToken)).status, 403);
    assert.equal((await beat('mac-a', scopedToken, 'mac-b')).status, 403);
  });
});

// ---------------------------------------------------------------- remote access

// WHATWG fetch() forbids overriding the Host header (it's a forbidden header
// per the spec). Use Node's http.request for these tests so we can send an
// arbitrary Host header the way a real DNS-rebinding attack would.
function rawRequest(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
async function rawGet(port, path, hostHeader) {
  return (await rawRequest(port, path, { headers: { host: hostHeader } })).status;
}

describe('host-header allowlist (DNS-rebinding defence)', () => {
  let d;
  before(async () => { d = await startDaemon({ FLEET_ALLOWED_HOSTS: 'dash.example.internal' }); });
  after(() => d?.kill());

  test('known host (localhost) is accepted', async () => {
    const status = await rawGet(d.port, '/api/state', `localhost:${d.port}`);
    assert.equal(status, 200);
  });

  test('unknown host gets 421', async () => {
    const status = await rawGet(d.port, '/api/state', 'evil.example.com');
    assert.equal(status, 421);
  });

  test('static files are covered too', async () => {
    assert.equal(await rawGet(d.port, '/', 'evil.example.com'), 421);
  });

  test('FLEET_ALLOWED_HOSTS names are accepted', async () => {
    assert.equal(await rawGet(d.port, '/api/state', 'dash.example.internal'), 200);
  });

  test('agent routes are exempt: they are token-authenticated machine calls', async () => {
    // An agent addresses the coordinator by whatever name its fleet.env holds.
    // It must get an auth answer, not a Host refusal.
    const r = await rawRequest(d.port, '/api/host/heartbeat', {
      method: 'POST',
      headers: { host: 'coordinator.somewhere.example', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.notEqual(r.status, 421);
    assert.ok([401, 403].includes(r.status), `expected an auth refusal, got ${r.status}`);
  });
});

describe('proxied (Tailscale Serve) requests', () => {
  let d;
  before(async () => { d = await startDaemon({ FLEET_ALERTS: '1', FLEET_ALLOWED_HOSTS: 'mac.tail1234.ts.net' }); });
  after(() => d?.kill());

  const proxied = (extra = {}) => ({
    host: 'mac.tail1234.ts.net',
    'x-forwarded-for': '100.64.1.2',
    'x-forwarded-proto': 'https',
    'tailscale-user-login': 'me@example.com',
    ...extra,
  });

  test('a proxied viewer is not treated as local: dismiss needs a token', async () => {
    // Serve connects from 127.0.0.1. Treating that as "this machine" would
    // hand every tailnet viewer the local no-token dismiss.
    const r = await rawRequest(d.port, '/api/alerts/dismiss', {
      method: 'POST',
      headers: proxied({ 'content-type': 'application/json' }),
      body: JSON.stringify({ key: 'x' }),
    });
    assert.equal(r.status, 401, r.body);
  });

  test('a paired token over https is not blocked by the Origin check', async () => {
    const r = await rawRequest(d.port, '/api/devices', {
      headers: proxied({ authorization: `Bearer ${d.token}`, origin: 'https://mac.tail1234.ts.net' }),
    });
    assert.equal(r.status, 200, r.body);
  });

  test('/api/access reports the tailnet viewer', async () => {
    const r = await rawRequest(d.port, '/api/access', { headers: proxied() });
    const body = JSON.parse(r.body);
    assert.equal(body.via, 'tailscale');
    assert.equal(body.tailscaleUser, 'me@example.com');
  });
});

describe('static assets', () => {
  let d;
  before(async () => { d = await startDaemon(); });
  after(() => d?.kill());

  test('PNG icons are served as image/png', async () => {
    const r = await fetch(`http://127.0.0.1:${d.port}/assets/icon-192.png`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
  });

  test('the service worker is served with a scope header and no-cache', async () => {
    const r = await fetch(`http://127.0.0.1:${d.port}/sw.js`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('service-worker-allowed'), '/');
    assert.equal(r.headers.get('cache-control'), 'no-cache');
  });

  test('the vendored QR library is served as a module script', async () => {
    const r = await fetch(`http://127.0.0.1:${d.port}/vendor/qrcodegen.js`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /javascript/);
  });
});

// ---------------------------------------------------------------- pairing

describe('pairing routes', () => {
  let d;
  before(async () => { d = await startDaemon(); });
  after(() => d?.kill());

  test('POST /api/pair/start requires auth', async () => {
    const r = await fetch(`http://127.0.0.1:${d.port}/api/pair/start`, { method: 'POST' });
    assert.equal(r.status, 401);
  });

  test('full pairing round-trip: start → pair → use token', async () => {
    // 1. Generate code (master token)
    const startRes = await fetch(`http://127.0.0.1:${d.port}/api/pair/start`, {
      method: 'POST',
      headers: { authorization: `Bearer ${d.token}` },
    });
    assert.equal(startRes.status, 200);
    const { code } = await startRes.json();
    assert.match(code, /^\d{6}$/);

    // 2. Exchange code for device token (no auth needed)
    const pairRes = await fetch(`http://127.0.0.1:${d.port}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name: 'test-phone' }),
    });
    assert.equal(pairRes.status, 200);
    const { token: deviceToken } = await pairRes.json();
    assert.ok(deviceToken?.length >= 32);

    // 3. Device token can call a protected endpoint (settings read → write uses token)
    const devRes = await fetch(`http://127.0.0.1:${d.port}/api/devices`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    assert.equal(devRes.status, 200);
    const { devices } = await devRes.json();
    assert.ok(devices.some((dev) => dev.name === 'test-phone'));
  });

  test('invalid pairing code is rejected', async () => {
    const r = await fetch(`http://127.0.0.1:${d.port}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: '000000', name: 'phone' }),
    });
    assert.equal(r.status, 403);
  });

  test('pairing code is single-use', async () => {
    const startRes = await fetch(`http://127.0.0.1:${d.port}/api/pair/start`, {
      method: 'POST',
      headers: { authorization: `Bearer ${d.token}` },
    });
    const { code } = await startRes.json();

    // First use succeeds
    const first = await fetch(`http://127.0.0.1:${d.port}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name: 'phone' }),
    });
    assert.equal(first.status, 200);

    // Second use rejected
    const second = await fetch(`http://127.0.0.1:${d.port}/api/pair`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name: 'phone' }),
    });
    assert.equal(second.status, 403);
  });

  test('GET /api/devices requires auth', async () => {
    const r = await fetch(`http://127.0.0.1:${d.port}/api/devices`);
    assert.equal(r.status, 401);
  });
});

// ---------------------------------------------------------------- /api/access

describe('/api/access', () => {
  let d;
  before(async () => { d = await startDaemon(); });
  after(() => d?.kill());

  test('returns via=local for loopback request', async () => {
    const r = await fetch(`http://127.0.0.1:${d.port}/api/access`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.via, 'local');
    assert.ok(Array.isArray(body.urls));
  });
});

// ------------------------------------------------------ public MCP listener

describe('public MCP listener', () => {
  let d;
  let pub;
  before(async () => {
    const port = 19878 + Math.floor(Math.random() * 1000);
    pub = `http://localhost:${port}`;
    d = await startDaemon({ FLEET_PUBLIC_PORT: String(port), FLEET_PUBLIC_URL: pub });
    for (let i = 0; i < 50; i++) {
      try { await fetch(`${pub}/.well-known/oauth-authorization-server`); break; } catch { await new Promise((r) => setTimeout(r, 100)); }
    }
  });
  after(() => d?.kill());

  test('serves OAuth and /mcp only, and refuses the master token', async () => {
    const meta = await (await fetch(`${pub}/.well-known/oauth-authorization-server`)).json();
    assert.equal(meta.issuer, pub);
    assert.equal((await fetch(`${pub}/api/state`)).status, 404);
    assert.equal((await fetch(`${pub}/`)).status, 404);
    const master = await fetch(`${pub}/mcp`, {
      method: 'POST', headers: { authorization: `Bearer ${d.token}`, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(master.status, 401);
    assert.match(master.headers.get('www-authenticate'), /resource_metadata=/);
    const access = await (await fetch(`http://127.0.0.1:${d.port}/api/access`)).json();
    assert.equal(access.publicUrl, `${pub}/mcp`);
  });

  test('a pairing code signs a chat tool in; its token works on /mcp and nowhere else', async () => {
    const { createHash, randomBytes } = await import('node:crypto');
    const started = await (await fetch(`http://127.0.0.1:${d.port}/api/pair/start`, {
      method: 'POST',
      headers: { authorization: `Bearer ${d.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ scopes: 'read,act' }),
    })).json();
    const redirect = 'https://chat.example/cb';
    const client = await (await fetch(`${pub}/oauth/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'test', redirect_uris: [redirect] }),
    })).json();
    const verifier = randomBytes(32).toString('base64url');
    const q = new URLSearchParams({
      response_type: 'code', client_id: client.client_id, redirect_uri: redirect,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    });
    const html = await (await fetch(`${pub}/oauth/authorize?${q}`)).text();
    const request = /name="request" value="([^"]+)"/.exec(html)[1];
    const consent = await fetch(`${pub}/oauth/authorize`, {
      method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ request, code: started.code, decision: 'allow' }),
    });
    const code = new URL(consent.headers.get('location')).searchParams.get('code');
    const tok = await (await fetch(`${pub}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: client.client_id, code_verifier: verifier }),
    })).json();
    assert.equal(tok.scope, 'read act');

    const bearer = { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    const call = await (await fetch(`${pub}/mcp`, {
      method: 'POST', headers: bearer,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_action', arguments: { id: 'fleet.status', dryRun: true } } }),
    })).json();
    assert.equal(call.result.isError, false, JSON.stringify(call.result.structuredContent));

    const legacy = await fetch(`http://127.0.0.1:${d.port}/api/action`, {
      method: 'POST', headers: bearer, body: JSON.stringify({ action: 'fleet.status', args: {} }),
    });
    assert.equal(legacy.status, 403);
    const devices = await (await fetch(`http://127.0.0.1:${d.port}/api/devices`, { headers: { authorization: `Bearer ${d.token}` } })).json();
    assert.ok(devices.devices.some((x) => x.kind === 'oauth' && x.name === 'test (OAuth)'));
  });
});

describe('test daemon', () => {
  test('has no GitHub login, so a test run spends nothing of the account\'s allowance', async () => {
    const daemon = await startDaemon();
    try {
      let collector = null;
      for (let i = 0; i < 100 && !collector?.lastFast; i++) {
        ({ collector } = await (await fetch(`http://127.0.0.1:${daemon.port}/api/state`)).json());
        if (!collector?.lastFast) await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(collector?.lastFast, 'the first tick finished');
      assert.equal(collector.tokenSource, null);
      assert.equal(collector.apiUsage.hour, null);
    } finally {
      daemon.kill();
    }
  });
});
