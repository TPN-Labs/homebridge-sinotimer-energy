import assert from 'node:assert/strict';
import { test } from 'node:test';

import { normalizeDevice } from '../src/config.js';

const good = { name: 'Main', id: 'bf0123456789abcdefgh', key: '0123456789abcdef', ip: '192.168.1.50' };

test('fills in the defaults', () => {
  const { device, errors } = normalizeDevice(good, 0);
  assert.deepEqual(errors, []);
  assert.ok(device);
  assert.equal(device.protocolVersion, '3.5');
  assert.equal(device.pollInterval, 10);
  assert.equal(device.powerScale, 'auto');
  assert.equal(device.allowTurnOff, true);
  assert.equal(device.exposeReadings, false);
  assert.deepEqual(device.dps, { energy: 1, phase: 6, fault: 9, leakage: 15, switch: 16, temperature: 47 });
});

test('reports missing id, short key, missing ip and bad version', () => {
  const { device, errors } = normalizeDevice({ key: 'short', protocolVersion: '3.2' }, 2);
  assert.equal(device, null);
  assert.equal(errors.length, 4);
  assert.match(errors[0]!, /devices\[2\]/);
});

test('takes schema strings and datapoint overrides', () => {
  const { device } = normalizeDevice({ ...good, powerScale: '1', pollInterval: '1', allowTurnOff: false, exposeReadings: true, dps: { switch: '1', energy: 17 } }, 0);
  assert.ok(device);
  assert.equal(device.exposeReadings, true);
  assert.equal(device.powerScale, 1);
  assert.equal(device.pollInterval, 2, 'clamped to the minimum');
  assert.equal(device.allowTurnOff, false);
  assert.equal(device.dps.switch, 1);
  assert.equal(device.dps.energy, 17);
});
