import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { roleLabel, deriveDrift, extraLabels, shapeRun } from '../lib/state.js';
import { makeRunner, makeRunner2 } from './fixtures/index.js';

// ---- roleLabel ---------------------------------------------------------------

describe('roleLabel', () => {
  test('returns "ci" for a runner carrying ci', () => {
    assert.equal(roleLabel(['ci', 'playwright']), 'ci');
  });

  test('returns "ui-web" for a runner carrying ui-web', () => {
    assert.equal(roleLabel(['ui-web']), 'ui-web');
  });

  test('the signing labels are roles: apple-release on the hosts, release from the Launch Kit', () => {
    assert.equal(roleLabel(['apple-release', 'xcode-27']), 'apple-release');
    assert.equal(roleLabel(['release']), 'release');
    assert.equal(roleLabel(['xcode-27']), null);
  });

  test('returns null for a runner with no role label', () => {
    assert.equal(roleLabel([]), null);
    assert.equal(roleLabel(['playwright']), null);
  });

  test('returns the first role label when multiple are present (unusual)', () => {
    const r = roleLabel(['ci', 'ui-web']);
    assert.ok(r === 'ci' || r === 'ui-web');
  });
});

// ---- deriveDrift: label-mismatch (role-aware) --------------------------------

function runner(overrides = {}) {
  return makeRunner({ repo: 'owner/web', registered: true, ghUnknown: false, ghStatus: 'online', ...overrides });
}

function runner2(overrides = {}) {
  return makeRunner2({ repo: 'owner/web', registered: true, ghUnknown: false, ghStatus: 'online', ...overrides });
}

describe('deriveDrift — role-aware label-mismatch', () => {
  test('no alert when ci and ui-web runners are intentional siblings', () => {
    const runners = [
      runner({ extraLabels: ['ci'] }),
      runner2({ extraLabels: ['ui-web'] }),
    ];
    const drift = deriveDrift({ runners, elsewhere: [], active: [], repos: [] });
    const mismatch = drift.filter((d) => d.kind === 'label-mismatch');
    assert.equal(mismatch.length, 0, 'ci + ui-web should not trigger label-mismatch');
  });

  test('no alert for three runners: one ci, two ui-web (all same role within group)', () => {
    const runner3 = makeRunner({
      name: 'host-web-3', dirName: 'web-3', instance: 3,
      repo: 'owner/web', registered: true, ghUnknown: false, ghStatus: 'online',
      extraLabels: ['ui-web'],
    });
    const runners = [
      runner({ extraLabels: ['ci'] }),
      runner2({ extraLabels: ['ui-web'] }),
      runner3,
    ];
    const drift = deriveDrift({ runners, elsewhere: [], active: [], repos: [] });
    const mismatch = drift.filter((d) => d.kind === 'label-mismatch');
    assert.equal(mismatch.length, 0, 'one ci + two ui-web should not trigger label-mismatch');
  });

  test('alerts when two runners of the SAME role carry different labels', () => {
    const runners = [
      runner({ extraLabels: ['ci'] }),
      runner2({ extraLabels: ['ci', 'extra-tool'] }),
    ];
    const drift = deriveDrift({ runners, elsewhere: [], active: [], repos: [] });
    const mismatch = drift.filter((d) => d.kind === 'label-mismatch');
    assert.equal(mismatch.length, 1, 'same-role runners with different labels should still alert');
  });

  test('alerts when two unroled runners carry different labels', () => {
    const runners = [
      runner({ extraLabels: [] }),
      runner2({ extraLabels: ['xcode-16'] }),
    ];
    const drift = deriveDrift({ runners, elsewhere: [], active: [], repos: [] });
    const mismatch = drift.filter((d) => d.kind === 'label-mismatch');
    assert.equal(mismatch.length, 1, 'different unroled labels should still alert');
  });

  test('a signing runner beside the CI runner is a sibling, not drift (forge-northwind, 12-01)', () => {
    const runners = [
      runner({ name: 'forge-northwind', extraLabels: ['handoff', 'northwind'] }),
      runner2({ name: 'forge-northwind-release', extraLabels: ['apple-release', 'xcode-27'] }),
    ];
    const drift = deriveDrift({ runners, elsewhere: [], active: [], repos: [] });
    assert.equal(drift.filter((d) => d.kind === 'label-mismatch').length, 0);
  });

  test('two signing runners with different labels are still drift', () => {
    const runners = [
      runner({ extraLabels: ['apple-release', 'xcode-27'] }),
      runner2({ extraLabels: ['apple-release', 'xcode-26'] }),
    ];
    const drift = deriveDrift({ runners, elsewhere: [], active: [], repos: [] });
    assert.equal(drift.filter((d) => d.kind === 'label-mismatch').length, 1);
  });

  test('does not alert for a repo with only one runner of any role', () => {
    const runners = [runner({ extraLabels: ['ci'] })];
    const drift = deriveDrift({ runners, elsewhere: [], active: [], repos: [] });
    const mismatch = drift.filter((d) => d.kind === 'label-mismatch');
    assert.equal(mismatch.length, 0);
  });
});

// ---- extraLabels -------------------------------------------------------------

describe('extraLabels', () => {
  test('filters out implicit labels', () => {
    assert.deepEqual(extraLabels(['self-hosted', 'macos', 'arm64', 'ci']), ['ci']);
  });

  test('handles string labels', () => {
    assert.deepEqual(extraLabels(['self-hosted', 'macOS', 'ARM64', 'ui-web']), ['ui-web']);
  });

  test('handles object labels (GitHub API shape)', () => {
    assert.deepEqual(
      extraLabels([{ name: 'self-hosted' }, { name: 'macOS' }, { name: 'ui-web' }]),
      ['ui-web']
    );
  });
});

// ---- shapeRun ----------------------------------------------------------------

describe('shapeRun — the PR head', () => {
  // site-web PR #79, 2026-10-03: a wait on the PR read "red" from a
  // commit the branch had been force-pushed off. The head is what tells them apart.
  test('keeps the head commit of the PR the run belongs to', () => {
    const r = shapeRun('acme/web', {
      id: 3, name: 'ci', head_sha: 'caf600e1234567', status: 'completed', conclusion: 'failure',
      pull_requests: [{ number: 79, head: { ref: 'fix', sha: '16c0536773bcd1c6' } }],
    });
    assert.equal(r.prNumber, 79);
    assert.equal(r.prHeadSha, '16c0536773bcd1c6');
  });

  test('a push run has no PR head', () => {
    const r = shapeRun('acme/web', { id: 4, name: 'ci', head_sha: 'abc', status: 'queued', pull_requests: [] });
    assert.equal(r.prHeadSha, null);
  });
});
