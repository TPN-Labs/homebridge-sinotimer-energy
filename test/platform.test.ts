import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';

import type { API, Logging, MatterAccessory, PlatformConfig } from 'homebridge';

import { SinotimerEnergyPlatform } from '../src/platform.js';
import type { DpValue, Link, LinkOptions } from '../src/tuyaLink.js';
import { phase } from './helpers.js';

class StatusError extends Error {}
const status = { InvalidAction: class extends StatusError {}, Failure: class extends StatusError {} };

interface Update {
  uuid: string;
  cluster: string;
  attributes: Record<string, unknown>;
  part: string | undefined;
}

interface FakeApi extends EventEmitter {
  serverVersion: string;
  versionGreaterOrEqual: () => boolean;
  isMatterEnabled: () => boolean;
  updates: Update[];
  registered: MatterAccessory[];
  unregistered: Pick<MatterAccessory, 'UUID'>[];
  saved: Partial<MatterAccessory>[];
  matter: object;
}

function fakeApi(): FakeApi {
  const api = Object.assign(new EventEmitter(), {
    serverVersion: '2.5.1',
    versionGreaterOrEqual: () => true,
    isMatterEnabled: () => true,
    updates: [] as Update[],
    registered: [] as MatterAccessory[],
    unregistered: [] as Pick<MatterAccessory, 'UUID'>[],
    saved: [] as Partial<MatterAccessory>[],
    matter: {},
  });
  api.matter = {
    uuid: { generate: (s: string) => `uuid:${s}` },
    deviceTypes: { OnOffOutlet: 'OnOffOutlet', TemperatureSensor: 'TemperatureSensor', LightSensor: 'LightSensor' },
    status,
    registerPlatformAccessories: async (_plugin: string, _platform: string, accessories: MatterAccessory[]) => {
      api.registered.push(...accessories);
    },
    unregisterPlatformAccessories: async (_plugin: string, _platform: string, accessories: MatterAccessory[]) => {
      api.unregistered.push(...accessories);
    },
    updatePlatformAccessories: async (accessories: MatterAccessory[]) => {
      api.saved.push(...accessories);
    },
    updateAccessoryState: async (uuid: string, cluster: string, attributes: Record<string, unknown>, part?: string) => {
      api.updates.push({ uuid, cluster, attributes, part });
      // Like Homebridge, keep the state on the registered accessory's (or part's) cluster objects.
      const accessory = api.registered.find((a) => a.UUID === uuid);
      const target = part ? accessory?.parts?.find((p) => p.id === part) : accessory;
      const clusters = target?.clusters as Record<string, object> | undefined;
      if (clusters) {
        clusters[cluster] = { ...clusters[cluster], ...attributes };
      }
    },
  };
  return api;
}

const asApi = (api: FakeApi): API => api as unknown as API;

class FakeLink extends EventEmitter implements Link {
  connected = false;
  sets: [number, DpValue][] = [];
  constructor(readonly opts: LinkOptions) {
    super();
  }
  start(): void {
    this.connected = true;
    this.emit('connected');
  }
  stop(): void {}
  poll(): void {}
  async set(dp: number, value: DpValue): Promise<void> {
    this.sets.push([dp, value]);
  }
}

/** The on/off handlers of a registered accessory, callable without Matter's arguments. */
function onOff(accessory: MatterAccessory | undefined): Record<'on' | 'off' | 'toggle', () => Promise<void>> {
  assert.ok(accessory?.handlers?.onOff);
  return accessory.handlers.onOff as unknown as Record<'on' | 'off' | 'toggle', () => Promise<void>>;
}

const log = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logging;
const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
const config = (devices: object[]): PlatformConfig => ({ platform: 'SinotimerEnergy', devices });

