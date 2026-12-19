import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { busyCount, CAPACITY_DEFAULTS, headroom } from '../lib/capacity.js';

test('busyCount counts each working runner once, even when both sources agree', () => {
  assert.equal(busyCount([
    { workingLocally: true },
    { ghBusy: true },
    { workingLocally: true, ghBusy: true },
    { workingLocally: false, ghBusy: false },
  ]), 3);
});

describe('headroom', () => {
  const healthy = { cores: 4, load1: 1, diskFreeGb: 120, memPressure: 'normal', swapinsPerSec: 0 };

  test('an idle host has room and reports both limits', () => {
    assert.deepEqual(headroom({ host: healthy }), {
      ok: true, busy: 0, reasons: [],
      ceiling: CAPACITY_DEFAULTS.ceiling,
      maxTotalRunners: CAPACITY_DEFAULTS.maxTotalRunners,
    });
  });

  test('missing load, disk and swap measurements do not block growth', () => {
    const result = headroom({ host: { cores: 4 } });
    assert.equal(result.ok, true);
    assert.deepEqual(result.reasons, []);
  });

  test('load, disk and swap at their limits still pass', () => {
    const result = headroom({
      host: { ...healthy, load1: 8, diskFreeGb: 50, swapinsPerSec: 10 },
      limits: { loadPerCore: 2, minFreeDiskGb: 50, maxSwapinsPerSec: 10 },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.reasons, []);
  });

  test('blockOnPressure can disable the memory pressure gate', () => {
    const result = headroom({ host: { ...healthy, memPressure: 'warning' }, limits: { blockOnPressure: false } });
    assert.equal(result.ok, true);
    assert.deepEqual(result.reasons, []);
  });

  for (const [gate, options, reason] of [
    [
      'maxTotalRunners even when idle',
      { runners: [{}, {}], limits: { maxTotalRunners: 2 } },
      /2 runners already exist.*limit of 2/,
    ],
    [
      'ceiling below the fleet limit',
      { runners: [{ workingLocally: true }, { ghBusy: true }], limits: { ceiling: 2 } },
      /2 job\(s\) already running.*limit of 2/,
    ],
    [
      'load per core',
      { host: { ...healthy, load1: 10 }, limits: { loadPerCore: 2 } },
      /10 on 4 cores is 2\.5x per core.*limit 2x/,
    ],
    [
      'low disk',
      { host: { ...healthy, diskFreeGb: 49 }, limits: { minFreeDiskGb: 50 } },
      /49 GB disk free.*50 GB floor/,
    ],
    ['memory pressure', { host: { ...healthy, memPressure: 'warning' } }, /memory pressure is "warning"/],
    [
      'swap-in rate',
      { host: { ...healthy, swapinsPerSec: 11 }, limits: { maxSwapinsPerSec: 10 } },
      /11 swap-ins\/sec/,
    ],
  ]) {
    test('refuses for ' + gate, () => {
      const result = headroom({ host: healthy, ...options });
      assert.equal(result.ok, false);
      assert.equal(result.reasons.length, 1);
      assert.match(result.reasons[0], reason);
    });
  }
});
