import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import type { Logging } from 'homebridge';

import { type Dps, type TuyaDevice, TuyaLink } from '../src/tuyaLink.js';

const log = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logging;
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Behaves like tuyapi where it matters: emits 'data' before get() resolves, and disconnect() does nothing before the handshake. */
class FakeTuya extends EventEmitter implements TuyaDevice {
  handshake = true;
  socketDestroyed = false;
  readonly client = { destroy: () => { this.socketDestroyed = true; } };
  private connected = false;
  connect(): Promise<unknown> {
    if (!this.handshake) {
      return new Promise(() => {}); // TCP up, handshake never finishes
    }
    this.connected = true;
    queueMicrotask(() => this.emit('connected'));
    return Promise.resolve(true);
  }
  disconnect(): void {
    if (!this.connected) {
      return; // as tuyapi: nothing to do before the handshake
    }
    this.connected = false;
    this.client.destroy();
  }
  async get(): Promise<unknown> {
    const payload = { dps: { 1: 5, 16: true } };
    this.emit('data', payload, 16, 1);
    return payload;
  }
  async set(): Promise<unknown> {
    return true;
  }
}

function makeLink(devices: FakeTuya[], handshake = true, handshakeTimeoutMs?: number): TuyaLink {
  return new TuyaLink({
    id: 'bf', key: '0123456789abcdef', ip: '127.0.0.1', port: 6668, version: '3.5', pollInterval: 300, log, name: 't',
    ...(handshakeTimeoutMs ? { handshakeTimeoutMs } : {}),
    factory: () => {
      const d = new FakeTuya();
      d.handshake = handshake;
      devices.push(d);
      return d;
    },
  });
}

test('each status read is forwarded once', async () => {
  const devices: FakeTuya[] = [];
  const link = makeLink(devices);
  const seen: Dps[] = [];
  link.on('dps', (d) => seen.push(d));
  link.start();
  await wait(5);
  assert.equal(link.connected, true);
  seen.length = 0;
  await link.poll();
  await link.poll();
  assert.equal(seen.length, 2, 'two polls, two readings');
  link.stop();
});

test('a handshake that times out closes its socket before the next try', async () => {
  const devices: FakeTuya[] = [];
  const link = makeLink(devices, false, 30);
  link.start();
  await wait(60);
  assert.equal(link.connected, false);
  assert.equal(devices.length, 1);
  assert.equal(devices[0]?.socketDestroyed, true, 'the half-open connection does not keep a slot on the breaker');
  link.stop();
});