async function launch(cfg: PlatformConfig, cachedAccessories: MatterAccessory[] = []) {
  const api = fakeApi();
  const links: FakeLink[] = [];
  let clock = Date.UTC(2026, 11, 7, 12, 0, 0);
  const platform = new SinotimerEnergyPlatform(log, cfg, asApi(api), {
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
  return {
    api,
    platform,
    links,
    tick: (ms: number) => {
      clock += ms;
    },
    link: (i = 0): FakeLink => {
      const link = links[i];
      assert.ok(link);
      return link;
    },
  };
}

const stopAll = (platform: SinotimerEnergyPlatform): void => platform.breakers.forEach((b) => b.stop());

const device = { name: 'Main', id: 'bf0123456789abcdefgh', key: '0123456789abcdef', ip: '192.168.1.50' };

test('registers a metered Matter outlet', async () => {
  const { api, platform, link } = await launch(config([device]));
  assert.equal(api.registered.length, 1);
  const acc = api.registered[0];
  assert.ok(acc?.clusters);
  assert.equal(acc.deviceType, 'OnOffOutlet');
  assert.equal(acc.manufacturer, 'SINOTIMER');
  assert.equal(acc.model, 'SVP-688W');
  assert.ok('electricalPowerMeasurement' in acc.clusters);
  assert.ok(acc.clusters.electricalEnergyMeasurement);
  assert.ok('cumulativeEnergyImported' in acc.clusters.electricalEnergyMeasurement);
  assert.ok('periodicEnergyImported' in acc.clusters.electricalEnergyMeasurement);
  assert.equal(acc.parts, undefined);
  assert.equal(link().opts.version, '3.5');
  stopAll(platform);
});

test('turns datapoints into Matter state', async () => {
  const { api, platform, link } = await launch(config([device]));
  link().emit('dps', { 1: 123456, 6: phase(229.8, 4.2, 9300), 16: true });
  await new Promise((r) => setTimeout(r, 2100)); // power pushes are throttled to one per 2 s
  const by = (cluster: string) => api.updates.filter((u) => u.cluster === cluster).map((u) => u.attributes);
  assert.deepEqual(by('onOff'), [{ onOff: true }]);
  assert.deepEqual(by('electricalPowerMeasurement').at(-1), { voltage: 229800, activeCurrent: 4200, activePower: 930000 });
  // First counter reading is pushed at once: 123456 x 0.01 kWh = 1234.56 kWh = 1 234 560 000 mWh
  assert.deepEqual(by('electricalEnergyMeasurement')[0]?.cumulativeEnergyImported, { energy: 1_234_560_000 });
  stopAll(platform);
});

test('commands go to DP 16 and turn-off can be locked', async () => {
  const { api, platform, link } = await launch(config([device, { ...device, id: 'bf2', name: 'Router', allowTurnOff: false }]));
  const main = onOff(api.registered[0]);
  const router = onOff(api.registered[1]);
  await main.off();
  assert.deepEqual(link(0).sets, [[16, false]]);
  await main.toggle();
  assert.deepEqual(link(0).sets.at(-1), [16, true]);
  await assert.rejects(router.off(), status.InvalidAction);
  assert.deepEqual(link(1).sets, []);
  await router.on();
  assert.deepEqual(link(1).sets, [[16, true]]);
  link(0).connected = false;
  await assert.rejects(main.on(), status.Failure);
  stopAll(platform);
});

test('offline clears the readings; stale accessories are removed', async () => {
  const stale = { UUID: 'uuid:gone', context: {} } as MatterAccessory;
  const { api, platform, link } = await launch(config([device]), [stale]);
  assert.deepEqual(api.unregistered, [{ UUID: 'uuid:gone' }]);
  link().connected = false;
  link().emit('disconnected');
  await flush();
  const last = api.updates.filter((u) => u.cluster === 'electricalPowerMeasurement').at(-1);
  assert.deepEqual(last?.attributes, { voltage: null, activeCurrent: null, activePower: null });
  assert.equal(api.saved.length, 1, 'counters saved on disconnect');
  stopAll(platform);
});

test('a mistyped key keeps the paired accessory and its energy, without connecting', async () => {
  const uuid = 'uuid:homebridge-sinotimer-energy:bf0123456789abcdefgh';
  const cached = { UUID: uuid, context: { energy: { offset: 7, lastDevice: 1, integrated: 0, reported: 8 } } } as unknown as MatterAccessory;
  const { api, platform, links } = await launch(config([{ ...device, key: 'too-short' }]), [cached]);
  assert.deepEqual(api.unregistered, [], 'the cached breaker is still configured: not removed');
  assert.equal(api.registered.length, 0);
  assert.equal(links.length, 0, 'no connection until the key is fixed');
  stopAll(platform);
});

test('restored energy state keeps the total going up', async () => {
  const uuid = 'uuid:homebridge-sinotimer-energy:bf0123456789abcdefgh';
  const cached = {
    UUID: uuid,
    clusters: { onOff: { onOff: true } },
    context: { energy: { offset: 0, lastDevice: 500_000_000, integrated: 0, reported: 500_000_000 } },
  } as unknown as MatterAccessory;
  const { api, platform, link, tick } = await launch(config([device]), [cached]);
  for (let i = 0; i < 3; i++) {
    link().emit('dps', { 1: 10 }); // counter was cleared while Homebridge was down: 0.1 kWh
    tick(70_000);
  }
  await flush();
  const energy = api.updates.filter((u) => u.cluster === 'electricalEnergyMeasurement').at(-1)?.attributes;
  assert.deepEqual(energy?.cumulativeEnergyImported, { energy: 500_100_000 });
  stopAll(platform);
});

test('temperature part when asked for', async () => {
  const { api, platform, link } = await launch(config([{ ...device, exposeTemperature: true }]));
  assert.equal(api.registered[0]?.parts?.[0]?.deviceType, 'TemperatureSensor');
  link().emit('dps', { 47: 31 });
  link().emit('dps', { 47: 31 }); // the same value again (push + status read) is sent once
  await flush();
  assert.equal(api.updates.filter((u) => u.cluster === 'temperatureMeasurement').length, 1);
  const t = api.updates.find((u) => u.cluster === 'temperatureMeasurement');
  assert.deepEqual(t, { uuid: api.registered[0]?.UUID, cluster: 'temperatureMeasurement', attributes: { measuredValue: 3100 }, part: 'temperature' });
  stopAll(platform);
});

test('reading sensors when asked for: Voltage (V), Current (A), Power (kW)', async () => {
  const { api, platform, link } = await launch(config([{ ...device, exposeReadings: true }]));
  const parts = api.registered[0]?.parts ?? [];
  assert.deepEqual(parts.map((p) => [p.id, p.displayName, p.deviceType]), [
    ['voltage', 'Voltage (V)', 'LightSensor'],
    ['current', 'Current (A)', 'TemperatureSensor'],
    ['power', 'Power (kW)', 'TemperatureSensor'],
  ]);

  link().emit('dps', { 6: phase(229.8, 4.2, 9300) }); // 930 W at the 0.1 W data-model unit
  await new Promise((r) => setTimeout(r, 2100)); // pushed with the power reading
  const last = (part: string) => api.updates.filter((u) => u.part === part).at(-1);
  const lux = last('voltage');
  assert.equal(lux?.cluster, 'illuminanceMeasurement');
  // Matter illuminance is 10000 x log10(lux) + 1: one lux per volt.
  const volts = 10 ** (((lux?.attributes.measuredValue as number) - 1) / 10000);
  assert.ok(Math.abs(volts - 229.8) < 0.05, `voltage shown as ${volts} lux`);
  assert.deepEqual(last('current'), { uuid: api.registered[0]?.UUID, cluster: 'temperatureMeasurement', attributes: { measuredValue: 420 }, part: 'current' });
  assert.deepEqual(last('power'), { uuid: api.registered[0]?.UUID, cluster: 'temperatureMeasurement', attributes: { measuredValue: 93 }, part: 'power' });
  // Homebridge keeps each part's state on its cluster objects: the parts must not share them.
  const held = (id: string) => (parts.find((p) => p.id === id)?.clusters as { temperatureMeasurement?: { measuredValue: unknown } }).temperatureMeasurement?.measuredValue;
  assert.equal(held('current'), 420);
  assert.equal(held('power'), 93);

  // The same reading again is not sent again.
  const sent = api.updates.length;
  link().emit('dps', { 6: phase(229.8, 4.2, 9300) });
  await new Promise((r) => setTimeout(r, 2100));
  assert.equal(api.updates.length, sent);

  link().connected = false;
  link().emit('disconnected');
  await flush();
  for (const part of ['voltage', 'current', 'power']) {
    assert.deepEqual(last(part)?.attributes, { measuredValue: null }, `${part} cleared when offline`);
  }
  stopAll(platform);
});

test('reading sensors sit next to the temperature part', async () => {
  const { api, platform } = await launch(config([{ ...device, exposeTemperature: true, exposeReadings: true }]));
  assert.deepEqual(api.registered[0]?.parts?.map((p) => p.id), ['temperature', 'voltage', 'current', 'power']);
  stopAll(platform);
});

test('refuses to start without Matter', async () => {
  const api = fakeApi();
  api.isMatterEnabled = () => false;
  const errors: string[] = [];
  const errorLog = { ...log, error: (m: string) => errors.push(m) } as unknown as Logging;
  const platform = new SinotimerEnergyPlatform(errorLog, config([device]), asApi(api));
  await platform.launch();
  assert.equal(api.registered.length, 0);
  assert.match(errors[0] ?? '', /Matter is not enabled/);
});

test('refuses Homebridge older than 2.5.1', async () => {
  const api = fakeApi();
  const asked: string[] = [];
  api.versionGreaterOrEqual = ((v: string) => {
    asked.push(v);
    return false;
  }) as () => boolean;
  const errors: string[] = [];
  const errorLog = { ...log, error: (m: string) => errors.push(m) } as unknown as Logging;
  await new SinotimerEnergyPlatform(errorLog, config([device]), asApi(api)).launch();
  assert.deepEqual(asked, ['2.5.1']);
  assert.equal(api.registered.length, 0);
  assert.match(errors[0] ?? '', /Homebridge 2\.5\.1 or newer/);
});
