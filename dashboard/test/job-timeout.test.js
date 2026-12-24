import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { jobTimeouts, createJobTimeouts, workflowPathOf } from '../lib/job-timeout.js';
import { parseYaml } from '../lib/yaml.js';

const file = (repo, path, content, is_default = 1) => ({ repo, path, ref: 'main', is_default, content });

// agents' ci.yml, cut down: kit-library carries its own timeout, and the
// per-agent jobs come from a reusable workflow whose own job ids (python,
// dashboard) are what GITHUB_JOB says.
const CI = `name: ci
on:
  pull_request:
jobs:
  kit-library:
    runs-on: [self-hosted, macOS, ci]
    timeout-minutes: 30
    steps:
      - run: make test
  agent:
    uses: ./.github/workflows/_agent.yml
    with:
      agent: dusk-agent
      python_timeout: 25
  gate:
    runs-on: [self-hosted, macOS, ci]
    timeout-minutes: 5
    steps:
      - run: true
`;
const AGENT = `name: agent
on:
  workflow_call:
    inputs:
      agent:
        type: string
      python_timeout:
        type: number
        default: 30
      dash_timeout:
        type: number
        default: 45
jobs:
  python:
    runs-on: [self-hosted, macOS, ci]
    timeout-minutes: \${{ inputs.python_timeout }}
    steps:
      - run: pytest
  dashboard:
    runs-on: [self-hosted, macOS, ci]
    timeout-minutes: \${{ inputs.dash_timeout }}
    steps:
      - run: npm test
  lint:
    runs-on: [self-hosted, macOS, ci]
    steps:
      - run: ruff
`;

describe('job timeouts from the workflow cache', () => {
  test('a job\'s own timeout-minutes, in seconds, by its YAML id', () => {
    const m = jobTimeouts([file('addisdev/bots', '.github/workflows/ci.yml', CI)], parseYaml);
    assert.equal(m.get('addisdev/bots').get('kit-library'), 1800);
    assert.equal(m.get('addisdev/bots').get('gate'), 300);
  });

  test('a reusable workflow\'s jobs are filed under the caller, inputs resolved from with: then the default', () => {
    const m = jobTimeouts([
      file('addisdev/bots', '.github/workflows/ci.yml', CI),
      file('addisdev/bots', '.github/workflows/_agent.yml', AGENT),
    ], parseYaml);
    const a = m.get('addisdev/bots');
    assert.equal(a.get('python'), 1500, 'the caller passed 25 (the shorter, beside the file\'s own default 30)');
    assert.equal(a.get('dashboard'), 2700, 'the input default');
    assert.equal(a.has('lint'), false, 'no timeout-minutes: no budget, not GitHub\'s six hours');
  });

  test('a call into another repo\'s workflow reads that repo\'s file', () => {
    const caller = `on: push
jobs:
  ios:
    uses: addisdev/launch-kit/.github/workflows/ios.yml@v3
`;
    const called = `on:
  workflow_call:
jobs:
  build:
    runs-on: [self-hosted, macOS]
    timeout-minutes: 40
    steps:
      - run: xcodebuild
`;
    const m = jobTimeouts([
      file('addisdev/contoso', '.github/workflows/ci.yml', caller),
      file('addisdev/launch-kit', '.github/workflows/ios.yml', called),
    ], parseYaml);
    assert.equal(m.get('addisdev/contoso').get('build'), 2400);
    assert.equal(m.get('addisdev/launch-kit').get('build'), 2400);
  });

  test('one id in two workflows keeps the shorter timeout', () => {
    const a = 'on: push\njobs:\n  test:\n    runs-on: x\n    timeout-minutes: 75\n    steps:\n      - run: a\n';
    const b = 'on: pull_request\njobs:\n  test:\n    runs-on: x\n    timeout-minutes: 20\n    steps:\n      - run: b\n';
    const m = jobTimeouts([file('acme/app', '.github/workflows/a.yml', a), file('acme/app', '.github/workflows/b.yml', b)], parseYaml);
    assert.equal(m.get('acme/app').get('test'), 1200);
  });

  test('another branch\'s copy, a matrix expression and garbage are ignored', () => {
    const odd = 'on: push\njobs:\n  m:\n    runs-on: x\n    timeout-minutes: ${{ matrix.t }}\n    steps:\n      - run: a\n  z:\n    runs-on: x\n    timeout-minutes: 0\n    steps:\n      - run: a\n';
    const m = jobTimeouts([
      file('acme/app', '.github/workflows/odd.yml', odd),
      file('acme/app', '.github/workflows/ci.yml', CI, 0),
      { repo: 'acme/app', path: 'x.yml', content: null },
    ], parseYaml);
    assert.equal(m.get('acme/app'), undefined);
  });

  test('the cached index is rebuilt after its ttl and matches repos without case', () => {
    let rows = [file('addisdev/bots', '.github/workflows/ci.yml', CI)];
    let t = 0;
    let reads = 0;
    const idx = createJobTimeouts({ files: () => { reads++; return rows; }, parseYaml, now: () => t, ttlMs: 1000 });
    assert.equal(idx.lookup('AddisDev/Bots', 'kit-library'), 1800);
    rows = [];
    t = 500;
    assert.equal(idx.lookup('addisdev/bots', 'kit-library'), 1800);
    assert.equal(reads, 1);
    t = 1500;
    assert.equal(idx.lookup('addisdev/bots', 'kit-library'), null);
    assert.equal(idx.lookup('addisdev/bots', 'nope'), null);
  });
});

