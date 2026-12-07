import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decodeFault, decodePhase, PowerScale } from '../src/decode.js';
import { phase } from './helpers.js';

test('decodes the reading captured from a real SVP-688W', () => {
  // CMoAABUAAAA= -> 08 CA | 00 00 15 | 00 00 00 -> 225.0 V, 0.021 A, 0
  assert.deepEqual(decodePhase('CMoAABUAAAA='), { voltage: 225, current: 0.021, powerRaw: 0 });
});

test('decodes base64, hex and Buffer forms alike', () => {
  const b64 = phase(231.4, 5.432, 11870);
  const expected = { voltage: 231.4, current: 5.432, powerRaw: 11870 };
  assert.deepEqual(decodePhase(b64), expected);
  assert.deepEqual(decodePhase(Buffer.from(b64, 'base64').toString('hex')), expected);
  assert.deepEqual(decodePhase(Buffer.from(b64, 'base64')), expected);
});

test('rejects short or empty values', () => {
  assert.equal(decodePhase(''), null);
  assert.equal(decodePhase(undefined), null);
  assert.equal(decodePhase(Buffer.alloc(4).toString('base64')), null);
});

test('power scale defaults to 0.1 W and keeps it for a 0.1 W device', () => {
  const s = new PowerScale('auto');
  // 230 V x 5 A = 1150 VA, 1100 W real -> raw 11000 at 0.1 W/unit
  for (let i = 0; i < 6; i++) {
    const { watts, changed } = s.convert({ voltage: 230, current: 5, powerRaw: 11000 });
    assert.equal(watts, 1100);
    assert.equal(changed, false);
  }
  assert.equal(s.settled, true);
  assert.equal(s.wattsPerUnit, 0.1);
});

test('power scale switches to 1 W after four agreeing readings', () => {
  const s = new PowerScale('auto');
  const reading = { voltage: 230, current: 5, powerRaw: 1100 }; // 1100 W at 1 W/unit
  const changes: boolean[] = [];
  for (let i = 0; i < 4; i++) {
    changes.push(s.convert(reading).changed);
  }
  assert.deepEqual(changes, [false, false, false, true]);
  assert.equal(s.wattsPerUnit, 1);
  assert.equal(s.convert(reading).watts, 1100);
});

test('power scale ignores small loads and never changes a fixed setting', () => {
  const s = new PowerScale('auto');
  for (let i = 0; i < 10; i++) {
    s.convert({ voltage: 230, current: 0.1, powerRaw: 20 }); // 23 VA: too small to judge
  }
  assert.equal(s.settled, false);
  const fixed = new PowerScale('0.1');
  for (let i = 0; i < 10; i++) {
    assert.equal(fixed.convert({ voltage: 230, current: 5, powerRaw: 1100 }).changed, false);
  }
  assert.equal(fixed.wattsPerUnit, 0.1);
  assert.equal(new PowerScale('auto', 1).wattsPerUnit, 1, 'learned value is reused');
});

test('fault arrives as a number or as base64 bytes', () => {
  assert.equal(decodeFault(0), 0);
  assert.equal(decodeFault(4), 4);
  assert.equal(decodeFault(Buffer.from([0, 0, 1, 2]).toString('base64')), 258);
  assert.equal(decodeFault(null), null);
});
