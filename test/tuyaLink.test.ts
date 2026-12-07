import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';

import type { Logging } from 'homebridge';

import { type Dps, TuyaLink } from '../src/tuyaLink.js';
import { startFakeBreaker } from './e2e/fakeBreaker.js';

const KEY = '0123456789abcdef';
const log = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logging;

test('talks Tuya 3.5 to the fake breaker: status read and switch command', { timeout: 15_000 }, async () => {
  const fake = await startFakeBreaker({ localKey: KEY });
  const link = new TuyaLink({ id: 'bf0123456789abcdefgh', key: KEY, ip: '127.0.0.1', port: fake.port, version: '3.5', pollInterval: 2, log, name: 'e2e' });
  try {
    const first = once(link, 'dps') as Promise<[Dps]>;
    link.start();
    const [dps] = await first;
    assert.equal(link.connected, true);
    assert.equal(dps['16'], true);
    assert.equal(dps['1'], fake.state[1]);

    const pushed = new Promise<Dps>((resolve) => link.on('dps', (d) => d['16'] === false && resolve(d)));
    await link.set(16, false);
    await pushed;
    assert.equal(fake.state[16], false);
  } finally {
    link.stop();
    fake.close();
  }
  assert.equal(link.connected, false);
});

test('each status read reaches the plugin once with real tuyapi', { timeout: 15_000 }, async () => {
  const fake = await startFakeBreaker({ localKey: KEY });
  const link = new TuyaLink({ id: 'bf0123456789abcdefgh', key: KEY, ip: '127.0.0.1', port: fake.port, version: '3.5', pollInterval: 300, log, name: 'e2e' });
  try {
    const first = once(link, 'dps');
    link.start();
    await first; // the status read tuyapi does on connect
    // Only a full status read carries DP 47; the fake's pushes carry DPs 1 and 6.
    let fullReads = 0;
    link.on('dps', (d) => {
      if ('47' in d) fullReads += 1;
    });
    await link.poll();
    await link.poll();
    assert.equal(fullReads, 2, 'two polls, two readings');
  } finally {
    link.stop();
    fake.close();
  }
});
