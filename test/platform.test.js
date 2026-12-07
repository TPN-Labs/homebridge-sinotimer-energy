import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import { SinotimerEnergyPlatform } from '../src/platform.js';
import { phase } from './helpers.js';

class StatusError extends Error {}
const status = { InvalidAction: class extends StatusError {}, Failure: class extends StatusError {} };

function fakeApi() {
  const api = new EventEmitter();
  api.serverVersion = '2.5.1';
  api.versionGreaterOrEqual = () => true;
  api.isMatterEnabled = () => true;
  api.updates = [];
  api.registered = [];
  api.unregistered = [];
  api.saved = [];
  api.matter = {
    uuid: { generate: (s) => `uuid:${s}` },
    deviceTypes: { OnOffOutlet: 'OnOffOutlet', TemperatureSensor: 'TemperatureSensor' },
    status,
    registerPlatformAccessories: async (plugin, platform, accessories) => api.registered.push(...accessories),
    unregisterPlatformAccessories: async (plugin, platform, accessories) => api.unregistered.push(...accessories),
    updatePlatformAccessories: async (accessories) => api.saved.push(...accessories),
    updateAccessoryState: async (uuid, cluster, attributes, part) => api.updates.push({ uuid, cluster, attributes, part }),
  };
  return api;
}

class FakeLink extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = opts;
    this.connected = false;
    this.sets = [];
  }
  start() {
    this.connected = true;
    this.emit('connected');
  }
  stop() {}
  poll() {}
  async set(dp, value) {
    this.sets.push([dp, value]);
  }
}

const log = { info() {}, warn() {}, error() {}, debug() {} };
const flush = () => new Promise((r) => setTimeout(r, 5));

async function launch(config, cachedAccessories = []) {
  const api = fakeApi();
  const links = [];
  let clock = Date.UTC(2026, 11, 7, 12, 0, 0);
  const platform = new SinotimerEnergyPlatform(log, config, api, {
    linkFactory: (opts) => {
      const link = new FakeLink(opts);
      links.push(link);
      return link;
    },
    now: () => clock,
  });
  for (const a of cachedAccessories) {
    platform.configureMatterAccessory(a);
  }
  await platform.launch();
  return { api, platform, links, tick: (ms) => { clock += ms; } };
}

const device = { name: 'Main', id: 'bf0123456789abcdefgh', key: '0123456789abcdef', ip: '192.168.1.50' };

test('registers a metered Matter outlet', async () => {
  const { api, platform, links } = await launch({ devices: [device] });
  assert.equal(api.registered.length, 1);
  const acc = api.registered[0];
  assert.equal(acc.deviceType, 'OnOffOutlet');
  assert.equal(acc.manufacturer, 'SINOTIMER');
  assert.equal(acc.model, 'SVP-688W');
  assert.ok('electricalPowerMeasurement' in acc.clusters);
  assert.ok('cumulativeEnergyImported' in acc.clusters.electricalEnergyMeasurement);
  assert.ok('periodicEnergyImported' in acc.clusters.electricalEnergyMeasurement);
  assert.equal(acc.parts, undefined);
  assert.equal(links[0].opts.version, '3.5');
  platform.breakers.forEach((b) => b.stop());
});

test('turns datapoints into Matter state', async () => {
  const { api, platform, links } = await launch({ devices: [device] });
  const link = links[0];
  link.emit('dps', { 1: 123456, 6: phase(229.8, 4.2, 9300), 16: true });
  await new Promise((r) => setTimeout(r, 2100)); // power pushes are throttled to one per 2 s
  const by = (cluster) => api.updates.filter((u) => u.cluster === cluster).map((u) => u.attributes);
  assert.deepEqual(by('onOff'), [{ onOff: true }]);
  assert.deepEqual(by('electricalPowerMeasurement').at(-1), { voltage: 229800, activeCurrent: 4200, activePower: 930000 });
  // First counter reading is pushed at once: 123456 x 0.01 kWh = 1234.56 kWh = 1 234 560 000 mWh
  assert.deepEqual(by('electricalEnergyMeasurement')[0].cumulativeEnergyImported, { energy: 1_234_560_000 });
  platform.breakers.forEach((b) => b.stop());
});

