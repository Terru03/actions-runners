// parseYaml keeps what it parsed, keyed by the text: fleetd lints every
// workflow file it holds on every fast tick, and the files rarely change.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseYaml } from '../lib/yaml.js';

const WF = `name: CI
on: [push]
jobs:
  build:
    runs-on: [self-hosted, macos]
    steps:
      - run: make test
`;

describe('parseYaml workflow syntax', () => {
  it('keeps YAML in a shell heredoc inside the run step', () => {
    const { doc, partial, warnings } = parseYaml(`jobs:
  build:
    runs-on: [self-hosted, macos]
    steps:
      - name: Print a workflow
        run: |
          cat <<'EOF'
          jobs:
            fake:
              runs-on: ubuntu-latest
          EOF
      - run: make test
`);
    assert.equal(partial, false);
    assert.deepEqual(warnings, []);
    assert.deepEqual(Object.keys(doc.jobs), ['build']);
    const build = doc.jobs.build;
    assert.deepEqual(build['runs-on'], ['self-hosted', 'macos']);
    assert.equal(build.steps.length, 2);
    assert.equal(typeof build.steps[0].run, 'string');
    assert.deepEqual(build.steps[0].run.split('\n').map(line => line.trim()), [
      "cat <<'EOF'", 'jobs:', 'fake:', 'runs-on: ubuntu-latest', 'EOF',
    ]);
    assert.equal(build.steps[1].run, 'make test');
  });

  it('distinguishes plain scalars from quoted strings in nested maps and lists', () => {
    const { doc, partial } = parseYaml(`on:
  - push
  - pull_request
env:
  enabled: true
  disabled: false
  retries: 3
  scale: -1.5
  unset: null
  empty: ~
  label: "true"
  code: '003'
`);
    assert.equal(partial, false);
    assert.deepEqual(doc, {
      on: ['push', 'pull_request'],
      env: {
        enabled: true, disabled: false, retries: 3, scale: -1.5,
        unset: null, empty: null, label: 'true', code: '003',
      },
    });
  });

  it('strips comments but keeps hashes in quotes and within plain values', () => {
    const { doc } = parseYaml(`# jobs: ignored
name: "Build #42" # trailing comment
run-name: 'Test #2'
ref: branch#1 # another comment
`);
    assert.deepEqual(doc, { name: 'Build #42', 'run-name': 'Test #2', ref: 'branch#1' });
  });
});

describe('parseYaml marks unsupported workflows partial', () => {
  for (const [name, text, reason] of [
    ['anchor', 'defaults: &base value', /anchor/],
    ['alias', 'env: *base', /alias/],
    ['merge key', 'env:\n  <<: *base', /merge/],
    ['tab indentation', 'jobs:\n\tbuild: value', /tab/],
    ['second document', '---\nname: one\n---\nname: two', /document/],
  ]) {
    it(name, () => {
      const { warnings, partial } = parseYaml(text);
      assert.equal(partial, true);
      assert.ok(warnings.some(warning => reason.test(warning)));
    });
  }
});

describe('parseYaml keeps what it parsed', () => {
  it('returns the same frozen document for the same text', () => {
    const a = parseYaml(WF);
    const b = parseYaml(String(WF));
    assert.equal(a, b);
    assert.deepEqual(a.doc.jobs.build['runs-on'], ['self-hosted', 'macos']);
    assert.ok(Object.isFrozen(a));
    assert.ok(Object.isFrozen(a.doc.jobs.build.steps[0]));
  });

  it('parses changed text afresh', () => {
    const a = parseYaml(WF);
    const b = parseYaml(WF.replace('make test', 'make lint'));
    assert.notEqual(a, b);
    assert.equal(b.doc.jobs.build.steps[0].run, 'make lint');
  });

  it('a caller cannot change the shared copy', () => {
    const a = parseYaml(WF);
    assert.throws(() => { 'use strict'; a.doc.jobs.build['runs-on'].push('x'); }, TypeError);
    assert.deepEqual(parseYaml(WF).doc.jobs.build['runs-on'], ['self-hosted', 'macos']);
  });

  it('reads null and empty text as before', () => {
    assert.equal(parseYaml('').doc, parseYaml(null).doc);
  });
});
