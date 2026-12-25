// scripts/release-check.sh, the check that keeps private names out of this public repo, run for real in a throwaway
// git repo with a stand-in `gh`. It lives here because `npm test` is what CI runs.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const SCRIPT = path.resolve(import.meta.dirname, '../../scripts/release-check.sh');
const WORDS = existsSync('/usr/share/dict/words');

describe('release-check.sh', () => {
  let dir;
  before(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'release-check-'));
    mkdirSync(path.join(dir, 'repo/scripts'), { recursive: true });
    mkdirSync(path.join(dir, 'bin'));
    copyFileSync(SCRIPT, path.join(dir, 'repo/scripts/release-check.sh'));
    // Both shapes of the call: names only, or names with who can see them.
    writeFileSync(path.join(dir, 'bin/gh'), `#!/bin/bash
[ "$1 $2" = "api user" ] && { echo someowner; exit 0; }
case "$*" in
  *visibility*) printf 'PRIVATE someowner/zorblatt\\nPRIVATE someowner/plans\\nPRIVATE someowner/lamp-post-api\\nPUBLIC someowner/openthing\\nPUBLIC someowner/this-repo\\n' ;;
  *) printf 'someowner/zorblatt\\nsomeowner/plans\\nsomeowner/lamp-post-api\\nsomeowner/openthing\\nsomeowner/this-repo\\n' ;;
esac
`);
    chmodSync(path.join(dir, 'bin/gh'), 0o755);
    const git = (...a) => execFileSync('git', ['-C', path.join(dir, 'repo'), ...a]);
    git('init', '-q');
    git('remote', 'add', 'origin', 'https://github.com/someowner/this-repo.git');
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const check = (text) => {
    writeFileSync(path.join(dir, 'repo/notes.md'), `${text}\n`);
    execFileSync('git', ['-C', path.join(dir, 'repo'), 'add', 'notes.md']);
    const r = spawnSync('bash', [path.join(dir, 'repo/scripts/release-check.sh')], { encoding: 'utf8', env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}` } });
    return { ok: r.status === 0, out: r.stdout + r.stderr };
  };

  test('a private repo is found, also inside a runner or a type name', () => {
    for (const text of ['forge-zorblatt-2 was busy', 'ZorblattCompanion', 'someowner/lamp-post-api']) assert.equal(check(text).ok, false, text);
  });
  test('a public repo is not a secret', () => {
    const r = check('see someowner/openthing');
    assert.ok(r.ok, r.out);
  });
  test('a repo named with an everyday word counts only as owner/name', { skip: !WORDS && 'no word list on this machine' }, () => {
    const r = check('it plans without one, and planScaleUp clones');
    assert.ok(r.ok, r.out);
    assert.equal(check('someowner/plans had six runs').ok, false);
  });
  test('a line that says it was looked at passes', () => {
    const r = check("'lamp-post-api' // release-check: ok, the id of a check");
    assert.ok(r.ok, r.out);
  });
});