test('commands go to DP 16 and turn-off can be locked', async () => {
  const { api, platform, links } = await launch({ devices: [device, { ...device, id: 'bf2', name: 'Router', allowTurnOff: false }] });
  const [main, router] = api.registered;
  await main.handlers.onOff.off();
  assert.deepEqual(links[0].sets, [[16, false]]);
  await main.handlers.onOff.toggle();
  assert.deepEqual(links[0].sets.at(-1), [16, true]);
  await assert.rejects(router.handlers.onOff.off(), status.InvalidAction);
  assert.deepEqual(links[1].sets, []);
  await router.handlers.onOff.on();
  assert.deepEqual(links[1].sets, [[16, true]]);
  links[0].connected = false;
  await assert.rejects(main.handlers.onOff.on(), status.Failure);
  platform.breakers.forEach((b) => b.stop());
});

test('offline clears the readings; stale accessories are removed', async () => {
  const stale = { UUID: 'uuid:gone', context: {} };
  const { api, platform, links } = await launch({ devices: [device] }, [stale]);
  assert.deepEqual(api.unregistered, [{ UUID: 'uuid:gone' }]);
  links[0].connected = false;
  links[0].emit('disconnected');
  await flush();
  const last = api.updates.filter((u) => u.cluster === 'electricalPowerMeasurement').at(-1);
  assert.deepEqual(last.attributes, { voltage: null, activeCurrent: null, activePower: null });
  assert.equal(api.saved.length, 1, 'counters saved on disconnect');
  platform.breakers.forEach((b) => b.stop());
});

test('restored energy state keeps the total going up', async () => {
  const uuid = 'uuid:homebridge-sinotimer-energy:bf0123456789abcdefgh';
  const cached = { UUID: uuid, clusters: { onOff: { onOff: true } }, context: { energy: { offset: 0, lastDevice: 500_000_000, integrated: 0, reported: 500_000_000 } } };
  const { api, platform, links, tick } = await launch({ devices: [device] }, [cached]);
  for (let i = 0; i < 3; i++) {
    links[0].emit('dps', { 1: 10 }); // counter was cleared while Homebridge was down: 0.1 kWh
    tick(70_000);
  }
  await flush();
  const energy = api.updates.filter((u) => u.cluster === 'electricalEnergyMeasurement').at(-1).attributes;
  assert.deepEqual(energy.cumulativeEnergyImported, { energy: 500_100_000 });
  platform.breakers.forEach((b) => b.stop());
});

test('temperature part when asked for', async () => {
  const { api, platform, links } = await launch({ devices: [{ ...device, exposeTemperature: true }] });
  assert.equal(api.registered[0].parts[0].deviceType, 'TemperatureSensor');
  links[0].emit('dps', { 47: 31 });
  links[0].emit('dps', { 47: 31 }); // the same value again (push + status read) is sent once
  await flush();
  assert.equal(api.updates.filter((u) => u.cluster === 'temperatureMeasurement').length, 1);
  const t = api.updates.find((u) => u.cluster === 'temperatureMeasurement');
  assert.deepEqual(t, { uuid: api.registered[0].UUID, cluster: 'temperatureMeasurement', attributes: { measuredValue: 3100 }, part: 'temperature' });
  platform.breakers.forEach((b) => b.stop());
});

test('refuses to start without Matter', async () => {
  const api = fakeApi();
  api.isMatterEnabled = () => false;
  const errors = [];
  const platform = new SinotimerEnergyPlatform({ ...log, error: (m) => errors.push(m) }, { devices: [device] }, api);
  await platform.launch();
  assert.equal(api.registered.length, 0);
  assert.match(errors[0], /Matter is not enabled/);
});