describe('the workflow a job ran under', () => {
  // northwind, 2026-12-07: ios-ci.yml and android-ci.yml both have an
  // `agent-shots` job, 60 and 30 minutes.
  const ios = 'on: push\njobs:\n  agent-shots:\n    runs-on: x\n    timeout-minutes: 60\n    steps:\n      - run: a\n';
  const android = 'on: push\njobs:\n  agent-shots:\n    runs-on: x\n    timeout-minutes: 30\n    steps:\n      - run: a\n';
  const rows = [
    file('addisdev/northwind', '.github/workflows/ios-ci.yml', ios),
    file('addisdev/northwind', '.github/workflows/android-ci.yml', android),
    file('addisdev/bots', '.github/workflows/ci.yml', CI),
    file('addisdev/bots', '.github/workflows/_agent.yml', AGENT),
  ];
  const idx = createJobTimeouts({ files: () => rows, parseYaml });

  test('GITHUB_WORKFLOW_REF picks that file\'s job', () => {
    assert.equal(idx.lookup('addisdev/northwind', 'agent-shots', 'addisdev/northwind/.github/workflows/ios-ci.yml@refs/pull/9/merge'), 3600);
    assert.equal(idx.lookup('addisdev/northwind', 'agent-shots', 'addisdev/northwind/.github/workflows/android-ci.yml@refs/heads/main'), 1800);
  });

  test('a reusable workflow\'s job is found under the caller\'s top-level file', () => {
    assert.equal(idx.lookup('addisdev/bots', 'python', 'addisdev/bots/.github/workflows/ci.yml@refs/heads/x'), 1500);
  });

  test('without it, or with a file that has no such job, the shortest of the repo\'s', () => {
    assert.equal(idx.lookup('addisdev/northwind', 'agent-shots'), 1800);
    assert.equal(idx.lookup('addisdev/northwind', 'agent-shots', 'addisdev/northwind/.github/workflows/docs.yml@x'), 1800);
    assert.equal(idx.lookup('addisdev/northwind', 'agent-shots', 'garbage'), 1800);
  });

  test('workflowPathOf reads the path out of the ref', () => {
    assert.equal(workflowPathOf('a/b/.github/workflows/c.yml@refs/heads/main'), '.github/workflows/c.yml');
    assert.equal(workflowPathOf('a/b/.github/workflows/c.yml'), '.github/workflows/c.yml');
    assert.equal(workflowPathOf(''), null);
    assert.equal(workflowPathOf(null), null);
  });
});
