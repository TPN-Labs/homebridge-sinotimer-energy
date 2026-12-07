import assert from 'node:assert/strict';
import { test } from 'node:test';

import { EnergyMeter } from '../src/energyMeter.js';

const T0 = Date.UTC(2026, 11, 7, 12, 0, 0);
const s = (sec: number): number => T0 + sec * 1000;

test('integrates power into the period (1 kW for one minute = 16.667 Wh)', () => {
  const m = new EnergyMeter();
  for (let t = 0; t <= 60; t += 10) {
    m.observePower(1000, s(t));
  }
  const p = m.takePeriod(s(60));
  assert.ok(p);
  assert.equal(p.energy, 16667);
  assert.equal(p.startTimestamp, T0 / 1000);
  assert.equal(p.endTimestamp, T0 / 1000 + 60);
  // The next period starts where this one ended.
  m.observePower(1000, s(90));
  const p2 = m.takePeriod(s(120));
  assert.ok(p2);
  assert.equal(p2.startTimestamp, T0 / 1000 + 60);
  assert.equal(p2.energy, 16667 - 1, 'rounding remainder carried over');
});

test('holds the last reading up to the end of the period', () => {
  const m = new EnergyMeter();
  m.observePower(600, s(0));
  assert.equal(m.takePeriod(s(60))?.energy, 10000); // 600 W x 60 s = 10 Wh
});

test('does not integrate across a gap', () => {
  const m = new EnergyMeter({}, { maxGapMs: 30_000 });
  m.observePower(1000, s(0));
  m.observePower(1000, s(10));
  m.markGap();
  m.observePower(1000, s(300));
  const p = m.takePeriod(s(300));
  assert.equal(p?.energy, 2778); // only the first 10 s
});

test('cumulative follows the device counter and survives a reset', () => {
  const m = new EnergyMeter();
  assert.equal(m.cumulative(), null, 'nothing known yet');
  m.observeDeviceTotal(1_230_000_000); // 1230 kWh
  assert.equal(m.cumulative(), 1_230_000_000);
  m.observeDeviceTotal(1_230_010_000, s(0));
  m.observeDeviceTotal(0, s(10)); // cleared in the Tuya app...
  m.observeDeviceTotal(0, s(10));
  m.observeDeviceTotal(0, s(11));
  assert.equal(m.resets, 0, 'three readings in a second: could be one glitch');
  assert.equal(m.cumulative(), 1_230_010_000);
  m.observeDeviceTotal(10_000, s(140)); // ...and it stays low for two minutes
  assert.equal(m.resets, 1);
  assert.equal(m.cumulative(), 1_230_020_000);
  m.observeDeviceTotal(50_000);
  assert.equal(m.cumulative(), 1_230_060_000);
});

test('a moment of zero after a power cut is not a reset', () => {
  const m = new EnergyMeter();
  m.observeDeviceTotal(9_000_000);
  m.observeDeviceTotal(0);
  m.observeDeviceTotal(9_010_000);
  assert.equal(m.resets, 0);
  assert.equal(m.cumulative(), 9_010_000);
});

test('state carries over a restart', () => {
  const m = new EnergyMeter();
  m.observeDeviceTotal(10_000_000, s(0));
  [0, 0, 2_000_000].forEach((v, i) => m.observeDeviceTotal(v, s(100 * i)));
  assert.equal(m.cumulative(), 12_000_000);
  const again = new EnergyMeter(JSON.parse(JSON.stringify(m.snapshot())));
  [1_000_000, 1_000_000, 1_000_000].forEach((v, i) => again.observeDeviceTotal(v, s(100 * i))); // cleared while Homebridge was down
  assert.equal(again.cumulative(), 13_000_000);
});

test('never reports a lower total', () => {
  const m = new EnergyMeter({ reported: 5_000_000 });
  m.observeDeviceTotal(1_000);
  assert.equal(m.cumulative(), 5_000_000);
});

test('falls back to its own integration when there is no counter', () => {
  const m = new EnergyMeter();
  m.observePower(3600, s(0));
  m.observePower(3600, s(10)); // 3600 W for 10 s = 10 Wh
  assert.equal(m.cumulative(), 10_000);
});

test('a stale reading is held for at most maxGapMs, however many periods pass', () => {
  const m = new EnergyMeter(); // maxGapMs 120 s
  m.observePower(1000, s(0)); // one 1 kW reading, then silence
  let total = 0;
  for (let t = 60; t <= 600; t += 60) {
    total += m.takePeriod(s(t))?.energy ?? 0;
  }
  assert.equal(total, 33333, '1 kW held for 120 s = 33.333 Wh, not 10 minutes');
  m.observePower(1000, s(660)); // the next real reading must not bridge the silence either
  assert.equal(m.takePeriod(s(660))?.energy, 0);
});
