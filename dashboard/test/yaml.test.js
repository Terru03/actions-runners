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
