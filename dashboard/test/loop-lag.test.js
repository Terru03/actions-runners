import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createLoopLagWatch } from '../lib/loop-lag.js';

// fleetd stopped answering for 20-40 s at a time on forge and nothing in its log
// said so (lib/loop-lag.js). The watch's job is to make the next one loud and
// to name what was running.
describe('createLoopLagWatch', () => {
  function watch(context = () => null) {
    let t = 0;
    const warns = [];
    const w = createLoopLagWatch({
      warn: (m) => warns.push(m), context, intervalMs: 500, thresholdMs: 1000,
      now: () => t, wallNow: () => 1_700_000_000_000 + t, start: false,
    });
    return { w, warns, advance: (ms) => { t += ms; } };
  }

  test('a timer on time is quiet', () => {
    const { w, warns, advance } = watch();
    for (let i = 0; i < 10; i++) { advance(520); assert.equal(w.check(), 0); }
    assert.deepEqual(warns, []);
    assert.equal(w.state().stalls, 0);
  });

  test('a late timer is a warning naming what ran, and is counted', () => {
    const { w, warns, advance } = watch(() => 'fast tick in "standby tiers"');
    advance(500);
    w.check();
    advance(500 + 21_600);
    assert.equal(w.check(), 21_600);
    assert.equal(warns.length, 1);
    assert.match(warns[0], /event loop blocked 21\.6s \(fast tick in "standby tiers"\)/);
    advance(500 + 1_200);
    w.check();
    const s = w.state();
    assert.equal(s.stalls, 2);
    assert.equal(s.worstMs, 21_600);
    assert.equal(s.lastMs, 1_200);
    assert.equal(s.lastContext, 'fast tick in "standby tiers"');
  });

  test('just under the threshold is not a stall', () => {
    const { w, warns, advance } = watch();
    advance(500 + 999);
    w.check();
    assert.deepEqual(warns, []);
  });
});
